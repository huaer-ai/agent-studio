// Multica-style Work, Project, Session & Task Hub (Wave H).
// Inlined into /agent-studio-assets/hosts-tab.mjs; top-level identifiers use `mw` / `MW_` prefix.
import { createMulticaTaskDetail } from './multica-task-detail.mjs';
import { createMulticaKanban } from './multica-kanban.mjs';
import { createMulticaWorkInbox } from './multica-work-inbox.mjs';

const MW_OPEN_SET = new Set(['todo', 'in_progress', 'waiting_human', 'blocked']);
const MW_WAIT_SET = new Set(['waiting_human', 'blocked']);
const MW_DONE_SET = new Set(['done', 'cancelled']);
const MW_STATUS_ZH = Object.freeze({ todo: '待办', in_progress: '进行中', waiting_human: '待你拍板', blocked: '阻塞', done: '已完成', cancelled: '已取消' });
const MW_STATUS_EN = Object.freeze({ todo: 'To-do', in_progress: 'In progress', waiting_human: 'Needs you', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' });
const MW_PRIO_ZH = Object.freeze({ high: '高', normal: '中', low: '低' });
const MW_PRIO_EN = Object.freeze({ high: 'High', normal: 'Med', low: 'Low' });

function mwIsZh(t) {
  return typeof t?.title === 'string' && /[\u4e00-\u9fff]/.test(t.title);
}

function mwShortKey(id) {
  const raw = String(id ?? '').replace(/^task[_-]?/i, '');
  return `T-${raw.slice(0, 6).toUpperCase() || 'NEW'}`;
}

function mwRelAge(iso, zh) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return zh ? '刚刚' : 'now';
  if (sec < 3600) return zh ? `${Math.floor(sec / 60)}分钟前` : `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return zh ? `${Math.floor(sec / 3600)}小时前` : `${Math.floor(sec / 3600)}h`;
  return zh ? `${Math.floor(sec / 86400)}天前` : `${Math.floor(sec / 86400)}d`;
}

function mwTone(status) {
  if (status === 'waiting_human' || status === 'blocked') return 'warn';
  if (status === 'in_progress' || status === 'done') return 'ok';
  return undefined;
}

function mwEmptyNewTask(projectId = '') {
  return { title: '', notes: '', project_id: projectId === '__none__' ? '' : (projectId || ''), environment_id: '', priority: 'normal', due_at: '', next_step: '' };
}

const MW_DRIFT_CODES = new Set(['checkpoint-head-drift', 'checkpoint-head-unverified']);

export function createWorkHubTab({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;
  const MulticaTaskDetail = createMulticaTaskDetail({ React, call, Badge, Button });
  const MulticaKanban = createMulticaKanban({ React });
  const MulticaWorkInbox = createMulticaWorkInbox({ React, Badge, Button, Empty });
  const readDisplayMode = () => {
    try { return globalThis.sessionStorage?.getItem?.('agent-studio-work-display') === 'board' ? 'board' : 'list'; }
    catch (err) { void err; return 'list'; }
  };

  return function WorkHubTab({
    t, data, run, busy, go, view = 'all', projectId = null, eventTick = 0,
    projects = [], onProjectsChanged, onDataMutated, openSession, openRunSession, onOpenAssistant, onSendPrompt,
  }) {
    const [tasks, setTasks] = useState([]);
    const [workflows, setWorkflows] = useState([]);
    const [playbooks, setPlaybooks] = useState([]);
    const [inbox, setInbox] = useState(null);
    const [triage, setTriage] = useState([]);
    const [checkpoints, setCheckpoints] = useState([]);
    const [driftByCp, setDriftByCp] = useState({});
    const [budget, setBudget] = useState(null);
    const [statusFilter, setStatusFilter] = useState('active'); // 'all' | 'active' | 'waiting' | 'done'
    const [displayMode, setDisplayMode] = useState(readDisplayMode); // 'list' | 'board'
    const [search, setSearch] = useState('');
    const [selectedTaskId, setSelectedTaskId] = useState(null);
    const [adding, setAdding] = useState(false);
    const [form, setForm] = useState(() => mwEmptyNewTask(projectId));
    const [bindWsId, setBindWsId] = useState('');
    const [notice, setNotice] = useState(null);
    const [localError, setLocalError] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const notifyMutated = () => { onDataMutated?.(); };

    const refresh = useCallback(async () => {
      const seq = ++seqRef.current;
      const res = await Promise.allSettled([
        call('task.list', { include_closed: true, limit: 150 }),
        call('workflow.list', { status: 'all', limit: 60 }),
        call('playbook.list', {}),
        call('inbox.summary', {}),
        call('triage.list', { state: 'open', limit: 40 }),
        call('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 30 }),
        projectId && projectId !== '__none__'
          ? call('budget.ledger.status', { project_id: projectId })
          : Promise.resolve(null),
      ]);
      if (!alive.current || seqRef.current !== seq) return;
      const coreCount = 6;
      const anyOk = res.slice(0, coreCount).some(r => r.status === 'fulfilled');
      if (!anyOk) {
        setLoaded(true);
        setLocalError(res.find(r => r.status === 'rejected')?.reason ?? new Error('load failed'));
        return;
      }
      const val = i => (res[i].status === 'fulfilled' ? res[i].value : undefined);
      if (val(0) !== undefined) setTasks(Array.isArray(val(0)?.tasks) ? val(0).tasks : []);
      if (val(1) !== undefined) setWorkflows(Array.isArray(val(1)?.workflows) ? val(1).workflows : []);
      if (val(2) !== undefined) setPlaybooks(Array.isArray(val(2)?.playbooks) ? val(2).playbooks : []);
      if (val(3) !== undefined) setInbox(val(3) ?? null);
      if (val(4) !== undefined) setTriage(Array.isArray(val(4)?.items) ? val(4).items : []);
      if (val(5) !== undefined) setCheckpoints(Array.isArray(val(5)?.checkpoints) ? val(5).checkpoints : []);
      if (val(6) !== undefined) setBudget(val(6) ?? null);
      setLoaded(true);
      setLocalError(null);
    }, [projectId]);

    useEffect(() => { alive.current = true; void refresh(); return () => { alive.current = false; }; }, [refresh]);
    useEffect(() => {
      setSelectedTaskId(null);
      setAdding(false);
      setForm(mwEmptyNewTask(projectId));
    }, [view, projectId]);
    useEffect(() => {
      if (!eventTick) return undefined;
      const tm = setTimeout(() => { void refresh(); }, 220);
      tm.unref?.();
      return () => clearTimeout(tm);
    }, [eventTick, refresh]);

    const zh = mwIsZh(t);
    const statusLabel = s => (zh ? MW_STATUS_ZH[s] : MW_STATUS_EN[s]) || s;
    const prioLabel = p => (zh ? MW_PRIO_ZH[p] : MW_PRIO_EN[p]) || p;
    const workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
    const runs = Array.isArray(data?.runs) ? data.runs : [];
    const readyWorkspaces = workspaces.filter(w => w && w.state !== 'removed');
    const activeProject = view === 'project' && projectId && projectId !== '__none__'
      ? projects.find(p => p.project_id === projectId) ?? null
      : null;
    const projName = id => projects.find(p => p.project_id === id)?.name || (t.whHubUnassigned ?? 'No project');

    const boundWsSet = new Set(projects.flatMap(p => (Array.isArray(p.workspace_ids) ? p.workspace_ids : [])));
    const scopedWorkspaces = view === 'project'
      ? (activeProject
          ? readyWorkspaces.filter(w => (activeProject.workspace_ids ?? []).includes(w.workspace_id))
          : readyWorkspaces.filter(w => !boundWsSet.has(w.workspace_id)))
      : readyWorkspaces;
    const unboundForProject = activeProject
      ? readyWorkspaces.filter(w => !(activeProject.workspace_ids ?? []).includes(w.workspace_id))
      : [];

    const updateTask = (taskId, patch) => run(`mc-task-update:${taskId}`, async () => {
      await call('task.update', { task_id: taskId, ...patch });
      await refresh();
      notifyMutated();
    });

    const removeTask = taskId => run(`mc-task-remove:${taskId}`, async () => {
      await call('task.remove', { task_id: taskId });
      setSelectedTaskId(null);
      await refresh();
      notifyMutated();
    });

    const createTask = ev => {
      ev.preventDefault();
      if (!form.title.trim()) return;
      return run('mc-task-create', async () => {
        const res = await call('task.create', {
          title: form.title.trim(),
          priority: form.priority || 'normal',
          status: 'todo',
          ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
          ...(form.project_id ? { project_id: form.project_id } : {}),
          ...(form.environment_id ? { environment_id: form.environment_id } : {}),
          ...(form.due_at ? { due_at: form.due_at } : {}),
          ...(form.next_step.trim() ? { next_step: form.next_step.trim() } : {}),
        });
        setForm(mwEmptyNewTask(projectId));
        setAdding(false);
        await refresh();
        notifyMutated();
        if (res?.task?.task_id) setSelectedTaskId(res.task.task_id);
      });
    };

    const setDisplay = next => {
      setDisplayMode(next);
      try { globalThis.sessionStorage?.setItem?.('agent-studio-work-display', next); }
      catch (err) { void err; }
    };

    const quickCreateInColumn = (status, title) => run(`mc-kb-add:${status}`, async () => {
      await call('task.create', {
        title, priority: 'normal', status,
        ...(activeProject ? { project_id: activeProject.project_id } : {}),
      });
      await refresh();
      notifyMutated();
    });

    const resumeInboxCp = (cpId, allowDrift = false) => run(`cp:${cpId}`, async () => {
      try {
        await call('checkpoint.resume', { checkpoint_id: cpId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        setDriftByCp(prev => { const n = { ...prev }; delete n[cpId]; return n; });
        await refresh(); notifyMutated();
      } catch (err) {
        if (!allowDrift && MW_DRIFT_CODES.has(err?.code)) { setDriftByCp(prev => ({ ...prev, [cpId]: err })); return; }
        throw err;
      }
    });

    const promoteInboxTriage = item => run(`trg:${item.triage_id}`, async () => {
      let res = await call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' });
      if (res?.needs_assistant_session && onOpenAssistant) {
        const opened = await onOpenAssistant();
        if (opened?.sessionId) res = await call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' });
      } else if (onOpenAssistant) {
        void onOpenAssistant();
      }
      if (res?.needs_assistant_session) setNotice(t.as1TriageNeedsSession ?? 'Open Personal Assistant once, then retry.');
      await refresh(); notifyMutated();
    });

    const bindWorkspaceToProject = () => {
      if (!activeProject || !bindWsId) return;
      return run(`mc-bind-ws:${bindWsId}`, async () => {
        await call('project.bind_workspace', { project_id: activeProject.project_id, workspace_id: bindWsId });
        setBindWsId('');
        await onProjectsChanged?.();
        await refresh();
      });
    };

    // If a task is open, show Multica 2-column Task Detail + Right Inspector
    const selectedTask = selectedTaskId ? tasks.find(x => x.task_id === selectedTaskId) ?? null : null;
    if (selectedTask) {
      return h('div', { className: 'as-section', 'data-testid': 'work-hub-tab' },
        notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          h('span', { className: 'as-grow' }, notice),
          h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setNotice(null) })) : null,
        h(MulticaTaskDetail, {
          key: selectedTask.task_id,
          t, task: selectedTask, projects, workspaces, runs, workflows, playbooks,
          busy: busy !== null,
          onBack: () => setSelectedTaskId(null),
          onUpdate: updateTask,
          onRemove: removeTask,
          onOpenSession: openRunSession ? sid => openRunSession({ session_id: sid }) : null,
          onOpenWorkspace: openSession ? dshWsId => {
            const match = workspaces.find(w => w.dsh_workspace_id === dshWsId);
            if (match) void openSession(match);
          } : null,
          onRefresh: async () => { await refresh(); notifyMutated(); },
          onNotice: setNotice,
          onSendPrompt,
        }));
    }

    // Filter tasks for current view (Board view always spans all non-cancelled statuses across columns)
    const needle = search.trim().toLowerCase();
    const isBoard = view !== 'running' && view !== 'inbox' && displayMode === 'board';
    const baseScopedTasks = tasks.filter(task => {
      if (view === 'project') {
        if (projectId === '__none__' && task.project_id) return false;
        if (projectId && projectId !== '__none__' && task.project_id !== projectId) return false;
      } else if (view === 'running') {
        if (task.status !== 'in_progress' && task.live_run_state !== 'running' && task.live_workflow_status !== 'running') return false;
      }
      if (needle && !`${task.title} ${task.notes || ''} ${task.workspace_name || ''} ${task.progress_note || ''}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    const scopedTasks = isBoard
      ? baseScopedTasks.filter(task => task.status !== 'cancelled')
      : baseScopedTasks.filter(task => {
          if (view === 'running') return true;
          if (statusFilter === 'active') return MW_OPEN_SET.has(task.status);
          if (statusFilter === 'waiting') return MW_WAIT_SET.has(task.status);
          if (statusFilter === 'done') return MW_DONE_SET.has(task.status);
          return true;
        });

    const runningRuns = runs.filter(r => r && r.state === 'running');
    const activeWfs = workflows.filter(w => {
      if (!w || !['running', 'sleeping_awaiting_human'].includes(w.status)) return false;
      if (view === 'project' && projectId === '__none__') return !w.project_id;
      if (view === 'project' && activeProject) return w.project_id === activeProject.project_id;
      return true;
    });

    const headerTitle = view === 'inbox' ? (t.whHubInboxTitle ?? 'Work Inbox')
      : view === 'running' ? (t.whHubRunningTitle ?? 'Running Now')
        : view === 'project' ? (activeProject ? activeProject.name : (t.whHubNoProjectTitle ?? 'Unassigned'))
          : (t.whHubAllTitle ?? 'All Tasks & Sessions');

    const pendingApprovals = Array.isArray(inbox?.approvals) ? inbox.approvals : [];
    const inboxTasks = Array.isArray(inbox?.tasks) ? inbox.tasks : tasks.filter(x => MW_WAIT_SET.has(x?.status));
    const inboxTriage = Array.isArray(inbox?.triage) ? inbox.triage : triage;
    const inboxPrs = Array.isArray(inbox?.prs) ? inbox.prs : [];
    const inboxAutopilot = Array.isArray(inbox?.autopilot) ? inbox.autopilot : [];
    const unreadRuns = Array.isArray(inbox?.unread) ? inbox.unread : [];
    const inboxTotal = pendingApprovals.length + checkpoints.length + inboxTasks.length + inboxTriage.length + inboxPrs.length + inboxAutopilot.length + unreadRuns.length;
    const headerCount = view === 'inbox' ? inboxTotal : view === 'running' ? (runningRuns.length + activeWfs.length + scopedTasks.length) : scopedTasks.length;

    return h('div', { className: 'as-section', 'data-testid': 'work-hub-tab', 'data-view': view },
      h(SectionHead, { title: headerTitle, count: headerCount },
        view !== 'inbox' ? h(Button, { label: t.whHubNewTask ?? '+ New task', small: true, variant: 'primary', disabled: busy !== null, onClick: () => setAdding(v => !v), testId: 'mc-new-task-btn' }) : null,
        activeProject ? h(Button, { label: t.whHubManageProjects ?? 'Project settings', small: true, variant: 'ghost', onClick: () => go('workspaces', { view: 'projects' }), testId: 'mc-project-settings-btn' }) : null,
        h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void refresh(), testId: 'mc-refresh' })),

      localError ? h(Problem, { t, error: localError, className: 'as-banner', testId: 'mc-error' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setNotice(null) })) : null,

      // Project header card (Budget + Bound Workspaces & Sessions)
      view === 'project' ? h('div', { className: 'as-card as-mc-project-card', 'data-testid': 'mc-project-header' },
        activeProject?.description ? h('div', { className: 'as-muted' }, activeProject.description) : null,
        budget ? h('div', { className: 'as-row' },
          h('span', { className: 'as-chip as-mono', 'data-testid': 'mc-project-budget' },
            t.whHubBudgetLabel ? t.whHubBudgetLabel((Number(budget.today_usd) || 0).toFixed(2), (Number(budget.month_usd) || 0).toFixed(2)) : `Today $${(Number(budget.today_usd) || 0).toFixed(2)}`),
          activeProject?.budget?.daily_usd > 0 ? h('span', { className: 'as-muted as-mono' }, `/ $${activeProject.budget.daily_usd} day`) : null) : null,
        h('div', { className: 'as-row' },
          h('strong', { style: { fontSize: '12.5px' } }, `${t.whHubProjectWorkspaces ?? 'Workspaces & Sessions'} (${scopedWorkspaces.length})`),
          h('span', { className: 'as-grow' }),
          activeProject && unboundForProject.length > 0 ? h('div', { className: 'as-row', style: { gap: '6px' } },
            h('select', { className: 'as-input', style: { fontSize: '12px', padding: '3px 6px' }, value: bindWsId, onChange: e => setBindWsId(e.target.value), 'data-testid': 'mc-bind-ws-select' },
              h('option', { value: '' }, `${t.whHubBindWorkspace ?? 'Bind workspace'}…`),
              ...unboundForProject.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, w.name))),
            h(Button, { label: '+', small: true, disabled: busy !== null || !bindWsId, onClick: bindWorkspaceToProject, testId: 'mc-bind-ws-btn' })) : null),
        scopedWorkspaces.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.whHubNoWorkspacesBound)
          : h('div', { className: 'as-mc-ws-strip' },
              ...scopedWorkspaces.map(w => {
                const conn = w.state === 'ready' && w.connection?.state === 'connected';
                return h('button', {
                  key: w.workspace_id, type: 'button', className: 'as-mc-ws-pill', 'data-testid': `mc-ws-pill-${w.workspace_id}`,
                  disabled: !conn || !openSession,
                  onClick: () => openSession && void run(`open-ws:${w.workspace_id}`, () => openSession(w)),
                },
                  h('span', { className: 'as-dot', 'data-tone': conn ? 'ok' : 'warn' }),
                  h('span', null, w.name),
                  h('span', { className: 'as-muted', style: { fontSize: '11px' } }, '↗'));
              }))) : null,

      // Unified Work Inbox view (deduped inbox.summary buckets)
      view === 'inbox' ? h(MulticaWorkInbox, {
        t, loaded, busy: busy !== null, pendingApprovals, checkpoints, driftByCp,
        inboxTasks, inboxTriage, inboxPrs, inboxAutopilot, unreadRuns,
        projName, statusLabel, go, openRunSession, onSelectTask: setSelectedTaskId,
        onResumeCp: resumeInboxCp, onPromoteTriage: promoteInboxTriage,
        onDismissTriage: tid => run(`trg-d:${tid}`, async () => { await call('triage.resolve', { triage_id: tid, state: 'dismissed' }); await refresh(); notifyMutated(); }),
        onSettleRun: rid => run(`settle:${rid}`, async () => { await call('inbox.settle', { run_ids: [rid] }); await refresh(); }),
      }) : null,

      // Running Now strip (active runs + active workflows)
      view === 'running' ? h('div', { className: 'as-section', 'data-testid': 'mc-running-view' },
        runningRuns.length > 0 ? h('div', { className: 'as-card' },
          h('strong', null, `${t.whHubRunningRuns ?? 'Active Agent Runs'} (${runningRuns.length})`),
          ...runningRuns.map(r => h('div', { key: r.run_id, className: 'as-list-row' },
            h('span', { className: 'as-dot as-pulse', 'data-tone': 'warn' }),
            h('span', { className: 'as-name' }, `${r.backend || 'agent'} · ${r.label || r.error || r.run_id}`),
            r.session_id && openRunSession ? h(Button, { label: `${t.whHubOpenSession ?? 'Open'} ↗`, small: true, variant: 'primary', onClick: () => openRunSession({ session_id: r.session_id }) }) : null))) : null,
        activeWfs.length > 0 ? h('div', { className: 'as-card' },
          h('strong', null, `${t.whHubRunningWorkflows ?? 'Active Workflows'} (${activeWfs.length})`),
          ...activeWfs.map(w => h('div', { key: w.workflow_run_id, className: 'as-list-row' },
            h(Badge, { state: w.status, label: w.status }),
            h('span', { className: 'as-name' }, `${w.playbook_id} · ${w.goal}`),
            h(Button, { label: t.open ?? 'Open', small: true, variant: 'ghost', onClick: () => go('workflows') })))) : null,
        runningRuns.length === 0 && activeWfs.length === 0 && scopedTasks.length === 0
          ? h(Empty, { text: t.whHubNothingRunning ?? 'Nothing running right now.' }) : null) : null,

      // New Task inline form
      adding && view !== 'inbox' ? h('form', { className: 'as-card', onSubmit: createTask, 'data-testid': 'mc-new-task-form' },
        h(Field, { label: t.agFormTitle ?? 'Title', wide: true },
          h(TextInput, { value: form.title, onChange: v => setForm(p => ({ ...p, title: v })), placeholder: zh ? '例如：重构登录流程并补全端到端测试' : 'e.g. Refactor auth flow with E2E tests', testId: 'mc-task-title-input' })),
        h(Field, { label: t.whHubTaskNotes ?? 'Description / Spec', wide: true },
          h('textarea', { className: 'as-input', rows: 3, value: form.notes, placeholder: t.whHubTaskNotesPlaceholder, onChange: e => setForm(p => ({ ...p, notes: e.target.value })), 'data-testid': 'mc-task-notes-input' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.whHubTaskProject ?? 'Project' },
            h('select', { className: 'as-input', value: form.project_id, onChange: e => setForm(p => ({ ...p, project_id: e.target.value })), 'data-testid': 'mc-task-project-select' },
              h('option', { value: '' }, t.whHubUnassigned ?? 'No project'),
              ...projects.filter(p => p.state !== 'archived').map(p => h('option', { key: p.project_id, value: p.project_id }, p.name)))),
          h(Field, { label: t.whHubPropWorkspace ?? 'Workspace' },
            h('select', { className: 'as-input', value: form.environment_id, onChange: e => setForm(p => ({ ...p, environment_id: e.target.value })), 'data-testid': 'mc-task-ws-select' },
              h('option', { value: '' }, '—'),
              ...readyWorkspaces.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, w.name)))),
          h(Field, { label: t.whHubPropPriority ?? 'Priority' },
            h('select', { className: 'as-input', value: form.priority, onChange: e => setForm(p => ({ ...p, priority: e.target.value })) },
              h('option', { value: 'high' }, prioLabel('high')),
              h('option', { value: 'normal' }, prioLabel('normal')),
              h('option', { value: 'low' }, prioLabel('low')))),
          h(Field, { label: t.whHubTaskDue ?? 'Due date' },
            h('input', { type: 'date', className: 'as-input', value: form.due_at, onChange: e => setForm(p => ({ ...p, due_at: e.target.value })) }))),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: busy !== null || !form.title.trim(), testId: 'mc-task-create-submit' }),
          h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setAdding(false) }))) : null,

      // Task List / Kanban Board toolbar & view (for 'all', 'project', and 'running')
      view !== 'inbox' ? h(React.Fragment, null,
        view !== 'running' ? h('div', { className: 'as-row' },
          h('div', { className: 'as-kb-view-seg', role: 'group', 'aria-label': zh ? '视图模式' : 'View mode' },
            h('button', {
              type: 'button', className: 'as-kb-view-btn', 'aria-pressed': String(!isBoard),
              'data-active': String(!isBoard), 'data-testid': 'mc-view-list', onClick: () => setDisplay('list'),
            },
              h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true }, h('path', { d: 'M3 4.5h10M3 8h10M3 11.5h10' })),
              h('span', null, t.whBoardList ?? 'List')),
            h('button', {
              type: 'button', className: 'as-kb-view-btn', 'aria-pressed': String(isBoard),
              'data-active': String(isBoard), 'data-testid': 'mc-view-board', onClick: () => setDisplay('board'),
            },
              h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M2.5 3h3v10h-3V3zm4 0h3v6.5h-3V3zm4 0h3v8.5h-3V3z' })),
              h('span', null, t.whBoardKanban ?? 'Board'))),
          !isBoard ? h('div', { className: 'as-seg' },
            h(Button, { label: t.whHubFilterActive ?? 'Active', small: true, pressed: statusFilter === 'active', onClick: () => setStatusFilter('active'), testId: 'mc-filter-active' }),
            h(Button, { label: t.whHubFilterWaiting ?? 'Needs you', small: true, pressed: statusFilter === 'waiting', onClick: () => setStatusFilter('waiting'), testId: 'mc-filter-waiting' }),
            h(Button, { label: t.whHubFilterDone ?? 'Done', small: true, pressed: statusFilter === 'done', onClick: () => setStatusFilter('done'), testId: 'mc-filter-done' }),
            h(Button, { label: t.whHubFilterAll ?? 'All', small: true, pressed: statusFilter === 'all', onClick: () => setStatusFilter('all'), testId: 'mc-filter-all' })) : null,
          h('span', { className: 'as-grow' }),
          h('input', {
            className: 'as-input', style: { maxWidth: '240px' }, value: search,
            placeholder: t.whHubSearchPlaceholder ?? 'Search tasks…', 'data-testid': 'mc-search-input',
            onChange: e => setSearch(e.target.value),
          })) : null,
        isBoard ? h(MulticaKanban, {
          t, tasks: scopedTasks, showProject: view !== 'project', projName, busy: busy !== null, zh, search: needle,
          onSelectTask: setSelectedTaskId,
          onMoveTask: (taskId, status) => updateTask(taskId, { status }),
          onQuickCreate: quickCreateInColumn,
        })
          : loaded && scopedTasks.length === 0 && view !== 'running'
          ? h(Empty, { text: t.whHubTasksEmpty ?? 'No tasks match this view.' })
          : scopedTasks.length > 0 ? h('div', { className: 'as-mc-task-list', 'data-testid': 'mc-task-list' },
              ...scopedTasks.map(task => h('div', {
                key: task.task_id, className: 'as-mc-task-row', role: 'button', tabIndex: 0,
                'data-testid': `mc-task-row-${task.task_id}`, 'data-status': task.status,
                onClick: () => setSelectedTaskId(task.task_id),
                onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedTaskId(task.task_id); } },
              },
                h('span', { className: 'as-dot', 'data-tone': mwTone(task.status), title: statusLabel(task.status) }),
                h('code', { className: 'as-mono as-muted', style: { flex: 'none', fontSize: '11.5px' } }, mwShortKey(task.task_id)),
                h('span', { className: 'as-mc-task-title' }, task.title),
                task.live_run_state === 'running' ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, zh ? '运行中' : 'Running') : null,
                task.live_pending_approval ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, zh ? '待审批' : 'Approval') : null,
                task.workspace_name ? h('span', { className: 'as-chip' }, task.workspace_name) : null,
                view !== 'project' && task.project_id ? h('span', { className: 'as-chip' }, projName(task.project_id)) : null,
                task.priority === 'high' ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, prioLabel('high')) : null,
                h('span', { className: 'as-chip' }, statusLabel(task.status)),
                h('span', { className: 'as-muted', style: { fontSize: '11.5px', flex: 'none' } }, mwRelAge(task.updated_at, zh))))) : null) : null);
  };
}
