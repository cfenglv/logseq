import { CodexProvider, NOT_INSTALLED, SIGN_IN_ERROR } from "./src/bundled/codex/tabs";
import { config, defaults, type Model } from "./src/bundled/codex/config";
import { api } from "./workspace-connection";

export const codexType = "buzz.codex/codex";
export const agentCall = <T>(op:string, input?:unknown):Promise<T> => api.invoke("workspace-agent",[op,input]);
type Device = {state:"ready" | "missing" | "needs-login"; models:Model[]; projectRoot?:string};
let device:Device | undefined;
export const deviceInfo = () => device;

// The Electron main process already owns the isolated app-server connection.
// Buzz still owns the model catalog, device defaults and per-agent resolution.
export const workspaceCodex = new CodexProvider({
  async readCatalog(signal) {
    const info = await agentCall<Device>("ready");
    signal.throwIfAborted();
    device = info;
    if (info.state === "missing") throw new Error(NOT_INSTALLED);
    if (info.state === "needs-login") throw new Error(SIGN_IN_ERROR);
    return {models:info.models};
  },
});

export type NativeDevice={state:"ready"|"missing"|"needs-setup";providers:{provider:string;label:string;models:string[];thinking?:Record<string,string[]>}[];defaults?:{provider?:string;model?:string;effort?:string};projectRoot?:string;setupAvailable?:boolean};
export const nativeDevice=(type:string)=>agentCall<NativeDevice>("ready",{type});
function nativeConfig(raw:unknown) {
  const provider=raw && typeof raw==="object" && "provider" in raw && typeof raw.provider==="string" ? raw.provider : "";
  return {...config(raw),provider};
}
const adapters = new Map<string,{provider:{resolve(raw:unknown):ReturnType<typeof config> & {provider?:string}};
  config:typeof config;defaults:typeof defaults}>([
  [codexType,{provider:workspaceCodex,config,defaults}],
  ...["claude-code","goose","pi"].map(id=>["buzz."+id+"/"+id,{provider:{resolve:nativeConfig},config:nativeConfig,defaults}] as const),
]);
export function runtimeFor(type:string) {
  const adapter = adapters.get(type);
  if (!adapter) throw new Error("Assistant runtime unavailable");
  return adapter;
}
export const supportsRuntime = (type:string) => adapters.has(type);
