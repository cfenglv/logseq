'use strict';
const {app, BrowserWindow, dialog, safeStorage} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {finalizeEvent, getPublicKey, nip44, verifyEvent} = require('./buzz-runtime.cjs');

// A local signed envelope for the receiving device. Never send it to a relay.
const filters = [{name:'Logseq Chat', extensions:['logseq-chat']}];
const kind = 20000;
function seal(identity, owner, recipient) {
  const shared = nip44.v2.utils.getConversationKey(identity.key, recipient);
  try {
    const payload = JSON.stringify({owner, recipient, key:Buffer.from(identity.key).toString('hex')});
    return finalizeEvent({kind, created_at:Math.floor(Date.now()/1000), tags:[['p',recipient]],
      content:nip44.v2.encrypt(payload,shared)},identity.key);
  } finally { shared.fill(0); }
}

function open(event, identity, owner, pubkey) {
  if (event.kind !== kind || event.pubkey !== pubkey || !verifyEvent(event)) throw Error('Invalid chat transfer');
  const shared = nip44.v2.utils.getConversationKey(identity.key, pubkey);
  try {
    const data = JSON.parse(nip44.v2.decrypt(event.content,shared));
    const key = Uint8Array.from(Buffer.from(data.key,'hex'));
    if (data.owner !== owner || data.recipient !== identity.viewer || getPublicKey(key) !== pubkey)
      throw Error('Chat identity mismatch');
    return key;
  } finally { shared.fill(0); }
}

module.exports = async function transfer(ctx, sender, session, action, repo, recipient) {
  const {identity, owner, relay:{spaces}} = ctx;
  const win = BrowserWindow.fromWebContents(sender);
  const check = async () => {
    await ctx.checkSender(sender);
    ctx.requireGraph(sender,repo);
    if (identity !== ctx.identity) throw Error('Chat identity changed');
  };
  ctx.requireGraph(sender,repo);
  const id = await spaces.rtcId(repo);
  const directory = id && await spaces.directory(repo,id,session);
  const pubkey = directory?.members.find(m=>m.userId===session.id)?.pubkey;
  if (!pubkey) return null;
  await check();
  const original = pubkey===identity.viewer;
  if (action==='status') return {original, receiver:identity.viewer};
  if (action==='export' && original && typeof recipient==='string' && /^[a-f0-9]{64}$/.test(recipient) && recipient!==pubkey) {
    const zh = app.getLocale().startsWith('zh');
    const {response} = await dialog.showMessageBox(win,{
      type:'warning', defaultId:0, cancelId:0,
      buttons:zh ? ['取消','导出加密文件'] : ['Cancel','Export encrypted file'],
      message:zh ? '请核对新设备上的接收码。该设备将能以你的身份发送消息。' :
        'Check this code on your new device. That device will be able to send messages as you.',
      detail:recipient
    });
    if (response!==1) return false;
    const {canceled,filePath} = await dialog.showSaveDialog(win,{defaultPath:'Logseq.logseq-chat',filters});
    if (canceled) return false;
    await check();
    fs.writeFileSync(filePath,JSON.stringify(seal(identity,owner,recipient)),{mode:0o600});
    return true;
  }
  if (action!=='import' || original) throw Error('Invalid chat transfer');
  const {canceled,filePaths} = await dialog.showOpenDialog(win,{properties:['openFile'],filters});
  if (canceled) return false;
  const file = filePaths[0];
  if (fs.statSync(file).size>8192) throw Error('Invalid chat transfer');
  const key = open(JSON.parse(fs.readFileSync(file,'utf8')),identity,owner,pubkey);
  await check();
  if (await spaces.bind(id,session,key)!==200) throw Error('Chat transfer unavailable');
  await check();
  const local = path.join(ctx.profile,'chat-identity');
  fs.writeFileSync(local+'.tmp',safeStorage.encryptString(Buffer.from(key).toString('hex')),{mode:0o600});
  fs.renameSync(local+'.tmp',local);
  ctx.identity = {key,viewer:pubkey};
  return true;
};
