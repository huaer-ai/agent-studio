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
    git:`Git`,gitInit:`Initialize a repository here`,notRepo:`This directory is not a Git repository.`,stage:`Stage`,unstage:`Unstage`,discard:`Discard`,diff:`Diff`,hideDiff:`Hide diff`,stageAll:`Stage all`,unstageAll:`Unstage all`,
    stagedChanges:`Staged changes`,changes:`Changes`,commitMessage:`Commit message`,commit:`Commit`,amend:`Amend the last commit`,author:`Author (only if the host has none)`,authorName:`Name`,authorEmail:`Email`,
    newBranch:`New branch name`,createBranch:`Create branch`,branch:`Branch`,recent:`Recent commits`,nothingChanged:`No changes.`,confirmDiscard:`Discard changes to this path? This cannot be undone.`,diffTruncated:`The diff was cut off.`,
    files:`Files`,upload:`Upload`,download:`Download`,uploading:`Uploading`,downloading:`Downloading`,emptyFolder:`This folder is empty.`,root:`workspace root`,done:`done`,failed:`failed`,cancelled:`cancelled`,
    confirmReplace:name=>`"${name}" already exists here. Replace it?`,notAvailable:`not available`,linkOut:`A link that leads outside the workspace`,listTruncated:`Showing the first 2000 entries`,
    profiles:`Profiles`,profilesHint:`Environment variables and credentials that the Claude Code and Codex processes on a host receive. Values of credentials are stored in dsh's credential store and never shown again.`,noProfiles:`No profiles yet.`,
    newProfile:`New profile`,profileName:`Profile name`,profileContent:`Content (JSON)`,save:`Save`,edit:`Edit`,usedBy:`Used by`,noHostUses:`no host`,profileOf:`Profile`,noProfile:`(none)`,version:`version`,
    credentials:`Credentials`,credentialValue:`Value`,setValue:`Set value`,clearValue:`Clear`,isSet:`set`,notSet:`not set`,noCredentials:`This profile references no credentials.`,confirmRemoveProfile:`Remove this profile?`,
    exportProfiles:`Export`,importProfiles:`Import…`,importPlan:`This import would:`,importApply:`Apply`,importCreate:`create`,importUpdate:`add a version to`,importUnchanged:`leave unchanged`,importNothing:`Nothing to apply.`,
    pickHost:`Choose a host`,noReadyHost:`Register a host first; only ready hosts can hold workspaces.`,loading:`Loading…`,
    state:{ready:`ready`,registering:`registering`,failed:`failed`,connected:`connected`,connecting:`connecting`,suspended:`suspended`,disconnected:`disconnected`},
    hint:{suspended:`Closed until it reconnects. Sessions in it fail instead of touching any other machine.`,'host-identity-changed':`The machine behind this alias changed. Check it is the right host, then Reconnect to accept it.`}},
  zh:{panel:`主机`,title:`主机与工作区`,hosts:`主机`,workspaces:`工作区`,noHosts:`还没有主机。注册一台可以 SSH 访问的机器。`,noWorkspaces:`还没有工作区。把就绪主机上的一个目录打开为工作区。`,
    registerHost:`注册主机`,name:`名称`,alias:`SSH 别名`,tags:`标签（逗号分隔）`,advanced:`高级`,nodePath:`主机上的 Node 路径`,claudePath:`主机上的 Claude Code 路径（可选）`,codexPath:`主机上的 Codex 路径（可选）`,installRoot:`helper 安装目录`,register:`注册`,registering:`正在注册（上传并校验 helper）…`,
    refresh:`刷新`,remove:`移除`,saveTags:`保存标签`,editTags:`编辑标签`,cancel:`取消`,
    addWorkspace:`把目录打开为工作区`,host:`主机`,root:`主机上的目录（绝对路径）`,workspaceName:`工作区名称`,open:`打开`,opening:`正在打开…`,
    reconnect:`重新连接`,confirmRemoveHost:`移除这台主机？`,confirmRemoveWorkspace:`移除这个工作区？其中的会话将不可用；主机上的文件不受影响。`,
    browse:`浏览…`,up:`上一级`,home:`主目录`,showHidden:`显示隐藏目录`,useDirectory:`使用这个目录`,close:`关闭`,noSubdirectories:`没有子目录`,truncated:`只显示前 500 个目录`,
    git:`Git`,gitInit:`在这里初始化仓库`,notRepo:`这个目录不是 Git 仓库。`,stage:`暂存`,unstage:`取消暂存`,discard:`丢弃`,diff:`差异`,hideDiff:`收起差异`,stageAll:`全部暂存`,unstageAll:`全部取消暂存`,
    stagedChanges:`已暂存的改动`,changes:`改动`,commitMessage:`提交说明`,commit:`提交`,amend:`修订上一次提交`,author:`作者（仅当主机上没有配置时）`,authorName:`姓名`,authorEmail:`邮箱`,
    newBranch:`新分支名称`,createBranch:`创建分支`,branch:`分支`,recent:`最近的提交`,nothingChanged:`没有改动。`,confirmDiscard:`丢弃对这个路径的改动？无法撤销。`,diffTruncated:`差异被截断。`,
    files:`文件`,upload:`上传`,download:`下载`,uploading:`正在上传`,downloading:`正在下载`,emptyFolder:`这个文件夹是空的。`,root:`工作区根目录`,done:`完成`,failed:`失败`,cancelled:`已取消`,
    confirmReplace:name=>`这里已经有“${name}”。要替换它吗？`,notAvailable:`不可用`,linkOut:`指向工作区之外的链接`,listTruncated:`只显示前 2000 项`,
    profiles:`档案`,profilesHint:`主机上 Claude Code 与 Codex 进程获得的环境变量与凭据。凭据的值存放在 dsh 的凭据库里，之后不会再显示。`,noProfiles:`还没有档案。`,
    newProfile:`新建档案`,profileName:`档案名称`,profileContent:`内容（JSON）`,save:`保存`,edit:`编辑`,usedBy:`使用它的主机`,noHostUses:`没有主机`,profileOf:`档案`,noProfile:`（无）`,version:`版本`,
    credentials:`凭据`,credentialValue:`值`,setValue:`设置`,clearValue:`清除`,isSet:`已设置`,notSet:`未设置`,noCredentials:`这个档案没有引用凭据。`,confirmRemoveProfile:`移除这个档案？`,
    exportProfiles:`导出`,importProfiles:`导入…`,importPlan:`这次导入将会：`,importApply:`应用`,importCreate:`新建`,importUpdate:`新增一个版本：`,importUnchanged:`保持不变`,importNothing:`没有需要应用的内容。`,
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

// Environment profiles: what the Claude Code and Codex processes on a host receive. The content is declarative JSON
// (plain variables, and references to credentials); the value of a credential is typed here once, sent to the
// server, stored in dsh's credential store and never shown again.
const PROFILE_TEMPLATE=JSON.stringify({backends:{claude:{env:{ANTHROPIC_BASE_URL:`https://models.example.com/anthropic`},credentials:{ANTHROPIC_AUTH_TOKEN:`AGENT_STUDIO_CLAUDE_TOKEN`}}}},null,2);

function CredentialRows({t,profile,run,busy}) {
  const [check,setCheck]=useState(null);
  const [values,setValues]=useState({});
  const alive=useRef(true);
  const load=useCallback(async()=>{
    try {const result=await call(`profile.check`,{profile_id:profile.profile_id});if(alive.current) setCheck(result);} catch { /* shown by the next action */ }
  },[profile.profile_id,profile.current_version]);
  useEffect(()=>{alive.current=true;load();return ()=>{alive.current=false;};},[load]);
  const refs=[...new Map((check?.credentials??[]).map(entry=>[entry.ref,entry])).values()];
  if(check && refs.length===0) return h(`div`,{style:C.muted},t.noCredentials);
  return h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
    ...refs.map(entry=>h(`div`,{key:entry.ref,style:{...C.row,gap:`8px`},'data-testid':`credential-row`,'data-ref':entry.ref},
      h(`code`,null,entry.ref),
      h(`span`,{'data-testid':`credential-state`,'data-configured':String(entry.configured),style:{...C.muted,color:entry.configured?`#2e9d57`:`#d19a1e`}},entry.configured?t.isSet:t.notSet),
      h(`input`,{type:`password`,style:{...C.input,flex:`1 1 160px`},placeholder:t.credentialValue,autoComplete:`new-password`,value:values[entry.ref]??``,'data-testid':`credential-input`,
        onChange:event=>setValues(current=>({...current,[entry.ref]:event.target.value}))}),
      h(Button,{label:t.setValue,disabled:busy!==null||!(values[entry.ref]??``).length,testId:`credential-save`,
        onClick:()=>run(`credential:${entry.ref}`,async()=>{await call(`credential.set`,{ref:entry.ref,value:values[entry.ref]});setValues(current=>({...current,[entry.ref]:``}));await load();})}),
      entry.configured?h(Button,{label:t.clearValue,disabled:busy!==null,testId:`credential-remove`,
        onClick:()=>run(`credential:${entry.ref}`,async()=>{await call(`credential.unset`,{ref:entry.ref});await load();})}):null)));
}

