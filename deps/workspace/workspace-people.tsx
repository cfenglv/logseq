import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { Dialog } from "./src/shared/design-system/ui/Dialog";
import { Avatar } from "./src/shared/design-system/ui/Avatar";
import { Button } from "./src/shared/design-system/ui/Button";
import { MagnifyingGlassIcon } from "./src/shared/design-system/icons";
import { useChannelList } from "./src/features/relay/react";
import { avatarMedia } from "./src/shared/avatar-source";
import type { Community, GraphMember } from "./workspace-connection";
import {duplicateMemberNames, memberQualifier} from "./workspace-member-label";
import {ChatConnectionNotice, type ConnectionLabels} from "./workspace-chat-status";

export type ContactLabels = ConnectionLabels & { title:string; loading:string; find:string; empty:string; unbound:string; transfer:string; openTransfer():void; close:string; back:string; profile:string; send:string; channels:string; unknown:string };
type MemberName=Pick<GraphMember,"userId"|"name"|"username">;
export type ReadDirectory=(repo:string)=>ReadonlyArray<MemberName> | Promise<ReadonlyArray<MemberName>> | null;
type Props = { community:Community;readDirectory:ReadDirectory; labels:ContactLabels; close():void; opened(id:string):void; trigger?:RefObject<HTMLElement | null> | undefined };

