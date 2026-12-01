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
    files:`Files`,upload:`Upload`,download:`Download`,uploading:`Uploading`,downloading:`Downloading`,emptyFolder:`This folder is empty.`,done:`done`,failed:`failed`,cancelled:`cancelled`,
    confirmReplace:name=>`"${name}" already exists here. Replace it?`,notAvailable:`not available`,linkOut:`A link that leads outside the workspace`,listTruncated:`Showing the first 2000 entries`,
    profiles:`Profiles`,profilesHint:`Environment variables and credentials that the Claude Code and Codex processes on a host receive. Values of credentials are stored in dsh's credential store and never shown again.`,noProfiles:`No profiles yet.`,
    newProfile:`New profile`,profileName:`Profile name`,profileContent:`Content (JSON)`,save:`Save`,edit:`Edit`,usedBy:`Used by`,noHostUses:`no host`,profileOf:`Profile`,noProfile:`(none)`,version:`version`,
    credentials:`Credentials`,credentialValue:`Value`,setValue:`Set value`,clearValue:`Clear`,isSet:`set`,notSet:`not set`,noCredentials:`This profile references no credentials.`,confirmRemoveProfile:`Remove this profile?`,
    exportProfiles:`Export`,importProfiles:`Import…`,importPlan:`This import would:`,importApply:`Apply`,importCreate:`create`,importUpdate:`add a version to`,importUnchanged:`leave unchanged`,importNothing:`Nothing to apply.`,
    pickHost:`Choose a host`,noReadyHost:`Register a host first; only ready hosts can hold workspaces.`,loading:`Loading…`,openDirectory:`Open directory`,moreActions:`More actions`,dismiss:`Dismiss`,hiddenFiles:`Hidden files`,filterByName:`Filter by name`,noMatches:`No matches.`,clearFinished:`Clear finished`,goHosts:`Go to Hosts`,
    gettingStarted:`Getting started`,step1:`Register a machine`,step1Hint:`Add a machine you can reach with ssh. Agent Studio uploads a small helper to it and checks it.`,step2:`Open a directory on it`,step2Hint:`Choose a project directory; it becomes a workspace.`,
    step3:`Start a session`,step3Hint:`In the sidebar, hover the workspace and press New Session. Files, terminal and agents then work on that machine.`,
    opened:name=>`"${name}" is open. Start a session in it from the sidebar: hover the workspace, then New Session.`,
    allHosts:`All hosts`,searchWorkspaces:`Search workspaces`,openHere:`Open directory here`,setCredentials:`Set credentials`,
    profileNeeds:(profile,count)=>`Profile "${profile}" needs ${count} credential${count===1?``:`s`} that ${count===1?`is`:`are`} not set, so Claude Code and Codex will not start on this host.`,
    profilesApply:`Changes apply to sessions started afterwards.`,tokenNote:`A model running inside Claude Code or Codex can read these tokens. Use tokens made for this purpose that you can revoke and that have a spending limit, never a personal master token.`,
    pickByTag:`Pick a host by tag`,pickHelp:`Among ready hosts with the tag, the one with the most free cores and memory.`,pickRanked:`Ranked by free resources`,pickChosen:`best`,pickNone:`No ready host has this tag.`,pickUse:`Use`,pickSkipped:`Not considered`,
    cores:count=>`${count} cores`,loadOne:value=>`load ${value}`,memoryFree:text=>`${text} memory free`,diskFree:text=>`${text} disk free`,
    hostMode:`not isolated`,hostModeHelp:`Runs directly on the host, with that machine's user and permissions.`,
    externalWrites:`Changes made by other programs on the host (a terminal, git, another editor) skip the version check of saved files and appear here within a few seconds.`,
    jsonInvalid:`Not valid JSON:`,startFrom:`Start from`,templateClaude:`Claude Code`,templateCodex:`Codex`,templateBoth:`Both`,templateGit:`Git push and pull`,
    nameRule:`Lower-case letters, digits and hyphens.`,tagsHelp:`Lower-case words, for example gpu, linux.`,
    errors:{network:`Cannot reach the dsh server. The page keeps trying.`,'http-401':`You are not signed in to dsh. Reload the page.`,'http-403':`You are not signed in to dsh. Reload the page.`,unauthorized:`You are not signed in to dsh. Reload the page.`,
      'host-has-workspaces':`This host still has workspaces. Remove them first.`,'host-name-taken':`A host with this name already exists.`,'invalid-host-name':`Host names use lower-case letters, digits and hyphens, up to 63 characters.`,'invalid-ssh-alias':`The SSH alias may only contain letters, digits and _ . @ -`,
      'invalid-host-tag':`Tags use lower-case letters, digits and - _ . :, up to 32 characters.`,'host-not-ready':`The host is not ready. Refresh it, or fix the problem shown on its card.`,
      'workspace-already-exists':`This directory is already a workspace on this host.`,'invalid-workspace-name':`A workspace name is 1 to 100 characters without control characters.`,'not-a-directory':`That path is not a directory on the host.`,'permission-denied':`The host user is not allowed to open that path.`,
      'profile-exists':`A profile with this name already exists.`,'duplicate-profile-name':`A profile with this name already exists.`,'profile-in-use':`A host still uses this profile. Give that host another profile, or none, first.`,
      'invalid-profile-variable':`That variable name is not allowed in a profile, because it would change how programs behave on the host.`,'secret-in-plain-value':`That value looks like a secret. Put secrets under "credentials" as a reference, not in a plain variable.`,
      'invalid-credential-ref':`Credential names start with AGENT_STUDIO_ and use capital letters, digits and _.`,'invalid-profile':`The profile content is not valid.`,'unsupported-document':`This file is not an Agent Studio profiles document.`,'invalid-document':`This file is not an Agent Studio profiles document.`,
      'file-exists':`A file with this name already exists here.`,'file-changed':`The file changed while it was being transferred. Try again.`,'file-too-large':`The file is too large for a transfer from the browser.`,'outside-workspace':`That path leaves the workspace.`,
      'not-a-repository':`This directory is not a Git repository.`,'git-unavailable':`Git is not installed on the host.`,'git-timeout':`Git took too long and was stopped.`,
      'git-unsafe-config':`This repository's Git configuration could run programs (filters, includes, merge drivers), so Agent Studio will not operate on it.`,'invalid-git-ref':`That is not a valid branch name.`,'channel-disconnected':`The connection to the host dropped. Reconnect the workspace.`},
    sumHosts:(ready,total)=>`${ready} of ${total} hosts ready`,sumWorkspaces:(connected,total)=>`${connected} of ${total} workspaces connected`,sumAttention:count=>`${count} need${count===1?`s`:``} attention`,
    registerHint:`Register a machine your dsh server can reach with ssh <alias>. Agent Studio uploads a small helper to it and verifies the result.`,aliasHelp:`A Host entry in ~/.ssh/config on the dsh server`,noTags:`no tags`,
    hostErrorNext:`Fix the cause on that machine, then press Refresh. Remove it if you no longer need it.`,
    explain:{default:`This host could not be prepared.`,'node-missing':`Node.js was not found on the host. Install Node.js 22 or newer there, or give its path under Advanced when registering.`,'host-node-too-old':`The Node.js on the host is older than 22.`,'npm-missing':`npm was not found on the host, so the helper could not be installed there.`,
      'ssh-connect-failed':`The dsh server could not open an SSH connection to this alias.`,'ssh-unreachable':`The dsh server could not reach this machine (connection refused or timed out, or the name did not resolve). Check that it is on and that the alias in ~/.ssh/config points to the right address.`,
      'ssh-auth-failed':`The machine refused the login for this alias. The dsh server's user needs a key that works without a password prompt: "ssh <alias>" must succeed there.`,'ssh-host-key-failed':`The machine's host key is unknown or has changed. Make sure it is the right machine, then fix ~/.ssh/known_hosts on the dsh server.`,'ssh-timeout':`The SSH connection timed out.`,'permission-denied':`The host refused the SSH login for this alias.`,
      'host-identity-changed':`The machine behind this alias is not the one that was registered.`,'helper-digest-mismatch':`The helper on the host is not the expected version.`,'helper-upload-failed':`The helper could not be uploaded to the host.`},
    
    state:{ready:`ready`,registering:`registering`,failed:`failed`,connected:`connected`,connecting:`connecting`,suspended:`suspended`,disconnected:`disconnected`},
    hint:{suspended:`Closed: sessions in it fail instead of touching any other machine. Press Reconnect once the host can be reached again.`,'host-identity-changed':`The machine behind this alias changed. Check it is the right host, then Reconnect to accept it.`}},
  zh:{panel:`主机`,title:`主机与工作区`,hosts:`主机`,workspaces:`工作区`,noHosts:`还没有主机。注册一台可以 SSH 访问的机器。`,noWorkspaces:`还没有工作区。把就绪主机上的一个目录打开为工作区。`,
    registerHost:`注册主机`,name:`名称`,alias:`SSH 别名`,tags:`标签（逗号分隔）`,advanced:`高级`,nodePath:`主机上的 Node 路径`,claudePath:`主机上的 Claude Code 路径（可选）`,codexPath:`主机上的 Codex 路径（可选）`,installRoot:`helper 安装目录`,register:`注册`,registering:`正在注册（上传并校验 helper）…`,
    refresh:`刷新`,remove:`移除`,saveTags:`保存标签`,editTags:`编辑标签`,cancel:`取消`,
    addWorkspace:`把目录打开为工作区`,host:`主机`,root:`主机上的目录（绝对路径）`,workspaceName:`工作区名称`,open:`打开`,opening:`正在打开…`,
    reconnect:`重新连接`,confirmRemoveHost:`移除这台主机？`,confirmRemoveWorkspace:`移除这个工作区？其中的会话将不可用；主机上的文件不受影响。`,
    browse:`浏览…`,up:`上一级`,home:`主目录`,showHidden:`显示隐藏目录`,useDirectory:`使用这个目录`,close:`关闭`,noSubdirectories:`没有子目录`,truncated:`只显示前 500 个目录`,
    git:`Git`,gitInit:`在这里初始化仓库`,notRepo:`这个目录不是 Git 仓库。`,stage:`暂存`,unstage:`取消暂存`,discard:`丢弃`,diff:`差异`,hideDiff:`收起差异`,stageAll:`全部暂存`,unstageAll:`全部取消暂存`,
    stagedChanges:`已暂存的改动`,changes:`改动`,commitMessage:`提交说明`,commit:`提交`,amend:`修订上一次提交`,author:`作者（仅当主机上没有配置时）`,authorName:`姓名`,authorEmail:`邮箱`,
    newBranch:`新分支名称`,createBranch:`创建分支`,branch:`分支`,recent:`最近的提交`,nothingChanged:`没有改动。`,confirmDiscard:`丢弃对这个路径的改动？无法撤销。`,diffTruncated:`差异被截断。`,
    files:`文件`,upload:`上传`,download:`下载`,uploading:`正在上传`,downloading:`正在下载`,emptyFolder:`这个文件夹是空的。`,done:`完成`,failed:`失败`,cancelled:`已取消`,
    confirmReplace:name=>`这里已经有“${name}”。要替换它吗？`,notAvailable:`不可用`,linkOut:`指向工作区之外的链接`,listTruncated:`只显示前 2000 项`,
    profiles:`档案`,profilesHint:`主机上 Claude Code 与 Codex 进程获得的环境变量与凭据。凭据的值存放在 dsh 的凭据库里，之后不会再显示。`,noProfiles:`还没有档案。`,
    newProfile:`新建档案`,profileName:`档案名称`,profileContent:`内容（JSON）`,save:`保存`,edit:`编辑`,usedBy:`使用它的主机`,noHostUses:`没有主机`,profileOf:`档案`,noProfile:`（无）`,version:`版本`,
    credentials:`凭据`,credentialValue:`值`,setValue:`设置`,clearValue:`清除`,isSet:`已设置`,notSet:`未设置`,noCredentials:`这个档案没有引用凭据。`,confirmRemoveProfile:`移除这个档案？`,
    exportProfiles:`导出`,importProfiles:`导入…`,importPlan:`这次导入将会：`,importApply:`应用`,importCreate:`新建`,importUpdate:`新增一个版本：`,importUnchanged:`保持不变`,importNothing:`没有需要应用的内容。`,
    pickHost:`选择主机`,noReadyHost:`请先注册主机；只有就绪的主机可以放工作区。`,loading:`加载中…`,openDirectory:`打开目录`,moreActions:`更多操作`,dismiss:`关闭`,hiddenFiles:`隐藏文件`,filterByName:`按名称筛选`,noMatches:`没有匹配项。`,clearFinished:`清除已结束的`,goHosts:`前往主机`,
    gettingStarted:`开始使用`,step1:`注册一台机器`,step1Hint:`添加一台可以用 ssh 访问的机器。Agent Studio 会向它上传一个小型 helper 并校验。`,step2:`在它上面打开一个目录`,step2Hint:`选一个项目目录，它会成为工作区。`,
    step3:`开一个会话`,step3Hint:`在侧栏里把鼠标移到工作区上，点“新会话”。之后文件、终端和 Agent 都在那台机器上工作。`,
    opened:name=>`“${name}”已打开。在侧栏里把鼠标移到这个工作区上，点“新会话”即可在其中开会话。`,
    allHosts:`全部主机`,searchWorkspaces:`搜索工作区`,openHere:`在这台主机上打开目录`,setCredentials:`设置凭据`,
    profileNeeds:(profile,count)=>`档案“${profile}”有 ${count} 个凭据还没有设置，所以这台主机上的 Claude Code 与 Codex 不会启动。`,
    profilesApply:`改动只对之后启动的会话生效。`,tokenNote:`运行在 Claude Code 或 Codex 里的模型可以读到这些令牌。请使用专门签发、可随时吊销且有额度上限的令牌，不要用个人主令牌。`,
    pickByTag:`按标签选主机`,pickHelp:`在带这个标签的就绪主机里，选空闲核数和内存最多的一台。`,pickRanked:`按空闲资源排序`,pickChosen:`最优`,pickNone:`没有带这个标签的就绪主机。`,pickUse:`使用`,pickSkipped:`未参与比较`,
    cores:count=>`${count} 核`,loadOne:value=>`负载 ${value}`,memoryFree:text=>`内存空闲 ${text}`,diskFree:text=>`磁盘空闲 ${text}`,
    hostMode:`不隔离`,hostModeHelp:`直接在主机上运行，使用那台机器的用户与权限。`,
    externalWrites:`主机上其他程序（终端、git、别的编辑器）直接做的改动不经过已保存文件的版本检查，几秒内会显示在这里。`,
    jsonInvalid:`不是有效的 JSON：`,startFrom:`从模板开始`,templateClaude:`Claude Code`,templateCodex:`Codex`,templateBoth:`两者`,templateGit:`Git 推送与拉取`,
    nameRule:`小写字母、数字和连字符。`,tagsHelp:`小写单词，例如 gpu、linux。`,
    errors:{network:`连不上 dsh 服务。页面会继续重试。`,'http-401':`你还没有登录 dsh。请刷新页面。`,'http-403':`你还没有登录 dsh。请刷新页面。`,unauthorized:`你还没有登录 dsh。请刷新页面。`,
      'host-has-workspaces':`这台主机上还有工作区，请先移除它们。`,'host-name-taken':`已经有同名的主机。`,'invalid-host-name':`主机名只能用小写字母、数字和连字符，最长 63 个字符。`,'invalid-ssh-alias':`SSH 别名只能包含字母、数字和 _ . @ -`,
      'invalid-host-tag':`标签只能用小写字母、数字和 - _ . :，最长 32 个字符。`,'host-not-ready':`主机还没有就绪。请刷新它，或先处理它卡片上显示的问题。`,
      'workspace-already-exists':`这个目录已经是这台主机上的工作区。`,'invalid-workspace-name':`工作区名称为 1 到 100 个字符，不能含控制字符。`,'not-a-directory':`这个路径在主机上不是目录。`,'permission-denied':`主机用户没有权限打开这个路径。`,
      'profile-exists':`已经有同名的档案。`,'duplicate-profile-name':`已经有同名的档案。`,'profile-in-use':`还有主机在使用这个档案。请先给那台主机换一个档案，或者不使用档案。`,
      'invalid-profile-variable':`档案里不允许这个变量名，因为它会改变主机上程序的行为。`,'secret-in-plain-value':`这个值看起来是密钥。请把密钥写在“credentials”里作为引用，不要放进普通变量。`,
      'invalid-credential-ref':`凭据名必须以 AGENT_STUDIO_ 开头，只用大写字母、数字和 _。`,'invalid-profile':`档案内容无效。`,'unsupported-document':`这个文件不是 Agent Studio 的档案文件。`,'invalid-document':`这个文件不是 Agent Studio 的档案文件。`,
      'file-exists':`这里已经有同名文件。`,'file-changed':`传输过程中文件发生了变化，请重试。`,'file-too-large':`文件太大，不能从浏览器传输。`,'outside-workspace':`这个路径超出了工作区。`,
      'not-a-repository':`这个目录不是 Git 仓库。`,'git-unavailable':`主机上没有安装 Git。`,'git-timeout':`Git 耗时太长，已被停止。`,
      'git-unsafe-config':`这个仓库的 Git 配置可能运行程序（过滤器、include、合并驱动），所以 Agent Studio 不会操作它。`,'invalid-git-ref':`这不是有效的分支名。`,'channel-disconnected':`与主机的连接断开了，请重新连接这个工作区。`},
    sumHosts:(ready,total)=>`${total} 台主机，${ready} 台就绪`,sumWorkspaces:(connected,total)=>`${total} 个工作区，${connected} 个已连接`,sumAttention:count=>`${count} 项需要处理`,
    registerHint:`注册一台 dsh 服务器能用 ssh <别名> 连上的机器。Agent Studio 会向它上传一个小型 helper 并校验结果。`,aliasHelp:`dsh 服务器上 ~/.ssh/config 里的 Host 条目`,noTags:`无标签`,
    hostErrorNext:`先在那台机器上排除原因，再点“刷新”。不再需要的话可以移除它。`,
    explain:{default:`这台主机没能准备好。`,'node-missing':`主机上找不到 Node.js。请在那里安装 Node.js 22 或更新版本，或注册时在“高级”里填写它的路径。`,'host-node-too-old':`主机上的 Node.js 低于 22。`,'npm-missing':`主机上找不到 npm，所以没能在那里安装 helper。`,
      'ssh-connect-failed':`dsh 服务器无法用这个别名建立 SSH 连接。`,'ssh-unreachable':`dsh 服务器连不上这台机器（连接被拒绝或超时，或者名字解析不了）。请确认它已开机，并且 ~/.ssh/config 里的别名指向正确的地址。`,
      'ssh-auth-failed':`这台机器拒绝了这个别名的登录。dsh 服务器所在的用户需要一把无需输入密码就能登录的密钥：在那里执行“ssh <别名>”必须成功。`,'ssh-host-key-failed':`这台机器的主机密钥未知或已变化。请确认它就是要连的那台，然后修正 dsh 服务器上的 ~/.ssh/known_hosts。`,'ssh-timeout':`SSH 连接超时。`,'permission-denied':`主机拒绝了这个别名的 SSH 登录。`,
      'host-identity-changed':`这个别名背后的机器不是当初注册的那一台。`,'helper-digest-mismatch':`主机上的 helper 不是预期的版本。`,'helper-upload-failed':`helper 没能上传到主机。`},
    
    state:{ready:`就绪`,registering:`注册中`,failed:`失败`,connected:`已连接`,connecting:`连接中`,suspended:`已挂起`,disconnected:`未连接`},
    hint:{suspended:`已关闭：其中的会话会直接失败，不会碰到任何其他机器。主机恢复可达后点“重新连接”。`,'host-identity-changed':`这个别名背后的机器变了。确认是正确的主机后点“重新连接”接受。`}},
};
const dictionary=()=>/^zh/i.test(globalThis.navigator?.language??``)?TEXT.zh:TEXT.en;

