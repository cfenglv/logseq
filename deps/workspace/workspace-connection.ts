import { createRelaySession } from "./src/features/relay/session";
import { acceptReadStatePublish, connectSignedTransport, type ReadTransport } from "./src/features/relay/transport";
import { eventDto } from "./src/features/relay/events";
import { parseReadSnapshot, readSnapshotCommunity, readSnapshotFilter } from "./src/features/relay/read-state-snapshot";
import type { LiveSocket } from "./src/features/relay/live";
import { duplicateMemberNames, memberLabel } from "./workspace-member-label";

type Bridge = {
  invoke(channel: string, args: unknown[]): Promise<any>;
  on(channel: string, callback: (value: any) => void): void;
};
export const api = (window as unknown as { apis: Bridge }).apis;
type Call = (op:string, input?:unknown) => Promise<any>;
type SocketChange = { id: number; type: "open" | "message" | "error" | "close"; data?: any };
const sockets = new Map<number, (change: SocketChange) => void>();
let nextSocket = 0;
let listening = false;
function makeSocket(url: string, call: Call, disconnected:()=>void): LiveSocket {
  if (!listening) {
    listening = true;
    api.on("workspace-relay-event", (change: SocketChange) => sockets.get(change.id)?.(change));
  }
  const id = ++nextSocket;
  let state = 0;
  const socket: LiveSocket = {
    get readyState() { return state; },
    onopen: null, onmessage: null, onerror: null, onclose: null,
    send: (data) => { void call("send", {id, data}); },
    close: () => {
      state = 2;
      void call("close", {id});
    },
  };
  sockets.set(id, ({type, data}) => {
    if (type === "open") {
      state = 1;
      socket.onopen?.(new Event("open"));
    } else if (type === "message") {
      socket.onmessage?.(new MessageEvent("message", {data}));
    } else if (type === "error") {
      socket.onerror?.(new Event("error"));
    } else {
      const interrupted = state===1;
      sockets.delete(id);
      state = 3;
      socket.onclose?.(new CloseEvent("close", data));
      if(interrupted)disconnected();
    }
  });
  void call("open", {id, url}).catch(() => sockets.get(id)?.({id, type:"close", data:{code:1006}}));
  return socket;
}

