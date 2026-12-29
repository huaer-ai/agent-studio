// End-to-end UI tests for 3-Business-Layer Web Panel components (Q13-Q17):
// Layer 3 Projects & Full-Stack BudgetLedger Analytics, Layer 1 Personal Assistant (Digest/Checkpoints/Triage/Memory),
// Layer 2 Declarative Playbooks & Detached Workflows, Command Palette routes, and bilingual i18n symmetry.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspacesTab } from './workspaces-tab.mjs';
import { createRunsAnalyticsPanel } from './runs-analytics-ui.mjs';
import { createNotifyTab } from './notify-tab.mjs';
import { createAutopilotTab } from './autopilot-tab.mjs';
import { buildPaletteCommands, filterPaletteCommands } from './command-palette.mjs';
import { TEXT } from './i18n.mjs';
import { THREE_LAYER_ERRORS, THREE_LAYER_TEXT } from './three-layer-text.mjs';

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
    Button: ({ label, onClick, disabled, testId, submit }) => React.createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, 'data-testid': testId }, label),
    Field: ({ label, children }) => React.createElement('div', null, label, children),
    TextInput: ({ value, onChange, testId, placeholder }) => React.createElement('input', { value, placeholder, 'data-testid': testId, onChange: e => onChange(e.target.value) }),
    Problem: ({ error, testId }) => React.createElement('div', { 'data-testid': testId }, `${error?.code ?? ''}:${error?.message ?? ''}`),
    Menu: () => React.createElement('div', null),
    Icon: () => React.createElement('span', null),
    Empty: ({ text }) => React.createElement('div', null, text),
    SectionHead: ({ title, children }) => React.createElement('div', null, title, children),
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

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return Array.isArray(node.children) ? node.children.map(textOf).join(' ') : '';
}

const byId = (tree, id) => find(tree, n => n.props?.['data-testid'] === id);
const flush = () => new Promise(r => setTimeout(r, 20));

test('3-Layer i18n EN/ZH symmetry and zero CJK leaks in EN', () => {
  assert.deepEqual(Object.keys(THREE_LAYER_TEXT.en).sort(), Object.keys(THREE_LAYER_TEXT.zh).sort());
  assert.deepEqual(Object.keys(THREE_LAYER_ERRORS.en).sort(), Object.keys(THREE_LAYER_ERRORS.zh).sort());
  for (const [k, v] of Object.entries(THREE_LAYER_ERRORS.en)) {
    assert.doesNotMatch(v, /[\u4e00-\u9fff]/, `THREE_LAYER_ERRORS.en.${k} leaked CJK`);
    assert.ok(TEXT.en.errors[k] && TEXT.zh.errors[k], `missing error key ${k} in TEXT`);
  }
});

