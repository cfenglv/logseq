import {connection,type Community} from "./workspace-connection";
import type {ChannelList,ChannelMessage} from "./src/features/relay/contracts";
import {eventMs} from "./src/features/relay/message-order";
import {threadReference} from "./src/features/relay/thread-reference";
import {duplicateMemberNames,memberLabel} from "./workspace-member-label";
import {OUTBOX_INPUT_MAX_BYTES, byteSize} from "./src/features/relay/budget";

export type Source = {kind:"channel" | "graph" | "paper" | "page" | "history"; id:string; label:string; repo?:string; channel?:string; scope?:string; thread?:string; asset?:string; pdfPage?:number; fromSearch?:boolean; detail?:string | undefined};
export const keyOf = (ref:Source) => JSON.stringify([ref.kind === "channel" ? ref.scope : ref.repo, ref.kind==="history" ? ref.thread : ref.channel, ref.id, ...(ref.pdfPage ? [ref.asset,ref.pdfPage] : [])]);
export const unique = (refs:Source[]) => Array.from(new Map(refs.map(ref => [keyOf(ref),ref])).values());
type SourceReceipt={type:string;namespace?:string;tool?:string;success?:boolean;contentItems?:{text?:string}[]};
export function replySources(items:SourceReceipt[],active:Source[] = []) {
  const discovered:Source[]=[],reads=[...active];
  for (const item of items) {
    if (item.type!=="dynamicToolCall" || item.namespace!=="logseq" || !item.success || !["search","read"].includes(item.tool??"")) continue;
    const wire=item.contentItems?.[0]?.text;
    if (!wire) continue;
    const result=JSON.parse(wire);
    if (item.tool==="read" && result.ref?.id && result.text)
      reads.push(result.ref.pdfPage ? {...result.ref,detail:result.text} : result.ref);
    const original=result.verifiedSource;
    if (item.tool==="search" && original?.ref?.kind==="graph" && original.ref.id && original.text)
      discovered.push({...original.ref,fromSearch:true});
  }
  return unique([...discovered,...reads]);
}
export const displaySource = (ref:Pick<Source,"repo" | "label">) => ref.repo ? ref.repo.replace(/^logseq_db_/,"") + " · " + ref.label : ref.label;
export type Destination = {key:string; label:string; ref:Source};
export type ChatChoice = Pick<ChannelMessage,"id"|"createdAt"|"createdAtMs"|"content"|"threadRootId">;

export function selectedChatSource(room:Destination, message:ChatChoice):Source {
  return {...room.ref,id:message.id,label:message.content.slice(0,160),detail:room.label,
    ...(message.threadRootId && {thread:message.threadRootId})};
}
export type NoteProposal = {threadId:string;call:string;target:Source | {kind:"new-page";repo:string;label:string};text:string;sources?:Source[];
  property?:{name:string;old:(string|number|boolean)[];new:(string|number|boolean)[]};
  literature?:{create:boolean;location:{id?:string;label:string};changes:{field:string;old?:string;value?:string}[];
    input:{asset?:string;choosePdf?:boolean}}};
export const sourcePrefix = "Workspace source\n";

export function refsIn(content:readonly {type:string;text?:string}[]) {
  return content.slice(1).flatMap(part => {
    if (!part.text?.startsWith(sourcePrefix)) return [];
    try {
      const {ref} = JSON.parse(part.text.slice(sourcePrefix.length));
      return ref?.id && ref.label ? [ref as Source] : [];
    } catch { return []; }
  });
}

export async function conversations(repo:string):Promise<Destination[]> {
  const community=await connection(repo);
  const {session}=community;
  const channels=session.channels;
  if (channels.list().status!=="ready") await new Promise<void>((resolve,reject)=>{
    function check() {
      const list=channels.list();
      if (list.status!=="ready" && list.status!=="error") return;
      unsub();
      if(list.status==="error") reject(Error(list.error || "Conversations unavailable"));
      else resolve();
    }
    const unsub=channels.subscribeList(check);
    channels.ensureList();check();
  });
  return conversationChoices(community,channels.list(),false);
}

export function conversationChoices({session,members,scope,repo}:Community,list:ChannelList,writable:boolean):Destination[] {
  const duplicateNames=duplicateMemberNames(members,session.viewer);
  return list.channels.flatMap(item=>{
    if (item.archived || !item.members?.includes(session.viewer!) || (writable && (item.readOnly || item.cached))) return [];
    const peer=item.channelType==="dm" && item.members.length===2 && members.find(person=>person.pubkey===item.members?.find(id=>id!==session.viewer));
    const label=peer ? memberLabel(peer,duplicateNames) : (item.channelType==="stream" || item.channelType==="forum") ? "#"+item.name : undefined;
    return label ? [{key:item.id,label,ref:{kind:"channel" as const,channel:item.id,id:"",scope,repo,label}}] : [];
  });
}

export async function chatMessages(target:Destination,query:string,signal:AbortSignal):Promise<ChatChoice[]> {
  const {transport}=await connection(target.ref.repo);
  const rows=await transport.query([{kinds:[9,40002],"#h":[target.key],...(query && {search:query}),limit:40}],signal);
  return rows.flatMap(row=>{
    const text=row.kind===40002 ? JSON.parse(row.content).content : row.content;
    return typeof text==="string" && text.trim() ? [{id:row.id,content:text,createdAt:row.created_at,
      createdAtMs:eventMs(row),threadRootId:threadReference(row)?.rootId}] : [];
  });
}

// The native outbox owns ordering, signing and retransmission. Split only shares which exceed its input limits.
export function shareParts(text:string) {
  const parts:string[]=[];
  const fits=(s:string)=>s.length<=16000 && byteSize(s)<=OUTBOX_INPUT_MAX_BYTES-512;
  let offset=0;
  while (offset<text.length) {
    let size=Math.min(16000,text.length-offset);
    let part=text.slice(offset,offset+size);
    if (!fits(part)) {
      let low=1,high=size;
      while(low<high) {
        const mid=Math.ceil((low+high)/2);
        if(fits(text.slice(offset,offset+mid))) low=mid; else high=mid-1;
      }
      size=low;
    }
    if (offset+size<text.length) {
      const line=text.lastIndexOf("\n",offset+size-1);
      if(line>offset+size/2) size=line+1-offset;
    }
    if (size<text.length-offset && /[\uD800-\uDBFF]/.test(text.charAt(offset+size-1))) size--;
    part=text.slice(offset,offset+size);
    parts.push(part);
    offset+=size;
  }
  return parts;
}
