import {clearDraft, mentions, moveDraft, persistDraft, readDraft, unbind} from "./workspace-inline-refs";
import { api, currentGraph } from "./workspace-connection";
import { agentCall, runtimeFor } from "./workspace-codex";
import type { Agent } from "./src/features/agents/service";
import type { ToolItem } from "./src/features/agents/activity-transcript";
import { codexTranscriptItem } from "./src/bundled/codex/transcript";
import {keyOf, refsIn, unique, replySources, type Source, type NoteProposal} from "./workspace-sources";

type Item = {type:string;id:string;text?:string;content?:{type:string;text?:string}[];
  namespace?:string;tool?:string;success?:boolean;contentItems?:{text?:string}[]};
type Turn = {id:string;status:string;items:Item[];sourceRefs?:Source[];error?:{message:string}};
type AskInput = {agent:string;thread:string;repo:string;text:string;sources:Source[];page:Source|null;
  provider?:string | undefined;model?:string | undefined;effort?:string | undefined};
type FailedQuestion = {key:string;turns:string[];input:AskInput};
type ThreadRetries = {groups:string[][];failed?:FailedQuestion};
const retryKey = (thread:string) => "logseq.workspace.agent.retry." + thread;
type Thread = {id:string;turns:Turn[];pendingNote?:NoteProposal};
type Summary = {id:string;agent:string;title:string};
type Selection = {agent?:string | undefined;thread?:string | undefined;history:Summary[]};
export type Message = {key:string;role:"user" | "agent";text:string;sources?:Source[];retryFor?:string | undefined} | {key:string;role:"tool";item:ToolItem};
type State = {
  selection:Selection; messages:Message[]; sources:Source[]; proposal?:NoteProposal|undefined;
  loading:boolean;submitting:boolean;busy:boolean;answer:string;progress:ToolItem[];error?:string | undefined;retryKey?:string | undefined;interrupted:boolean;
};
type WindowAction=(action:string,args:any)=>Promise<unknown>;
let windowAction:WindowAction|undefined;
export function bindWindowAction(action:WindowAction) {
  windowAction=action;
  return ()=>{if(windowAction===action) windowAction=undefined;};
}
const promptTitle = (text:string) => text.trim().replace(/\s+/g," ");

function replyError(turn?:Turn) {
  if (turn?.error?.message) return turn.error.message;
  if (turn?.status === "completed" && !turn.items.some(item => item.type === "agentMessage" && item.text?.trim()))
    return "WORKSPACE_EMPTY_REPLY";
}

