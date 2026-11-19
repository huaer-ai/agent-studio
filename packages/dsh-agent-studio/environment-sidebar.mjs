// One panel in the original sidebar tree; also available without a selected session.
// User-facing errors are sentences, never raw wire codes: known codes map to
// guidance, the backend's crafted envelope message is the next best, and an
// unknown code passes through untouched.
export const ENVIRONMENT_MESSAGES={
 'environment-not-ready':'The workspace is not ready right now — its agent may be offline or the observation expired. Press Discover now, then connect again.',
 'environment-selection-changed':'The workspace state changed while connecting. Press Discover now and connect again.',
 'environment-selection-expired':'The selected observation expired — press Discover now and connect again.',
 'environment-suspended':'This environment is suspended. Start the workspace, then connect again.',
 'environment-link-busy':'A connection is already being established — wait a few seconds, then press Check original connection request.',
 'environment-new-binding-version-required':'This binding is no longer dispatchable — tick Renew to create a new binding version, then connect.',
 'environment-generation-changed':'The workspace was rebuilt (new generation). Tick Renew to bind the current generation, then connect.',
 'environment-observation-failed':'The Coder control plane could not be reached. Check the network, then press Discover now.',
 'environment-broker-failed':'The Coder control plane could not be reached. Check the network, then press Discover now.',
 'environment-broker-timeout':'The Coder control plane did not answer in time. Check the network, then press Discover now.',
 'helper-install-failed':'The workspace helper could not be installed. Press Discover now and connect again; if it persists, redeploy the preview (start-local.sh).',
 'helper-call-timeout':'The workspace helper did not answer in time — the connection was dropped. Press Discover now and connect again.',
 'broker-close-unconfirmed':'The connection dropped before its outcome was confirmed. Press Discover now and connect again.',
 'transport-error':'The connection to the workspace failed. Press Discover now and connect again.',
 'environment-agent-reauthentication-required':'The workspace agent re-authenticated — press Discover now and connect again.',
 'environment-observation-stale':'The workspace observation expired — press Discover now.',
 'environment-session-mismatch':'The chosen session belongs to a different binding — connect without reusing it.',
 'environment-operator-policy-revoked':'The operator policy no longer allows this workspace — ask the operator to re-approve.',
 'environment-binding-revoked':'The operator policy no longer allows this workspace — ask the operator to re-approve.',
 'environment-link-conflict':'A different connection is already recorded under this request id — press Discover now.',
 'helper-protocol-error':'The workspace helper stream broke — press Discover now and connect again.',
 'helper-stdout-ended':'The workspace helper stream broke — press Discover now and connect again.',
 'helper-call-abort':'The connection was aborted — press Discover now and connect again.',
 'helper-ext-ambiguous':'The helper deployment on this machine is inconsistent. Redeploy the preview (start-local.sh) and retry.',
 'helper-ext-digest-mismatch':'The helper extension does not match its locked source. Redeploy the preview (start-local.sh) and retry.',
};
export const friendlyEnvironmentError=code=>{
  if(typeof code!=='string') return code;
  const bare=code.replace(/^agent-studio\//,'');
  return ENVIRONMENT_MESSAGES[bare]??code;
};
const STUDIO_PANEL_CSS=`.studio-panel button{transition:background var(--ds-transition-duration-fast,120ms) ease,cursor 0ms}
.studio-panel button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.studio-panel button:disabled{opacity:.4;cursor:default}
.studio-panel [data-state-fresh]{color:var(--dsw-alias-state-success-primary,inherit)}
.studio-panel [data-state-stale]{color:var(--dsw-alias-state-warn-primary,inherit)}
.studio-panel [data-state-error]{color:var(--dsw-alias-state-error-primary,inherit)}
.studio-panel [data-state-unknown]{color:var(--dsw-alias-label-tertiary,inherit)}
.studio-panel [role=alert]{border-left:3px solid var(--dsw-alias-state-error-primary,currentColor)}
.studio-panel [role=status]{border-left:3px solid var(--dsw-alias-border-l1,transparent)}
.studio-panel button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:1px}
`;
export function EnvironmentPanel({React,routeUrl,ctx,onOpened,visible}) {
 if(!document.getElementById('studio-panel-css')) {const s=document.createElement('style');s.id='studio-panel-css';s.textContent=STUDIO_PANEL_CSS;document.head.appendChild(s);}
 const friendlyEnvironmentError=StudioFriendlyEnvironmentError,ENVIRONMENT_MESSAGES=StudioEnvironmentMessages;
 const h=React.createElement,[data,setData]=React.useState(null),[selected,setSelected]=React.useState(''),[bindingKey,setBindingKey]=React.useState(''),[sessionId,setSessionId]=React.useState(''),[renew,setRenew]=React.useState(false),[busy,setBusy]=React.useState(false),[error,setError]=React.useState(''),[pollError,setPollError]=React.useState(''),[confirmation,setConfirmation]=React.useState(null),[phrase,setPhrase]=React.useState(''),[link,setLink]=React.useState(null),[clock,setClock]=React.useState(Date.now());
 const frame={border:'1px solid color-mix(in srgb,currentColor 20%,transparent)',borderRadius:6,padding:12,minWidth:0};
 const input={boxSizing:'border-box',width:'100%',minWidth:0,padding:'8px 10px',border:'1px solid color-mix(in srgb,currentColor 30%,transparent)',borderRadius:4,background:'transparent',color:'inherit',font:'inherit'};
 const button={...input,width:'auto',cursor:'pointer'},small={fontSize:11,opacity:.75,lineHeight:1.6},rowStyle={display:'flex',gap:8,flexWrap:'wrap'};
 async function rpc(method,payload,signal) {
  const response=await fetch(routeUrl('agent-studio-rpc/'+method),{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method,payload}),signal});
  if(!response.ok) {
   if(response.status===401) throw new Error('Your session has expired — reload the page to sign in again.');
   throw new Error('The environment service returned HTTP '+response.status+'.');
  }
  const envelope=await response.json();
  if(!envelope.result?.ok) {
   const code=envelope.result?.error?.code??'Invalid environment response';
   // Preference order: a mapped sentence, then the backend's crafted message
   // (e.g. 'Bound helper installation failed (helper-install-timeout)'), then
   // the raw code — never show a bare code when a sentence exists anywhere.
   const bare=String(code).replace(/^agent-studio\//,'');
   throw new Error(ENVIRONMENT_MESSAGES[bare]??envelope.result?.error?.message??String(code));
  }
  return envelope.result.value;
 }
 React.useEffect(()=>{
  if(visible===false) return;let closed=false,timer;const controller=new AbortController();
  // Poll failures surface as a separate status line and are CLEARED by the
  // next successful poll — a transient failure must never stick to the panel
  // (the old single error state kept a stale 401 banner forever).
  const refresh=async()=>{try {const value=await rpc('environment.describe',{},controller.signal);if(!closed) {setData(value);setClock(Date.now());setPollError('');}} catch(problem) {if(!closed) setPollError(problem.message);} finally {if(!closed) timer=setTimeout(refresh,2500);}};
  void refresh();return()=>{closed=true;clearTimeout(timer);controller.abort();};
 },[visible]);
 // The panel clock ticks every second INDEPENDENTLY of poll success: a poll
 // outage must not freeze confirmation expiry or card staleness.
 React.useEffect(()=>{if(visible===false) return;const tick=setInterval(()=>setClock(Date.now()),1000);return()=>clearInterval(tick);},[visible]);
 const nowSeconds=()=>link?.state==='opening'&&link.openedAt?Math.floor((Date.now()-link.openedAt)/1000):null;
 const chosen=data?.workspaces.find(item=>item.workspace_id===selected),binding=chosen?.bindings.find(item=>item.binding_id+'@'+item.version===bindingKey),sessions=binding?.sessions??[];
 async function act(work,savedRequest) {if(busy) return;setBusy(true);setError('');try {await work();} catch(problem) {setError(problem.message+(savedRequest?' · Inspect the saved request before trying a new action.':''));} finally {setBusy(false);}}
 async function discover() {const value=await rpc('environment.discover',{},AbortSignal.timeout(90000));setData(value);setClock(Date.now());setSelected(current=>value.workspaces.some(item=>item.workspace_id===current)?current:'');}
 function choose(item) {setSelected(item.workspace_id);setBindingKey('');setSessionId('');setRenew(false);setLink(null);setConfirmation(null);}
 async function navigate(session) {const workspace=ctx.get('uiWorkspace');if(typeof workspace?.openSession!=='function') throw new Error('Original session navigation unavailable');await workspace.openSession(session);onOpened?.();}
 async function connect() {
  const requestId=crypto.randomUUID(),payload={request_id:requestId,workspace_id:chosen.workspace_id,observation_id:chosen.observation_id,...(binding?{binding_id:binding.binding_id,expected_version:binding.version,environment_id:binding.environment_id,...(renew?{renew:true}:{})}:{}),...(!renew&&sessionId?{session_id:sessionId}:{})};
  setLink({request_id:requestId,state:'opening',openedAt:Date.now()});
  let result;try {result=await rpc('environment.open',payload,AbortSignal.timeout(180000));} catch(problem) {setLink({request_id:requestId,state:'unknown'});throw problem;}
  setLink(result);
  if(result.state!=='ready') throw new Error(friendlyEnvironmentError(result.error_code)??('Connection is '+result.state));
  // Navigation is a convenience: when it is unavailable (bare tab mount), the
  // connection itself still SUCCEEDED — show success copy, not an error.
  try {await navigate(result.session_id);} catch(problem) {setLink({...result,navigated:false});return;}
  setLink({...result,navigated:true});
 }
 async function prepare(action,template,name) {
  const result=await rpc('environment.prepare',{request_id:crypto.randomUUID(),action,template_version_id:template,...(action==='create'?{name}:{workspace_id:chosen.workspace_id})},AbortSignal.timeout(10000));setConfirmation(result);setPhrase('');
 }
 const confirm=confirmation?JSON.parse(confirmation.confirmation_json):null;
 const stale=chosen && chosen.expires_at_ms<=clock;
 const connectReason=!chosen?'':stale?'the observation has expired':chosen.error_code?('the observation failed ('+chosen.error_code+')'):chosen.status.lifecycle!=='running'?('the workspace is '+chosen.status.lifecycle):!chosen.status.identity?.verified?'the workspace identity is not verified':(binding&&binding.state!=='ready'&&!renew)?'the selected binding is not ready — tick renew or pick another':'';
 const busyTitle='Busy — finish or dismiss the current action first';
 return h('section',{'data-studio-environments':true,style:{height:'100%',boxSizing:'border-box',padding:16,overflow:'auto',minWidth:0,display:'flex',flexDirection:'column',gap:14,fontSize:13,overflowWrap:'anywhere'}},
  h('header',null,h('div',{style:{fontSize:10,letterSpacing:'.12em',textTransform:'uppercase',opacity:.65}},'Execution environments'),h('h2',{style:{fontSize:20,margin:'4px 0 8px',fontWeight:600}},'Environments'),h('p',{style:{...small,margin:0}},'Discover approved Coder workspaces, then connect an existing or new bound session. Listed here does not mean reachable — check the status on each workspace.')),
  error&&h('div',{role:'alert',style:frame},error),
  pollError&&h('div',{role:'status',style:{...frame,opacity:error?.85:.85}},error?'Live status unavailable (in addition to the error above): '+pollError:'Live status unavailable: '+pollError+(pollError.includes('session has expired')?'':' — retrying automatically.')),
  h('div',{style:rowStyle},h('button',{type:'button',style:button,disabled:busy||!data?.configured,title:busy?busyTitle:(!data?.configured?'Environment policy not loaded yet':undefined),onClick:()=>void act(discover)},busy?'Working…':'Discover now'),h('span',{style:{...small,alignSelf:'center'},'data-environment-policy':true},data?.read_only?'Operator policy · read-only':'Operator policy · explicit confirmations required')),
  data===null&&h('p',{role:'status',style:small},'Checking environment configuration…'),
  data?.error&&h('p',{role:'status'},'Control-plane observation failed: '+friendlyEnvironmentError(data.error)+'. The entries below were last seen before the failure — verify before connecting.'),
  data&&!data.configured&&h('p',null,'No dedicated environment policy is configured. Ask the operator to register an approved control-plane reference; credentials cannot be supplied here.'),
  h('div',{'aria-label':'Approved environments',style:{display:'flex',flexDirection:'column',gap:8}},data&&!data?.workspaces.length&&h('p',{style:small},'No observation yet. Press Discover now to run an authenticated, read-only control-plane query.'),...(data?.workspaces??[]).map(item=>h('button',{key:item.workspace_id,type:'button',disabled:busy,title:busy?busyTitle:undefined,style:{...button,width:'100%',textAlign:'left',borderLeftWidth:selected===item.workspace_id?3:1},'aria-pressed':selected===item.workspace_id,'data-state':item.error_code?'error':item.expires_at_ms<=clock?'stale':'fresh',onClick:()=>choose(item)},h('strong',null,item.status.name),h('span',{style:{display:'block',...small}},item.error_code?'lifecycle unknown (last seen '+item.status.lifecycle+') · Agent last seen '+(item.status.agent?.status??'unknown')+' · observation failed':item.status.lifecycle+' · Agent '+(item.status.agent?.status??'unknown')+' · '+(item.expires_at_ms<=clock?'stale':'fresh')),h('span',{style:{display:'block',fontSize:10,fontFamily:'monospace'}},item.workspace_id)))),
  // Morning shortcut: a ready link from a previous connect gets a one-click open.
  ...(data?.links??[]).filter(item=>item.state==='ready'&&item.session_id).slice(0,1).map(item=>h('div',{key:'shortcut-'+item.request_id,style:{...frame,borderColor:'var(--dsw-alias-state-success-primary,transparent)'},role:'status'},h('p',{style:{...small,margin:'0 0 6px'}},'Your last session is still ready:'),h('button',{type:'button',style:button,onClick:()=>void act(async()=>{await navigate(item.session_id);},true)},'Open session'))),
  chosen&&h('section',{style:{...frame,display:'flex',flexDirection:'column',gap:10},'aria-label':'Selected environment'},
   h('h3',{style:{margin:0,fontSize:15}},chosen.status.name+' · observed state'),
   h('dl',{style:{margin:0,display:'grid',gridTemplateColumns:'100px minmax(0,1fr)',gap:'6px 12px',fontSize:12}},...[
    ['Lifecycle',chosen.status.lifecycle],['Build',chosen.status.build?.status??chosen.status.build?.transition??'unknown'],['Provisioner job',chosen.status.job?.status??'unknown'],['Platform agent',chosen.status.agent?.status??'unknown'],['Identity',chosen.status.identity?.verified?'Control-plane + DB verified; helper proof is separate':'Unverified'],['Generation',chosen.status.identity?.generation??'unknown'],['Observed',chosen.observed_at],['Freshness',stale?'Stale — refresh required':chosen.error_code?'Failed — dispatch denied':'Fresh'],['Helper channel',binding?.channel.connected?'Connected / authenticated':binding?.channel.pause_reason??'Not connected']
   ].flatMap(([label,value])=>[h('dt',{key:label,style:{opacity:.7}},label),h('dd',{key:label+'-v',style:{margin:0,wordBreak:'break-word'}},value)])),
   h('details',null,h('summary',{style:{cursor:'pointer'}},'Registration comparison ('+chosen.registrations.length+')'),...chosen.registrations.map(item=>h('p',{key:item.environment_id,style:small},item.name+' · registered generation '+item.instance_generation+' · '+item.connection_state+' (registration snapshot, not current status)'))),
   h('label',null,'Project binding',h('select',{'aria-label':'Environment binding',style:{...input,marginTop:5},value:bindingKey,onChange:event=>{const next=event.target.value;setBindingKey(next);setSessionId('');const failed=chosen.bindings.find(item=>item.binding_id+'@'+item.version===next && item.state!=='ready');setRenew(Boolean(failed));}},h('option',{value:''},'New project and binding'),...chosen.bindings.map(item=>h('option',{key:item.binding_id+'@'+item.version,value:item.binding_id+'@'+item.version},item.binding_id+' · v'+item.version+' · '+item.state)))),
   binding&&h('p',{style:{...small,margin:0,fontFamily:'monospace'}},binding.target_root),
   binding&&h('label',null,h('input',{type:'checkbox',checked:renew,onChange:event=>{setRenew(event.target.checked);setSessionId('');}}),' Renew — create a new binding version and session (never redirects old tasks)'),
   binding&&!renew&&h('label',null,'Session',h('select',{'aria-label':'Environment session',style:{...input,marginTop:5},value:sessionId,onChange:event=>setSessionId(event.target.value)},h('option',{value:''},'New session on this binding'),...sessions.filter(item=>item.state==='ready').map(item=>h('option',{key:item.session_id,value:item.session_id},item.title+' · '+item.session_id)))),
   h('button',{type:'button',style:button,disabled:busy||stale||Boolean(chosen.error_code)||chosen.status.lifecycle!=='running'||!chosen.status.identity?.verified||Boolean(binding&&binding.state!=='ready'&&!renew),title:connectReason||undefined,onClick:()=>void act(connect,true)},link?.state==='opening'?'Connecting…':'Connect and open session'),
   chosen&&connectReason&&h('p',{style:{...small,margin:0}},'Connect is unavailable: '+connectReason+'.'),
   chosen&&stale&&h('p',{style:{...small,margin:0}},'This observation has expired. Press Discover now to refresh it, then connect.'),
   link?.state==='opening'&&h('p',{role:'status',style:small},'Connecting — the first connect installs the workspace helper and can take several minutes…'+(nowSeconds()!==null?(' ('+nowSeconds()+'s elapsed)'):'')),
   link&&link.state!=='opening'&&h('p',{role:'status',style:{...small,margin:0}},link.state==='ready'?('Connection ready'+(link.navigated===false?' — the session '+link.session_id+' is available in your session list.':'')):('Connection '+link.state+' · '+(friendlyEnvironmentError(link.error_code)??link.request_id))),
   link?.state==='ready'&&link.navigated===false&&h('button',{type:'button',style:button,onClick:()=>void act(async()=>{await navigate(link.session_id);setLink({...link,navigated:true});})},'Open session now'),
   (link?.state==='unknown'||link?.state==='failed')&&h('button',{type:'button',style:button,onClick:()=>void act(async()=>{const saved=await rpc('environment.link',{request_id:link.request_id},AbortSignal.timeout(10000));setLink(saved);if(saved.state==='ready') await navigate(saved.session_id);},true)},'Check original connection request'),
   // Rescue row: a connect that finished while the panel was closed (or whose
   // state was superseded) is recoverable from the describe() links history.
   ...((data?.links??[]).filter(item=>item.request_id!==link?.request_id && (item.session_id || item.state!=='ready')).slice(0,3).map(item=>h('div',{key:item.request_id,style:{...frame,marginTop:6}},h('p',{style:{...small,margin:0}},'Earlier connection: '+item.state+(item.session_id?' · session '+item.session_id.slice(0,8)+'…':'')+(item.error_code?' · '+friendlyEnvironmentError(item.error_code):'')),h('div',{style:rowStyle},item.state==='ready'&&item.session_id&&h('button',{type:'button',style:button,onClick:()=>void act(async()=>{await navigate(item.session_id);})},'Open that session'),item.state==='opening'&&h('span',{style:small},'Still connecting in the background — this row updates on the next status poll.'))))),
   h('div',{style:rowStyle},...['start','stop'].map(action=>{const agentDown=chosen.status.lifecycle==='running'&&chosen.status.agent?.status&&chosen.status.agent.status!=='connected';const canStart=chosen.status.lifecycle==='stopped'||(action==='start'&&agentDown);return h('button',{key:action,type:'button',style:button,disabled:busy||data.read_only||!data.actions.includes(action)||stale||!(action==='start'?canStart:chosen.status.lifecycle==='running'),onClick:()=>void act(()=>prepare(action,chosen.status.template_version_id),true)},action==='start'?(agentDown?'Restart workspace':'Start workspace'):'Stop workspace');})),
   h('p',{style:{...small,margin:0}},'Stopping does not delete the workspace or persistent volume. Original tasks are not automatically resumed or replayed.')),
  h('details',null,h('summary',{style:{cursor:'pointer'}},'Allowed templates'),...(data?.templates??[]).map(template=>h('div',{key:template.version_id,style:{...frame,marginTop:8}},h('strong',null,template.name+' · '+template.template_version),h('p',{style:small},template.version_id+' · roots '+template.roots.join(', ')),...(template.create_names??[]).map(name=>h('button',{key:name,type:'button',style:button,disabled:busy||data.read_only||!data.actions.includes('create'),onClick:()=>void act(()=>prepare('create',template.version_id,name),true)},'Create '+name)),!(template.create_names?.length)&&h('p',{style:small},'No creation target approved by the operator.')))),
  confirmation&&h('section',{style:frame,'aria-label':'Environment action confirmation'},h('h3',{style:{marginTop:0}},'Confirm '+confirm.action+' · '+confirm.target),h('p',null,confirm.effects),h('p',{style:small},'Expires '+new Date(confirm.expires_at_ms).toISOString()+' · parameters '+confirm.parameters_sha256),h('label',null,'Type '+confirm.phrase,h('input',{'aria-label':'Environment confirmation phrase',style:input,value:phrase,onChange:event=>setPhrase(event.target.value),autoComplete:'off'})),h('button',{type:'button',style:{...button,marginTop:10},disabled:busy||phrase!==confirm.phrase||clock>=confirm.expires_at_ms||data?.read_only||confirmation.state!=='prepared',onClick:()=>void act(async()=>{const saved=await rpc('environment.confirm',{request_id:confirmation.request_id,parameters_sha256:confirmation.parameters_sha256,phrase},AbortSignal.timeout(90000));setConfirmation(saved);setData(await rpc('environment.describe',{},AbortSignal.timeout(10000)));},true)},'Confirm once')),
  h('section',{'aria-label':'Environment action history'},h('h3',{style:{fontSize:13,margin:'0 0 8px'}},'Lifecycle requests'),!(data?.requests.length)&&h('p',{style:small},'No lifecycle action submitted.'),...(data?.requests??[]).slice(-8).reverse().map(item=>h('div',{key:item.request_id,style:{...frame,marginTop:8}},h('strong',null,item.action+' · '+item.state),h('p',{style:small},item.request_id+' · '+(item.build_id??'No acknowledged build')+(item.error_code?' · '+item.error_code:'')),h('small',null,item.state==='unknown'||item.state==='timed-out'?'Outcome is not ready. Target remains locked; no automatic replay.':'Accepted is not ready; the original build, job, Agent and identity must pass.')))),
  h('footer',{style:small},data?.server?'Coder '+data.server.version+' · '+data.server.commit:'Dedicated control-plane observation'),h('p',{style:small},data?.recovery));
}

