'use strict';
const assert = require('node:assert/strict');
const {app, BrowserWindow, ipcMain} = require('electron');
const {threadReference,effectiveEditFilter,effectiveEditDto,dashboardExcerpt,sendToChannel}=require('./buzz-runtime.cjs');

module.exports = function mountWorkspace(status) {
  const {core,db,transport,server}=status.native;
  const kw = core.keyword, vec = core.vector, map = core.hash_map;
  const get = (row, key) => core.get(row, kw(key));
  const {spaces} = status.relay;
  const graphName = repo => repo.replace(/^logseq_db_/, '');
  const worker = (target, method, ...args) => transport.invoke(
    target.runtime, kw('thread-api', method), vec(target.repo, ...args));
  const blockIdentity = id => vec(kw('block/uuid'), core.uuid(id));
  const title = kw('block/title');
  const metadata = ['authors','date','doi','citekey'];
  const visibility = ['logseq.property/hide?', 'logseq.property/deleted-at', 'logseq.property/built-in?'];
  const visibleAttrs=visibility.map(key=>kw(key));
  const pattern = vec(kw('block/uuid'),title,kw('logseq.property/literature-item?'),
    ...visibleAttrs,map(kw('block/page'),vec(...visibleAttrs)),
    ...metadata.map(field => map(kw('logseq.property/literature-' + field), vec(title))));
  const pagePattern = vec(kw('block/uuid'),title,...visibleAttrs);
  const excluded = row => visibility.some(key=>get(row,key) || get(get(row,'block/page'),key));

  function graphForWindow(win, state = core.deref(get(db.manager,'state'))) {
    const current = core.get_in(state,vec(kw('window->repo'),win.id));
    return core.get_in(state,vec(kw('repos'),current,kw('runtime'),kw('repo')));
  }

  async function withGraph(repo, fn) {
    const bound=status.runtimeFor(repo);
    if(bound)return fn({repo,runtime:bound});
    const graphs = core.to_array(server.list_graph_items(map()));
    assert(graphs.some(row => [get(row,'graph-name'),get(row,'legacy-graph-name')].includes(graphName(repo))), 'Graph unavailable');
    const lease = vec(kw('buzz-workspace/context'), core.random_uuid());
    const runtime = await db.ensure_runtime_BANG_(repo,lease);
    try { return await fn({repo,runtime}); }
    finally { await db.release_runtime_BANG_(repo,lease); }
  }

  async function query(space, filters) {
    const answer = await space.signedRequest(status.identity.key,'POST','/query',JSON.stringify(filters));
    if (answer.status !== 200) throw Error('Channel unavailable');
    return JSON.parse(answer.bytes.toString());
  }
  async function listChannels(space, ids) {
    const rooms=await query(space,[{kinds:[39000],authors:[space.author],...(ids && {'#d':ids})}]);
    return rooms.filter(row=>row.tags.some(t=>t[0]==='t' && ['stream','forum'].includes(t[1])))
      .map(row=>({id:row.tags.find(t=>t[0]==='d')[1],name:row.tags.find(t=>t[0]==='name')?.[1]}));
  }
  const channelEvents = (space,ids,filter) => query(space,[{kinds:[9],'#h':ids?.length ? ids : space.channels,limit:100,...filter}]);

  async function permittedChannel(repo,channel,scope) {
    const space = await spaces.resolve(repo);
    assert(space && (!scope || scope === space.scope),'Channel unavailable');
    const roster = await query(space,[{kinds:[39002],authors:[space.author],'#d':[channel],limit:1}]);
    if(!roster[0]?.tags.some(t=>t[0]==='p' && t[1]===space.viewer))
      throw Error('You no longer have access to a conversation used as a source.');
    return space;
  }

  status.permittedChannel=permittedChannel;
  async function readChannel(source, permitted) {
    const {kind,repo,id,channel} = source;
    const graph = repo ?? [...spaces.byGraph.values()].find(row=>row.scope===source.scope)?.repo;
    const space = await (permitted || permittedChannel(graph,channel,source.scope));
    assert(!source.scope || source.scope===space.scope,'Channel unavailable');
    const record = await query(space,effectiveEditFilter(id,channel));
    const event = effectiveEditDto(record,id,channel);
    const root = threadReference(record.original)?.rootId;
    let text = event.content;
    if (record.original.kind === 40002) {
      try {
        const body = JSON.parse(text);
        if (typeof body?.content === 'string') text = body.content;
      } catch { /* Plain text edits are valid for an agent message. */ }
    }
    assert(typeof text === 'string' && text.trim(), 'Message unavailable');
    return {ref:{kind,id,scope:space.scope,repo:space.repo,channel,...(root && {thread:root}),label:text},text};
  }

  async function readGraphSource(source,target,pageBlocks) {
    const {kind,repo,id} = source;
    const block = await worker(target,'pull',pageBlocks ? pagePattern : pattern,blockIdentity(id));
    if (!get(block,'block/uuid') || excluded(block)) throw Error('WORKSPACE_SOURCE_UNAVAILABLE:'+id);
    const paper = get(block,'logseq.property/literature-item?') === true;
    if (kind === 'paper' && !paper) throw Error('WORKSPACE_SOURCE_UNAVAILABLE:'+id);
    const label = get(block,'block/title') || id;
    if (kind === 'page') {
      const tree = await worker(target,'get-page-blocks-tree',core.uuid(id));
      if (tree == null) throw Error('WORKSPACE_SOURCE_UNAVAILABLE:'+id);
      const lines = [label];
      function visit(rows,depth) {
        for (const row of core.to_array(rows)) {
          if (excluded(row)) continue;
          const text = get(row,'block/title') || '';
          const uuid = pageBlocks && text.trim() && get(row,'block/uuid');
          let marker = '';
          if (uuid) {
            const blockId = String(uuid);
            pageBlocks.push({kind:'graph',id:blockId,repo});
            marker = '[graph id=' + blockId + '] ';
          }
          lines.push('  '.repeat(depth) + '- ' + marker + text);
          const children = get(row,'block/children');
          if (children) visit(children,depth+1);
        }
      }
      visit(tree,0);
      return {ref:{kind,id,repo,label},text:lines.join('\n')};
    }
    const fields = paper ? metadata.flatMap(field => {
      const value = get(block,'logseq.property/literature-' + field);
      const text = typeof value === 'string' ? value : get(value,'block/title');
      return text ? [field + ': ' + text] : [];
    }) : [];
    return {ref:{kind:paper ? 'paper' : 'graph',id,repo,label},text:[label,...fields].join('\n')};
  }

  async function readSources(sources) {
    const results = new Array(sources.length);
    const byGraph = new Map();
    const rooms = new Map();
    const tasks = [];
    for (const [index,source] of sources.entries()) {
      if (source.kind === 'channel' || source.kind === 'history') {
        let access;
        if (source.kind==='channel' && source.repo) {
          const key=JSON.stringify([source.repo,source.channel,source.scope]);
          if (!rooms.has(key)) rooms.set(key,permittedChannel(source.repo,source.channel,source.scope));
          access=rooms.get(key);
        }
        const read = source.kind === 'channel' ? readChannel(source,access) : status.historySource(source);
        tasks.push(read.then(value => { results[index] = value; }));
      } else {
        assert(['graph','page','paper'].includes(source.kind),'Unknown graph source');
        const group = byGraph.get(source.repo) || [];
        if (!group.length) byGraph.set(source.repo, group);
        group.push({index,source});
      }
    }
    for (const [repo,group] of byGraph) {
      tasks.push(withGraph(repo, async target => {
        for (const {index,source} of group) results[index] = await readGraphSource(source,target);
      }));
    }
    await Promise.all(tasks);
    return results;
  }

  async function append({target:source,text}) {
    assert(['graph','paper','page'].includes(source.kind));
    assert(typeof text === 'string' && text.trim());
    return withGraph(source.repo, async target => {
      const parent = await worker(target,'pull',vec(kw('block/uuid')),blockIdentity(source.id));
      if (!get(parent,'block/uuid')) throw Error('WORKSPACE_DESTINATION_UNAVAILABLE');
      const uuid = core.random_uuid();
      await worker(target,'apply-outliner-ops',vec(vec(kw('insert-blocks'),vec(
        vec(map(kw('block/uuid'),uuid,title,text)),get(parent,'block/uuid'),
        map(kw('sibling?'),false,kw('keep-uuid?'),true)))),map());
      const inserted = await worker(target,'pull',vec(title),blockIdentity(String(uuid)));
      assert.equal(get(inserted,'block/title'),text);
      return {kind:'graph',repo:source.repo,id:String(uuid),label:text};
    });
  }

  status.literature=require('./workspace-literature.cjs')({core,kw,get,worker,withGraph});
  status.propertyChange=(repo,id,field,op,values,expected=null)=>withGraph(repo,async graph=>
    core.clj__GT_js(await worker(graph,'workspace-property-change',core.uuid(id),field,op,core.vec(values),expected)));
  status.appendNote = append;
  status.hasPage = (repo,name) => withGraph(repo,async target =>
    Boolean(get(await worker(target,'get-page-route-info',name),'page-uuid')));
  status.createPage = (repo,name,text) => withGraph(repo, async target => {
    const result=await worker(target,'create-page-with-content',name,text,map(kw('journal-reference?'),true));
    if (get(result,'exists?')) throw Error('WORKSPACE_PAGE_EXISTS');
    const id=get(result,'page-uuid');
    assert(id,'The page could not be created.');
    return {kind:'page',id:String(id),repo,label:get(result,'page-title')};
  });
  status.readSources = readSources;
  status.researchRepo = (win, requested) => {
    const current = graphForWindow(win);
    assert(typeof requested === 'string' && typeof current === 'string' &&
      spaces.get(current) === spaces.get(requested), 'The active graph changed. Send again in the intended graph.');
    return spaces.get(current).repo;
  };
  async function joinedRooms(space) {
    const rooms=await listChannels(space);
    if (!rooms.length) return [];
    const rosters=await query(space,[{kinds:[39002],authors:[space.author],'#d':rooms.map(room=>room.id)}]);
    const allowed=new Set(rosters.filter(row=>row.tags.some(t=>t[0]==='p' && t[1]===space.viewer))
      .map(row=>row.tags.find(t=>t[0]==='d')[1]));
    return rooms.filter(room=>allowed.has(room.id));
  }
  const allowedChannels=async space=>(await joinedRooms(space)).map(room=>room.id);
  status.sendToChannel = async (repo, requested, text, userText) => {
    const space = spaces.get(repo);
    assert(typeof requested === 'string' && typeof text === 'string' && text.trim(), 'Choose a channel and provide the message.');
    const name = requested.trim().replace(/^#/, '');
    const named = (await listChannels(space)).filter(room => room.name === name);
    const permitted = await allowedChannels(space);
    const matches = named.filter(room => permitted.includes(room.id));
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (matches.length !== 1 || !new RegExp('(?:^|[^\\p{L}\\p{N}_-])#?' + escaped + '(?![\\p{L}\\p{N}_-])', 'iu').test(userText))
      throw Error('Ask the user to name one accessible destination channel in the request.');
    const channel = matches[0].id;
    const result = await sendToChannel({pubkey:space.viewer, query:filters=>query(space,filters),
      publish:event=>space.publish(status.identity.key,event.kind,event.content,event.tags)},channel,text);
    return {repo:space.repo,channel,name,message:result};
  };
  function completeName(label,term) {
    const needle=term.trim().normalize('NFKC');
    const escaped=needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return !!label && new RegExp('(?:^|[^\\p{L}\\p{N}_])'+escaped+'(?=$|[^\\p{L}\\p{N}_])','iu').test(label.normalize('NFKC'));
  }
  status.searchResearch = async (repo, {area, query:term}) => {
    const space = spaces.get(repo);
    assert(typeof term==='string' && term.trim(), 'Enter search text.');
    const limit = 10;
    if (area==='channels') {
      const ids = await allowedChannels(space);
      const rows = ids.length ? await query(space,[{kinds:[9,40002],'#h':ids,search:term,limit:limit+1}]) : [];
      return {results:rows.slice(0,limit).map(row => {
        const channel = row.tags.find(t => t[0]==='h')?.[1];
        const text = row.kind===40002 ? JSON.parse(row.content).content : row.content;
        return {kind:'channel',id:row.id,repo,channel,label:text.slice(0,160)};
      }),truncated:rows.length>limit};
    }
    return withGraph(repo,async target => {
      if (area==='papers') {
        const found = await worker(target,'literature-search-papers',term);
        if (!core._EQ_(get(found,'status'),kw('ok'))) throw Error('Literature search unavailable: ' + String(get(found,'reason') || get(found,'status')));
        const results = core.to_array(get(found,'papers')).map(row =>
          ({kind:'paper',id:String(get(row,'block/uuid')),repo,label:get(row,'block/title')}));
        return {results,truncated:!!get(found,'truncated?')};
      }
      assert.equal(area,'notes','Choose papers, notes, or channels.');
      const found = await worker(target,'search-blocks',term,map(kw('limit'),limit+1,kw('enable-snippet?'),false));
      if (found==null) throw Error('Graph search index is unavailable.');
      const rows = core.to_array(found);
      const results=rows.slice(0,limit).map(row => ({kind:get(row,'page?')?'page':'graph',
        id:String(get(row,'block/uuid')),repo,label:get(row,'block.temp/original-title') || get(row,'block/title')}));
      const response={results,truncated:rows.length>limit};
      if (rows.length===1 && completeName(results[0].label,term)) {
        const hit=results[0];
        const original=await worker(target,'workspace-search-original',core.uuid(hit.id),hit.kind==='page');
        if (original && completeName(get(original,'hit-title'),term)) {
          const text=get(original,'text');
          response.verifiedSource={ref:{kind:'graph',id:String(get(original,'uuid')),repo,label:text.slice(0,160)},text};
        }
      }
      return response;
    });
  };
  status.readResearch = async (repo, ref, options) => {
    const space = spaces.get(repo);
    assert.equal(ref.repo,repo,'Source belongs to another graph.');
    if (ref.kind==='channel') {
      assert((await allowedChannels(space)).includes(ref.channel),'Team channel no longer available.');
      return readChannel(ref);
    }
    if (ref.kind==='page') {
      const pageBlocks = [];
      const page = await withGraph(repo, target => readGraphSource(ref,target,pageBlocks));
      return {...page,pageBlocks};
    }
    if (ref.kind!=='paper') return (await readSources([ref]))[0];
    return withGraph(repo,async target => {
      const attr = name => kw('logseq.property.asset/'+name);
      const assetPattern = vec(kw('block/uuid'),title,attr('type'),attr('size'),attr('checksum'),
        attr('external-url'),attr('remote-metadata'),kw('logseq.property/deleted-at'),map(kw('block/tags'),vec(kw('db/ident'))));
      const paper = await worker(target,'pull',vec(title,kw('logseq.property/literature-item?'),
        kw('logseq.property/deleted-at'),map(kw('logseq.property/literature-assets'),assetPattern)),blockIdentity(ref.id));
      assert(get(paper,'logseq.property/literature-item?') && !get(paper,'logseq.property/deleted-at'),'Paper unavailable.');
      const assets = core.to_array(get(paper,'logseq.property/literature-assets')).filter(a=>
        get(a,'logseq.property.asset/type')==='pdf' && !get(a,'logseq.property/deleted-at') &&
        core.to_array(get(a,'block/tags')).some(tag=>core._EQ_(get(tag,'db/ident'),kw('logseq.class/Asset'))))
        .map(a=>({id:String(get(a,'block/uuid')),label:get(a,'block/title'),size:get(a,'logseq.property.asset/size'),
          checksum:get(a,'logseq.property.asset/checksum'),external:get(a,'logseq.property.asset/external-url'),remote:get(a,'logseq.property.asset/remote-metadata')}));
      return require('./research-pdf.cjs')(status.native.utils,status.resources,repo,{...ref,label:get(paper,'block/title')},assets,options,
        id=>worker(target,'db-sync-request-asset-download',core.uuid(id),true));
    });
  };
  const dashboards = new Map();
  const resolvingGraphs = new Map();
  function boundSpace(repo) {
    if (typeof repo !== 'string') return null;
    const key = repo.toLowerCase();
    if (!resolvingGraphs.has(key)) {
      const pending = spaces.resolve(repo).finally(() => resolvingGraphs.delete(key));
      resolvingGraphs.set(key, pending);
    }
    return resolvingGraphs.get(key);
  }
  function dashboardFor(space) {
    let board=dashboards.get(space.repo);
    if (!board) {
      let loadingRooms;
      function boardRooms() {
        if (!loadingRooms) loadingRooms=(async()=>{
          const current=await spaces.resolve(space.repo);
          assert(current && current.scope===space.scope,'Chat access unavailable');
          return joinedRooms(current);
        })().finally(()=>{loadingRooms=undefined;});
        return loadingRooms;
      }
      async function roomIds(requested) {
        const available=(await boardRooms()).map(room=>room.id);
        assert(requested.every(id=>available.includes(id)),'Channel unavailable');
        return requested.length ? requested : available;
      }
      board=require('./dashboard-host.cjs')(status.profile,{native:status.native,windows:status.windows,
        channelEvents:async(ids,filter)=>{
          const channels=await roomIds(ids);
          return channels.length ? channelEvents(space,channels,filter) : [];
        },listChannels:boardRooms,scope:space.scope,repo:space.repo,
        members:space.displayMembers,
        parentEvents:async(channels,ids)=>query(space,[{kinds:[9],'#h':await roomIds(channels),ids}]),
        configId:space.graphId+'-'+space.communityId+'-'+space.viewer,worker,db,graphForWindow,
        viewer:space.viewer,hasAgent:status.hasBriefingAgent,
        resolveAgent:async id=>{
          const windows=status.windows().filter(win=>!win.isDestroyed() && graphForWindow(win));
          const win=windows.find(win=>graphForWindow(win)===space.repo) || windows[0];
          assert(win,'No workspace window is available.');
          return status.briefingProfile(win.webContents,id);
        },
        visibleItems:async items=>{
          const missing=new Set();
          const visible=await Promise.all(items.map(async item=>{
            try {await readSources(item.sources);return item;}
            catch {for (const ref of item.sources) missing.add(ref.kind==='channel'?'channel':'graph');return null;}
          }));
          return {items:visible.filter(Boolean),missing:[...missing]};
        },
        briefing:async(agent,rows,stillCurrent)=>{
          const validate=async()=>{
            assert(stillCurrent(),'Briefing selection changed');
            try {return await readSources(rows);}
            catch {throw Object.assign(Error('Briefing source unavailable'),{code:'sources-unavailable',
              kinds:[...new Set(rows.map(row=>row.kind==='channel'?'channel':'graph'))]});}
          };
          const verified=await validate();
          const excerpt=(row,source)=>row.kind==='channel' ? dashboardExcerpt(source.text) : source.ref.label.slice(0,220);
          const selected=rows.map((row,i)=>({...row,text:excerpt(row,verified[i])}));
          return status.generateBriefing(agent,selected,'briefing',async()=>{
            const newest=await validate();
            if (newest.some((r,i)=>excerpt(rows[i],r)!==selected[i].text))
              throw Object.assign(Error('Briefing source changed'),{code:'sources-unavailable',kinds:[...new Set(rows.map(r=>r.kind))]});
          });
        }});
      dashboards.set(space.repo,board);
    }
    return board;
  }
  // Restore enabled timers when Logseq binds a real window to a ready graph.
  const managerState=get(db.manager,'state');
  async function windowBoard(win, repo) {
    const space = await boundSpace(repo);
    if (!space || win.isDestroyed() || graphForWindow(win) !== repo) return null;
    const board = dashboardFor(space);
    board.start();
    return board;
  }
  function startWindowBoards(state, previous) {
    for (const win of status.windows()) {
      const repo = graphForWindow(win, state);
      if (repo && (!previous || graphForWindow(win, previous) !== repo)) {
        void windowBoard(win, repo).catch(() => console.warn('Workspace dashboard could not start for this window.'));
      }
    }
  }
  const watch=kw('buzz-workspace',status.owner);
  core.add_watch(managerState,watch,(_key,_atom,before,after)=>{
    if (get(before,'window->repo')!==get(after,'window->repo') || get(before,'repos')!==get(after,'repos'))
      startWindowBoards(after, before);
  });
  startWindowBoards(core.deref(managerState));
  status.handle('workspace-cli-host',async (event,operation,binding,value) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    assert(win && event.senderFrame === event.sender.mainFrame, 'Main window required');
    if (operation === 'bind') {
      const storage=server.resolve_storage(map());
      assert(binding === storage.root,'This API belongs to a different CLI profile');
      assert(typeof value === 'string' && value.trim(),'Graph name required');
      const entries=core.to_array(server.list_graph_items(map()));
      const graphName=entries.flatMap(item=>[get(item,'graph-name'),get(item,'legacy-graph-name')]).find(
        name=>typeof name==='string' && name.toLowerCase()===value.toLowerCase());
      assert(graphName, 'Graph not registered in this profile');
      const space = await boundSpace('logseq_db_' + graphName);
      assert(space,'No chat membership or binding for this graph');
      return space.repo;
    }
    const space=spaces.get(binding),repo=space.repo;
    if (operation === 'dashboard') return dashboardFor(space).readModule(value);
    assert(operation==='paper' && typeof value==='string' && /^[0-9a-f-]{36}$/i.test(value),'Unknown workspace operation');
    return withGraph(repo, async target=>{
      const row=await worker(target,'pull',vec(title,kw('logseq.property/literature-item?'),kw('logseq.property/deleted-at')),blockIdentity(value));
      assert(get(row,'logseq.property/literature-item?') && !get(row,'logseq.property/deleted-at'),'Paper unavailable in this graph');
      const graphId=await worker(target,'get-rtc-graph-uuid');
      return {id:value,label:get(row,'block/title'),graphId:graphId?String(graphId):null,name:graphName(repo)};
    });
  });
  status.handle('buzz-workspace',async (event,operation,input) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    assert(win && event.senderFrame === event.sender.mainFrame);
    if (operation==='workspace-sources' || operation==='channel-summary') {
      const repo=graphForWindow(win);
      assert(repo && Array.isArray(input.sources) && input.sources.every(s=>s.repo===repo),'Graph changed');
      if (operation==='workspace-sources') {
        const sources=await readSources(input.sources);
        assert(graphForWindow(win)===repo,'Graph changed');
        return sources.map(s=>s.ref);
      }
      assert(['unread','today','thread'].includes(input.mode) && input.sources.length>0 &&
        input.sources.every(s=>s.kind==='channel' && s.channel===input.channel),'Invalid summary sources');
      const check=async()=>{
        assert(graphForWindow(win)===repo,'Graph changed');
        const space=await permittedChannel(repo,input.channel);
        assert((await listChannels(space,[input.channel])).some(room=>room.id===input.channel),'Channel unavailable');
      };
      const sources=await readSources(input.sources);
      const rows=sources.map(({ref,text},index)=>({...ref,text:dashboardExcerpt(text),key:ref.id,stamp:input.sources[index].stamp}));
      const byId=new Map(rows.map(row=>[row.id,row]));
      const {items}=await status.generateBriefing(input.agent,rows,input.mode,check);
      await check();
      return items.map(({text,keys})=>{
        assert(typeof text==='string' && text.trim() && keys.length && keys.every(key=>byId.has(key)),'Invalid summary citations');
        return {text,sources:[...new Set(keys)].map(key=>byId.get(key))};
      });
    }
    const dashboard=await windowBoard(win, graphForWindow(win));
    if (!dashboard) return {issue:'graph-unbound'};
    switch (operation) {
      case 'dashboard': return dashboard.snapshot(win);
      case 'dashboard-pin': return dashboard.pinQuery(win,input.repo,input.queryId,input.title);
      case 'dashboard-configure':
        await dashboard.configure(win,input.modules,input.agent,input.layoutRevision);
        return dashboard.snapshot(win);
      case 'dashboard-refresh':
        await dashboard.tick(Date.now(),true,input?.instanceId || 'briefing');
        return dashboard.snapshot(win);
      case 'dashboard-context': return dashboard.selectBriefing(input['generated-at'],input.index,input.instanceId || 'briefing');
      default: throw Error('Unsupported workspace action');
    }
  });
  app.on('before-quit', () => {core.remove_watch(managerState,watch);for(const board of dashboards.values())void board.close();});
};
