import {useEffect,useRef,useState, type RefObject} from "react";
import {XIcon} from "./src/shared/design-system/icons/index";
import {IconButton} from "./src/shared/design-system/ui/IconButton";
import {agentCall} from "./workspace-codex";
import {agentChats} from "./workspace-agent-session";
import {conversations,keyOf,type Destination,type Source} from "./workspace-sources";
import type {ChatChoiceLabels} from "./workspace-selection-bar";
import type {SearchGraph,Mention} from "./workspace-inline-refs";

type Labels=Record<"sources"|"graphSources"|"chatSources"|"pastSources"|"find"|"back"|"emptyResults"|"loading"|"close",string> & {chatSelection:ChatChoiceLabels};
export type Picker = {mode:"inline"|"generic"|"ambiguous"; repo:string; query:string; from?:number;to?:number;mark?:Mention};
export type PickerKeys = (event:React.KeyboardEvent)=>boolean;
type Row={label:string;detail?:string | undefined;key:string;source?:Source;room?:Destination;past?:string};
export function SourcePicker({pick,t,lookup,choose,chooseRoom,close,keys,thread,listId,onActiveOption}:{
  listId:string;onActiveOption(id:string|undefined):void;
  pick:Picker;t:Labels;lookup:SearchGraph;choose(refs:Source[]):void;chooseRoom(room:Destination):void;close(ignoreAmbiguity?:boolean):void;keys:RefObject<PickerKeys|null>;thread?:string|undefined;
}) {
  const [tab,setTab]=useState<"graph"|"chat"|"history">("graph");
  const [inside,setInside]=useState<Row>();
  const [filter,setFilter]=useState("");
  const [rows,setRows]=useState<Row[]>([]);
  const [selected,setSelected]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const activeOption=rows[selected] ? listId+"-"+selected : undefined;
  useEffect(()=>{onActiveOption(activeOption);},[activeOption,onActiveOption]);
  const query=pick.mode==="inline" ? pick.query : filter || (inside ? "" : pick.query);
  const generic=pick.mode==="generic";
  const find=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if (generic && pick.from===undefined) find.current?.focus();
  },[generic,pick.from]);
  useEffect(()=>{
    const stop=new AbortController();
    setSelected(0);setRows([]);setError("");setBusy(true);
    const asOptions=(sources:Source[]):Row[]=>sources.map(ref=>({label:ref.label,detail:ref.detail,key:keyOf(ref),source:ref}));
    async function load():Promise<Row[]> {
      if (pick.mode==="ambiguous") return asOptions(pick.mark?.choices ?? []);
      if (tab==="graph") return query.trim() ? asOptions(await lookup(pick.repo,query.trim(),false)) : [];
      if (tab==="chat") {
        return (await conversations(pick.repo)).map(room=>({label:room.label,key:room.key,room}))
          .filter(row=>row.label.toLowerCase().includes(query.toLowerCase()));
      }
      if (!inside?.past) {
        await agentChats.refreshHistoryTitles();
        return agentChats.snapshot().selection.history.filter(h=>h.id!==thread && h.title.toLowerCase().includes(query.toLowerCase()))
        .map(h=>({label:h.title,key:h.id,past:h.id}));
      }
      const messages=await agentCall<{id:string;role:string;text:string}[]>("history",{thread:inside.past});
      return asOptions(messages.filter(row=>row.text.toLowerCase().includes(query.toLowerCase())).map(row=>({
        kind:"history",thread:inside.past!,id:row.id,label:row.text.slice(0,160),detail:inside.label})));
    }
    const timer=setTimeout(()=>void load().then(found=>{if(!stop.signal.aborted)setRows(found);})
      .catch(e=>{if(!stop.signal.aborted)setError(e.message);})
      .finally(()=>{if(!stop.signal.aborted)setBusy(false);}), query && pick.mode!=="ambiguous"?100:0);
    return ()=>{clearTimeout(timer);stop.abort();};
  },[pick.mode,pick.mark,pick.repo,query,tab,inside,thread,lookup]);
  function activate(row:Row) {
    if (row.source) choose([row.source]);
    else if(row.room) chooseRoom(row.room);
    else {setInside(row);setFilter("");find.current?.focus();}
  }
  function keyDown(event:React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.key==="Process") return false;
    if(event.key==="Escape") close(true);
    else if(event.key==="ArrowDown") setSelected(n=>Math.max(0,Math.min(n+1,rows.length-1)));
    else if(event.key==="ArrowUp") setSelected(n=>Math.max(0,n-1));
    else if(event.key==="Enter" && !event.shiftKey) {if(rows[selected]) activate(rows[selected]!);}
    else return false;
    event.preventDefault();event.stopPropagation();return true;
  }
  useEffect(()=>{keys.current=keyDown;return ()=>{keys.current=null;};});
  return <div className="ls-agent-source-picker" onKeyDown={event=>{
    if (event.key==="Enter" && (event.target as HTMLElement).closest("button")) {event.stopPropagation();return;}
    keyDown(event);
  }}>
    <div className="ls-agent-source-head">
    {generic && <div className="ls-agent-source-tabs">{(["graph","chat","history"] as const).map(k=>
      <button type="button" aria-pressed={k===tab} key={k} onClick={()=>{setTab(k);setInside(undefined);setFilter("");find.current?.focus();}}>
        {k==="graph"?t.graphSources:k==="chat"?t.chatSources:t.pastSources}</button>)}</div>}
      <IconButton type="button" size="xs" aria-label={t.close} title={t.close} icon={<XIcon size={14}/>} onClick={()=>close()}/>
    </div>
    {generic && <>{inside && <button className="ls-agent-source-back" type="button" title={t.back} onClick={()=>{setInside(undefined);setFilter("");}}>‹ {inside.label}</button>}
      <input ref={find} type="search" role="combobox" aria-expanded aria-controls={listId} aria-activedescendant={activeOption} aria-label={t.find} placeholder={t.find} value={filter}
        onChange={e=>setFilter(e.target.value)}/></>}
    <>
    <div className="ls-agent-source-options" id={listId} role="listbox" aria-label={t.sources} aria-busy={busy}>
      {rows.map((row,i)=><button key={row.key} id={listId+"-"+i} type="button" role="option" aria-selected={i===selected}
        onPointerMove={()=>setSelected(i)} onMouseDown={e=>e.preventDefault()} onClick={()=>activate(row)}>
        <span>{row.label}</span>{row.detail && <small>{row.detail}</small>}</button>)}
    </div>
    {error ? <small role="alert">{error}</small> : !rows.length && (busy || query) && <small role="status">{busy?t.loading:t.emptyResults}</small>}
    </>
  </div>;
}
