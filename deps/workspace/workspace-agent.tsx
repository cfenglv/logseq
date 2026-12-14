import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUpIcon, BookIcon, CaretDownIcon, CaretLeftIcon, CaretRightIcon, ChatCircleIcon, ClockIcon, CpuIcon, DotsThreeIcon, FileTextIcon, GearIcon, ListBulletsIcon, PencilSimpleIcon, PlusIcon, StopIcon } from "./src/shared/design-system/icons/index";
import { Reply, Tool, useFollowLatest } from "./src/features/agents/ActivityTranscript";
import { ModelPicker } from "./src/features/agents/ModelPicker";
import messageStyles from "./src/features/messages/Messages.module.css";
import inputStyles from "./src/features/messages/EditableInput.module.css";
import { IconButton } from "./src/shared/design-system/ui/IconButton";
import { PopoverRoot, PopoverTrigger, PopoverPopup, PopoverTitle, PopoverClose } from "./src/shared/design-system/ui/Popover";
import { Button } from "./src/shared/design-system/ui/Button";
import { MenuGroup, MenuGroupLabel, MenuItem, MenuNote, MenuSeparator, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from "./src/shared/design-system/ui/Menu";
import { accentButtonStyle } from "./src/shared/theme/accent";
import { Avatar } from "./src/shared/design-system/ui/Avatar";
import { NavigationItem } from "./src/shared/design-system/ui/NavigationItem";
import { SettingsGroup } from "./src/shared/design-system/ui/SettingsGroup";
import { PreferenceRow } from "./src/shared/design-system/ui/PreferenceRow";
import { PopupContainer } from "./src/shared/design-system/ui/popup-container";
import { Select } from "./src/shared/design-system/ui/Select";
import { catalogModel, choices, modelChange, thinkingOptions } from "./src/bundled/codex/tabs";
import { AgentAvatarPicker, type AvatarSelection } from "./src/bundled/agents/AgentAvatarPicker";
import { bundledPoster, randomAgentAvatar } from "./src/features/agents/avatar-packs";
import { uploadAvatar } from "./src/features/profiles/avatar-upload";
import { communityOrigin, identityConnection, mediaAddress } from "./workspace-connection";
import { agentCall, codexType, deviceInfo, nativeDevice, runtimeFor, workspaceCodex, type NativeDevice } from "./workspace-codex";
import { briefingProfiles, registry } from "./workspace-agent-registry";
import { agentChats, bindWindowAction } from "./workspace-agent-session";
import {displaySource, keyOf, type Destination, type Source} from "./workspace-sources";
import {currentGraph} from "./workspace-connection";
import {editMentions,mentions,resumeLookups,type SearchGraph} from "./workspace-inline-refs";
import {SourcePicker,type Picker,type PickerKeys} from "./workspace-source-picker";
import type {ChatChoiceLabels} from "./workspace-selection-bar";
import {requestTimeline} from "./workspace-timeline-request";
import type {Destination as ChatDestination} from "./workspace-sources";
import {ShareConversation} from "./workspace-share";
import type { Agent, AgentsService } from "./src/features/agents/service";
import "./workspace-agent.css";
import "workspace:settings-controls.css";

type Labels = Record<
  "title" | "create" | "apply" | "saved" | "loading" | "ready" | "missing" | "needs-login" | "unavailable"
  | "model" | "defaultModel" | "device" | "defaults" | "profile" | "runtime" | "override" | "codexDefault"
  | "modelDefault" | "chooseProject" | "outsideProject" | "thinking" | "workspace" | "avatar" | "install"
  | "login" | "name" | "instructions" | "history" | "newChat" | "emptyHistory" | "emptyChat"
  | "conversation" | "prompt" | "preparing" | "working" | "retry" | "interrupted" | "editAssistant" | "switchAssistant" | "switchChat" | "you" | "send" | "stop"
  | "sources" | "removeSource" | "share" | "all" | "selected" | "actions" | "messageActions" | "defaultDirectory"
  | "addSources" | "graphSources" | "chatSources" | "pastSources" | "find" | "emptyResults" | "back" | "destination" | "chooseNote"
  | "startWith" | "queued" | "viewConversation" | "confirmSave" | "confirmShare" | "cancel" | "savedNote" | "sourceUnavailable" | "emptyReply" | "openPdf" | "searchOriginal" | "journalEntry" | "choosePdf" | "literatureRecord"
  | "nameRequired" | "projectUnavailable" | "replaceSource" | "targetUnavailable" | "newPage" | "pageExists" | "close"
  | "loadingDestinations" | "noDestinations" | "destinationsUnavailable",
  string
> & {efforts:Record<string,string>;sourceKinds:Record<Source["kind"],string>;chatSelection:ChatChoiceLabels};
type Props = {libraryDestination(repo:string,create:boolean):Promise<{id?:string;label:string}>; savePdf(repo:string,id:string,file:File):Promise<string>;labels:Labels;theme:"light"|"dark";settings():void;closeSettings():void;confirmDiscard():Promise<boolean>; chooseFolder(initial:string):Promise<string | null>;
  searchGraph:SearchGraph; openSource(ref:Source):void; currentPage():Promise<Source | null> | null};
const EMPTY:Agent[] = [];
const idle = () => () => {};
let focusAfterSource = false;
let lastDraftSelection:{key:string; text:string; start:number; end:number; direction:"forward"|"backward"|"none"} | undefined;

function addSourcesToComposer(sources:Source[]) {
  focusAfterSource = true;
  return agentChats.addSources(sources);
}
// A direct request names an Agent, or uses null for quick creation. Opening the
// settings category from Logseq starts at the list.
let settingsTarget:string | null | undefined;
let settingsOpener:HTMLElement | null=null;
let guardSettings:((action:()=>void)=>void) | undefined;
function requestSettingsLeave(action:()=>void) {
  if (guardSettings) guardSettings(action);
  else action();
}
function restoreSettingsFocus() {
  const opener=settingsOpener;
  settingsOpener=null;
  if (!opener) return false;
  return opener.isConnected ? opener : document.querySelector(".ls-agent-compose textarea") ?? false;
}

function useAgents() {
  const [service,setService] = useState<AgentsService>();
  const provider = useSyncExternalStore(workspaceCodex.subscribe,workspaceCodex.snapshot);
  const [error,setError] = useState<string>();
  useEffect(() => {
    let live = true;
    void registry().then(agents => { if (live) setService(agents); }).catch(error => {
      if (live) setError(error.message);
    });
    if (workspaceCodex.snapshot().readiness === "checking") void workspaceCodex.check();
    return () => { live = false; };
  }, []);
  const roster = useSyncExternalStore(service?.subscribe ?? idle, () => {
    const snapshot = service?.snapshot();
    return snapshot && (snapshot.status === "ready" || snapshot.agents.length) ? snapshot.agents : undefined;
  });
  return {service,agents:roster ?? EMPTY,rosterKnown:roster !== undefined,provider,error};
}

type Provider = ReturnType<typeof workspaceCodex.snapshot>;
function useNativeDevice(type:string,revision=0) {
  const [result,setResult]=useState<{type:string;info:NativeDevice}>();
  useEffect(()=>{
    let current=true;
    if(type!==codexType) void nativeDevice(type).then(info=>{if(current)setResult({type,info});},
      ()=>{if(current)setResult({type,info:{state:"missing",providers:[]}});});
    return ()=>{current=false;};
  },[type,revision]);
  return result?.type===type ? result.info : undefined;
}
function DeviceActions({type,info,refresh,labels:t}:{type:string;info:NativeDevice | undefined;refresh():void;labels:Labels}) {
  const zh=t.model==="模型";
  return <div className="ls-agent-settings-actions">
    {info?.setupAvailable && <button type="button" className="ls-agent-list-link"
      onClick={()=>void agentCall("open-device-settings",{type})}>{zh?"打开本机配置":"Open local configuration"}</button>}
    <button type="button" className="ls-agent-list-link" onClick={refresh}>{zh?"重新检测":"Refresh status"}</button>
  </div>;
}
function nativeStatus(info:NativeDevice | undefined,t:Labels) {
  const zh=t.model==="模型";
  if (!info) return t.loading;
  if (info.state==="missing") return zh?"本机执行器未连接":"Local runtime is disconnected";
  if (info.state==="needs-setup") return zh?"请在本机配置一个可用模型，然后重新检测。":"Configure a local model, then refresh.";
  return t.ready;
}
function LocalDevices({types,provider,labels:t,notice,changed,saved,reportDirty}:{
  types:readonly {key:string;title:string}[];provider:Provider;labels:Labels;notice:string;changed():void;saved():void;reportDirty(dirty:boolean):void;
}) {
  const [type,setType]=useState(codexType),[revision,refresh]=useState(0);
  const device=useNativeDevice(type,revision);
  return <>
    <SettingsGroup><PreferenceRow title={t.runtime} trailing={<Select label={t.runtime} value={type}
      groups={[{label:t.runtime,options:types.map(item=>({value:item.key,label:item.title}))}]}
      onValueChange={value=>requestSettingsLeave(()=>{setType(value);changed();})}/>}/></SettingsGroup>
    {type===codexType ? <DeviceSettings provider={provider} labels={t} notice={notice} changed={changed} saved={saved} reportDirty={reportDirty}/> :
      <section className="ls-agent-editor">
        <SettingsGroup><PreferenceRow title={types.find(item=>item.key===type)?.title} subtitle={nativeStatus(device,t)}/>
          {device?.defaults?.model && <PreferenceRow title={t.model} subtitle={[device.defaults.provider,device.defaults.model].filter(Boolean).join(" · ")}/>}
          {device?.defaults?.effort && <PreferenceRow title={t.thinking} subtitle={t.efforts[device.defaults.effort] ?? device.defaults.effort}/>}
        </SettingsGroup><DeviceActions type={type} info={device} refresh={()=>refresh(n=>n+1)} labels={t}/>
      </section>}
  </>;
}
type ModelSettings = {model:string;effort:string};

function pictureSource(picture?:string) {
  if (!picture) return;
  const bundled = bundledPoster(picture);
  if (bundled) return bundled;
  const url = URL.parse(picture);
  if (url && url.origin === communityOrigin && /^\/media\/[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?$/.test(url.pathname))
    return mediaAddress(url);
}
const uploadPicture:typeof uploadAvatar = (file,community,signal,progress) =>
  uploadAvatar(file,community,signal,progress,async () => (await identityConnection()).transport);

function ModelFields({value,onChange,provider,device=false,labels:t}:{
  value:ModelSettings;onChange(next:ModelSettings):void;provider:Provider;device?:boolean;labels:Labels;
}) {
  const {data,defaults} = provider;
  const inherited = device ? {model:"",effort:""} : workspaceCodex.resolve({model:"",effort:""});
  const effective = device ? value : workspaceCodex.resolve(value);
  const defaultModel = catalogModel(inherited.model,data);
  const selected = catalogModel(effective.model,data);
  const inheritedEffort = device ? "" : workspaceCodex.resolve({...value,effort:""}).effort;
  const options = thinkingOptions(value.effort,inheritedEffort,selected,data).map(option=>{
    const effort=option.value || inheritedEffort || selected?.defaultReasoningEffort || "automatic";
    const name=t.efforts[effort] ?? option.label;
    return {...option,label: option.value
      ? (option.label.endsWith("(unavailable)") ? name+" ("+t.efforts.unavailable+")" : name)
      : name+" · "+t.efforts.default};
  });
  const unavailable = provider.readiness !== "ready";
  return <>
    <PreferenceRow title={t.model} subtitle={!device && (value.model ? t.override : inherited.model ? t.defaults : t.codexDefault)}
      trailing={<ModelPicker compact label={t.model} defaultMarker={t.efforts.default} models={choices(data)}
        defaultLabel={defaultModel?.displayName ?? t.defaultModel} value={value.model}
        disabled={unavailable} onChange={id => onChange(modelChange(id,data))}/>}/>
    <PreferenceRow title={t.thinking} subtitle={!device && (value.effort ? t.override
      : defaults.effort && inheritedEffort === defaults.effort ? t.defaults : t.modelDefault)}
      trailing={<Select label={t.thinking} align="end" variant="compact"
      value={value.effort} disabled={unavailable} groups={[{label:t.thinking,options}]}
      onValueChange={effort => onChange({...value,effort})}/>}/>
  </>;
}

function DeviceSettings({provider,labels:t,notice,changed,saved,reportDirty}:{
  provider:Provider;labels:Labels;notice:string;changed():void;saved():void;reportDirty(dirty:boolean):void;
}) {
  const [draft,setDraft] = useState<ModelSettings>(provider.defaults);
  const [busy,setBusy] = useState(false);
  const [failure,setFailure] = useState("");
  const dirty=draft.model!==provider.defaults.model || draft.effort!==provider.defaults.effort;
  useLayoutEffect(()=>{reportDirty(dirty);return ()=>reportDirty(false);},[dirty,reportDirty]);
  const state = deviceInfo()?.state;
  async function submit(event:FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);setFailure("");
    try {
      if (provider.readiness === "ready") {await workspaceCodex.saveDefaults(draft);saved();}

    } catch (e) {setFailure((e as Error).message);}
    finally {setBusy(false);}
  }
  return <form className="ls-agent-editor" onSubmit={submit}>
    <h3>{t.device}</h3>
    {provider.readiness === "ready" && <SettingsGroup>
      <ModelFields device labels={t} provider={provider} value={draft} onChange={next => {setDraft(next);changed();}}/>
    </SettingsGroup>}
    {state && state!=="ready" && <p role="status">{t[state]}</p>}
    {provider.readiness === "ready" &&
      <div className="ls-agent-settings-actions"><button className="ls-agent-primary" disabled={busy || provider.checking}>
        {t.apply}
      </button>{notice && <span role="status">{notice}</span>}</div>}
    {(failure || (!state && provider.error)) && <p role="alert">{failure || provider.error}</p>}
  </form>;
}

type EditorProps = {
  current:Agent | undefined;service:AgentsService;provider:Provider;labels:Labels;
  notice:string;saved(key:string):void;changed():void;reportDirty(dirty:boolean):void;chooseFolder:Props["chooseFolder"];
};

function AgentEditor({current,service,provider,labels:t,notice,saved,changed,reportDirty,chooseFolder}:EditorProps) {
  const types = service.types();
  const [type,setType] = useState(current?.type ?? types[0]!.key);
  const config = runtimeFor(type).config(current?.config);
  const [revision,refresh]=useState(0);
  const native=useNativeDevice(type,revision);
  const configuredProvider=runtimeFor(type).provider.resolve(current?.config).provider ?? "";
  const [providerId,setProviderId]=useState(configuredProvider);
  const selectedProvider=native?.providers.find(x=>x.provider===(providerId || native.defaults?.provider));
  const [model,setModel] = useState<ModelSettings>({model:config.model,effort:config.effort});
  const inheritedModel=selectedProvider?.provider===native?.defaults?.provider ? native?.defaults?.model : undefined;
  const effectiveModel=model.model || inheritedModel || "";
  const levels=selectedProvider?.thinking?.[effectiveModel] ?? [];
  const validChoice=!!selectedProvider?.models.includes(effectiveModel) && (!model.effort || levels.includes(model.effort));
  const configUnchanged=!!current && providerId===configuredProvider && model.model===config.model && model.effort===config.effort;
  const canSave=type===codexType || validChoice || configUnchanged;
  const projectRoot=type===codexType ? deviceInfo()?.projectRoot : native?.projectRoot;
  const zh=t.model==="模型";
  const defaultOption=(value?:string)=>({value:"",label:(zh?"沿用设备默认":"Use device default")+(value?" · "+value:"")});
  const [name,setName] = useState(current?.name ?? "");
  const nameHint=useId();
  const blankName=!!name && !name.trim();
  const [workspace,setWorkspace] = useState(config.workspace);
  const [instructions,setInstructions]=useState(config.instructions);
  const [picture,setPicture] = useState<AvatarSelection>(() => {
    const url = current ? current.picture ?? "" : randomAgentAvatar().url;
    return {kind:url && !bundledPoster(url) ? "image" : "gloopie",picture:url};
  });
  const initialPicture=useRef(picture.kind==="emoji" ? "" : picture.picture);
  const baselinePicture=current ? current.picture ?? "" : initialPicture.current;
  const dirty = name!==(current?.name ?? "") || workspace!==config.workspace || instructions!==config.instructions
    || model.model!==config.model || model.effort!==config.effort || providerId!==configuredProvider || picture.kind==="emoji" || picture.picture!==baselinePicture;
  useLayoutEffect(()=>{reportDirty(dirty);return ()=>reportDirty(false);},[dirty,reportDirty]);
  const [picking,setPicking] = useState(false);
  const [pickerMounted,setPickerMounted] = useState(false);
  const [uploading,setUploading] = useState(false);
  const avatar = useRef<{prepare():Promise<string>}>(null);
  const [failure,setFailure] = useState("");
  const [saving,setSaving] = useState(false);
  async function browseProject() {
    const root = projectRoot;
    if (!root) return;
    setFailure("");
    try {
      const path = await chooseFolder(root);
      if (!path) return;
      const selected = await agentCall<string | null>("selected-project",{path,type});
      if (!selected) {setFailure(t.outsideProject);return;}
      setWorkspace(selected);
      changed();
    } catch (error) {setFailure((error as Error).message);}
  }
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || uploading || !name.trim() || !canSave) return;
    const next = {...config,...model,workspace,instructions,...(type!==codexType && {provider:providerId})};
    setSaving(true);setFailure("");changed();
    try {
      const selected = avatar.current ? await avatar.current.prepare() : picture.kind === "emoji" ? undefined : picture.picture;
      const change = {name:name.trim(),picture:selected || "",config:next};
      const agent = current ?? await service.create({...change,type});
      if (current) await service.save(current.key,change);
      else if (!agentChats.snapshot().selection.agent) agentChats.choose(agent.key);
      if (selected) setPicture({kind:bundledPoster(selected) ? "gloopie" : "image",picture:selected});
      setPicking(false);setPickerMounted(false);
      saved(agent.key);
    } catch (error) {setFailure((error as Error).message);}
    finally {setSaving(false);}
  }

  return <form onSubmit={save} className="ls-agent-editor" onChange={changed}>
    <h3>{t.profile}</h3>
    <div className="ls-agent-identity">
      <button type="button" aria-label={t.avatar} aria-expanded={picking} className="ls-agent-avatar-control"
        onClick={() => {setPickerMounted(true);setPicking(!picking);}}>
        <Avatar size="large" loading="eager" src={picture.kind === "emoji" ? undefined : pictureSource(picture.picture)}
          alt="" fallback={picture.kind === "emoji" ? picture.emoji : name || "A"}/>
        <PencilSimpleIcon size={13}/>
      </button>
      <label>{t.name}<input name="name" required maxLength={80} value={name} aria-invalid={blankName || undefined}
        aria-describedby={blankName ? nameHint : undefined} onChange={e => setName(e.target.value)}/></label>
    </div>
    {blankName && <p id={nameHint} role="alert">{t.nameRequired}</p>}
    {pickerMounted && <div hidden={!picking} className="ls-agent-avatar-picker"><AgentAvatarPicker name={name}
      selection={picture} community={communityOrigin} disabled={saving} avatarRef={avatar} onBusyChange={setUploading}
      thumbnailMedia={pictureSource} uploadFile={uploadPicture} onChange={next => {setPicture(next);changed();}}/></div>}
    <label>{t.instructions}<textarea name="instructions" rows={3} value={instructions}
      onKeyDown={event=>{if (event.key==="Enter" && event.shiftKey) event.stopPropagation();}}
      onChange={event=>setInstructions(event.target.value)}/></label>
    <h3>{t.runtime}</h3>
    <SettingsGroup>
      <PreferenceRow title={t.runtime} trailing={<Select label={t.runtime} value={type}
        disabled={!!current || types.length<2} groups={[{label:t.runtime,options:types.map(item=>({value:item.key,label:item.title}))}]}
        onValueChange={value=>{setType(value);setProviderId("");setModel({model:"",effort:""});changed();}}/>}/>
      {type===codexType ? <ModelFields labels={t} provider={provider} value={model} onChange={next => {setModel(next);changed();}}/> : <>
        <PreferenceRow title={zh?"供应商":"Provider"} trailing={<Select label={zh?"供应商":"Provider"}
          value={providerId} disabled={!native?.providers.length} groups={[{label:"",options:[defaultOption(native?.defaults?.provider),
          ...(native?.providers ?? []).map(p=>({value:p.provider,label:p.label}))]}]}
          onValueChange={p=>{setProviderId(p);setModel({model:"",effort:""});changed();}}/>}/>
        <PreferenceRow title={t.model} trailing={<Select label={t.model} value={model.model} disabled={!selectedProvider}
          groups={[{label:t.model,options:[defaultOption(inheritedModel),...(selectedProvider?.models ?? []).map(m=>({value:m,label:m}))]}]}
          onValueChange={m=>{setModel({model:m,effort:""});changed();}}/>}/>
        {levels.length>0 && <PreferenceRow title={t.thinking} trailing={<Select label={t.thinking} value={model.effort}
          groups={[{label:t.thinking,options:[defaultOption(levels.length===1 ? levels[0] : native?.defaults?.effort),
            ...levels.map(value=>({value,label:t.efforts[value] ?? value}))]}]}
          onValueChange={effort=>{setModel({...model,effort});changed();}}/>}/>}
        {native?.state!=="ready" && <p role="status">{nativeStatus(native,t)}</p>}
        <DeviceActions type={type} info={native} refresh={()=>refresh(n=>n+1)} labels={t}/>
      </>}
      <PreferenceRow title={t.workspace} subtitle={<span className="ls-agent-project-path" title={workspace==='~/.buzz' ? t.defaultDirectory : workspace}>{workspace==='~/.buzz' ? t.defaultDirectory : workspace}</span>}
        trailing={<button type="button" className="ls-agent-list-link" disabled={saving || !projectRoot}
          onClick={browseProject}>{t.chooseProject}</button>}/>
    </SettingsGroup>
    <div className="ls-agent-settings-actions">
      <button type="submit" className="ls-agent-primary" disabled={saving || uploading || !name.trim() || !canSave}>{current ? t.apply : t.create}</button>
      {notice && <span role="status">{notice}</span>}
    </div>
    {failure && <p role="alert">{failure}</p>}
  </form>;
}

