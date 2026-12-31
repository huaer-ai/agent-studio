import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { AssistantTaskService } from '../../agent-studio-assistant/index.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { searchCrossHostSessions } from './session-search.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { dispatchPrRpc } from './pr-rpc.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { PROACTIVE_PATROL_TITLE } from './assistant-patrol.mjs';
import { mhBuildScheduledItems } from '../client/muse-assistant-hub.mjs';
import { createMulticaKanban } from '../client/multica-kanban.mjs';
import { createMulticaProjectBar } from '../client/multica-work-inbox.mjs';
import { TEXT } from '../client/i18n.mjs';

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client');

function makeTempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-j-'));
  const store = new Store(dir);
  t.after(() => { store.close?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function makeReact() {
  const states = [];
  let idx = 0;
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c != null && c !== false);
      if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
      return { type, props: props ?? {}, children: flat };
    },
    reset() { idx = 0; },
    useState(init) {
      const i = idx++;
      if (states.length <= i) states.push(typeof init === 'function' ? init() : init);
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect() {},
  };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of (node.children ?? [])) findAll(c, pred, out);
  return out;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join(' ');
}

test('Wave J-1: session.search supports project_id (__none__ and specific project) and environment_id filters', async t => {
  const store = makeTempStore(t);
  const projects = new ProjectRegistry({ store });
  const pAlpha = projects.create('owner', { name: 'Alpha' });
  projects.bindWorkspace('owner', pAlpha.project_id, 'ws-a');

  const wsList = [
    { workspace_id: 'ws-a', name: 'alpha-repo', host_id: 'h1', anchor_path: '/anchors/ws-a', kind: 'sandbox' },
    { workspace_id: 'ws-u', name: 'unassigned-repo', host_id: 'h1', anchor_path: '/anchors/ws-u', kind: 'host' },
  ];
  const workspaces = {
    list: () => wsList,
    byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null,
  };
  const router = {
    locate: cwd => (cwd?.startsWith('/anchors/') ? { anchor: cwd } : undefined),
  };
  const getSessionPersistence = () => ({
    list: async () => [
      { id: 'sess-alpha', header: { cwd: '/anchors/ws-a', title: 'Alpha feature' }, updatedAt: '2026-12-31T08:00:00Z' },
      { id: 'sess-free', header: { cwd: '/anchors/ws-u', title: 'Loose experiment' }, updatedAt: '2026-12-31T07:00:00Z' },
      { id: 'sess-sa', header: { cwd: '/tmp/sa', title: 'Super Agent', agentPreset: 'super-agent' }, updatedAt: '2026-12-31T09:00:00Z' },
    ],
  });
  const deps = { ctx: {}, router, hosts: { list: () => [{ host_id: 'h1', name: 'node-1' }] }, workspaces, store, projects, getSessionPersistence };

  const alphaRes = await searchCrossHostSessions('owner', { project_id: pAlpha.project_id }, deps);
  assert.equal(alphaRes.sessions.length, 1);
  assert.equal(alphaRes.sessions[0].session_id, 'sess-alpha');
  assert.equal(alphaRes.sessions[0].project_id, pAlpha.project_id);
  assert.equal(alphaRes.sessions[0].project_name, 'Alpha');

  const noneRes = await searchCrossHostSessions('owner', { project_id: '__none__' }, deps);
  assert.deepEqual(noneRes.sessions.map(s => s.session_id), ['sess-free']);

  const envRes = await searchCrossHostSessions('owner', { environment_id: 'ws-a' }, deps);
  assert.deepEqual(envRes.sessions.map(s => s.session_id), ['sess-alpha']);
});

