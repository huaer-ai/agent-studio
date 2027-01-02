// Global Cmd+K / Ctrl+K Command Palette & Keyboard Shortcuts Suite for Agent Studio across the dsh shell.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use PALETTE_ prefix.
import { ksHandleGlobalKey, ksLoadMru, ksRecordMru, ksRenderHelpOverlay } from './keyboard-shortcuts.mjs';

const PALETTE_LISTENERS = new Set();

export function triggerCommandPalette(snapshot = null) {
  for (const fn of PALETTE_LISTENERS) {
    try { fn(snapshot); } catch { /* ignore */ }
  }
}

/** Build flat, categorized command items from live Studio state (hosts, workspaces, runs). */
export function buildPaletteCommands({ data = {}, isZh = false, handlers = {} } = {}) {
  const tr = (zh, en) => (isZh ? zh : en);
  const items = [];
  const nav = (id, title, subtitle, keywords, run) => items.push({
    id, group: tr('导航与视图', 'Navigation'), title, subtitle, keywords, run,
  });

  if (handlers.startSuperAgent) {
    items.push({
      id: 'act-super-agent', group: tr('快捷操作', 'Quick Actions'), tone: 'ok',
      title: tr('打开常驻个人助手（Super Agent）', 'Open Resident Personal Assistant (Super Agent)'),
      subtitle: tr('复用单例常驻会话（自动注入长期记忆、定时巡检、受控跨会话推进与多机编排）', 'Reopen singleton resident assistant (live memory, schedules, controlled followup & fleet orchestration)'),
      keywords: 'super agent assistant orchestrator fleet 常驻 助手 总控 超级 编排', run: () => handlers.startSuperAgent(),
    });
  }
  if (handlers.newSuperAgentThread) {
    items.push({
      id: 'act-super-agent-new', group: tr('快捷操作', 'Quick Actions'),
      title: tr('新建独立 Super Agent 会话线程', 'New Independent Super Agent Thread'),
      subtitle: tr('在常驻助手工作区中开启一个全新的并行编排线程', 'Start a fresh parallel orchestration thread in the assistant workspace'),
      keywords: 'new super agent thread fresh 新建 独立 总控 线程', run: () => handlers.newSuperAgentThread(),
    });
  }
  if (handlers.openInbox) {
    items.push({
      id: 'act-fleet-inbox', group: tr('快捷操作', 'Quick Actions'), tone: 'ok',
      title: tr('多机注意力收件箱（待审批 / 失败 PR / 未阅收尾）', 'Fleet Attention Inbox (Approvals / PRs / Unread)'),
      subtitle: tr('在右侧工作台集中分诊并一键跳转会话或收尾已阅任务', 'Triage approvals, failing PRs & unread runs in right sidebar'),
      keywords: 'inbox triage attention unread approvals pr settle 收件箱 待审批 待阅 收尾 通知', run: () => handlers.openInbox(),
    });
  }
  if (handlers.openWorkbenchSection) {
    for (const [sec, zhTitle, enTitle, kw] of [
      ['diff', '± 打开 Git 变更与审阅 (Git Diff)', '± Open Git Diff & Review', 'git diff review commit stage 变更 差异 提交 审阅'],
      ['pr', '打开 PR 交付与 CI 追踪 (PR)', 'Open PR Delivery & CI Checks', 'pr pull request ci checks merge 拉取请求 交付 检查'],
      ['runs', '打开运行树与日志回放 (Runs)', 'Open Run Tree & Live Logs', 'runs tree logs replay inspector 运行 日志 回放'],
      ['verify', '打开只读机械验证 (:ro Verifier)', 'Open Read-Only Verifier (:ro)', 'verify verifier ro audit 验证 只读 审查'],
      ['scripts', '▶ 打开工作区脚本 (Scripts)', '▶ Open Workspace Scripts', 'scripts dev build test 脚本 命令'],
      ['race', '打开并行赛马对比 (Race)', 'Open Parallel Agent Race', 'race compare parallel multi 赛马 并行 对比'],
      ['worktree', '打开工作树派生/结算 (Worktree)', 'Open Git Worktree Spawn/Settle', 'worktree branch settle 工作树 分支'],
      ['preview', '打开零打洞端口预览 (Preview)', 'Open Zero-Hole Port Preview', 'preview port web localhost 预览 端口'],
      ['terminal', '>_ 打开工作区 PTY 终端 (Shell)', '>_ Open Workspace PTY Shell', 'shell terminal pty bash 终端'],
    ]) {
      items.push({
        id: `wb-${sec}`,
        group: tr('右侧工作台', 'Workbench'),
        title: tr(zhTitle, enTitle),
        subtitle: tr('在右侧边栏打开当前会话工作台', 'Open in right sidebar workbench'),
        keywords: kw,
        run: () => handlers.openWorkbenchSection(sec),
      });
    }
  }
  nav('nav-runs-board', tr('任务看板（多主机 Kanban）', 'Runs · Multi-Host Kanban Board'),
    tr('按待审批 / 运行中 / 待审阅 / 已完成分列浏览', '4-column board across all hosts'),
    'kanban board runs tasks 看板 任务', () => handlers.openRunsBoard?.());
  nav('nav-runs-list', tr('运行中与待审批列表', 'Runs · List View'),
    tr('查看全部 AgentRun、日志、Diff 与费用', 'Inspect active runs, diffs, usage & history'),
    'runs agents approvals diff usage 运行 审批 费用', () => handlers.openTab?.('runs', { view: 'list' }));
  nav('nav-workspaces', tr('工作区与 Worktree', 'Workspaces & Worktrees'),
    tr('管理远程目录、隔离沙箱与 Worktree 清理', 'Manage remote folders, sandboxes & worktrees'),
    'workspaces sandbox worktree 工作区 沙箱', () => handlers.openTab?.('workspaces', { view: 'workspaces' }));
  nav('nav-projects', tr('项目与全栈预算边界', 'Projects & Budget Boundaries'),
    tr('创建项目、绑定工作区、配置单项目硬熔断与 Playbook 白名单', 'Group workspaces into Projects with USD caps & isolation'),
    'projects budget boundary isolation layer3 项目 预算 边界', () => handlers.openTab?.('workspaces', { view: 'projects' }));
  nav('nav-hosts', tr('执行主机池', 'Execution Hosts'),
    tr('查看在线主机、架构、Docker 与接入命令', 'Inspect connected hosts, arch & bootstrap'),
    'hosts daemon ssh ws 主机', () => handlers.openTab?.('hosts'));
  nav('nav-agents', tr('代码智能体与订阅登录', 'Code Agents & Subscriptions'),
    tr('管理 Claude Code / Codex / Antigravity / OpenCode 订阅、代理对齐与模型同步', 'Manage Claude/Codex/Antigravity/OpenCode auth & model sync'),
    'agents subscriptions login claude codex agy opencode 订阅 登录 智能体', () => handlers.openTab?.('agents'));
  nav('nav-profiles', tr('配置档案与 M8 Harness 预设', 'Profiles & M8 Harness Presets'),
    tr('配置模型、MCP、出网分流与 grok-build / muse-code 等预设', 'Models, MCP, egress & harness presets'),
    'profiles harness grok muse cursor kimi pi 配置 档案', () => handlers.openTab?.('profiles'));
  nav('nav-autopilot', tr('Autopilot 与只读 Verifier', 'Autopilot & :ro Verifier'),
    tr('定时/Webhook 自动化规则与独立校验', 'Scheduled/Webhook rules & read-only verifier'),
    'autopilot verifier cron webhook 自动化 校验', () => handlers.openTab?.('autopilot', { view: 'rules' }));
  nav('nav-workflows', tr('Playbook 与多阶段编排', 'Playbooks & Async Workflows'),
    tr('导入声明式 Playbook 模板并启动可断点续跑的多阶段任务编排', 'Register declarative Playbooks and launch persistent WorkflowRuns'),
    'playbook workflow orchestration dag pipeline layer2 编排 工作流 模板', () => handlers.openTab?.('autopilot', { view: 'workflows' }));
  nav('nav-notify', tr('移动端与 IM 审批', 'Mobile & IM Approvals'),
    tr('原生客户端、WebPush、飞书 / Slack / Telegram / 钉钉渠道', 'Native app, WebPush & Feishu/Slack/Telegram/DingTalk'),
    'notify mobile pwa android im feishu slack telegram dingtalk 通知 审批 移动端', () => handlers.openTab?.('notify', { view: 'mobile' }));
  nav('nav-assistant', tr('个人助手 · 晨报、检查点与记忆', 'Personal Assistant · Digest, Checkpoints & Memory'),
    tr('查看脱敏晨报、只读分诊队列、过夜检查点与长期偏好记忆', 'Morning digest, read-only triage queue, overnight checkpoints & memory'),
    'assistant digest triage checkpoint memory overnight layer1 助手 晨报 分诊 检查点 记忆 过夜', () => handlers.openTab?.('notify', { view: 'assistant' }));

  items.push({
    id: 'act-mobile-pwa',
    group: tr('快捷操作', 'Quick Actions'),
    title: tr('打开随身审批 Mobile PWA', 'Open Mobile Approval PWA'),
    subtitle: '/agent-studio-mobile/',
    keywords: 'mobile pwa approve 手机 随身审批',
    run: () => {
      if (handlers.openMobilePwa) handlers.openMobilePwa();
      else globalThis.window?.open?.('/agent-studio-mobile/', '_blank', 'noopener,noreferrer');
    },
  });
  if (handlers.refresh) {
    items.push({
      id: 'act-refresh',
      group: tr('快捷操作', 'Quick Actions'),
      title: tr('立即刷新主机、工作区与运行状态', 'Refresh Hosts, Workspaces & Runs'),
      subtitle: tr('重新拉取控制面实时快照', 'Fetch latest control-plane state'),
      keywords: 'refresh reload sync 刷新 同步',
      run: () => handlers.refresh(),
    });
  }

  const hosts = Array.isArray(data.hosts) ? data.hosts : [];
  const hostById = new Map(hosts.map(x => [x.host_id, x]));
  const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
  const wsById = new Map(workspaces.map(w => [w.workspace_id, w]));
  const liveRuns = Array.isArray(data.runs) ? data.runs : [];
  const histRuns = Array.isArray(data.historyRuns) ? data.historyRuns : [];
  const runMap = new Map();
  for (const r of histRuns) if (r?.run_id) runMap.set(r.run_id, r);
  for (const r of liveRuns) if (r?.run_id) runMap.set(r.run_id, r);
  const runs = [...runMap.values()];

  const sortedRuns = [...runs].sort((a, b) => {
    const score = r => (r.pending_approval_id ? 4 : r.state === 'running' ? 3 : r.state === 'failed' ? 2 : (!r.read_at && r.state === 'completed' ? 1 : 0));
    return score(b) - score(a);
  });
  const runStateZh = { running: '运行中', starting: '启动中', awaiting_approval: '待审批', completed: '已完成', failed: '失败', interrupted: '已中止', queued: '排队中' };
  for (const r of sortedRuns.slice(0, 15)) {
    const ws = wsById.get(r.environment_id);
    const host = ws ? hostById.get(ws.host_id) : null;
    const isUnreadDone = !r.read_at && r.state === 'completed';
    const rawState = r.state ?? 'run';
    const stateLabel = isZh ? (runStateZh[rawState] ?? rawState) : rawState;
    const tag = r.pending_approval_id ? tr('待审批', 'APPROVAL') : (isUnreadDone ? tr('未阅完成', 'UNREAD') : stateLabel);
    items.push({
      id: `run:${r.run_id}`,
      group: tr('代理运行', 'Runs'),
      title: `${r.label || r.backend || 'run'} · ${r.run_id.slice(0, 14)}`,
      subtitle: `[${tag}] ${host?.name ? `${host.name} / ` : ''}${ws?.name ?? r.environment_id}${r.model ? ` · ${r.model}` : ''}`,
      keywords: `${r.run_id} ${r.backend ?? ''} ${r.model ?? ''} ${r.label ?? ''} ${r.state ?? ''} ${ws?.name ?? ''} ${host?.name ?? ''}`,
      tone: r.pending_approval_id || r.state === 'failed' ? 'bad' : r.state === 'running' ? 'warn' : undefined,
      run: () => handlers.openRun?.(r),
    });
  }

  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  for (const s of sessions.slice(0, 20)) {
    const loc = [s.host_name, s.workspace_name, s.branch ? `⎇ ${s.branch}` : ''].filter(Boolean).join(' / ');
    const badge = s.pending_approval ? tr('待审批', 'APPROVAL') : (s.run_state === 'running' ? tr('运行中', 'RUNNING') : (s.pinned ? '★' : ''));
    items.push({
      id: `sess:${s.session_id}`,
      group: tr('跨主机对话', 'Sessions'),
      title: `${s.pinned ? '★ ' : ''}${s.title || s.session_id.slice(0, 14)}`,
      subtitle: `${badge ? `[${badge}] ` : ''}${loc || (s.is_super_agent ? 'Super Agent' : s.session_id.slice(0, 12))}${s.model ? ` · ${s.model.split('/').pop()}` : ''}`,
      keywords: `session thread chat 对话 会话 ${s.session_id} ${s.title ?? ''} ${s.workspace_name ?? ''} ${s.host_name ?? ''} ${s.branch ?? ''} ${s.backend ?? ''} ${s.model ?? ''} ${s.pinned ? 'pinned star 置顶' : ''}`,
      tone: s.pending_approval ? 'bad' : (s.run_state === 'running' ? 'ok' : (s.pinned ? 'warn' : undefined)),
      run: () => handlers.openSession?.(s.session_id),
    });
  }

  for (const ws of workspaces.slice(0, 25)) {
    const host = hostById.get(ws.host_id);
    const connected = ws.state === 'ready' && ws.connection?.state === 'connected';
    items.push({
      id: `ws:${ws.workspace_id}`,
      group: tr('工作区', 'Workspaces'),
      title: ws.name || ws.workspace_id,
      subtitle: `${host?.name ?? ws.host_id} · ${ws.kind === 'sandbox' ? tr('沙箱', 'Sandbox') : tr('远程目录', 'Host')}${ws.worktree?.branch ? ` · ${ws.worktree.branch}` : ''}${connected ? '' : tr('（未连接）', ' (offline)')}`,
      keywords: `${ws.workspace_id} ${ws.name ?? ''} ${host?.name ?? ''} ${ws.worktree?.branch ?? ''} ${ws.kind ?? ''}`,
      tone: connected ? 'ok' : 'warn',
      run: () => handlers.openWorkspace?.(ws),
    });
  }

  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  for (const tk of tasks.filter(x => x && x.status !== 'cancelled').slice(0, 20)) {
    items.push({
      id: `task:${tk.task_id}`, group: tr('任务', 'Tasks'), title: tk.title || tk.task_id,
      subtitle: `[${tk.live_pr_ci ? `PR · ${tk.live_pr_ci}` : tk.status}]${tk.assignee_label ? ` · ${tk.assignee_label}` : ''}${tk.workspace_name ? ` · ${tk.workspace_name}` : ''}`,
      keywords: `task issue kanban 任务 看板 ${tk.task_id} ${tk.title ?? ''} ${tk.status ?? ''} ${tk.assignee_label ?? ''} ${tk.workspace_name ?? ''}`,
      tone: tk.status === 'waiting_human' || tk.status === 'blocked' ? 'warn' : (tk.status === 'done' ? 'ok' : undefined),
      run: () => (handlers.openTask ? handlers.openTask(tk) : handlers.openTab?.('work', { taskId: tk.task_id })),
    });
  }
  for (const pr of (Array.isArray(data.projects) ? data.projects : []).filter(p => p && p.state !== 'archived').slice(0, 12)) {
    items.push({
      id: `proj:${pr.project_id}`, group: tr('项目', 'Projects'), title: pr.name || pr.project_id,
      subtitle: `${(pr.workspace_ids ?? []).length} ${tr('个工作区', 'workspaces')}`,
      keywords: `project 项目 ${pr.project_id} ${pr.name ?? ''}`,
      run: () => (handlers.openProject ? handlers.openProject(pr) : handlers.openTab?.('work', { workProjectId: pr.project_id })),
    });
  }
  for (const pb of (Array.isArray(data.playbooks) ? data.playbooks : []).slice(0, 10)) {
    items.push({
      id: `pb:${pb.playbook_id}`, group: tr('编排模板', 'Playbooks'), title: pb.name || pb.playbook_id,
      subtitle: pb.description || pb.playbook_id,
      keywords: `playbook workflow 编排 模板 ${pb.playbook_id} ${pb.name ?? ''}`,
      run: () => (handlers.openPlaybook ? handlers.openPlaybook(pb) : handlers.openTab?.('workflows')),
    });
  }

  for (const host of hosts.slice(0, 15)) {
    items.push({
      id: `host:${host.host_id}`,
      group: tr('执行主机', 'Hosts'),
      title: host.name || host.host_id,
      subtitle: `${host.daemon_online ? tr('在线', 'Online') : tr('离线', 'Offline')}${host.arch ? ` · ${host.arch}` : ''}${Array.isArray(host.tags) && host.tags.length ? ` · ${host.tags.join(', ')}` : ''}`,
      keywords: `${host.host_id} ${host.name ?? ''} ${host.arch ?? ''} ${(host.tags ?? []).join(' ')}`,
      tone: host.daemon_online ? 'ok' : 'warn',
      run: () => handlers.openHost?.(host),
    });
  }
  return items;
}

