// Wave H UI tests: Muse.ai 4-icon Assistant Hub & Right-Sidebar Drawer + Multica Left Sidebar, Project/Task/Session Hub & Task Detail Inspector.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMuseAssistantDrawer, createMulticaSidebar, createWorkHubTab,
  mhBuildScheduledItems, mhExtractAssistantIdentity,
} from './hosts-tab.mjs';
import { mdAppendProgressNote } from './multica-work-inbox.mjs';
import { createAssistantPanel } from './assistant-panel.mjs';
import { installSidebarWorkbench } from './sidebar-workbench.mjs';
import { TEXT } from './i18n.mjs';
import { WAVE_H_TEXT } from './wave-h-text.mjs';

function makeHarness() {
  let active = null;
  const instances = new Map();
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  function getInst(key) {
    let inst = instances.get(key);
    if (!inst) {
      inst = { states: [], refs: [], effects: [], cleanups: [], idx: 0, refIdx: 0, effIdx: 0, pending: [] };
      instances.set(key, inst);
    }
    return inst;
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
    },
    useState(init) {
      const inst = active;
      const i = inst.idx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [inst.states[i], next => { inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next; }];
    },
    useRef(init) {
      const inst = active;
      const i = inst.refIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const inst = active;
      const i = inst.effIdx++;
      const prev = inst.effects[i];
      if (!prev || !deps || !sameDeps(prev.deps, deps)) {
        inst.effects[i] = { deps };
        inst.pending.push({ i, fn });
      }
    },
  };
  function render(node, pathKey = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => render(n, `${pathKey}[${i}]`));
    if (node.type === React.Fragment) return render(node.children, `${pathKey}.frag`);
    if (typeof node.type === 'function') {
      const compKey = `${pathKey}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`;
      const inst = getInst(compKey);
      inst.idx = 0; inst.refIdx = 0; inst.effIdx = 0; inst.pending = [];
      const prev = active;
      active = inst;
      let out;
      try { out = node.type({ ...node.props, children: node.children }); }
      finally { active = prev; }
      for (const p of inst.pending) {
        if (typeof inst.cleanups[p.i] === 'function') inst.cleanups[p.i]();
        const ret = p.fn();
        inst.cleanups[p.i] = typeof ret === 'function' ? ret : null;
      }
      return render(out, compKey);
    }
    return { ...node, children: node.children.map((c, i) => render(c, `${pathKey}.${String(node.type)}[${i}]`)) };
  }
  const deps = call => ({
    React, call,
    Badge: ({ label, state }) => React.createElement('span', { 'data-state': state }, label),
    Button: ({ label, onClick, disabled, testId, submit, pressed }) => React.createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, 'data-testid': testId, ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }) }, label),
    Field: ({ label, children }) => React.createElement('div', null, label, children),
    TextInput: ({ value, onChange, testId, placeholder }) => React.createElement('input', { value, placeholder, 'data-testid': testId, onChange: e => onChange(e.target.value) }),
    Problem: ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, `${error?.code ?? ''}:${error?.message ?? ''}`),
    Empty: ({ text }) => React.createElement('div', { 'data-empty': 'true' }, text),
    SectionHead: ({ title, count, children }) => React.createElement('div', null, title, count !== undefined ? `(${count})` : null, children),
  });
  return { React, render, deps };
}

function find(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const x of node) { const r = find(x, pred); if (r) return r; } return null; }
  if (pred(node)) return node;
  if (Array.isArray(node.children)) { for (const c of node.children) { const r = find(c, pred); if (r) return r; } }
  return null;
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (Array.isArray(node.children)) { for (const c of node.children) findAll(c, pred, out); }
  return out;
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return Array.isArray(node.children) ? node.children.map(textOf).join(' ') : '';
}

const byId = (tree, id) => find(tree, n => n.props?.['data-testid'] === id);
const flush = () => new Promise(r => setTimeout(r, 20));