test('Layer 3 UI: WorkspacesTab switches to ProjectsPanel, creates project, binds workspace, and displays BudgetLedger analytics', async () => {
  const calls = [];
  const projects = [{
    project_id: 'prj-1', name: 'payments', description: 'Checkout', state: 'active',
    allowed_host_tags: ['linux'], allowed_playbooks: ['default-general'],
    budget: { daily_usd: 10, monthly_usd: 100, hard_daily_usd: 25, hard_monthly_usd: 200, enforce_hard_limit: true },
    workspace_ids: ['ws-1'],
  }];
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'project.list') return { projects };
    if (method === 'budget.ledger.status') return { scope: 'project', project_id: payload.project_id, today_usd: 1.25, month_usd: 9.5 };
    if (method === 'project.create') { projects.push({ ...payload, project_id: 'prj-2', state: 'active', workspace_ids: [] }); return { project: projects[1] }; }
    if (method === 'project.bind_workspace') { projects[0].workspace_ids.push(payload.workspace_id); return { project: projects[0] }; }
    return { ok: true };
  };
  const h = makeHarness();
  const WorkspacesTab = createWorkspacesTab(h.deps(call));
  const run = async (_name, fn) => fn();
  const data = {
    loaded: true, hosts: [{ host_id: 'h1', name: 'lab', state: 'ready', daemon_online: true, tags: ['linux'] }],
    profiles: [], workspaces: [
      { workspace_id: 'ws-1', host_id: 'h1', name: 'api', remote_root: '/srv/api', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } },
      { workspace_id: 'ws-2', host_id: 'h1', name: 'web', remote_root: '/srv/web', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } },
    ],
  };

  let tree = h.render(h.React.createElement(WorkspacesTab, { t: TEXT.en, data, hostName: () => 'lab', run, busy: null, load: async () => {}, go: () => {}, intent: { view: 'projects' } }));
  await flush();
  tree = h.render(h.React.createElement(WorkspacesTab, { t: TEXT.en, data, hostName: () => 'lab', run, busy: null, load: async () => {}, go: () => {} }));

  assert.ok(byId(tree, 'projects-panel'), 'ProjectsPanel must mount when intent.view=projects');
  assert.match(textOf(byId(tree, 'project-spend-prj-1')), /\$1\.25.*\$9\.50/);

  // Invalid negative budget blocks Save rather than coercing to 0
  byId(tree, 'project-new').props.onClick();
  tree = h.render(h.React.createElement(WorkspacesTab, { t: TEXT.en, data, hostName: () => 'lab', run, busy: null, load: async () => {}, go: () => {} }));
  byId(tree, 'project-name').props.onChange({ target: { value: 'bad-cap' } });
  byId(tree, 'project-hard-daily-usd').props.onChange({ target: { value: '-5' } });
  tree = h.render(h.React.createElement(WorkspacesTab, { t: TEXT.en, data, hostName: () => 'lab', run, busy: null, load: async () => {}, go: () => {} }));
  assert.ok(byId(tree, 'project-budget-invalid'), 'negative budget must show invalid hint');
  assert.equal(byId(tree, 'project-save').props.disabled, true, 'Save must be disabled on invalid budget');

  // Bind ws-2 into prj-1
  byId(tree, 'project-bind-select-prj-1').props.onChange({ target: { value: 'ws-2' } });
  tree = h.render(h.React.createElement(WorkspacesTab, { t: TEXT.en, data, hostName: () => 'lab', run, busy: null, load: async () => {}, go: () => {} }));
  await byId(tree, 'project-bind-btn-prj-1').props.onClick();
  await flush();
  assert.ok(calls.some(([m, p]) => m === 'project.bind_workspace' && p.project_id === 'prj-1' && p.workspace_id === 'ws-2'));

  // RunsAnalyticsPanel full-stack ledger + by_project breakdown
  const h2 = makeHarness();
  const Analytics = createRunsAnalyticsPanel(h2.deps(async () => ({
    summary: { total_runs: 3, completed_runs: 3, failed_runs: 0, success_rate_pct: 100, total_tokens: 15000, total_cost_usd: 2.5, unpriced_tokens: 0, today_cost_usd: 1.2, month_cost_usd: 2.5, central_and_verifier_month_usd: 0.7 },
    budget: { daily_usd: 10, monthly_usd: 100, hard_daily_usd: 0, hard_monthly_usd: 0, enforce_hard_limit: false, daily_pct: 12, monthly_pct: 2, status: 'ok' },
    daily: [{ date: '2026-12-29', runs: 3, completed: 3, failed: 0, tokens: 15000, cost_usd: 2.5 }],
    by_workspace: [], by_model: [],
    by_project: [{ project_id: 'prj-1', name: 'payments', runs: 3, tokens: 12000, cost_usd: 1.8 }],
    ledger_by_source: { central_llm: { cost_usd: 0.45, count: 4, tokens: 2000 }, auxiliary_triage: { cost_usd: 0.05, count: 6, tokens: 500 }, verifier: { cost_usd: 0.2, count: 1, tokens: 500 } },
  })));
  let atree = h2.render(h2.React.createElement(Analytics, { t: TEXT.zh }));
  await flush();
  atree = h2.render(h2.React.createElement(Analytics, { t: TEXT.zh }));
  assert.match(textOf(byId(atree, 'analytics-by-project')), /payments.*\$1\.80/);
  assert.match(textOf(byId(atree, 'analytics-ledger-sources')), /中控助手 LLM.*\$0\.45.*只读分诊.*:ro 验证器/);
});

