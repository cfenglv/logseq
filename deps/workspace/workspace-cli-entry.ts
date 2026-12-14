// The local API may start before a sidebar is mounted. Delay loading the chat
// runtime until the authenticated desktop API receives its first workspace call.
function attach() {
  const sdk = (window as any).logseq?.api;
  if (!sdk) return;
  sdk.workspace_command = async (request: Parameters<typeof import("./workspace-cli").workspaceCommand>[0]) => {
    const {workspaceCommand} = await import("./workspace-cli");
    return workspaceCommand(request);
  };
}
// Background briefing uses the same device registry even when the right panel is closed.
const bridge = (window as any).apis;
if (bridge?.buzzWorkspaceUi) bridge.on("workspace-briefing-profile", async ({params}:{params:{id:string;agent:string}}) => {
  const reply = (ok:boolean,value:unknown) => bridge.invoke("workspace-agent",["action-result",{id:params.id,ok,value}]);
  try {
    const {briefingProfiles} = await import("./workspace-agent-registry");
    const profiles = await briefingProfiles();
    await reply(true,profiles.find(profile=>profile.agent===params.agent) ?? null);
  } catch {
    await reply(false,"Assistant settings are unavailable.");
  }
});
attach();
window.addEventListener("DOMContentLoaded", attach, {once:true});