// One authenticated call. The server answers {result:{ok,value|error}} for every outcome.
async function call(method,payload={}) {
  const reply=await fetch(`/agent-studio-rpc/${method}`,{method:`POST`,headers:{'content-type':`application/json`},
    body:JSON.stringify({type:`client-request`,rpcId:globalThis.crypto.randomUUID(),method,payload})}).catch(()=>{throw Object.assign(new Error(`the dsh server did not answer`),{code:`network`});});
  if(!reply.ok) throw Object.assign(new Error(`HTTP ${reply.status}`),{code:`http-${reply.status}`});
  const envelope=await reply.json();
  if(!envelope.result?.ok) throw Object.assign(new Error(envelope.result?.error?.message??`request failed`),{code:String(envelope.result?.error?.code??`error`).replace(/^agent-studio\//,``)});
  return envelope.result.value;
}
const parseTags=text=>text.split(`,`).map(tag=>tag.trim().toLowerCase()).filter(Boolean);

// ---------------------------------------------------------------------------------------------------- look
// Styles are a stylesheet rather than inline objects so hovers, focus rings and the narrow layout can exist. Every colour comes
// from dsh's own theme variables (with neutral fallbacks), so the panel follows light and dark. The narrow layout is a
// container query: it reacts to the width of the panel, not of the window (dsh's sidebar takes part of it).
const CSS=`
.as-page{--as-border:var(--dsw-alias-border-l2,rgba(128,128,128,.3));--as-soft:var(--dsw-alias-border-l1,rgba(128,128,128,.16));--as-muted:var(--dsw-alias-label-tertiary,rgba(128,128,128,.9));--as-text2:var(--dsw-alias-label-secondary,rgba(128,128,128,1));
  --as-hover:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));--as-accent:var(--dsw-alias-state-business-primary,#3b82c4);--as-danger:var(--dsw-alias-state-error-primary,#d6453d);--as-ok:var(--dsw-alias-state-success-primary,#2e9d57);
  --as-warn:var(--dsw-alias-state-warn-primary,#d19a1e);--as-on-accent:var(--dsw-alias-label-primary-foreground,#fff);--as-layer:var(--dsw-alias-bg-layer-1,transparent);--as-radius:var(--dsw-radius-md,8px);--as-mono:var(--dsw-font-mono,ui-monospace,monospace);
  container-type:inline-size;box-sizing:border-box;width:100%;height:100%;overflow-y:auto;padding:var(--dsh-frame-top-clearance,48px) 0 48px;font-size:14px}
.as-wrap{max-width:1008px;padding:0 24px;margin:0 auto;display:flex;flex-direction:column;gap:16px;min-width:0}
.as-wrap *{box-sizing:border-box}
.as-h1{margin:0;font-size:20px;font-weight:600}
.as-top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:space-between}
.as-summary{display:flex;gap:8px;flex-wrap:wrap}
.as-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;border:1px solid var(--as-border);font-size:12px;background:transparent;color:inherit;font-family:inherit}
button.as-pill{cursor:pointer}button.as-pill:hover{background:var(--as-hover)}
.as-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--as-muted)}
.as-dot[data-tone=ok]{background:var(--as-ok)}.as-dot[data-tone=warn]{background:var(--as-warn)}.as-dot[data-tone=bad]{background:var(--as-danger)}
.as-tabs{display:flex;gap:2px;border-bottom:1px solid var(--as-border);overflow-x:auto}
.as-tab{display:inline-flex;gap:6px;align-items:center;background:none;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;padding:9px 14px;font:inherit;cursor:pointer;color:var(--as-text2);white-space:nowrap}
.as-tab:hover{color:inherit}.as-tab[aria-selected=true]{color:inherit;border-bottom-color:var(--as-accent);font-weight:600}
.as-tab:focus-visible{outline:2px solid var(--as-accent);outline-offset:-2px;border-radius:6px}
.as-count{font-size:12px;color:var(--as-muted);font-weight:400}
.as-section{display:flex;flex-direction:column;gap:12px;min-width:0}
.as-section-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.as-section-head h3{margin:0;font-size:16px;font-weight:600}
.as-grow{flex:1 1 auto;min-width:0}
.as-card{border:1px solid var(--as-border);border-radius:var(--as-radius);background:var(--as-layer);padding:14px 16px;display:flex;flex-direction:column;gap:10px;min-width:0}
.as-card[data-tone=bad]{border-left:3px solid var(--as-danger)}
.as-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.as-title{font-weight:600;overflow-wrap:anywhere}
.as-muted{color:var(--as-muted);font-size:12px}
.as-sub{color:var(--as-muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.as-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.as-mono{font-family:var(--as-mono);font-size:12px;overflow-wrap:anywhere}
.as-btn{font:inherit;font-size:13px;padding:5px 12px;border-radius:6px;border:1px solid var(--as-border);background:transparent;color:inherit;cursor:pointer;line-height:1.35;white-space:nowrap}
.as-btn:hover:not(:disabled){background:var(--as-hover)}
.as-btn:focus-visible,.as-menu-item:focus-visible,.as-input:focus-visible{outline:2px solid var(--as-accent);outline-offset:1px}
.as-btn:disabled{opacity:.5;cursor:default}
.as-btn-primary{background:var(--as-accent);border-color:var(--as-accent);color:var(--as-on-accent)}
.as-btn-primary:hover:not(:disabled){background:var(--as-accent);filter:brightness(1.1)}
.as-btn-danger{color:var(--as-danger);border-color:color-mix(in srgb,var(--as-danger) 45%,transparent)}
.as-btn-ghost{border-color:transparent}
.as-btn-small{padding:2px 9px;font-size:12px}
.as-btn[aria-pressed=true]{background:var(--as-hover);border-color:var(--as-accent)}
.as-seg{display:inline-flex}.as-seg .as-btn{border-radius:0}.as-seg .as-btn:first-child{border-radius:6px 0 0 6px}.as-seg .as-btn:last-child{border-radius:0 6px 6px 0;margin-left:-1px}
.as-input{font:inherit;font-size:13px;padding:6px 8px;border-radius:6px;border:1px solid var(--as-border);background:transparent;color:inherit;min-width:0;width:100%}
select.as-input{width:auto;max-width:100%}
textarea.as-input{resize:vertical}
.as-field{display:flex;flex-direction:column;gap:4px;min-width:0}.as-field>span{font-size:12px;color:var(--as-muted)}
.as-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px 12px;align-items:end}
.as-wide{grid-column:1/-1}
.as-chip{padding:1px 9px;border-radius:999px;border:1px solid var(--as-border);font-size:12px;white-space:nowrap}
.as-chip[data-tone=ok]{color:var(--as-ok);border-color:color-mix(in srgb,var(--as-ok) 45%,transparent)}
.as-chip[data-tone=warn]{color:var(--as-warn);border-color:color-mix(in srgb,var(--as-warn) 45%,transparent)}
.as-chips{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.as-menu{position:relative}
.as-menu-list{position:absolute;right:0;top:100%;margin-top:4px;min-width:170px;background:var(--dsw-alias-bg-layer-2,Canvas);color:inherit;border:1px solid var(--as-border);border-radius:8px;padding:4px;box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.25));z-index:30;display:flex;flex-direction:column}
.as-menu-item{font:inherit;font-size:13px;text-align:left;border:0;background:none;color:inherit;padding:7px 10px;border-radius:6px;cursor:pointer}
.as-menu-item:hover:not(:disabled){background:var(--as-hover)}.as-menu-item.as-danger{color:var(--as-danger)}
.as-scroll{max-height:340px;overflow:auto;border:1px solid var(--as-soft);border-radius:6px}
.as-list-row{display:flex;align-items:center;gap:8px;padding:3px 8px;min-height:34px;min-width:0}
.as-list-row+.as-list-row{border-top:1px solid var(--as-soft)}.as-list-row:hover{background:var(--as-hover)}
.as-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-kind{width:16px;text-align:center;font-family:var(--as-mono);font-size:12px;flex:none}
.as-linkbtn{font:inherit;color:var(--as-accent);background:none;border:0;padding:0;cursor:pointer;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.as-linkbtn:hover{text-decoration:underline}
.as-sticky{position:sticky;bottom:0;background:var(--dsw-alias-bg-layer-1,Canvas);padding-top:8px}
.as-banner{display:flex;gap:10px;align-items:flex-start;border:1px solid color-mix(in srgb,var(--as-danger) 50%,transparent);border-left:3px solid var(--as-danger);border-radius:var(--as-radius);padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere}
.as-note{border-radius:6px;padding:8px 10px;background:var(--as-hover);font-size:13px;overflow-wrap:anywhere}
.as-note[data-tone=bad]{border-left:3px solid var(--as-danger)}.as-note[data-tone=warn]{border-left:3px solid var(--as-warn)}
.as-cred{display:grid;grid-template-columns:minmax(0,1.5fr) 64px minmax(130px,1fr) 84px 64px;gap:8px;align-items:center}.as-cred .as-chip{justify-self:start}
.as-branch-new{flex:0 1 320px;flex-wrap:nowrap}
.as-empty{display:flex;flex-direction:column;gap:10px;align-items:flex-start;padding:22px 18px;border:1px dashed var(--as-border);border-radius:var(--as-radius);color:var(--as-text2)}
.as-bar{height:4px;border-radius:2px;background:var(--as-soft);overflow:hidden;min-width:60px;flex:1 1 80px}.as-bar>i{display:block;height:100%;background:var(--as-accent)}
.as-note[data-tone=ok]{border-left:3px solid var(--as-ok)}
.as-step{width:22px;height:22px;border-radius:50%;border:1px solid var(--as-border);display:inline-flex;align-items:center;justify-content:center;font-size:12px;flex:none;margin-top:1px}
[data-state=done]>.as-step{background:var(--as-ok);border-color:var(--as-ok);color:#fff}[data-state=current]>.as-step{border-color:var(--as-accent);color:var(--as-accent);font-weight:600}
@container (max-width:560px){
  .as-wrap{padding:0 14px}
  .as-cred{grid-template-columns:minmax(0,1fr) auto}.as-cred .as-cred-input{grid-column:1/-1}
  .as-branch-new{flex:1 1 100%}
  .as-pick-row{flex-wrap:wrap;padding-top:6px;padding-bottom:6px}.as-pick-row .as-sub{flex:1 1 100%;order:3;white-space:normal}.as-pick-row .as-btn{margin-left:auto}
  .as-row-wrap{flex-wrap:wrap;padding-top:6px;padding-bottom:6px}.as-row-wrap .as-name{flex:1 1 calc(100% - 30px)}.as-row-wrap .as-name+.as-btn{margin-left:24px}
  .as-actions-end{width:100%}
  .as-card{padding:12px}
  .as-seg .as-btn{flex:1}.as-seg{flex:1 1 auto}
}
`;

const TONE={ready:`ok`,connected:`ok`,registering:`warn`,connecting:`warn`,suspended:`bad`,failed:`bad`};
function Badge({state,label}) {
  return h(`span`,{className:`as-pill`,style:{border:`0`,padding:`0`},'data-state':state},h(`span`,{className:`as-dot`,'data-tone':TONE[state]}),label);
}
function Button({label,onClick,disabled,testId,variant,small,pressed,title,submit}) {
  const className=[`as-btn`,variant&&`as-btn-${variant}`,small&&`as-btn-small`].filter(Boolean).join(` `);
  return h(`button`,{type:submit?`submit`:`button`,className,disabled,onClick,title,'data-testid':testId,...(pressed===undefined?{}:{'aria-pressed':String(pressed)})},label);
}
function Field({label,children,wide,help,invalid}) {
  return h(`label`,{className:`as-field${wide?` as-wide`:``}`},h(`span`,null,label),children,
    help?h(`span`,{style:{fontSize:`11px`,...(invalid?{color:`var(--as-danger)`}:{})}},help):null);
}
function TextInput({value,onChange,testId,placeholder,type,autoFocus}) {
  return h(`input`,{className:`as-input`,type:type??`text`,value,placeholder,autoFocus,onChange:event=>onChange(event.target.value),'data-testid':testId,autoComplete:`off`,spellCheck:false});
}
/** A failure in words when the code is known (what happened and what to do), with the code and the server's own message below it. */
function Problem({t,error,testId,className}) {
  const friendly=t.errors[error.code]??t.explain[error.code];
  return h(`div`,{className,'data-tone':`bad`,role:`alert`,'data-testid':testId},
    friendly?h(`div`,null,friendly):null,
    h(`div`,{className:friendly?`as-mono as-muted`:undefined,style:friendly?{marginTop:`2px`}:undefined},`${error.code?`${error.code}: `:``}${error.message}`));
}
/** A "⋯" button with a small list of actions; closes on a choice, on Escape and on a click elsewhere. */
function Menu({label,testId,items}) {
  const [open,setOpen]=useState(false);
  const ref=useRef(null);
  useEffect(()=>{
    if(!open) return undefined;
    const away=event=>{if(!ref.current?.contains(event.target)) setOpen(false);};
    const escape=event=>{if(event.key===`Escape`) setOpen(false);};
    document.addEventListener(`mousedown`,away);document.addEventListener(`keydown`,escape);
    return ()=>{document.removeEventListener(`mousedown`,away);document.removeEventListener(`keydown`,escape);};
  },[open]);
  return h(`div`,{className:`as-menu`,ref},
    h(`button`,{type:`button`,className:`as-btn as-btn-ghost`,onClick:()=>setOpen(current=>!current),'aria-haspopup':`menu`,'aria-expanded':String(open),'aria-label':label,title:label,'data-testid':testId},`⋯`),
    open?h(`div`,{className:`as-menu-list`,role:`menu`},...items.map(item=>h(`button`,{key:item.testId,type:`button`,role:`menuitem`,className:`as-menu-item${item.danger?` as-danger`:``}`,disabled:item.disabled,
      'data-testid':item.testId,onClick:()=>{setOpen(false);item.onClick();}},item.label))):null);
}
const Icon=({d,size=14})=>h(`svg`,{width:size,height:size,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:1.3,strokeLinecap:`round`,strokeLinejoin:`round`,'aria-hidden':true,style:{flex:`none`}},h(`path`,{d}));
const FOLDER=`M1.5 4.5v7.5h13V6h-6L7 4.5z`,FILE=`M4 1.5h5l3 3v10H4z M9 1.5v3h3`;

const NAME_RULE=/^[a-z0-9][a-z0-9-]{0,62}$/,ALIAS_RULE=/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/;
function RegisterHost({t,onDone,onClose,run,busy}) {
  const empty={name:``,alias:``,tags:``,node:``,installRoot:``,claude:``,codex:``};
  const [form,setForm]=useState(empty);
  const set=key=>value=>setForm(current=>({...current,[key]:value}));
  const name=form.name.trim(),alias=form.alias.trim();
  const nameBad=name!==``&&!NAME_RULE.test(name),aliasBad=alias!==``&&!ALIAS_RULE.test(alias);
  const pending=busy===`register`;
  const ready=!pending&&name!==``&&alias!==``&&!nameBad&&!aliasBad;
  const submit=()=>{
    if(!ready) return;
    run(`register`,async()=>{
      const executables={...(form.claude.trim()?{claude:form.claude.trim()}:{}),...(form.codex.trim()?{codex:form.codex.trim()}:{})};
      await call(`host.register`,{name,alias,tags:parseTags(form.tags),
        ...(form.node.trim()?{node:form.node.trim()}:{}),...(form.installRoot.trim()?{install_root:form.installRoot.trim()}:{}),
        ...(Object.keys(executables).length>0?{executables}:{})});
      setForm(empty);
      await onDone();
      onClose();
    });
  };
  return h(`form`,{className:`as-card`,'data-testid':`register-host`,noValidate:true,onSubmit:event=>{event.preventDefault();submit();}},
    h(`div`,{className:`as-head`},h(`strong`,{className:`as-title as-grow`},t.registerHost),h(Button,{label:t.cancel,variant:`ghost`,small:true,onClick:onClose,testId:`register-host-close`})),
    h(`div`,{className:`as-muted`},t.registerHint),
    h(`fieldset`,{disabled:pending,style:{border:0,padding:0,margin:0,minWidth:0,display:`flex`,flexDirection:`column`,gap:`10px`}},
      h(`div`,{className:`as-form`},
        h(Field,{label:t.name,help:nameBad?t.errors[`invalid-host-name`]:t.nameRule,invalid:nameBad},h(TextInput,{value:form.name,onChange:set(`name`),testId:`host-name`,placeholder:`build-server`,autoFocus:true})),
        h(Field,{label:t.alias,help:aliasBad?t.errors[`invalid-ssh-alias`]:t.aliasHelp,invalid:aliasBad},h(TextInput,{value:form.alias,onChange:set(`alias`),testId:`host-alias`,placeholder:`my-server`})),
        h(Field,{label:t.tags,help:t.tagsHelp},h(TextInput,{value:form.tags,onChange:set(`tags`),testId:`host-tags`,placeholder:`linux, gpu`}))),
      h(`details`,null,h(`summary`,{className:`as-muted`,style:{cursor:`pointer`}},t.advanced),
        h(`div`,{className:`as-form`,style:{marginTop:`10px`}},
          h(Field,{label:t.nodePath},h(TextInput,{value:form.node,onChange:set(`node`),placeholder:`/usr/bin/node`})),
          h(Field,{label:t.installRoot},h(TextInput,{value:form.installRoot,onChange:set(`installRoot`),placeholder:`$HOME/.agent-studio/helper`})),
          h(Field,{label:t.claudePath},h(TextInput,{value:form.claude,onChange:set(`claude`),testId:`host-claude`,placeholder:`/home/me/.local/bin/claude`})),
          h(Field,{label:t.codexPath},h(TextInput,{value:form.codex,onChange:set(`codex`),testId:`host-codex`,placeholder:`/home/me/.nvm/versions/node/v22/bin/codex`}))))),
    pending?h(`div`,{className:`as-note`,'data-tone':`warn`,role:`status`,'data-testid':`registering`},t.registering):null,
    h(`div`,{className:`as-actions`},h(Button,{label:t.register,variant:`primary`,submit:true,disabled:!ready,testId:`host-register`})));
}

// Environment profiles: what the Claude Code and Codex processes on a host receive. The content is declarative JSON
// (plain variables, and references to credentials); the value of a credential is typed here once, sent to the
// server, stored in dsh's credential store and never shown again.
const TEMPLATES={
  claude:{backends:{claude:{env:{ANTHROPIC_BASE_URL:`https://models.example.com/anthropic`,ANTHROPIC_MODEL:`your-model`},credentials:{ANTHROPIC_AUTH_TOKEN:`AGENT_STUDIO_CLAUDE_TOKEN`}}}},
  codex:{backends:{codex:{env:{OPENAI_BASE_URL:`https://models.example.com/openai`},credentials:{OPENAI_API_KEY:`AGENT_STUDIO_CODEX_KEY`}}}},
};
TEMPLATES.both={backends:{...TEMPLATES.claude.backends,...TEMPLATES.codex.backends}};
// A token for git push and pull over https, for the listed hosts only (ssh remotes use the host's own keys).
TEMPLATES.git={backends:{},git:{hosts:[`github.com`],credentials:{token:`AGENT_STUDIO_GIT_TOKEN`}}};
const PROFILE_TEMPLATE=JSON.stringify(TEMPLATES.claude,null,2);
const jsonProblem=text=>{try {JSON.parse(text);return null;} catch(error) {return String(error.message);}};

function CredentialRows({t,profile,run,busy,onDone}) {
  const [check,setCheck]=useState(null);
  const [values,setValues]=useState({});
  const alive=useRef(true);
  const load=useCallback(async()=>{
    try {const result=await call(`profile.check`,{profile_id:profile.profile_id});if(alive.current) setCheck(result);} catch { /* shown by the next action */ }
  },[profile.profile_id,profile.current_version]);
  useEffect(()=>{alive.current=true;load();return ()=>{alive.current=false;};},[load]);
  const refs=[...new Map((check?.credentials??[]).map(entry=>[entry.ref,entry])).values()];
  if(check && refs.length===0) return h(`div`,{className:`as-muted`},t.noCredentials);
  const changed=async()=>{await load();await onDone?.();};
  return h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`8px`}},
    ...refs.map(entry=>h(`div`,{key:entry.ref,className:`as-cred`,'data-testid':`credential-row`,'data-ref':entry.ref},
      h(`code`,{className:`as-mono`},entry.ref),
      h(`span`,{className:`as-chip`,'data-tone':entry.configured?`ok`:`warn`,'data-testid':`credential-state`,'data-configured':String(entry.configured)},entry.configured?t.isSet:t.notSet),
      h(`input`,{type:`password`,className:`as-input as-cred-input`,placeholder:t.credentialValue,autoComplete:`new-password`,value:values[entry.ref]??``,'data-testid':`credential-input`,
        onChange:event=>setValues(current=>({...current,[entry.ref]:event.target.value}))}),
      h(Button,{label:t.setValue,small:true,disabled:busy!==null||!(values[entry.ref]??``).length,testId:`credential-save`,
        onClick:()=>run(`credential:${entry.ref}`,async()=>{await call(`credential.set`,{ref:entry.ref,value:values[entry.ref]});setValues(current=>({...current,[entry.ref]:``}));await changed();})}),
      entry.configured?h(Button,{label:t.clearValue,small:true,variant:`danger`,disabled:busy!==null,testId:`credential-remove`,
        onClick:()=>run(`credential:${entry.ref}`,async()=>{await call(`credential.unset`,{ref:entry.ref});await changed();})}):h(`span`,null))));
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
  return h(React.Fragment,null,
    h(`input`,{type:`file`,accept:`.json,application/json`,ref:picker,onChange:choose,'data-testid':`profile-import-file`,style:{display:`none`}}),
    h(Button,{label:t.exportProfiles,disabled:busy===`profile-export`,onClick:exportAll,testId:`profile-export`}),
    h(Button,{label:t.importProfiles,disabled:busy===`profile-import-plan`,onClick:()=>picker.current?.click(),testId:`profile-import`}),
    plan?h(`div`,{className:`as-card`,style:{flexBasis:`100%`},'data-testid':`profile-import-plan`},
      h(`strong`,null,t.importPlan),
      ...plan.results.map(item=>h(`div`,{key:item.name,'data-testid':`profile-import-row`,'data-name':item.name,'data-action':item.action},`${verbs[item.action]??item.action} ${item.name}`)),
      changes===0?h(`div`,{className:`as-muted`},t.importNothing):null,
      h(`div`,{className:`as-actions`},
        h(Button,{label:t.importApply,variant:`primary`,disabled:changes===0||busy===`profile-import`,testId:`profile-import-apply`,
          onClick:()=>run(`profile-import`,async()=>{await call(`profile.import`,{document:plan.document});setPlan(null);await onDone();})}),
        h(Button,{label:t.cancel,onClick:()=>setPlan(null),testId:`profile-import-cancel`}))):null);
}

