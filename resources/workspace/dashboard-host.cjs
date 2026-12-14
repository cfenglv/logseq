'use strict';

const assert = require('node:assert/strict');
const {createHash,randomUUID} = require('node:crypto');
const {app, BrowserWindow, powerMonitor} = require('electron');
const {threadReference} = require('./buzz-runtime.cjs');
const {dashboardExcerpt} = require('./buzz-runtime.cjs');

const hour = 3_600_000;
const types = {
  inbox:{sources:['channel'],repeatable:false},
  recent:{sources:['channel','graph','followed'],repeatable:true},
  briefing:{sources:['channel','graph'],repeatable:true},
  query:{sources:['query'],repeatable:true},
};
const defaults = ['inbox','recent','briefing'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const byTime = (a,b) => a.stamp-b.stamp || a.id.localeCompare(b.id);
const newest = (a,b) => b.stamp-a.stamp || a.id.localeCompare(b.id);
const channelsOf = row => row?.channelIds?.length ? row.channelIds : row?.channelId ? [row.channelId] : [];
const defaultModules = repo => [
  {id:'inbox',enabled:true,channel:true},
  {id:'recent',enabled:true,channel:true,graph:repo},
  {id:'briefing',enabled:false,channel:false,graph:null},
];
function instance({id,...row}) {
  return {...row,instanceId:row.instanceId ?? id,type:row.type ?? id};
}
const graphName = repo => repo?.replace(/^logseq_db_/,'');
const signature = row => createHash('sha256').update(JSON.stringify([row.id,row.stamp,row.text])).digest('hex');
const briefScope = row => row && JSON.stringify([row.enabled,row.graph || null,row.graph && row.pageId || null,
  row.channel ? [...channelsOf(row)].sort() : null]);
const publicRow = ({event,...row}) => row;
const distinct = values => [...new Set(values)];

module.exports = function startDashboard(profile,deps) {
  const {channelEvents,listChannels,scope,worker,db,graphForWindow,viewer,briefing} = deps;
  const {core,configs}=deps.native;
  const key = core.keyword('buzz-workspace','dashboard-'+deps.configId);
  const existing = configs.get_item(key);
  const blankProgress = {covered:{},seen:{},boundary:[],graphBacklog:null,channelScan:null,channelEdge:null,checked:{}};
  let saved = existing ? JSON.parse(existing) : {modules:null,brief:null,lastAttempt:0,enabledAt:0,...blankProgress};
  const memberNames = new Map((deps.members || []).map(person=>[person.pubkey,person.name]));
  const pending=new Map();
  let dueTimer, closing=false, started=false, modelRuns=0;

  function commit(next) {
    assert(configs.set_item_BANG_(key,JSON.stringify(next)),'Could not save dashboard settings');
    saved=next;
  }
  // The original flat record still belongs to the default card and its CLI entry.
  const stateFor = id => id==='briefing' ? saved : saved.briefings?.[id] || {};
  const patchCard = (current,id,patch) => id==='briefing' ? {...current,...patch}
    : {...current,briefings:{...current.briefings,[id]:{...current.briefings?.[id],...patch}}};
  const layout = () => (saved.modules || defaultModules(deps.repo)).map(instance).map(row=>
    row.type==='briefing' && !Object.hasOwn(row,'agentId') && stateFor(row.instanceId).agent?.agent
      ? {...row,agentId:stateFor(row.instanceId).agent.agent} : row);
  const active = row => row.type==='briefing' && row.enabled && (row.graph || row.channel);
  const dueAt = id => {const state=stateFor(id);return (state.lastAttempt || state.enabledAt || 0)+hour;};
  const sourceScope = row => row && briefScope({...row,enabled:true});

  async function channelRows(ids,filter) {
    const [events,channels]=await Promise.all([channelEvents(ids,filter),listChannels()]);
    const names=new Map(channels.map(row=>[row.id,row.name]));
    return events.map(event=>{
      const channel=event.tags.find(tag=>tag[0]==='h')[1];
      return {key:'channel:'+event.id,kind:'channel',repo:deps.repo,id:event.id,channel,scope,
        channelName:names.get(channel),thread:threadReference(event)?.rootId,author:memberNames.get(event.pubkey),
        text:dashboardExcerpt(event.content),stamp:event.created_at*1000,event};
    });
  }
  async function graphRows(module,since,now,oldest=false,boundary=[]) {
    const repo=module.graph;
    const lease=core.vector(core.keyword('buzz-workspace','dashboard'),core.random_uuid());
    const runtime=await db.ensure_runtime_BANG_(repo,lease);
    try {
      const changes=await worker({repo,runtime},'workspace-recent-updates',since,now,module.pageId || null,oldest,core.vector(...boundary));
      if (changes==null) throw Error('Graph unavailable');
      return core.to_array(changes).map(row=>{
        const field=name=>core.get(row,core.keyword(name));
        const id=field('id');
        return {id,key:repo+':'+id,kind:'graph',repo,text:field('title'),pageId:field('page-id'),
          pageTitle:field('page-title'),stamp:field('updated-at')};
      });
    } finally { await db.release_runtime_BANG_(repo,lease); }
  }
  async function inboxRows(rows) {
    const authors=new Map(rows.map(row=>[row.id,row.event.pubkey]));
    const missing=distinct(rows.filter(row=>row.event.pubkey!==viewer).map(row=>threadReference(row.event)?.parentId)
      .filter(id=>id && !authors.has(id)));
    if (missing.length) {
      const parents=await deps.parentEvents(distinct(rows.map(row=>row.channel)),missing);
      for (const event of parents) authors.set(event.id,event.pubkey);
    }
    return rows.flatMap(row=>{
      if (row.event.pubkey===viewer) return [];
      const mention=row.event.tags.some(([kind,id])=>kind==='p' && id===viewer);
      const reply=authors.get(threadReference(row.event)?.parentId)===viewer;
      return mention || reply ? [{...publicRow(row),attention:mention?'mention':'reply'}] : [];
    });
  }
  function normalizeItem(item) {
    const sources=(item.sources || [item.source]).map(source=>source.kind==='channel'
      ? {...source,scope,repo:deps.repo,text:dashboardExcerpt(source.text || item.text)} : source);
    return {...item,text:item.sources ? item.text : dashboardExcerpt(item.text),sources,source:sources[0]};
  }
  async function generate(agent,rows,stillCurrent) {
    modelRuns++;
    const generated=await briefing(agent,rows,stillCurrent);
    assert(Array.isArray(generated.items) && generated.items.length<=3,'Invalid briefing size');
    const sources=new Map(rows.map(row=>[row.key,row]));
    const items=generated.items.map(({text,keys})=>{
      assert(typeof text==='string' && text.trim() && Array.isArray(keys) && keys.length,'Invalid briefing item');
      const refs=distinct(keys).map(key=>{assert(sources.has(key),'Unavailable briefing source');return sources.get(key);});
      return {text:text.trim(),source:refs[0],sources:refs};
    });
    return {...generated,items};
  }

  async function runCheck(module,now,stillCurrent) {
    const id=module.instanceId, state=stateFor(id);
    const store=patch=>{if(stillCurrent()) commit(patchCard(saved,id,patch));};
    const check=(checkStatus,details={})=>store({lastAttempt:now,checked:{...state.checked,checkStatus,
      modelError:false,assistantRequired:false,unavailable:[],...details}});
    if (!module.agentId || !deps.hasAgent(module.agentId)) {
      check('assistant-required',{assistantRequired:true});return;
    }
    // Old versions marked a whole read as consumed. Only their cited rows prove processing.
    const progress=state.coverageVersion===2 ? state : {...blankProgress,
      seen:Object.fromEntries((state.brief?.items || []).flatMap(item=>(item.sources || [item.source]).map(row=>[row.key,signature(row)])))};
    const start=source=>progress.covered[source] ?? ((state.enabledAt || state.lastAttempt || now)-hour);
    const scan=progress.channelScan;
    const cutoff=now-24*hour;
    // Retain the time window of graph rows we already read but could not submit.
    // After a long sleep drain that bounded window, then resume the normal lookback.
    const retained=progress.graphBacklog ?? (!module.channel && progress.checked?.pendingCount>0 && progress.covered.graph!=null
      ? {since:progress.covered.graph,until:state.lastAttempt} : null);
    const draining=module.graph && retained && retained.since<cutoff;
    const graphEnd=draining ? retained.until : now;
    const floor=source=>{
      if (source==='channel' && scan) return scan.since;
      if (source==='graph' && draining) return retained.since;
      return Math.max(cutoff,start(source));
    };
    const [channel,graph]=await Promise.allSettled([
      module.channel ? channelRows(channelsOf(module),{since:Math.floor(floor('channel')/1000),
        until:scan?.until ?? Math.floor(now/1000),...(scan?.before_id && {before_id:scan.before_id})}) : [],
      module.graph ? graphRows(module,floor('graph'),graphEnd,true,floor('graph')===progress.covered.graph ? progress.boundary || [] : []) : [],
    ]);
    if (!stillCurrent()) return;
    const unavailable=[channel.status==='rejected' && 'channel',graph.status==='rejected' && 'graph'].filter(Boolean);
    if (unavailable.length) {check('unavailable',{unavailable});return;}

    const graphClipped=graph.value.length>25, channelClipped=channel.value.length>=100;
    const rawChannel=channel.value.filter(row=>row.stamp>=floor('channel') && row.stamp<=now).map(publicRow);
    const groups=[rawChannel,graph.value.slice(0,25)].map(rows=>rows.filter(row=>progress.seen[row.key]!==signature(row)).sort(byTime));
    const batch=[];
    // Each source makes progress even if its neighbour sees a burst.
    for (let index=0;batch.length<6 && groups.some(rows=>index<rows.length);index++) {
      for (const rows of groups) if (rows[index] && batch.length<6) batch.push(rows[index]);
    }
    const pendingCount=groups[0].length+groups[1].length-batch.length;
    const coverageGaps={};
    for (const [source,enabled] of [['graph',module.graph],['channel',module.channel]]) {
      if (enabled && floor(source)>start(source) && !(source==='graph' && draining))
        coverageGaps[source]={from:start(source),to:floor(source)};
    }
    const partial=channelClipped || graphClipped || !!scan?.before_id || !!(scan && scan.end<now) ||
      graphEnd<now || Object.keys(coverageGaps).length>0;
    try {
      const agent=batch.length ? await deps.resolveAgent(module.agentId) : state.agent;
      if (!stillCurrent()) return;
      if (batch.length && (!agent || agent.agent!==module.agentId)) {
        check('assistant-required',{assistantRequired:true});return;
      }
      const generated=batch.length ? await generate(agent,batch,stillCurrent) : null;
      const items=generated?.items ?? null;
      if (!stillCurrent()) return;
      const seen={...progress.seen,...Object.fromEntries(batch.map(row=>[row.key,signature(row)]))};
      const covered={...progress.covered};
      let boundary=progress.boundary || [];
      let channelScan=scan || null;
      let channelEdge=progress.channelEdge || null;
      let edge=scan?.edge || {};
      const graphBatch=batch.filter(row=>row.kind==='graph');
      if (graphBatch.length) {
        const stamp=graphBatch.at(-1).stamp;
        boundary=distinct([...(covered.graph===stamp?boundary:[]),...graphBatch.filter(row=>row.stamp===stamp).map(row=>row.id)]);
        covered.graph=stamp;
      }
      if (module.graph && !graphClipped && groups[1].length===graphBatch.length && graphEnd> (covered.graph ?? 0)) {
        covered.graph=graphEnd;boundary=[];
      }
      const firstPending=graph.value.filter(row=>seen[row.key]!==signature(row)).sort(byTime)[0];
      const graphBacklog=firstPending ? {since:firstPending.stamp,until:graphEnd} : null;
      const channelCount=batch.length-graphBatch.length;
      if (module.channel) {
        const end=scan?.end ?? now;
        const topSecond=Math.floor(end/1000)*1000;
        // Relay cursors have second precision. Retain processed IDs at that boundary across pages.
        edge={...(channelEdge?.stamp===topSecond ? channelEdge.seen : {}),...edge,...Object.fromEntries(rawChannel.filter(row=>row.stamp===topSecond && seen[row.key]).map(row=>[row.key,seen[row.key]]))};
        const window={end,since:floor('channel'),edge};
        if (groups[0].length>channelCount) {
          channelScan={until:Math.floor(end/1000),...scan,...window};
        } else if (channelClipped) {
          const last=[...channel.value].sort(newest).at(-1);
          channelScan={...window,until:Math.floor(last.stamp/1000),before_id:last.id};
        } else {
          covered.channel=topSecond;
          channelEdge={stamp:topSecond,seen:edge};
          channelScan=null;
        }
      }
      // Only current overlap needs hashes. Earlier, contiguous rows are behind the cursor.
      const keep=new Set([...rawChannel.filter(row=>row.stamp>=(covered.channel ?? 0)),
        ...graph.value.filter(row=>row.stamp>=(covered.graph ?? 0))].map(row=>row.key));
      const overlap={...channelEdge?.seen,...edge,...Object.fromEntries(Object.entries(seen).filter(([key])=>keep.has(key)))};
      const brief=items===null ? state.brief : {items,generatedAt:now,from:Math.min(...batch.map(row=>row.stamp)),
        to:Math.max(...batch.map(row=>row.stamp)),covered,agentId:agent.agent,agentName:agent.name,model:generated.model,effort:generated.effort};
      store({coverageVersion:2,seen:overlap,covered,boundary,graphBacklog,channelScan,channelEdge,brief,...(agent && {agent}),lastAttempt:now,
        checked:{checkStatus:items===null?'unchanged':items.length?'generated':'no-highlights',pendingCount,partial,coverageGaps}});
    } catch (error) {
      if (stillCurrent()) {
        if (!deps.hasAgent(module.agentId)) check('assistant-required',{assistantRequired:true});
        else if (error.code==='sources-unavailable') check('unavailable',{unavailable:error.kinds});
        else check('model-error',{modelError:true});
      }
    }
  }
  function schedule() {
    clearTimeout(dueTimer);
    if (closing || !started) return;
    const waiting=layout().filter(row=>active(row) && !pending.has(row.instanceId));
    if (waiting.length) dueTimer=setTimeout(wake,Math.max(0,Math.min(...waiting.map(row=>dueAt(row.instanceId)))-Date.now()));
  }
  function tick(now=Date.now(),manual=false,instanceId=manual?'briefing':null) {
    if (closing) return Promise.resolve();
    const checks=[];
    for (const module of layout().filter(active)) {
      const id=module.instanceId;
      if (instanceId && instanceId!==id) continue;
      const underway=pending.get(id);
      if (underway) {checks.push(underway.promise);continue;}
      if (!manual && now<dueAt(id)) continue;
      const job={};
      pending.set(id,job);
      const stillCurrent=()=>!closing && pending.get(id)===job;
      job.promise=runCheck(module,now,stillCurrent).finally(()=>{
        if (!stillCurrent()) return;
        pending.delete(id);schedule();
        for (const win of deps.windows()) win.webContents.send('buzz-dashboard-updated');
      });
      checks.push(job.promise);
    }
    schedule();
    return Promise.all(checks);
  }

  function pinQuery(win,repo,queryId,title) {
    assert(repo===deps.repo && graphForWindow(win)===repo && uuid.test(queryId),'Choose a query in this graph');
    const card={instanceId:randomUUID(),type:'query',queryId,title:String(title || '').trim(),enabled:true};
    commit({...saved,modules:[...layout(),card]});
    return {instanceId:card.instanceId};
  }
  async function configure(win,incoming,agent,originalLayout) {
    assert(Array.isArray(incoming),'Invalid dashboard layout');
    const rows=incoming.map(instance);
    assert(new Set(rows.map(row=>row.instanceId)).size===rows.length &&
      defaults.every(id=>rows.some(row=>row.instanceId===id && row.type===id)),'Missing or duplicate dashboard card');
    const currentGraph=graphForWindow(win);
    assert(currentGraph===deps.repo,'Graph unavailable');
    const available=rows.some(row=>row.channel && channelsOf(row).length) ? (await listChannels()).map(row=>row.id) : [];
    const next=rows.map(row=>{
      const {instanceId,type,enabled,graph,pageId,pageTitle,queryId}=row;
      const spec=Object.hasOwn(types,type) && types[type];
      assert(spec && (defaults.includes(instanceId) ? instanceId===type : spec.repeatable && uuid.test(instanceId)),'Invalid dashboard card');
      const title=typeof row.title==='string' && row.title.trim();
      const card={instanceId,type,enabled:enabled===true,...(title && {title})};
      if (spec.sources.includes('query')) {
        assert(uuid.test(queryId),'Choose a query in this graph');
        return {...card,queryId};
      }
      assert(!graph || (spec.sources.includes('graph') && graph===currentGraph),'Invalid graph source');
      const channel=row.channel===true;
      const selected=channel ? distinct(channelsOf(row)) : [];
      assert(selected.every(id=>available.includes(id)),'Channel unavailable');
      assert(!pageId || uuid.test(pageId),'Choose an available page');
      return {...card,channel,graph:graph || null,channelIds:selected,
        ...(type==='briefing' && {agentId:Object.hasOwn(row,'agentId') ? row.agentId || null
          : (instanceId==='briefing' && (saved.agent?.agent || agent?.agent)) || null}),
        channelId:selected.length===1?selected[0]:null,...(graph && pageId && {pageId,pageTitle}),
        ...(spec.sources.includes('followed') && row.followedOnly && {followedOnly:true})};
    });
    assert(graphForWindow(win)===currentGraph,'Graph changed');
    assert(!originalLayout || originalLayout===layoutRevision(),'Dashboard layout changed');
    const previous=layout(), previousById=new Map(previous.map(row=>[row.instanceId,row]));
    let updated={...saved,modules:next,briefings:{...saved.briefings}};
    const changed=new Set();
    for (const row of next.filter(row=>row.type==='briefing')) {
      const id=row.instanceId,before=previousById.get(id);
      if (sourceScope(before)!==sourceScope(row)) {
        updated=patchCard(updated,id,{...blankProgress,brief:null,coverageVersion:2,lastAttempt:0,enabledAt:Date.now()});
      }
      if (!before || before.agentId!==row.agentId) {
        const selected=agent?.agent===row.agentId ? agent : null;
        updated=patchCard(updated,id,{agent:selected,checked:{...((id==='briefing'?updated:updated.briefings[id])?.checked),
          modelError:false,assistantRequired:false}});
      }
      if (briefScope(before)!==briefScope(row) || before?.agentId!==row.agentId) changed.add(id);
    }
    for (const row of previous.filter(row=>row.type==='briefing' && !next.some(after=>after.instanceId===row.instanceId))) {
      changed.add(row.instanceId);delete updated.briefings[row.instanceId];
    }
    commit(updated);
    for (const id of changed) pending.delete(id);
    schedule();
  }
  const layoutRevision=()=>createHash('sha256').update(JSON.stringify(layout())).digest('hex');
  async function readSnapshot(current,only) {
    assert(current===deps.repo,'Dashboard source is outside this graph');
    const modules=layout(),revision=layoutRevision(),now=Date.now();
    const reads=new Map();
    function read(key,fn) {
      if (!reads.has(key)) reads.set(key,Promise.resolve().then(fn).then(items=>({items}),()=>({items:[],failed:true})));
      return reads.get(key);
    }
    const activity=modules.filter(row=>row.enabled && (!only || row.instanceId===only) && ['inbox','recent'].includes(row.type));
    const cards=Object.fromEntries(await Promise.all(activity.map(async row=>{
      const ids=[...channelsOf(row)].sort();
      const [channel,graph]=await Promise.all([
        row.channel ? read('channel:'+ids.join(','),()=>channelRows(ids)) : {items:[]},
        row.graph ? read('graph:'+row.pageId,()=>graphRows(row,now-24*hour,now)) : {items:[]},
      ]);
      const missingSources=[channel.failed && 'channel',graph.failed && 'graph'].filter(Boolean);
      let items;
      if (row.type==='inbox') {
        try {items=await inboxRows(channel.items);} catch {items=[];missingSources.push('channel');}
      } else {
        items=[...graph.items,...channel.items.map(publicRow)];
      }
      // A followed card is finalized in the authenticated chat session before applying its preview limit.
      const followedOnly=row.type==='recent' && row.channel && row.followedOnly===true;
      items.sort(newest);
      return [row.instanceId,{items:followedOnly?items:items.slice(0,7),missingSources,...(followedOnly && {followedOnly})}];
    })));
    const briefCards=modules.filter(row=>row.type==='briefing' && row.enabled && (!only || row.instanceId===only));
    await Promise.all(briefCards.map(async module=>{
      const id=module.instanceId, state=stateFor(id);
      const stored=state.brief;
      const visible=stored ? await deps.visibleItems(stored.items.map((item,sourceIndex)=>({...normalizeItem(item),sourceIndex}))) : {items:[],missing:[]};
      const gone=!!active(module) && (!module.agentId || !deps.hasAgent(module.agentId));
      cards[id]={agent:state.agent && {agent:state.agent.agent,name:state.agent.name,type:state.agent.type,model:state.agent.model},
        brief:stored && {...stored,items:visible.items},lastChecked:state.lastAttempt,...state.checked,
        unavailable:distinct([...(state.checked?.unavailable || []),...visible.missing]),
        assistantRequired:gone || !!state.checked?.assistantRequired,...(gone && {checkStatus:'assistant-required'})};
    }));
    return {types,modules,layoutRevision:revision,cards,channels:only ? [] : await listChannels().catch(()=>[]),activeGraph:current,activeName:graphName(current),
      ...cards.briefing,
      inbox:cards.inbox?.items || [],recent:cards.recent?.followedOnly ? [] : cards.recent?.items || [],
      inboxUnavailable:!!cards.inbox?.missingSources.length,recentUnavailable:!!cards.recent?.missingSources.length};
  }
  const wake=()=>void tick().catch(error=>console.error('Isolated briefing check:',error.message));
  function start() {
    if (started || closing) return;
    started=true;
    app.whenReady().then(()=>{if (!closing) {powerMonitor.on('resume',wake);schedule();}});
  }
  async function readModule(id) {
    assert(defaults.includes(id),'Unknown dashboard module');
    const module=layout().find(row=>row.instanceId===id);
    if (!module?.enabled) return {state:'disabled',items:[]};
    if (module.graph && module.graph!==deps.repo) throw Error('Dashboard source is outside this graph');
    const data=await readSnapshot(deps.repo,id);
    if (id==='briefing') {
      const {brief,lastChecked,checkStatus,pendingCount,partial,modelError,unavailable,coverageGaps}=data;
      return {state:unavailable?.length ? (brief?.items.length ? 'partial' : 'unavailable') : modelError || data.assistantRequired ? 'unavailable' : brief?.items.length ? 'ready' : 'empty',
        lastChecked,generatedAt:brief?.generatedAt ?? null,from:brief?.from ?? null,to:brief?.to ?? null,covered:brief?.covered ?? null,
        checkStatus:checkStatus || null,pendingCount:pendingCount || 0,partial:!!partial,coverageGaps:coverageGaps || {},missingSources:unavailable || [],items:(brief?.items || []).map(({sourceIndex,...item})=>item)};
    }
    const {items,missingSources,followedOnly}=data.cards[id];
    return {state:missingSources.length?(items.length?'partial':'unavailable'):items.length?'ready':'empty',checkedAt:Date.now(),missingSources,items,...(followedOnly && {followedOnly})};
  }
  return {start,snapshot:win=>readSnapshot(graphForWindow(win)),readModule,configure,pinQuery,tick,
    async selectBriefing(generatedAt,index,id='briefing') {
      const module=layout().find(row=>row.instanceId===id),brief=stateFor(id).brief;
      assert(module?.enabled && module.type==='briefing' && brief?.generatedAt===generatedAt,'Open the current briefing');
      const items=Number.isInteger(index)?[brief.items[index]]:brief.items;
      assert(items.every(Boolean),'Briefing item unavailable');
      const visible=await deps.visibleItems(items.map(normalizeItem));
      assert(visible.items.length===items.length,'Briefing source unavailable');
      return {instanceId:id,scope:briefScope(module),items:visible.items};
    },
    selectedSources(selection) {
      const module=layout().find(row=>row.instanceId===(selection?.instanceId || 'briefing'));
      if (!selection || selection.scope!==briefScope(module)) return [];
      return selection.items.flatMap(item=>item.sources || [item.source]);
    },
    inspection:()=>({modelRuns,checked:saved.checked,saved,running:pending.size>0}),
    async close(){closing=true;clearTimeout(dueTimer);powerMonitor.removeListener('resume',wake);},
  };
};