export type GraphMember = {userId:string; pubkey:string; name:string; username:string; picture?:string; agentOwner?:string};
export const currentGraph = ():string => JSON.parse(localStorage.getItem("current-repo") ?? "null") ?? "";
export type Community = Awaited<ReturnType<typeof connect>>;
export function connectionIssue(error:unknown):"denied"|"unbound"|"unavailable"|"transfer" {
  if(error instanceof Error && error.message==="chat-identity-conflict")return "transfer";
  if(error instanceof Error && error.message==="graph-access-denied")return "denied";
  return error instanceof Error && error.message === "graph-unbound" ? "unbound" : "unavailable";
}
export function issueLabel(issue:ReturnType<typeof connectionIssue>,labels:{unbound:string;unavailable:string;transfer:string}){
  if(issue!=="denied")return labels[issue];
  return /zh/i.test(localStorage.getItem("preferred-language") || document.documentElement.lang)
    ? "你已无法访问此图库的聊天。" : "You no longer have access to chat in this graph.";
}
export function onAccessLost(repo:string,handle:()=>void){
  const event="logseq-chat-access-lost";
  const changed=(e:Event)=>{if((e as CustomEvent).detail===repo)handle();};
  window.addEventListener(event,changed);return ()=>window.removeEventListener(event,changed);
}
const rooms = new Map<string, Promise<Community>>();
const mediaEndpoints = new Map<string,string>();
export let communityOrigin:string | undefined;
export async function localIdentity():Promise<{repo:string;origin:string;viewer:string}> {
  const home=await api.invoke("workspace-relay", ["identity-home"]);
  communityOrigin=home.origin;
  return home;
}
export async function identityConnection() {
  return connection((await localIdentity()).repo);
}
export function mediaAddress(url:URL) {
  const community = mediaEndpoints.get(url.origin);
  if (community) return "buzz-media://localhost/" + community + url.pathname;
}
export function connection(repo = currentGraph()) {
  const key = repo.toLowerCase();
  let pending = rooms.get(key);
  if (!pending) {
    pending = connect(repo).catch(error => { rooms.delete(key); throw error; });
    rooms.set(key,pending);
  }
  return pending;
}
async function connect(repo:string) {
    const call:Call = (op,input) => api.invoke("workspace-relay", [op,repo,input]);
    const result = await call("ready");
    if (result?.issue) throw new Error(result.issue);
    const {viewer, origin, author, readSnapshot, members, copiedMediaOrigin} = result as {
      viewer:string;origin:string;author:string;readSnapshot:any;members:GraphMember[];copiedMediaOrigin?:string
    };
    const community = readSnapshotCommunity(readSnapshot);
    if (!community) throw Error("Community identity unavailable");
    mediaEndpoints.set(origin,community);
    if(copiedMediaOrigin)mediaEndpoints.set(copiedMediaOrigin,community);
    let checkingAccess=false;
    let disposed=false;
    async function checkAccess(){
      if(checkingAccess || disposed)return;
      checkingAccess=true;
      try{
        if(await call("access")!==false || disposed)return;
        disposed=true;
        rooms.delete(repo.toLowerCase());
        ready.dispose();
        window.dispatchEvent(new CustomEvent("logseq-chat-access-lost",{detail:repo}));
      }catch{ /* The existing reconnect path handles an unavailable service. */ }
      finally{checkingAccess=false;}
    }
    const signed = await connectSignedTransport({
      getPublicKey: async () => viewer,
      signEvent: event => call("sign", event),
      media: url => "buzz-media://localhost/" + community + new URL(url).pathname,
      async upload(file,signal) {
        signal.throwIfAborted();
        const result = await call("upload",{type:file.type,bytes:await file.arrayBuffer()});
        signal.throwIfAborted();
        return new Response(result.body,{status:result.status,headers:{"content-type":"application/json"}});
      },
      async request(url, body, signal) {
        signal?.throwIfAborted();
        const result = await call("request", {url, body});
        signal?.throwIfAborted();
        return new Response(result.body, {status: result.status, headers: result.headers});
      },
    }, origin, author, url => makeSocket(url,call,checkAccess));
    const transport: ReadTransport = {
      ...signed,
      // Archived signed events keep the original synthetic media address after copying the community.
      media(url,size) {
        const imported=copiedMediaOrigin && url.startsWith(copiedMediaOrigin+"/media/");
        return signed.media(imported ? origin+url.slice(copiedMediaOrigin!.length) : url,size);
      },
      readState:{
        ...(community && {communityId:community}),
        async decode(events,signal) {
          signal.throwIfAborted();
          const decoded = await call("decode-read-state",events);
          signal.throwIfAborted();
          return decoded;
        },
        async sign(intent,signal) {
          signal.throwIfAborted();
          const event = await call("sign-read-state",intent);
          signal.throwIfAborted();
          return eventDto(event);
        },
        async publish(event,signal) {
          signal.throwIfAborted();
          const result = await call("publish-read-state",event);
          signal.throwIfAborted();
          await acceptReadStatePublish(new Response(result.body,{status:result.status}),event.id);
        },
      },
      ...(community && {async readStateSnapshot(signal:AbortSignal) {
        signal.throwIfAborted();
        const result = await call("request",{url:origin+"/query",body:JSON.stringify(readSnapshotFilter(viewer))});
        signal.throwIfAborted();
        if (result.status !== 200) throw Error("The community read-state snapshot is unavailable.");
        return parseReadSnapshot(JSON.parse(result.body),viewer,community,signal);
      }}),
      async openDirectMessage(pubkeys, signal) {
        signal.throwIfAborted();
        const id = await call("open-direct", pubkeys);
        signal.throwIfAborted();
        return id;
      },
    };
    const nameChanges = new EventTarget();
    function directoryNames() {
      const duplicates = duplicateMemberNames(members, viewer);
      return new Map(members.map(member => [member.pubkey, memberLabel(member, duplicates)]));
    }
    let names = directoryNames();
    const ready = createRelaySession(transport, {fallbackNames:{
      get: pubkey => names.get(pubkey),
      subscribe(listener) {
        nameChanges.addEventListener("change", listener);
        return () => nameChanges.removeEventListener("change", listener);
      },
    }});
    const {live} = ready.session;
    let previousStatus = live.snapshot().status;
    live.subscribe(() => {
      const status = live.snapshot().status;
      if (status === previousStatus) return;
      previousStatus = status;
      // A rejected reconnect can end authentication before a socket-close callback.
      if (status === "error") void checkAccess();
    });
    window.addEventListener("pagehide", () => {disposed=true;ready.dispose();}, {once:true});
    const refreshMembers = result.liveDirectory ? async () => {
      const current:GraphMember[] = await call("members");
      members.splice(0,members.length,...current);
      names = directoryNames();
      nameChanges.dispatchEvent(new Event("change"));
      return current;
    } : undefined;
    async function readAttachment(url:string,signal:AbortSignal) {
      signal.throwIfAborted();
      const source=transport.media(url);
      const prefix="buzz-media://localhost/"+community;
      if(!source?.startsWith(prefix+"/media/"))throw Error("Attachment unavailable in this graph.");
      const {bytes,type}=await call("read-attachment",source.slice(prefix.length));
      signal.throwIfAborted();
      return new Blob([bytes],{type});
    }
    return {session:ready.session, transport, origin, repo, members, refreshMembers, readAttachment, scope:origin + ":" + viewer};
}