function toolItem(item:Item) {
  const parsed = codexTranscriptItem(item,0,false,() => undefined);
  return parsed?.type === "tool" ? parsed : undefined;
}
const selectionKey = "logseq.workspace.agent.sessions";
const getSelection = ():Selection => JSON.parse(localStorage.getItem(selectionKey) ?? '{"history":[]}');
export const agentChats = (() => {
  let thread:Thread | undefined;
  let turnId:string | undefined;
  let prompt = "";
  let request:AskInput | undefined;
  let retries:ThreadRetries = {groups:[]};
  let retrying = false;
  function loadRetries(id:string) {
    retries=JSON.parse(localStorage.getItem(retryKey(id)) ?? '{"groups":[]}');
  }
  function storeRetries() {
    if(thread) localStorage.setItem(retryKey(thread.id),JSON.stringify(retries));
  }
  function registerAttempt(id:string) {
    const failed=retries.failed;
    if(failed && !failed.turns.includes(id)) { failed.turns.push(id); storeRetries(); }
  }
  function finishRetry() {
    if(retries.failed?.turns.length) retries.groups.push(retries.failed.turns);
    delete retries.failed;
    storeRetries();
    retrying=false;
  }
  let selection = getSelection();
  let state:State = {selection,messages:[],sources:[],loading:false,submitting:false,busy:false,answer:"",progress:[],interrupted:false};
  let restoring:{id:string;done:Promise<void>} | undefined;
  let titleLookup:Promise<void> | undefined;
  const recoveredTitles=new Set<string>();
  let listening = false;
  const listeners = new Set<() => void>();

  function show(change:Partial<State>) {
    state = {...state,...change};
    listeners.forEach(listener => listener());
  }
  function messages() {
    const seen=new Set<string[]>();
    const failed=retries.failed;
    const groups=failed ? [...retries.groups,failed.turns] : retries.groups;
    const rows=(thread?.turns ?? []).flatMap(turn => {
      const group=groups.find(turns=>turns.includes(turn.id));
      const sources=replySources(turn.items,turn.sourceRefs);
      const reply=turn.items.slice().reverse().find(item=>item.type==='agentMessage');
      return turn.items.flatMap((item):Message[] => {
      if (item.type === "userMessage") {
        if(group && seen.has(group)) return [];
        if(group) seen.add(group);
        const content = item.content ?? [];
        return [{key:item.id,retryFor:failed && group===failed.turns ? failed.key : undefined,role:"user" as const,text:content[0]?.text ?? "",sources:refsIn(content)}];
      }
      if (item.type === "agentMessage") return [{key:item.id,role:"agent",text:item.text ?? "",sources:item===reply ? sources : []}];
      const tool = toolItem(item);
      return tool ? [{key:tool.id,role:"tool",item:tool}] : [];
      });
    });
    if(failed && !seen.has(failed.turns)) rows.push({key:"pending",retryFor:failed.key,role:"user",text:failed.input.text,sources:failed.input.sources});
    return rows;
  }
  function remember(next:Selection) {
    localStorage.setItem(selectionKey,JSON.stringify(next));
    selection = next;
    show({selection});
  }
  function updateTitles(titles:Map<string,string>) {
    const history=selection.history.map(item=>{
      const title=titles.get(item.id);
      return title && title!==item.title ? {...item,title} : item;
    });
    for (const [id,title] of titles) if (title) recoveredTitles.add(id);
    if (history.some((item,i)=>item!==selection.history[i])) remember({...selection,history});
  }
  function refreshHistoryTitles() {
    if (titleLookup) return titleLookup;
    // Earlier builds persisted the first 65 characters. Read only ambiguous legacy entries.
    const legacy=(row:Summary)=>row.title.length===65 && !recoveredTitles.has(row.id);
    if (!selection.history.some(legacy)) return Promise.resolve();
    // Normalizing a restored multiline first question can shorten its old prefix.
    const sorted=selection.history.map(row=>({row,text:promptTitle(row.title)}))
      .sort((a,b)=>a.text<b.text ? -1 : a.text>b.text ? 1 : 0);
    const ambiguous=sorted.filter(({row,text},i)=>legacy(row) &&
      (sorted[i-1]?.text.startsWith(text) || sorted[i+1]?.text.startsWith(text))).map(entry=>entry.row);
    if (!ambiguous.length) return Promise.resolve();
    titleLookup=Promise.all(ambiguous.map(async row=>{
      const rows=await agentCall<{role:string;text:string}[]>("history",{thread:row.id});
      return [row.id,promptTitle(rows.find(m=>m.role==="user")?.text ?? "")] as const;
    }).map(request=>request.catch(()=>undefined))).then(rows=>{
      updateTitles(new Map(rows.flatMap(row=>row ? [row] : [])));
    }).finally(()=>{titleLookup=undefined;});
    return titleLookup;
  }
  function listen() {
    if (listening) return;
    listening = true;
    api.on("workspace-agent-event", ({method,params}) => {
      if(method==="workspace/perform") {
        const reply=(ok:boolean,value:unknown)=>agentCall("action-result",{id:params.id,ok,value});
        void Promise.resolve().then(()=>{
          if(!windowAction)throw Error("Open the assistant in the originating window.");
          return windowAction(params.action,params);
        }).then(value=>reply(true,value),error=>reply(false,String(error.message||error)));
        return;
      }
      if (method === "connection/closed" && state.busy && params.threadId===thread?.id) {
        if(request && params.retryable) {
          const failed=retries.failed ?? {key:"retry-"+crypto.randomUUID(),turns:[],input:request};
          retries.failed=failed;
          const id=params.turnId ?? turnId;
          if(id && !failed.turns.includes(id)) failed.turns.push(id);
          storeRetries();
        } else if(retrying) finishRetry();
        retrying=false;
        turnId=undefined;
        show({messages:retries.failed ? messages() : state.messages,retryKey:retries.failed?.key,busy:false,answer:"",progress:[],error:params.message});
        return;
      }
      if (!thread || !state.busy || params?.threadId !== thread.id) return;
      if (method === "workspace/note-proposed") show({proposal:params as NoteProposal});
      if (method === "turn/started") {
        turnId=params.turn.id;
        if(retrying) registerAttempt(params.turn.id);
      }
      if (method === "item/started" || method === "item/completed") {
        const tool = toolItem(params.item);
        if (tool) {
          const known = state.progress.some(step => step.id === tool.id);
          show({progress:known ? state.progress.map(step => step.id === tool.id ? tool : step) : [...state.progress,tool]});
        }
      }
      if (method === "item/agentMessage/delta") show({answer:state.answer + params.delta});
      if (method === "turn/completed") {
        if(retrying) {registerAttempt(params.turn.id); finishRetry();}
        thread.turns.push(params.turn as Turn);
        request=undefined;
        turnId = undefined;
        prompt = "";
        show({messages:messages(),busy:false,answer:"",progress:[],
          interrupted:params.turn.status === "interrupted",error:replyError(params.turn)});
      }
    });
  }
  const boundSources = (key:string) => unique([...readDraft(key).sources,...mentions(key).flatMap(m=>m.ref ? [m.ref] : [])]);
  function select(agent:string | undefined, id?:string) {
    thread = undefined;
    request=undefined; retries={groups:[]}; retrying=false;
    const key = id ?? agent ?? "";
    if (!selection.agent && !selection.thread && key && readDraft("").sources.length) {
      const waiting=readDraft("");
      const draft=readDraft(key);
      draft.sources=unique([...draft.sources,...waiting.sources]);
      persistDraft(key);
      clearDraft("");
    }
    remember({agent,thread:id,history:selection.history});
    show({messages:[],retryKey:undefined,loading:false,sources:boundSources(key),proposal:undefined,interrupted:false,error:undefined,progress:[]});
  }
  function restore() {
    listen();
    if (thread || !selection.thread || !selection.agent) return Promise.resolve();
    const id=selection.thread;
    if (restoring?.id===id) return restoring.done;
    show({loading:true});
    const done=agentCall<Thread>("resume",{agent:selection.agent,thread:id}).then(result=>{
      if (selection.thread!==id) return;
      thread=result;loadRetries(id);
      const restored=messages();
      const first=restored.find(message=>message.role==="user");
      if (first && first.role==="user") updateTitles(new Map([[id,promptTitle(first.text)]]));
      const lastTurn=result.turns.at(-1);
      show({messages:restored,retryKey:retries.failed?.key,sources:boundSources(id),proposal:result.pendingNote,interrupted:lastTurn?.status==="interrupted",error:replyError(lastTurn)});
    }).catch(error=>{if (selection.thread===id) show({error:error.message});}).finally(()=>{
      if (restoring?.id===id) restoring=undefined;
      if (selection.thread===id) show({loading:false});
    });
    restoring={id,done};
    return done;
  }
  return {
    addSources(refs:Source[]) {
      const key = selection.thread ?? selection.agent ?? "";
      const draft=readDraft(key);
      const previous=boundSources(key).length;
      draft.sources=unique([...draft.sources,...refs]);
      persistDraft(key);
      const sources=boundSources(key);
      show({sources});
      return sources.length-previous;
    },
    removeSource(ref:Source) {
      const key=selection.thread ?? selection.agent ?? "";
      unbind(key,ref);
      const draft=readDraft(key);
      draft.sources=draft.sources.filter(item=>keyOf(item)!==keyOf(ref));
      persistDraft(key);
      show({sources:boundSources(key)});
    },
    refreshSources(key:string) {
      persistDraft(key);
      if (key===(selection.thread ?? selection.agent ?? key)) show({sources:boundSources(key)});
    },
    clearProposal(call:string) {if (state.proposal?.call===call) show({proposal:undefined});},
    draft(key:string) {return readDraft(key).text;},
    refreshHistoryTitles,
    snapshot: () => state,
    subscribe(listener:() => void) { listeners.add(listener); return () => listeners.delete(listener); },
    restore,
    choose(agent:string) { select(agent); },
    newChat() { select(selection.agent); },
    open(summary:Summary) {
      if (summary.id===selection.thread) return Promise.resolve();
      select(summary.agent,summary.id);
      return restore();
    },
    async ask(agent:Agent,text:string,page:Promise<Source|null> | null) {
      if (!text || state.busy || state.loading) return;
      listen();
      const repo = currentGraph();
      const view = runtimeFor(agent.type).provider.resolve(agent.config);
      show({busy:true,submitting:true,interrupted:false,error:undefined,answer:"",progress:[]});
      try {
        if (selection.agent !== agent.key) select(agent.key);
        if (selection.thread && !thread) await restore();
        if (selection.thread && !thread) return;
        const key = selection.thread ?? agent.key;
        const sources = boundSources(key);
        if (!thread) {
          thread = await agentCall<Thread>("start",{agent:agent.key,model:view.model,provider:view.provider,effort:view.effort,instructions:view.instructions,workspace:view.workspace});
        }
        const firstTurn = !selection.history.some(row=>row.id===thread!.id);
        if(retries.failed) finishRetry();
        request={agent:agent.key,thread:thread.id,text,sources,repo,page:await page,provider:view.provider,model:view.model,effort:view.effort};
        prompt = text;
        show({retryKey:undefined,messages:[...messages(),{key:"pending",role:"user",text:prompt,sources}]});
        if (firstTurn) {
          const id=thread.id;
          const summary = {id,agent:agent.key,title:promptTitle(text)};
          if (key!==id) moveDraft(key,id);
          remember({agent:agent.key,thread:id,history:[summary,...selection.history.filter(item=>item.id!==id)]});
        }
        const turn=await agentCall<Turn>("ask",request);
        const sent=new Set(sources.map(keyOf));
        const extra=readDraft(thread.id).sources.filter(ref=>!sent.has(keyOf(ref)));
        clearDraft(thread.id);
        if (extra.length) {
          readDraft(thread.id).sources=extra;
          persistDraft(thread.id);
        }
        show({sources:extra,submitting:false});
        if (state.busy) turnId = turn.id;
      } catch (error) {
        prompt = "";
        show({busy:false,messages:messages(),retryKey:retries.failed?.key,error:(error as Error).message});
      } finally {
        if (state.submitting) show({submitting:false});
        if (!prompt && state.busy) show({busy:false});
      }
    },
    async retry() {
      const failed=retries.failed;
      if(!failed || state.busy || state.loading || state.submitting || !thread) return;
      const input=failed.input;
      if(input.repo!==currentGraph() || input.thread!==selection.thread || input.agent!==selection.agent) return;
      show({busy:true,submitting:true,retryKey:undefined,error:undefined,interrupted:false,progress:[],answer:""});
      try {
        const resumed=await agentCall<Thread>("resume",{agent:input.agent,thread:input.thread});
        if(selection.thread!==resumed.id || input.repo!==currentGraph()) {
          show({busy:false,retryKey:retries.failed?.key});
          return;
        }
        thread=resumed;
        const earlier=resumed.turns.filter(turn=>failed.turns.includes(turn.id));
        const finished=earlier.some(turn=>turn.status==="completed" && !replyError(turn));
        const written=earlier.some(turn=>turn.items.some(item=>item.type==="dynamicToolCall" && item.success &&
          (item.tool==="send_to_channel" || item.tool==="send_to_conversation")));
        if(finished || written) {
          finishRetry();
          show({busy:false,messages:messages(),proposal:resumed.pendingNote});
          return;
        }
        retrying=true; request=input; prompt=input.text;
        const turn=await agentCall<Turn>("ask",input);
        if(state.busy) {turnId=turn.id;registerAttempt(turn.id);}
      } catch(error) {
        retrying=false;
        show({busy:false,error:(error as Error).message,retryKey:retries.failed?.key,messages:messages()});
      } finally {
        show({submitting:false});
      }
    },
    async stop() {
      if (!selection.agent || !thread || !turnId) return;
      try {
        await agentCall("stop",{agent:selection.agent,thread:thread.id,turn:turnId});
      } catch (error) {
        show({error:(error as Error).message});
      }
    },
  };
})();