test('Wave H: WAVE_H_TEXT maintains 100% EN/ZH key symmetry and zero CJK leaks in EN', () => {
  assert.deepEqual(Object.keys(WAVE_H_TEXT.en).sort(), Object.keys(WAVE_H_TEXT.zh).sort());
  for (const [k, v] of Object.entries(WAVE_H_TEXT.en)) {
    assert.doesNotMatch(typeof v === 'function' ? v.toString() : String(v), /[\u4e00-\u9fff]/, `WAVE_H_TEXT.en.${k} leaked CJK`);
  }
});

test('Wave H: Muse.ai 4-Icon Assistant Panel switches panes, edits assistant name & SOUL, aggregates scheduled tasks & approvals history', async () => {
  const calls = [];
  const memories = [
    { memory_id: 'm1', scope: 'global', category: 'preference', key: 'assistant_name', value: 'Hana', updated_at: '2026-12-30T10:00:00Z' },
    { memory_id: 'm2', scope: 'global', category: 'preference', key: 'assistant_soul', value: 'Concise, proactive, never skips tests.', updated_at: '2026-12-29T10:00:00Z' },
  ];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'triage.digest') return { headline: '1 urgent', counts: { urgent: 1, action: 0, info: 0, sleeping_checkpoints: 1 } };
    if (method === 'triage.list') return { items: [{ triage_id: 'trg-1', title: 'PR #42 CI failed', priority: 'urgent', source_kind: 'ci_event', state: 'open', summary: 'go test failed' }] };
    if (method === 'checkpoint.list') return { checkpoints: [{ checkpoint_id: 'hcp-1', title: 'Overnight DB upgrade', state: 'sleeping_awaiting_human', summary: 'Ready for review' }] };
    if (method === 'memory.list') return { entries: memories };
    if (method === 'memory.put') return { entry: { memory_id: 'm-new', ...payload } };
    if (method === 'assistant.patrol.status') return { patrol: { enabled: true, interval_minutes: 15, available: true } };
    if (method === 'assistant.digest_schedule.get') return { schedule: { enabled: true, hour_utc: 1, minute_utc: 0 } };
    if (method === 'autopilot.list') return { rules: [{ rule_id: 'ap-1', name: 'GitHub Trending Daily', trigger_kind: 'cron', cron_expr: '0 9 * * *', enabled: true }] };
    if (method === 'audit.list') return { events: [{ event_id: 'ev-1', action: 'checkpoint.resume', resource_id: 'hcp-0', outcome: 'resumed', created_at: '2026-12-30T08:00:00Z', details: { title: 'Release check' } }] };
    if (method === 'task.list') return { tasks: [{ task_id: 'task-1', title: 'Review options', status: 'in_progress', priority: 'high', updated_at: '2026-12-31T01:00:00Z' }] };
    if (method === 'project.list') return { projects: [] };
    if (method === 'dsh.models.list') return { providers: [] };
    return { ok: true };
  };

  const sched = mhBuildScheduledItems({
    patrol: { enabled: true, interval_minutes: 15, available: true },
    digestSched: { enabled: false, hour_utc: 1, minute_utc: 0 },
    autopilots: [{ rule_id: 'ap-1', name: 'Daily Crawl', trigger_kind: 'cron', cron_expr: '0 9 * * *', enabled: false }],
    t: TEXT.en,
  });
  assert.equal(sched.length, 3);
  const ident = mhExtractAssistantIdentity(memories, TEXT.en);
  assert.equal(ident.name, 'Hana');
  assert.match(ident.soul, /Concise/);

  const h = makeHarness();
  const AssistantPanel = createAssistantPanel(h.deps(call));
  const run = async (_n, fn) => fn();
  let tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  await flush();
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));

  assert.equal(textOf(byId(tree, 'muse-assistant-name')), 'Hana');
  assert.match(textOf(byId(tree, 'muse-status-pill')), /每 15 分钟巡检/);
  assert.equal(byId(tree, 'muse-pane-tasks').props.hidden, false);
  assert.equal(byId(tree, 'muse-pane-approvals').props.hidden, true);
  assert.equal(byId(tree, 'muse-pane-identity').props.hidden, true);
  assert.equal(byId(tree, 'muse-pane-inbox').props.hidden, true);
  assert.match(textOf(byId(tree, 'muse-scheduled-section')), /3 个定时任务/);
  // Wave H2: explicit Pause/Enable verbs (never status text), inline interval selector, zero duplicate patrol card
  assert.equal(textOf(byId(tree, 'muse-toggle-patrol')), '暂停');
  assert.equal(byId(tree, 'as1-patrol-card'), null, 'must not render duplicate patrol card below MuseScheduledList');
  const intervalSel = find(byId(tree, 'muse-sched-patrol'), n => n.type === 'select');
  assert.ok(intervalSel, 'patrol row must include inline interval select');
  await intervalSel.props.onChange({ target: { value: '30' } });
  assert.ok(calls.some(([m, p]) => m === 'assistant.patrol.set' && p.interval_minutes === 30));

  // Switch to Approvals tab -> reveals checkpoints + audit approval history
  byId(tree, 'muse-tab-approvals').props.onClick();
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  assert.equal(byId(tree, 'muse-pane-approvals').props.hidden, false);
  assert.match(textOf(byId(tree, 'muse-approvals-history')), /Release check/);

  // Switch to Identity tab -> SOUL & MEMORY gradient cards -> save SOUL
  byId(tree, 'muse-tab-identity').props.onClick();
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  assert.equal(byId(tree, 'muse-pane-identity').props.hidden, false);
  byId(tree, 'muse-card-soul').props.onClick();
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  byId(tree, 'muse-soul-textarea').props.onChange({ target: { value: 'New strict soul' } });
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  await byId(tree, 'muse-soul-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'memory.put' && p.key === 'assistant_soul' && p.value === 'New strict soul'));

  // Rename assistant via avatar pencil button
  byId(tree, 'muse-edit-profile-btn').props.onClick();
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  byId(tree, 'muse-name-input').props.onChange({ target: { value: 'Nova' } });
  tree = h.render(h.React.createElement(AssistantPanel, { t: TEXT.zh, run, busy: null, workspaces: [] }));
  await byId(tree, 'muse-name-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'memory.put' && p.key === 'assistant_name' && p.value === 'Nova'));
});

