// Agent Studio management panel: the browser half of the plugin.
//
// A sidebar entry ("Hosts") opens a main-column panel to register machines,
// tag them, and open directories on them as dsh workspaces. It talks to the
// plugin's own authenticated RPC (/agent-studio-rpc, dsh's connection cookie)
// and holds no state of its own: every list is read from the server and
// refreshed while the panel is open, because connections change by themselves
// (reconnects, lost links).
//
// This file is written directly in the format dsh's client module system
// loads (the shape its build emits), so the repository needs no front-end
// toolchain; it only requires `react`, which the shell provides.
window.__ModuleLoader__.load({id:`agent-studio-dsh`,factory:require=>{
var module={exports:{}};var exports=module.exports;
Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
const React=require(`react`);
const h=React.createElement,{useState,useEffect,useCallback,useRef}=React;

const PANEL_ID=`agent-studio-hosts`;
const POLL_MS=3000;

const TEXT={
  en:{panel:`Hosts`,title:`Hosts and workspaces`,hosts:`Hosts`,workspaces:`Workspaces`,noHosts:`No hosts yet. Register a machine you can reach over SSH.`,noWorkspaces:`No workspaces yet. Open a directory on a ready host.`,
    registerHost:`Register a host`,name:`Name`,alias:`SSH alias`,tags:`Tags (comma separated)`,advanced:`Advanced`,nodePath:`Node path on the host`,claudePath:`Claude Code path on the host (optional)`,codexPath:`Codex path on the host (optional)`,installRoot:`Helper install directory`,register:`Register`,registering:`Registering (uploading and verifying the helper)…`,
    refresh:`Refresh`,remove:`Remove`,saveTags:`Save tags`,editTags:`Edit tags`,cancel:`Cancel`,
    addWorkspace:`Open a directory as a workspace`,host:`Host`,root:`Directory on the host (absolute path)`,workspaceName:`Workspace name`,open:`Open`,opening:`Opening…`,
    reconnect:`Reconnect`,confirmRemoveHost:`Remove this host?`,confirmRemoveWorkspace:`Remove this workspace? Its sessions stop working; files on the host are untouched.`,
    browse:`Browse…`,up:`Up`,home:`Home`,showHidden:`Show hidden folders`,useDirectory:`Use this directory`,close:`Close`,noSubdirectories:`No sub-directories`,truncated:`Showing the first 500 folders`,
    pickHost:`Choose a host`,noReadyHost:`Register a host first; only ready hosts can hold workspaces.`,loading:`Loading…`,
    state:{ready:`ready`,registering:`registering`,failed:`failed`,connected:`connected`,connecting:`connecting`,suspended:`suspended`,disconnected:`disconnected`},
    hint:{suspended:`Closed until it reconnects. Sessions in it fail instead of touching any other machine.`,'host-identity-changed':`The machine behind this alias changed. Check it is the right host, then Reconnect to accept it.`}},
  zh:{panel:`主机`,title:`主机与工作区`,hosts:`主机`,workspaces:`工作区`,noHosts:`还没有主机。注册一台可以 SSH 访问的机器。`,noWorkspaces:`还没有工作区。把就绪主机上的一个目录打开为工作区。`,
    registerHost:`注册主机`,name:`名称`,alias:`SSH 别名`,tags:`标签（逗号分隔）`,advanced:`高级`,nodePath:`主机上的 Node 路径`,claudePath:`主机上的 Claude Code 路径（可选）`,codexPath:`主机上的 Codex 路径（可选）`,installRoot:`helper 安装目录`,register:`注册`,registering:`正在注册（上传并校验 helper）…`,
    refresh:`刷新`,remove:`移除`,saveTags:`保存标签`,editTags:`编辑标签`,cancel:`取消`,
    addWorkspace:`把目录打开为工作区`,host:`主机`,root:`主机上的目录（绝对路径）`,workspaceName:`工作区名称`,open:`打开`,opening:`正在打开…`,
    reconnect:`重新连接`,confirmRemoveHost:`移除这台主机？`,confirmRemoveWorkspace:`移除这个工作区？其中的会话将不可用；主机上的文件不受影响。`,
    browse:`浏览…`,up:`上一级`,home:`主目录`,showHidden:`显示隐藏目录`,useDirectory:`使用这个目录`,close:`关闭`,noSubdirectories:`没有子目录`,truncated:`只显示前 500 个目录`,
    pickHost:`选择主机`,noReadyHost:`请先注册主机；只有就绪的主机可以放工作区。`,loading:`加载中…`,
    state:{ready:`就绪`,registering:`注册中`,failed:`失败`,connected:`已连接`,connecting:`连接中`,suspended:`已挂起`,disconnected:`未连接`},
    hint:{suspended:`已关闭，重连前其中的会话会直接失败，不会碰到任何其他机器。`,'host-identity-changed':`这个别名背后的机器变了。确认是正确的主机后点“重新连接”接受。`}},
};
const dictionary=()=>/^zh/i.test(globalThis.navigator?.language??``)?TEXT.zh:TEXT.en;

// One authenticated call. The server answers {result:{ok,value|error}} for every outcome.
async function call(method,payload={}) {
  const reply=await fetch(`/agent-studio-rpc/${method}`,{method:`POST`,headers:{'content-type':`application/json`},
    body:JSON.stringify({type:`client-request`,rpcId:globalThis.crypto.randomUUID(),method,payload})});
  if(!reply.ok) throw Object.assign(new Error(`HTTP ${reply.status}`),{code:`http-${reply.status}`});
  const envelope=await reply.json();
  if(!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message??`request failed`),{code:String(envelope.result?.error?.code??`error`).replace(/^agent-studio\//,``)});
  return envelope.result.value;
}
const parseTags=text=>text.split(`,`).map(tag=>tag.trim()).filter(Boolean);

const C={
  page:{padding:`var(--dsh-frame-top-clearance, 48px) 24px 32px`,maxWidth:`960px`,margin:`0 auto`,display:`flex`,flexDirection:`column`,gap:`20px`,boxSizing:`border-box`,width:`100%`,overflowY:`auto`,height:`100%`},
  section:{border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.28))`,borderRadius:`10px`,padding:`14px 16px`,display:`flex`,flexDirection:`column`,gap:`10px`},
  row:{display:`flex`,flexWrap:`wrap`,alignItems:`center`,gap:`8px`},
  muted:{color:`var(--dsw-alias-label-tertiary, rgba(128,128,128,.9))`,fontSize:`12px`},
  input:{padding:`6px 8px`,borderRadius:`6px`,border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.4))`,background:`transparent`,color:`inherit`,font:`inherit`,minWidth:`0`},
  button:{padding:`5px 12px`,fontSize:`13px`,borderRadius:`6px`,border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.4))`,background:`transparent`,color:`inherit`,font:`inherit`,cursor:`pointer`},
  chip:{padding:`1px 8px`,borderRadius:`10px`,border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.4))`,fontSize:`12px`},
  error:{color:`#d6453d`,fontSize:`13px`,whiteSpace:`pre-wrap`,overflowWrap:`anywhere`},
};
const STATE_COLOR={ready:`#2e9d57`,connected:`#2e9d57`,registering:`#d19a1e`,connecting:`#d19a1e`,suspended:`#d6453d`,failed:`#d6453d`,disconnected:`#8a8a8a`};

function Badge({state,label}) {
  return h(`span`,{style:{display:`inline-flex`,alignItems:`center`,gap:`6px`,fontSize:`12px`},'data-state':state},
    h(`span`,{style:{width:`8px`,height:`8px`,borderRadius:`50%`,background:STATE_COLOR[state]??`#8a8a8a`}}),label);
}
function Button({label,onClick,disabled,testId}) {
  return h(`button`,{type:`button`,style:{...C.button,opacity:disabled?.5:1,cursor:disabled?`default`:`pointer`},disabled,onClick,'data-testid':testId},label);
}
function Field({label,children,wide}) {
  return h(`label`,{style:{display:`flex`,flexDirection:`column`,gap:`3px`,flex:wide?`1 1 280px`:`0 1 180px`,minWidth:`0`}},h(`span`,{style:C.muted},label),children);
}
function TextInput({value,onChange,testId,placeholder}) {
  return h(`input`,{style:C.input,value,placeholder,onChange:event=>onChange(event.target.value),'data-testid':testId,autoComplete:`off`,spellCheck:false});
}

function RegisterHost({t,onDone,run,busy}) {
  const empty={name:``,alias:``,tags:``,node:``,installRoot:``,claude:``,codex:``};
  const [form,setForm]=useState(empty);
  const set=key=>value=>setForm(current=>({...current,[key]:value}));
  const submit=()=>run(`register`,async()=>{
    const executables={...(form.claude.trim()?{claude:form.claude.trim()}:{}),...(form.codex.trim()?{codex:form.codex.trim()}:{})};
    await call(`host.register`,{name:form.name.trim(),alias:form.alias.trim(),tags:parseTags(form.tags),
      ...(form.node.trim()?{node:form.node.trim()}:{}),...(form.installRoot.trim()?{install_root:form.installRoot.trim()}:{}),
      ...(Object.keys(executables).length>0?{executables}:{})});
    setForm(empty);
    await onDone();
  });
  const pending=busy===`register`;
  return h(`div`,{style:C.section,'data-testid':`register-host`},
    h(`strong`,null,t.registerHost),
    h(`div`,{style:C.row},
      h(Field,{label:t.name},h(TextInput,{value:form.name,onChange:set(`name`),testId:`host-name`})),
      h(Field,{label:t.alias},h(TextInput,{value:form.alias,onChange:set(`alias`),testId:`host-alias`})),
      h(Field,{label:t.tags,wide:true},h(TextInput,{value:form.tags,onChange:set(`tags`),testId:`host-tags`}))),
    h(`details`,null,h(`summary`,{style:C.muted},t.advanced),
      h(`div`,{style:{...C.row,marginTop:`8px`}},
        h(Field,{label:t.nodePath,wide:true},h(TextInput,{value:form.node,onChange:set(`node`),placeholder:`/usr/bin/node`})),
        h(Field,{label:t.installRoot,wide:true},h(TextInput,{value:form.installRoot,onChange:set(`installRoot`),placeholder:`$HOME/.agent-studio/helper`})),
        h(Field,{label:t.claudePath,wide:true},h(TextInput,{value:form.claude,onChange:set(`claude`),testId:`host-claude`,placeholder:`/home/me/.local/bin/claude`})),
        h(Field,{label:t.codexPath,wide:true},h(TextInput,{value:form.codex,onChange:set(`codex`),testId:`host-codex`,placeholder:`/home/me/.nvm/versions/node/v22/bin/codex`})))),
    h(`div`,{style:C.row},
      h(Button,{label:pending?t.registering:t.register,onClick:submit,disabled:pending||!form.name.trim()||!form.alias.trim(),testId:`host-register`})));
}

function HostRow({t,host,workspaces,run,busy,onDone}) {
  const [editing,setEditing]=useState(false);
  const [tags,setTags]=useState(host.tags.join(`, `));
  const mine=workspaces.filter(workspace=>workspace.host_id===host.host_id).length;
  const key=name=>`${name}:${host.host_id}`;
  return h(`div`,{style:{...C.section,gap:`8px`},'data-testid':`host`,'data-host':host.name},
    h(`div`,{style:C.row},
      h(`strong`,null,host.name),h(Badge,{state:host.state,label:t.state[host.state]??host.state}),
      h(`span`,{style:C.muted},`${host.alias}${host.hostname?` · ${host.hostname}`:``}${host.platform?` · ${host.platform}`:``}${host.node?.version?` · node ${host.node.version}`:``}`),
      h(`span`,{style:{flex:1}}),
      h(Button,{label:t.refresh,disabled:busy===key(`refresh`),onClick:()=>run(key(`refresh`),async()=>{await call(`host.refresh`,{host_id:host.host_id});await onDone();}),testId:`host-refresh`}),
      h(Button,{label:t.remove,disabled:busy===key(`remove`),onClick:()=>{if(globalThis.confirm(t.confirmRemoveHost)) run(key(`remove`),async()=>{await call(`host.remove`,{host_id:host.host_id});await onDone();});},testId:`host-remove`})),
    host.error_code?h(`div`,{style:C.error},host.error_code):null,
    h(`div`,{style:C.row},
      ...(editing?[
        h(TextInput,{value:tags,onChange:setTags,testId:`tags-input`}),
        h(Button,{label:t.saveTags,testId:`tags-save`,onClick:()=>run(key(`tags`),async()=>{await call(`host.tags`,{host_id:host.host_id,tags:parseTags(tags)});setEditing(false);await onDone();})}),
        h(Button,{label:t.cancel,onClick:()=>{setTags(host.tags.join(`, `));setEditing(false);}}),
      ]:[
        ...host.tags.map(tag=>h(`span`,{key:tag,style:C.chip,'data-testid':`tag`},tag)),
        ...(host.tools?.rg?[h(`span`,{key:`rg`,style:C.muted},`rg`)]:[]),...(host.tools?.git?[h(`span`,{key:`git`,style:C.muted},`git`)]:[]),
        h(Button,{label:t.editTags,onClick:()=>{setTags(host.tags.join(`, `));setEditing(true);},testId:`tags-edit`}),
      ]),
      h(`span`,{style:C.muted},`${t.workspaces}: ${mine}`)));
}

function WorkspaceRow({t,workspace,hostName,run,busy,onDone}) {
  const state=workspace.connection?.state??`disconnected`,code=workspace.connection?.code;
  const key=name=>`${name}:${workspace.workspace_id}`;
  const hint=t.hint[code]??(state===`suspended`?t.hint.suspended:null);
  return h(`div`,{style:{...C.section,gap:`6px`},'data-testid':`workspace`,'data-workspace':workspace.name},
    h(`div`,{style:C.row},
      h(`strong`,null,workspace.name),h(Badge,{state,label:`${t.state[state]??state}${code?` (${code})`:``}`}),
      h(`span`,{style:C.muted},`${hostName??workspace.host_id}:${workspace.remote_root}`),
      h(`span`,{style:{flex:1}}),
      h(Button,{label:t.reconnect,disabled:busy===key(`reconnect`)||state===`connecting`,onClick:()=>run(key(`reconnect`),async()=>{await call(`workspace.reconnect`,{workspace_id:workspace.workspace_id});await onDone();}),testId:`workspace-reconnect`}),
      h(Button,{label:t.remove,disabled:busy===key(`remove`),onClick:()=>{if(globalThis.confirm(t.confirmRemoveWorkspace)) run(key(`remove`),async()=>{await call(`workspace.remove`,{workspace_id:workspace.workspace_id});await onDone();});},testId:`workspace-remove`})),
    hint?h(`div`,{style:C.muted},hint):null);
}

const joinPath=(base,name)=>base===`/`?`/${name}`:`${base}/${name}`;

// Choosing a directory on the host: a listing of sub-directories read from the machine itself.
function DirectoryPicker({t,picker,browse,use,close}) {
  const entries=picker.entries??[];
  return h(`div`,{style:{...C.section,gap:`8px`},'data-testid':`directory-picker`},
    h(`div`,{style:C.row},
      h(`code`,{style:{overflowWrap:`anywhere`,flex:`1 1 200px`},'data-testid':`picker-path`},picker.path??`…`),
      h(Button,{label:t.up,disabled:picker.loading||!picker.parent,onClick:()=>browse(picker.parent),testId:`picker-up`}),
      h(Button,{label:t.home,disabled:picker.loading,onClick:()=>browse(picker.home),testId:`picker-home`})),
    h(`label`,{style:{...C.muted,display:`flex`,gap:`6px`,alignItems:`center`}},
      h(`input`,{type:`checkbox`,checked:picker.hidden,onChange:event=>browse(picker.path,event.target.checked),'data-testid':`picker-hidden`}),t.showHidden),
    picker.error?h(`div`,{style:C.error,role:`alert`,'data-testid':`picker-error`},`${picker.error.code?`${picker.error.code}: `:``}${picker.error.message}`):null,
    h(`div`,{style:{display:`flex`,flexDirection:`column`,maxHeight:`240px`,overflowY:`auto`,border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.28))`,borderRadius:`6px`}},
      picker.loading&&entries.length===0?h(`div`,{style:{...C.muted,padding:`8px`}},t.loading)
        :entries.length===0&&!picker.error?h(`div`,{style:{...C.muted,padding:`8px`}},t.noSubdirectories)
        :entries.map(name=>h(`button`,{key:name,type:`button`,style:{...C.button,border:`0`,borderRadius:`0`,textAlign:`left`,padding:`6px 10px`},'data-testid':`dir-entry`,'data-name':name,
          disabled:picker.loading,onClick:()=>browse(joinPath(picker.path,name))},`${name}/`))),
    picker.truncated?h(`div`,{style:C.muted},t.truncated):null,
    h(`div`,{style:C.row},
      h(Button,{label:t.useDirectory,disabled:!picker.path||picker.loading,onClick:()=>use(picker.path),testId:`picker-use`}),
      h(Button,{label:t.close,onClick:close,testId:`picker-close`})));
}

function AddWorkspace({t,hosts,run,busy,onDone}) {
  const ready=hosts.filter(host=>host.state===`ready`);
  const [form,setForm]=useState({host_id:``,root:``,name:``});
  const [picker,setPicker]=useState(null);
  const set=key=>value=>setForm(current=>({...current,[key]:value}));
  const hostId=form.host_id||ready[0]?.host_id||``;
  const pending=busy===`open`;
  const browse=useCallback(async(path,hidden)=>{
    const showHidden=hidden??picker?.hidden??false;
    setPicker(current=>({...(current??{entries:[]}),loading:true,error:null,hidden:showHidden}));
    try {
      const listing=await call(`host.browse`,{host_id:hostId,...(path?{path}:{}),hidden:showHidden});
      setPicker({...listing,loading:false,error:null,hidden:showHidden});
    } catch(failure) {
      setPicker(current=>({...(current??{entries:[]}),loading:false,error:failure,hidden:showHidden}));
    }
  },[hostId,picker?.hidden]);
  const choose=path=>{
    setForm(current=>({...current,root:path,name:current.name||path.split(`/`).filter(Boolean).pop()||`root`}));
    setPicker(null);
  };
  return h(`div`,{style:C.section,'data-testid':`add-workspace`},
    h(`strong`,null,t.addWorkspace),
    ready.length===0?h(`div`,{style:C.muted},t.noReadyHost):h(`div`,{style:C.row},
      h(Field,{label:t.host},h(`select`,{style:C.input,value:hostId,onChange:event=>{set(`host_id`)(event.target.value);setPicker(null);},'data-testid':`workspace-host`},
        ...ready.map(host=>h(`option`,{key:host.host_id,value:host.host_id},host.name)))),
      h(Field,{label:t.root,wide:true},h(`div`,{style:{display:`flex`,gap:`6px`}},
        h(`div`,{style:{flex:1,display:`flex`}},h(TextInput,{value:form.root,onChange:set(`root`),testId:`workspace-root`,placeholder:`/home/me/project`})),
        h(Button,{label:t.browse,disabled:!hostId,onClick:()=>browse(form.root.trim().startsWith(`/`)?form.root.trim():undefined),testId:`workspace-browse`}))),
      h(Field,{label:t.workspaceName},h(TextInput,{value:form.name,onChange:set(`name`),testId:`workspace-name`})),
      h(Button,{label:pending?t.opening:t.open,disabled:pending||!hostId||!form.root.trim()||!form.name.trim(),testId:`workspace-open`,
        onClick:()=>run(`open`,async()=>{await call(`workspace.create`,{host_id:hostId,root:form.root.trim(),name:form.name.trim()});setForm({host_id:hostId,root:``,name:``});setPicker(null);await onDone();})})),
    picker?h(DirectoryPicker,{t,picker,browse,use:choose,close:()=>setPicker(null)}):null);
}

function Panel() {
  const t=dictionary();
  const [data,setData]=useState({hosts:[],workspaces:[],loaded:false});
  const [error,setError]=useState(null);
  const [busy,setBusy]=useState(null);
  const alive=useRef(true);
  const load=useCallback(async()=>{
    try {
      const [hosts,workspaces]=await Promise.all([call(`host.list`),call(`workspace.list`)]);
      if(alive.current) setData({hosts,workspaces,loaded:true});
    } catch(failure) {
      if(alive.current) setError(failure);
    }
  },[]);
  useEffect(()=>{
    alive.current=true;load();
    const timer=setInterval(load,POLL_MS);
    return ()=>{alive.current=false;clearInterval(timer);};
  },[load]);
  // One action at a time, with its failure shown where the user is looking.
  const run=useCallback(async(name,action)=>{
    setError(null);setBusy(name);
    try {await action();}
    catch(failure) {
      if(alive.current) setError(failure);
      // A failed action may still have changed the server (a host that registered and then failed is
      // listed): show what is there now instead of waiting for the next refresh.
      await load();
      if(alive.current) setError(failure);
    }
    finally {if(alive.current) setBusy(null);}
  },[load]);
  const hostName=id=>data.hosts.find(host=>host.host_id===id)?.name;
  return h(`div`,{style:C.page,'data-testid':`agent-studio-panel`},
    h(`h2`,{style:{margin:0,fontSize:`18px`}},t.title),
    error?h(`div`,{style:C.error,role:`alert`,'data-testid':`error`},`${error.code?`${error.code}: `:``}${error.message}`):null,
    h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`10px`}},
      h(`strong`,null,t.hosts),
      !data.loaded?h(`div`,{style:C.muted},t.loading):data.hosts.length===0?h(`div`,{style:C.muted},t.noHosts):
        data.hosts.map(host=>h(HostRow,{key:host.host_id,t,host,workspaces:data.workspaces,run,busy,onDone:load})),
      h(RegisterHost,{t,run,busy,onDone:load})),
    h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`10px`}},
      h(`strong`,null,t.workspaces),
      data.loaded&&data.workspaces.length===0?h(`div`,{style:C.muted},t.noWorkspaces):
        data.workspaces.map(workspace=>h(WorkspaceRow,{key:workspace.workspace_id,t,workspace,hostName:hostName(workspace.host_id),run,busy,onDone:load})),
      h(AddWorkspace,{t,hosts:data.hosts,run,busy,onDone:load})));
}

function PanelIcon({size}) {
  const edge=size??16;
  // A rack of two machines: the sidebar owns the button, label and selected state around it.
  return h(`svg`,{width:edge,height:edge,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,'aria-hidden':true},
    h(`rect`,{x:2,y:2.5,width:12,height:4.5,rx:1}),h(`rect`,{x:2,y:9,width:12,height:4.5,rx:1}),
    h(`path`,{d:`M4.5 4.75h.01M4.5 11.25h.01`}));
}

function apply(ctx) {
  const label=()=>dictionary().panel;
  ctx.slots.inject(`main`,()=>ctx.slots.register({name:`main`,key:PANEL_ID},Panel));
  ctx.slots.inject(`sidebar.panellist`,()=>ctx.slots.register({name:`sidebar.panellist`,id:PANEL_ID,order:40,label},PanelIcon));
}

exports.PANEL_ID=PANEL_ID;exports.apply=apply;exports.inject=[`slots`];
return module.exports}});