function ProfileRow({t,profile,hostNames,run,busy,onDone}) {
  const [editing,setEditing]=useState(false);
  const [text,setText]=useState(JSON.stringify(profile.content,null,2));
  const key=name=>`${name}:${profile.profile_id}`;
  const users=profile.hosts.map(id=>hostNames(id)).filter(Boolean);
  const invalid=editing?jsonProblem(text):null;
  return h(`div`,{className:`as-card`,'data-testid':`profile`,'data-profile':profile.name},
    h(`div`,{className:`as-head`},
      h(`span`,{className:`as-title`},profile.name),h(`span`,{className:`as-chip`},`${t.version} ${profile.current_version}`),
      h(`span`,{className:`as-muted as-grow`},`${t.usedBy}: ${users.length?users.join(`, `):t.noHostUses}`),
      h(`div`,{className:`as-actions`},
        h(Button,{label:editing?t.cancel:t.edit,small:true,onClick:()=>{setText(JSON.stringify(profile.content,null,2));setEditing(current=>!current);},testId:`profile-edit`}),
        h(Menu,{label:t.moreActions,testId:`profile-menu`,items:[{label:t.remove,danger:true,testId:`profile-remove`,disabled:busy===key(`remove`),
          onClick:()=>{if(globalThis.confirm(t.confirmRemoveProfile)) run(key(`remove`),async()=>{await call(`profile.remove`,{profile_id:profile.profile_id});await onDone();});}}]}))),
    editing?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`8px`}},
      h(`textarea`,{className:`as-input`,style:{minHeight:`160px`,fontFamily:`var(--as-mono)`,fontSize:`12px`},value:text,spellCheck:false,'data-testid':`profile-content`,onChange:event=>setText(event.target.value)}),
      invalid!==null?h(`div`,{className:`as-note`,'data-tone':`bad`,role:`alert`,'data-testid':`profile-json-error`},`${t.jsonInvalid} ${invalid}`):null,
      h(`div`,{className:`as-actions`},h(Button,{label:t.save,variant:`primary`,disabled:busy===key(`save`)||invalid!==null,testId:`profile-save`,
        onClick:()=>run(key(`save`),async()=>{await call(`profile.update`,{profile_id:profile.profile_id,content:JSON.parse(text)});setEditing(false);await onDone();})}))):null,
    h(CredentialRows,{t,profile,run,busy,onDone}));
}