test('Wave J-2: assistant.schedule.* CRUD enforces owner-only governance, resident session scope & secret rejection', async t => {
  const store = makeTempStore(t);
  const records = new Map();
  let nextId = 1;
  records.set('sch-patrol', {
    id: 'sch-patrol', title: PROACTIVE_PATROL_TITLE, prompt: 'patrol', status: 'active',
    timing: { kind: 'every', every_seconds: 900 }, target: { kind: 'session', sessionId: 'sess-sa' },
  });
  records.set('sch-other', {
    id: 'sch-other', title: 'Other coding session job', prompt: 'run tests', status: 'active',
    timing: { kind: 'every', every_seconds: 3600 }, target: { kind: 'session', sessionId: 'sess-coding' },
  });

  const scheduleSvc = {
    list: async () => ({ items: [...records.values()] }),
    view: async ({ id }) => records.get(id) ?? { id, code: 'schedule_not_found' },
    create: async req => {
      const id = `sch-${nextId++}`;
      const rec = { id, title: req.title, prompt: req.prompt, status: 'active', timing: req.timing, target: req.target, updatedAt: new Date().toISOString() };
      records.set(id, rec);
      return rec;
    },
    edit: async req => {
      const cur = records.get(req.id);
      if (!cur) return { id: req.id, code: 'schedule_not_found' };
      if (req.action === 'delete') { records.delete(req.id); return { id: req.id, deleted: true }; }
      const next = {
        ...cur,
        ...(req.patch.title !== undefined ? { title: req.patch.title } : {}),
        ...(req.patch.prompt !== undefined ? { prompt: req.patch.prompt } : {}),
        ...(req.patch.timing !== undefined ? { timing: req.patch.timing } : {}),
        ...(req.patch.active !== undefined ? { status: req.patch.active ? 'active' : 'paused' } : {}),
      };
      records.set(req.id, next);
      return next;
    },
  };
  const liveSessions = new Map([
    ['sess-sa', { id: 'sess-sa', header: { agentPreset: 'super-agent', cwd: '/tmp/sa' } }],
    ['sess-coding', { id: 'sess-coding', header: { agentPreset: 'default', cwd: '/tmp/code' } }],
  ]);
  const ctx = {
    get: name => (name === 'schedule' ? scheduleSvc : (name === 'agentPresets' ? { presetForSession: s => s?.header?.agentPreset } : null)),
    sessions: liveSessions,
  };
  const deps = { ctx, store, workspaces: { list: () => [] } };

  // Governance guard rejects non-owner mutations
  assert.throws(() => assertOwnerGovernanceAllowed('assistant.schedule.create', 'orchestrator', { store, principal: 'owner' }), { code: 'owner-only-governance' });
  assert.throws(() => assertOwnerGovernanceAllowed('assistant.schedule.update', 'mcp', { store, principal: 'owner' }), { code: 'owner-only-governance' });
  assert.throws(() => assertOwnerGovernanceAllowed('assistant.schedule.delete', 'orchestrator', { store, principal: 'owner' }), { code: 'owner-only-governance' });
  await assert.rejects(
    () => dispatchAssistantRpc('assistant.schedule.create', { title: 'X', prompt: 'Y', kind: 'daily', time: '09:00' }, null, 'owner', { ...deps, via: 'orchestrator' }),
    { code: 'owner-only-governance' },
  );

  // Secret in prompt is rejected
  await assert.rejects(
    () => dispatchAssistantRpc('assistant.schedule.create', { title: 'Leak', prompt: 'Use sk-1234567890abcdef1234567890abcdef', kind: 'daily', time: '09:00', session_id: 'sess-sa' }, null, 'owner', deps),
    { code: 'schedule-secret-rejected' },
  );

  // Create daily schedule cleanly
  const created = await dispatchAssistantRpc('assistant.schedule.create', {
    title: 'GitHub Trending 每日追踪', prompt: '汇总今日趋势仓库', kind: 'daily', time: '09:10', time_zone: 'Asia/Shanghai', session_id: 'sess-sa',
  }, null, 'owner', deps);
  assert.equal(created.schedule.active, true);
  assert.equal(created.schedule.time, '09:10');
  assert.match(created.schedule.schedule_label, /Daily · 09:10/);

  // List returns ONLY custom resident schedules (excludes Patrol & non-resident coding session schedule)
  const listed = await dispatchAssistantRpc('assistant.schedule.list', {}, null, 'owner', deps);
  assert.equal(listed.available, true);
  assert.deepEqual(listed.schedules.map(s => s.schedule_id), [created.schedule.schedule_id]);

  // Cannot mutate non-resident schedule or Patrol via custom schedule RPC
  await assert.rejects(
    () => dispatchAssistantRpc('assistant.schedule.update', { schedule_id: 'sch-other', active: false }, null, 'owner', deps),
    { code: 'schedule-scope-forbidden' },
  );
  await assert.rejects(
    () => dispatchAssistantRpc('assistant.schedule.delete', { schedule_id: 'sch-patrol' }, null, 'owner', deps),
    { code: 'schedule-scope-forbidden' },
  );

  // Pause & delete custom schedule
  const paused = await dispatchAssistantRpc('assistant.schedule.update', { schedule_id: created.schedule.schedule_id, active: false }, null, 'owner', deps);
  assert.equal(paused.schedule.active, false);
  const deleted = await dispatchAssistantRpc('assistant.schedule.delete', { schedule_id: created.schedule.schedule_id }, null, 'owner', deps);
  assert.equal(deleted.deleted, true);
  const afterList = await dispatchAssistantRpc('assistant.schedule.list', {}, null, 'owner', deps);
  assert.equal(afterList.schedules.length, 0);
});