test('Wave H: Right Sidebar Workbench defaults Super Agent sessions to Muse Assistant Drawer and exposes Assistant in workspace More menu', async () => {
  const registered = {};
  const slots = {
    inject(_name, factory) { factory(); return () => {}; },
    register(meta, Comp) { registered[meta.name] = Comp; return () => {}; },
  };
  const h = makeHarness();
  const call = async method => {
    if (method === 'session.cockpit.status') return { central_orchestrator: true, workspace: null, session_runs: [] };
    if (method === 'inbox.summary') return { counts: { approvals: 0, checkpoints: 0, tasks: 1, triage_urgent: 0, prs: 0, autopilot: 0, unread: 0 }, approvals: [], unread: [] };
    if (method === 'task.list') return { tasks: [{ task_id: 't1', title: 'Track release', status: 'in_progress', updated_at: '2026-12-31T01:00:00Z' }] };
    if (method === 'memory.list') return { entries: [{ memory_id: 'm1', scope: 'global', key: 'assistant_name', value: 'Hana' }] };
    return {};
  };
  const stop = installSidebarWorkbench({
    slots, sidebarRight: {}, sidebarRightTabs: { register: () => () => {} },
    React: h.React, call, isZh: () => true, readTimeoutMs: 2000,
    useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
  });
  try {
    const Body = registered['sidebar.right.pane.tab'];
    let tree = h.render(h.React.createElement(Body, { sessionId: 'sa-1' }));
    await flush();
    tree = h.render(h.React.createElement(Body, { sessionId: 'sa-1' }));
    assert.equal(byId(tree, 'studio-sidebar-workbench').props['data-section'], 'assistant');
    assert.ok(byId(tree, 'muse-sidebar-drawer'), 'Super Agent right sidebar must render Muse Assistant Drawer by default');
    assert.ok(byId(tree, 'wb-tab-assistant'), 'assistant tab pill must exist in Super Agent right sidebar');
  } finally {
    stop();
  }
});