function AgentSettings({labels:t,chooseFolder,theme,confirmDiscard,closeSettings}:Props) {
  const {service,agents,provider,error} = useAgents();
  const surface = useRef<HTMLElement>(null);
  const [edited,setEdited] = useState(() => settingsTarget);
  const quickCreate=useRef(settingsTarget===null);
  const [created,setCreated]=useState<string>();
  const [dirty,setDirty]=useState(false);
  const confirming=useRef(false);
  useLayoutEffect(()=>{
    guardSettings=action=>{
      if (!dirty) {action();return;}
      if (confirming.current) return;
      confirming.current=true;
      void confirmDiscard().then(discard=>{
        if (discard) {setDirty(false);action();}
      }).finally(()=>{confirming.current=false;});
    };
    return ()=>{guardSettings=undefined;};
  },[dirty,confirmDiscard]);
  const [notice,setNotice] = useState("");
  useEffect(() => { settingsTarget = undefined; }, []);
  const current = agents.find(item => item.key === edited);
  const types = service?.types() ?? [];
  const typeTitle = (type:string) => types.find(item => item.key === type)?.title ?? type;
  const devicesLabel=t.model==="模型" ? "本机执行器" : "Local runtimes";
  function navigate(target:string | null | undefined) {requestSettingsLeave(()=>{setNotice("");setCreated(undefined);setEdited(target);});}
  return <PopupContainer.Provider value={surface}><section ref={surface} className="ls-agent-settings logseq-buzz"
    data-color-mode={theme}>
    <div className="ls-agent-settings-heading">
      {edited !== undefined && <button type="button" className="ls-agent-list-link" onClick={() => navigate(undefined)}>
        <CaretLeftIcon size={16}/>{t.title}
      </button>}
      {edited === undefined && <button type="button" className="ls-agent-list-create" disabled={!service || !types.length} onClick={() => navigate(null)}>
          <PlusIcon size={16}/>{t.create}</button>}
    </div>
    {edited === undefined && <>
      {!!agents.length && <SettingsGroup>{agents.map(agent => <NavigationItem key={agent.key} aria-label={agent.name}
        onClick={() => navigate(agent.key)} icon={<Avatar size="small" src={pictureSource(agent.picture)} alt="" fallback={agent.name}/>}
        label={<span className="ls-agent-row-name">{agent.name}<small>{typeTitle(agent.type)}</small></span>}
        trailing={<CaretRightIcon size={16}/>}/>)}</SettingsGroup>}
      <SettingsGroup><NavigationItem aria-label={devicesLabel} onClick={() => navigate("device")}
        icon={<CpuIcon size={21}/>} label={<span className="ls-agent-row-name">{devicesLabel}</span>}
        trailing={<CaretRightIcon size={16}/>}/></SettingsGroup></>}
    {edited === "device" && <LocalDevices types={types} labels={t} provider={provider} notice={notice}
      reportDirty={setDirty} changed={() => setNotice("")} saved={() => setNotice(t.saved)}/>}
    {service && (edited === null || current) && <AgentEditor key={edited ?? "create"} current={current} service={service}
      provider={provider} labels={t} chooseFolder={chooseFolder} notice={notice} reportDirty={setDirty} changed={() => setNotice("")}
      saved={key => {
        if (edited===null && quickCreate.current) setCreated(key);
        setEdited(key);setNotice(t.saved);
      }}/>}
    {created && <button type="button" className="ls-agent-list-link" onClick={()=>requestSettingsLeave(()=>{
      settingsOpener=document.querySelector<HTMLTextAreaElement>(".ls-agent-compose textarea") ?? settingsOpener;
      agentChats.choose(created);closeSettings();
    })}>{t.startWith}</button>}
    {error && <p role="alert">{error}</p>}
  </section></PopupContainer.Provider>;
}