export function EnvironmentEntry({React,routeUrl,ctx,Panel}) {
 const h=React.createElement,[open,setOpen]=React.useState(false),dialog=React.useRef(null),button=React.useRef(null);
 React.useEffect(()=>{if(open&&!dialog.current.open) dialog.current.showModal();},[open]);
 function close() {dialog.current.close();setOpen(false);button.current?.focus();}
 return h(React.Fragment,null,h('button',{ref:button,type:'button','data-studio-environments-entry':true,'aria-label':'Manage environments',onClick:()=>setOpen(true),style:{position:'fixed',right:88,top:12,zIndex:80,padding:'6px 10px',borderRadius:5,border:'1px solid color-mix(in srgb,currentColor 22%,transparent)',background:'transparent',color:'inherit',fontSize:12,cursor:'pointer'}},'Environments'),
  h('dialog',{ref:dialog,'aria-label':'Environment management',onCancel:()=>{setOpen(false);button.current?.focus();},style:{boxSizing:'border-box',width:'min(650px, calc(100vw - 32px))',maxWidth:'calc(100vw - 32px)',height:'min(850px, calc(100dvh - 32px))',maxHeight:'calc(100dvh - 32px)',padding:0,border:'1px solid color-mix(in srgb,currentColor 25%,transparent)',borderRadius:8,background:'transparent',color:'inherit',overflow:'hidden'}},
   h('div',{style:{height:'100%',display:'flex',flexDirection:'column',minHeight:0}},h('div',{style:{padding:'10px 16px',borderBottom:'1px solid color-mix(in srgb,currentColor 15%,transparent)',display:'flex',justifyContent:'space-between',alignItems:'center'}},h('span',{style:{fontSize:11,opacity:.7}},'Agent Studio / environment management'),h('button',{type:'button',onClick:close,'aria-label':'Close environment management',style:{border:0,background:'transparent',color:'inherit',padding:'6px 0 6px 12px',cursor:'pointer'}},'Close')),open&&h('div',{style:{flex:1,minHeight:0}},h(Panel,{React,routeUrl,ctx,onOpened:close,visible:true})))));
}