function NewProfile({t,run,busy,onDone,onClose}) {
  const [name,setName]=useState(``);
  const [text,setText]=useState(PROFILE_TEMPLATE);
  const invalid=jsonProblem(text);
  const ready=busy!==`profile-create`&&name.trim()!==``&&invalid===null;
  const submit=()=>{
    if(!ready) return;
    run(`profile-create`,async()=>{await call(`profile.create`,{name:name.trim(),content:JSON.parse(text)});setName(``);setText(PROFILE_TEMPLATE);await onDone();onClose();});
  };
  const template=key=>JSON.stringify(TEMPLATES[key],null,2);
  return h(`form`,{className:`as-card`,'data-testid':`new-profile`,noValidate:true,onSubmit:event=>{event.preventDefault();submit();}},
    h(`div`,{className:`as-head`},h(`strong`,{className:`as-title as-grow`},t.newProfile),h(Button,{label:t.cancel,variant:`ghost`,small:true,onClick:onClose,testId:`new-profile-close`})),
    h(Field,{label:t.profileName},h(TextInput,{value:name,onChange:setName,testId:`profile-name`,placeholder:`team-endpoint`,autoFocus:true})),
    h(`div`,{className:`as-head`},h(`span`,{className:`as-muted`},t.startFrom),
      ...[[`claude`,t.templateClaude],[`codex`,t.templateCodex],[`both`,t.templateBoth],[`git`,t.templateGit]].map(([key,label])=>h(Button,{key,label,small:true,onClick:()=>setText(template(key)),testId:`profile-template-${key}`}))),
    h(Field,{label:t.profileContent,help:t.profileContentHelp},
      h(`textarea`,{className:`as-input`,style:{minHeight:`150px`,fontFamily:`var(--as-mono)`,fontSize:`12px`},value:text,spellCheck:false,'data-testid':`new-profile-content`,onChange:event=>setText(event.target.value)})),
    invalid!==null?h(`div`,{className:`as-note`,'data-tone':`bad`,role:`alert`,'data-testid':`new-profile-json-error`},`${t.jsonInvalid} ${invalid}`):null,
    h(`div`,{className:`as-actions`},h(Button,{label:t.save,variant:`primary`,submit:true,disabled:!ready,testId:`profile-create`})));
}