function Portrait({member,community,size="small"}:{member:GraphMember;community:Community;size?:"small"|"large"}) {
  return <Avatar alt="" size={size} src={avatarMedia(member.picture,community.session.media)} fallback={member.name}/>;
}
function Details({member,community,send,labels,opened}:{member:GraphMember;community:Community;send?:()=>void;labels:ContactLabels;opened(id:string):void}) {
  const {channels}=useChannelList(community.session.channels);
  const shared=channels.filter(c=>!c.archived && (c.channelType==="stream" || c.channelType==="forum") && c.members?.includes(member.pubkey) && c.members.includes(community.session.viewer!));
  return <div className="ls-contact-details"><Portrait member={member} community={community} size="large"/>
    <strong>{member.name}</strong><span>{member.agentOwner ? "Agent" : "@"+member.username}</span>
    {shared.length>0 && <div aria-label={labels.channels}>{shared.map(c=><Button key={c.id} size="sm" variant="ghost" onClick={()=>opened(c.id)}>#{c.name}</Button>)}</div>}
    {send && <Button type="button" size="sm" onClick={send}>{labels.send}</Button>}
  </div>;
}
export function PeopleDialog({community,readDirectory,labels,close,opened,trigger,initialPerson,backToMembers}:Props & {initialPerson?:string;backToMembers?:()=>void}) {
  const {session}=community;
  const [members,setMembers]=useState<GraphMember[]>();
  useEffect(()=>{
    let active=true;
    function present(rows:ReadonlyArray<MemberName>|null) {
      if(!active)return;
      // Local synthetic graphs supply their roster at the host boundary. RTC graphs use the Logseq directory.
      const users=new Map((rows ?? community.members.filter(m=>!m.agentOwner)).map(m=>[m.userId,m]));
      setMembers(community.members.flatMap(m=>{
        if(m.agentOwner)return m.agentOwner===session.viewer ? [m] : [];
        const user=users.get(m.userId);
        return user ? [{...m,name:user.name,username:user.username}] : [];
      }));
    }
    const result=readDirectory(community.repo);
    if(result instanceof Promise)result.then(present,()=>{if(active)setMembers([]);});
    else present(result);
    return ()=>{active=false;};
  },[community,readDirectory,session.viewer]);
  const [query,setQuery]=useState("");
  const [active,setActive]=useState(0);
  const [details,setDetails]=useState(initialPerson);
  const [error,setError]=useState("");
  const opening=useRef<AbortController | undefined>(undefined);
  useEffect(()=>()=>opening.current?.abort(),[]);
  const input=useRef<HTMLInputElement>(null);
  const list=useId();
  const duplicateNames=useMemo(()=>duplicateMemberNames(members??[],session.viewer),[members,session.viewer]);
  const term=query.trim().toLocaleLowerCase();
  const people=(members ?? []).filter(m=>m.pubkey!==session.viewer && (!m.agentOwner || (m.agentOwner===session.viewer && !!term)) &&
    (m.name.toLocaleLowerCase().includes(term) || m.username.toLocaleLowerCase().includes(term)))
    .sort((a,b)=>a.name.localeCompare(b.name)||a.username.localeCompare(b.username));
  const person=members?.find(row=>row.pubkey===details);
  const canSend=(m:GraphMember)=>m.pubkey!==session.viewer && (!m.agentOwner || m.agentOwner===session.viewer);
  async function message(m:GraphMember) {
    if(opening.current || !canSend(m))return;
    const controller=new AbortController();
    opening.current=controller;setError("");
    try { const id=await session.directMessages.open([m.pubkey],controller.signal); if(!controller.signal.aborted)opened(id); }
    catch(cause){if(!controller.signal.aborted)setError((cause as Error).message);}
    finally {opening.current=undefined;}
  }
  const back=()=>{setDetails(undefined);queueMicrotask(()=>input.current?.focus());};
  return <Dialog open size="compact" title={details ? labels.profile : labels.title} closeLabel={labels.close}
    {...(trigger && {finalFocus:trigger})} onOpenChange={show=>{if(!show){if(details && !initialPerson)back();else close();}}}
    leadingActions={details && (!initialPerson || backToMembers) && <button type="button" title={labels.back} aria-label={labels.back} onClick={backToMembers ?? back}>‹</button>}>
    <ChatConnectionNotice session={session} labels={labels}/>
    {members===undefined ? <p className="ls-contact-state" role="status">{labels.loading}</p> : details ? (person ? <Details member={person} community={community} labels={labels} opened={opened}
      {...(canSend(person) && {send:()=>void message(person)})}/> : <p className="ls-contact-state">{labels.unknown}</p>) :
    <div className="ls-contact-search">
      <div className="ls-contact-query">
        <MagnifyingGlassIcon size={16} aria-hidden="true" />
        <input ref={input} type="search" autoFocus role="combobox" aria-expanded="true" aria-controls={list}
          aria-activedescendant={people[active] ? list+"-"+active : undefined} aria-label={labels.find} placeholder={labels.find}
          value={query} onChange={e=>{setQuery(e.target.value);setActive(0);}} onKeyDown={e=>{
            if(!people.length)return;
            if(e.key==="Enter"){e.preventDefault();void message(people[active]!);}
            if(e.key==="ArrowDown" || e.key==="ArrowUp"){
              e.preventDefault();const i=(active+(e.key==="ArrowDown"?1:-1)+people.length)%people.length;
              setActive(i);document.getElementById(list+"-"+i)?.scrollIntoView({block:"nearest"});
            }
          }}/>
      </div>
      <div id={list} role="listbox" aria-label={labels.title}>
        {people.map((m,i)=>{
          const qualifier=memberQualifier(m,duplicateNames);
          return <div className="ls-contact-row" key={m.userId} data-active={i===active || undefined}
          onPointerMove={()=>setActive(i)}>
          <button type="button" className="ls-contact-avatar" aria-label={[m.name,qualifier,labels.profile].filter(Boolean).join(" · ")} onClick={()=>setDetails(m.pubkey)}>
            <Portrait member={m} community={community}/></button>
          <button id={list+"-"+i} type="button" role="option" aria-selected={i===active} className="ls-contact-name" onClick={()=>void message(m)}>
            <span>{m.name}</span>{qualifier && <small>{qualifier}</small>}
          </button>
        </div>;})}
      </div>{!people.length && <p className="ls-contact-state" role="status">{labels.empty}</p>}
    </div>}
    {error && <p className="ls-contact-state" role="alert">{error}</p>}
  </Dialog>;
}
