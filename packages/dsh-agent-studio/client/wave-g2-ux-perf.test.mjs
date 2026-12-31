// Wave G2 Desktop UX & Frontend Performance Regressions (UX-02..UX-04, UX-06..UX-13).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createPlaybookBuilder } from './playbook-builder.mjs';
import { createWorkflowsPanel } from './workflows-panel.mjs';
import { createSuperAgentBriefing } from './super-agent-briefing.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { createCockpitRunInspector } from './cockpit-run-inspector.mjs';
import { createHostsTab } from './hosts-tab.mjs';
import { installDshNativeSlots } from './dsh-slots.mjs';
import { createAssistantGoalsSection } from './assistant-goals-section.mjs';
import { createAssistantPanel } from './assistant-panel.mjs';
import { createSessionFolder, createSessionEnvironmentRow } from './session-folder.mjs';
import { wbIsTerminalDemoted, wbSetTerminalDemoted, wbSubscribeTerminalDemoted } from './sidebar-workbench.mjs';
import { encodeHtmlLocation } from '../sidebar/html-preview-token.mjs';
import { installRawRoutes } from '../sidebar/raw-routes.mjs';
import { TEXT } from './i18n.mjs';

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
    useMemo(fn) { return fn(); },
    useEffect(fn, deps) {
      const inst = active;
      const i = inst.effIdx++;
      const prev = inst.effects[i];
      if (!prev || !sameDeps(prev, deps)) {
        inst.effects[i] = deps;
        inst.pending.push({ i, fn });
      }
    },
  };
  const expand = (node, path = 'r') => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      const inst = getInst(key);
      inst.idx = 0; inst.refIdx = 0; inst.effIdx = 0;
      const prev = active;
      active = inst;
      const out = node.type({ ...node.props, children: node.children });
      active = prev;
      return expand(out, key);
    }
    return { ...node, children: (node.children ?? []).map((c, idx) => expand(c, `${path}.${idx}`)) };
  };
  const flushEffects = () => {
    for (const inst of instances.values()) {
      const pending = inst.pending.splice(0);
      for (const { i, fn } of pending) {
        if (typeof inst.cleanups[i] === 'function') inst.cleanups[i]();
        inst.cleanups[i] = fn();
      }
    }
  };
  const unmount = () => {
    for (const inst of instances.values()) {
      for (const fn of inst.cleanups) { if (typeof fn === 'function') fn(); }
      inst.cleanups = [];
    }
  };
  const h = React.createElement;
  const Button = ({ label, onClick, disabled, testId, pressed }) => h('button', { onClick, disabled, 'data-testid': testId, 'aria-pressed': pressed }, label);
  const Field = ({ label, children }) => h('div', { 'data-field': label }, children);
  const TextInput = ({ value, onChange, testId, placeholder, disabled }) => h('input', { value, disabled, placeholder, 'data-testid': testId, onChange: e => onChange(e?.target ? e.target.value : e) });
  const Empty = ({ text }) => h('div', { 'data-empty': '1' }, text);
  const Badge = ({ label, state }) => h('span', { 'data-badge': state }, label);
  const Problem = ({ error }) => h('div', { 'data-problem': '1' }, error?.message ?? String(error));
  const SectionHead = ({ title, children }) => h('div', { 'data-section': title }, title, ...(children ?? []));
  const render = (Comp, props) => {
    let curProps = props;
    const state = { tree: null };
    state.rerender = (nextProps = curProps) => { curProps = nextProps; state.tree = expand(h(Comp, curProps)); return state.tree; };
    state.runEffects = () => { flushEffects(); return state.rerender(); };
    state.unmount = unmount;
    state.rerender();
    return state;
  };
  return { React, Button, Field, TextInput, Empty, Badge, Problem, SectionHead, render };
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (pred(node)) acc.push(node);
  for (const c of node.children ?? []) findAll(c, pred, acc);
  return acc;
}
const findByTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id)[0] ?? null;
const textOf = node => {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join(' ');
};

