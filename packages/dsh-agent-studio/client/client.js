// Agent Studio management panel: browser entry shell loaded by dsh's client module loader.
// Tab implementations, i18n and CSS are served from /agent-studio-assets/ as native browser modules.
window.__ModuleLoader__.load({id:`agent-studio-dsh`,factory:require=>{
var module={exports:{}};var exports=module.exports;
Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
const React=require(`react`);
const h=React.createElement,{useState,useEffect,useCallback,useRef}=React;

const PANEL_ID=`agent-studio-hosts`;
const POLL_MS=3000;
const READ_TIMEOUT_MS=5000;
const TABS=[`workspaces`,`hosts`,`profiles`,`runs`];
const TONE={ready:`ok`,connected:`ok`,completed:`ok`,registering:`warn`,creating:`warn`,connecting:`warn`,unknown:`warn`,running:`warn`,suspended:`bad`,failed:`bad`,interrupted:`bad`};
const isZh=()=>/^zh/i.test(globalThis.navigator?.language??``);

let activeUiWorkspace=null;
const uiWorkspaceListeners=new Set();
function setUiWorkspace(next) {
  activeUiWorkspace=next??null;
  for(const fn of uiWorkspaceListeners) fn(activeUiWorkspace);
}

// randomUUID requires a secure context; getRandomValues also works on LAN HTTP.
const requestId=()=>globalThis.crypto.randomUUID?.()??Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,`0`)).join(``);

async function call(method,payload={},opts={}) {
  const ms=opts.timeoutMs??0;
  const outer=opts.signal??null;
  const ctrl=(ms>0||outer)&&typeof AbortController===`function`?new AbortController():null;
  let timer=null;
  const work=(async()=>{
    const rpcId=requestId();
    const body=method===`agent.control`&&payload.op_id===undefined?{...payload,op_id:`ui-${rpcId}`}:payload;
    const reply=await fetch(`/agent-studio-rpc/${method}`,{method:`POST`,headers:{'content-type':`application/json`},...(ctrl?{signal:ctrl.signal}:{}),
      body:JSON.stringify({type:`client-request`,rpcId,method,payload:body})}).catch(err=>{
        if(err?.name===`AbortError`) throw Object.assign(new Error(`request timed out`),{code:`timeout`});
        throw Object.assign(new Error(`the dsh server did not answer`),{code:`network`});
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
  finally {
    if(timer!==null) clearTimeout(timer);
    if(outer&&onOuter) outer.removeEventListener(`abort`,onOuter);
  }
}
const parseTags=text=>text.split(`,`).map(tag=>tag.trim().toLowerCase()).filter(Boolean);

function Badge({state,label}) {
  return h(`span`,{className:`as-pill`,style:{border:`0`,padding:`0`},'data-state':state},h(`span`,{className:`as-dot`,'data-tone':TONE[state]}),label);
}
function Button({label,onClick,disabled,testId,variant,small,pressed,title,submit,ariaLabel,buttonRef}) {
  const className=[`as-btn`,variant&&`as-btn-${variant}`,small&&`as-btn-small`].filter(Boolean).join(` `);
  return h(`button`,{ref:buttonRef,type:submit?`submit`:`button`,className,disabled,onClick,title,'aria-label':ariaLabel,'data-testid':testId,...(pressed===undefined?{}:{'aria-pressed':String(pressed)})},label);
}
// Launch buttons are unmounted while a form is open. Use the remounted button,
// not the detached element, and never take focus on the initial panel load.
function useFormOpener(adding) {
  const button=useRef(null),previous=useRef(adding);
  useEffect(()=>{
    if(previous.current&&!adding) button.current?.focus();
    previous.current=adding;
  },[adding]);
  return button;
}
let fieldContext;
const getFieldContext=()=>fieldContext??=React.createContext(null);
function Field({label,children,wide,help,invalid,asDiv}) {
  const id=React.useId();
  const props={'aria-labelledby':id,'aria-describedby':help?`${id}-hint`:undefined,'aria-invalid':invalid||undefined};
  // A directory has a nested input and a separate Browse button. Only the
  // input inherits the field hints; native selects and textareas are direct.
  const control=children.type===`select`||children.type===`textarea`?React.cloneElement(children,props):children;
  return h(asDiv?`div`:`label`,{className:`as-field${wide?` as-wide`:``}`},h(`span`,{id},label),
    h(getFieldContext().Provider,{value:props},control),
    help?h(`span`,{id:`${id}-hint`,style:invalid?{color:`var(--as-danger)`}:undefined},help):null);
}
function TextInput({value,onChange,testId,placeholder,type,autoFocus,ariaLabel,required}) {
  const field=React.useContext(getFieldContext());
  return h(`input`,{className:`as-input`,type:type??`text`,value,placeholder,autoFocus,required,...field,'aria-label':ariaLabel,onChange:event=>onChange(event.target.value),'data-testid':testId,autoComplete:`off`,spellCheck:false});
}
function Problem({t,error,testId,className}) {
  const friendly=t.errors[error.code]??t.explain[error.code];
  const message=error.message||error.code||String(error);
  const detail=error.code&&error.code!==message?`${error.code}: ${message}`:message;
  return h(`div`,{className,'data-tone':`bad`,role:`alert`,'data-testid':testId},
    friendly?h(`div`,null,friendly):null,
    h(`div`,{className:friendly?`as-mono as-muted`:undefined,style:friendly?{marginTop:`2px`}:undefined},detail));
}
function Menu({label,testId,items}) {
  const [open,setOpen]=useState(false);
  const ref=useRef(null),trigger=useRef(null),startLast=useRef(false);
  const id=React.useId();
  const choices=()=>[...ref.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
  const close=()=>{setOpen(false);trigger.current?.focus();};
  const show=last=>{startLast.current=last;setOpen(true);};
  React.useLayoutEffect(()=>{
    if(!open) return;
    const anchor = ref.current;
    const panel = anchor.closest('.as-page');
    const list = anchor.querySelector('[role="menu"]');
    // #145: measure above first so inserting the popup at the bottom cannot
    // extend the scroll range and move the trigger before we decide where it fits.
    const place = () => {
      const bounds = panel.getBoundingClientRect();
      const button = anchor.getBoundingClientRect();
      const needed = list.getBoundingClientRect().height + parseFloat(getComputedStyle(list).marginTop);
      const fitsBelow = bounds.bottom - button.bottom >= needed;
      const fitsAbove = button.top - bounds.top >= needed;
      list.toggleAttribute('data-below', fitsBelow || !fitsAbove);
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(panel);
    resize.observe(list);
    choices().at(startLast.current?-1:0)?.focus();
    const away=event=>{if(!ref.current?.contains(event.target)) setOpen(false);};
    document.addEventListener(`pointerdown`,away);
    return () => {
      resize.disconnect();
      document.removeEventListener(`pointerdown`,away);
    };
  },[open]);
  const onKeyDown=event=>{
    const key=event.key;
    if(!open) {
      if(key===`ArrowDown`||key===`ArrowUp`) {event.preventDefault();show(key===`ArrowUp`);}
      return;
    }
    // Return to the trigger before the browser advances Tab/Shift+Tab.
    if(key===`Tab`) {close();return;}
    if(![`ArrowUp`,`ArrowDown`,`Home`,`End`,`Escape`].includes(key)) return;
    event.preventDefault();event.stopPropagation();
    if(key===`Escape`) {close();return;}
    const list=choices(),index=list.indexOf(document.activeElement);
    if(list.length) list[key===`Home`?0:key===`End`?list.length-1:(index+(key===`ArrowUp`?-1:1)+list.length)%list.length].focus();
  };
  return h(`div`,{className:`as-menu`,ref,onKeyDown},
    h(`button`,{ref:trigger,type:`button`,className:`as-btn as-btn-ghost`,onClick:()=>open?close():show(false),'aria-haspopup':`menu`,'aria-expanded':String(open),'aria-controls':open?id:undefined,'aria-label':label,title:label,'data-testid':testId},`⋯`),
    open?h(`div`,{id,className:`as-menu-list`,role:`menu`,'aria-label':label},...items.map(item=>h(`button`,{key:item.testId,type:`button`,role:`menuitem`,tabIndex:-1,className:`as-menu-item${item.danger?` as-danger`:``}`,disabled:item.disabled,
      'data-testid':item.testId,onClick:()=>{close();item.onClick();}},item.label))):null);
}
const Icon=({d,size=14})=>h(`svg`,{width:size,height:size,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,strokeLinejoin:`round`,'aria-hidden':true,style:{flex:`none`}},h(`path`,{d}));
const Empty=({text,children})=>h(`div`,{className:`as-empty`},h(`div`,null,text),children);
const SectionHead=({title,count,children})=>h(`div`,{className:`as-section-head`},h(`h3`,null,title),count===undefined?null:h(`span`,{className:`as-count`},String(count)),h(`span`,{className:`as-grow`}),children);

const remembered={
  get:()=>{try {return globalThis.sessionStorage?.getItem(`agent-studio-tab`);} catch(error) {console.warn(error);return null;}},
  set:value=>{try {globalThis.sessionStorage?.setItem(`agent-studio-tab`,value);} catch(error) {console.warn(error);}},
};

const deps={React,useFormOpener,call,parseTags,Badge,Button,Field,TextInput,Problem,Menu,Icon,Empty,SectionHead};
let bundlePromise=null;
function loadModules() {
  if(!bundlePromise) {
    bundlePromise=Promise.all([
      import(`/agent-studio-assets/i18n.mjs`),
      import(`/agent-studio-assets/hosts-tab.mjs`),
      import(`/agent-studio-assets/workspaces-tab.mjs`),
      import(`/agent-studio-assets/profiles-tab.mjs`),
    ]).then(([i18n,hostsMod,workspacesMod,profilesMod])=>({
      dictionary:i18n.dictionary,hostAvailability:hostsMod.hostAvailability,sessionReady:workspacesMod.sessionReady,
      HostsTab:hostsMod.createHostsTab(deps),
      WorkspacesTab:workspacesMod.createWorkspacesTab(deps),
      RunsTab:workspacesMod.createRunsTab({...deps,requestId,timeoutMs:READ_TIMEOUT_MS}),
      ProfilesTab:profilesMod.createProfilesTab(deps),
    })).catch(err=>{
      // #62: Clear cached rejected promise so transient import failures can retry without full reload.
      bundlePromise=null;
      throw err;
    });
  }
  return bundlePromise;
}

function Panel({useWorkspaces}={}) {
  const [mods,setMods]=useState(null);
  const [modError,setModError]=useState(null);
  const [data,setData]=useState({hosts:[],workspaces:[],profiles:[],runs:[],egress:{},checks:{},stale:{runs:false,egress:{},checks:{}},loaded:false});
  // Count only registered Studio workspaces, including sessions opened through dsh's sidebar.
  const hasSessions=useWorkspaces?.(state=>state.items.some(item=>item.sessionIds.length>0&&data.workspaces.some(ws=>ws.dsh_workspace_id===item.workspaceId)));
  const [error,setError]=useState(null);
  const [loadError,setLoadError]=useState(null);
  const [busy,setBusy]=useState(null);
  const [tab,setTab]=useState(()=>{const saved=remembered.get();return TABS.includes(saved)?saved:`workspaces`;});
  const [intent,setIntent]=useState(null);
  const [modAttempt,setModAttempt]=useState(0);
  const [uiWorkspace,setUiWsState]=useState(()=>activeUiWorkspace);
  // Drafts live only for this panel, across tab changes, never in browser storage.
  const [workspaceDraft,setWorkspaceDraft]=useState(null);
  const [hostDraft,setHostDraft]=useState(null);
  const [profileDrafts,setProfileDrafts]=useState({});
  const alive=useRef(true);
  const loadSeq=useRef(0);
  const appliedSeq=useRef(0);
  const inFlight=useRef(0);
  const unmountCtrl=useRef(null);
  const openSessionSeq=useRef(0);
  const tabRefs=useRef({});
  const tabId=React.useId?.()??PANEL_ID;

  useEffect(()=>{
    let active=true;
    setModError(null);
    loadModules().then(loaded=>{if(active) setMods(loaded);},failure=>{if(active) setModError(failure);});
    return ()=>{active=false;};
  },[modAttempt]);

  const load=useCallback(async()=>{
    const seq=++loadSeq.current;
    inFlight.current+=1;
    const readOpts={timeoutMs:READ_TIMEOUT_MS,signal:unmountCtrl.current?.signal??null};
    try {
      const [hosts,workspaces,profiles,runsOutcome]=await Promise.all([
        call(`host.list`,{},readOpts),
        call(`workspace.list`,{include_failed:true},readOpts),
        call(`profile.list`,{},readOpts),
        call(`agent.list`,{},readOpts).then(value=>({ok:true,value}),err=>({ok:false,error:err})),
      ]);
      if(!alive.current||seq<=appliedSeq.current) return;
      const used=[...new Set(hosts.map(host=>host.profile_id).filter(Boolean))];
      const onlineHosts=hosts.filter(host=>host.daemon_online);
      const [checkOutcomes,egressOutcomes]=await Promise.all([
        Promise.all(used.map(id=>call(`profile.check`,{profile_id:id},readOpts).then(value=>({ok:true,id,value}),err=>({ok:false,id,error:err})))),
        Promise.all(onlineHosts.map(host=>call(`egress.status`,{host_id:host.host_id},readOpts).then(value=>({ok:true,id:host.host_id,value}),err=>({ok:false,id:host.host_id,error:err})))),
      ]);
      let partialError=runsOutcome.ok?null:runsOutcome.error;
      for(const item of egressOutcomes) if(!item.ok&&!partialError) partialError=item.error;
      for(const item of checkOutcomes) if(!item.ok&&!partialError) partialError=item.error;
      if(alive.current&&seq>appliedSeq.current) {
        appliedSeq.current=seq;
        setData(prev=>{
          const nextEgress={},staleEgress={};
          for(const item of egressOutcomes) {
            if(item.ok) nextEgress[item.id]=item.value;
            else {
              if(Object.hasOwn(prev.egress??{},item.id)) nextEgress[item.id]=prev.egress[item.id];
              staleEgress[item.id]=item.error?.message??item.error?.code??`error`;
            }
          }
          const nextChecks={},staleChecks={};
          for(const item of checkOutcomes) {
            if(item.ok) nextChecks[item.id]=item.value;
            else {
              if(Object.hasOwn(prev.checks??{},item.id)) nextChecks[item.id]=prev.checks[item.id];
              staleChecks[item.id]=item.error?.message??item.error?.code??`error`;
            }
          }
          return {
            hosts,workspaces,profiles,
            runs:runsOutcome.ok?(runsOutcome.value?.runs??[]):prev.runs,
            egress:nextEgress,checks:nextChecks,
            stale:{runs:!runsOutcome.ok,egress:staleEgress,checks:staleChecks},
            loaded:true,
          };
        });
        setLoadError(partialError);
      }
    } catch(failure) {
      if(alive.current&&seq>appliedSeq.current) { appliedSeq.current=seq; setLoadError(failure); }
    } finally {
      inFlight.current=Math.max(0,inFlight.current-1);
    }
  },[]);
  useEffect(()=>{
    alive.current=true;
    unmountCtrl.current=typeof AbortController===`function`?new AbortController():null;
    load();
    const timer=setInterval(()=>{if(inFlight.current===0) load();},POLL_MS);
    return ()=>{alive.current=false;clearInterval(timer);unmountCtrl.current?.abort();};
  },[load]);

  useEffect(()=>{
    const listener=next=>setUiWsState(next);
    uiWorkspaceListeners.add(listener);
    setUiWsState(activeUiWorkspace);
    return ()=>{uiWorkspaceListeners.delete(listener);};
  },[]);

  const go=(name,next)=>{setIntent(next??null);setTab(name);remembered.set(name);};
  const consumeIntent=useCallback(()=>setIntent(null),[]);
  const run=useCallback(async(name,action)=>{
    setError(null);setBusy(name);
    try {await action();}
    catch(failure) {
      if(alive.current) setError(failure);
      await load();
      if(alive.current) setError(failure);
    }
    finally {if(alive.current) setBusy(null);}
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

  const onTabKeyDown=event=>{
    const idx=TABS.indexOf(tab);
    let nextIdx=-1;
    if(event.key===`ArrowRight`) nextIdx=(idx+1)%TABS.length;
    else if(event.key===`ArrowLeft`) nextIdx=(idx-1+TABS.length)%TABS.length;
    else if(event.key===`Home`) nextIdx=0;
    else if(event.key===`End`) nextIdx=TABS.length-1;
    if(nextIdx<0) return;
    event.preventDefault();
    const next=TABS[nextIdx];
    go(next);
    tabRefs.current[next]?.focus?.();
  };

  if(modError) return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`},
    h(`link`,{rel:`stylesheet`,href:`/agent-studio-assets/styles.css`}),
    h(`div`,{className:`as-wrap`},
      h(`div`,{className:`as-banner`,role:`alert`},
        h(`div`,{className:`as-grow`},String(modError.message??modError)),
        h(Button,{label:isZh()?`重试`:`Retry`,small:true,onClick:()=>setModAttempt(n=>n+1),testId:`panel-retry-load`}))));
  if(!mods) return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`,'aria-busy':true},
    h(`link`,{rel:`stylesheet`,href:`/agent-studio-assets/styles.css`}),
    h(`div`,{className:`as-wrap`,role:`status`},isZh()?`正在加载主机与工作区…`:`Loading hosts and workspaces…`));

  const t=mods.dictionary();
  const hostName=id=>data.hosts.find(host=>host.host_id===id)?.name;
  const availability=data.hosts.map(mods.hostAvailability);
  const hostsReady=availability.filter(state=>state===`ready`).length;
  const connected=data.workspaces.filter(workspace=>workspace.connection?.state===`connected`).length;
  const badHosts=data.hosts.filter((host,i)=>Boolean(host.error_code)||[`failed`,`suspended`,`disconnected`].includes(availability[i])).length;
  const badWorkspaces=data.workspaces.filter(workspace=>workspace.state!==`ready`||[`suspended`,`disconnected`].includes(workspace.connection?.state??`disconnected`)).length;
  const attention=badHosts+badWorkspaces;
  const counts={workspaces:data.workspaces.length,hosts:data.hosts.length,profiles:data.profiles.length,runs:(data.runs??[]).length};
  const problem=error??loadError;
  const common={t,data,run,busy,load,go,intent,consumeIntent};

  return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`},
    h(`link`,{rel:`stylesheet`,href:`/agent-studio-assets/styles.css`}),
    h(`div`,{className:`as-wrap`},
      h(`div`,{className:`as-top`},
        h(`h2`,{className:`as-h1`},t.title),
        data.loaded?h(`div`,{className:`as-summary`,'data-testid':`summary`},
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.hosts.length&&hostsReady===data.hosts.length?`ok`:undefined}),t.sumHosts(hostsReady,data.hosts.length)),
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.workspaces.length&&connected===data.workspaces.length?`ok`:undefined}),t.sumWorkspaces(connected,data.workspaces.length)),
          attention>0?h(`button`,{type:`button`,className:`as-pill`,'data-testid':`summary-attention`,onClick:()=>go(badWorkspaces>0?`workspaces`:`hosts`,badWorkspaces>0?{clearFilters:true}:null)},h(`span`,{className:`as-dot`,'data-tone':`bad`}),t.sumAttention(attention)):null):null),
      problem?h(`div`,{className:`as-banner`},
        h(Problem,{t,error:problem,testId:`error`,className:`as-grow`}),
        h(Button,{label:t.dismiss,small:true,variant:`ghost`,onClick:()=>{setError(null);setLoadError(null);},testId:`error-dismiss`})):null,
      h(`div`,{className:`as-tabs`,role:`tablist`,'aria-label':t.title,onKeyDown:onTabKeyDown},
        ...TABS.map(name=>h(`button`,{key:name,ref:el=>{tabRefs.current[name]=el;},type:`button`,role:`tab`,id:`${tabId}-tab-${name}`,'aria-controls':`${tabId}-panel-${name}`,tabIndex:tab===name?0:-1,className:`as-tab`,'aria-selected':String(tab===name),'data-testid':`tab-${name}`,onClick:()=>go(name)},
          t[name],h(`span`,{className:`as-count`},String(counts[name]))))),
      ...TABS.map(name=>h(`div`,{key:name,role:`tabpanel`,id:`${tabId}-panel-${name}`,'aria-labelledby':`${tabId}-tab-${name}`,
        hidden:tab!==name,tabIndex:0,'aria-busy':!data.loaded&&!loadError},tab!==name?null:
        tab===`workspaces`?h(mods.WorkspacesTab,{...common,hostName,openSession,hasSessions,workspaceDraft,setWorkspaceDraft})
        :tab===`hosts`?h(mods.HostsTab,{...common,hostDraft,setHostDraft,openHere:hostId=>go(`workspaces`,{openDirectory:true,host_id:hostId})})
        :tab===`runs`?h(mods.RunsTab,{...common,hostName})
        :h(mods.ProfilesTab,{...common,hostName,profileDrafts,setProfileDrafts})))));
}

// S3/S5: show the execution target in the conversation, not just in Hosts.
// A disconnected control channel says nothing about whether the job exited.
function SessionEnvironment({sessionId}) {
  const [snapshot,setSnapshot]=useState(null);
  useEffect(()=>{
    if(!sessionId) return;
    const ctrl=new AbortController();
    let timer,pending=false,stopped=false;
    async function refresh() {
      if(stopped||pending||document.hidden) return;
      clearTimeout(timer);pending=true;
      try {
        const target=await call(`session.environment.status`,{session_id:sessionId},{signal:ctrl.signal,timeoutMs:READ_TIMEOUT_MS});
        if(ctrl.signal.aborted) return;
        stopped=!target||target.removed;
        setSnapshot({sessionId,target});
      } catch(error) {
        if(ctrl.signal.aborted) return;
        // Never retain a green badge after a failed check, or expose a cached
        // host name to a client that lost access to the owner endpoint.
        stopped=[`http-401`,`http-403`,`unauthorized`].includes(error.code);
        setSnapshot(prev=>!stopped&&prev?.sessionId===sessionId?{...prev,unknown:true}:null);
      } finally {
        pending=false;
        if(!stopped&&!ctrl.signal.aborted) timer=setTimeout(refresh,POLL_MS);
      }
    }
    document.addEventListener(`visibilitychange`,refresh);
    void refresh();
    return ()=>{ctrl.abort();clearTimeout(timer);document.removeEventListener(`visibilitychange`,refresh);};
  },[sessionId]);
  const target=snapshot?.sessionId===sessionId?snapshot?.target:null;
  if(!target) return null;
  const tr=(zh,en)=>isZh()?zh:en;
  const kind=target.kind===`sandbox`?tr(`沙箱`,`Sandbox`):tr(`远程目录`,`Remote folder`);
  const location=`${kind} · ${target.host} / ${target.name}`;
  const ok=!snapshot.unknown&&target.connected;
  const status=snapshot.unknown?tr(`连接状态未知`,`Connection unknown`)
    :target.removed?tr(`工作区已移除`,`Workspace removed`)
    :ok?tr(`已连接`,`Connected`):target.offline?tr(`主机离线`,`Host offline`):tr(`工作区不可用`,`Workspace unavailable`);
  const hint=ok?null:!snapshot.unknown&&target.offline
    ?tr(`暂时无法发起新操作。已有任务可能仍在运行，重连后请先核对结果，勿重复发送。`,`New operations are blocked. Your task may still be running. Check the result after reconnecting before you retry.`)
    :tr(`请到「主机 → 工作区」检查后再继续。`,`Check Hosts → Workspaces before continuing.`);
  const accent=ok?`var(--dsw-alias-state-success-primary,#2e9d57)`:`var(--dsw-alias-state-warn-primary,#d19a1e)`;
  return h(`div`,{role:`status`,'data-testid':`session-environment`,style:{
    boxSizing:`border-box`,margin:`0 auto`,width:`calc(100% - 2 * var(--dsh-composer-side-clearance,16px))`,
    maxWidth:`var(--dsh-composer-card-max-width,100%)`,fontSize:`calc(13px + var(--dsh-content-font-delta-secondary,0px))`,
    lineHeight:1.5,padding:`5px 14px`,borderRadius:`var(--dsw-radius-md,8px)`,
    background:ok?undefined:`color-mix(in srgb, ${accent} 12%, transparent)`,overflowWrap:`anywhere`}},
    h(`div`,{style:{display:`flex`,alignItems:`center`,gap:7}},
      h(`span`,{'aria-hidden':true,style:{width:7,height:7,borderRadius:`50%`,background:accent,flex:`none`}}),
      h(`strong`,{style:{flex:`none`,fontWeight:550}},status),
      target.removed?null:h(`bdi`,{title:location,style:{overflow:`hidden`,whiteSpace:`nowrap`,textOverflow:`ellipsis`}},location)),
    hint?h(`div`,{style:{paddingInlineStart:14}},hint):null);
}

function PanelIcon({size}) {
  const edge=size??16;
  return h(`svg`,{width:edge,height:edge,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,'aria-hidden':true},
    h(`rect`,{x:2,y:2.5,width:12,height:4.5,rx:1}),h(`rect`,{x:2,y:9,width:12,height:4.5,rx:1}),
    h(`path`,{d:`M4.5 4.75h.01M4.5 11.25h.01`}));
}

function apply(ctx) {
  const label=()=>isZh()?`主机`:`Hosts`;
  ctx.inject?.([`uiWorkspace`],scope=>{
    setUiWorkspace(scope.get(`uiWorkspace`));
    return ()=>{setUiWorkspace(null);};
  });
  // Optional services: keep Hosts independent of Better Sidebar and its load order.
  ctx.inject?.([`betterSidebar`,`sidebarRight`],scope=>{
    const sidebar=scope.get(`betterSidebar`),seat=scope.get(`sidebarRight`);
    let closed=false,stop;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({watchEditorGeneration})=>{
      if(!closed) stop=watchEditorGeneration({sidebar,seat,call,isZh});
    }).catch(error=>console.warn(`agent-studio: could not load editor warning`,error));
    return ()=>{closed=true;stop?.();};
  });
  ctx.slots.inject(`conversation.input.dock`,()=>ctx.slots.register({name:`conversation.input.dock`,id:`agent-studio-environment`,order:50},SessionEnvironment));
  ctx.slots.inject(`main`,()=>ctx.slots.register({name:`main`,key:PANEL_ID},Panel));
  ctx.slots.inject(`sidebar.panellist`,()=>ctx.slots.register({name:`sidebar.panellist`,id:PANEL_ID,order:40,label},PanelIcon));
  // RC2: lower priority wins the same list cell. Register before fetching
  // assets so a restored chat never flashes the anchor or shows two rows.
  ctx.inject?.([`remote`],scope=>{
    const name=`conversation.session.panel.environment.row`;
    const host={getSnapshot:()=>scope.remote.$host,subscribe:fn=>scope.on(`connection/reset`,fn)};
    const Folder=React.lazy(async()=>{
      const {createSessionFolder}=await import(`/agent-studio-assets/workspaces-tab.mjs`);
      return {default:createSessionFolder({React,call,isZh,timeoutMs:READ_TIMEOUT_MS,pollMs:POLL_MS})};
    });
    scope.slots.inject(name,()=>scope.slots.register({name,id:`project`,order:0,priority:-1,locale:`sessionPanel`,
      inject:()=>({hooks:{host}})},props=>h(React.Suspense,{fallback:null},h(Folder,props))));
  });
  ctx.inject?.([`layout`],scope=>{
    const openProfiles=()=>{remembered.set(`profiles`);scope.get(`layout`).selectPanel(PANEL_ID);};
    let closed=false;
    import(`/agent-studio-assets/workspaces-tab.mjs`).then(({installModelSetup})=>{
      if(!closed) installModelSetup(scope.slots,{React,call,openProfiles,timeoutMs:READ_TIMEOUT_MS});
    }).catch(error=>console.warn(`agent-studio: could not load model setup`,error));
    return ()=>{closed=true;};
  });
}

exports.PANEL_ID=PANEL_ID;exports.apply=apply;exports.inject=[`slots`];
return module.exports}});