function HostRow({t,host,workspaces,profiles,checks,run,busy,onDone,go,openHere}) {
  const [editing,setEditing]=useState(false);
  const [tags,setTags]=useState(host.tags.join(`, `));
  const mine=workspaces.filter(workspace=>workspace.host_id===host.host_id).length;
  const key=name=>`${name}:${host.host_id}`;
  const failed=host.state===`failed`;
  const facts=[host.alias,host.hostname,host.platform,host.node?.version?`node ${host.node.version}`:null].filter(Boolean).join(` · `);
  const profile=profiles.find(item=>item.profile_id===host.profile_id);
  const missing=host.profile_id?(checks[host.profile_id]?.credentials??[]).filter(entry=>!entry.configured).length:0;
  return h(`div`,{className:`as-card`,'data-tone':failed?`bad`:undefined,'data-testid':`host`,'data-host':host.name},
    h(`div`,{className:`as-head`},
      h(`span`,{className:`as-title`},host.name),h(Badge,{state:host.state,label:t.state[host.state]??host.state}),
      h(`span`,{className:`as-sub as-grow`,title:facts},facts),
      h(`div`,{className:`as-actions`},
        h(Button,{label:t.refresh,small:true,disabled:busy===key(`refresh`),onClick:()=>run(key(`refresh`),async()=>{await call(`host.refresh`,{host_id:host.host_id});await onDone();}),testId:`host-refresh`}),
        h(Menu,{label:t.moreActions,testId:`host-menu`,items:[{label:t.remove,danger:true,testId:`host-remove`,disabled:busy===key(`remove`),
          onClick:()=>{if(globalThis.confirm(t.confirmRemoveHost)) run(key(`remove`),async()=>{await call(`host.remove`,{host_id:host.host_id});await onDone();});}}]}))),
    failed?h(`div`,{className:`as-note`,'data-tone':`bad`,role:`alert`,'data-testid':`host-failure`},
      h(`div`,null,t.explain[host.error_code]??t.explain.default),
      host.error_code?h(`div`,{className:`as-mono`,style:{marginTop:`4px`},'data-testid':`host-error-code`},host.error_code):null,
      h(`div`,{className:`as-muted`,style:{marginTop:`4px`}},t.hostErrorNext))
    :h(React.Fragment,null,
      h(`div`,{className:`as-chips`},
        ...(editing?[
          h(`div`,{key:`edit`,className:`as-actions`,style:{flex:`1 1 260px`}},
            h(TextInput,{value:tags,onChange:setTags,testId:`tags-input`,placeholder:`linux, gpu`,autoFocus:true}),
            h(Button,{label:t.saveTags,variant:`primary`,small:true,testId:`tags-save`,onClick:()=>run(key(`tags`),async()=>{await call(`host.tags`,{host_id:host.host_id,tags:parseTags(tags)});setEditing(false);await onDone();})}),
            h(Button,{label:t.cancel,small:true,onClick:()=>{setTags(host.tags.join(`, `));setEditing(false);}}))
        ]:[
          ...host.tags.map(tag=>h(`span`,{key:tag,className:`as-chip`,'data-testid':`tag`},tag)),
          host.tags.length===0?h(`span`,{key:`none`,className:`as-muted`},t.noTags):null,
          h(Button,{key:`edit`,label:t.editTags,small:true,variant:`ghost`,onClick:()=>{setTags(host.tags.join(`, `));setEditing(true);},testId:`tags-edit`}),
        ])),
      missing>0?h(`div`,{className:`as-note`,'data-tone':`warn`,role:`status`,'data-testid':`host-profile-warning`},
        h(`div`,null,t.profileNeeds(profile?.name??``,missing)),
        h(`div`,{className:`as-actions`,style:{marginTop:`6px`}},h(Button,{label:t.setCredentials,small:true,onClick:()=>go(`profiles`),testId:`host-set-credentials`}))):null,
      h(`div`,{className:`as-head`},
        h(`span`,{className:`as-muted`},`${t.workspaces}: ${mine}`),
        host.tools?.rg?h(`span`,{className:`as-muted`},`rg`):null,host.tools?.git?h(`span`,{className:`as-muted`},`git`):null,
        host.state===`ready`?h(Button,{label:t.openHere,small:true,variant:`ghost`,onClick:()=>openHere(host.host_id),testId:`host-open-directory`}):null,
        h(`span`,{className:`as-grow`}),
        h(`label`,{className:`as-actions`},h(`span`,{className:`as-muted`},t.profileOf),
          h(`select`,{className:`as-input`,value:host.profile_id??``,disabled:busy===key(`profile`),title:t.profilesApply,'data-testid':`host-profile`,
            onChange:event=>run(key(`profile`),async()=>{await call(`host.profile`,{host_id:host.host_id,profile_id:event.target.value||null});await onDone();})},
            h(`option`,{value:``},t.noProfile),...profiles.map(profile=>h(`option`,{key:profile.profile_id,value:profile.profile_id},profile.name)))))));
}

const KIND_LETTER={modified:`M`,added:`A`,deleted:`D`,renamed:`R`,copied:`C`,typechange:`T`,untracked:`?`,conflicted:`U`};
const KIND_TONE={modified:`var(--as-warn)`,added:`var(--as-ok)`,deleted:`var(--as-danger)`,renamed:`var(--as-accent)`,copied:`var(--as-accent)`,typechange:`var(--as-warn)`,untracked:`var(--as-muted)`,conflicted:`var(--as-danger)`};