test('Wave H: MulticaSidebar organizes Work, inline-creatable Projects, and Infrastructure while preserving all role=tab IDs', async () => {
  const calls = [];
  const selected = [];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'project.create') return { project: { project_id: 'prj-new', name: payload.name, state: 'active', workspace_ids: [] } };
    return { ok: true };
  };
  const h = makeHarness();
  const Sidebar = createMulticaSidebar({ React: h.React, call });
  const props = {
    t: TEXT.zh, tab: 'workspaces', tabId: 'studio', tabRefs: { current: {} },
    counts: { workspaces: 2, hosts: 1 },
    projects: [{ project_id: 'prj-auto', name: '自动化', state: 'active', workspace_ids: ['ws-1'] }],
    tasks: [{ task_id: 't1', project_id: 'prj-auto', status: 'in_progress' }, { task_id: 't2', project_id: null, status: 'todo' }],
    workspaces: [{ workspace_id: 'ws-1', state: 'ready' }, { workspace_id: 'ws-2', state: 'ready' }],
    workView: 'all', activeProjectId: null, runningCount: 2, inboxCount: 3,
    onGo: name => selected.push(['go', name]),
    onSelectWork: (view, pid) => selected.push(['work', view, pid]),
    onTabKeyDown: () => {},
    onProjectCreated: async () => {},
    tabLabel: n => TEXT.zh[n] ?? n,
  };
  let tree = h.render(h.React.createElement(Sidebar, props));
  const tabs = findAll(tree, n => n.props?.role === 'tab');
  assert.equal(tabs.length, 10, 'must expose all 10 role=tab buttons matching TABS');
  assert.ok(byId(tree, 'nav-work-inbox'));
  assert.ok(byId(tree, 'nav-work-running'));
  assert.ok(byId(tree, 'nav-project-none'));
  assert.ok(byId(tree, 'nav-project-prj-auto'));
  assert.ok(findAll(tree, n => n.type === 'svg' && n.props?.className === 'as-ms-ico').length >= 10, 'MulticaSidebar must use monochrome vector SVG icons');

  byId(tree, 'nav-project-prj-auto').props.onClick();
  assert.deepEqual(selected.at(-1), ['work', 'project', 'prj-auto']);

  // Inline create project right from sidebar '+' button
  byId(tree, 'nav-project-add').props.onClick();
  tree = h.render(h.React.createElement(Sidebar, props));
  byId(tree, 'nav-project-name').props.onChange({ target: { value: 'APP研发' } });
  tree = h.render(h.React.createElement(Sidebar, props));
  await byId(tree, 'nav-project-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'project.create' && p.name === 'APP研发'));
  assert.deepEqual(selected.at(-1), ['work', 'project', 'prj-new']);
});

