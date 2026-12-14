import {useEffect,useRef,useState} from "react";
import {Dialog} from "./src/shared/design-system/ui/Dialog";
import {connection,type Community} from "./workspace-connection";
import {useChannelRoster} from "./src/features/relay/react";
import {conversationChoices,shareParts,type Destination} from "./workspace-sources";
import type {Message} from "./workspace-agent-session";

type Labels=Record<"share"|"all"|"selected"|"destination"|"cancel"|"confirmShare"|"sourceUnavailable"|"loadingDestinations"|"noDestinations"|"destinationsUnavailable",string>;
type Props={
  messages:Message[];repo:string;initial?:string | undefined;agent:string;t:Labels;onQueued(target:Destination):void;close():void;
};
export function ShareConversation(props:Props) {
  const {repo,t,close}=props;
  const [community,setCommunity]=useState<Community>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    let active=true;
    setCommunity(undefined);setFailed(false);
    void connection(repo).then(value=>{if(active)setCommunity(value);},()=>{if(active)setFailed(true);});
    return ()=>{active=false;};
  },[repo]);
  if(community?.repo.toLowerCase()===repo.toLowerCase())return <ShareForm key={repo} {...props} community={community}/>;
  return <Dialog open title={t.share} closeLabel={t.cancel} onOpenChange={open=>{if(!open)close();}}>
    <p role={failed?"alert":"status"}>{failed?t.destinationsUnavailable:t.loadingDestinations}</p>
  </Dialog>;
}

function ShareForm({messages,initial,agent,t,onQueued,close,community}:Props & {community:Community}) {
  const [subset,setSubset]=useState(initial!==undefined);
  const [selected,setSelected]=useState(()=>new Set(initial?[initial]:[]));
  const list=useChannelRoster(community.session.channels);
  const choices=conversationChoices(community,list,true);
  const author=community.members.find(m=>m.pubkey===community.session.viewer)?.name ?? "";
  const [choice,setChoice]=useState("");
  const [error,setError]=useState("");
  const [working,setWorking]=useState(false);
  const nextPart=useRef(0);
  const locked=useRef(false);
  const target=choices.find(room=>room.key===choice);
  const loading=list.status==="idle" || list.status==="loading";
  const failed=list.status==="error" || list.status==="unavailable";
  const rows=messages.filter((m):m is Exclude<Message,{role:"tool"}>=>m.role!=="tool" && m.key!=="pending");
  const text=rows.filter(m=>!subset || selected.has(m.key))
    .map(m=>(m.role==="user"?author:agent)+"\n"+m.text).join("\n\n");
  const partial=nextPart.current>0;
  async function send() {
    if(locked.current || list.status!=="ready" || !text || !target || !author) return;
    locked.current=true;setWorking(true);setError("");
    try {
      const {session}=community;
      const parts=shareParts(text);
      for(;nextPart.current<parts.length;nextPart.current++) session.messages.send(choice,parts[nextPart.current]!,[],[],undefined,[],{},true);
      onQueued(target);
      close();
    } catch(e) {setError((e as Error).message);}
    finally {locked.current=false;setWorking(false);}
  }
  return <Dialog open title={t.share} closeLabel={t.cancel} onOpenChange={open=>{if(!open && !working)close();}}>
    <div className="ls-agent-sharing">
      <div className="ls-agent-source-tabs">{[false,true].map(mode=>
        <button type="button" key={String(mode)} aria-pressed={subset===mode} disabled={partial||working}
          onClick={()=>setSubset(mode)}>{mode?t.selected:t.all}</button>)}</div>
      {subset && <div className="ls-agent-share-checks">{rows.map(m=><label key={m.key}>
        <input type="checkbox" checked={selected.has(m.key)} disabled={partial||working} onChange={e=>{
          const set=new Set(selected);if(e.target.checked)set.add(m.key);else set.delete(m.key);setSelected(set);}}/>
        <span>{m.role==="user"?author:agent} · {m.text}</span></label>)}</div>}
      <label>{t.destination}<select value={target?choice:""} onChange={e=>setChoice(e.target.value)} disabled={partial||working||list.status!=="ready"||!choices.length}>
        <option value="">—</option>{choices.map(room=><option key={room.key} value={room.key}>{room.label}</option>)}</select></label>
      {loading && <p role="status">{t.loadingDestinations}</p>}
      {failed && <p role="alert">{t.destinationsUnavailable}</p>}
      {list.status==="ready" && !choices.length && <p role="status">{t.noDestinations}</p>}
      <pre className="ls-agent-proposal-text">{text}</pre>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="ls-agent-primary" onClick={()=>void send()}
        disabled={working||list.status!=="ready"||!target||!author||!text}>{t.confirmShare}</button>
    </div></Dialog>;
}