function ToolButton({label,children,...attributes}:React.ButtonHTMLAttributes<HTMLButtonElement> & {label:string}) {
  return <button {...attributes} type="button" aria-label={label} title={label} className="ls-agent-icon">{children}</button>;
}

const sourceIcons = {paper:BookIcon, page:FileTextIcon, graph:ListBulletsIcon, channel:ChatCircleIcon, history:ClockIcon};

function SourceChips({refs,openSource,labels:t,removable=false}:Pick<Props,"openSource" | "labels"> & {refs:Source[];removable?:boolean}) {
  if (!refs.length) return null;
  return <div className="ls-agent-sources" role="group" aria-label={t.sources}>
    {refs.map(ref => {
      const Icon = sourceIcons[ref.kind];
      const title = (ref.fromSearch ? t.searchOriginal : t.sourceKinds[ref.kind]) + " · " + displaySource(ref);
      return <span className="ls-agent-source-chip" key={keyOf(ref)}>
        {ref.pdfPage && ref.detail ? <PopoverRoot modal={false}>
          <PopoverTrigger render={<button className="ls-agent-source-link" type="button" title={title} aria-label={title}/>}>
            <Icon size={14} aria-hidden="true"/><span>{ref.label}</span>
          </PopoverTrigger>
          <PopoverPopup size="wide" aria-label={title} data-pdf-citation="">
            <PopoverTitle>{ref.label}</PopoverTitle>
            <p className="ls-agent-page-text">{ref.detail}</p>
            <PopoverClose render={<button type="button" className="ls-agent-list-link"/>} onClick={()=>openSource(ref)}>
              <BookIcon size={14} aria-hidden="true"/> {t.openPdf}
            </PopoverClose>
          </PopoverPopup>
        </PopoverRoot> : <button className="ls-agent-source-link" type="button" title={title} aria-label={title} onClick={() => openSource(ref)}>
            {!removable && <Icon size={14} aria-hidden="true"/>}<span>{ref.fromSearch && t.searchOriginal+" · "}{ref.label}</span>
          </button>}
        {removable && <button type="button" title={t.removeSource} aria-label={t.removeSource}
          onClick={() => agentChats.removeSource(ref)}>×</button>}
      </span>;
    })}
  </div>;
}