test('Wave J-3: pr.bind and agent.dispatch support optional task_id with fail-closed cross-project guard', async t => {
  const store = makeTempStore(t);
  const projects = new ProjectRegistry({ store });
  const tasks = new AssistantTaskService({ store });
  const pA = projects.create('owner', { name: 'ProjA' });
  const pB = projects.create('owner', { name: 'ProjB' });
  projects.bindWorkspace('owner', pA.project_id, 'ws-a');
  projects.bindWorkspace('owner', pB.project_id, 'ws-b');
  const workspaces = {
    get: (_p, id) => ({ workspace_id: id, host_id: 'h1', name: id, state: 'ready' }),
    list: () => [{ workspace_id: 'ws-a', host_id: 'h1' }, { workspace_id: 'ws-b', host_id: 'h1' }],
  };
  const taskA = tasks.create('owner', { title: 'Ship PR for A', project_id: pA.project_id }, { actor: 'owner' });

  // pr.bind fails closed when workspace is in ProjB
  const prReactions = { bind: async (_p, req) => ({ binding_id: 'prb-42', environment_id: req.environment_id, pr_number: 42 }) };
  await assert.rejects(
    () => dispatchPrRpc('pr.bind', { environment_id: 'ws-b', pr_number: 42, task_id: taskA.task_id }, null, 'owner', { prReactions, assistantTasks: tasks, projects, workspaces }),
    { code: 'cross-project-forbidden' },
  );
  // pr.bind succeeds & links pr_binding_id when workspace is in ProjA
  const bound = await dispatchPrRpc('pr.bind', { environment_id: 'ws-a', pr_number: 42, task_id: taskA.task_id }, null, 'owner', { prReactions, assistantTasks: tasks, projects, workspaces });
  assert.equal(bound.binding_id, 'prb-42');
  assert.equal(tasks.get('owner', taskA.task_id).pr_binding_id, 'prb-42');

  // agent.dispatch fails closed on cross-project task_id and links run_id on same-project task_id
  const coordinator = { dispatchAgentRun: async (_p, req) => ({ run_id: 'run-99', environment_id: req.environment_id, session_id: req.session_id, backend: req.backend, state: 'running', last_seq: 0 }) };
  await assert.rejects(
    () => dispatchAgentRpc('agent.dispatch', { op_id: 'op-1', environment_id: 'ws-b', session_id: 's1', backend: 'codex', task_id: taskA.task_id }, null, 'owner', { coordinator, workspaces, projects, assistantTasks: tasks }),
    { code: 'cross-project-forbidden' },
  );
  const run = await dispatchAgentRpc('agent.dispatch', { op_id: 'op-2', environment_id: 'ws-a', session_id: 's1', backend: 'codex', task_id: taskA.task_id }, null, 'owner', { coordinator, workspaces, projects, assistantTasks: tasks });
  assert.equal(run.run_id, 'run-99');
  assert.equal(tasks.get('owner', taskA.task_id).run_id, 'run-99');
});

