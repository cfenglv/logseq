import { Context } from "@deepseek-ai/cordis";
import { AgentsService, type AgentCommunities } from "./src/features/agents/service";
import type { AgentIdentity, AgentsNative } from "./src/features/agents/native";
import { localStore } from "./src/features/agents/store";
import { emptySync } from "./src/features/communities/known-communities";
import type { RelayData } from "./src/features/relay/service";
import { localIdentity } from "./workspace-connection";
import { createRelaySession } from "./src/features/relay/session";
import { agentCall, runtimeFor, supportsRuntime } from "./workspace-codex";
let service:Promise<AgentsService> | undefined;
export function registry() {
  return service ??= openRegistry().catch(error => {
    service = undefined;
    throw error;
  });
}

async function openRegistry() {
  const {origin,viewer} = await localIdentity();
  const scope=origin+":"+viewer;
  const identity={viewer};
  // The device registry has no chat transport. Tools and avatar uploads use their own graph-authorized connections.
  const deviceRegistry=createRelaySession(null);
  const subscribe = () => () => {};
  const relay:RelayData = {
    snapshot: () => ({status:"ready",generation:1,origin,scope,...identity,session:deviceRegistry.session}),
    subscribe, retry:() => {}, tryAgain:() => {}, disconnect:() => {},
    clearCache:async () => {},
  };
  const communities:AgentCommunities = {
    snapshot:() => ({status:"ready",relayAvailable:false,...identity,selected:origin,
      profile:{name:"",picture:""},memberships:[{id:origin,name:"Research lab"}],sync:emptySync()}),
    subscribe,
    open:id => id === origin ? relay : undefined,
  };
  // This adapter's identities belong to the isolated sidebar. No channel
  // enrollment or native installed account is involved in this milestone.
  const native:Pick<AgentsNative,"list" | "create" | "rename" | "setPicture" | "publishProfile" | "keepAwake" | "claim" | "release"> = {
    list:() => agentCall<AgentIdentity[]>("list"),
    create:(destination,owner,type,name) => agentCall("create",{destination,owner,type,name}),
    rename:(pubkey,name) => agentCall("rename",{pubkey,name}),
    setPicture:(member,picture) => agentCall("picture",{pubkey:member.pubkey,relay:member.relay,picture}),
    publishProfile:async () => {},
    keepAwake:async () => {},
    claim:async () => false,
    release:async () => {},
  };
  const ctx = new Context();
  ctx.provide("pluginStatus", {isActive:() => true,settled:() => true,subscribe});
  const agents = new AgentsService(ctx,communities,native as AgentsNative,localStore());
  const connected = await agentCall<{plugin:string;id:string;title:string}[]>("types");
  for (const {plugin,id,title} of connected) {
    const key = plugin + "/" + id;
    if (!supportsRuntime(key)) continue;
    ctx.extend({pluginOwner:{id:plugin,revision:"bundled"}}).agents.register({
      id,title,defaults:() => ({config:runtimeFor(key).defaults}),
    });
  }
  await agents.refresh();
  window.addEventListener("pagehide",() => {void ctx.fiber.dispose();deviceRegistry.dispose();},{once:true});
  return agents;
}


export async function briefingProfiles() {
  const service = await registry();
  await service.refresh();
  return service.snapshot().agents.map(agent => {
    const config = runtimeFor(agent.type).provider.resolve(agent.config);
    return {agent:agent.key,name:agent.name,type:service.types().find(type=>type.key===agent.type)?.title,
      model:config.model,provider:config.provider,effort:config.effort,workspace:config.workspace,instructions:config.instructions};
  });
}
