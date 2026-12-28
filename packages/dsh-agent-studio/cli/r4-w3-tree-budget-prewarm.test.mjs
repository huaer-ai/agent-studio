// Wave 3 · PR 4/4 Regression Tests: Sub-Agent Execution Tree & Cancel-Tree, Hard Budget Circuit-Breaker, and Sandbox Pre-Warm Manager.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostState, Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { STUDIO_UX_RPC_METHODS, dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { buildUsageAnalytics, checkBudgetCircuitBreaker } from './usage-analytics.mjs';
import { prewarmHostSandboxImages, getSandboxWarmStatus, savePrewarmPolicy, triggerAutoPrewarmForHost } from './sandbox-prewarm.mjs';
import { createRunsTreePanel } from '../client/runs-tree-ui.mjs';
import { createRunsAnalyticsPanel } from '../client/runs-analytics-ui.mjs';
import { installClientAssets } from '../client/assets.mjs';
import { RUN_TEXT } from '../client/run-text.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-w3-pr4-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function makeMiniReact() {
  const states = [], refs = [], effects = [];
  let si = 0, ri = 0;
  return {
    Fragment: Symbol('F'),
    createElement(type, props, ...kids) {
      const flat = kids.flat(Infinity).filter(c => c != null && c !== false);
      return typeof type === 'function' ? type({ ...(props ?? {}), children: flat }) : { type, props: props ?? {}, children: flat };
    },
    reset() { si = 0; ri = 0; },
    useState(init) { const i = si++; if (states.length <= i) states.push(typeof init === 'function' ? init() : init); return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
    useRef(init) { const i = ri++; if (refs.length <= i) refs.push({ current: init }); return refs[i]; },
    useEffect(fn) { effects.push(fn); },
    async flush() { for (const fn of effects.splice(0)) fn(); await new Promise(r => setTimeout(r, 10)); },
  };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of (node.children ?? [])) findAll(c, pred, out);
  return out;
}

