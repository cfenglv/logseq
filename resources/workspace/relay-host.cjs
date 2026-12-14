'use strict';

const assert = require('node:assert/strict');
const {app,BrowserWindow} = require('electron');
const fs=require('node:fs'),path=require('node:path');
const {sign} = require('./relay-client.cjs');
const {WebSocket,directMessageEvent,directMessageReceipt,decodeReadState,signReadState,validReadStateEvent} = require('./buzz-runtime.cjs');

module.exports = function mountRelay(status) {
  const homeFile=path.join(status.profile,'assistant-home');
  const setup={get viewer(){return status.identity.viewer},origin:fs.existsSync(homeFile)?fs.readFileSync(homeFile,'utf8'):null};
  const spaces=require('./graph-spaces.cjs')(status);
  async function identityHome(repo){
    if(!setup.origin){
      const space=await spaces.resolve(repo);
      if(!space)throw Error('Open a graph with workspace access.');
      if(!setup.origin){
        fs.writeFileSync(homeFile,space.origin,{mode:0o600,flag:'wx'});
        setup.origin=space.origin;
      }
    }
    return {repo,origin:setup.origin,viewer:setup.viewer};
  }
  const sockets = new Map();
  const writes = new Set([5, 7, 9, 1111, 20002, 22242, 30078, 40003]);
  const authPaths = new Set(['/query', '/events', '/profiles/search']);

  let stopping = false;
  status.handle('workspace-relay', async (event, operation, repo, input) => {
    const content = event.sender;
    assert(BrowserWindow.fromWebContents(content) && event.senderFrame === content.mainFrame,
      'Invalid workspace Relay sender');
    if (stopping) return null;
    if (operation === 'identity-home') return identityHome(status.activeGraph(content));
    if (operation!=='close') status.requireGraph(content,repo);
    const needsDirectory = ['ready','access','members','open-direct'].includes(operation);
    if(operation==='close' && !spaces.byGraph.has(repo.toLowerCase()))return;
    let space;
    const ownKey=status.identity.key;
    try {space = needsDirectory ? await spaces.resolve(repo,operation==='ready') : spaces.get(repo);}
    catch(e){
      if(e.code==='chat-identity-conflict' && operation==='ready')return {issue:e.code};
      if(e.code==='graph-access-denied' && operation==='ready')return {issue:'graph-access-denied'};
      if(e.code==='graph-access-denied' && operation==='access')return false;
      throw e;
    }
    if (space && !space.graphId && ['access','ready','members','open-direct'].includes(operation)) {
      const probe=await space.signedRequest(ownKey,'POST','/query',JSON.stringify([{kinds:[9],limit:1}]));
      if(probe.status===403){
        if(operation==='ready')return {issue:'graph-access-denied'};
        if(operation==='access')return false;
        throw Error('Chat access ended.');
      }
      if(probe.status!==200)throw Error('Chat membership is unavailable.');
    }
    if(operation==='access')return Boolean(space);
    if (!space && operation === 'ready') return {issue:'graph-unbound'};
    if (!space) throw Error('Chat access to this graph is unavailable.');
    if (operation === 'members') return space.displayMembers;
    const {origin, signedRequest, avatarRequest} = space;
    const liveUrl = origin.replace(/^https/,'wss');
    switch (operation) {
      case 'ready': {
        const info = await signedRequest(ownKey,'GET','/',null,{Accept:'application/nostr+json'});
        const metadata = JSON.parse(info.bytes.toString());
        assert(info.status === 200 && metadata.read_state_snapshot?.community_id === space.communityId, 'Unexpected chat community');
        if (space.graphId) {
          const probe=await signedRequest(ownKey,'POST','/query',JSON.stringify([{kinds:[9],limit:1}]));
          if(probe.status!==200)throw Error('The current chat community is unavailable.');
        }
        return {origin,viewer:setup.viewer,author:metadata.self,readSnapshot:metadata.read_state_snapshot,repo:space.repo,members:space.displayMembers,liveDirectory:Boolean(space.graphId)};
      }
      case 'open-direct': {
        assert(Array.isArray(input) && input.length === 1 && /^[0-9a-f]{64}$/.test(input[0]) && input[0] !== setup.viewer,
          'Choose one other person.');
        assert(space.displayMembers.some(person => person.pubkey === input[0] && (!person.agentOwner || person.agentOwner === setup.viewer)),
          'Recipient unavailable in this graph');
        const command = directMessageEvent({pubkeys:input},setup.viewer,ownKey);
        const response = await signedRequest(ownKey, 'POST', '/events', JSON.stringify(command));
        assert(response.status === 200, 'The direct message could not be opened.');
        return directMessageReceipt(response.bytes.toString(),command.id).channelId;
      }
      case 'decode-read-state': return decodeReadState(input,ownKey);
      case 'sign-read-state': return signReadState(input,ownKey);
      case 'publish-read-state': {
        const event = validReadStateEvent(input,ownKey);
        const result = await signedRequest(ownKey,'POST','/events',JSON.stringify(event));
        return {status:result.status,body:result.bytes.toString()};
      }
      case 'read-attachment': {
        assert(typeof input === 'string' && /^\/media\/[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?$/.test(input),
          'Choose an attachment from this graph.');
        const result = await avatarRequest(ownKey,'GET',input);
        assert(result.status === 200, 'Unable to read this attachment.');
        return {bytes:result.bytes, type:result.headers['content-type']};
      }
      case 'upload': {
        const bytes = Buffer.from(input.bytes);
        assert((input.type.startsWith('image/') || input.type === 'application/pdf') && bytes.length && bytes.length <= 50*1024*1024);
        const result = await avatarRequest(ownKey,'PUT','/upload',bytes,input.type);
        return {status:result.status,body:result.bytes.toString()};
      }
      case 'sign': {
        assert(writes.has(input.kind), 'Unsupported conversation event kind '+Number(input.kind));
        return sign(ownKey, input);
      }
      case 'request': {
        const url = new URL(input.url);
        assert(url.origin === origin && authPaths.has(url.pathname) && !url.search, 'Invalid workspace Relay request');
        const result = await signedRequest(ownKey, 'POST', url.pathname, input.body);
        return {status:result.status, headers:result.headers, body:result.bytes.toString()};
      }
      case 'open': {
        assert(input.url === liveUrl && Number.isSafeInteger(input.id), 'Invalid conversation socket');
        const key = content.id + ':' + space.communityId + ':' + input.id;
        assert(!sockets.has(key), 'This conversation socket is already open');
        const socket = new WebSocket(liveUrl,{followRedirects:false});
        sockets.set(key, socket);
        const emit = (type, data) => {
          if (status.owns(content) && status.activeGraph(content)===space.repo) content.send('workspace-relay-event', {id:input.id, type, data});
        };
        const close = () => socket.terminate();
        content.once('destroyed', close);
        socket.on('open', () => emit('open'));
        socket.on('message', data => emit('message', data.toString()));
        socket.on('error', () => emit('error'));
        socket.on('close', (code, reason) => {
          sockets.delete(key);
          content.removeListener('destroyed', close);
          emit('close', {code, reason:reason.toString()});
        });
        return true;
      }
      case 'send': {
        const socket = sockets.get(content.id + ':' + space.communityId + ':' + input.id);
        if (socket?.readyState === WebSocket.OPEN) socket.send(input.data);
        return true;
      }
      case 'close':
        sockets.get(content.id + ':' + space.communityId + ':' + input.id)?.close();
        return true;
      default: throw Error('Unknown workspace conversation operation');
    }
  });

  app.on('before-quit', () => {
    stopping = true;
    sockets.forEach(socket => socket.terminate());
  });
  status.relay = {
    setup,spaces,identityHome,
    liveCount: () => sockets.size,
  };
};
