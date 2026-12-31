// Agent Studio management panel: browser entry shell loaded by dsh's client module loader.
// Tab implementations, i18n, global widgets, and CSS are served from /agent-studio-assets/ as native browser modules.
window.__ModuleLoader__.load({id:`agent-studio-dsh`,factory:require=>{
var module={exports:{}};var exports=module.exports;
Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
const React=require(`react`);
const h=React.createElement,{useState,useEffect,useCallback,useRef}=React;

const PANEL_ID=`agent-studio-hosts`;
const POLL_MS=3000;
const LIVE_SAFETY_POLL_MS=9000;
const EVENT_REFRESH_DEBOUNCE_MS=80;
const READ_TIMEOUT_MS=15000;
const TABS=[`workspaces`,`hosts`,`agents`,`profiles`,`runs`,`workflows`,`autopilot`,`assistant`,`notify`,`work`];
const resolveTabTarget=(name,nextIntent)=>(name===`notify`&&nextIntent?.view===`assistant`?{tab:`assistant`,intent:null}:name===`autopilot`&&nextIntent?.view===`workflows`?{tab:`workflows`,intent:null}:{tab:name,intent:nextIntent??null});
const TONE={ready:`ok`,connected:`ok`,completed:`ok`,enabled:`ok`,active:`ok`,resumed:`ok`,promoted:`ok`,info:`ok`,registering:`warn`,creating:`warn`,connecting:`warn`,unknown:`warn`,running:`warn`,paused:`warn`,awaiting_human:`warn`,sleeping_awaiting_human:`warn`,queued:`warn`,coding:`warn`,verifying:`warn`,action:`warn`,archived:`warn`,dismissed:`warn`,suspended:`bad`,failed:`bad`,interrupted:`bad`,cancelled:`bad`,expired:`bad`,urgent:`bad`};
const isZh=()=>/^zh/i.test(globalThis.navigator?.language??``);

let activeUiWorkspace=null,activeDshWorkspaces=null,activeDshSessions=null,activeLayout=null,activeRemote=null,activeRemoteSession=null,activeEventRuntime=null,activePaletteHandlers=null,pendingTabIntent=null;
const uiWorkspaceListeners=new Set(),tabRequestListeners=new Set(),eventStreamListeners=new Set(),eventChangeListeners=new Set(),runtimeReadyListeners=new Set();
const setUiWorkspace=next=>{activeUiWorkspace=next??null;for(const fn of uiWorkspaceListeners) fn(activeUiWorkspace);};
const remembered={
  get:()=>{try {return globalThis.sessionStorage?.getItem(`agent-studio-tab`);} catch(error) {console.warn(error);return null;}},
  set:value=>{try {globalThis.sessionStorage?.setItem(`agent-studio-tab`,value);} catch(error) {console.warn(error);}},
};
const openStudioTab=(name,nextIntent=null)=>{const r=resolveTabTarget(name,nextIntent);remembered.set(r.tab);if(tabRequestListeners.size===0) {pendingTabIntent=r.intent;} else {pendingTabIntent=null;for(const fn of tabRequestListeners) fn(r.tab,r.intent);} activeLayout?.selectPanel?.(PANEL_ID);};
const openRunsPanel=()=>openStudioTab(`runs`);
const startSuperAgentSession=opts=>activePaletteHandlers?.startSuperAgent?activePaletteHandlers.startSuperAgent(opts&&typeof opts===`object`&&!(`nativeEvent` in opts)?opts:{}):(openStudioTab(`runs`),null);
let eventStreamSnapshot={mode:`idle`,cursor:0,summary:null,pendingApprovals:[],activeRuns:[],resyncSeq:0,lastEventAt:0,isLeader:false};
const emitEventSnapshot=next=>{eventStreamSnapshot=next;for(const fn of eventStreamListeners) { try { fn(eventStreamSnapshot); } catch(err) { console.warn(err); } }};
const emitEventChange=(kind,payload)=>{for(const fn of eventChangeListeners) { try { fn(kind,payload); } catch(err) { console.warn(err); } }};
function useGlobalEvents() {
  const [snap,setSnap]=useState(()=>eventStreamSnapshot);
  useEffect(()=>{const listener=next=>setSnap(next);eventStreamListeners.add(listener);setSnap(eventStreamSnapshot);return ()=>{eventStreamListeners.delete(listener);};},[]);
  return snap;
}

// randomUUID requires a secure context; getRandomValues also works on LAN HTTP.
const requestId=()=>globalThis.crypto.randomUUID?.()??Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,`0`)).join(``);
const sendDshPrompt=async(sessionId,promptText,mode=`queue`,extraBlocks=null)=>{
  if(!sessionId||!promptText||typeof activeRemoteSession?.prompt!==`function`) return {ok:false,reason:`unavailable`};
  let tz;try {tz=Intl.DateTimeFormat().resolvedOptions().timeZone;} catch(err) {console.warn(err);}
  const content=[{type:`text`,text:promptText}];
  if(Array.isArray(extraBlocks)) {
    for(const b of extraBlocks) {
      if(b&&b.type===`image`&&typeof b.data===`string`&&b.data.length>0&&/^(?:image\/(?:png|jpeg|webp|gif))$/.test(String(b.mediaType??``))) {
        content.push({type:`image`,mediaType:b.mediaType,data:b.data,...(typeof b.name===`string`&&b.name?{name:b.name}:{})});
      }
    }
  }
  const res=await activeRemoteSession.prompt({requestId:requestId(),sessionId,mode,content,...(tz?{clientTimeZone:tz}:{})});
  return res?.ok===false?{ok:false,error:res.error}:{ok:true};
};

async function call(method,payload={},opts={}) {
  const ms=opts.timeoutMs??0,outer=opts.signal??null;
  const ctrl=(ms>0||outer)&&typeof AbortController===`function`?new AbortController():null;
  let timer=null;
  const work=(async()=>{
    const rpcId=requestId();
    const body=method===`agent.control`&&payload.op_id===undefined?{...payload,op_id:`ui-${rpcId}`}:payload;
    const reply=await fetch(`/agent-studio-rpc/${method}`,{method:`POST`,headers:{'content-type':`application/json`},...(ctrl?{signal:ctrl.signal}:{}),
      body:JSON.stringify({type:`client-request`,rpcId,method,payload:body})}).catch(err=>{
        throw Object.assign(new Error(err?.name===`AbortError`?`request timed out`:`the dsh server did not answer`),{code:err?.name===`AbortError`?`timeout`:`network`});
      });
    if(!reply.ok) throw Object.assign(new Error(`HTTP ${reply.status}`),{code:`http-${reply.status}`});
    const envelope=await reply.json();
    if(!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message??`request failed`),{code:String(envelope.result?.error?.code??`error`).replace(/^agent-studio\//,``)});
    return envelope.result.value;
  })();
  if(!(ms>0)&&!outer) return work;
  let canceled=false,onOuter=null;
  work.catch(err=>{if(!canceled) console.warn(err);});
  const guard=new Promise((_,reject)=>{
    const abortWith=(code,msg)=>{canceled=true;ctrl?.abort();reject(Object.assign(new Error(msg),{code}));};
    if(outer?.aborted) { abortWith(`aborted`,`request aborted`); return; }
    if(outer) { onOuter=()=>abortWith(`aborted`,`request aborted`); outer.addEventListener(`abort`,onOuter,{once:true}); }
    if(ms>0) timer=setTimeout(()=>abortWith(`timeout`,`request timed out`),ms);
  });
  try { return await Promise.race([work,guard]); }
  finally { if(timer!==null) clearTimeout(timer); if(outer&&onOuter) outer.removeEventListener(`abort`,onOuter); }
}
const parseTags=text=>text.split(`,`).map(tag=>tag.trim().toLowerCase()).filter(Boolean);

function Badge({state,label}) {
  return h(`span`,{className:`as-pill`,style:{border:`0`,padding:`0`},'data-state':state},h(`span`,{className:`as-dot`,'data-tone':TONE[state]}),label);
}
function Button({label,onClick,disabled,testId,variant,small,pressed,title,submit,danger,ariaLabel,buttonRef}) {
  const className=[`as-btn`,variant&&`as-btn-${variant}`,danger&&`as-btn-danger`,small&&`as-btn-small`].filter(Boolean).join(` `);
  return h(`button`,{ref:buttonRef,type:submit?`submit`:`button`,className,disabled,onClick,title,'aria-label':ariaLabel,'data-testid':testId,...(pressed===undefined?{}:{'aria-pressed':String(pressed)})},label);
}
function Problem({t,error,testId,className}) {
  const friendly=t.errors[error.code]??t.explain[error.code];
  const message=error.message||error.code||String(error);
  const detail=error.code&&error.code!==message?`${error.code}: ${message}`:message;
  return h(`div`,{className,'data-tone':`bad`,role:`alert`,'data-testid':testId},
    friendly?h(`div`,null,friendly):null,
    h(`div`,{className:friendly?`as-mono as-muted`:undefined,style:friendly?{marginTop:`2px`}:undefined},detail));
}
const Icon=({d,size=14})=>h(`svg`,{width:size,height:size,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,strokeLinejoin:`round`,'aria-hidden':true,style:{flex:`none`}},h(`path`,{d}));
const Empty=({text,children})=>h(`div`,{className:`as-empty`},h(`div`,null,text),children);
const SectionHead=({title,count,children})=>h(`div`,{className:`as-section-head`},h(`h3`,null,title),count===undefined?null:h(`span`,{className:`as-count`},String(count)),h(`span`,{className:`as-grow`}),children);

let bundlePromise=null;
function loadModules() {
  if(!bundlePromise) {
    bundlePromise=Promise.all([`/agent-studio-assets/i18n.mjs`,`/agent-studio-assets/hosts-tab.mjs`,`/agent-studio-assets/workspaces-tab.mjs`,`/agent-studio-assets/profiles-tab.mjs`].map(u=>import(u)))
      .then(([i18n,hostsMod,workspacesMod,profilesMod])=>{
        const deps={React,call,parseTags,Badge,Button,Problem,Icon,Empty,SectionHead,...hostsMod.createFormControls(React)};
        return {
          dictionary:i18n.dictionary,hostAvailability:hostsMod.hostAvailability,sessionReady:workspacesMod.sessionReady,
          triggerCommandPalette:workspacesMod.triggerCommandPalette,openQuickModelSetup:workspacesMod.openQuickModelSetup,
          HostsTab:hostsMod.createHostsTab(deps),WorkspacesTab:workspacesMod.createWorkspacesTab(deps),
          MulticaSidebar:hostsMod.createMulticaSidebar?.(deps)??(()=>null),WorkHubTab:hostsMod.createWorkHubTab?.(deps)??(()=>null),
          RunsTab:workspacesMod.createRunsTab({...deps,requestId,timeoutMs:READ_TIMEOUT_MS}),ProfilesTab:profilesMod.createProfilesTab(deps),
          AgentsTab:profilesMod.createAgentsTab?.(deps)??(()=>null),AutopilotTab:profilesMod.createAutopilotTab?.(deps)??(()=>null),NotifyTab:profilesMod.createNotifyTab?.(deps)??(()=>null),
          WorkflowsTab:profilesMod.createWorkflowsPanel?.(deps)??(()=>null),AssistantTab:profilesMod.createAssistantPanel?.(deps)??(()=>null),
        };
      }).catch(err=>{bundlePromise=null;throw err;});
  }
  return bundlePromise;
}

function Panel({useWorkspaces}={}) {
  // Keep hook order stable (states[2]=data, states[4]=loadError, effects[0]=loadModules, effects[1]=load+poll).
  const [mods,setMods]=useState(null);
  const [modError,setModError]=useState(null);
  const [data,setData]=useState({hosts:[],workspaces:[],profiles:[],runs:[],projects:[],tasks:[],egress:{},checks:{},stale:{runs:false,egress:{},checks:{}},loaded:false});
  // Count only registered Studio workspaces, including sessions opened through dsh's sidebar.
  const hasSessions=useWorkspaces?.(state=>state.items.some(item=>item.sessionIds.length>0&&data.workspaces.some(ws=>ws.dsh_workspace_id===item.workspaceId)));
  // F-P1-2: select stable state.items reference (never allocate fresh arrays inside useSyncExternalStore selector).
  const wsItems=useWorkspaces?.(state=>state?.items);
  const buildKnownSessionIds=()=>Array.isArray(wsItems)?new Set(wsItems.flatMap(item=>item?.sessionIds??[])):null;
  const knownSessionIds=typeof React.useMemo===`function`?React.useMemo(buildKnownSessionIds,[wsItems]):buildKnownSessionIds();
  const [error,setError]=useState(null);
  const [loadError,setLoadError]=useState(null);
  const [busy,setBusy]=useState(null);
  const [tab,setTab]=useState(()=>{const saved=remembered.get();return TABS.includes(saved)?saved:`workspaces`;});
  const [intent,setIntent]=useState(()=>{const p=pendingTabIntent;pendingTabIntent=null;return p;});
  const [modAttempt,setModAttempt]=useState(0);
  const [uiWorkspace,setUiWsState]=useState(()=>activeUiWorkspace);
  const [eventsState,setEventsState]=useState(()=>eventStreamSnapshot);
  const [notifyEnabled,setNotifyEnabledState]=useState(()=>activeEventRuntime?.getNotifyEnabled?.()??false);
  const [notifyPermission,setNotifyPermission]=useState(()=>typeof globalThis.Notification===`function`?globalThis.Notification.permission:`unsupported`);
  // Drafts live only for this panel, across tab changes, never in browser storage.
  const [workspaceDraft,setWorkspaceDraft]=useState(null);
  const [hostDraft,setHostDraft]=useState(null);
  const [profileDrafts,setProfileDrafts]=useState({});
  const [workScope,setWorkScope]=useState({view:`all`,projectId:null});
  const alive=useRef(true);
  const loadSeq=useRef(0);
  const appliedSeq=useRef(0);
  const inFlight=useRef(0);
  const lastLoadAt=useRef(0);
  const hasLoadError=useRef(false);
  const eventsModeRef=useRef(eventStreamSnapshot.mode);
  const unmountCtrl=useRef(null);
  const openSessionSeq=useRef(0);
  const activeOps=useRef(new Set()),tabRefs=useRef({}),hasLoaded=useRef(false),bgTimeoutStreak=useRef(0);
  const tabId=React.useId?.()??PANEL_ID;

  useEffect(()=>{
    let active=true;
    setModError(null);
    loadModules().then(loaded=>{if(active) setMods(loaded);},failure=>{if(active) setModError(failure);});
    return ()=>{active=false;};
  },[modAttempt]);

  const load=useCallback(async(opts={})=>{
    const isBg=Boolean(opts?.background),seq=++loadSeq.current;
    inFlight.current+=1; lastLoadAt.current=Date.now();
    const readOpts={timeoutMs:READ_TIMEOUT_MS,signal:unmountCtrl.current?.signal??null};
    const reportErr=err=>{
      if(!err) { bgTimeoutStreak.current=0; hasLoadError.current=false; setLoadError(null); return; }
      hasLoadError.current=true;
      if(isBg&&hasLoaded.current&&err?.code===`timeout`&&bgTimeoutStreak.current<1) { bgTimeoutStreak.current+=1; return; }
      bgTimeoutStreak.current=0; setLoadError(err);
    };
    try {
      const [hosts,workspaces,profiles,runsOutcome]=await Promise.all([
        call(`host.list`,{},readOpts), call(`workspace.list`,{include_failed:true},readOpts), call(`profile.list`,{},readOpts),
        call(`agent.list`,{},readOpts).then(value=>({ok:true,value}),err=>({ok:false,error:err})),
      ]);
      if(!alive.current||seq<=appliedSeq.current) return;
      const used=[...new Set(hosts.map(host=>host.profile_id).filter(Boolean))],onlineHosts=hosts.filter(host=>host.daemon_online);
      const [checkOutcomes,egressOutcomes,nextProjects,nextTasks]=await Promise.all([
        Promise.all(used.map(id=>call(`profile.check`,{profile_id:id},readOpts).then(value=>({ok:true,id,value}),err=>({ok:false,id,error:err})))),
        Promise.all(onlineHosts.map(host=>call(`egress.status`,{host_id:host.host_id},readOpts).then(value=>({ok:true,id:host.host_id,value}),err=>({ok:false,id:host.host_id,error:err})))),
        call(`project.list`,{},readOpts).then(v=>Array.isArray(v?.projects)?v.projects:null,err=>{void err;return null;}),
        call(`task.list`,{include_closed:false,limit:150},readOpts).then(v=>Array.isArray(v?.tasks)?v.tasks:null,err=>{void err;return null;}),
      ]);
      let partialError=runsOutcome.ok?null:runsOutcome.error;
      for(const item of egressOutcomes) if(!item.ok&&!partialError) partialError=item.error;
      for(const item of checkOutcomes) if(!item.ok&&!partialError) partialError=item.error;
      if(alive.current&&seq>appliedSeq.current) {
        appliedSeq.current=seq; hasLoaded.current=true;
        setData(prev=>{
          const merge=(outcomes,prevMap)=>{
            const next={},stale={};
            for(const item of outcomes) {
              if(item.ok) next[item.id]=item.value;
              else { if(Object.hasOwn(prevMap??{},item.id)) next[item.id]=prevMap[item.id]; stale[item.id]=item.error?.message??item.error?.code??`error`; }
            }
            return [next,stale];
          };
          const [nextEgress,staleEgress]=merge(egressOutcomes,prev.egress),[nextChecks,staleChecks]=merge(checkOutcomes,prev.checks);
          return {
            hosts,workspaces,profiles,runs:runsOutcome.ok?(runsOutcome.value?.runs??[]):prev.runs,
            projects:nextProjects??prev.projects,tasks:nextTasks??prev.tasks,
            egress:nextEgress,checks:nextChecks,stale:{runs:!runsOutcome.ok,egress:staleEgress,checks:staleChecks},loaded:true,
          };
        });
        reportErr(partialError);
      }
    } catch(failure) {
      if(alive.current&&seq>appliedSeq.current) { appliedSeq.current=seq; reportErr(failure); }
    } finally { inFlight.current=Math.max(0,inFlight.current-1); }
  },[]);

  useEffect(()=>{
    alive.current=true;
    unmountCtrl.current=typeof AbortController===`function`?new AbortController():null;
    load();
    // Under live healthy SSE, slow routine polls to a 9s safety sweep; on loadError/degraded/idle, poll every 3s; on 401/403, stop.
    const timer=setInterval(()=>{
      if(!alive.current||inFlight.current!==0) return;
      const mode=eventsModeRef.current;
      if(mode===`unauthorized`) return;
      if(mode===`live`&&!hasLoadError.current&&Date.now()-lastLoadAt.current<LIVE_SAFETY_POLL_MS) return;
      load({background:true});
    },POLL_MS);
    return ()=>{alive.current=false;clearInterval(timer);unmountCtrl.current?.abort();};
  },[load]);

  useEffect(()=>{
    let refreshTimer=null;
    const onSnap=next=>{eventsModeRef.current=next.mode;setEventsState(next);};
    const onChange=(kind,ev)=>{
      if(!alive.current||kind===`auth_revoked`) return;
      if(ev?.payload?.topic===`run`&&ev?.payload?.action===`step`) return;
      const d=ev?.payload?.detail;
      const delay=d?.state===`connecting`?600:d?.code===`channel-disconnected`?400:EVENT_REFRESH_DEBOUNCE_MS;
      if(refreshTimer!==null) clearTimeout(refreshTimer);
      refreshTimer=setTimeout(()=>{refreshTimer=null;if(alive.current) load();},delay);
    };
    const onWs=next=>setUiWsState(next);
    const onTabReq=(next,nextIntent)=>{const r=resolveTabTarget(next,nextIntent);if(TABS.includes(r.tab)) {setTab(r.tab);remembered.set(r.tab);if(r.intent) setIntent(r.intent);}};
    let stopPref=null;
    const bindRuntime=()=>{
      stopPref?.();
      stopPref=activeEventRuntime?.onNotifyChange?.(next=>setNotifyEnabledState(next))??null;
      if(activeEventRuntime) setNotifyEnabledState(activeEventRuntime.getNotifyEnabled());
    };
    eventStreamListeners.add(onSnap); eventChangeListeners.add(onChange); uiWorkspaceListeners.add(onWs);
    tabRequestListeners.add(onTabReq); runtimeReadyListeners.add(bindRuntime);
    onSnap(eventStreamSnapshot); onWs(activeUiWorkspace); bindRuntime();
    return ()=>{
      if(refreshTimer!==null) clearTimeout(refreshTimer);
      eventStreamListeners.delete(onSnap); eventChangeListeners.delete(onChange); uiWorkspaceListeners.delete(onWs);
      tabRequestListeners.delete(onTabReq); runtimeReadyListeners.delete(bindRuntime); stopPref?.();
    };
  },[load]);

  const go=(name,next)=>{const r=resolveTabTarget(name,next);setIntent(r.intent);setTab(r.tab);remembered.set(r.tab);};
  const consumeIntent=useCallback(()=>setIntent(null),[]);
  const run=useCallback(async(name,action)=>{
    if(activeOps.current.has(name)) return {ok:false,reason:`busy`};
    activeOps.current.add(name); setError(null); setBusy(name);
    try { const value=await action(); return {ok:true,value}; }
    catch(failure) { if(alive.current) setError(failure); await load(); if(alive.current) setError(failure); return {ok:false,error:failure}; }
    finally { activeOps.current.delete(name); if(alive.current) setBusy([...activeOps.current].at(-1)??null); }
  },[load]);

  // #47: Direct verified workspace entry by host:path card; fails in place on 503/unavailable without falling back to another workspace.
  const openSession=uiWorkspace?.openWorkspace?async workspace=>{
    const seq=++openSessionSeq.current;
    const fresh=await call(`workspace.get`,{workspace_id:workspace.workspace_id},{timeoutMs:READ_TIMEOUT_MS,signal:unmountCtrl.current?.signal??null});
    if(!alive.current||seq!==openSessionSeq.current) return;
    if(!mods.sessionReady(fresh)) {
      const code=fresh?.connection?.code||fresh?.error_code||(fresh?.state===`ready`?`channel-disconnected`:`workspace-not-found`);
      throw Object.assign(new Error(mods.dictionary().openSessionUnavailable),{code});
    }
    if(fresh.workspace_id!==workspace.workspace_id||fresh.dsh_workspace_id!==workspace.dsh_workspace_id||fresh.generation!==workspace.generation) {
      throw Object.assign(new Error(mods.dictionary().openSessionUnavailable),{code:`environment-generation-changed`});
    }
    await uiWorkspace.openWorkspace(fresh.dsh_workspace_id);
  }:undefined;

  const openRunSession=uiWorkspace?.openSession?entry=>{if(entry?.session_id) uiWorkspace.openSession(entry.session_id);}:null;
  const onToggleNotify=typeof globalThis.Notification===`function`&&activeEventRuntime?async()=>{const perm=await activeEventRuntime.toggleNotify(eventsState.pendingApprovals??[]);if(alive.current) setNotifyPermission(perm);}:null;
  const onTabKeyDown=event=>{
    if(/^(?:INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName)||event.target?.isContentEditable) return;
    const idx=TABS.indexOf(tab);
    const nextIdx=(event.key===`ArrowRight`||event.key===`ArrowDown`)?(idx+1)%TABS.length:(event.key===`ArrowLeft`||event.key===`ArrowUp`)?(idx-1+TABS.length)%TABS.length:event.key===`Home`?0:event.key===`End`?TABS.length-1:-1;
    if(nextIdx<0) return;
    event.preventDefault(); const next=TABS[nextIdx]; go(next); tabRefs.current[next]?.focus?.();
  };

  const cssLink=globalThis.document?.head?.querySelector?.(`link[data-agent-studio-css]`)?null:h(`link`,{rel:`stylesheet`,href:`/agent-studio-assets/styles.css`});
  if(modError) return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`},
    cssLink,
    h(`div`,{className:`as-wrap`},
      h(`div`,{className:`as-banner`,role:`alert`},
        h(`div`,{className:`as-grow`},String(modError.message??modError)),
        h(Button,{label:isZh()?`重试`:`Retry`,small:true,onClick:()=>setModAttempt(n=>n+1),testId:`panel-retry-load`}))));
  if(!mods) return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`,'aria-busy':true},
    cssLink,
    h(`div`,{className:`as-wrap`,role:`status`},isZh()?`正在加载工作台…`:`Loading Studio workspace…`));

  const t=mods.dictionary();
  const hostName=id=>data.hosts.find(host=>host.host_id===id)?.name;
  const availability=data.hosts.map(mods.hostAvailability);
  const hostsReady=availability.filter(state=>state===`ready`).length;
  const connected=data.workspaces.filter(workspace=>workspace.connection?.state===`connected`).length;
  const badHosts=data.hosts.filter((host,i)=>Boolean(host.error_code)||[`failed`,`suspended`,`disconnected`].includes(availability[i])).length;
  const badWorkspaces=data.workspaces.filter(workspace=>workspace.state!==`ready`||[`suspended`,`disconnected`].includes(workspace.connection?.state??`disconnected`)).length;
  const attention=badHosts+badWorkspaces;
  const pendingApprovalsCount=(data.runs??[]).filter(item=>item.state===`running`&&Boolean(item.pending_approval_id)).length;
  const asAttn=(Number(eventsState.summary?.assistant?.sleeping_checkpoints)||0)+(Number(eventsState.summary?.assistant?.urgent_triage)||0)+(Number(eventsState.summary?.assistant?.waiting_human)||0)+(Number(eventsState.summary?.assistant?.blocked)||0);
  const counts={workspaces:data.workspaces.length,hosts:data.hosts.length,profiles:data.profiles.length,runs:(data.runs??[]).length,autopilot:eventsState.summary?.autopilots?.enabled,assistant:asAttn>0?asAttn:undefined};
  const problem=error??loadError;
  const common={t,data,run,busy,load,go,intent,consumeIntent};
  const tabLabel=name=>t[name]??(name===`workflows`?t.tabWorkflows:name===`assistant`?t.tabAssistant:name===`work`?t.whTabWork:name);
  const selectWork=(view,projectId=null)=>{setWorkScope({view,projectId});go(`work`);};
  const runningCount=(data.runs??[]).filter(r=>r?.state===`running`).length;
  const inboxBadgeCount=pendingApprovalsCount+asAttn;

  return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`},
    cssLink,
    h(`div`,{className:`as-wrap`},
      h(`div`,{className:`as-top`},
        h(`h2`,{className:`as-h1`},t.title),
        data.loaded?h(`div`,{className:`as-summary`,'data-testid':`summary`},
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.hosts.length&&hostsReady===data.hosts.length?`ok`:undefined}),t.sumHosts(hostsReady,data.hosts.length)),
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.workspaces.length&&connected===data.workspaces.length?`ok`:undefined}),t.sumWorkspaces(connected,data.workspaces.length)),
          pendingApprovalsCount>0?h(`button`,{type:`button`,className:`as-pill`,'data-testid':`summary-approvals`,onClick:()=>go(`runs`)},h(`span`,{className:`as-dot`,'data-tone':`bad`}),t.sumPendingApprovals?t.sumPendingApprovals(pendingApprovalsCount):`${pendingApprovalsCount} pending`):null,
          asAttn>0?h(`button`,{type:`button`,className:`as-pill`,'data-testid':`summary-assistant`,onClick:()=>go(`assistant`)},h(`span`,{className:`as-dot`,'data-tone':`warn`}),t.as1SumAssistant?t.as1SumAssistant(asAttn):`${asAttn} assistant`):null,
          attention>0?h(`button`,{type:`button`,className:`as-pill`,'data-testid':`summary-attention`,onClick:()=>go(badWorkspaces>0?`workspaces`:`hosts`,badWorkspaces>0?{clearFilters:true}:null)},h(`span`,{className:`as-dot`,'data-tone':`bad`}),t.sumAttention(attention)):null,
          h(`button`,{type:`button`,className:`as-pill`,'data-testid':`open-super-agent`,onClick:startSuperAgentSession},t.superAgentBtn??`Super Agent`),
          h(`button`,{type:`button`,className:`as-pill`,'data-testid':`open-command-palette`,title:`Cmd+K / Ctrl+K`,onClick:()=>mods.triggerCommandPalette?.(data)},t.paletteBtn??`⌘K`)):null),
      eventsState.mode===`unauthorized`?h(`div`,{className:`as-banner`,role:`alert`,'data-testid':`panel-auth-expired`},
        h(`div`,{className:`as-grow`},t.errors?.unauthorized??(isZh()?`登录会话已过期，请刷新页面重新验证。`:`Session expired. Reload the page to sign in again.`)),
        h(Button,{label:isZh()?`刷新页面`:`Reload`,small:true,variant:`primary`,onClick:()=>globalThis.location?.reload?.(),testId:`panel-reload-page`})):null,
      problem?h(`div`,{className:`as-banner`},
        h(Problem,{t,error:problem,testId:`error`,className:`as-grow`}),
        h(Button,{label:t.dismiss,small:true,variant:`ghost`,onClick:()=>{setError(null);setLoadError(null);},testId:`error-dismiss`})):null,
      h(`div`,{className:`as-shell-grid`},
        h(mods.MulticaSidebar,{t,tab,tabId,tabRefs,counts,projects:data.projects??[],tasks:data.tasks??[],workspaces:data.workspaces??[],workView:workScope.view,activeProjectId:workScope.projectId,runningCount,inboxCount:inboxBadgeCount,onGo:go,onSelectWork:selectWork,onTabKeyDown,onProjectCreated:()=>load(),tabLabel}),
        h(`div`,{className:`as-shell-main`},
          ...TABS.map(name=>h(`div`,{key:name,role:`tabpanel`,id:`${tabId}-panel-${name}`,'aria-labelledby':`${tabId}-tab-${name}`,
            hidden:tab!==name,tabIndex:0,'aria-busy':!data.loaded&&!loadError},tab!==name?null:
            tab===`work`?h(mods.WorkHubTab,{t,data,run,busy,go,view:workScope.view,projectId:workScope.projectId,projects:data.projects??[],onProjectsChanged:load,onDataMutated:load,openSession,openRunSession,onOpenAssistant:startSuperAgentSession,onSendPrompt:sendDshPrompt,eventTick:`${eventsState.topicAt?.assistant??0}:${eventsState.topicAt?.workflow??0}:${eventsState.topicAt?.run??0}:${eventsState.resyncSeq??0}`})
            :tab===`workspaces`?h(mods.WorkspacesTab,{...common,hostName,openSession,hasSessions,workspaceDraft,setWorkspaceDraft})
            :tab===`hosts`?h(mods.HostsTab,{...common,openSession,hostDraft,setHostDraft,onQuickSetup:mods.openQuickModelSetup,openHere:hostId=>go(`workspaces`,{openDirectory:true,host_id:hostId})})
            :tab===`agents`?h(mods.AgentsTab,{...common,onOpenQuickSetup:mods.openQuickModelSetup})
            :tab===`runs`?h(mods.RunsTab,{...common,hostName,eventsMode:eventsState.mode===`idle`?null:eventsState.mode,openRunSession,knownSessionIds,notifyEnabled,notifyPermission,onToggleNotify})
            :tab===`workflows`?h(mods.WorkflowsTab,{t,workspaces:data.workspaces,run,busy,eventTick:`${eventsState.topicAt?.workflow??0}:${eventsState.topicAt?.workspace??0}:${eventsState.resyncSeq??0}`})
            :tab===`autopilot`?h(mods.AutopilotTab,{...common,eventTick:`${eventsState.topicAt?.autopilot??0}:${eventsState.topicAt?.workflow??0}:${eventsState.topicAt?.workspace??0}:${eventsState.resyncSeq??0}`})
            :tab===`assistant`?h(mods.AssistantTab,{t,run,busy,workspaces:data.workspaces,onOpenAssistant:startSuperAgentSession,onOpenWorkflows:()=>go(`workflows`),onOpenAutopilot:()=>go(`autopilot`),onOpenRuns:()=>go(`runs`),onDataMutated:load,onSendPrompt:sendDshPrompt,onOpenWorkspace:dshWsId=>uiWorkspace?.openWorkspace?.(dshWsId),onOpenSession:sid=>uiWorkspace?.openSession?.(sid),eventTick:`${eventsState.topicAt?.assistant??0}:${eventsState.topicAt?.workflow??0}:${eventsState.resyncSeq??0}`})
            :tab===`notify`?h(mods.NotifyTab,{...common,onOpenAssistant:startSuperAgentSession,eventTick:`${eventsState.topicAt?.assistant??0}:${eventsState.topicAt?.workflow??0}:${eventsState.topicAt?.notify??0}:${eventsState.resyncSeq??0}`})
            :h(mods.ProfilesTab,{...common,hostName,profileDrafts,setProfileDrafts})))))));
}

function PanelIcon({size}) {
  const edge=size??16;
  return h(`svg`,{width:edge,height:edge,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,strokeLinejoin:`round`,'aria-hidden':true},
    h(`rect`,{x:2,y:2.5,width:5,height:11,rx:1.2}),h(`rect`,{x:9,y:2.5,width:5,height:4.5,rx:1.2}),h(`rect`,{x:9,y:9,width:5,height:4.5,rx:1.2}));
}

function apply(ctx) {
  const label=()=>isZh()?`工作台`:`Studio`;
  if(typeof ctx.effect===`function`) {
    ctx.effect(()=>{
      let closed=false,disposeWidgets=null,disposeHeader=null,runtime=null;
      import(`/agent-studio-assets/workspaces-tab.mjs`).then(mod=>{
        if(closed) return;
        if(typeof mod.createEventRuntime===`function`) {
          runtime=mod.createEventRuntime({isZh,onOpenRuns:openRunsPanel,onOpenTab:openStudioTab,onSnapshot:emitEventSnapshot,onChange:emitEventChange});
          activeEventRuntime=runtime;for(const fn of runtimeReadyListeners) fn();runtime.start();
        }
        disposeHeader=mod.installWorkspaceHeaderAction?.(ctx.slots,{React,isZh,openStudioTab});
        if(typeof mod.installGlobalWidgets===`function`) {
          const selectDshModel=sel=>activeRemoteSession?.selectModel?.(sel);
          const forkDshSession=sid=>activeDshSessions?.fork?.({sessionId:sid,increaseTitle:true});
          const paletteHandlers=mod.createStudioPaletteHandlers({call,readTimeoutMs:READ_TIMEOUT_MS,getUiWorkspace:()=>activeUiWorkspace,getDshWorkspaces:()=>activeDshWorkspaces,openStudioTab,sessionReady:mod.sessionReady,selectDshModel});
          activePaletteHandlers=paletteHandlers;
          disposeWidgets=mod.installGlobalWidgets(ctx.slots,{React,call,isZh,panelId:PANEL_ID,readTimeoutMs:READ_TIMEOUT_MS,pollMs:POLL_MS,useGlobalEvents,openRunsPanel,openStudioTab,paletteHandlers,selectDshModel,forkDshSession,sendDshPrompt,getUiWorkspace:()=>activeUiWorkspace,getDshWorkspaces:()=>activeDshWorkspaces});
        }
      }).catch(error=>console.warn(`agent-studio: could not initialize global widgets`,error));
      return ()=>{closed=true;activePaletteHandlers=null;disposeWidgets?.();disposeHeader?.();if(runtime){runtime.stop();if(activeEventRuntime===runtime) activeEventRuntime=null;}};
    },`agent-studio: live events and global widgets`);
  }
  ctx.inject?.([`uiWorkspace`],scope=>{
    const uw=scope.get(`uiWorkspace`);setUiWorkspace(uw);
    const name=`conversation.session.panel.environment.row`;
    const EnvFallback=()=>null;
    const EnvRow=React.lazy(()=>import(`/agent-studio-assets/workspaces-tab.mjs`).then(
      ({createSessionEnvironmentRow})=>({default:createSessionEnvironmentRow({React,call,timeoutMs:READ_TIMEOUT_MS,pollMs:POLL_MS})}),
      err=>{console.warn(`agent-studio: could not load session environment row`,err);return {default:EnvFallback};}));
    scope.slots?.inject?.(name,()=>scope.slots.register({name,id:`environment`,order:-10,priority:-1,locale:`sessionPanel`,
      inject:()=>({editProject:workspaceId=>{uw?.editProject?.(workspaceId);}})},props=>h(React.Suspense,{fallback:null},h(EnvRow,props))));
    return ()=>{setUiWorkspace(null);};
  });
  ctx.inject?.([`workspaces`],scope=>{activeDshWorkspaces=scope.get(`workspaces`);return ()=>{activeDshWorkspaces=null;};});
  ctx.inject?.([`sessions`],scope=>{activeDshSessions=scope.get(`sessions`);return ()=>{activeDshSessions=null;};});
  ctx.inject?.([`uiConversation`],scope=>{let closed=false,stop;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({installRemoteToolNodes})=>{if(!closed) stop=installRemoteToolNodes?.(scope.get(`uiConversation`));}).catch(e=>console.warn(`agent-studio: remote tool nodes`,e));
    return ()=>{closed=true;stop?.();};});
  ctx.inject?.([`sidebarRight`],scope=>{let closed=false,stop;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({watchSidebarResize})=>{if(!closed) stop=watchSidebarResize(scope.get(`sidebarRight`));}).catch(e=>console.warn(`agent-studio: sidebar resize`,e));
    return ()=>{closed=true;stop?.();};});
  ctx.inject?.([`sidebarRightTabs`,`sidebarRight`],scope=>{let closed=false,stop;const sidebarRight=scope.get(`sidebarRight`),sidebarRightTabs=scope.get(`sidebarRightTabs`);
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({installSidebarWorkbench})=>{if(!closed&&installSidebarWorkbench) stop=installSidebarWorkbench({slots:scope.slots,sidebarRight,sidebarRightTabs,React,call,isZh,readTimeoutMs:READ_TIMEOUT_MS,useGlobalEvents,openRunsPanel,onOpenAssistant:startSuperAgentSession,onOpenAssistantPanel:()=>openStudioTab(`assistant`),sendDshPrompt,getUiWorkspace:()=>activeUiWorkspace});}).catch(e=>console.warn(`agent-studio: sidebar workbench`,e));
    return ()=>{closed=true;stop?.();};});
  // Optional services: keep Hosts independent of Better Sidebar and its load order.
  ctx.inject?.([`betterSidebar`,`sidebarRight`],scope=>{
    const sidebar=scope.get(`betterSidebar`),seat=scope.get(`sidebarRight`);
    let closed=false,stopEditor,stopBadges;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({watchEditorGeneration,installAgentCardBadges,wbSetTerminalDemoted})=>{
      if(closed) return;
      wbSetTerminalDemoted?.(true);
      stopEditor=watchEditorGeneration({sidebar,seat,call,isZh});
      if(typeof installAgentCardBadges===`function`) stopBadges=installAgentCardBadges({sidebar,React,call,isZh,useGlobalEvents,readTimeoutMs:READ_TIMEOUT_MS});
    }).catch(error=>console.warn(`agent-studio: could not load sidebar integrations`,error));
    return ()=>{closed=true;stopEditor?.();stopBadges?.();import(`/agent-studio-assets/workspaces-tab.mjs`).then(m=>m.wbSetTerminalDemoted?.(false)).catch(error=>console.warn(`agent-studio: sidebar terminal restore`,error));};
  });
  ctx.slots.inject(`main`,()=>ctx.slots.register({name:`main`,key:PANEL_ID},Panel));
  ctx.slots.inject(`sidebar.panellist`,()=>ctx.slots.register({name:`sidebar.panellist`,id:PANEL_ID,order:40,label},PanelIcon));
  // RC2: lower priority wins the same list cell. Register before fetching
  // assets so a restored chat never flashes the anchor or shows two rows.
  ctx.inject?.([`remote:session`],scope=>{const rs=scope.get(`remote:session`);activeRemoteSession=rs;return ()=>{if(activeRemoteSession===rs) activeRemoteSession=null;};});
  ctx.inject?.([`remote`],scope=>{
    activeRemote=scope.remote;
    const name=`conversation.session.panel.environment.row`;
    const host={getSnapshot:()=>scope.remote.$host,subscribe:fn=>scope.on(`connection/reset`,fn)};
    // #194 (I3): never reject into SlotErrorBoundary (which abdicates priority:-1 to native ProjectRow exposing anchor_path).
    const FolderFallback=()=>h(`div`,{'data-session-panel-row':``,'data-session-panel-project':``,'data-testid':`studio-session-folder-fallback`},
      h(`span`,{'data-row-part':`body`},h(`span`,{'data-row-part':`content`},isZh()?`目录不可用`:`Folder unavailable`)));
    const Folder=React.lazy(()=>import(`/agent-studio-assets/workspaces-tab.mjs`).then(
      ({createSessionFolder})=>({default:createSessionFolder({React,call,isZh,timeoutMs:READ_TIMEOUT_MS,pollMs:POLL_MS})}),
      err=>{console.warn(`agent-studio: could not load session folder`,err);return {default:FolderFallback};}));
    scope.slots.inject(name,()=>scope.slots.register({name,id:`project`,order:0,priority:-1,locale:`sessionPanel`,
      inject:()=>({hooks:{host}})},props=>h(React.Suspense,{fallback:null},h(Folder,props))));
    return ()=>{if(activeRemote===scope.remote) activeRemote=null;};
  });
  ctx.inject?.([`layout`],scope=>{
    const layout=scope.get(`layout`);activeLayout=layout;
    const openProfiles=()=>{remembered.set(`profiles`);layout.selectPanel(PANEL_ID);};
    let closed=false,stopModelSetup=null;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({installModelSetup})=>{
      if(!closed) stopModelSetup=installModelSetup(scope.slots,{React,call,openProfiles,openAddWorkspace:()=>openStudioTab(`workspaces`,{openDirectory:true}),timeoutMs:READ_TIMEOUT_MS});
    }).catch(error=>console.warn(`agent-studio: could not load model setup`,error));
    return ()=>{closed=true;stopModelSetup?.();if(activeLayout===layout) activeLayout=null;};
  });
}

exports.PANEL_ID=PANEL_ID;exports.apply=apply;exports.inject=[`slots`];
return module.exports}});