test('Wave H: Multica WorkHubTab scopes by Project, opens Task Detail, updates right-rail properties, launches session & workflow, and sums run cost', async () => {
  const calls = [];
  const openedSessions = [];
  const tasks = [{
    task_id: 'task-eos21', title: 'Migrate Automate logic', notes: 'Design principles:\n1. Keep kernel clean',
    status: 'in_progress', priority: 'high', project_id: 'prj-auto', environment_id: 'ws-1',
    session_id: 'sess-1', workflow_run_id: 'wfr-1', run_id: 'run-1', workspace_name: 'eos-core',
    progress_note: '[10:00] Draft spec ready', due_at: '2026-12-15', created_by: 'owner',
    created_at: '2026-12-09T00:00:00Z', updated_at: '2026-12-30T12:00:00Z',
  }];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'task.list') return { tasks };
    if (method === 'task.update') { Object.assign(tasks[0], payload); return { task: tasks[0] }; }
    if (method === 'workflow.list') return { workflows: [{ workflow_run_id: 'wfr-1', playbook_id: 'default-general', project_id: 'prj-auto', status: 'running', goal: 'Migrate', artifacts: { spec_doc: 'automate-spec.md v5' }, stages: [{ stage_id: 'implement', kind: 'agent', status: 'completed', remote_run_id: 'run-1', output_summary: 'automate-spec.md v5' }] }] };
    if (method === 'playbook.list') return { playbooks: [{ playbook_id: 'default-general', name: 'Default General' }] };
    if (method === 'inbox.summary') return { approvals: [], unread: [] };
    if (method === 'triage.list') return { items: [] };
    if (method === 'checkpoint.list') return { checkpoints: [] };
    if (method === 'budget.ledger.status') return { today_usd: 1.45, month_usd: 68.64 };
    if (method === 'agent.history') return { runs: [] };
    if (method === 'agent.replay') return { events: [{ seq: 1, kind: 'tool', data: { text: 'Ran unit tests: PASS' } }] };
    if (method === 'session.create_managed') return { session_id: 'sess-new' };
    if (method === 'workflow.start') return { workflow: { workflow_run_id: 'wfr-2', status: 'running' } };
    return { ok: true };
  };
  const h = makeHarness();
  const WorkHub = createWorkHubTab(h.deps(call));
  const props = {
    t: TEXT.zh, view: 'project', projectId: 'prj-auto',
    projects: [{ project_id: 'prj-auto', name: '自动化', description: 'Workflow automation', state: 'active', workspace_ids: ['ws-1'], budget: { daily_usd: 20 } }],
    data: {
      workspaces: [
        { workspace_id: 'ws-1', name: 'eos-core', dsh_workspace_id: 'dws-1', state: 'ready', connection: { state: 'connected' } },
        { workspace_id: 'ws-2', name: 'extra-repo', dsh_workspace_id: 'dws-2', state: 'ready', connection: { state: 'connected' } },
      ],
      runs: [
        { run_id: 'run-1', backend: 'claude-code', state: 'failed', session_id: 'sess-1', environment_id: 'ws-1', label: 'Verification retry needed', usage_summary: { cost_usd: 0.47 }, started_at: '2026-12-30T10:00:00Z', finished_at: '2026-12-30T10:08:49Z' },
        { run_id: 'run-2', backend: 'codex', state: 'completed', session_id: 'sess-1', environment_id: 'ws-1', label: 'All checks passed', usage_summary: { cost_usd: 0.57 }, started_at: '2026-12-30T11:00:00Z', finished_at: '2026-12-30T11:02:00Z' },
      ],
    },
    run: async (_n, fn) => fn(), busy: null, go: () => {},
    openRunSession: e => openedSessions.push(e.session_id),
  };

  let tree = h.render(h.React.createElement(WorkHub, props));
  await flush();
  tree = h.render(h.React.createElement(WorkHub, props));

  assert.match(textOf(byId(tree, 'mc-project-budget')), /1\.45.*68\.64/);
  assert.ok(byId(tree, 'mc-ws-pill-ws-1'));

  // Open Multica Task Detail view
  byId(tree, 'mc-task-row-task-eos21').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  assert.ok(byId(tree, 'multica-task-detail'));
  assert.ok(byId(tree, 'multica-task-rail'));
  assert.equal(textOf(byId(tree, 'mc-exec-total-cost')), '$1.04');

  // Inspect run trace + retry failed run
  await byId(tree, 'mc-run-trace-run-1').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  assert.match(textOf(byId(tree, 'mc-run-trace-body-run-1')), /Ran unit tests: PASS/);
  await byId(tree, 'mc-run-retry-run-1').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'agent.retry' && p.run_id === 'run-1'));

  // Inline property change in right rail -> task.update
  await byId(tree, 'mc-prop-status').props.onChange({ target: { value: 'waiting_human' } });
  assert.ok(calls.some(([m, p]) => m === 'task.update' && p.task_id === 'task-eos21' && p.status === 'waiting_human'));

  // Launch bound session from task detail
  byId(tree, 'mc-launch-session-toggle').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  await byId(tree, 'mc-launch-session-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'session.create_managed' && p.task_id === 'task-eos21' && p.environment_id === 'ws-1'));
  assert.deepEqual(openedSessions, ['sess-new']);
  tree = h.render(h.React.createElement(WorkHub, props));

  // Launch workflow from task detail (links task_id atomically on workflow.start)
  byId(tree, 'mc-launch-wf-toggle').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  await byId(tree, 'mc-launch-wf-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'workflow.start' && p.environment_id === 'ws-1' && p.project_id === 'prj-auto' && p.task_id === 'task-eos21'));
});