/** Rank and filter palette commands by whitespace-separated query tokens. */
export function filterPaletteCommands(items, query = '') {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return items;
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const item of items) {
    const title = String(item.title ?? '').toLowerCase();
    const sub = String(item.subtitle ?? '').toLowerCase();
    const kw = String(item.keywords ?? '').toLowerCase();
    const hay = `${title} ${sub} ${kw}`;
    let ok = true, score = 0;
    for (const tok of tokens) {
      if (!hay.includes(tok)) { ok = false; break; }
      if (title.startsWith(tok)) score += 30;
      else if (title.includes(tok)) score += 20;
      else if (sub.includes(tok)) score += 10;
      else score += 5;
    }
    if (ok) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(x => x.item);
}

export function createCommandPalette({ React, call, isZh, readTimeoutMs = 5000, handlers = {} }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function StudioCommandPalette({ liveData = null } = {}) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [fetchedData, setFetchedData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [fetchError, setFetchError] = useState(false);
    const [helpOpen, setHelpOpen] = useState(false);
    const inputRef = useRef(null);
    const listRef = useRef(null);
    const prevFocusRef = useRef(null);
    const openRef = useRef(false);
    const helpOpenRef = useRef(false);
    helpOpenRef.current = helpOpen;
    const handlersRef = useRef(handlers);
    handlersRef.current = handlers;

    const openPalette = snapshot => {
      prevFocusRef.current = globalThis.document?.activeElement ?? null;
      if (snapshot) setFetchedData(snapshot);
      setQuery('');
      setSelectedIdx(0);
      setFetchError(false);
      openRef.current = true;
      setOpen(true);
    };
    const closePalette = ({ restoreFocus = true } = {}) => {
      openRef.current = false;
      setOpen(false);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (restoreFocus && prev && typeof prev.focus === 'function') setTimeout(() => { try { prev.focus(); } catch { /* ignore */ } }, 0);
    };

    useEffect(() => {
      const onTrigger = snap => openPalette(snap);
      PALETTE_LISTENERS.add(onTrigger);
      const onKey = ev => {
        if (!ev || ev.isComposing || ev.keyCode === 229) return;
        const key = String(ev.key ?? '').toLowerCase();
        if (ev.key === 'Escape' && openRef.current) {
          ev.preventDefault();
          ev.stopPropagation();
          closePalette();
          return;
        }
        if (ev.defaultPrevented || ev.shiftKey || ev.altKey) return;
        if ((ev.metaKey || ev.ctrlKey) && key === 'k') {
          const target = ev.target;
          if (target?.closest?.('.xterm, .as-term-screen')) return;
          ev.preventDefault();
          ev.stopPropagation();
          setHelpOpen(false);
          if (openRef.current) closePalette();
          else openPalette(null);
          return;
        }
        ksHandleGlobalKey(ev, handlersRef.current, { paletteOpen: openRef.current, helpOpen: helpOpenRef.current, setHelpOpen });
      };
      // Capture phase ensures Cmd/Ctrl+K works even while the DSH chat composer textarea has focus.
      globalThis.window?.addEventListener?.('keydown', onKey, true);
      return () => {
        PALETTE_LISTENERS.delete(onTrigger);
        globalThis.window?.removeEventListener?.('keydown', onKey, true);
      };
    }, []);

    useEffect(() => {
      if (!open) return;
      setTimeout(() => { try { inputRef.current?.focus?.(); } catch { /* ignore */ } }, 0);
      if (liveData || typeof call !== 'function') return;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let cancelled = false;
      setLoading(true);
      setFetchError(false);
      const opts = { timeoutMs: readTimeoutMs, ...(ctrl ? { signal: ctrl.signal } : {}) };
      const wrap = p => p.then(value => ({ ok: true, value }), () => ({ ok: false }));
      Promise.all([
        wrap(call('host.list', {}, opts)),
        wrap(call('workspace.list', { include_failed: true }, opts)),
        wrap(call('agent.list', {}, opts).then(r => r?.runs ?? [])),
        wrap(call('session.search', { limit: 25 }, opts).then(r => r?.sessions ?? [])),
        wrap(call('agent.history', { limit: 20 }, opts).then(r => r?.runs ?? [])),
        wrap(call('task.list', { include_closed: false, limit: 30 }, opts).then(r => r?.tasks ?? [])),
        wrap(call('project.list', {}, opts).then(r => r?.projects ?? [])),
        wrap(call('playbook.list', {}, opts).then(r => r?.playbooks ?? [])),
      ]).then(([hostsRes, wsRes, runsRes, sessRes, histRes, taskRes, projRes, pbRes]) => {
        if (cancelled) return;
        setFetchedData(prev => ({
          hosts: hostsRes.ok ? hostsRes.value : (prev?.hosts ?? []),
          workspaces: wsRes.ok ? wsRes.value : (prev?.workspaces ?? []),
          runs: runsRes.ok ? runsRes.value : (prev?.runs ?? []),
          sessions: sessRes.ok ? sessRes.value : (prev?.sessions ?? []),
          historyRuns: histRes.ok ? histRes.value : (prev?.historyRuns ?? []),
          tasks: taskRes.ok ? taskRes.value : (prev?.tasks ?? []),
          projects: projRes.ok ? projRes.value : (prev?.projects ?? []),
          playbooks: pbRes.ok ? pbRes.value : (prev?.playbooks ?? []),
        }));
        setFetchError(!hostsRes.ok && !wsRes.ok && !runsRes.ok);
        setLoading(false);
      });
      return () => { cancelled = true; ctrl?.abort(); setLoading(false); };
    }, [open, liveData]);

    useEffect(() => {
      if (!open) return;
      const activeEl = listRef.current?.querySelector?.('.as-palette-item.is-active');
      if (typeof activeEl?.scrollIntoView === 'function') activeEl.scrollIntoView({ block: 'nearest' });
    }, [open, selectedIdx, query]);

    const zh = typeof isZh === 'function' ? isZh() : Boolean(isZh);
    if (!open) return helpOpen ? ksRenderHelpOverlay(h, { zh, onClose: () => setHelpOpen(false) }) : null;
    const activeData = liveData ?? fetchedData ?? {};
    const allItems = buildPaletteCommands({ data: activeData, isZh: zh, handlers });
    const inlineTaskMatch = /^>\s*(?:task|t|任务)\s+(.+)$/i.exec(query.trim());
    const inlineItems = inlineTaskMatch && typeof call === 'function' ? [{
      id: 'inline-create-task', group: zh ? '即时创建' : 'Instant Action',
      title: zh ? `立即创建任务：${inlineTaskMatch[1].trim()}` : `Create task: ${inlineTaskMatch[1].trim()}`,
      subtitle: zh ? '创建后自动打开任务详情（可一键指派 Agent）' : 'Creates a todo task and opens detail',
      tone: 'ok',
      run: () => {
        void call('task.create', { title: inlineTaskMatch[1].trim(), status: 'todo', priority: 'normal' })
          .then(res => { if (res?.task) (handlers.openTask ? handlers.openTask(res.task) : handlers.openTab?.('work', { taskId: res.task.task_id })); })
          .catch(err => console.warn('palette inline task.create failed:', err?.message ?? err));
      },
    }] : [];
    const baseFiltered = inlineItems.length > 0 ? inlineItems : filterPaletteCommands(allItems, query);
    const mru = !query.trim() ? ksLoadMru() : [];
    const filtered = mru.length > 0
      ? [...baseFiltered].sort((a, b) => ((mru.indexOf(a.id) + 1 || 99) - (mru.indexOf(b.id) + 1 || 99)))
      : baseFiltered;
    const clampedIdx = filtered.length > 0 ? Math.min(selectedIdx, filtered.length - 1) : 0;
    const activeOptionId = filtered[clampedIdx] ? `as-pal-opt-${clampedIdx}` : undefined;

    const executeItem = item => {
      if (item?.id) ksRecordMru(item.id);
      closePalette({ restoreFocus: false });
      if (item && typeof item.run === 'function') item.run();
    };
    const onDialogKeyDown = ev => {
      if (ev.key !== 'Tab') return;
      const focusables = [...(ev.currentTarget?.querySelectorAll?.('input,button,[tabindex]:not([tabindex="-1"])') ?? [])]
        .filter(el => !el.disabled && el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = globalThis.document?.activeElement;
      if (ev.shiftKey && (active === first || !ev.currentTarget.contains(active))) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
    };
    const onInputKeyDown = ev => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); setSelectedIdx(filtered.length ? (clampedIdx + 1) % filtered.length : 0); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); setSelectedIdx(filtered.length ? (clampedIdx - 1 + filtered.length) % filtered.length : 0); }
      else if (ev.key === 'Home' && filtered.length) { ev.preventDefault(); setSelectedIdx(0); }
      else if (ev.key === 'End' && filtered.length) { ev.preventDefault(); setSelectedIdx(filtered.length - 1); }
      else if (ev.key === 'Enter' && filtered[clampedIdx]) { ev.preventDefault(); executeItem(filtered[clampedIdx]); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closePalette(); }
    };

    return h('div', {
      className: 'as-palette-backdrop',
      'data-testid': 'studio-command-palette-backdrop',
      onClick: ev => { if (ev.target === ev.currentTarget) closePalette(); },
    },
      h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
      h('div', {
        className: 'as-palette-dialog', role: 'dialog', 'aria-modal': 'true',
        'aria-label': zh ? 'Agent Studio 全局命令面板' : 'Agent Studio Command Palette',
        'data-testid': 'studio-command-palette',
        onKeyDown: onDialogKeyDown,
      },
        h('div', { className: 'as-palette-head' },
          h('input', {
            ref: inputRef, className: 'as-palette-input', type: 'search', value: query,
            role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'as-palette-listbox',
            'aria-activedescendant': activeOptionId,
            'aria-label': zh ? '搜索命令、对话、主机、工作区或运行' : 'Search commands, sessions, hosts, workspaces, or runs',
            placeholder: zh ? '搜索命令、对话、主机、工作区或运行…' : 'Jump to command, session, host, workspace, or run…',
            'data-testid': 'studio-command-palette-input',
            onChange: ev => { setQuery(ev.target.value); setSelectedIdx(0); },
            onKeyDown: onInputKeyDown,
          }),
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: closePalette, 'aria-label': zh ? '关闭' : 'Close', 'data-testid': 'studio-command-palette-close' }, 'Esc')),
        loading ? h('div', { className: 'as-muted as-palette-empty' }, zh ? '正在加载主机与任务…' : 'Loading hosts & runs…') : null,
        fetchError ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', style: { margin: '6px 10px 0' }, 'data-testid': 'studio-command-palette-fetch-error' }, zh ? '部分实时状态拉取失败，仍可执行快捷导航命令。' : 'Failed to refresh live fleet state; navigation commands remain available.') : null,
        filtered.length === 0
          ? h('div', { className: 'as-muted as-palette-empty', 'data-testid': 'studio-command-palette-empty' }, zh ? '未找到匹配命令。' : 'No matching commands.')
          : h('div', { ref: listRef, id: 'as-palette-listbox', className: 'as-palette-list', role: 'listbox' },
            ...filtered.map((item, idx) => h('button', {
              key: item.id, id: `as-pal-opt-${idx}`, type: 'button', role: 'option',
              'aria-selected': String(idx === clampedIdx),
              className: `as-palette-item${idx === clampedIdx ? ' is-active' : ''}`,
              'data-testid': `palette-item-${item.id}`,
              onMouseEnter: () => setSelectedIdx(idx),
              onClick: () => executeItem(item),
            },
              h('div', { className: 'as-palette-item-main' },
                item.tone ? h('span', { className: 'as-dot', 'data-tone': item.tone }) : null,
                h('span', { className: 'as-title' }, item.title),
                h('span', { className: 'as-chip' }, item.group)),
              item.subtitle ? h('div', { className: 'as-sub' }, item.subtitle) : null))),
        h('div', { className: 'as-palette-foot', 'data-testid': 'studio-command-palette-foot' },
          h('span', null, zh ? '↑↓ 选择 · Home/End 首尾 · Enter 执行 · Esc 关闭' : '↑↓ Navigate · Home/End · Enter Run · Esc Close'),
          h('span', { className: 'as-mono' }, `${filtered.length}`))));
  };
}
