import {useEffect,useRef,useState} from "react";
import type {ChannelMessage} from "./src/features/relay/contracts";
import {useChannelList} from "./src/features/relay/react";
import {useChannelIdentityNames} from "./src/features/identity-names/react";
import {useReferenceDirectory} from "./src/features/messages/ReferenceText";
import {messageCopyText} from "./src/features/messages/message-copy";
import {writeClipboardText} from "./src/shared/clipboard";
import {compareMessages} from "./src/features/relay/message-order";
import type {UploadedAttachment} from "./src/features/relay/attachments";
import type {Community} from "./workspace-connection";
import {conversationChoices,shareParts,selectedChatSource,type Destination,type Source} from "./workspace-sources";

export type ChatChoiceLabels = Record<"select"|"add"|"count"|"copy"|"copied"|"forward"|"send"|"back"|"destination"|"queued"|"attachment"|"unavailable"|"cancel"|"search"|"loading"|"empty",string>;

export function SelectionBar({room,community,rows,t,forwarding,setForwarding,finish,notify}:{
  room:Destination; community:Community; rows:ReadonlyMap<string,ChannelMessage>; t:ChatChoiceLabels;
  forwarding:boolean; setForwarding(value:boolean):void;
  finish(refs?:Source[]):void; notify(text:string):void;
}) {
  const session=community.session;
  const list=useChannelList(session.channels);
  const directory=useReferenceDirectory(session);
  const resolveName=useChannelIdentityNames(session,room.key);
  const [filter,setFilter]=useState("");
  const [target,setTarget]=useState("");
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false);
  const upload=useRef<AbortController | null>(null);
  const sent=useRef(0);
  const pendingIds=useRef("");
  const search=useRef<HTMLInputElement>(null);
  const action=useRef<HTMLButtonElement>(null);
  const ordered=[...rows.values()].sort(compareMessages);
  const choices=conversationChoices(community,list,true);
  const destination=choices.find(option=>option.key===target);
  const ids=ordered.map(row=>row.id).join(",");
  useEffect(()=>{if(forwarding&&!target)search.current?.focus();},[forwarding,target]);
  useEffect(()=>()=>upload.current?.abort(),[]);
  useEffect(()=>{
    setNotice("");
    if(pendingIds.current!==ids){sent.current=0;pendingIds.current=ids;}
  },[ids]);
  const stamp=(row:ChannelMessage)=>new Date(row.createdAtMs ?? row.createdAt * 1000).toLocaleString();
  const label=(row:ChannelMessage)=>resolveName(row.authorId,directory.profiles.get(row.authorId)?.name ?? row.authorId.slice(0,10));
  const fileName=(attachment:ChannelMessage["attachments"][number])=>attachment.name || t.attachment;
  const display=(row:ChannelMessage)=>[row.content,...row.attachments.map(a=>"["+fileName(a)+"]")].filter(Boolean).join("\n");
  const record=ordered.map(row=>label(row)+" · "+stamp(row)+"\n"+display(row)).join("\n\n");
  function back(){
    if (busy || sent.current) return;
    setNotice("");
    if(target){setTarget("");return;}
    setForwarding(false);requestAnimationFrame(()=>action.current?.focus());
  }
  async function copy(){
    try {
      const only=ordered.length===1 && ordered[0];
      await writeClipboardText(only?messageCopyText(only,directory.profiles,directory.agents):record);
      setNotice(t.copied.replace("{count}",String(ordered.length)));
    } catch(error){setNotice(String((error as Error).message));}
  }
  function add(){
    const unavailable=ordered.find(row=>!row.content.trim());
    if(unavailable){setNotice((unavailable.attachments[0] ? fileName(unavailable.attachments[0])+" · " : "")+t.unavailable);return;}
    finish(ordered.map(row=>selectedChatSource(room,row)));
  }
  async function send(){
    if(upload.current || !destination || !ordered.length) return;
    const control=new AbortController();
    upload.current=control;setBusy(true);setNotice("");
    try {
      const attachments:UploadedAttachment[]=[];
      for(const row of ordered){
        for(const item of row.attachments){
          const name=fileName(item);
          try {
            if(!session.attachments) throw Error(t.unavailable);
            const blob=await community.readAttachment(item.url,control.signal);
            const file=new File([blob],name,{type:blob.type || item.mime || "application/octet-stream"});
            attachments.push(await session.attachments.upload(file,destination.key,control.signal));
          } catch(error){throw Error(name+" · "+(error as Error).message);}
        }
      }
      const parts=shareParts(record);
      for(;sent.current<parts.length;sent.current++){
        control.signal.throwIfAborted();
        session.messages.send(destination.key,parts[sent.current]!,[],sent.current===parts.length-1?attachments:[],undefined,[],{},true);
      }
      finish();
      notify(t.queued.replace("{name}",destination.label));
    } catch(error){if(!control.signal.aborted)setNotice((error as Error).message);}
    finally{upload.current=null;if(!control.signal.aborted)setBusy(false);}
  }
  return <section className="ls-chat-selection-bar" aria-label={t.select} onKeyDown={e=>{
    if(forwarding&&e.key==="Escape"){e.preventDefault();e.stopPropagation();back();}
  }}>
    {forwarding ? <>
      <div className="ls-chat-selection-head"><strong>{target?destination?.label:t.destination}</strong>
        <button type="button" disabled={busy||!!sent.current} onClick={back}>{t.back}</button></div>
      {target ? <><pre className="ls-chat-transcript">{record}</pre>
        <button type="button" className="ls-chat-send-selection" disabled={busy||!destination} onClick={()=>void send()}>{t.send}</button></>
        : <><input ref={search} type="search" aria-label={t.search} placeholder={t.search} value={filter} onChange={e=>setFilter(e.target.value)}/>
        <div className="ls-chat-destinations">{choices.filter(d=>d.label.toLowerCase().includes(filter.toLowerCase())).map(d=>
          <button type="button" key={d.key} onClick={()=>setTarget(d.key)}>{d.label}</button>)}
          {!choices.some(d=>d.label.toLowerCase().includes(filter.toLowerCase()))&&<small>{list.status==="ready"?t.empty:t.loading}</small>}</div></>}
    </> : <div className="ls-chat-selection-actions"><strong aria-live="polite">{t.count.replace("{count}",String(rows.size))}</strong>
      <button type="button" disabled={!rows.size} onClick={()=>void copy()}>{t.copy}</button>
      <button ref={action} type="button" disabled={!rows.size} onClick={()=>{setNotice("");setFilter("");setTarget("");setForwarding(true);}}>{t.forward}</button>
      <button type="button" disabled={!rows.size} onClick={add}>{t.add}</button>
      <button type="button" onClick={()=>finish()}>{t.cancel}</button></div>}
    {notice&&<small role="status">{notice}</small>}
  </section>;
}
