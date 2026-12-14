'use strict';
const {app,BrowserWindow,ipcMain,safeStorage}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const crypto=require('node:crypto');

const channels=['workspace-relay','workspace-agent','buzz-workspace','workspace-cli-host','workspace-identity'];
const storageRead="({token:localStorage.getItem('id-token'),base:localStorage.getItem('sync-server-url')})";
function logseqDocument(raw) {
  try {
    const url=new URL(raw);
    return url.protocol==='lsp:' && url.host==='logseq.com' && ['/','/index.html'].includes(url.pathname);
  } catch {return false;}
}
async function sessionFor(sender) {
  if (sender.isDestroyed() || !logseqDocument(sender.getURL())) throw Error('Open the Logseq workspace.');
  const {token,base}=await sender.executeJavaScript(storageRead);
  if (!token || !base) throw Error('Sign in to a workspace server to use chat.');
  const url=new URL(base);
  if (url.username || url.password || (url.protocol!=='https:' &&
       !(url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw Error('Invalid workspace server.');
  const id=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).sub;
  if (typeof id!=='string' || !id) throw Error('Sign in to the workspace again.');
  return {id,idToken:token,base:url.href.replace(/\/$/,'')};
}
function owner(session) {
  return crypto.createHash('sha256').update(JSON.stringify([session.base,session.id])).digest('hex');
}
function identity(profile) {
  const {generateSecretKey,getPublicKey}=require('./buzz-runtime.cjs');
  fs.mkdirSync(profile,{recursive:true,mode:0o700});
  if (!safeStorage.isEncryptionAvailable()) throw Error('Unlock the system keychain for workspace chat.');
  const file=path.join(profile,'chat-identity');
  if (!fs.existsSync(file)) {
    const bytes=safeStorage.encryptString(Buffer.from(generateSecretKey()).toString('hex'));
    fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  }
  const key=Uint8Array.from(Buffer.from(safeStorage.decryptString(fs.readFileSync(file)),'hex'));
  return {key,viewer:getPublicKey(key)};
}
module.exports=function installWorkspace(native) {
  const contexts=new Map(), bindings=new WeakMap();
  const {core,db}=native;
  function windowRuntime(sender) {
    const win=BrowserWindow.fromWebContents(sender);
    if (!win) return null;
    const state=core.deref(core.get(db.manager,core.keyword('state')));
    const repo=core.get_in(state,core.vector(core.keyword('window->repo'),win.id));
    return core.get_in(state,core.vector(core.keyword('repos'),repo,core.keyword('runtime')));
  }
  const activeGraph=sender=>core.get(windowRuntime(sender),core.keyword('repo'));
  function statusFor(key,session) {
    const profile=path.join(app.getPath('userData'),'workspace',key);
    const deviceFile=path.join(app.getPath('userData'),'workspace-device.json');
    const handlers=new Map();
    const status={owner:key,base:session.base,profile,identity:identity(profile),native,
      resources:app.getAppPath(),activeGraph,device:fs.existsSync(deviceFile)?JSON.parse(fs.readFileSync(deviceFile,'utf8')):{},
      handle:(name,fn)=>handlers.set(name,fn),handlers,
      owns:sender=>!sender.isDestroyed() && bindings.get(sender)?.key===key && logseqDocument(sender.getURL()),
      runtimeFor(repo) {
        const win=status.windows().find(w=>activeGraph(w.webContents)?.toLowerCase()===repo.toLowerCase());
        return win && windowRuntime(win.webContents);
      },
      requireGraph:(sender,repo)=>{
        if (typeof repo!=='string'||activeGraph(sender)?.toLowerCase()!==repo.toLowerCase()) throw Error('The active graph changed.');
      },
      async checkSender(sender){
        if(!status.owns(sender)||owner(await sessionFor(sender))!==key)throw Error('The current account changed.');
      },
      windows:()=>BrowserWindow.getAllWindows().filter(w=>status.owns(w.webContents)),
      async currentSession() {
        for(const win of status.windows()){
          const value=await sessionFor(win.webContents);
          if(owner(value)===key) return value;
        }
        throw Error('This account is no longer active.');
      }};
    require('./relay-host.cjs')(status);
    require('./agent-host.cjs')(status);
    require('./workspace-host.cjs')(status);
    return status;
  }
  const registered=new WeakSet();
  function registerMedia(ses) {
    if(registered.has(ses))return;
    registered.add(ses);
    ses.protocol.handle('buzz-media',async req=>{
      const url=new URL(req.url), hit=/^\/([0-9a-f-]{36})(\/media\/[0-9a-f]{64}(?:\.(?:thumb\.webp|[a-z0-9]{1,8}))?)$/.exec(url.pathname);
      if (url.host!=='localhost'||!hit)return new Response(null,{status:404});
      for(const win of BrowserWindow.getAllWindows()){
        try {
          const sender=win.webContents,bound=bindings.get(sender),ctx=contexts.get(bound?.key);
          if (!ctx||sender.session!==ses||owner(await sessionFor(sender))!==ctx.owner)continue;
          const repo=activeGraph(sender);
          if (!repo||ctx.relay.spaces.byGraph.get(repo.toLowerCase())?.communityId!==hit[1])continue;
          const space=await ctx.relay.spaces.resolve(repo);
          if(space?.communityId!==hit[1])continue;
          const result=await space.avatarRequest(ctx.identity.key,'GET',hit[2]);
          return new Response(result.bytes,{status:result.status,headers:{'content-type':result.headers['content-type']}});
        } catch { /* The window may have switched account or graph. */ }
      }
      return new Response(null,{status:404});
    });
  }
  async function contextFor(sender,value){
    const key=owner(value),previous=bindings.get(sender);
    if(previous?.key!==key||previous.token!==value.idToken){
      bindings.delete(sender);
      const result=await fetch(value.base+'/user/profile',{redirect:'error',headers:{authorization:'Bearer '+value.idToken}});
      if(!result.ok||(await result.json())['user-id']!==value.id)throw Error('Workspace sign-in has expired.');
      const current=await sessionFor(sender);
      if(owner(current)!==key||current.idToken!==value.idToken)throw Error('The current account changed.');
      bindings.set(sender,{key,token:value.idToken});
    }
    let ctx=contexts.get(key);
    if(!ctx){ctx=statusFor(key,value);contexts.set(key,ctx);}
    registerMedia(sender.session);
    return ctx;
  }
  ipcMain.on('workspace-available',event=>{
    const sender=event.sender;
    const available=event.senderFrame===sender.mainFrame && logseqDocument(event.senderFrame.url);
    event.returnValue=available;
    // A journal with collapsed chat and Agent panes makes no workspace calls.
    // Restore existing accounts so their graph watcher can start due briefings.
    if(available)sender.once('did-finish-load',async()=>{
      const value=await sessionFor(sender).catch(()=>null);
      if(!value || !fs.existsSync(path.join(app.getPath('userData'),'workspace',owner(value),'chat-identity')))return;
      await contextFor(sender,value).catch(()=>console.warn('Workspace unavailable at startup.'));
    });
  });
  for(const name of channels)ipcMain.handle(name,async(event,...args)=>{
    const sender=event.sender;
    if(event.senderFrame!==sender.mainFrame||!logseqDocument(event.senderFrame.url))throw Error('Main Logseq window required.');
    const value=await sessionFor(sender).catch(error=>{bindings.delete(sender);throw error;});
    const ctx=await contextFor(sender,value);
    if(name==='workspace-identity')return require('./identity-transfer.cjs')(ctx,sender,value,...args);
    if(name==='workspace-agent')await ctx.relay.identityHome(activeGraph(sender));
    return ctx.handlers.get(name)(event,...args);
  });
};