// Profiles as a declarative document: Export downloads every profile's name and content (references to credentials,
// never values); Import reads such a file, shows what applying it would do, and only then applies it, all or nothing.
function ProfileDocuments({t,run,busy,onDone}) {
  const [plan,setPlan]=useState(null);
  const picker=useRef(null);
  const exportAll=()=>run(`profile-export`,async()=>{
    const document_=await call(`profile.export`);
    const url=URL.createObjectURL(new Blob([JSON.stringify(document_,null,2)+`\n`],{type:`application/json`}));
    const link=document.createElement(`a`);
    link.href=url;link.download=`agent-studio-profiles.json`;document.body.appendChild(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),10000);
  });
  const choose=event=>{
    const file=event.target.files?.[0];
    event.target.value=``;
    if(!file) return;
    run(`profile-import-plan`,async()=>{
      const document_=JSON.parse(await file.text());
      const preview=await call(`profile.import`,{document:document_,dry_run:true});
      setPlan({document:document_,results:preview.results});
    });
  };
  const verbs={create:t.importCreate,update:t.importUpdate,unchanged:t.importUnchanged};
  const changes=plan?.results.filter(item=>item.action!==`unchanged`).length??0;
  return h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`8px`},'data-testid':`profile-documents`},
    h(`div`,{style:C.row},
      h(Button,{label:t.exportProfiles,disabled:busy===`profile-export`,onClick:exportAll,testId:`profile-export`}),
      h(`input`,{type:`file`,accept:`.json,application/json`,ref:picker,onChange:choose,'data-testid':`profile-import-file`,style:{display:`none`}}),
      h(Button,{label:t.importProfiles,disabled:busy===`profile-import-plan`,onClick:()=>picker.current?.click(),testId:`profile-import`})),
    plan?h(`div`,{style:C.section,'data-testid':`profile-import-plan`},
      h(`strong`,null,t.importPlan),
      ...plan.results.map(item=>h(`div`,{key:item.name,'data-testid':`profile-import-row`,'data-name':item.name,'data-action':item.action},`${verbs[item.action]??item.action} ${item.name}`)),
      changes===0?h(`div`,{style:C.muted},t.importNothing):null,
      h(`div`,{style:C.row},
        h(Button,{label:t.importApply,disabled:changes===0||busy===`profile-import`,testId:`profile-import-apply`,
          onClick:()=>run(`profile-import`,async()=>{await call(`profile.import`,{document:plan.document});setPlan(null);await onDone();})}),
        h(Button,{label:t.cancel,onClick:()=>setPlan(null),testId:`profile-import-cancel`}))):null);
}

