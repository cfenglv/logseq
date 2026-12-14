import {finishDashboard} from "./workspace-dashboard";
import {paperLink,openPaper} from "./workspace-cli";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { ConversationChannel, ConversationComposer, ConversationThread, ConversationTimeline, useMediaReview } from "./src/features/conversation/Conversation";
import { useChannelList, useChannelWindow, useProfileGeneration } from "./src/features/relay/react";
import { MessageManagementStatus } from "./src/features/messages/MessageManagement";
import { useMessageOpening } from "./src/features/messages/use-message-opening";
import { selectProfiles } from "./src/features/relay/profile-selection";
import { profilePanelKey } from "./src/features/profiles/target";
import { buzzLinkTarget } from "./src/features/navigation/buzz-links";
import { Avatar } from "./src/shared/design-system/ui/Avatar";
import { avatarMedia } from "./src/shared/avatar-source";
import { useUnreadState } from "./src/bundled/channels/UnreadBadge";
import type { RelaySession } from "./src/features/relay/session";
import type { ChannelSummary } from "./src/features/relay/contracts";
import type { RelayEvent } from "./src/features/relay/events";
import { Button } from "./src/shared/design-system/ui/Button";
import { IconButton } from "./src/shared/design-system/ui/IconButton";
import { MagnifyingGlassIcon, UsersIcon } from "./src/shared/design-system/icons/index";
import { TooltipProvider } from "./src/shared/design-system/ui/Tooltip";
import "./workspace-tokens.css";
import "./workspace-components.css";
import "workspace:overlay-styles.css";
import "./workspace-surface.css";

import { connection, connectionIssue, issueLabel, onAccessLost } from "./workspace-connection";
import {duplicateMemberNames,memberLabel} from "./workspace-member-label";
import {dashboardExcerpt} from "./workspace-preview";
import {MentionCompletion} from "./src/bundled/mentions/MentionCompletion";
import {mentionQuery} from "./src/bundled/mentions/mention-query";
import {DraftMentionRoster} from "./src/features/messages/draft-mention-roster";
import { ChannelMembersDialog } from "./src/bundled/channels/ChannelMembersDialog";
import { PeopleDialog, type ReadDirectory, type ContactLabels } from "./workspace-people";
import { EmbeddedMediaSurface } from "./src/features/messages/embedded-media-surface";
import { DeliveryLabelsContext, type DeliveryLabels } from "./src/features/messages/DeliveryNotice";
import { ChatConnectionNotice } from "./workspace-chat-status";
import { MenuItem } from "./src/shared/design-system/ui/Menu";
import type { ComposerCompletion, ConversationExtensions, MessageAction } from "./src/features/conversation/contracts";
import type { Source, Destination as SourceRoom } from "./workspace-sources";
import {SelectionBar,type ChatChoiceLabels} from "./workspace-selection-bar";
import {MessageSelection,selectableMessage} from "./src/features/messages/MessageSelection";
import type {ChannelMessage} from "./src/features/relay/contracts";
import {useTimelineRequest,finishTimeline,abandonTimeline} from "./workspace-timeline-request";
import {agentChats} from "./workspace-agent-session";
import {threadReference} from "./src/features/relay/thread-reference";
import {useChannelSummary,type SummaryActions,type SummaryLabels} from "./workspace-channel-summary";

type Destination = { channel?: string; message?: string; thread?: string; view?: string };
type Labels = {
  channels: string; loading: string; empty: string; members: string; search: string;
  noMatches: string; composer: string; addSource:string; attachment:string; quote:string; chatSelection:ChatChoiceLabels;
  direct: string; newDirect: string; directCompose: string; notFound: string;
  delivery: DeliveryLabels; summary:SummaryLabels;
};
type MountProps = Destination & SummaryActions & {
  channelsCollapsed?:boolean; directCollapsed?:boolean; directList?:HTMLElement | null;
  repo:string; theme:"light"|"dark"; contacts:ContactLabels;readDirectory:ReadDirectory;
  navigate(target: Destination): void;
  addSources(sources:Source[]):void;
  labels: Labels;
  visible: boolean;
};
type Connected = Awaited<ReturnType<typeof connection>>;