describe('Wave 3 PR 4/4: Sub-Agent Tree, Hard Budget Circuit-Breaker & Sandbox Pre-Warm', () => {
  it('builds cycle-safe parent->child tree with token/cost rollups and cancels subtree post-order', async t => {
    const { store } = makeStore(t);
    assert.ok(STUDIO_UX_RPC_METHODS.has('agent.tree'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('agent.cancel_tree'));

    const liveRuns = [
      { run_id: 'root-1', environment_id: 'ws-1', session_id: 's-1', backend: 'claude-code', state: RunState.running, started_at: '2026-12-28T01:00:00Z', usage_summary: { total_tokens: 1000, cost_usd: 0.1 } },
      { run_id: 'child-1', parent_run_id: 'root-1', environment_id: 'ws-1', session_id: 's-2', backend: 'codex', state: RunState.running, started_at: '2026-12-28T01:01:00Z', usage_summary: { total_tokens: 2000, cost_usd: 0.25 } },
      { run_id: 'grand-1', parent_run_id: 'child-1', environment_id: 'ws-1', session_id: 's-3', backend: 'codex', state: RunState.running, started_at: '2026-12-28T01:02:00Z', usage_summary: { total_tokens: 3000, cost_usd: 0.4 } },
      { run_id: 'child-done', parent_run_id: 'root-1', environment_id: 'ws-1', session_id: 's-4', backend: 'agy', state: RunState.completed, started_at: '2026-12-28T01:01:30Z', usage_summary: { total_tokens: 500, cost_usd: 0.05 } },
    ];
    const interruptOrder = [];
    const coordinator = {
      list: () => liveRuns,
      async controlAgentRun(_p, req) {
        assert.equal(req.command, 'interrupt');
        interruptOrder.push(req.run_id);
        const r = liveRuns.find(x => x.run_id === req.run_id);
        if (r) r.state = RunState.interrupted;
        return { run: r };
      },
    };
    const workspaces = { list: () => [{ workspace_id: 'ws-1', name: 'Core App' }] };

    const tree = await dispatchStudioUxRpc('agent.tree', {}, undefined, store.principal, { coordinator, workspaces, store });
    assert.equal(tree.root_count, 1);
    assert.equal(tree.count, 4);
    const rt = tree.roots[0];
    assert.equal(rt.run_id, 'root-1');
    assert.equal(rt.subtree_runs, 4);
    assert.equal(rt.subtree_running, 3);
    assert.equal(rt.subtree_completed, 1);
    assert.equal(rt.subtree_tokens, 6500);
    assert.equal(rt.subtree_cost_usd, 0.8);
    assert.equal(rt.children.length, 2);
    assert.equal(rt.children[0].children[0].run_id, 'grand-1');

    // Recursive cancel_tree interrupts deepest descendants first (grand-1 -> child-1 -> root-1) and skips completed sibling!
    const cancelled = await dispatchStudioUxRpc('agent.cancel_tree', { run_id: 'root-1' }, undefined, store.principal, { coordinator, store });
    assert.deepEqual(interruptOrder, ['grand-1', 'child-1', 'root-1']);
    assert.deepEqual(cancelled.cancelled, ['grand-1', 'child-1', 'root-1']);
    assert.deepEqual(cancelled.skipped, ['child-done']);
    assert.equal(cancelled.errors.length, 0);

    // UI render check for RunsTreePanel + EN/ZH key parity + ESM bundle check!
    assert.deepEqual(Object.keys(RUN_TEXT.en).sort(), Object.keys(RUN_TEXT.zh).sort());
    const R = makeMiniReact();
    const cancelCalls = [];
    const Panel = createRunsTreePanel({
      React: R,
      call: async (m, p) => { if (m === 'agent.tree') return tree; if (m === 'agent.cancel_tree') { cancelCalls.push(p); return { cancelled: ['root-1'] }; } return {}; },
      Badge: ({ label }) => ({ type: 'span', props: {}, children: [label] }),
      Button: ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] }),
      Problem: ({ error }) => ({ type: 'div', props: {}, children: [String(error)] }),
    });
    // Reset root running for UI cancel button check
    rt.state = RunState.running;
    rt.subtree_running = 1;
    Panel({ t: RUN_TEXT.zh, runs: liveRuns, workspaceLabelFor: () => 'Core App', onDone: async () => {} });
    await R.flush();
    R.reset();
    const uiTree = Panel({ t: RUN_TEXT.zh, runs: liveRuns, workspaceLabelFor: () => 'Core App', onDone: async () => {} });
    const nodes = findAll(uiTree, n => n.props?.['data-testid'] === 'run-tree-node');
    assert.equal(nodes.length, 4);
    const rollups = findAll(uiTree, n => n.props?.['data-testid'] === 'run-tree-rollup');
    assert.ok(rollups.some(n => JSON.stringify(n).includes('6.5k tok') && JSON.stringify(n).includes('$0.80')));
    const cancelBtn = findAll(uiTree, n => n.props?.['data-testid'] === 'run-tree-cancel')[0];
    await cancelBtn.props.onClick();
    assert.equal(cancelCalls[0].run_id, 'root-1');
  });

  it('enforces hard daily/monthly USD budget circuit-breaker on agent.dispatch with audited bypass_budget override', async t => {
    const { store } = makeStore(t);
    const todayIso = new Date().toISOString();
    const history = [
      { run_id: 'r-spend', environment_id: 'ws-1', backend: 'codex', model: 'gpt-5.4', state: 'completed', started_at: todayIso, usage_summary: { total_tokens: 50000, cost_usd: 12.5 } },
    ];
    const runLineage = {
      store,
      journal: { hasTables: () => true, listHistory: () => history },
      decorateRuns: r => r,
      decorateRun: r => r,
      validateDispatchLineage: async () => null,
      withDispatchMeta: async (_m, fn) => fn(),
      recordDispatched() {},
    };
    let dispatchCount = 0;
    const coordinator = {
      list: () => [],
      async dispatchAgentRun(_p, req) { dispatchCount += 1; return { run_id: `dispatched-${dispatchCount}`, environment_id: req.environment_id, session_id: req.session_id, backend: req.backend, state: RunState.running }; },
    };

    // Configure hard daily limit $10 (spent $12.50 -> tripped!)
    await dispatchStudioUxRpc('usage.budget.set', { daily_usd: 8, monthly_usd: 100, hard_daily_usd: 10, hard_monthly_usd: 200, enforce_hard_limit: true }, undefined, store.principal, { store });
    const check = checkBudgetCircuitBreaker(store.principal, { store, runLineage, coordinator });
    assert.equal(check.blocked, true);
    assert.equal(check.period, 'daily');
    assert.equal(check.spent_usd, 12.5);
    assert.equal(check.limit_usd, 10);

    const analytics = buildUsageAnalytics(store.principal, { days: 7 }, { store, workspaces: { list: () => [] }, runLineage, coordinator });
    assert.equal(analytics.budget.circuit_tripped, true);
    assert.equal(analytics.budget.circuit_period, 'daily');

    // New agent.dispatch MUST fail-closed with budget-limit-exceeded without calling coordinator!
    await assert.rejects(() => dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-block-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'run tests',
    }, undefined, store.principal, { coordinator, runLineage, store }), { code: 'budget-limit-exceeded' });
    assert.equal(dispatchCount, 0);

    // Explicit bypass_budget: true allows owner override and audits it!
    const bypassed = await dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-bypass-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'critical hotfix', bypass_budget: true,
    }, undefined, store.principal, { coordinator, runLineage, store });
    assert.equal(bypassed.run_id, 'dispatched-1');
    assert.equal(dispatchCount, 1);

    // Disabling enforce_hard_limit allows dispatches again!
    await dispatchStudioUxRpc('usage.budget.set', { enforce_hard_limit: false }, undefined, store.principal, { store });
    const unblocked = await dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-unblock-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'normal work',
    }, undefined, store.principal, { coordinator, runLineage, store });
    assert.equal(unblocked.run_id, 'dispatched-2');

    // UI render check for RunsAnalyticsPanel tripped alert + hard cap inputs!
    const R = makeMiniReact();
    const Panel = createRunsAnalyticsPanel({
      React: R,
      call: async () => analytics,
      Button: ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] }),
      Problem: ({ error }) => ({ type: 'div', props: {}, children: [String(error)] }),
    });
    Panel({ t: RUN_TEXT.en });
    await R.flush();
    R.reset();
    const tree = Panel({ t: RUN_TEXT.en });
    assert.equal(findAll(tree, n => n.props?.['data-testid'] === 'analytics-circuit-tripped').length, 1);
    assert.equal(findAll(tree, n => n.props?.['data-testid'] === 'usage-budget-hard-daily').length, 1);
    assert.equal(findAll(tree, n => n.props?.['data-testid'] === 'usage-budget-enforce').length, 1);
  });

  it('pre-warms sandbox images with concurrent pull coalescing, strict ref validation & auto-prewarm policy', async t => {
    const { store } = makeStore(t);
    assert.ok(STUDIO_UX_RPC_METHODS.has('host.sandbox.prewarm'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('host.sandbox.warm_status'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('host.sandbox.prewarm_policy'));

    const host = { host_id: 'h-gpu', name: 'gpu-box', state: HostState.ready, docker_ready: true };
    const hosts = { list: () => [host], get: (_p, id) => { assert.equal(id, 'h-gpu'); return host; } };
    const profiles = { assignedForExecution: () => ({ content: { sandbox_spec: { image: 'ghcr.io/huaer-ai/sandbox:latest' } } }) };
    const daemons = { getClient: () => ({ closed: false }) };

    const localImages = new Set();
    let pullCount = 0;
    const fakeExec = async (_daemon, argv) => {
      if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
        const img = argv[5];
        if (!localImages.has(img)) return { exitCode: 1, stdout: '', stderr: 'No such image' };
        return { exitCode: 0, stdout: `sha256:abc123|524288000\n`, stderr: '' };
      }
      if (argv[0] === 'docker' && argv[1] === 'pull') {
        pullCount += 1;
        await new Promise(r => setTimeout(r, 25));
        localImages.add(argv[2]);
        return { exitCode: 0, stdout: 'Pulled\n', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };

    // Rejects unsafe flag / injection image names!
    await assert.rejects(() => prewarmHostSandboxImages(store.principal, { host_id: 'h-gpu', image: '--privileged' }, { hosts, profiles, daemons, store }, fakeExec), { code: 'invalid-sandbox-image' });
    await assert.rejects(() => prewarmHostSandboxImages(store.principal, { host_id: 'h-gpu', image: 'alpine;rm -rf /' }, { hosts, profiles, daemons, store }, fakeExec), { code: 'invalid-sandbox-image' });

    // Concurrent prewarms for the same (host, image) coalesce into strictly ONE docker pull!
    const [r1, r2] = await Promise.all([
      prewarmHostSandboxImages(store.principal, { host_id: 'h-gpu' }, { hosts, profiles, daemons, store }, fakeExec),
      prewarmHostSandboxImages(store.principal, { host_id: 'h-gpu' }, { hosts, profiles, daemons, store }, fakeExec),
    ]);
    assert.equal(pullCount, 1, 'concurrent prewarms coalesce into 1 docker pull');
    assert.equal(r1.warm_count, 1);
    assert.equal(r2.results[0].coalesced, true);

    // Subsequent prewarm sees image already warm without pulling again!
    const r3 = await prewarmHostSandboxImages(store.principal, { host_id: 'h-gpu' }, { hosts, profiles, daemons, store }, fakeExec);
    assert.equal(pullCount, 1);
    assert.equal(r3.results[0].already_warm, true);

    // Warm status confirms profile_image_warm = true
    const st = await getSandboxWarmStatus(store.principal, { host_id: 'h-gpu', refresh: true }, { hosts, profiles, daemons, store }, fakeExec);
    assert.equal(st.hosts[0].profile_image_warm, true);

    // Save auto-prewarm policy with extra image & verify triggerAutoPrewarmForHost pulls it!
    await savePrewarmPolicy(store.principal, { auto_prewarm_on_online: true, extra_images: ['node:22-bookworm'] }, { store });
    const autoRes = await triggerAutoPrewarmForHost(store.principal, 'h-gpu', { hosts, profiles, daemons, store }, fakeExec);
    assert.equal(autoRes.warm_count, 2);
    assert.ok(localImages.has('node:22-bookworm'));

    // Verify full 5-asset ESM bundle compiles cleanly with runs-tree-ui.mjs inlined!
    const routes = new Map();
    const dispose = installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => ({ ok: true }) });
    t.after(() => dispose());
    let wsJs = '';
    routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET' }, { setHeader() {}, end(b) { wsJs = b.toString('utf8'); } });
    assert.ok(wsJs.includes('createRunsTreePanel') && wsJs.includes('runs-view-tree') && wsJs.includes('analytics-circuit-tripped'));
    const tmpOut = join(tmpdir(), `as-w3-pr4-${Date.now()}.mjs`);
    t.after(() => rmSync(tmpOut, { force: true }));
    writeFileSync(tmpOut, wsJs, 'utf8');
    execFileSync(process.execPath, ['--check', tmpOut]);
  });
});