test('Layer 1 UI: NotifyTab -> AssistantPanel renders Digest, handles checkpoint-head-drift explicit confirm, Triage & Memory', async () => {
  const calls = [];
  let driftRejectedOnce = false;
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'triage.digest') return { headline: 'Studio Digest: 1 overnight checkpoint(s) · 1 urgent', counts: { urgent: 1, action: 0, info: 0, sleeping_checkpoints: 1 } };
    if (method === 'triage.status') return { slot_id: 'studio-triage', bound: true, configured: false, degraded_to_regex: true, error_code: 'triage-unavailable', error_message: 'no aux model', route: null };
    if (method === 'dsh.models.list') return { providers: [{ route: 'deepseek-official', configured: true, models: ['deepseek-flash'] }, { route: 'studio:codex', configured: true, models: ['o3'] }] };
    if (method === 'assistant.digest_schedule.get') return { schedule: { enabled: false, hour_utc: 1, minute_utc: 0, send_when_clear: false } };
    if (method === 'triage.list') return { items: [{ triage_id: 'trg-1', title: 'CI failed on PR #9', priority: 'urgent', source_kind: 'ci_event', state: 'open', triage_model: 'deterministic-fallback', summary: 'unit tests failed', suggested_action: 'Inspect CI logs' }] };
    if (method === 'triage.promote') return { mode: payload.mode, item: { triage_id: payload.triage_id, state: 'promoted', promoted_ref: 'sess-res-1' }, promoted_ref: 'sess-res-1' };
    if (method === 'checkpoint.list') return { checkpoints: [{ checkpoint_id: 'hcp-1', title: 'Overnight Refactor', state: 'sleeping_awaiting_human', git_ref: 'feat/x', expected_head_sha: 'abcdef123456', summary: 'Ready for morning sign-off' }] };
    if (method === 'memory.list') return { entries: [{ memory_id: 'mem-1', scope: 'global', category: 'preference', key: 'test_cmd', value: 'npm test' }] };
    if (method === 'project.list') return { projects: [] };
    if (method === 'checkpoint.resume') {
      if (!payload.allow_head_drift && !driftRejectedOnce) {
        driftRejectedOnce = true;
        throw Object.assign(new Error('branch head moved'), { code: 'checkpoint-head-drift' });
      }
      return { checkpoint: { checkpoint_id: 'hcp-1', state: 'resumed' } };
    }
    return { ok: true };
  };
  const h = makeHarness();
  const NotifyTab = createNotifyTab(h.deps(call));
  const run = async (_name, fn) => fn();

  let tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null, intent: { view: 'assistant' } }));
  await flush();
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));

  assert.ok(byId(tree, 'assistant-panel'));
  assert.match(textOf(byId(tree, 'as1-digest-headline')), /1 overnight checkpoint/);
  assert.ok(byId(tree, 'as1-triage-status-pill'), 'triage status diagnostic pill must render');
  assert.ok(byId(tree, 'as1-triage-fb-trg-1'), 'fallback triage badge must render for deterministic-fallback item');

  // Open triage model picker -> lists ONLY central non-studio:* models and saves via triage.config.set
  byId(tree, 'as1-triage-config-toggle').props.onClick();
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  const selText = textOf(byId(tree, 'as1-triage-model-select'));
  assert.match(selText, /deepseek-official \/ deepseek-flash/);
  assert.doesNotMatch(selText, /studio:codex/);
  byId(tree, 'as1-triage-model-select').props.onChange({ target: { value: 'deepseek-official::deepseek-flash' } });
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  await byId(tree, 'as1-triage-model-save').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'triage.config.set' && p.provider === 'deepseek-official' && p.model === 'deepseek-flash'));

  // Click Resume -> triggers checkpoint-head-drift -> displays explicit drift warning + exact SHA detail
  await byId(tree, 'as1-cp-resume-hcp-1').props.onClick();
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  assert.ok(byId(tree, 'as1-cp-drift-hcp-1'), 'drift warning banner must appear after checkpoint-head-drift');
  assert.match(textOf(byId(tree, 'as1-cp-drift-detail-hcp-1')), /branch head moved/);
  await byId(tree, 'as1-cp-resume-drift-hcp-1').props.onClick();
  await flush();
  assert.ok(calls.some(([m, p]) => m === 'checkpoint.resume' && p.checkpoint_id === 'hcp-1' && p.allow_head_drift === true));

  // Promote triage item -> real triage.promote RPC (not hollow resolve!)
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  await byId(tree, 'as1-triage-promote-trg-1').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'triage.promote' && p.triage_id === 'trg-1' && p.mode === 'assistant'));

  // Add long-term memory entry
  byId(tree, 'as1-mem-add').props.onClick();
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  byId(tree, 'as1-mem-key').props.onChange({ target: { value: 'lang' } });
  byId(tree, 'as1-mem-value').props.onChange({ target: { value: 'zh-CN' } });
  tree = h.render(h.React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  await byId(tree, 'as1-mem-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'memory.put' && p.key === 'lang' && p.value === 'zh-CN'));
});