function ProfileRow({t,profile,hostNames,run,busy,onDone}) {
  const [editing,setEditing]=useState(false);
  const [text,setText]=useState(JSON.stringify(profile.content,null,2));
  const key=name=>`${name}:${profile.profile_id}`;
  const users=profile.hosts.map(id=>hostNames(id)).filter(Boolean);
  return h(`div`,{style:{...C.section,gap:`8px`},'data-testid':`profile`,'data-profile':profile.name},
    h(`div`,{style:C.row},
      h(`strong`,null,profile.name),h(`span`,{style:C.muted},`${t.version} ${profile.current_version}`),
      h(`span`,{style:C.muted},`${t.usedBy}: ${users.length?users.join(`, `):t.noHostUses}`),
      h(`span`,{style:{flex:1}}),
      h(Button,{label:editing?t.cancel:t.edit,onClick:()=>{setText(JSON.stringify(profile.content,null,2));setEditing(current=>!current);},testId:`profile-edit`}),
      h(Button,{label:t.remove,disabled:busy===key(`remove`),testId:`profile-remove`,
        onClick:()=>{if(globalThis.confirm(t.confirmRemoveProfile)) run(key(`remove`),async()=>{await call(`profile.remove`,{profile_id:profile.profile_id});await onDone();});}})),
    editing?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
      h(`textarea`,{style:{...C.input,minHeight:`140px`,fontFamily:`monospace`,fontSize:`12px`,resize:`vertical`},value:text,spellCheck:false,'data-testid':`profile-content`,onChange:event=>setText(event.target.value)}),
      h(`div`,{style:C.row},h(Button,{label:t.save,disabled:busy===key(`save`),testId:`profile-save`,
        onClick:()=>run(key(`save`),async()=>{await call(`profile.update`,{profile_id:profile.profile_id,content:JSON.parse(text)});setEditing(false);await onDone();})}))):null,
    h(CredentialRows,{t,profile,run,busy}));
}