type ComposerProps = Pick<Props,"theme" | "labels" | "settings" | "openSource" | "searchGraph"> & {
  sources:Source[];create():void;
  draftKey:string; agents:readonly Agent[]; agent:Agent; ready:boolean; busy:boolean; submitting:boolean; loading:boolean; inChat:boolean;
  focusRef:React.RefObject<HTMLTextAreaElement | null>; onAsk(text:string):void;
};

function ComposerAssistant({agent, agents, labels:t, settings, create, inChat, disabled}: Pick<ComposerProps,
  "agent" | "agents" | "labels" | "settings" | "create" | "inChat"> & {disabled:boolean}) {
  const identity = <span className="ls-agent-identity">
    <span className="ls-agent-identity-name">{agent.name}</span>
  </span>;
  const editLabel = t.editAssistant.replace("{name}", () => agent.name);
  return <div className="ls-agent-assistant-tools">
    <MenuRoot>
      <MenuTrigger disabled={disabled} render={
        <Button type="button" variant="ghost" size="sm" data-agent-switch="" aria-label={t.switchAssistant}>
          {identity}<CaretDownIcon size={14} className="buzz-dropdown-chevron" aria-hidden="true"/>
        </Button>
      }/>
      <MenuPopup side="top" align="start" size="compact">
        <MenuGroup>
          <MenuGroupLabel>{inChat ? t.switchChat : t.switchAssistant}</MenuGroupLabel>
          <MenuRadioGroup value={agent.key} onValueChange={key => {
            if (key !== agent.key) agentChats.choose(key);
          }}>
            {agents.map(item => <MenuRadioItem closeOnClick key={item.key} value={item.key}><Avatar size="tiny" src={pictureSource(item.picture)} alt="" fallback={item.name}/>{item.name}</MenuRadioItem>)}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator/><MenuItem onClick={create}>{t.create}</MenuItem>
      </MenuPopup>
    </MenuRoot>
    <IconButton type="button" size="xs" data-agent-settings="" aria-label={editLabel} title={editLabel}
      disabled={disabled} onClick={settings} icon={<GearIcon size={15}/>}/>
  </div>;
}