function DiffText({text,truncated,t}) {
  const color=line=>line.startsWith(`+`)&&!line.startsWith(`+++`)?`var(--as-ok)`:line.startsWith(`-`)&&!line.startsWith(`---`)?`var(--as-danger)`:line.startsWith(`@@`)?`var(--as-accent)`:`inherit`;
  return h(`div`,{'data-testid':`git-diff`,style:{padding:`6px 8px 8px`}},
    h(`pre`,{className:`as-mono`,style:{margin:0,padding:`8px`,overflow:`auto`,border:`1px solid var(--as-soft)`,borderRadius:`6px`,maxHeight:`300px`}},
      text.length===0?h(`span`,{className:`as-muted`},`—`):text.split(`\n`).map((line,index)=>h(`div`,{key:index,style:{color:color(line),whiteSpace:`pre`}},line||` `))),
    truncated?h(`div`,{className:`as-muted`},t.diffTruncated):null);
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
  const row=(entry,isStaged)=>{
    const open=diff?.path===entry.path && diff.staged===isStaged;
    const shown=entry.orig?`${entry.orig} → ${entry.path}`:entry.path;
    return h(`div`,{key:`${isStaged?`s`:`u`}:${entry.path}`,'data-testid':`git-change`,'data-path':entry.path,'data-staged':String(isStaged)},
      h(`div`,{className:`as-list-row as-row-wrap`},
        h(`span`,{className:`as-kind`,style:{color:KIND_TONE[entry.kind]},title:entry.kind},KIND_LETTER[entry.kind]??`?`),
        h(`code`,{className:`as-name as-mono`,title:shown},shown),
        entry.path.endsWith(`/`)?null:h(Button,{label:open?t.hideDiff:t.diff,small:true,variant:`ghost`,pressed:open,onClick:()=>showDiff(entry,isStaged),testId:`git-diff-button`}),
        isStaged
          ?h(Button,{label:t.unstage,small:true,disabled:busy,onClick:()=>act(`unstage`,{paths:[entry.path]}),testId:`git-unstage`})
          :h(Button,{label:t.stage,small:true,disabled:busy,onClick:()=>act(`stage`,{paths:[entry.path]}),testId:`git-stage`}),
        isStaged?null:h(Button,{label:t.discard,small:true,variant:`danger`,disabled:busy,onClick:()=>{if(globalThis.confirm(t.confirmDiscard)) act(`discard`,{paths:[entry.path],confirm:true},()=>setDiff(null));},testId:`git-discard`})),
      open?(diff.loading?h(`div`,{className:`as-muted`,style:{padding:`6px 10px`}},t.loading):h(DiffText,{text:diff.text,truncated:diff.truncated,t})):null);
  };
  const group=(title,list,isStaged,allLabel,allAction,allTestId)=>h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
    h(`div`,{className:`as-head`},h(`strong`,null,title),h(`span`,{className:`as-count`},String(list.length)),h(`span`,{className:`as-grow`}),
      list.length?h(Button,{label:allLabel,small:true,variant:`ghost`,disabled:busy,onClick:allAction,testId:allTestId}):null),
    list.length===0?h(`div`,{className:`as-muted`},t.nothingChanged):h(`div`,{className:`as-scroll`},list.map(entry=>row(entry,isStaged))));
  const body=!data.loaded?h(`div`,{className:`as-muted`},t.loading)
    :!status?.repository?h(`div`,{className:`as-head`},h(`span`,{className:`as-muted`},t.notRepo),h(Button,{label:t.gitInit,disabled:busy,onClick:()=>act(`init`),testId:`git-init`}))
    :h(React.Fragment,null,
      h(`div`,{className:`as-head`,'data-testid':`git-branch-bar`},
        h(`span`,{className:`as-muted`},t.branch),
        h(`select`,{className:`as-input`,value:status.branch.detached?``:status.branch.head??``,disabled:busy,'data-testid':`git-switch`,
          onChange:event=>event.target.value&&act(`switch`,{branch:event.target.value})},
          status.branch.detached?h(`option`,{value:``},`(detached)`):null,
          ...data.branches.filter(branch=>!branch.remote).map(branch=>h(`option`,{key:branch.name,value:branch.name},branch.name))),
        status.branch.upstream?h(`span`,{className:`as-muted`},`${status.branch.upstream} ↑${status.branch.ahead} ↓${status.branch.behind}`):null,
        h(`span`,{className:`as-grow`}),
        h(`div`,{className:`as-actions as-branch-new`},
          h(TextInput,{value:newBranch,onChange:setNewBranch,testId:`git-new-branch`,placeholder:t.newBranch}),
          h(Button,{label:t.createBranch,small:true,disabled:busy||!newBranch.trim(),onClick:()=>act(`switch`,{branch:newBranch.trim(),create:true},()=>setNewBranch(``)),testId:`git-create-branch`}))),
      group(t.stagedChanges,staged,true,t.unstageAll,()=>act(`unstage`,{paths:staged.map(entry=>entry.path)}),`git-unstage-all`),
      group(t.changes,unstaged,false,t.stageAll,()=>act(`stage`,{paths:unstaged.map(entry=>entry.path)}),`git-stage-all`),
      h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`8px`}},
        h(`textarea`,{className:`as-input`,style:{minHeight:`56px`},value:message,placeholder:t.commitMessage,'data-testid':`git-message`,onChange:event=>setMessage(event.target.value)}),
        h(`details`,null,h(`summary`,{className:`as-muted`,style:{cursor:`pointer`}},t.author),
          h(`div`,{className:`as-form`,style:{marginTop:`8px`}},
            h(TextInput,{value:author.name,onChange:value=>setAuthor(current=>({...current,name:value})),testId:`git-author-name`,placeholder:t.authorName}),
            h(TextInput,{value:author.email,onChange:value=>setAuthor(current=>({...current,email:value})),testId:`git-author-email`,placeholder:t.authorEmail}))),
        h(`div`,{className:`as-head`},
          h(`label`,{className:`as-muted`,style:{display:`flex`,gap:`6px`,alignItems:`center`}},h(`input`,{type:`checkbox`,checked:amend,onChange:event=>setAmend(event.target.checked),'data-testid':`git-amend`}),t.amend),
          h(`span`,{className:`as-grow`}),
          h(Button,{label:t.commit,variant:`primary`,disabled:busy||!message.trim()||(!amend&&staged.length===0),testId:`git-commit`,
            onClick:()=>act(`commit`,{message,amend,...(identity?{identity}:{})},()=>{setMessage(``);setAmend(false);setDiff(null);})}))),
      data.log.length?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},
        h(`div`,{className:`as-head`},h(`strong`,null,t.recent),h(`span`,{className:`as-count`},String(data.log.length))),
        h(`div`,{className:`as-scroll`,style:{maxHeight:`220px`}},data.log.map(commit=>h(`div`,{key:commit.hash,className:`as-list-row`,style:{minHeight:`30px`},'data-testid':`git-log-entry`},
          h(`code`,{className:`as-mono`,style:{color:`var(--as-muted)`}},commit.short),h(`span`,{className:`as-name`,title:commit.subject},commit.subject),
          h(`span`,{className:`as-muted`,style:{whiteSpace:`nowrap`}},`${commit.author} · ${commit.date.slice(0,10)}`))))):null);
  return h(`div`,{className:`as-card`,style:{background:`transparent`},'data-testid':`git-panel`},
    error?h(Problem,{t,error,testId:`git-error`,className:`as-note`}):null,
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
  const [hidden,setHidden]=useState(false);
  const [filter,setFilter]=useState(``);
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
    alive.current=true;setListing(null);setFilter(``);load();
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
  const all=listing?.entries??[];
  const dotted=all.filter(entry=>entry.name.startsWith(`.`)).length;
  const needle=filter.trim().toLowerCase();
  const entries=all.filter(entry=>(hidden||!entry.name.startsWith(`.`))&&(!needle||entry.name.toLowerCase().includes(needle)));
  const segments=path?path.split(`/`):[];
  const finished=jobs.filter(entry=>entry.state!==`running`).length;
  const job=entry=>{
    const percent=entry.total?Math.floor(entry.done*100/entry.total):0;
    return h(`div`,{key:entry.key,className:`as-head`,style:{fontSize:`13px`},'data-testid':`file-job`,'data-name':entry.name,'data-state':entry.state},
      h(`span`,{className:`as-muted`,style:{whiteSpace:`nowrap`}},`${entry.kind===`upload`?t.uploading:t.downloading}`),
      h(`span`,{className:`as-title`,style:{fontWeight:500}},entry.name),
      entry.state===`running`?h(React.Fragment,null,
          h(`span`,{className:`as-bar`},h(`i`,{style:{width:`${percent}%`}})),
          h(`span`,{className:`as-muted`},entry.total?`${percent}% · ${humanSize(entry.done)} / ${humanSize(entry.total)}`:`…`),
          h(Button,{label:t.cancel,small:true,onClick:()=>cancels.current.set(entry.key,true),testId:`file-job-cancel`}))
        :h(`span`,{className:`as-chip`,'data-tone':entry.state===`done`?`ok`:entry.state===`failed`?`warn`:undefined,style:entry.state===`failed`?{whiteSpace:`normal`}:undefined},
          entry.state===`done`?t.done:entry.state===`cancelled`?t.cancelled:`${t.failed}: ${entry.error}`));
  };
  return h(`div`,{className:`as-card`,style:{background:`transparent`},'data-testid':`files-panel`},
    error?h(Problem,{t,error,testId:`files-error`,className:`as-note`}):null,
    h(`div`,{className:`as-head`},
      h(Button,{label:`↑ ${t.up}`,small:true,disabled:!path,onClick:()=>setPath(segments.slice(0,-1).join(`/`)),testId:`file-up`}),
      h(`code`,{className:`as-mono as-grow`,'data-testid':`file-path`},`/${path}`),
      dotted>0?h(Button,{label:`${t.hiddenFiles} (${dotted})`,small:true,variant:`ghost`,pressed:hidden,onClick:()=>setHidden(current=>!current),testId:`file-hidden`}):null,
      h(`input`,{type:`file`,multiple:true,ref:picker,onChange:onFiles,'data-testid':`file-upload`,style:{display:`none`}}),
      h(Button,{label:t.upload,small:true,variant:`primary`,onClick:()=>picker.current?.click(),testId:`file-upload-button`})),
    all.length>12?h(TextInput,{value:filter,onChange:setFilter,testId:`file-filter`,placeholder:t.filterByName}):null,
    listing===null&&!error?h(`div`,{className:`as-muted`},t.loading):null,
    listing&&all.length===0?h(`div`,{className:`as-muted`},t.emptyFolder):null,
    listing&&all.length>0&&entries.length===0?h(`div`,{className:`as-muted`},t.noMatches):null,
    entries.length>0?h(`div`,{className:`as-scroll`},...entries.map(entry=>h(`div`,{key:entry.name,className:`as-list-row`,'data-testid':`file-entry`,'data-name':entry.name,'data-type':entry.type},
      h(`span`,{style:{color:entry.type===`directory`?`var(--as-accent)`:`var(--as-muted)`,display:`inline-flex`}},h(Icon,{d:entry.type===`directory`?FOLDER:FILE})),
      entry.type===`directory`?h(`button`,{type:`button`,className:`as-linkbtn as-name`,title:entry.name,onClick:()=>setPath(relative(path,entry.name)),'data-testid':`file-open`},`${entry.name}/`)
        :h(`span`,{className:`as-name`,style:entry.type===`other`?{color:`var(--as-muted)`}:undefined,title:entry.type===`other`?t.linkOut:entry.name},entry.name),
      entry.type===`file`?h(`span`,{className:`as-muted`,style:{whiteSpace:`nowrap`}},humanSize(entry.size??0)):null,
      entry.type===`file`?h(Button,{label:t.download,small:true,variant:`ghost`,onClick:()=>start(`download`,entry.name,(key,progress,cancelled)=>downloadFile(id,relative(path,entry.name),entry.name,progress,cancelled)),testId:`file-download`}):null))):null,
    listing?.truncated?h(`div`,{className:`as-muted`},t.listTruncated):null,
    h(`div`,{className:`as-muted`,'data-testid':`files-note`},t.externalWrites),
    jobs.length>0?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`}},...jobs.map(job),
      finished>0?h(`div`,null,h(Button,{label:t.clearFinished,small:true,variant:`ghost`,onClick:()=>setJobs(list=>list.filter(entry=>entry.state===`running`)),testId:`file-jobs-clear`})):null):null);
}

function WorkspaceRow({t,workspace,hostName,run,busy,onDone}) {
  const [view,setView]=useState(null);
  const state=workspace.connection?.state??`disconnected`,code=workspace.connection?.code;
  const connected=state===`connected`;
  const key=name=>`${name}:${workspace.workspace_id}`;
  const hint=t.hint[code]??(state===`suspended`?t.hint.suspended:null);
  const why=connected||t.hint[code]?undefined:t.explain[code];
  const toggle=name=>setView(current=>current===name?null:name);
  const reconnect={label:t.reconnect,testId:`workspace-reconnect`,disabled:busy===key(`reconnect`)||state===`connecting`,
    onClick:()=>run(key(`reconnect`),async()=>{await call(`workspace.reconnect`,{workspace_id:workspace.workspace_id});await onDone();})};
  const remove={label:t.remove,danger:true,testId:`workspace-remove`,disabled:busy===key(`remove`),
    onClick:()=>{if(globalThis.confirm(t.confirmRemoveWorkspace)) run(key(`remove`),async()=>{await call(`workspace.remove`,{workspace_id:workspace.workspace_id});await onDone();});}};
  const where=`${hostName??workspace.host_id}:${workspace.remote_root}`;
  return h(`div`,{className:`as-card`,'data-tone':state===`suspended`?`bad`:undefined,'data-testid':`workspace`,'data-workspace':workspace.name},
    h(`div`,{className:`as-head`},
      h(`span`,{className:`as-title`},workspace.name),h(Badge,{state,label:`${t.state[state]??state}${code?` (${code})`:``}`}),
      h(`span`,{className:`as-chip`,title:t.hostModeHelp,'data-testid':`workspace-mode`},t.hostMode),
      h(`span`,{className:`as-sub as-grow`,title:where},where),
      h(`div`,{className:`as-actions`},
        connected?h(`div`,{className:`as-seg`,role:`group`},
          h(Button,{label:t.files,pressed:view===`files`,onClick:()=>toggle(`files`),testId:`files-toggle`}),
          h(Button,{label:t.git,pressed:view===`git`,onClick:()=>toggle(`git`),testId:`git-toggle`}))
        :h(Button,{label:reconnect.label,variant:`primary`,disabled:reconnect.disabled,onClick:reconnect.onClick,testId:reconnect.testId}),
        h(Menu,{label:t.moreActions,testId:`workspace-menu`,items:connected?[reconnect,remove]:[remove]}))),
    hint||why?h(`div`,{className:`as-note`,'data-tone':`warn`,'data-testid':`workspace-note`},why?h(`div`,null,why):null,hint?h(`div`,{className:why?`as-muted`:undefined,style:why?{marginTop:`4px`}:undefined},hint):null):null,
    view===`files`&&connected?h(FilesPanel,{t,workspace}):null,
    view===`git`&&connected?h(GitPanel,{t,workspace}):null);
}

const joinPath=(base,name)=>base===`/`?`/${name}`:`${base}/${name}`;

// Choosing a directory on the host: a listing of sub-directories read from the machine itself.
function DirectoryPicker({t,picker,browse,use,close}) {
  const entries=picker.entries??[];
  return h(`div`,{className:`as-card`,style:{background:`transparent`},'data-testid':`directory-picker`},
    h(`div`,{className:`as-head`},
      h(`code`,{className:`as-mono as-grow`,'data-testid':`picker-path`},picker.path??`…`),
      h(Button,{label:`↑ ${t.up}`,small:true,disabled:picker.loading||!picker.parent,onClick:()=>browse(picker.parent),testId:`picker-up`}),
      h(Button,{label:t.home,small:true,disabled:picker.loading,onClick:()=>browse(picker.home),testId:`picker-home`})),
    h(`label`,{className:`as-muted`,style:{display:`flex`,gap:`6px`,alignItems:`center`}},
      h(`input`,{type:`checkbox`,checked:picker.hidden,onChange:event=>browse(picker.path,event.target.checked),'data-testid':`picker-hidden`}),t.showHidden),
    picker.error?h(Problem,{t,error:picker.error,testId:`picker-error`,className:`as-note`}):null,
    h(`div`,{className:`as-scroll`,style:{maxHeight:`240px`}},
      picker.loading&&entries.length===0?h(`div`,{className:`as-muted`,style:{padding:`8px`}},t.loading)
        :entries.length===0&&!picker.error?h(`div`,{className:`as-muted`,style:{padding:`8px`}},t.noSubdirectories)
        :entries.map(name=>h(`button`,{key:name,type:`button`,className:`as-list-row as-menu-item`,style:{width:`100%`,borderRadius:0},'data-testid':`dir-entry`,'data-name':name,
          disabled:picker.loading,onClick:()=>browse(joinPath(picker.path,name))},h(`span`,{style:{color:`var(--as-accent)`,display:`inline-flex`}},h(Icon,{d:FOLDER})),h(`span`,{className:`as-name`},`${name}/`)))),
    picker.truncated?h(`div`,{className:`as-muted`},t.truncated):null,
    h(`div`,{className:`as-actions`},
      h(Button,{label:t.useDirectory,variant:`primary`,disabled:!picker.path||picker.loading,onClick:()=>use(picker.path),testId:`picker-use`}),
      h(Button,{label:t.close,onClick:close,testId:`picker-close`})));
}

const humanKb=kb=>{
  if(kb===null||kb===undefined) return null;
  for(const [size,unit] of [[1073741824,`TB`],[1048576,`GB`],[1024,`MB`]]) if(kb>=size) return `${(kb/size).toFixed(kb/size>=10?0:1)} ${unit}`;
  return `${kb} KB`;
};

// Choosing a host by tag: the server picks, among ready hosts with the tag, the one with the most free cores and memory,
// and the numbers it chose by are shown before anything is opened; any other candidate can be used instead.
function PickByTag({t,hosts,selected,onUse}) {
  const tags=[...new Set(hosts.filter(host=>host.state===`ready`).flatMap(host=>host.tags))].sort();
  const [choice,setChoice]=useState(null);
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  if(tags.length===0) return null;
  const pick=async tag=>{
    setChoice({tag,loading:true});
    try {
      const result=await call(`host.select`,{tags:[tag]});
      if(!alive.current) return;
      setChoice({tag,result});
      if(result.chosen) onUse(result.chosen);
    } catch(error) {if(alive.current) setChoice({tag,error});}
  };
  const facts=resources=>[resources.cores!==null?t.cores(resources.cores):null,resources.load1!==null?t.loadOne(resources.load1):null,
    humanKb(resources.memory_available_kb)?t.memoryFree(humanKb(resources.memory_available_kb)):null,humanKb(resources.disk_free_kb)?t.diskFree(humanKb(resources.disk_free_kb)):null].filter(Boolean).join(` · `);
  const result=choice?.result;
  return h(`div`,{className:`as-wide`,style:{display:`flex`,flexDirection:`column`,gap:`8px`},'data-testid':`pick-by-tag`},
    h(`div`,{className:`as-head`,title:t.pickHelp},h(`span`,{className:`as-muted`},t.pickByTag),
      ...tags.map(tag=>h(Button,{key:tag,label:tag,small:true,pressed:choice?.tag===tag,disabled:choice?.loading===true,onClick:()=>pick(tag),testId:`pick-tag`}))),
    choice?h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`6px`},'data-testid':`pick-result`},
      choice.loading?h(`div`,{className:`as-muted`},t.loading)
      :choice.error?h(Problem,{t,error:choice.error,className:`as-note`})
      :result.candidates.length===0?h(`div`,{className:`as-muted`},t.pickNone)
      :h(React.Fragment,null,
        h(`div`,{className:`as-muted`},t.pickRanked),
        h(`div`,{className:`as-scroll`,style:{maxHeight:`180px`}},...result.candidates.map((candidate,index)=>h(`div`,{key:candidate.host_id,className:`as-list-row as-pick-row`,'data-testid':`pick-candidate`,'data-host':candidate.name},
          h(`span`,{className:`as-title`,style:{fontWeight:500,whiteSpace:`nowrap`}},candidate.name),
          index===0?h(`span`,{className:`as-chip`,'data-tone':`ok`},t.pickChosen):null,
          h(`span`,{className:`as-sub as-grow`,title:facts(candidate.resources)},facts(candidate.resources)||`—`),
          h(Button,{label:t.pickUse,small:true,disabled:candidate.host_id===selected,onClick:()=>onUse(candidate.host_id),testId:`pick-use`}))))),
      result&&result.excluded.length>0?h(`div`,{className:`as-muted`},`${t.pickSkipped}: ${result.excluded.map(entry=>`${entry.name} (${entry.detail??entry.reason})`).join(`, `)}`):null):null);
}

function AddWorkspace({t,hosts,presetHost,run,busy,onDone,onClose,onOpened,go}) {
  const ready=hosts.filter(host=>host.state===`ready`);
  const [form,setForm]=useState({host_id:presetHost??``,root:``,name:``});
  const [picker,setPicker]=useState(null);
  const set=key=>value=>setForm(current=>({...current,[key]:value}));
  const hostId=ready.some(host=>host.host_id===form.host_id)?form.host_id:ready[0]?.host_id??``;
  const pending=busy===`open`;
  const canOpen=!pending&&hostId!==``&&form.root.trim()!==``&&form.name.trim()!==``;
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
  const open=()=>{
    if(!canOpen) return;
    const name=form.name.trim();
    run(`open`,async()=>{
      await call(`workspace.create`,{host_id:hostId,root:form.root.trim(),name});
      setForm({host_id:hostId,root:``,name:``});setPicker(null);
      await onDone();
      onOpened?.(name);
      onClose();
    });
  };
  return h(`form`,{className:`as-card`,'data-testid':`add-workspace`,noValidate:true,onSubmit:event=>{event.preventDefault();open();}},
    h(`div`,{className:`as-head`},h(`strong`,{className:`as-title as-grow`},t.addWorkspace),h(Button,{label:t.cancel,variant:`ghost`,small:true,onClick:onClose,testId:`add-workspace-close`})),
    ready.length===0?h(`div`,{className:`as-head`},h(`span`,{className:`as-muted`},t.noReadyHost),h(Button,{label:t.goHosts,small:true,onClick:()=>go(`hosts`),testId:`go-hosts`})):h(`div`,{className:`as-form`},
      h(Field,{label:t.host},h(`select`,{className:`as-input`,value:hostId,onChange:event=>{set(`host_id`)(event.target.value);setPicker(null);},'data-testid':`workspace-host`},
        ...ready.map(host=>h(`option`,{key:host.host_id,value:host.host_id},`${host.name}${host.tags.length?` · ${host.tags.join(`, `)}`:``}`)))),
      h(PickByTag,{t,hosts,selected:hostId,onUse:id=>{set(`host_id`)(id);setPicker(null);}}),
      h(Field,{label:t.root,wide:true},h(`div`,{className:`as-actions`,style:{flexWrap:`nowrap`}},
        h(TextInput,{value:form.root,onChange:set(`root`),testId:`workspace-root`,placeholder:`/home/me/project`,autoFocus:true}),
        h(Button,{label:t.browse,disabled:!hostId,onClick:()=>browse(form.root.trim().startsWith(`/`)?form.root.trim():undefined),testId:`workspace-browse`}))),
      picker?h(`div`,{className:`as-wide`},h(DirectoryPicker,{t,picker,browse,use:choose,close:()=>setPicker(null)})):null,
      h(Field,{label:t.workspaceName},h(TextInput,{value:form.name,onChange:set(`name`),testId:`workspace-name`}))),
    ready.length===0?null:h(`div`,{className:`as-actions`},
      h(Button,{label:pending?t.opening:t.open,variant:`primary`,submit:true,disabled:!canOpen,testId:`workspace-open`})));
}

// ---------------------------------------------------------------------------------------------------- the page
const TABS=[`workspaces`,`hosts`,`profiles`];
const remembered={
  get:()=>{try {return globalThis.sessionStorage?.getItem(`agent-studio-tab`);} catch {return null;}},
  set:value=>{try {globalThis.sessionStorage?.setItem(`agent-studio-tab`,value);} catch { /* storage blocked: the tab is simply not remembered */ }},
};

function Empty({text,children}) {
  return h(`div`,{className:`as-empty`},h(`div`,null,text),children);
}
function SectionHead({title,count,children}) {
  return h(`div`,{className:`as-section-head`},h(`h3`,null,title),count===undefined?null:h(`span`,{className:`as-count`},String(count)),h(`span`,{className:`as-grow`}),children);
}

// What to do first, in order, with the next step's button: shown while there is no workspace yet.
function Steps({t,data,go,openForm}) {
  const hostReady=data.hosts.some(host=>host.state===`ready`);
  const current=!hostReady?1:data.workspaces.length===0?2:3;
  const action=number=>number!==current?null
    :number===1?(data.hosts.length===0?h(Button,{label:t.registerHost,variant:`primary`,onClick:()=>go(`hosts`,{register:true}),testId:`steps-register`}):h(Button,{label:t.goHosts,variant:`primary`,onClick:()=>go(`hosts`),testId:`steps-hosts`}))
    :number===2?h(Button,{label:t.openDirectory,variant:`primary`,onClick:openForm,testId:`steps-open`}):null;
  return h(`div`,{className:`as-card`,'data-testid':`getting-started`},
    h(`strong`,null,t.gettingStarted),
    ...[[1,t.step1,t.step1Hint],[2,t.step2,t.step2Hint],[3,t.step3,t.step3Hint]].map(([number,title,hint])=>
      h(`div`,{key:number,style:{display:`flex`,gap:`12px`,alignItems:`flex-start`,opacity:number>current?.65:1},'data-step':String(number),'data-state':number<current?`done`:number===current?`current`:`todo`},
        h(`span`,{className:`as-step`,'aria-hidden':true},number<current?`✓`:String(number)),
        h(`div`,{style:{display:`flex`,flexDirection:`column`,gap:`4px`,minWidth:0,alignItems:`flex-start`}},h(`strong`,null,title),h(`span`,{className:`as-muted`},hint),action(number)))));
}

function WorkspacesTab({t,data,hostName,run,busy,load,go,intent,consumeIntent}) {
  const [adding,setAdding]=useState(Boolean(intent?.openDirectory));
  const [preset]=useState(intent?.host_id);
  const [opened,setOpened]=useState(null);
  const [hostFilter,setHostFilter]=useState(``);
  const [query,setQuery]=useState(``);
  useEffect(()=>{if(intent) consumeIntent();},[]);
  const empty=data.loaded&&data.workspaces.length===0;
  const needle=query.trim().toLowerCase();
  const shown=data.workspaces.filter(workspace=>(!hostFilter||workspace.host_id===hostFilter)&&(!needle||`${workspace.name} ${workspace.remote_root}`.toLowerCase().includes(needle)));
  const withWorkspaces=data.hosts.filter(host=>data.workspaces.some(workspace=>workspace.host_id===host.host_id));
  const filterHosts=withWorkspaces.length>1,filterText=data.workspaces.length>8;
  const open=h(Button,{label:t.openDirectory,variant:`primary`,onClick:()=>setAdding(true),testId:`add-workspace-open`});
  return h(`div`,{className:`as-section`},
    h(SectionHead,{title:t.workspaces,count:data.workspaces.length},adding||empty?null:open),
    opened?h(`div`,{className:`as-note`,'data-tone':`ok`,role:`status`,'data-testid':`opened-note`,style:{display:`flex`,gap:`10px`,alignItems:`flex-start`}},
      h(`span`,{className:`as-grow`},t.opened(opened)),h(Button,{label:t.dismiss,small:true,variant:`ghost`,onClick:()=>setOpened(null),testId:`opened-dismiss`})):null,
    adding?h(AddWorkspace,{t,hosts:data.hosts,presetHost:preset,run,busy,onDone:load,onClose:()=>setAdding(false),onOpened:setOpened,go}):null,
    (filterHosts||filterText)&&!empty?h(`div`,{className:`as-actions`,'data-testid':`workspace-filters`},
      filterHosts?h(`select`,{className:`as-input`,value:hostFilter,onChange:event=>setHostFilter(event.target.value),'data-testid':`workspace-host-filter`,'aria-label':t.host},
        h(`option`,{value:``},t.allHosts),...withWorkspaces.map(host=>h(`option`,{key:host.host_id,value:host.host_id},host.name))):null,
      filterText?h(`div`,{style:{flex:`1 1 200px`}},h(TextInput,{value:query,onChange:setQuery,testId:`workspace-search`,placeholder:t.searchWorkspaces})):null):null,
    !data.loaded?h(`div`,{className:`as-muted`},t.loading)
      :empty?(adding?null:h(Steps,{t,data,go,openForm:()=>setAdding(true)}))
      :shown.length===0?h(`div`,{className:`as-muted`},t.noMatches)
      :shown.map(workspace=>h(WorkspaceRow,{key:workspace.workspace_id,t,workspace,hostName:hostName(workspace.host_id),run,busy,onDone:load})));
}

function HostsTab({t,data,run,busy,load,go,intent,consumeIntent,openHere}) {
  const [adding,setAdding]=useState(Boolean(intent?.register));
  useEffect(()=>{if(intent) consumeIntent();},[]);
  const open=h(Button,{label:t.registerHost,variant:`primary`,onClick:()=>setAdding(true),testId:`register-host-open`});
  const empty=data.loaded&&data.hosts.length===0;
  return h(`div`,{className:`as-section`},
    h(SectionHead,{title:t.hosts,count:data.hosts.length},adding||empty?null:open),
    adding?h(RegisterHost,{t,run,busy,onDone:load,onClose:()=>setAdding(false)}):null,
    !data.loaded?h(`div`,{className:`as-muted`},t.loading)
      :empty?(adding?null:h(Empty,{text:t.noHosts},open))
      :data.hosts.map(host=>h(HostRow,{key:host.host_id,t,host,workspaces:data.workspaces,profiles:data.profiles,checks:data.checks,run,busy,onDone:load,go,openHere})));
}

function ProfilesTab({t,data,hostName,run,busy,load}) {
  const [adding,setAdding]=useState(false);
  const open=h(Button,{label:t.newProfile,variant:`primary`,onClick:()=>setAdding(true),testId:`new-profile-open`});
  const empty=data.loaded&&data.profiles.length===0;
  return h(`div`,{className:`as-section`},
    h(SectionHead,{title:t.profiles,count:data.profiles.length},
      h(`div`,{className:`as-actions`},h(ProfileDocuments,{t,run,busy,onDone:load}),adding?null:open)),
    h(`div`,{className:`as-muted`},`${t.profilesHint} ${t.profilesApply}`),
    h(`div`,{className:`as-note`,'data-tone':`warn`,'data-testid':`token-note`},t.tokenNote),
    adding?h(NewProfile,{t,run,busy,onDone:load,onClose:()=>setAdding(false)}):null,
    !data.loaded?h(`div`,{className:`as-muted`},t.loading)
      :empty?(adding?null:h(Empty,{text:t.noProfiles}))
      :data.profiles.map(profile=>h(ProfileRow,{key:profile.profile_id,t,profile,hostNames:hostName,run,busy,onDone:load})));
}

function Panel() {
  const t=dictionary();
  const [data,setData]=useState({hosts:[],workspaces:[],profiles:[],checks:{},loaded:false});
  const [error,setError]=useState(null);
  const [loadError,setLoadError]=useState(null);
  const [busy,setBusy]=useState(null);
  const [tab,setTab]=useState(()=>{const saved=remembered.get();return TABS.includes(saved)?saved:`workspaces`;});
  const [intent,setIntent]=useState(null);
  const alive=useRef(true);
  const load=useCallback(async()=>{
    try {
      const [hosts,workspaces,profiles]=await Promise.all([call(`host.list`),call(`workspace.list`),call(`profile.list`)]);
      // Whether the profile a host uses has all its credentials: a host whose profile lacks one cannot start Claude Code or Codex.
      const used=[...new Set(hosts.map(host=>host.profile_id).filter(Boolean))];
      const checked=await Promise.all(used.map(id=>call(`profile.check`,{profile_id:id}).then(result=>[id,result],()=>null)));
      if(alive.current) {setData({hosts,workspaces,profiles,checks:Object.fromEntries(checked.filter(Boolean)),loaded:true});setLoadError(null);}
    } catch(failure) {
      // A failed refresh is shown until the next one works; it must not outlive the problem.
      if(alive.current) setLoadError(failure);
    }
  },[]);
  useEffect(()=>{
    alive.current=true;load();
    const timer=setInterval(load,POLL_MS);
    return ()=>{alive.current=false;clearInterval(timer);};
  },[load]);
  const go=(name,next)=>{setIntent(next??null);setTab(name);remembered.set(name);};
  const consumeIntent=useCallback(()=>setIntent(null),[]);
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
  const hostsReady=data.hosts.filter(host=>host.state===`ready`).length;
  const connected=data.workspaces.filter(workspace=>workspace.connection?.state===`connected`).length;
  const badHosts=data.hosts.filter(host=>host.state===`failed`||host.state===`suspended`).length;
  const badWorkspaces=data.workspaces.filter(workspace=>[`suspended`,`disconnected`].includes(workspace.connection?.state??`disconnected`)).length;
  const attention=badHosts+badWorkspaces;
  const counts={workspaces:data.workspaces.length,hosts:data.hosts.length,profiles:data.profiles.length};
  const problem=error??loadError;
  const common={t,data,run,busy,load,go,intent,consumeIntent};
  return h(`div`,{className:`as-page`,'data-testid':`agent-studio-panel`},
    h(`style`,null,CSS),
    h(`div`,{className:`as-wrap`},
      h(`div`,{className:`as-top`},
        h(`h2`,{className:`as-h1`},t.title),
        data.loaded?h(`div`,{className:`as-summary`,'data-testid':`summary`},
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.hosts.length&&hostsReady===data.hosts.length?`ok`:undefined}),t.sumHosts(hostsReady,data.hosts.length)),
          h(`span`,{className:`as-pill`},h(`span`,{className:`as-dot`,'data-tone':data.workspaces.length&&connected===data.workspaces.length?`ok`:undefined}),t.sumWorkspaces(connected,data.workspaces.length)),
          attention>0?h(`button`,{type:`button`,className:`as-pill`,'data-testid':`summary-attention`,onClick:()=>go(badWorkspaces>0?`workspaces`:`hosts`)},h(`span`,{className:`as-dot`,'data-tone':`bad`}),t.sumAttention(attention)):null):null),
      problem?h(`div`,{className:`as-banner`,role:`alert`},
        h(Problem,{t,error:problem,testId:`error`,className:`as-grow`}),
        h(Button,{label:t.dismiss,small:true,variant:`ghost`,onClick:()=>{setError(null);setLoadError(null);},testId:`error-dismiss`})):null,
      h(`div`,{className:`as-tabs`,role:`tablist`},
        ...TABS.map(name=>h(`button`,{key:name,type:`button`,role:`tab`,className:`as-tab`,'aria-selected':String(tab===name),'data-testid':`tab-${name}`,onClick:()=>go(name)},
          t[name],h(`span`,{className:`as-count`},String(counts[name]))))),
      tab===`workspaces`?h(WorkspacesTab,{...common,hostName})
        :tab===`hosts`?h(HostsTab,{...common,openHere:hostId=>go(`workspaces`,{openDirectory:true,host_id:hostId})})
        :h(ProfilesTab,{...common,hostName})));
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