function NewProfile({t,run,busy,onDone}) {
  const [name,setName]=useState(``);
  const [text,setText]=useState(PROFILE_TEMPLATE);
  return h(`div`,{style:C.section,'data-testid':`new-profile`},
    h(`strong`,null,t.newProfile),
    h(`div`,{style:C.row},h(Field,{label:t.profileName,wide:true},h(TextInput,{value:name,onChange:setName,testId:`profile-name`}))),
    h(`label`,{style:{display:`flex`,flexDirection:`column`,gap:`3px`}},h(`span`,{style:C.muted},t.profileContent),
      h(`textarea`,{style:{...C.input,minHeight:`120px`,fontFamily:`monospace`,fontSize:`12px`,resize:`vertical`},value:text,spellCheck:false,'data-testid':`new-profile-content`,onChange:event=>setText(event.target.value)})),
    h(`div`,{style:C.row},h(Button,{label:t.save,disabled:busy===`profile-create`||!name.trim(),testId:`profile-create`,
      onClick:()=>run(`profile-create`,async()=>{await call(`profile.create`,{name:name.trim(),content:JSON.parse(text)});setName(``);setText(PROFILE_TEMPLATE);await onDone();})})));
}


function HostRow({t,host,workspaces,profiles,run,busy,onDone}) {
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
      h(`span`,{style:C.muted},`${t.workspaces}: ${mine}`),
      h(`span`,{style:{flex:1}}),
      h(`label`,{style:{...C.row,gap:`6px`}},h(`span`,{style:C.muted},t.profileOf),
        h(`select`,{style:C.input,value:host.profile_id??``,disabled:busy===key(`profile`),'data-testid':`host-profile`,
          onChange:event=>run(key(`profile`),async()=>{await call(`host.profile`,{host_id:host.host_id,profile_id:event.target.value||null});await onDone();})},
          h(`option`,{value:``},t.noProfile),...profiles.map(profile=>h(`option`,{key:profile.profile_id,value:profile.profile_id},profile.name))))));
}

const KIND_LETTER={modified:`M`,added:`A`,deleted:`D`,renamed:`R`,copied:`C`,typechange:`T`,untracked:`?`,conflicted:`U`};
const KIND_COLOR={modified:`#d19a1e`,added:`#2e9d57`,deleted:`#d6453d`,renamed:`#3b82c4`,copied:`#3b82c4`,typechange:`#d19a1e`,untracked:`#8a8a8a`,conflicted:`#d6453d`};

function DiffText({text,truncated,t}) {
  const color=line=>line.startsWith(`+`)&&!line.startsWith(`+++`)?`#2e9d57`:line.startsWith(`-`)&&!line.startsWith(`---`)?`#d6453d`:line.startsWith(`@@`)?`#3b82c4`:`inherit`;
  return h(`div`,{'data-testid':`git-diff`},
    h(`pre`,{style:{margin:0,padding:`8px`,overflowX:`auto`,fontSize:`12px`,border:`1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.28))`,borderRadius:`6px`,maxHeight:`320px`,overflowY:`auto`}},
      text.length===0?h(`span`,{style:C.muted},`—`):text.split(`\n`).map((line,index)=>h(`div`,{key:index,style:{color:color(line),whiteSpace:`pre`}},line||` `))),
    truncated?h(`div`,{style:C.muted},t.diffTruncated):null);
}