function dmPeer(channel:ChannelSummary, viewer:string | undefined) {
  if (channel.channelType === "dm" && viewer && channel.members?.length === 2 && channel.members.includes(viewer))
    return channel.members.find(id => id !== viewer);
}

function ChannelLink({channel, session, active, go, name=channel.name, portrait}: {
  channel: ChannelSummary; session: RelaySession; active: boolean; go: () => void;
  name?:string; portrait?:string | undefined;
}) {
  const {unread, attentionCount} = useUnreadState(session, channel.id, channel.channelType === "dm");
  return <button type="button" className="ls-buzz-nav-row" aria-label={name}
    data-unread={unread ? "true" : undefined}
    aria-current={active ? "page" : undefined} onClick={go}>
    {channel.channelType === "dm" ? <Avatar alt="" size="compact" fallback={name} src={avatarMedia(portrait,session.media)} />
      : <span className="ls-buzz-channel-hash" aria-hidden="true">#</span>}
    <span className="ls-buzz-nav-name">{name}</span>
    {unread && (attentionCount ? <span className="ls-buzz-unread">{attentionCount}</span>
      : <i className="ls-buzz-unread-dot" />)}
  </button>;
}

function Room({connected, props, nav}: {connected:Connected; props:MountProps; nav:boolean}) {
  const list = useChannelList(connected.session.channels);
  const {session} = connected;
  const choices = list.channels.filter(item => !item.archived && (item.channelType === "stream" || item.channelType === "forum"));
  const direct = list.channels.filter(item => !item.archived && dmPeer(item,session.viewer));
  const people = direct.map(item => dmPeer(item,session.viewer)!).sort().join(":");
  const ids = useMemo(() => people ? people.split(":") : [],[people]);
  const directory = useMemo(() => selectProfiles(session.profiles,ids),[session,ids]);
  const names = useSyncExternalStore(directory.subscribe,directory.snapshot);
  const generation = useProfileGeneration(session.profiles);
  useLayoutEffect(() => {
    if(nav && props.directList) props.directList.dataset.colorMode=props.theme;
  },[nav,props.directList,props.theme]);
  useEffect(() => { if (ids.length) void session.profiles.ensure(ids).catch(() => {}); },[session,ids,generation]);
  useEffect(() => { if (nav && list.status === "ready") void session.unread.ensure(); },[session,nav,list.status]);
  const duplicateNames=useMemo(()=>duplicateMemberNames(connected.members,session.viewer),[connected.members,session.viewer]);
  const nameOf = (peer:string) => {
    const member=connected.members.find(m=>m.pubkey===peer);
    return member ? memberLabel(member,duplicateNames) : names.get(peer)?.name || props.contacts.unknown;
  };
  const selected = props.channel ? [...choices,...direct].find(row => row.id === props.channel) : choices[0];
  const selecting = props.view === "direct";
  const openRoom = (id:string) => {
    if (!props.visible || selected?.id !== id || props.thread || props.message || props.view) props.navigate({channel:id});
  };
  if (nav) return <div className="ls-buzz-channel-list">
    {!props.channelsCollapsed && choices.map(channel => <ChannelLink key={channel.id} channel={channel} session={connected.session}
      active={props.visible && channel.id === selected?.id} go={() => openRoom(channel.id)} />)}
    {props.directList && !props.directCollapsed && createPortal(direct.map(channel => {
      const person = dmPeer(channel,session.viewer)!;
      return <ChannelLink key={channel.id} channel={channel} session={session} name={nameOf(person)} portrait={names.get(person)?.picture}
        active={props.visible && channel.id === selected?.id} go={() => openRoom(channel.id)} />;
    }), props.directList)}
  </div>;
  const peer = selected && dmPeer(selected,session.viewer);
  return <>
    {selected ? <ChannelBody key={selected.id} connected={connected} current={selected} props={props}
      title={peer ? nameOf(peer) : selected.name} peer={peer} /> : <div className="ls-buzz-room-status" role="status">
      {list.status === "error" ? props.contacts.unavailable : list.status !== "ready" ? props.labels.loading : props.channel ? props.labels.notFound : props.labels.empty}
    </div>}
    {selecting && <PeopleDialog community={connected} readDirectory={props.readDirectory} labels={props.contacts}
      close={() => props.navigate(selected ? {channel:selected.id} : {})} opened={channel => props.navigate({channel})} />}
  </>;
}

function ChannelBody({connected, current, props, title, peer}: {connected:Connected;current:ChannelSummary;props:MountProps;title:string;peer?:string | undefined}) {
  const {session,transport,scope} = connected;
  const history = useChannelWindow(session.channels, current.id);
  const [search, setSearch] = useState(false);
  const [members, setMembers] = useState(false);
  const [person, setPerson] = useState<string>();
  const memberButton = useRef<HTMLButtonElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const profileButton = useRef<HTMLElement | null>(null);
  const room = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!document.activeElement?.closest(".ls-workspace-agent-shell"))
      room.current?.focus({preventScroll:true});
  },[current.id]);
  const [matches, setMatches] = useState<RelayEvent[]>();
  const [searchError, setSearchError] = useState<string>();
  const [pending, setPending] = useState(false);
  const reading = useRef<AbortController | undefined>(undefined);
  const message = props.thread ? undefined : props.message;
  const [repeatVisit, setRepeatVisit] = useState(0);
  const inTimeline = useMessageOpening(session.channels, current.id, message, repeatVisit);
  const thread = props.thread ?? (inTimeline === false ? message : undefined);
  const [reply, setReply] = useState<{root:string; message:string; request:number}>();
  useEffect(() => {
    setReply(value => value?.root === thread && value?.message === props.message ? value : undefined);
  }, [thread,props.message]);
  const [messageVisit, setMessageVisit] = useState<{messageId:string; signal:AbortSignal}>();
  useEffect(() => {
    if (!message || !inTimeline) return;
    const visit = new AbortController();
    setMessageVisit({messageId:message,signal:visit.signal});
    return () => visit.abort();
  },[message,repeatVisit,inTimeline]);
  const labels = props.labels;
  const summary=useChannelSummary(connected,current.id,thread,labels.summary,props);
  const [selectedRows,setSelectedRows] = useState<Map<string,ChannelMessage> | null>(null);
  const [selectionNotice,setSelectionNotice] = useState("");
  const [forwarding,setForwarding] = useState(false);
  const request=useTimelineRequest();
  const pickedRoom=request?.room.ref.repo===props.repo && request.room.key===current.id ? request : undefined;
  const selecting=selectedRows !== null || !!pickedRoom;
  const selectionScroll=useRef<{node:HTMLElement;top:number}[]>([]);
  const entryFocus=useRef<HTMLElement | null>(null);
  useLayoutEffect(()=>{
    if(!selecting){setForwarding(false);return;}
    selectionScroll.current=Array.from(room.current?.querySelectorAll<HTMLElement>("[data-message-scroller]") ?? [])
      .map(node=>({node,top:node.scrollTop}));
    const focused=document.activeElement;
    entryFocus.current=focused instanceof HTMLElement && room.current?.contains(focused) ? focused : null;
    const frame=requestAnimationFrame(()=>{
      const box=room.current?.querySelector<HTMLElement>('[role="checkbox"][aria-checked="true"]') ??
        room.current?.querySelector<HTMLElement>('[role="checkbox"]');
      box?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[selecting]);
  useEffect(()=>{
    if(!pickedRoom)return;
    return ()=>abandonTimeline(pickedRoom);
  },[pickedRoom]);
  useEffect(()=>{
    if(!selecting) return;
    const initial=agentChats.snapshot().selection;
    return agentChats.subscribe(()=>{
      const now=agentChats.snapshot().selection;
      if(initial.agent!==now.agent || initial.thread!==now.thread){
        setSelectedRows(null);
        if(pickedRoom) abandonTimeline(pickedRoom);
      }
    });
  },[selecting,pickedRoom]);
  function finishSelection(refs?:Source[]){
    setSelectedRows(null);
    for(const {node,top} of selectionScroll.current)node.scrollTop=top;
    if(pickedRoom){finishTimeline(pickedRoom,refs);return;}
    if(refs){props.addSources(refs);return;}
    requestAnimationFrame(()=>{
      const focus=entryFocus.current;
      if(focus?.isConnected)focus.focus({preventScroll:true});
      else (room.current?.querySelector<HTMLElement>(".ls-buzz-thread [contenteditable=true]") ??
        room.current?.querySelector<HTMLElement>(".ls-buzz-composer [contenteditable=true]") ?? room.current)?.focus({preventScroll:true});
    });
  }
  function toggleRow(row:ChannelMessage){
    setSelectedRows(previous=>{
      const next=new Map(previous);
      if(next.has(row.id))next.delete(row.id);else next.set(row.id,row);
      return next;
    });
  }
  const sourceRoom = useMemo<SourceRoom>(() => {
    const label = peer ? title : "#"+title;
    return {key:current.id,label,ref:{kind:"channel",channel:current.id,scope,repo:props.repo,id:"",label}};
  }, [current.id,peer,title,scope,props.repo]);
  const media = useMediaReview();
  const mediaSurface = useMemo(() => ({className:"logseq-buzz",colorMode:props.theme,closeLabel:props.contacts.close,
    quoteLabel:labels.quote}),[props.theme,props.contacts.close,labels.quote]);
  const roster=useMemo(()=>{
    const inRoom=new Set(current.members);
    return {recipients:connected.members.filter(m=>inRoom.has(m.pubkey) && m.pubkey!==session.viewer &&
      (!m.agentOwner || m.agentOwner===session.viewer)).map(m=>({pubkey:m.pubkey,name:m.name}))};
  },[current.members,connected.members,session.viewer]);
  const opened = useCallback((channel:string, root?:string) => {
    setPerson(undefined);
    setMembers(false);
    props.navigate({channel,...(root && {thread:root,message:root})});
    return true;
  },[props.navigate]);
  const target = useCallback((link:string) => {
    const person = profilePanelKey(link);
    if (person) return {person};
    const to = buzzLinkTarget(link,{viewer:session.viewer!,communityOrigin:connected.origin});
    if (to?.kind === "conversation") return {channel:to.channelId,thread:to.threadRootId};
  },[session.viewer,connected.origin]);
  const canOpenLink = useCallback((link:string) => !!paperLink(link) || !!target(link),[target]);
  const onOpenLink = useCallback((link:string, trigger?:HTMLElement) => {
    if (paperLink(link)) { void openPaper(connected.repo,link).catch(e=>setSearchError(e.message)); return true; }
    const dest = target(link);
    if (dest?.person) {
      profileButton.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : memberButton.current);
      setPerson(dest.person);
      return true;
    }
    return dest?.channel ? opened(dest.channel,dest.thread) : false;
  },[target,opened,connected.repo]);
  const memberLink = (link:string) => {
    const row=document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if(target(link)?.person && onOpenLink(link,row)) {
      // Keep Members underneath this profile, including its filter, scroll and focus target.
      return false;
    }
    return onOpenLink(link);
  };
  const interactions = useMemo(() => ({onOpenLink:(link:string) => onOpenLink(link),canOpenLink,onOpenMediaReview:media.open}),
    [onOpenLink,canOpenLink,media.open]);
  const extensions = useMemo<ConversationExtensions>(() => {
    const subscribe = () => () => {};
    const empty:never[] = [];
    const none = {snapshot:() => empty,subscribe};
    const action:MessageAction = {
      id:"current-chat",title:labels.addSource,placement:"menu",
      matches:row => !!row.content && !row.membership,
      component:({message}) => <MenuItem onClick={() => props.addSources([{
        kind:"channel",id:message.id,channel:message.channelId,scope,repo:props.repo,label:message.content,
        ...(message.threadRootId && {thread:message.threadRootId}),
      }])}>{labels.addSource}</MenuItem>,
    };
    const select:MessageAction = {
      id:"select-messages",title:labels.chatSelection.select,placement:"menu",matches:selectableMessage,
      component:({message}) => <MenuItem onClick={() => {
        setSelectionNotice("");
        setSelectedRows(new Map([[message.id,message]]));
      }}>{labels.chatSelection.select}</MenuItem>,
    };
    const actions = [action,select].map(item => ({...item,key:"workspace/"+item.id,pluginId:"workspace",revision:"1"}));
    const mention:ComposerCompletion={id:"typeahead",title:"Mention",order:-10,
      match:({text,start})=>mentionQuery(text,start),component:MentionCompletion};
    const completions=[{...mention,key:"mentions/typeahead",pluginId:"mentions",revision:"1"}];
    return {actions:{snapshot:()=>actions,subscribe},completions:{snapshot:()=>completions,subscribe},tools:none,inline:none};
  },[labels.addSource,labels.chatSelection.select,props.addSources,props.repo,scope]);
  useEffect(() => () => reading.current?.abort(), []);

  function clearResults() {
    reading.current?.abort();
    setMatches(undefined);setSearchError(undefined);setPending(false);
  }

  async function find(event:React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get("query") ?? "").trim();
    if (!query) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setPending(true);
    setSearchError(undefined);
    try {
      const result = await transport.query([{kinds:[9,40002], "#h":[current.id], search:query, limit:20}],
        controller.signal, "workspace.channel.search");
      if (!controller.signal.aborted) setMatches(result);
    } catch (error) {
      if (!controller.signal.aborted) setSearchError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  async function showMessage(result:RelayEvent) {
    const controller = new AbortController();
    reading.current?.abort();
    reading.current = controller;
    setPending(true);
    try {
      if (!history.rows.some(row => row.id === result.id)) {
        await session.channels.seek?.(current.id, result.created_at, controller.signal);
      }
      if (controller.signal.aborted) return;
      setSearch(false);
      if (message===result.id) setRepeatVisit(n=>n+1);
      else props.navigate({channel:current.id, message:result.id, ...(threadReference(result)?.rootId && {thread:threadReference(result)!.rootId})});
    } catch (error) {
      if (!controller.signal.aborted) setSearchError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  const rows=selectedRows ?? new Map<string,ChannelMessage>();
  return <div className="ls-buzz-room" data-room-id={current.id} data-selecting={selecting || undefined}
    data-reading-surface="" ref={room} tabIndex={-1} onKeyDown={event=>{
      if(selecting && event.key==="Escape" && !event.nativeEvent.isComposing){
        event.preventDefault();event.stopPropagation();finishSelection();
      }
    }}>
    <header className="ls-buzz-room-header">
      <h1>{peer ? <button type="button" onClick={event => { profileButton.current=event.currentTarget; setPerson(peer); }}>{title}</button>
        : <><span className="ls-buzz-channel-hash" aria-hidden="true">#</span> {title}</>}</h1>
      <div className="ls-buzz-header-actions">
        {!peer && summary.menu}
        <IconButton ref={searchButton} aria-label={labels.search} title={labels.search} icon={<MagnifyingGlassIcon />}
          aria-expanded={search} onClick={() => {clearResults();setMembers(false);setSearch(on => !on);}} />
        {!peer && <IconButton ref={memberButton} aria-label={labels.members} title={labels.members} icon={<UsersIcon />}
          aria-haspopup="dialog" aria-expanded={members} onClick={() => {clearResults();setSearch(false);setMembers(true);}} />}
      </div>
    </header>
    {!peer && summary.roomPanel}
    <ChatConnectionNotice session={session} labels={props.contacts}
      waitingForHistory={history.rows.length === 0 && history.status !== "ready"}/>
    {search && <div className="ls-buzz-room-details" onKeyDown={event=>{
      if(event.key==="Escape" && !event.nativeEvent.isComposing){
        event.preventDefault();event.stopPropagation();clearResults();setSearch(false);searchButton.current?.focus();
      }
    }}>
      <form onSubmit={find}>
        <input name="query" type="search" aria-label={labels.search} placeholder={labels.search} autoFocus onChange={clearResults}
          onKeyDown={event=>{
            if(event.key==="Enter" && !event.nativeEvent.isComposing){
              event.preventDefault();event.stopPropagation();event.currentTarget.form?.requestSubmit();
            }
          }}/>
        <Button type="submit" disabled={pending}>{labels.search}</Button>
      </form>
      {searchError && <p role="alert">{searchError}</p>}
      {matches && <div className="ls-buzz-results">
        {matches.length ? matches.map(result => <button key={result.id} type="button" disabled={pending}
          onClick={() => void showMessage(result)}>{dashboardExcerpt(result.content) || labels.attachment}</button>) : <p>{labels.noMatches}</p>}
      </div>}
    </div>}
    {members && <ChannelMembersDialog session={session} channelId={current.id} trigger={memberButton} title={labels.members}
      directoryLabel={key=>{const member=connected.members.find(m=>m.pubkey===key);return {name:member?.name || props.contacts.unknown,account:member ? "@"+member.username : undefined};}}
      close={() => setMembers(false)} canOpenLink={canOpenLink} onOpenLink={memberLink} onOpenConversation={opened} accessSettings={null} />}
    {person && <PeopleDialog community={connected} readDirectory={props.readDirectory} initialPerson={person} labels={props.contacts}
      trigger={profileButton} close={()=>setPerson(undefined)} {...(members && {backToMembers:()=>setPerson(undefined)})} opened={opened} />}
    {selectionNotice && <small role="status" className="ls-chat-selection-notice">{selectionNotice}</small>}
    <MessageSelection.Provider value={selecting ? {rows,toggle:toggleRow,label:labels.chatSelection.select} : null}>
    <DeliveryLabelsContext.Provider value={labels.delivery}>
    <EmbeddedMediaSurface.Provider value={mediaSurface}><DraftMentionRoster.Provider value={roster}><ConversationChannel session={session} scope={scope} channel={current} channelName={title} extensions={extensions} active={props.view !== "direct"}
      interactions={interactions} mediaReview={media.review}>
      <MessageManagementStatus />
      <div className={"ls-buzz-room-body" + (thread ? " ls-buzz-in-thread" : "")} inert={selecting && forwarding}>
        <div className="ls-buzz-timeline">
          <ConversationTimeline window={history} openThreadRootId={thread} retryHistoryLabel={labels.delivery.retry}
            inlineTarget={messageVisit?.messageId === message && !messageVisit?.signal.aborted ? messageVisit : undefined}
            onOpenThread={(id, root, intent) => {
              setReply(previous => intent === "reply" ? {root, message:id, request:(previous?.request ?? 0) + 1} : undefined);
              props.navigate({channel:current.id, message:id, thread:root});
            }} />
          <div className="ls-buzz-composer"><ConversationComposer label={peer
            ? labels.directCompose.replace("{person}",title) : labels.composer.replace("{channel}",title)} /></div>
        </div>
        {thread && <section className="ls-buzz-thread">
          {!peer && <>{summary.threadButton}{summary.threadPanel}</>}
          <ConversationThread messageId={props.message ?? thread}
            replyRequest={reply && reply.root === thread && reply.message === props.message ? reply.request : undefined}
            close={() => props.navigate({channel:current.id, ...(props.thread && {message:thread})})} />
        </section>}
      </div>
    </ConversationChannel></DraftMentionRoster.Provider></EmbeddedMediaSurface.Provider>
    </DeliveryLabelsContext.Provider></MessageSelection.Provider>
    {selecting && <SelectionBar room={sourceRoom} community={connected} rows={rows} t={labels.chatSelection}
      forwarding={forwarding} setForwarding={setForwarding} finish={finishSelection} notify={setSelectionNotice}/>}
  </div>;
}

function Workspace({nav, props}:{nav:boolean; props:MountProps}) {
  const [state, setState] = useState<Connected>();
  const [error, setError] = useState<ReturnType<typeof connectionIssue>>();
  const [revision, reconnect] = useState(0);
  useEffect(() => {
    let active = true;
    setError(undefined);
    void connection(props.repo).then(room => { if (active) setState(room); }).catch(reason => {
      if (active) setError(connectionIssue(reason));
    });
    const unsubscribe = onAccessLost(props.repo, () => {active = false; setState(undefined); setError("denied");});
    const transferred = () => reconnect(n=>n+1);
    window.addEventListener("logseq-chat-transferred",transferred);
    return () => {active = false; unsubscribe();window.removeEventListener("logseq-chat-transferred",transferred);};
  }, [props.repo,revision]);
  return <TooltipProvider><div className="logseq-buzz" data-buzz-region={nav ? "nav" : "channel"} data-color-mode={props.theme}>
    {state ? <Room connected={state} props={props} nav={nav} />
      : <div className="ls-buzz-room-status" role={error ? "alert" : "status"}>
          {error==="transfer" ? <Button size="sm" variant="ghost" onClick={props.contacts.openTransfer}>{props.contacts.transfer}</Button>
            : error ? issueLabel(error,props.contacts) : props.labels.loading}</div>}
  </div></TooltipProvider>;
}

function mount(element:HTMLElement, region:"nav" | "channel", props:MountProps) {
  const root = createRoot(element);
  const update = (next:MountProps) => root.render(<Workspace key={next.repo} nav={region === "nav"} props={next}/>);
  update(props);
  return {update, dispose:() => root.unmount()};
}
async function watchMessages(repo:string, channelIds:string[], onChange:()=>void, watchFollowing=false) {
  const {session, transport} = await connection(repo);
  const ids = new Set(channelIds);
  const stop = session.subscribeIncoming(batch => {
    if (batch.some(message => ids.has(message.channelId))) onChange();
  });
  let online = session.live.snapshot().status === "connected";
  const stopStatus = session.live.subscribe(() => {
    const next = session.live.snapshot().status === "connected";
    if (next !== online) { online = next; onChange(); }
  });
  // The HTTP read path can fail while the live socket stays connected.
  const lifetime = new AbortController();
  let available: boolean | undefined, checking = false;
  async function checkRead() {
    if (checking || document.hidden || lifetime.signal.aborted) return;
    checking = true;
    let next = true;
    try {
      const filter = {kinds:[9], limit:1, ...(channelIds[0] && {"#h":[channelIds[0]]})};
      await transport.query([filter], AbortSignal.any([lifetime.signal, AbortSignal.timeout(6000)]), undefined, "background");
    } catch { next = false; }
    checking = false;
    if (lifetime.signal.aborted) return;
    if (available !== next && (available !== undefined || !next)) onChange();
    available = next;
  }
  void checkRead();
  const timer = window.setInterval(checkRead, 20000);
  document.addEventListener("visibilitychange", checkRead);
  const leave = session.attend(channelIds);
  const stopFollowing=watchFollowing ? session.unread.subscribeSync(onChange) : undefined;
  return () => {
    lifetime.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", checkRead);
    stop(); stopStatus(); leave(); stopFollowing?.();
  };
}
Object.assign(globalThis, {LogseqBuzzChannels:{mount, connection, watchMessages, finishDashboard, react:React}});