test('Wave J-4: Kanban PR/CI/Workflow/Session badges, Muse custom schedules, Project Bar & Dark-Mode CSS audit', () => {
  // Muse scheduled items include customSchedules
  const schedItems = mhBuildScheduledItems({
    patrol: { available: true, enabled: true, interval_minutes: 15 },
    digestSched: { enabled: true, hour_utc: 1, minute_utc: 0 },
    customSchedules: [{ schedule_id: 'cs1', title: 'Daily News', kind: 'daily', active: true, schedule_label: 'Daily · 09:00', prompt: 'Summarize' }],
    autopilots: [{ rule_id: 'ap1', name: 'CI Watch', trigger_kind: 'cron', schedule_expr: '0 * * * *', state: 'enabled' }],
    t: TEXT.zh,
  });
  assert.equal(schedItems.length, 4);
  assert.ok(schedItems.some(it => it.kind === 'custom' && it.scheduleId === 'cs1' && it.enabled === true));

  // Kanban renders PR, Workflow, Session badges & collapses empty footers
  const R = makeReact();
  const Kanban = createMulticaKanban({ React: R });
  let openedSid = null;
  const tree = Kanban({
    t: TEXT.zh, zh: true,
    tasks: [
      { task_id: 't1', title: 'Rich task', status: 'in_progress', live_pr_state: 'open', live_pr_ci: 'passed', live_workflow_status: 'running', session_id: 'sess-1' },
      { task_id: 't2', title: 'Bare task', status: 'todo' },
    ],
    onOpenSession: sid => { openedSid = sid; },
  });
  assert.match(textOf(findAll(tree, n => n.props?.['data-testid'] === 'kb-pr-t1')[0]), /PR · passed/);
  assert.match(textOf(findAll(tree, n => n.props?.['data-testid'] === 'kb-wf-t1')[0]), /WF · running/);
  const sessBtn = findAll(tree, n => n.props?.['data-testid'] === 'kb-sess-t1')[0];
  sessBtn.props.onClick({ stopPropagation() {} });
  assert.equal(openedSid, 'sess-1');
  const emptyFoot = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('as-kb-card-foot is-empty'));
  assert.equal(emptyFoot.length, 1);

  // ProjectBar expands Project Sessions list and jumps to clicked session
  const R2 = makeReact();
  const Bar = createMulticaProjectBar({ React: R2, Button: ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] }) });
  let jumped = null;
  const barProps = {
    t: TEXT.zh, activeProject: { project_id: 'p1', name: 'Alpha' }, budget: { today_usd: 1.25, month_usd: 8.5 },
    scopedWorkspaces: [{ workspace_id: 'w1', name: 'repo-1', state: 'ready', connection: { state: 'connected' } }],
    projectSessions: [{ session_id: 's-proj-1', title: 'Fix auth bug', workspace_name: 'repo-1', run_state: 'running' }],
    openRunSession: ({ session_id }) => { jumped = session_id; },
  };
  let barTree = Bar(barProps);
  findAll(barTree, n => n.props?.['data-testid'] === 'mc-project-sessions-toggle')[0].props.onClick();
  R2.reset();
  barTree = Bar(barProps);
  const sessRow = findAll(barTree, n => n.props?.['data-testid'] === 'mc-proj-sess-s-proj-1')[0];
  assert.ok(sessRow, 'Project Sessions list must render clickable session row');
  sessRow.props.onClick();
  assert.equal(jumped, 's-proj-1');

  // CSS Dark-mode semantic surface tokens + 6 P0 pixel rules + zero undefined legacy CSS vars
  const css = fs.readFileSync(path.join(CLIENT_DIR, 'styles.css'), 'utf8');
  for (const needle of [
    '--as-surface-subtle:', '--as-surface-track:', '--as-surface-card:', '--as-surface-raised:', '--as-warn-ink:',
    'body[data-ds-dark-theme]', 'corner-shape:round', '.as-mc-prop-dotwrap select.as-mc-prop-val{width:100%',
    '.as-kb-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;align-items:stretch',
    '.as-wb-head{display:flex;align-items:center', '.as-seg{display:inline-flex;align-self:flex-start',
    '.as-muse-seg-ico-wrap{position:relative', '.as-btn-danger-ghost',
  ]) {
    assert.ok(css.includes(needle), `styles.css missing required Wave J craft rule: ${needle}`);
  }
  for (const f of fs.readdirSync(CLIENT_DIR).filter(x => /\.(mjs|js|css)$/.test(x) && !x.endsWith('.test.mjs'))) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, f), 'utf8');
    for (const badVar of ['--as-line', '--as-surface-alt', '--as-surface-2', '--dsw-alias-border-subtle']) {
      assert.ok(!src.includes(badVar), `${f} still references undefined CSS var ${badVar}`);
    }
  }
});