// One workspace's repository on its host: what changed, staging, committing, branches and recent history.
function GitPanel({t,workspace}) {
  const id=workspace.workspace_id;
  const [data,setData]=useState({loaded:false,status:null,log:[],branches:[]});
  const [error,setError]=useState(null);
  const [busy,setBusy]=useState(false);
  const [diff,setDiff]=useState(null);
  const [message,setMessage]=useState(``);
  const [amend,setAmend]=useState(false);
  const [author,setAuthor]=useState({name:``,email:``});
  const [newBranch,setNewBranch]=useState(``);
  const alive=useRef(true);
  const gitCall=useCallback((method,payload={})=>call(`git.${method}`,{workspace_id:id,...payload}),[id]);
  const load=useCallback(async()=>{
    try {
      const status=await gitCall(`status`);
      const [log,branches]=status.repository?await Promise.all([gitCall(`log`,{limit:20}),gitCall(`branches`)]):[{commits:[]},{branches:[]}];
      if(alive.current) setData({loaded:true,status,log:log.commits,branches:branches.branches});
    } catch(failure) {if(alive.current) {setError(failure);setData(current=>({...current,loaded:true}));}}
  },[gitCall]);
  useEffect(()=>{
    alive.current=true;load();
    const timer=setInterval(load,5000);
    return ()=>{alive.current=false;clearInterval(timer);};
  },[load]);
  const act=async(method,payload,after)=>{
    setBusy(true);setError(null);
    try {const result=await gitCall(method,payload);await load();after?.(result);}
    catch(failure) {if(alive.current) setError(failure);}
    finally {if(alive.current) setBusy(false);}
  };
  const showDiff=async(entry,staged)=>{
    if(diff?.path===entry.path && diff.staged===staged) {setDiff(null);return;}
    setDiff({path:entry.path,staged,loading:true,text:``});
    try {
      const result=await gitCall(`diff`,{path:entry.path,staged,untracked:entry.kind===`untracked`});
      if(alive.current) setDiff({path:entry.path,staged,loading:false,text:result.text,truncated:result.truncated});
    } catch(failure) {if(alive.current) {setDiff(null);setError(failure);}}
  };
  const status=data.status;
  const staged=status?.entries?.filter(entry=>entry.staged)??[],unstaged=status?.entries?.filter(entry=>entry.unstaged)??[];
  const identity=author.name.trim()&&author.email.trim()?{name:author.name.trim(),email:author.email.trim()}:undefined;
  const row=(entry,isStaged)=>h(`div`,{key:`${isStaged?`s`:`u`}:${entry.path}`,'data-testid':`git-change`,'data-path':entry.path,'data-staged':String(isStaged)},
    h(`div`,{style:{...C.row,gap:`6px`}},
      h(`span`,{style:{color:KIND_COLOR[entry.kind]??`inherit`,fontFamily:`monospace`,width:`14px`},title:entry.kind},KIND_LETTER[entry.kind]??`?`),
      h(`code`,{style:{flex:`1 1 160px`,overflowWrap:`anywhere`}},entry.orig?`${entry.orig} → ${entry.path}`:entry.path),
      entry.path.endsWith(`/`)?null:h(Button,{label:diff?.path===entry.path&&diff.staged===isStaged?t.hideDiff:t.diff,onClick:()=>showDiff(entry,isStaged),testId:`git-diff-button`}),
      isStaged
        ?h(Button,{label:t.unstage,disabled:busy,onClick:()=>act(`unstage`,{paths:[entry.path]}),testId:`git-unstage`})
        :h(Button,{label:t.stage,disabled:busy,onClick:()=>act(`stage`,{paths:[entry.path]}),testId:`git-stage`}),
      isStaged?null:h(Button,{label:t.discard,disabled:busy,onClick:()=>{if(globalThis.confirm(t.confirmDiscard)) act(`discard`,{paths:[entry.path],confirm:true},()=>setDiff(null));},testId:`git-discard`})),
    diff?.path===entry.path && diff.staged===isStaged?(diff.loading?h(`div`,{style:C.muted},t.loading):h(DiffText,{text:diff.text,truncated:diff.truncated,t})):null);
  const body=!data.loaded?h(`div`,{style:C.muted},t.loading)
    :!status?.repository?h(`div`,{style:C.row},h(`span`,{style:C.muted},t.notRepo),h(Button,{label:t.gitInit,disabled:busy,onClick:()=>act(`init`),testId:`git-init`}))
    :h(React.Fragment,null,
      h(`div`,{style:C.row,'data-testid':`git-branch-bar`},
        h(`span`,{style:C.muted},t.branch),
        h(`select`,{style:C.input,value:status.branch.detached?``:status.branch.head??``,disabled:busy,'data-testid':`git-switch`,
          onChange:event=>event.target.value&&act(`switch`,{branch:event.target.value})},
          status.branch.detached?h(`option`,{value:``},`(detached)`):null,
          ...data.branches.filter(branch=>!branch.remote).map(branch=>h(`option`,{key:branch.name,value:branch.name},branch.name))),
        status.branch.upstream?h(`span`,{style:C.muted},`${status.branch.upstream} ↑${status.branch.ahead} ↓${status.branch.behind}`):null,
        h(`span`,{style:{flex:1}}),
        h(TextInput,{value:newBranch,onChange:setNewBranch,testId:`git-new-branch`,placeholder:t.newBranch}),
        h(Button,{label:t.createBranch,disabled:busy||!newBranch.trim(),onClick:()=>act(`switch`,{branch:newBranch.trim(),create:true},()=>setNewBranch(``)),testId:`git-create-branch`})),
      h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
        h(`div`,{style:C.row},h(`strong`,null,t.stagedChanges),
          staged.length?h(Button,{label:t.unstageAll,disabled:busy,onClick:()=>act(`unstage`,{paths:staged.map(entry=>entry.path)}),testId:`git-unstage-all`}):null),
        staged.length===0?h(`div`,{style:C.muted},t.nothingChanged):staged.map(entry=>row(entry,true)),
        h(`div`,{style:C.row},h(`strong`,null,t.changes),
          unstaged.length?h(Button,{label:t.stageAll,disabled:busy,onClick:()=>act(`stage`,{paths:unstaged.map(entry=>entry.path)}),testId:`git-stage-all`}):null),
        unstaged.length===0?h(`div`,{style:C.muted},t.nothingChanged):unstaged.map(entry=>row(entry,false))),
      h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
        h(`textarea`,{style:{...C.input,minHeight:`56px`,resize:`vertical`},value:message,placeholder:t.commitMessage,'data-testid':`git-message`,onChange:event=>setMessage(event.target.value)}),
        h(`details`,null,h(`summary`,{style:C.muted},t.author),
          h(`div`,{style:{...C.row,marginTop:`6px`}},
            h(TextInput,{value:author.name,onChange:value=>setAuthor(current=>({...current,name:value})),testId:`git-author-name`,placeholder:t.authorName}),
            h(TextInput,{value:author.email,onChange:value=>setAuthor(current=>({...current,email:value})),testId:`git-author-email`,placeholder:t.authorEmail}))),
        h(`div`,{style:C.row},
          h(`label`,{style:{...C.muted,display:`flex`,gap:`6px`,alignItems:`center`}},h(`input`,{type:`checkbox`,checked:amend,onChange:event=>setAmend(event.target.checked),'data-testid':`git-amend`}),t.amend),
          h(`span`,{style:{flex:1}}),
          h(Button,{label:t.commit,disabled:busy||!message.trim()||(!amend&&staged.length===0),testId:`git-commit`,
            onClick:()=>act(`commit`,{message,amend,...(identity?{identity}:{})},()=>{setMessage(``);setAmend(false);setDiff(null);})}))),
      data.log.length?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`4px`}},h(`strong`,null,t.recent),
        data.log.map(commit=>h(`div`,{key:commit.hash,style:{...C.row,gap:`8px`,fontSize:`13px`},'data-testid':`git-log-entry`},
          h(`code`,{style:C.muted},commit.short),h(`span`,{style:{flex:`1 1 200px`,overflowWrap:`anywhere`}},commit.subject),
          h(`span`,{style:C.muted},`${commit.author} · ${commit.date.slice(0,10)}`)))):null);
  return h(`div`,{style:{...C.section,gap:`10px`},'data-testid':`git-panel`},
    error?h(`div`,{style:C.error,role:`alert`,'data-testid':`git-error`},`${error.code?`${error.code}: `:``}${error.message}`):null,
    body);
}