describe('Wave G2 — Desktop UX & Frontend Perf Regressions', () => {
  it('UX-02: PlaybookBuilder uses non-editable stage/task keys and buffers partial decimal budget & CSV tools until blur', () => {
    const { React, Button, Field, TextInput, render } = makeHarness();
    const { PlaybookBuilder } = createPlaybookBuilder({ React, Button, Field, TextInput });
    let lastJson = JSON.stringify({
      playbook_id: 'pb-1', name: 'Test', constraints: { max_budget_usd: 2, allowed_tools: ['bash'] },
      roles: { worker: { description: 'w' } },
      stages: [{ stage_id: 'plan', kind: 'agent_task', role: 'worker', tasks: [{ task_id: 't1', prompt: 'hi' }] }],
    });
    const r = render(PlaybookBuilder, { t: TEXT.en, mode: 'visual', specText: lastJson, onChangeSpec: s => { lastJson = s; }, disabled: false });
    const stageCard = findByTestId(r.tree, 'pbb-stage-0');
    assert.equal(stageCard.props.key, 'stage-0', 'stage key must not depend on editable stage_id');
    const budgetIn = findByTestId(r.tree, 'pbb-max-budget');
    budgetIn.props.onChange({ target: { value: '1.' } });
    r.rerender({ t: TEXT.en, mode: 'visual', specText: lastJson, onChangeSpec: s => { lastJson = s; }, disabled: false });
    assert.equal(findByTestId(r.tree, 'pbb-max-budget').props.value, '1.', 'partial decimal input must stay intact while typing');
    findByTestId(r.tree, 'pbb-max-budget').props.onChange({ target: { value: '1.5' } });
    findByTestId(r.tree, 'pbb-max-budget').props.onBlur({ target: { value: '1.5' } });
    assert.equal(JSON.parse(lastJson).constraints.max_budget_usd, 1.5);
  });

  it('UX-03: WorkflowsPanel unwraps diff_summary, uses f.kind||f.status, and drops stale out-of-order stage detail replies', async () => {
    const { React, Button, Field, TextInput, Empty, Badge, Problem, SectionHead, render } = makeHarness();
    const deferred = {};
    const call = async (method, payload) => {
      if (method === 'playbook.list') return { playbooks: [] };
      if (method === 'project.list') return { projects: [] };
      if (method === 'workflow.list') {
        return {
          workflows: [{
            workflow_run_id: 'wf-1', playbook_id: 'p', goal: 'g1', status: 'completed',
            stages: [
              { stage_id: 's1', status: 'completed', remote_run_id: 'run-1' },
              { stage_id: 's2', status: 'completed', remote_run_id: 'run-2' },
            ],
          }],
        };
      }
      if (method === 'agent.diff') return new Promise(res => { deferred[payload.run_id] = res; });
      return {};
    };
    const Panel = createWorkflowsPanel({ React, call, Button, Field, TextInput, Empty, Badge, Problem, SectionHead });
    const r = render(Panel, { t: TEXT.en, workspaces: [], run: (_k, fn) => fn(), busy: null });
    r.runEffects();
    await new Promise(res => setTimeout(res, 10));
    r.rerender();
    findByTestId(r.tree, 'wf-stages-toggle-wf-1').props.onClick();
    r.rerender();
    findByTestId(r.tree, 'wf-stage-diff-wf-1-s1').props.onClick();
    findByTestId(r.tree, 'wf-stage-diff-wf-1-s2').props.onClick();
    deferred['run-2']({ diff_summary: { branch: 'main', files: [{ path: 'src/fresh.mjs', kind: 'A', additions: 7, deletions: 2 }], additions: 7, deletions: 2 } });
    await new Promise(res => setTimeout(res, 10));
    deferred['run-1']({ diff_summary: { branch: 'old', files: [{ path: 'src/stale.mjs', status: 'M', additions: 1, deletions: 0 }], additions: 1, deletions: 0 } });
    await new Promise(res => setTimeout(res, 10));
    r.rerender();
    const stagesBox = findByTestId(r.tree, 'wf-stages-wf-1');
    const txt = textOf(stagesBox);
    assert.ok(txt.includes('A src/fresh.mjs') && txt.includes('+7/-2'), `diff_summary wrapper must render changed files, got: ${txt}`);
    assert.ok(!txt.includes('stale.mjs'), `stale out-of-order stage diff must be dropped, got: ${txt}`);
  });

  it('UX-04: SuperAgentBriefing disables Undo button while busy', async () => {
    const { React, render } = makeHarness();
    let resolveToggle;
    const call = async method => {
      if (method === 'assistant.briefing.get') {
        return {
          tasks: [{ task_id: 't-1', title: 'Ship', status: 'todo', priority: 'high' }, { task_id: 't-2', title: 'Verify', status: 'todo', priority: 'normal' }],
          triage: [], memory_drafts: [], checkpoints: [], counts: { open_tasks: 2 },
        };
      }
      if (method === 'task.update') return new Promise(res => { resolveToggle = res; });
      return {};
    };
    const Card = createSuperAgentBriefing({ React, call, isZh: () => false, readTimeoutMs: 2000 });
    const r = render(Card, { sessionId: 's-1', eventTick: 0 });
    r.runEffects();
    await new Promise(res => setTimeout(res, 10));
    r.rerender();
    findByTestId(r.tree, 'sab-tab-tasks').props.onClick();
    r.rerender();
    const doneBtns1 = findAll(r.tree, n => n.props?.['data-testid'] === 'sab-task-done');
    doneBtns1[0].props.onClick();
    await new Promise(res => setTimeout(res, 5));
    resolveToggle({});
    await new Promise(res => setTimeout(res, 10));
    r.rerender();
    const doneBtns2 = findAll(r.tree, n => n.props?.['data-testid'] === 'sab-task-done');
    doneBtns2[1].props.onClick();
    r.rerender();
    const undoBtn = findByTestId(r.tree, 'sab-undo-btn');
    assert.equal(undoBtn.props.disabled, true, 'Undo button must be disabled while another update is in flight');
    resolveToggle({});
    await new Promise(res => setTimeout(res, 10));
    r.unmount();
  });

  it('UX-06 / UX-08 / UX-11: client.js skips 1Hz run.step full reload, terminal demotion notifies subscribers, and CockpitRunsDrawer debounces eventTick bursts', async () => {
    const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
    assert.match(clientSrc, /ev\?\.payload\?\.topic===`run`&&ev\?\.payload\?\.action===`step`/);
    const cockpitSrc = readFileSync(new URL('./session-cockpit.mjs', import.meta.url), 'utf8');
    assert.match(cockpitSrc, /wbSubscribeTerminalDemoted/);
    assert.match(cockpitSrc, /events\.topicAt\?\.assistant/);
    assert.match(cockpitSrc, /openStudioTab\?\.\('workspaces'\);\s*return;/);

    const seen = [];
    const unsub = wbSubscribeTerminalDemoted(v => seen.push(v));
    const prev = wbIsTerminalDemoted();
    wbSetTerminalDemoted(!prev);
    wbSetTerminalDemoted(prev);
    unsub();
    assert.deepEqual(seen, [!prev, prev]);

    const { React, Button, Problem, render } = makeHarness();
    const calls = [];
    const Drawer = createCockpitRunsDrawer({ React, call: async m => { calls.push(m); return { missions: [], items: [] }; }, Button, Problem });
    const r = render(Drawer, { t: TEXT.en, sessionRuns: [], workspaceId: 'ws-1', currentSessionId: 's-1', eventTick: 0 });
    r.runEffects();
    assert.equal(calls.filter(m => m === 'mission.list').length, 1, 'initial mount must fire immediately');
    r.rerender({ t: TEXT.en, sessionRuns: [], workspaceId: 'ws-1', currentSessionId: 's-1', eventTick: 1 });
    r.runEffects();
    r.rerender({ t: TEXT.en, sessionRuns: [], workspaceId: 'ws-1', currentSessionId: 's-1', eventTick: 2 });
    r.runEffects();
    assert.equal(calls.filter(m => m === 'mission.list').length, 1, 'rapid eventTick updates must debounce');
    await new Promise(res => setTimeout(res, 290));
    assert.equal(calls.filter(m => m === 'mission.list').length, 2, 'debounced burst must coalesce into one trailing refresh');
    r.unmount();
  });

  it('UX-07: CockpitModelPicker submits live dshProvider when clicking thinking effort under dsh backend', async () => {
    const { React, Button, render } = makeHarness();
    const patches = [];
    const Picker = createCockpitModelPicker({
      React,
      call: async (method, payload) => { if (method === 'session.policy.set') patches.push(payload); return { model_switch: { mode: 'switched', model: payload.model } }; },
      Button,
    });
    const r = render(Picker, {
      t: TEXT.en,
      sessionId: 'sess-1',
      dshSelection: { provider: 'live-prov', model: 'm1' },
      rich: {
        policy: { backend: 'dsh', model: 'm1', dsh_provider: 'stale-prov', reasoning_effort: 'low', permission_mode: 'default' },
        code_agents: [{
          id: 'dsh', name: 'DSH', ready: true,
          models: [{ id: 'm1', label: 'M1', dsh_provider: 'live-prov', dsh_model: 'm1', reasoningEfforts: ['low', 'high'] }],
        }],
      },
    });
    findByTestId(r.tree, 'cockpit-model-picker-toggle').props.onClick();
    r.rerender();
    findByTestId(r.tree, 'picker-effort-high').props.onClick();
    await new Promise(res => setTimeout(res, 5));
    assert.equal(patches[0].dsh_provider, 'live-prov', 'thinking effort click must use live dshProvider instead of stale policy.dsh_provider');
    assert.equal(patches[0].reasoning_effort, 'high');
  });

  it('UX-10: CockpitRunInspector guards diffSeqRef across run switches and session-folder deduplicates concurrent RPCs', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const diffResolvers = {};
    const Inspector = createCockpitRunInspector({
      React, Button, Problem,
      call: async (method, payload) => {
        if (method === 'agent.replay') return { events: [] };
        if (method === 'agent.diff') return new Promise(res => { diffResolvers[payload.run_id] = res; });
        return {};
      },
    });
    const r = render(Inspector, { t: TEXT.en, run: { run_id: 'r-1', backend: 'codex', state: 'completed' } });
    r.runEffects();
    findByTestId(r.tree, 'ri-tab-diff').props.onClick();
    r.rerender({ t: TEXT.en, run: { run_id: 'r-1', backend: 'codex', state: 'completed' } });
    r.runEffects();
    r.rerender({ t: TEXT.en, run: { run_id: 'r-2', backend: 'codex', state: 'completed' } });
    r.runEffects();
    diffResolvers['r-1']?.({ diff_summary: { files: [{ path: 'stale.mjs', additions: 1, deletions: 0 }], additions: 1, deletions: 0 } });
    diffResolvers['r-2']?.({ diff_summary: { files: [{ path: 'fresh.mjs', additions: 5, deletions: 0 }], additions: 5, deletions: 0 } });
    await new Promise(res => setTimeout(res, 10));
    r.rerender({ t: TEXT.en, run: { run_id: 'r-2', backend: 'codex', state: 'completed' } });
    const diffTxt = textOf(findByTestId(r.tree, 'ri-diff-output'));
    assert.ok(diffTxt.includes('fresh.mjs') && !diffTxt.includes('stale.mjs'));
    r.unmount();

    const prevDoc = globalThis.document;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    try {
      let folderCalls = 0;
      const folderCall = async () => { folderCalls += 1; await new Promise(res => setTimeout(res, 10)); return { local: true }; };
      const h1 = makeHarness(), h2 = makeHarness();
      const Proj = createSessionFolder({ React: h1.React, call: folderCall, isZh: () => false, timeoutMs: 2000, pollMs: 5000 });
      const Env = createSessionEnvironmentRow({ React: h2.React, call: folderCall, timeoutMs: 2000, pollMs: 5000 });
      const r1 = h1.render(Proj, { sessionId: 'sess-dedup', useProjection: () => '/tmp', useSessions: () => '/tmp', useWorkspaces: () => '/tmp', useHost: () => '/home', useContextMenu: () => ({ getTriggerProps: () => ({}) }), renderFactorySlot: () => null, t: k => k });
      const r2 = h2.render(Env, { sessionId: 'sess-dedup', useWorkspaces: () => ({ workspaceId: 'w1', title: 'W' }), useWorkspaceAccess: () => false, editProject: () => {}, t: k => k });
      r1.runEffects();
      r2.runEffects();
      await new Promise(res => setTimeout(res, 25));
      assert.equal(folderCalls, 1, 'Project and ManagedEnvironmentRow must coalesce concurrent session.folder.get calls');
      r1.unmount(); r2.unmount();
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('UX-12: /sidebar/html preserves query params on 302 and re-mints expired token on authenticated HTML navigation', async () => {
    assert.equal(encodeHtmlLocation('tok123', 's1', '/ws/index.html', '?tab=metrics'), '/sidebar/html/~tok123/s1/ws/index.html?tab=metrics');
    const routes = new Map();
    const webServer = {
      exact: new Map(),
      prefixes: new Map([['/sidebar/html', { kind: 'prefix', path: '/sidebar/html', handler: () => {} }]]),
      upgrades: new Map(),
      register(r) { routes.set(r.path, r); return r; },
      registerUpgrade(r) { return r; },
    };
    let admitted = true;
    const dispose = installRawRoutes({
      webServer,
      admit: () => admitted,
      session: async id => (id === 's1' ? { sessionId: 's1', anchor: '/ws', workspace: { state: 'ready' } } : undefined),
      files: () => ({
        operate: async ({ op }) => (op === 'stat' ? { isFile: true, size: 10 } : {}),
        download: async () => ({ data: Buffer.from('<html>ok</html>').toString('base64'), version: '1' }),
      }),
      anchorsRoot: '/anchors',
    });
    try {
      const handler = webServer.prefixes.get('/sidebar/html').handler;
      const runReq = async (url, accept = 'text/html') => {
        let status = 0, headers = {}, body = '';
        await handler(
          { method: 'GET', url, headers: { accept } },
          {
            headersSent: false,
            writeHead(s, h) { status = s; headers = h; },
            end(b) { body = b ? String(b) : ''; },
          },
        );
        return { status, headers, body };
      };
      const r1 = await runReq('/sidebar/html/s1/ws/index.html?view=live');
      assert.equal(r1.status, 302);
      assert.match(r1.headers.location, /^\/sidebar\/html\/~[^/]+\/s1\/ws\/index\.html\?view=live$/);
      const r2 = await runReq('/sidebar/html/~expiredtokenvalue12345/s1/ws/index.html?view=live');
      assert.equal(r2.status, 302, 'authenticated expired HTML nav should re-mint fresh token');
      assert.match(r2.headers.location, /^\/sidebar\/html\/~[^/]+\/s1\/ws\/index\.html\?view=live$/);
      const r3 = await runReq('/sidebar/html/~expiredtokenvalue12345/s1/ws/app.js?v=1', 'text/html');
      assert.equal(r3.status, 403, 'expired token on non-HTML asset must fail closed');
      admitted = false;
      const r4 = await runReq('/sidebar/html/~expiredtokenvalue12345/s1/ws/index.html?view=live');
      assert.equal(r4.status, 403, 'unauthenticated expired HTML nav must fail closed');
    } finally {
      dispose();
    }
  });

  it('UX-13: HostsTab telemetry error, ModelsSettingsFooter error/unmount guard, and Goal/Memory Edit->Create & Escape', async () => {
    const { React, Button, Field, TextInput, Empty, Badge, Problem, SectionHead, render } = makeHarness();
    const HostsTab = createHostsTab({ React, call: async () => { throw new Error('telemetry down'); }, Button, Badge, Field, TextInput, Empty, Problem, SectionHead });
    const rh = render(HostsTab, { t: TEXT.en, data: { loaded: true, hosts: [{ host_id: 'h1', name: 'box', state: 'ready', address: '1.2.3.4', tags: [] }], workspaces: [], profiles: [], checks: {} }, run: () => {}, busy: null, load: () => {} });
    rh.runEffects();
    await new Promise(res => setTimeout(res, 10));
    rh.rerender();
    assert.ok(textOf(findByTestId(rh.tree, 'fleet-telemetry-err')).includes('telemetry down'));

    let footerComp = null;
    installDshNativeSlots({
      inject(_n, fn) { fn(); return () => {}; },
      register(meta, comp) { if (meta.id === 'agent-studio-sync') footerComp = comp; },
    }, { React: makeHarness().React, call: async () => { throw new Error('models offline'); }, isZh: () => false, openStudioTab: () => {} });
    assert.ok(footerComp);
    const hSlot = makeHarness();
    let slotFooter = null;
    installDshNativeSlots({
      inject(_n, fn) { fn(); return () => {}; },
      register(meta, comp) { if (meta.id === 'agent-studio-sync') slotFooter = comp; },
    }, { React: hSlot.React, call: async () => { throw new Error('models offline'); }, isZh: () => false, openStudioTab: () => {} });
    const rs = hSlot.render(slotFooter, {});
    rs.runEffects();
    await new Promise(res => setTimeout(res, 10));
    rs.rerender();
    assert.ok(textOf(findByTestId(rs.tree, 'studio-dsh-models-footer-err')).includes('models offline'));
    rs.unmount();

    const hg = makeHarness();
    const Goals = createAssistantGoalsSection({ React: hg.React, call: async () => ({}), Button: hg.Button, Field: hg.Field, TextInput: hg.TextInput, Empty: hg.Empty, SectionHead: hg.SectionHead });
    const rg = hg.render(Goals, { t: TEXT.en, run: (_k, fn) => fn(), busy: null, tasks: [{ task_id: 'g1', title: 'Edit me', status: 'todo', priority: 'normal' }], loaded: true });
    findByTestId(rg.tree, 'ag-task-edit-g1').props.onClick();
    rg.rerender();
    assert.equal(findByTestId(rg.tree, 'ag-form-title').props.value, 'Edit me');
    findByTestId(rg.tree, 'ag-task-add').props.onClick();
    rg.rerender();
    assert.ok(findByTestId(rg.tree, 'ag-task-form'), 'clicking Add while editing must reset to Create and stay open');
    assert.equal(findByTestId(rg.tree, 'ag-form-title').props.value, '');
    findByTestId(rg.tree, 'ag-task-form').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    rg.rerender();
    assert.equal(findByTestId(rg.tree, 'ag-task-form'), null, 'Escape must close goal form');

    const ha = makeHarness();
    const Assistant = createAssistantPanel({
      React: ha.React,
      call: async m => {
        if (m === 'memory.list') return { entries: [{ memory_id: 'm1', scope: 'global', category: 'preference', key: 'k1', value: 'v1', confirmed: true }] };
        if (m === 'triage.list') return { items: [] };
        if (m === 'checkpoint.list') return { checkpoints: [] };
        if (m === 'task.list') return { tasks: [] };
        if (m === 'project.list') return { projects: [] };
        if (m === 'assistant.digest') return { digest: null };
        return {};
      },
      Button: ha.Button, Field: ha.Field, TextInput: ha.TextInput, Empty: ha.Empty, Badge: ha.Badge, Problem: ha.Problem, SectionHead: ha.SectionHead,
    });
    const ra = ha.render(Assistant, { t: TEXT.en, run: (_k, fn) => fn(), busy: null, workspaces: [] });
    ra.runEffects();
    await new Promise(res => setTimeout(res, 10));
    ra.rerender();
    findByTestId(ra.tree, 'as1-mem-edit-m1').props.onClick();
    ra.rerender();
    assert.equal(findByTestId(ra.tree, 'as1-mem-key').props.value, 'k1');
    findByTestId(ra.tree, 'as1-mem-add').props.onClick();
    ra.rerender();
    assert.ok(findByTestId(ra.tree, 'as1-mem-form'), 'clicking Add memory while editing must reset to Create and stay open');
    assert.equal(findByTestId(ra.tree, 'as1-mem-key').props.value, '');
    findByTestId(ra.tree, 'as1-mem-form').props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    ra.rerender();
    assert.equal(findByTestId(ra.tree, 'as1-mem-form'), null, 'Escape must close memory form');
  });
});