test('Wave H3: Multica Kanban Board switches List/Board, groups 4 columns, supports quick-move, DnD drop & inline column create', async () => {
  const calls = [];
  const tasks = [
    { task_id: 't-todo', title: 'Draft onboarding copy', status: 'todo', priority: 'normal', project_id: 'prj-app', updated_at: '2026-12-31T01:00:00Z' },
    { task_id: 't-prog', title: 'Ship Kanban drag-drop', status: 'in_progress', priority: 'high', project_id: 'prj-app', progress_note: 'Column UI ready', updated_at: '2026-12-31T02:00:00Z' },
    { task_id: 't-blk', title: 'Approve iOS cert', status: 'blocked', priority: 'high', project_id: 'prj-app', updated_at: '2026-12-31T03:00:00Z' },
    { task_id: 't-done', title: 'Rename menu to Studio', status: 'done', priority: 'normal', project_id: 'prj-app', updated_at: '2026-12-31T04:00:00Z' },
  ];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'task.list') return { tasks };
    if (method === 'task.update') { const hit = tasks.find(x => x.task_id === payload.task_id); if (hit) Object.assign(hit, payload); return { task: hit }; }
    if (method === 'task.create') { const nt = { task_id: 't-new', ...payload, updated_at: '2026-12-31T05:00:00Z' }; tasks.push(nt); return { task: nt }; }
    return { workflows: [], playbooks: [], items: [], checkpoints: [], approvals: [], unread: [] };
  };
  const h = makeHarness();
  const WorkHub = createWorkHubTab(h.deps(call));
  const props = {
    t: TEXT.zh, view: 'project', projectId: 'prj-app',
    projects: [{ project_id: 'prj-app', name: 'App 研发', state: 'active', workspace_ids: [] }],
    data: { workspaces: [], runs: [] }, run: async (_n, fn) => fn(), busy: null, go: () => {},
  };

  let tree = h.render(h.React.createElement(WorkHub, props));
  await flush();
  tree = h.render(h.React.createElement(WorkHub, props));
  assert.ok(byId(tree, 'mc-view-board'), 'Board view toggle must exist');

  // Switch to Board view -> all 4 columns including Done appear
  byId(tree, 'mc-view-board').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  assert.ok(byId(tree, 'mc-kanban-board'));
  assert.ok(byId(tree, 'kb-col-todo') && byId(tree, 'kb-col-in_progress') && byId(tree, 'kb-col-needs_you') && byId(tree, 'kb-col-done'));
  assert.ok(byId(tree, 'kb-card-t-done'), 'Done column must render completed tasks in Board view');

  // Quick-move arrow advances t-todo -> in_progress
  await byId(tree, 'kb-move-next-t-todo').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'task.update' && p.task_id === 't-todo' && p.status === 'in_progress'));

  // HTML5 DnD drop moves t-prog -> done
  await byId(tree, 'kb-col-done').props.onDrop({ preventDefault() {}, dataTransfer: { getData: () => 't-prog' } });
  assert.ok(calls.some(([m, p]) => m === 'task.update' && p.task_id === 't-prog' && p.status === 'done'));

  // Inline column '+' quick-create scopes to active project & target column status
  byId(tree, 'kb-add-needs_you').props.onClick();
  tree = h.render(h.React.createElement(WorkHub, props));
  byId(tree, 'kb-quick-input-needs_you').props.onChange({ target: { value: '确认线上发布窗口' } });
  tree = h.render(h.React.createElement(WorkHub, props));
  await byId(tree, 'kb-quick-form-needs_you').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'task.create' && p.title === '确认线上发布窗口' && p.status === 'waiting_human' && p.project_id === 'prj-app'));
});

test('Wave V2: mdAppendProgressNote drops oldest whole entries on boundary without mid-word slicing', () => {
  const first = mdAppendProgressNote('', 'first note', '09:00', 80);
  assert.equal(first, '[09:00] first note');
  const second = mdAppendProgressNote(first, 'second note', '09:05', 80);
  assert.equal(second, '[09:00] first note · [09:05] second note');
  const third = mdAppendProgressNote(second, 'third note that pushes over budget', '09:10', 60);
  assert.ok(third.startsWith('[09:05] ') || third.startsWith('[09:10] '), `must drop whole oldest entry, got: ${third}`);
  assert.ok(third.includes('[09:10] third note that pushes over budget'));
  assert.ok(third.length <= 60);
});