// Files of a workspace: browse the host's directory, download a file, upload files into it. Bytes travel in
// bounded chunks over the plugin's RPC (the server confines every path to the workspace and the host program
// that writes an upload publishes the file only when it is complete), so a transfer can be cancelled at any time.
const CHUNK=512*1024;
const humanSize=bytes=>bytes<1024?`${bytes} B`:bytes<1048576?`${(bytes/1024).toFixed(1)} KB`:`${(bytes/1048576).toFixed(1)} MB`;
const relative=(base,name)=>base?`${base}/${name}`:name;
const cancellation=()=>Object.assign(new Error(`cancelled`),{code:`cancelled`});
const toBase64=blob=>new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(String(reader.result).split(`,`)[1]??``);
  reader.onerror=()=>reject(reader.error);
  reader.readAsDataURL(blob);
});
const fromBase64=text=>{const binary=atob(text),bytes=new Uint8Array(binary.length);for(let at=0;at<binary.length;at++) bytes[at]=binary.charCodeAt(at);return bytes;};

async function downloadFile(workspaceId,path,name,progress,cancelled) {
  const parts=[];let offset=0,version;
  for(;;) {
    if(cancelled()) throw cancellation();
    const window=await call(`file.download`,{workspace_id:workspaceId,path,offset,length:CHUNK,version});
    version=window.version;parts.push(fromBase64(window.data));offset+=window.length;progress(offset,window.size);
    if(window.eof) break;
  }
  const url=URL.createObjectURL(new Blob(parts,{type:`application/octet-stream`}));
  const link=document.createElement(`a`);
  link.href=url;link.download=name;document.body.appendChild(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}

async function uploadFile(workspaceId,directory,file,progress,cancelled,confirmReplace) {
  const request=overwrite=>call(`file.upload.begin`,{workspace_id:workspaceId,path:directory,name:file.name,size:file.size,overwrite});
  let begun;
  try {begun=await request(false);}
  catch(failure) {if(failure.code===`file-exists` && confirmReplace(file.name)) begun=await request(true);else throw failure;}
  try {
    for(let offset=0;offset<file.size;offset+=begun.chunk_bytes) {
      if(cancelled()) throw cancellation();
      const blob=file.slice(offset,offset+begun.chunk_bytes);
      await call(`file.upload.chunk`,{upload_id:begun.upload_id,offset,data:await toBase64(blob)});
      progress(offset+blob.size,file.size);
    }
    if(cancelled()) throw cancellation();
    await call(`file.upload.commit`,{upload_id:begun.upload_id});
  } catch(failure) {
    call(`file.upload.abort`,{upload_id:begun.upload_id}).catch(()=>{});
    throw failure;
  }
}

function FilesPanel({t,workspace}) {
  const id=workspace.workspace_id;
  const [path,setPath]=useState(``);
  const [listing,setListing]=useState(null);
  const [error,setError]=useState(null);
  const [jobs,setJobs]=useState([]);
  const alive=useRef(true),cancels=useRef(new Map()),counter=useRef(0),picker=useRef(null),current=useRef(path);
  current.current=path;
  const load=useCallback(async()=>{
    const at=current.current;
    try {
      const result=await call(`file.list`,{workspace_id:id,path:at});
      if(alive.current && current.current===at) {setListing(result);setError(null);}
    } catch(failure) {if(alive.current && current.current===at) {setError(failure);setListing(null);}}
  },[id]);
  useEffect(()=>{
    alive.current=true;setListing(null);load();
    const timer=setInterval(load,5000);
    return ()=>{alive.current=false;clearInterval(timer);};
  },[load,path]);
  const patch=(key,change)=>setJobs(list=>list.map(job=>job.key===key?{...job,...change}:job));
  const start=async(kind,name,work)=>{
    const key=++counter.current;
    cancels.current.set(key,false);
    setJobs(list=>[...list,{key,kind,name,done:0,total:0,state:`running`}]);
    try {
      await work(key,(done,total)=>alive.current&&patch(key,{done,total}),()=>cancels.current.get(key)===true);
      if(alive.current) patch(key,{state:`done`});
    } catch(failure) {
      if(alive.current) patch(key,failure.code===`cancelled`?{state:`cancelled`}:{state:`failed`,error:`${failure.code?`${failure.code}: `:``}${failure.message}`});
    } finally {cancels.current.delete(key);}
  };
  const onFiles=async event=>{
    const files=Array.from(event.target.files??[]);
    event.target.value=``;
    const directory=path;
    for(const file of files) await start(`upload`,file.name,(key,progress,cancelled)=>uploadFile(id,directory,file,progress,cancelled,name=>globalThis.confirm(t.confirmReplace(name))));
    if(alive.current) load();
  };
  const entries=listing?.entries??[];
  const segments=path?path.split(`/`):[];
  const job=entry=>h(`div`,{key:entry.key,style:{...C.row,gap:`8px`,fontSize:`13px`},'data-testid':`file-job`,'data-name':entry.name,'data-state':entry.state},
    h(`span`,null,`${entry.kind===`upload`?t.uploading:t.downloading}: ${entry.name}`),
    entry.state===`running`?h(`span`,{style:C.muted},entry.total?`${Math.floor(entry.done*100/entry.total)}% (${humanSize(entry.done)} / ${humanSize(entry.total)})`:`…`)
      :h(`span`,{style:entry.state===`failed`?C.error:C.muted},entry.state===`done`?t.done:entry.state===`cancelled`?t.cancelled:`${t.failed}: ${entry.error}`),
    entry.state===`running`?h(Button,{label:t.cancel,onClick:()=>cancels.current.set(entry.key,true),testId:`file-job-cancel`}):null);
  return h(`div`,{style:{...C.section,gap:`8px`},'data-testid':`files-panel`},
    error?h(`div`,{style:C.error,role:`alert`,'data-testid':`files-error`},`${error.code?`${error.code}: `:``}${error.message}`):null,
    h(`div`,{style:C.row},
      h(Button,{label:t.up,disabled:!path,onClick:()=>setPath(segments.slice(0,-1).join(`/`)),testId:`file-up`}),
      h(`code`,{'data-testid':`file-path`,style:{flex:`1 1 120px`,overflowWrap:`anywhere`}},`/${path}`),
      h(`input`,{type:`file`,multiple:true,ref:picker,onChange:onFiles,'data-testid':`file-upload`,style:{display:`none`}}),
      h(Button,{label:t.upload,onClick:()=>picker.current?.click(),testId:`file-upload-button`})),
    listing===null&&!error?h(`div`,{style:C.muted},t.loading):null,
    listing&&entries.length===0?h(`div`,{style:C.muted},t.emptyFolder):null,
    ...entries.map(entry=>h(`div`,{key:entry.name,style:{...C.row,gap:`8px`},'data-testid':`file-entry`,'data-name':entry.name,'data-type':entry.type},
      entry.type===`directory`?h(`button`,{style:{...C.button,border:`none`,padding:`2px 0`,textDecoration:`underline`},onClick:()=>setPath(relative(path,entry.name)),'data-testid':`file-open`},`${entry.name}/`)
        :h(`span`,{style:{flex:`1 1 160px`,overflowWrap:`anywhere`,...(entry.type===`other`?{color:`var(--dsw-alias-label-tertiary, rgba(128,128,128,.9))`}:{})},title:entry.type===`other`?t.linkOut:undefined},entry.name),
      entry.type===`file`?h(`span`,{style:C.muted},humanSize(entry.size??0)):null,
      entry.type===`file`?h(Button,{label:t.download,onClick:()=>start(`download`,entry.name,(key,progress,cancelled)=>downloadFile(id,relative(path,entry.name),entry.name,progress,cancelled)),testId:`file-download`}):null)),
    listing?.truncated?h(`div`,{style:C.muted},t.listTruncated):null,
    ...jobs.map(job));
}

function WorkspaceRow({t,workspace,hostName,run,busy,onDone}) {
  const [showGit,setShowGit]=useState(false);
  const [showFiles,setShowFiles]=useState(false);
  const state=workspace.connection?.state??`disconnected`,code=workspace.connection?.code;
  const key=name=>`${name}:${workspace.workspace_id}`;
  const hint=t.hint[code]??(state===`suspended`?t.hint.suspended:null);
  return h(`div`,{style:{...C.section,gap:`6px`},'data-testid':`workspace`,'data-workspace':workspace.name},
    h(`div`,{style:C.row},
      h(`strong`,null,workspace.name),h(Badge,{state,label:`${t.state[state]??state}${code?` (${code})`:``}`}),
      h(`span`,{style:C.muted},`${hostName??workspace.host_id}:${workspace.remote_root}`),
      h(`span`,{style:{flex:1}}),
      h(Button,{label:t.files,disabled:state!==`connected`,onClick:()=>setShowFiles(current=>!current),testId:`files-toggle`}),
      h(Button,{label:t.git,disabled:state!==`connected`,onClick:()=>setShowGit(current=>!current),testId:`git-toggle`}),
      h(Button,{label:t.reconnect,disabled:busy===key(`reconnect`)||state===`connecting`,onClick:()=>run(key(`reconnect`),async()=>{await call(`workspace.reconnect`,{workspace_id:workspace.workspace_id});await onDone();}),testId:`workspace-reconnect`}),
      h(Button,{label:t.remove,disabled:busy===key(`remove`),onClick:()=>{if(globalThis.confirm(t.confirmRemoveWorkspace)) run(key(`remove`),async()=>{await call(`workspace.remove`,{workspace_id:workspace.workspace_id});await onDone();});},testId:`workspace-remove`})),
    hint?h(`div`,{style:C.muted},hint):null,
    showFiles&&state===`connected`?h(FilesPanel,{t,workspace}):null,
    showGit&&state===`connected`?h(GitPanel,{t,workspace}):null);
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
  const [data,setData]=useState({hosts:[],workspaces:[],profiles:[],loaded:false});
  const [error,setError]=useState(null);
  const [busy,setBusy]=useState(null);
  const alive=useRef(true);
  const load=useCallback(async()=>{
    try {
      const [hosts,workspaces,profiles]=await Promise.all([call(`host.list`),call(`workspace.list`),call(`profile.list`)]);
      if(alive.current) setData({hosts,workspaces,profiles,loaded:true});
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
        data.hosts.map(host=>h(HostRow,{key:host.host_id,t,host,workspaces:data.workspaces,profiles:data.profiles,run,busy,onDone:load})),
      h(RegisterHost,{t,run,busy,onDone:load})),
    h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`10px`}},
      h(`strong`,null,t.profiles),h(`span`,{style:C.muted},t.profilesHint),
      h(ProfileDocuments,{t,run,busy,onDone:load}),
      data.loaded&&data.profiles.length===0?h(`div`,{style:C.muted},t.noProfiles):data.profiles.map(profile=>h(ProfileRow,{key:profile.profile_id,t,profile,hostNames:hostName,run,busy,onDone:load})),
      h(NewProfile,{t,run,busy,onDone:load})),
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
