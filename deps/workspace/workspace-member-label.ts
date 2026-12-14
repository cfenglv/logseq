import type {GraphMember} from "./workspace-connection";

export function duplicateMemberNames(members:readonly GraphMember[], viewer?:string) {
  const seen=new Map<string,string>(),duplicates=new Set<string>();
  for(const member of members) {
    if(member.agentOwner && member.agentOwner!==viewer) continue;
    const first=seen.get(member.name);
    if(first!==undefined && first!==member.userId) duplicates.add(member.name);
    else seen.set(member.name,member.userId);
  }
  return duplicates;
}

export function addressedMember(members:readonly GraphMember[],address:string) {
  const name=address.trim().toLowerCase();
  const matching=members.filter(m=>[m.userId,m.name,m.username,m.username && "@"+m.username].some(s=>s?.toLowerCase()===name));
  return matching.length===1 ? matching[0] : undefined;
}

export function memberQualifier(member:GraphMember, duplicates:ReadonlySet<string>) {
  return [member.agentOwner && "Agent",duplicates.has(member.name) && "@"+member.username].filter(Boolean).join(" · ");
}

export function memberLabel(member:GraphMember, duplicates:ReadonlySet<string>) {
  const qualifier=memberQualifier(member,duplicates);
  return qualifier ? member.name+" · "+qualifier : member.name;
}
