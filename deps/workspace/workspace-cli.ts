import {addressedMember} from './workspace-member-label';
import {finishCliCard} from "./workspace-dashboard";

import {api, connection, type Community} from "./workspace-connection";
import {isTransientFailure,readErrorKind} from "./src/features/relay/errors";
import {foldMessages} from "./src/features/relay/fold";
import {threadReference} from "./src/features/relay/thread-reference";
import type {ChannelSummary} from "./src/features/relay/contracts";

type Options = Record<string,string>;
type Request = {root:string; graph:string; command:string; input:Options};
const eventId = /^[0-9a-f]{64}$/;
const reject = (code:string,message:string):never => { throw Object.assign(new Error(message),{code}); };
function onChange<T>(subscribe:(f:()=>void)=>()=>void, read:()=>T|undefined, failure:string):Promise<T> {
  return new Promise((resolve,stop) => {
    let detach=()=>{};
    const timer=setTimeout(()=>{detach();stop(new Error(failure));},10000);
    const check=()=>{try {const v=read();if(v!==undefined){clearTimeout(timer);detach();resolve(v);}}
      catch(e){clearTimeout(timer);detach();stop(e);}};
    detach=subscribe(check);check();
  });
}
function member(room:Community,key:string) { return room.members.find(item=>item.pubkey===key); }
function visible(row:ChannelSummary,room:Community) {
  if(row.archived || row.pending) return false;
  if(row.channelType==="dm") return row.members?.length===2 && row.members.includes(room.session.viewer!) && row.members.every(id=>!!member(room,id));
  return row.channelType==="stream" || row.channelType==="forum";
}
function conversation(row:ChannelSummary,room:Community) {
  const peer=row.channelType==="dm" && member(room,row.members.find(id=>id!==room.session.viewer)!);
  return {id:row.id,kind:row.channelType,name:peer?peer.name:row.name,...(peer&&{memberId:peer.userId})};
}
async function roster(room:Community) {
  const store=room.session.channels;
  store.ensureList();
  const list=await onChange(f=>store.subscribeList(f),()=>{
    const list=store.list();
    if(list.status==="ready" && (list.rosterAsOf!==undefined || list.coverage==="partial" || store.cachedOnly)
      && !list.channels.some(row=>row.metadataPending && !row.channelType))return list;
    if(list.status==="error" || list.status==="unavailable")reject("chat-unavailable","The graph's chat service is unavailable.");
  },"Chat directory did not respond.");
  return list.channels.filter(row=>visible(row,room));
}
async function message(room:Community,channel:string,id:string) {
  if(!eventId.test(id))reject("invalid-input","Expected a message ID.");
  const rows=await room.transport.query([{ids:[id],kinds:[9,40002],"#h":[channel],limit:1}]);
  const item=rows.find(e=>e.id===id && e.tags.some(t=>t[0]==="h"&&t[1]===channel));
  if(!item) return reject("message-unavailable","Message unavailable in this conversation.");
  return item;
}
async function history(room:Community,channel:string,opt:Options) {
  const limit=Number(opt.limit??30);
  if(!Number.isInteger(limit)||limit<1||limit>100)reject("invalid-input","Invalid history limit.");
  const anchor=opt.cursor ? await message(room,channel,opt.cursor) : undefined;
  if(opt.thread) {
    const root=await message(room,channel,opt.thread);
    if(threadReference(root)) reject("invalid-input","Choose the thread's root message.");
  }
  if(anchor && (threadReference(anchor)?.rootId??"")!==(opt.thread??"")) reject("invalid-cursor","Cursor belongs to a different timeline.");
  const rows=await room.transport.query([{kinds:[9,40002],"#h":[channel],limit:limit+1,
    include_aux:true, ...(opt.thread?{"#e":[opt.thread]}:{top_level:true}),
    ...(anchor&&{until:anchor.created_at,before_id:anchor.id})}]);
  const matching=foldMessages(channel,room.transport.relayAuthor,rows,{
    includeReplies:!!opt.thread,signingAuthority:room.transport.archiveAuthority,
    agentOwner:key=>member(room,key)?.agentOwner,
  }).filter(row=>(row.threadRootId??"")===(opt.thread??"") && row.id!==anchor?.id)
    .sort((a,b)=>b.createdAt-a.createdAt || a.id.localeCompare(b.id));
  const items=matching.slice(0,limit).map(row=>({id:row.id,conversation:channel,
    authorId:member(room,row.authorId)?.userId??null,createdAt:row.createdAt,
    text:row.content,replyTo:row.replyParentId??null}));
  return {items,nextCursor:matching.length>limit?items[items.length-1]?.id:null,source:"relay"};
}
const site = () => new URL(document.querySelector<HTMLMetaElement>('meta[property="og:url"]')!.content).origin;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function paperLink(link:string) {
  try {
    const url=new URL(link);
    const match=/^\/block\/([^/]+)$/.exec(url.pathname);
    const graphId=url.searchParams.get("graph-id");
    if(url.origin===site() && match && uuid.test(match[1]!) && graphId && uuid.test(graphId))
      return {id:match[1]!,graphId};
    if(url.protocol==="logseq:" && url.hostname==="graph" && uuid.test(url.searchParams.get("block-id")||""))
      return {id:url.searchParams.get("block-id")!,name:decodeURIComponent(url.pathname.slice(1))};
  }catch{}
}
export async function openPaper(repo:string,link:string) {
  const ref=paperLink(link);
  if(!ref)return;
  const paper=await api.invoke("workspace-cli-host",["paper",repo,ref.id]);
  if(ref.graphId ? paper.graphId!==ref.graphId : paper.name!==ref.name) throw Error("Paper unavailable in this graph.");
  if (JSON.parse(localStorage.getItem("current-repo")??"null")?.toLowerCase()!==repo.toLowerCase())return;
  (window as any).logseq.api.push_state("page",{name:ref.id});
}
function markup(paper:{graphId?:string;name:string;label:string;id:string}) {
  const url=paper.graphId?site()+"/block/"+paper.id+"?graph-id="+encodeURIComponent(paper.graphId):
    "logseq://graph/"+encodeURIComponent(paper.name)+"?block-id="+paper.id;
  const label=paper.label.replace(/[\\[\]]/g,"\\$&").replace(/[\r\n]+/g," ");
  return "["+label+"]("+url+")";
}
async function dispatch(req:Request) {
  const {command,input:opt}=req;
  const repo:string=await api.invoke("workspace-cli-host",["bind",req.root,req.graph]);
  if(["dashboard inbox","dashboard recent","dashboard briefing"].includes(command))
    return finishCliCard(repo,await api.invoke("workspace-cli-host",["dashboard",repo,command.slice(10)]));
  const room=await connection(repo);
  if (command==="chat member list" || command==="chat dm open") await room.refreshMembers?.();
  const people=recipients(room);
  if(command==="chat member list")return {items:people.map(p=>({id:p.userId,name:p.name,username:p.username,kind:p.agentOwner?"agent":"person"}))};
  if(command==="chat dm open"){
    const person=people.find(m=>m.userId===opt.member);
    if(!person)return reject("member-unavailable","Choose a member of this graph.");
    const id=await room.transport.openDirectMessage!([person.pubkey],AbortSignal.timeout(10000));
    room.session.channels.refreshList?.({consistency:"strong"});
    return {id,kind:"dm",memberId:person.userId};
  }
  const list=await roster(room);
  if(command==="chat channel list"||command==="chat dm list")
    return {items:list.filter(c=>(c.channelType==="dm")===(command==="chat dm list")).map(c=>conversation(c,room)),source:list.some(c=>c.cached)?"cache":"relay"};
  const unread=room.session.unread,store=room.session.channels;
  if(command==="chat unread list"){
    await unread.ensure();
    return {items:list.map(c=>({conversation:c.id,...unread.snapshot({kind:"channel",channelId:c.id})}))};
  }
  const row=list.find(c=>c.id===opt.conversation);
  if(!row)return reject("conversation-unavailable","Conversation unavailable for this account and graph.");
  if(command==="chat message list") {
    try {return await history(room,row.id,opt);}
    catch(e){
      if(!isTransientFailure(e) || opt.thread || opt.cursor)throw e;
      const cached=store.window(row.id);
      if(!cached.rows.length)throw e;
      const limit=Number(opt.limit??30);
      const rows=[...cached.rows].reverse().filter(v=>!v.threadRootId && (!v.delivery || ["accepted","seen"].includes(v.delivery)));
      return {items:rows.slice(0,limit).map(v=>({id:v.id,conversation:row.id,authorId:member(room,v.authorId)?.userId??null,createdAt:v.createdAt,text:v.content,replyTo:null})),source:"cache",nextCursor:null,partial:true};
    }
  }
  if(command==="chat unread mark-read"){
    const through=await message(room,row.id,opt.through);
    const target={kind:"channel" as const,channelId:row.id};
    await unread.ensure();
    store.ensure(row.id);
    await onChange(f=>store.subscribeWindow(row.id,f),()=>store.window(row.id).status==="ready"?true:undefined,"History unavailable.");
    const exact=store.window(row.id).rows.some(v=>v.id===through.id) ? undefined :
      room.session.thread(row.id,through.id,{exact:true});
    try {
      if(exact) await exact.refresh();
      await unread.markThrough(target,through.id);
      return {conversation:row.id,through:through.id,state:unread.snapshot(target),sync:unread.sync()};
    } finally {exact?.dispose();}
  }
  if(command!=="chat message send")return reject("invalid-command","Unknown action.");
  const text=opt.ref?opt.text+"\n\n"+markup(await api.invoke("workspace-cli-host",["paper",repo,opt.ref])):opt.text;
  return {...await deliver(room,row,text,opt["reply-to"]),...(opt.ref && {paper:opt.ref})};
}
const recipients=(room:Community)=>room.members.filter(p=>p.pubkey!==room.session.viewer && (!p.agentOwner || p.agentOwner===room.session.viewer));