function AgentComposer({labels:t,theme,settings,create,draftKey,agents,agent,ready,busy,submitting,loading,inChat,focusRef,onAsk,openSource,sources,searchGraph}:ComposerProps) {
  const [draft,setDraft] = useState(() => agentChats.draft(draftKey));
  useLayoutEffect(() => {
    const box = focusRef.current;
    if (!box) return;
    const saved = lastDraftSelection;
    if (saved?.key === draftKey && saved.text === box.value) {
      box.setSelectionRange(saved.start, saved.end, saved.direction);
    } else {
      box.setSelectionRange(box.value.length, box.value.length);
    }
    return () => {
      lastDraftSelection = {key:draftKey, text:box.value, start:box.selectionStart, end:box.selectionEnd, direction:box.selectionDirection};
    };
  }, [draftKey,focusRef]);
  useEffect(()=>{if (!submitting) setDraft(agentChats.draft(draftKey));},[submitting,draftKey]);
  const listId=useId();
  const [activeOption,setActiveOption]=useState<string>();
  const [pick,setPick] = useState<Picker>();
  const slot=useRef<HTMLDivElement>(null);
  const form=useRef<HTMLFormElement>(null);
  const pickerKeys=useRef<PickerKeys|null>(null);
  const active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  function showAmbiguous() {
    agentChats.refreshSources(draftKey);
    const mark=mentions(draftKey).find(m=>m.choices?.length && !m.ignored);
    if(active.current && mark) setPick({mode:"ambiguous",repo:mark.repo,query:mark.name,mark});
  }
  useEffect(()=>{
    agentChats.refreshSources(draftKey);
    resumeLookups(draftKey,searchGraph,showAmbiguous);
  },[draftKey]);
  function change(value:string,caret:number,chosen?:{from:number;ref:Source}) {
    const repo=currentGraph();
    editMentions(draftKey,value,repo,searchGraph,showAmbiguous,chosen);
    setDraft(value);
    const prefix=value.slice(0,caret);
    const inline=prefix.match(/\[\[([^\[\]\n]*)$/);
    const general=!inline && prefix.match(/(?:^|\s)@([^@\[\]\n]*)$/);
    if(inline) setPick({mode:"inline",repo,query:inline[1]!,from:caret-inline[0].length,to:caret});
    else if(general) setPick({mode:"generic",repo,query:general[1]!,from:caret-general[1]!.length-1,to:caret});
    else setPick(undefined);
    if(chosen || value.includes("]]") || sources.length) agentChats.refreshSources(draftKey);
  }
  function choose(refs:Source[]) {
    const ref=refs[0];
    if (!pick || !ref) return;
    if (pick.mark) {
      pick.mark.ref=ref;delete pick.mark.choices;setPick(undefined);showAmbiguous();
    } else if (pick.from!==undefined) {
      const replace=pick.mode==="inline" ? "[["+ref.label+"]]" : "";
      const start=pick.from, end=pick.to ?? start;
      change(draft.slice(0,start)+replace+draft.slice(end),start+replace.length,pick.mode==="inline" ? {from:start,ref} : undefined);
      if(pick.mode==="generic") agentChats.addSources(refs);
      requestAnimationFrame(()=>{focusRef.current?.focus();focusRef.current?.setSelectionRange(start+replace.length,start+replace.length);});
    } else {agentChats.addSources(refs);setPick(undefined);}
    focusRef.current?.focus();
  }
  const endTimeline=useRef<(()=>void) | undefined>(undefined);
  useEffect(()=>()=>endTimeline.current?.(),[draftKey]);
  function chooseRoom(target:ChatDestination){
    endTimeline.current?.();
    const origin=location.hash;
    const present=document.querySelector<HTMLElement>(".ls-buzz-room")?.dataset.roomId===target.key;
    const caret=focusRef.current?.selectionStart ?? draft.length;
    const end=focusRef.current?.selectionEnd ?? caret;
    endTimeline.current=requestTimeline(target,refs=>{
      if(currentGraph()!==target.ref.repo || agentChats.draft(draftKey)!==draft)return;
      if(!present && location.hash!==origin)location.hash=origin;
      if(refs)choose(refs);
      setPick(undefined);
      requestAnimationFrame(()=>{
        const box=focusRef.current;
        box?.focus({preventScroll:true});
        const replaced=refs && pick?.from!==undefined;
        box?.setSelectionRange(replaced ? pick.from! : caret,replaced ? pick.from! : end);
      });
    });
    setPick(undefined);
    if(!present)openSource(target.ref);
  }
  function closePicker(ignoreAmbiguity=false) {
    if (ignoreAmbiguity && pick?.mark) {pick.mark.ignored=true;agentChats.refreshSources(draftKey);}
    setPick(undefined);focusRef.current?.focus();
  }
  async function ask(event?:FormEvent) {
    event?.preventDefault();
    const text = draft.trim();
    if (!ready || !text || busy || loading) return;
    const waiting=mentions(draftKey).flatMap(mark=>mark.pending?[mark.pending]:[]);
    if(waiting.length) await Promise.all(waiting);
    if(!active.current || agentChats.draft(draftKey).trim()!==text) return;
    const unresolved=mentions(draftKey).find(mark=>mark.choices!==undefined && !mark.ignored);
    if(unresolved){setPick({mode:"ambiguous",repo:unresolved.repo,query:unresolved.name,mark:unresolved});return;}
    setPick(undefined);
    onAsk(text);
    focusRef.current?.focus();
  }
  return <div ref={slot} className="ls-agent-compose-slot logseq-buzz" data-color-mode={theme}>
    <PopoverRoot modal={false} open={!!pick} onOpenChange={(open,details)=>{
      if (open) setPick({mode:"generic",repo:currentGraph(),query:""});
      else if (details.reason==="escape-key" || details.reason==="trigger-press") closePicker(details.reason==="escape-key");
      else setPick(undefined);
    }}>
    <form ref={form} className={`${messageStyles.composer} ls-agent-compose`} data-composer-surface="" onSubmit={ask}>
      {pick && <PopupContainer.Provider value={slot}>
        <PopoverPopup anchor={form} side="top" align="start" sideOffset={4} colorMode={theme} padding="none"
          data-agent-source-popover="" aria-label={t.sources} initialFocus={false} finalFocus={false}>
          <SourcePicker key={pick.mode} listId={listId} onActiveOption={setActiveOption} pick={pick} keys={pickerKeys} lookup={searchGraph} choose={choose} chooseRoom={chooseRoom} close={closePicker}
            thread={agentChats.snapshot().selection.thread} t={t}/>
        </PopoverPopup>
      </PopupContainer.Provider>}
      <SourceChips refs={sources} openSource={openSource} labels={t} removable/>
      <div className={messageStyles.composerContent}><div className={messageStyles.composerInput}>
      <textarea ref={focusRef} className={inputStyles.input} aria-label={t.prompt} rows={1} value={draft} placeholder={t.prompt} readOnly={submitting}
        role={pick && pick.from!==undefined ? "combobox" : undefined}
        aria-autocomplete="list" aria-expanded={!!pick && pick.from!==undefined}
        aria-controls={pick && pick.from!==undefined ? listId : undefined}
        aria-activedescendant={pick && pick.from!==undefined ? activeOption : undefined}
        onChange={event => change(event.target.value,event.target.selectionStart)}
        onKeyDown={event => {
          if (event.key==="Enter" && event.shiftKey) {event.stopPropagation();return;}
          if (pick && pickerKeys.current?.(event)) return;
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();ask();
          }
        }}/>
      </div></div>
      <div className={messageStyles.composerActions+" ls-agent-compose-actions"}>
        <div className="ls-agent-composer-tools"><PopoverTrigger disabled={busy || loading} render={
          <IconButton type="button" size="sm" shape="round" hint="familiar" aria-label={t.addSources}
            title={t.addSources} icon={<PlusIcon size={16}/>}/>}/>
        <ComposerAssistant agent={agent} agents={agents} labels={t} settings={settings} create={create} inChat={inChat} disabled={busy || loading}/></div>
        {busy
          ? <IconButton type="button" variant="ghost" size="toolbar" aria-label={t.stop} title={t.stop}
              onClick={() => void agentChats.stop()} icon={<StopIcon size={16}/>}/>
          : <IconButton type="submit" variant={draft.trim() ? "primary" : "ghost"} size="toolbar"
              style={accentButtonStyle} aria-label={t.send} title={t.send} disabled={!ready || !draft.trim() || loading}
              icon={<ArrowUpIcon size={16}/>}/>}
      </div>
    </form></PopoverRoot>
  </div>;
}

function ShareMenu({label,action,disabled,open}: {label:string;action:string;disabled:boolean;open():void}) {
  return <MenuRoot><MenuTrigger disabled={disabled} render={<button className="ls-agent-icon" type="button" aria-label={label} title={label}>
    <DotsThreeIcon size={17}/></button>}/><MenuPopup align="end" size="compact"><MenuItem onClick={open}>{action}</MenuItem></MenuPopup></MenuRoot>;
}
const proposalFiles=new Map<string,File>();
function AgentPanel({labels:t,theme,settings,openSource:openGraphSource,currentPage,searchGraph,libraryDestination,savePdf}:Props) {
  const {agents,rosterKnown,provider,error} = useAgents();
  const state = useSyncExternalStore(agentChats.subscribe,agentChats.snapshot);
  const [queued,setQueued]=useState<{thread:string|undefined;target:Destination}>();
  const header=useRef<HTMLElement>(null);
  const [applying,setApplying] = useState(false);
  const [actionError,setActionError] = useState("");
  const [saved,setSaved] = useState<{thread:string;ref:Source}>();
  const [sharing,setSharing] = useState<{repo:string;one?:string}>();
  const input = useRef<HTMLTextAreaElement>(null);
  const {timeline,following} = useFollowLatest(state,true);
  const selectedAgent = agents.find(item => item.key === state.selection.agent);
  const agent = selectedAgent ?? agents[0];
  const agentKey = agent?.key;
  useEffect(() => {
    if (agentKey && !state.selection.agent && !state.selection.thread) agentChats.choose(agentKey);
  },[agentKey,state.selection.agent,state.selection.thread]);
  const current = state.selection.history.find(item => item.id === state.selection.thread);
  const speaker = selectedAgent?.name ?? t.title;
  const disabled = state.busy || state.loading;
  const native=useNativeDevice(agent?.type ?? codexType);
  const ready = agent && agent.type!==codexType ? native?.state==="ready" : provider.readiness==="ready";
  const draftKey = state.selection.thread ?? agent?.key;
  useLayoutEffect(() => {
    if (focusAfterSource && (input.current || rosterKnown)) {
      focusAfterSource = false;
      input.current?.focus({preventScroll:true});
    }
  }, [state.sources, draftKey, rosterKnown]);
  const preview = state.proposal;
  const [,filesChanged]=useState(0);
  const attachment=preview && proposalFiles.get(preview.call);
  useEffect(()=>bindWindowAction(async(action,args)=>{
    if(currentGraph().toLowerCase()!==args.repo.toLowerCase()) throw Error(t.targetUnavailable);
    if(action==="send") {
      const {sendAgentMessage}=await import("./workspace-cli");
      return sendAgentMessage(args.repo,args.text,args.recipient,args.parent);
    }
    if(action==="library-location" || action==="create-library-location") return libraryDestination(args.repo,action==="create-library-location");
    if(action==="save-pdf") {
      const file=proposalFiles.get(args.call);
      if(!file || file.name!==args.fileName || !/\.pdf$/i.test(file.name))throw Error(t.choosePdf);
      return savePdf(args.repo,args.paper,file);
    }
    throw Error("Unknown window action.");
  }),[t,libraryDestination,savePdf]);
  const replyError=error ?? (state.error==="WORKSPACE_EMPTY_REPLY" ? t.emptyReply : state.error);
  const missingProject=replyError?.endsWith("WORKSPACE_PROJECT_UNAVAILABLE");
  const missingSource=replyError?.match(/WORKSPACE_SOURCE_UNAVAILABLE:([\da-f-]+)$/i)?.[1];
  const sourceLabel=missingSource && state.sources.find(ref=>ref.id===missingSource)?.label;

  function openSource(ref:Source) {
    if(ref.kind!=="history"){openGraphSource(ref);return;}
    const chosen=state.selection.history.find(old=>old.id===ref.thread);
    if (!chosen || state.busy) return;
    void agentChats.open(chosen).then(()=>requestAnimationFrame(()=>{
      document.querySelector('[data-agent-message="'+CSS.escape(ref.id)+'"]')?.scrollIntoView({block:"center"});
    }));
  }
  async function decide(accept:boolean) {
    if(!preview || applying) return;
    setActionError("");setApplying(true);
    try {
      const ref=await agentCall<Source|null>("decide-note",{thread:preview.threadId,call:preview.call,accept,fileName:attachment?.name});
      proposalFiles.delete(preview.call);
      if(ref){
        setSaved({thread:preview.threadId,ref});
        if(preview.target.kind==="new-page")openGraphSource(ref);
      }
      agentChats.clearProposal(preview.call);
    } catch(e){
      const message=(e as Error).message;
      const label=message.endsWith("WORKSPACE_PAGE_EXISTS") ? t.pageExists
        : message.endsWith("WORKSPACE_DESTINATION_UNAVAILABLE") ? t.targetUnavailable : undefined;
      setActionError(label ? label.replace("{name}",()=>preview.target.label) : message);
    }
    finally{setApplying(false);}
  }
  useEffect(() => { if (ready) void agentChats.restore(); }, [ready]);
  function openSettings(key?:string,trigger?:HTMLElement) {
    const panel=header.current?.closest(".ls-agent-panel");
    settingsOpener=trigger ?? panel?.querySelector<HTMLElement>(key ? "[data-agent-settings]" : "[data-agent-switch]")
      ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    settingsTarget=key ?? null;
    settings();
  }

  return <section className="ls-agent-panel" aria-label={t.title}>
    <header ref={header} className="ls-agent-panel-head">
      <MenuRoot onOpenChange={open=>{if (open) void agentChats.refreshHistoryTitles();}}>
        <MenuTrigger disabled={disabled} render={<button type="button" className="ls-agent-session-title" aria-label={t.history}
          title={current?.title ?? t.history}>
          <span>{current?.title ?? t.newChat}</span><CaretDownIcon aria-hidden="true"/>
        </button>}/>
        <MenuPopup data-session-history="" align="start" side="bottom" size="wide" aria-label={t.history}>
          <MenuGroup><MenuGroupLabel>{t.history}</MenuGroupLabel>
            <MenuRadioGroup value={current?.id ?? ""} onValueChange={id=>{
              const next=agentChats.snapshot().selection.history.find(item=>item.id===id);
              if (next && current?.id!==id) {following.current=true;void agentChats.open(next);}
            }}>
              {state.selection.history.map(item=><MenuRadioItem closeOnClick key={item.id} value={item.id} label={item.title} title={item.title}>
                <span>{item.title}</span>
              </MenuRadioItem>)}
            </MenuRadioGroup>
            {!state.selection.history.length && <MenuNote>{t.emptyHistory}</MenuNote>}
          </MenuGroup>
        </MenuPopup>
      </MenuRoot>
      <ShareMenu label={t.actions} action={t.share} disabled={disabled || !state.messages.length} open={()=>setSharing({repo:currentGraph()})}/>
      <ToolButton label={t.newChat} disabled={disabled} onClick={() => {
        following.current = true;
        agentChats.newChat();
        requestAnimationFrame(() => input.current?.focus());
      }}><PlusIcon /></ToolButton>
    </header>
    <div className="ls-agent-transcript logseq-buzz" data-color-mode={theme} aria-label={t.conversation}>
      <div ref={timeline} className="ls-agent-entries">
        {!state.messages.length && !state.loading && rosterKnown && <div className="ls-agent-empty">
          {agent ? t.emptyChat : <button type="button" className="ls-agent-primary" onClick={() => openSettings()}>{t.create}</button>}
        </div>}
        {state.messages.map(message => message.role === "tool"
          ? <Tool key={message.key} item={message.item} agentName={agent?.name ?? ""}/>
          : <div key={message.key} className="ls-agent-message" data-role={message.role} data-agent-message={message.key}
              aria-label={message.role === "user" ? t.you : speaker}>
              <div className="ls-agent-byline">
                <span className="ls-agent-speaker">{message.role === "user" ? t.you : speaker}</span>
                {message.key !== "pending" && <div className="ls-agent-message-menu"><ShareMenu label={t.messageActions}
                  action={t.share} disabled={disabled} open={()=>setSharing({repo:currentGraph(),one:message.key})}/></div>}
              </div>
              {message.role === "user" ? <><div className="ls-agent-question">{message.text}</div>
                {message.retryFor && state.retryKey===message.retryFor && <button type="button" className="ls-agent-action" disabled={disabled} onClick={()=>void agentChats.retry()}>{t.retry}</button>}
                <SourceChips refs={message.sources ?? []} openSource={openSource} labels={t}/></>
                : <><div className="ls-agent-reply-body"><Reply text={message.text}/></div>
                  <SourceChips refs={message.sources ?? []} openSource={openSource} labels={t}/></>}
            </div>)}
        {preview && <section className="ls-agent-proposal">
          <strong>{preview.target.kind==="new-page" && t.newPage+" · "}{displaySource(preview.target)}</strong>{preview.text && <pre className="ls-agent-proposal-text">{preview.text}</pre>}
          {preview.property && <p><strong>{preview.property.name}</strong> · {preview.property.old.join(", ")||"—"} → {preview.property.new.join(", ")||"—"}</p>}
          {preview.literature && <div className="ls-agent-library-preview">
            <p>{t.literatureRecord} · {preview.literature.location.label}</p>
            {preview.literature.changes.map(change=><p key={change.field}><strong>{change.field}</strong> · {change.old && change.old+" → "}{change.value || "—"}</p>)}
            {preview.literature.input.asset ? <p>PDF · {preview.literature.input.asset}</p> :
              <label key={preview.call}>{t.choosePdf}<input type="file" accept=".pdf,application/pdf"
                onChange={event=>{const file=event.currentTarget.files?.[0];if(file)proposalFiles.set(preview.call,file);else proposalFiles.delete(preview.call);filesChanged(value=>value+1);}}/>
                {attachment && <span>{attachment.name}</span>}</label>}
          </div>}
          {preview.target.kind==="new-page" && <p>{t.journalEntry} · [[{preview.target.label}]]</p>}
          <SourceChips refs={preview.sources ?? []} openSource={openSource} labels={t}/>
          <div className="ls-agent-reply-actions"><button type="button" disabled={applying} className="ls-agent-primary"
            onClick={()=>void decide(true)}>{t.confirmSave}</button><button type="button" disabled={applying}
            onClick={()=>void decide(false)}>{t.cancel}</button></div></section>}
        {saved && saved.thread===state.selection.thread && <button className="ls-agent-saved" type="button" onClick={()=>openGraphSource(saved.ref)}>{t.savedNote}</button>}
        {state.progress.map(step => <Tool key={step.id} item={step} agentName={agent?.name ?? ""}/>)}
        {state.answer && <div className="ls-agent-message" data-role="agent" data-streaming="true" aria-label={speaker}>
          <div className="ls-agent-byline"><span className="ls-agent-speaker">{speaker}</span></div>
          <div className="ls-agent-reply-body">{state.answer}</div>
        </div>}
        {state.busy && !state.progress.length && !state.answer && <p className="ls-agent-progress" role="status">{t.working}</p>}
        {state.interrupted && <p className="ls-agent-progress" role="status">{t.interrupted}</p>}
        {state.loading && <p className="ls-agent-progress" role="status">{t.loading}</p>}
        {agent?.type!==codexType && native && native.state!=="ready" && <p role="status">{nativeStatus(native,t)}</p>}
        {agent?.type===codexType && provider.readiness === "attention" && <p className="ls-agent-progress" role="status">
          {deviceInfo() ? t[deviceInfo()!.state] : provider.error}
          {" "}<button type="button" onClick={event => openSettings("device",event.currentTarget)}>{t.device}</button></p>}
        {replyError && <p role="alert">{missingProject ? t.projectUnavailable
          : missingSource ? sourceLabel ? t.replaceSource.replace("{name}",()=>sourceLabel) : t.sourceUnavailable
          : replyError}
          {missingProject && agent && <>{" "}<button type="button" className="ls-agent-list-link"
            onClick={event=>openSettings(agent.key,event.currentTarget)}>{t.chooseProject}</button></>}
        </p>}
        {actionError && <p role="alert">{actionError}</p>}
      </div>
    </div>
    {queued && queued.thread===state.selection.thread && queued.target.ref.repo===currentGraph() &&
      <div className="ls-agent-share-status" role="status"><span>{t.queued.replace("{name}",()=>queued.target.label)}</span>
        <button type="button" onClick={()=>{openGraphSource(queued.target.ref);setQueued(undefined);}}>{t.viewConversation}</button>
      </div>}
    {sharing && <ShareConversation repo={sharing.repo} initial={sharing.one} agent={agent?.name ?? ""} t={t}
      messages={state.messages} onQueued={target=>setQueued({thread:state.selection.thread,target})} close={()=>setSharing(undefined)}/>}
    {draftKey && agent && <AgentComposer key={draftKey} draftKey={draftKey} theme={theme} submitting={state.submitting} agent={agent} agents={agents} inChat={!!current}
      sources={state.sources} openSource={openSource} searchGraph={searchGraph}
      labels={t} create={()=>openSettings()} settings={() => openSettings(agent.key)} ready={ready} busy={state.busy} loading={state.loading}
      focusRef={input} onAsk={text => {following.current = true; void agentChats.ask(agent,text,currentPage());}}/>}
  </section>;
}

function mount(element:HTMLElement, region:"settings" | "agent", props:Props) {
  const root = createRoot(element);
  const update = (next:Props) => root.render(region === "settings" ? <AgentSettings {...next} /> : <AgentPanel {...next} />);
  update(props);
  return {update,dispose:() => root.unmount()};
}
async function briefingProfile() {
  const profiles = await briefingProfiles();
  return profiles.find(profile => profile.agent===agentChats.snapshot().selection.agent) ?? profiles[0] ?? null;
}
Object.assign(globalThis,{LogseqBuzzAgent:{mount,requestSettingsLeave,restoreSettingsFocus,addSources:addSourcesToComposer,briefingProfile,briefingProfiles}});