test('Layer 2 UI: AutopilotTab -> WorkflowsPanel registers Playbook, starts detached Workflow, inspects stages & handles drift resume', async () => {
  const calls = [];
  let driftHit = false;
  const call = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'playbook.list') return { playbooks: [{ playbook_id: 'default-general', name: 'Default General', builtin: true, roles: { builder: {}, verifier: {} }, stages: [{ id: 'implement', kind: 'agent' }, { id: 'verify', kind: 'verify_ro' }, { id: 'signoff', kind: 'human_gate' }], constraints: { max_budget_usd: 10 } }] };
    if (method === 'workflow.list') return { workflows: [{ workflow_run_id: 'wfr-1', playbook_id: 'default-general', environment_id: 'ws-1', goal: 'Ship auth', status: 'sleeping_awaiting_human', stages: [{ stage_id: 'implement', kind: 'agent', status: 'completed', deterministic_op_id: 'wf:wfr-1:implement:a1', output_summary: 'implemented' }, { stage_id: 'verify', kind: 'verify_ro', status: 'completed', verdict: 'pass', output_summary: 'ok' }, { stage_id: 'signoff', kind: 'human_gate', status: 'sleeping_awaiting_human' }] }] };
    if (method === 'project.list') return { projects: [] };
    if (method === 'workflow.start') return { workflow: { workflow_run_id: 'wfr-2', status: 'running' } };
    if (method === 'workflow.resume') {
      if (!payload.allow_head_drift && !driftHit) {
        driftHit = true;
        throw Object.assign(new Error('cannot verify head'), { code: 'checkpoint-head-unverified' });
      }
      return { workflow: { workflow_run_id: 'wfr-1', status: 'running' } };
    }
    return { ok: true };
  };
  const h = makeHarness();
  const AutopilotTab = createAutopilotTab(h.deps(call));
  const run = async (_name, fn) => fn();
  const data = { workspaces: [{ workspace_id: 'ws-1', name: 'api', kind: 'sandbox', state: 'ready' }], profiles: [] };

  let tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null, intent: { view: 'workflows' } }));
  await flush();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));

  assert.ok(byId(tree, 'workflows-panel'));
  assert.equal(byId(tree, 'wf-pb-remove-default-general'), null, 'builtin playbook must not render remove button');

  // Register Playbook using example template
  byId(tree, 'wf-pb-register-toggle').props.onClick();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  byId(tree, 'wf-pb-load-example').props.onClick();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  await byId(tree, 'wf-pb-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'playbook.register' && p.spec?.playbook_id === 'custom-feature-review'));

  // Start detached workflow
  byId(tree, 'wf-start-workspace').props.onChange({ target: { value: 'ws-1' } });
  byId(tree, 'wf-start-goal').props.onChange({ target: { value: 'Add billing webhook' } });
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  await byId(tree, 'wf-start-form').props.onSubmit({ preventDefault() {} });
  assert.ok(calls.some(([m, p]) => m === 'workflow.start' && p.environment_id === 'ws-1' && p.goal === 'Add billing webhook'));

  // Expand stages and verify deterministic_op_id + :ro verdict displayed
  byId(tree, 'wf-stages-toggle-wfr-1').props.onClick();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  assert.match(textOf(byId(tree, 'wf-stages-wfr-1')), /wf:wfr-1:implement:a1.*verify_ro.*pass/);

  // Resume sleeping workflow gate -> unverified head warning + detail -> explicit confirm
  await byId(tree, 'wf-resume-wfr-1').props.onClick();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  assert.ok(byId(tree, 'wf-drift-wfr-1'));
  assert.match(textOf(byId(tree, 'wf-drift-detail-wfr-1')), /cannot verify head/);
  await byId(tree, 'wf-resume-drift-wfr-1').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'workflow.resume' && p.workflow_run_id === 'wfr-1' && p.allow_head_drift === true));

  // 2-step workflow cancel confirmation
  byId(tree, 'wf-cancel-wfr-1').props.onClick();
  tree = h.render(h.React.createElement(AutopilotTab, { t: TEXT.en, data, run, busy: null }));
  assert.ok(byId(tree, 'wf-cancel-confirm-wfr-1'), 'workflow cancel requires 2-step confirmation');

  // Command palette routes for all 3 layers & explicit return views
  const opened = [];
  const items = buildPaletteCommands({ isZh: true, handlers: { openTab: (tab, intent) => opened.push([tab, intent]) } });
  filterPaletteCommands(items, '项目 预算')[0].run();
  filterPaletteCommands(items, 'playbook 编排')[0].run();
  filterPaletteCommands(items, '晨报 检查点')[0].run();
  items.find(i => i.id === 'nav-workspaces').run();
  items.find(i => i.id === 'nav-autopilot').run();
  items.find(i => i.id === 'nav-notify').run();
  assert.deepEqual(opened, [
    ['workspaces', { view: 'projects' }],
    ['autopilot', { view: 'workflows' }],
    ['notify', { view: 'assistant' }],
    ['workspaces', { view: 'workspaces' }],
    ['autopilot', { view: 'rules' }],
    ['notify', { view: 'mobile' }],
  ]);
});