export async function sendAgentMessage(repo:string,text:string,recipient?:string,parent?:{id:string;channel:string}) {
  const room=await connection(repo);
  let channel=parent?.channel;
  if(!parent) {
    const person=addressedMember(recipients(room),recipient??"");
    if(!person) return reject("choose-member","Choose one person in this graph by their unique name or @username.");
    channel=await room.transport.openDirectMessage!([person.pubkey],AbortSignal.timeout(10000));
    await room.session.channels.refreshList?.({consistency:"strong"});
  }
  const row=(await roster(room)).find(c=>c.id===channel && c.members?.includes(room.session.viewer!));
  if(!row) return reject("conversation-unavailable","Conversation unavailable in this graph.");
  return deliver(room,row,text,parent?.id);
}
async function deliver(room:Community,row:ChannelSummary,text:string,replyTo?:string) {
  if(!text?.trim())return reject("invalid-input","Message is empty.");
  if(row.readOnly || row.cached || !room.session.outbox)return reject("not-writable","Conversation is not writable.");
  const parent=replyTo?await message(room,row.id,replyTo):undefined;
  const outbox=room.session.outbox;
  let notify=()=>{};
  let accepted:string|undefined;
  // A verified live echo can retire an entry before the outbox snapshot is read.
  // Capture the native receipt for this send even when that snapshot is already empty.
  const stop=outbox.observeSend(event=>()=>{accepted=event.id;notify();});
  let id:string;
  try{
    id=parent?room.session.messages.reply(row.id,threadReference(parent)?.rootId??parent.id,text,[],[],parent.id):
      room.session.messages.send(row.id,text);
  }finally{stop();}
  try {await onChange(f=>{notify=f;return outbox.subscribe(f);},()=>{
    const delivery=outbox.snapshot().find(e=>e.event.id===id)?.delivery;
    if(accepted===id || delivery==="accepted" || delivery==="seen")return true;
    if(delivery==="failed" || delivery==="unknown")reject("delivery-"+delivery,"Delivery "+delivery+" for "+id);
  },"No relay receipt for "+id+". Check history before resending.");}
  catch(error) {
    if(!(await message(room,row.id,id).catch(()=>undefined))) throw error;
  }
  return {id,conversation:row.id,delivery:"accepted",...(parent && {parent:parent.id,thread:threadReference(parent)?.rootId??parent.id})};
}
export async function workspaceCommand(req:Request) {
  try{return {status:"ok",data:await dispatch(req)};}
  catch(reason){const error=reason as Error & {code?:string};return {status:"error",code:error.code || (readErrorKind(error)==="denied"?"access-denied":"workspace-unavailable"),message:error.message};}
}
