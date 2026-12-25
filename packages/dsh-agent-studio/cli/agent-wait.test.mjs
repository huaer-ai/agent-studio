import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { AgentRun, RunState } from '../router/agent-run.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { dispatchAgentRpc, resolveWaitTimeoutLimits, waitForAgentRuns } from './agent-wait.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { installOrchestratorTools } from './orchestrator-tools.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { groupRunsByParentSession } from '../client/run-inbox-helpers.mjs';
import { createRunsTab } from '../client/runs-tab.mjs';
import { RUN_TEXT } from '../client/run-text.mjs';
import { StudioError } from '../store.mjs';

function makeFakeCoordinator() {
  const runs = new Map();
  const owners = new Map();
  const listeners = new Map();

  const addRun = (principal, props) => {
    const run = new AgentRun(props);
    runs.set(run.id, run);
    owners.set(run.id, principal);
    return run;
  };
  const emit = (runId, ev) => {
    const run = runs.get(runId);
    assert.ok(run, `unknown run ${runId}`);
    run.applyEvent({ run_id: runId, ...ev });
    const set = listeners.get(runId);
    if (set) {
      for (const fn of [...set]) fn({ run_id: runId, ...ev }, run.view());
    }
  };

  return {
    runs,
    owners,
    listeners,
    addRun,
    emit,
    get(principal, runId) {
      const run = runs.get(runId);
      if (!run || owners.get(runId) !== principal) throw new StudioError('run-not-found', `run ${runId} not found`);
      return run.view();
    },
    list(principal, filter = {}) {
      const out = [];
      for (const [id, run] of runs) {
        if (owners.get(id) !== principal) continue;
        if (filter.environment_id && run.environment_id !== filter.environment_id) continue;
        if (filter.session_id && run.session_id !== filter.session_id) continue;
        out.push(run.view());
      }
      return out;
    },
    subscribe(runId, fn) {
      if (!listeners.has(runId)) listeners.set(runId, new Set());
      listeners.get(runId).add(fn);
      return () => {
        const set = listeners.get(runId);
        if (set) {
          set.delete(fn);
          if (set.size === 0) listeners.delete(runId);
        }
      };
    },
  };
}

test('M3: studio_agent_wait returns immediately on pre-existing approval without since, and blocks without spinning when since matches observed_seq', async () => {
  const coord = makeFakeCoordinator();
  const lineage = new RunLineageStore({ coordinator: coord });
  coord.addRun('owner-1', { id: 'run-a', environment_id: 'env-1', session_id: 'sess-1', backend: 'codex' });
  lineage.trackRun('run-a', 'owner-1', 'env-1');

  // Trigger approval BEFORE first wait call (simulates dispatch-to-wait race).
  coord.emit('run-a', { seq: 5, kind: 'approval_request', data: { approval_id: 'appr-5' } });

  // 1) First wait without `since` returns immediately (zero delay).
  const first = await waitForAgentRuns('owner-1', { run_ids: ['run-a'], timeout_ms: 500 }, { coordinator: coord, runLineage: lineage });
  assert.equal(first.status, 'triggered');
  assert.equal(first.timed_out, false);
  assert.equal(first.triggered.length, 1);
  assert.equal(first.triggered[0].event, 'approval_request');
  assert.equal(first.triggered[0].approval_id, 'appr-5');
  assert.equal(first.triggered[0].seq, 5);
  assert.equal(first.observed_seq['run-a'], 5);

  // 2) Anti-spin: emit unrelated stdout events (seq 6, 7) while approval appr-5 is still pending.
  // Re-calling wait with since={ 'run-a': 5 } MUST NOT spin; it must block until timeout and advance observed_seq to 7.
  coord.emit('run-a', { seq: 6, kind: 'stdout', data: { text: 'noise 1' } });
  coord.emit('run-a', { seq: 7, kind: 'stdout', data: { text: 'noise 2' } });
  const t0 = Date.now();
  const second = await waitForAgentRuns('owner-1', {
    run_ids: ['run-a'],
    since: first.observed_seq,
    timeout_ms: 80,
  }, { coordinator: coord, runLineage: lineage });
  const elapsed = Date.now() - t0;
  assert.equal(second.status, 'still_running');
  assert.equal(second.timed_out, true);
  assert.equal(second.triggered.length, 0);
  assert.equal(second.observed_seq['run-a'], 7);
  assert.ok(elapsed >= 60, `expected anti-spin block until timeout, elapsed=${elapsed}ms`);

  // 3) Already-terminal run: triggers without since, blocks without spinning when since >= exit_seq.
  coord.emit('run-a', { seq: 10, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
  const termFirst = await waitForAgentRuns('owner-1', { run_ids: ['run-a'], timeout_ms: 500 }, { coordinator: coord, runLineage: lineage });
  assert.equal(termFirst.status, 'triggered');
  assert.equal(termFirst.triggered[0].event, 'exited');
  assert.equal(termFirst.observed_seq['run-a'], 10);

  const termSecond = await waitForAgentRuns('owner-1', {
    run_ids: ['run-a'],
    since: termFirst.observed_seq,
    timeout_ms: 70,
  }, { coordinator: coord, runLineage: lineage });
  assert.equal(termSecond.status, 'still_running');
  assert.equal(termSecond.timed_out, true);
  assert.equal(termSecond.triggered.length, 0);
  lineage.dispose();
});

test('M3: strict events filtering ignores unsubscribed approval_request while still advancing observed_seq', async () => {
  const coord = makeFakeCoordinator();
  const lineage = new RunLineageStore({ coordinator: coord });
  coord.addRun('owner-1', { id: 'run-f', environment_id: 'env-1', session_id: 'sess-f', backend: 'claude-code' });
  lineage.trackRun('run-f', 'owner-1', 'env-1');

  setTimeout(() => {
    coord.emit('run-f', { seq: 9, kind: 'approval_request', data: { approval_id: 'appr-ignored' } });
  }, 15);

  const res = await waitForAgentRuns('owner-1', {
    run_ids: ['run-f'],
    events: ['exited'],
    timeout_ms: 90,
  }, { coordinator: coord, runLineage: lineage });
  assert.equal(res.status, 'still_running');
  assert.equal(res.timed_out, true);
  assert.equal(res.triggered.length, 0);
  assert.equal(res.observed_seq['run-f'], 9);
  lineage.dispose();
});

test('M3: 3 concurrent child runs wake within 200ms and AbortSignal releases all listeners cleanly', async () => {
  const coord = makeFakeCoordinator();
  for (const id of ['r1', 'r2', 'r3']) {
    coord.addRun('owner-1', { id, environment_id: 'env-1', session_id: `s-${id}`, backend: 'codex' });
  }

  const t0 = Date.now();
  setTimeout(() => {
    coord.emit('r2', { seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
  }, 20);
  const res = await waitForAgentRuns('owner-1', { run_ids: ['r1', 'r2', 'r3'], timeout_ms: 2000 }, { coordinator: coord });
  assert.equal(res.status, 'triggered');
  assert.equal(res.triggered[0].run_id, 'r2');
  assert.equal(res.triggered[0].event, 'exited');
  assert.ok(Date.now() - t0 < 200, 'expected fast wake within 200ms');
  assert.equal(coord.listeners.size, 0, 'all wait subscriptions must be cleaned up on trigger');

  // AbortSignal immediately cleans up all subscriptions.
  const ac = new AbortController();
  const pending = waitForAgentRuns('owner-1', {
    run_ids: ['r1', 'r3'],
    timeout_ms: 5000,
  }, { coordinator: coord, signal: ac.signal });
  assert.equal(coord.listeners.size, 2);
  ac.abort(new Error('orchestrator-cancelled'));
  await assert.rejects(() => pending, /orchestrator-cancelled/);
  assert.equal(coord.listeners.size, 0, 'AbortSignal must release every subscription immediately');
});

test('M3: dynamic timeout limits derive from dsh runtime and studio_agent_wait enforces forbidden-in-workspace-session', async () => {
  const derived = resolveWaitTimeoutLimits({ config: { toolTimeoutMs: 120_000 } });
  assert.equal(derived.maxTimeoutMs, 110_000);
  assert.equal(derived.source, 'ctx.config.toolTimeoutMs');

  const fallback = resolveWaitTimeoutLimits({});
  assert.equal(fallback.maxTimeoutMs, 50_000);
  assert.equal(fallback.source, 'default_conservative_50s');

  const registered = new Map();
  installOrchestratorTools(
    { tools: { register: def => { registered.set(def.name, def); return () => registered.delete(def.name); } } },
    {
      invoke: async () => ({ ok: true }),
      router: { locate: cwd => (cwd === '/anchors/ws-1' ? { anchor: '/anchors/ws-1' } : undefined) },
      anchorsRoot: '/anchors',
      onDenied: () => {},
    },
  );
  const waitTool = registered.get('studio_agent_wait');
  assert.ok(waitTool, 'studio_agent_wait must be registered');
  await assert.rejects(
    () => waitTool.execute({ run_ids: ['r1'] }, { agent: { session: { header: { cwd: '/anchors/ws-1' } } } }),
    err => err?.code === 'forbidden-in-workspace-session',
  );
});

test('M3 D6-A: lineage propagates through DaemonClient.startAgent, recovers on attachActiveRuns, rejects forged parent_session_id, and groups UI tree', async () => {
  const ownedSessions = new Map([['owner-1', new Set(['sess-orch-1'])]]);
  const verifySessionOwner = async (principal, sessionId) => ownedSessions.get(principal)?.has(sessionId) === true;
  const auditLogs = [];
  const fakeStore = {
    principal: 'owner-1',
    audit: (...args) => auditLogs.push(args),
    db: {
      prepare: sql => ({
        get: key => {
          if (sql.includes('deployment')) {
            if (key === 'agent_run_binding:run-parent-durable') return { value: JSON.stringify({ principal_id: 'owner-1', environment_id: 'env-1' }) };
            if (key === 'agent_run_binding:run-reattached') return { value: JSON.stringify({ principal_id: 'owner-1', environment_id: 'env-1' }) };
            return undefined;
          }
          return { principal_id: 'owner-1' };
        },
      }),
    },
  };
  const coord = makeFakeCoordinator();
  const lineage = new RunLineageStore({ coordinator: coord, store: fakeStore, verifySessionOwner });

  // 1) Wire DaemonClient and verify AsyncLocalStorage propagates D6-A fields into agent.start payload.
  const fromDaemon = new PassThrough();
  const toDaemon = new PassThrough();
  const client = new DaemonClient({ input: fromDaemon, output: toDaemon });
  const receivedStart = [];
  toDaemon.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const req = JSON.parse(line);
      if (req.method === 'agent.start') {
        receivedStart.push(req.params);
        fromDaemon.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { run_id: req.params.run_id, state: 'running', last_seq: 1 } }) + '\n');
      } else if (req.method === 'agent.list') {
        fromDaemon.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            runs: [
              { run_id: 'run-legit', env_id: 'env-1', state: 'completed', parent_session_id: 'sess-orch-1', label: 'worker-1', exit_seq: 12, last_seq: 12 },
              { run_id: 'run-forged', env_id: 'env-1', state: 'running', parent_session_id: 'sess-other-tenant', label: 'spoofed', last_seq: 3 },
            ],
          },
        }) + '\n');
      } else if (req.method === 'agent.attach') {
        fromDaemon.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { run_id: req.params.run_id, state: 'running', last_seq: 3, truncated: false, events: [] } }) + '\n');
      }
    }
  });
  lineage.hookDaemons({ clients: new Map([['h1', client]]) });

  coord.dispatchAgentRun = async (principal, input) => {
    await client.startAgent({ run_id: 'run-child-1', env_id: input.environment_id, backend: input.backend, workdir: '/workspace' });
    const r = coord.addRun(principal, { id: 'run-child-1', environment_id: input.environment_id, session_id: input.session_id, backend: input.backend });
    return r.view();
  };

  const dispatched = await dispatchAgentRpc('agent.dispatch', {
    op_id: 'op-1', environment_id: 'env-1', session_id: 'sess-child-1', backend: 'codex',
    parent_session_id: 'sess-orch-1', label: 'frontend',
  }, undefined, 'owner-1', { coordinator: coord, runLineage: lineage });

  assert.equal(dispatched.parent_session_id, 'sess-orch-1');
  assert.equal(dispatched.label, 'frontend');
  assert.equal(receivedStart.length, 1);
  assert.equal(receivedStart[0].parent_session_id, 'sess-orch-1');
  assert.equal(receivedStart[0].label, 'frontend');

  // Forged parent_session_id at dispatch time MUST be rejected.
  await assert.rejects(
    () => dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-2', environment_id: 'env-1', session_id: 'sess-child-2', backend: 'codex',
      parent_session_id: 'sess-not-mine',
    }, undefined, 'owner-1', { coordinator: coord, runLineage: lineage }),
    err => err?.code === 'forbidden-parent-session',
  );

  // 2) Simulated central restart recovery: attachActiveRuns replays valid parent_session_id and rejects forged one.
  const recoveredLineage = new RunLineageStore({ coordinator: coord, store: fakeStore, verifySessionOwner });
  const rLegit = await recoveredLineage.ingestDaemonSummary({
    env_id: 'env-1',
    summary: { run_id: 'run-legit', parent_session_id: 'sess-orch-1', label: 'worker-1', exit_seq: 12, last_seq: 12 },
  });
  assert.equal(rLegit.accepted, true);
  assert.equal(rLegit.rejected_parent_session, false);
  assert.equal(recoveredLineage.decorateRun({ run_id: 'run-legit' }).parent_session_id, 'sess-orch-1');
  assert.equal(recoveredLineage.seqStateOf('run-legit').exit_seq, 12);

  const rForged = await recoveredLineage.ingestDaemonSummary({
    env_id: 'env-1',
    summary: { run_id: 'run-forged', parent_session_id: 'sess-other-tenant', label: 'spoofed', last_seq: 3 },
  });
  assert.equal(rForged.rejected_parent_session, true);
  assert.equal(recoveredLineage.decorateRun({ run_id: 'run-forged' }).parent_session_id, undefined);
  assert.ok(auditLogs.some(row => row[1] === 'agent.lineage_reject' && row[2] === 'run-forged'));

  // Direct attachAgent recovery path (persisted binding lookup + order-independent parent_run_id verification).
  const rDirect = await recoveredLineage.ingestDaemonSummary({
    attached: { run_id: 'run-reattached', parent_session_id: 'sess-orch-1', parent_run_id: 'run-parent-durable', label: 'rebound', approval_seq: 4, exit_seq: 8, last_seq: 8, events: [] },
  });
  assert.equal(rDirect.accepted, true);
  assert.equal(recoveredLineage.decorateRun({ run_id: 'run-reattached' }).parent_run_id, 'run-parent-durable');
  assert.equal(recoveredLineage.seqStateOf('run-reattached').approval_seq, 4);
  assert.equal(recoveredLineage.seqStateOf('run-reattached').exit_seq, 8);

  // 3) UI parent-child tree grouping collapses children under parent_session_id while preserving standalone runs.
  const items = groupRunsByParentSession([
    { run_id: 'solo', state: 'running' },
    { run_id: 'c1', state: 'running', parent_session_id: 'sess-orch-1', label: 'backend' },
    { run_id: 'c2', state: 'completed', parent_session_id: 'sess-orch-1', label: 'tests' },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'single');
  assert.equal(items[1].kind, 'parent_group');
  assert.equal(items[1].parent_session_id, 'sess-orch-1');
  assert.equal(items[1].runs.length, 2);
  assert.equal(items[1].summary.running, 1);
  assert.equal(items[1].summary.completed, 1);

  client.close();
  lineage.dispose();
  recoveredLineage.dispose();
});

test('M3 UI: RunsTab renders collapsible parent_session_id tree group and child label chips', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) });
  const fakeReact = { createElement: h, useState: init => [typeof init === 'function' ? init() : init, () => {}], useEffect: () => {}, useRef: init => ({ current: init }) };
  const RunsTab = createRunsTab({
    React: fakeReact,
    call: async () => ({}),
    Badge: ({ label }) => h('span', null, label),
    Button: ({ label, testId }) => h('button', { 'data-testid': testId }, label),
    TextInput: ({ value }) => h('input', { value }),
    Empty: ({ text }) => h('div', null, text),
    SectionHead: ({ title }) => h('h3', null, title),
    Problem: () => null,
    requestId: () => '1',
    timeoutMs: 1000,
  });
  const flatten = node => {
    if (!node || typeof node !== 'object') return [];
    if (typeof node.type === 'function') return flatten(node.type(node.props));
    return [node, ...(node.children ?? []).flatMap(flatten)];
  };
  const tree = flatten(RunsTab({
    t: { ...RUN_TEXT.en, state: { running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted', connected: 'Connected', disconnected: 'Disconnected' }, runs: 'Runs', noRuns: 'No runs', egressTitle: 'Egress', noEgress: 'None', egressRules: n => `${n}`, egressProxied: n => `${n}`, egressDenied: n => `${n}` },
    data: {
      hosts: [],
      workspaces: [{ workspace_id: 'env-1', name: 'sandbox-1', host_id: 'h1' }],
      runs: [
        { run_id: 'r-solo', environment_id: 'env-1', session_id: 's-solo', backend: 'codex', state: 'running', last_seq: 1 },
        { run_id: 'r-c1', environment_id: 'env-1', session_id: 's-c1', parent_session_id: 'sess-orch-9', label: 'api', backend: 'claude-code', state: 'running', last_seq: 2 },
        { run_id: 'r-c2', environment_id: 'env-1', session_id: 's-c2', parent_session_id: 'sess-orch-9', label: 'web', backend: 'codex', state: 'running', last_seq: 3 },
      ],
      egress: {},
    },
    staleRuns: false,
    staleEgress: {},
    run: () => {},
    busy: new Set(),
    load: async () => {},
    hostName: id => id,
  }));
  const parentGroups = tree.filter(n => n.props?.['data-testid'] === 'run-parent-group');
  assert.equal(parentGroups.length, 1);
  assert.equal(parentGroups[0].props['data-parent-session'], 'sess-orch-9');
  const labels = tree.filter(n => n.props?.['data-testid'] === 'run-label').map(n => n.children.join(''));
  assert.deepEqual(labels, ['api', 'web']);
});

test('resolveWaitTimeoutLimits & waitForAgentRuns survive Cordis Context proxies throwing on un-injected services', async () => {
  const cordisProxy = new Proxy({
    config: {},
    get(name) {
      if (name === 'tools') return { defaultTimeoutMs: 42_000 };
      return undefined;
    },
  }, {
    get(target, prop) {
      if (prop === 'agent' || prop === 'tools') {
        throw new Error(`property ${String(prop)} is not injected`);
      }
      return target[prop];
    },
  });
  const limits = resolveWaitTimeoutLimits(cordisProxy);
  assert.equal(limits.source, 'ctx.tools.defaultTimeoutMs');
  assert.equal(limits.maxTimeoutMs, 32_000);

  const throwingAllProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'get') return () => undefined;
      throw new Error(`property ${String(prop)} is not injected`);
    },
  });
  const fallback = resolveWaitTimeoutLimits(throwingAllProxy);
  assert.equal(fallback.source, 'default_conservative_50s');

  const coord = makeFakeCoordinator();
  coord.addRun('p1', { id: 'r-cordis', environment_id: 'env-1', session_id: 's1', backend: 'codex' });
  coord.emit('r-cordis', { kind: 'exited', seq: 1, data: { exit_code: 0 } });
  const waited = await waitForAgentRuns('p1', { run_ids: ['r-cordis'], timeout_ms: 1000 }, { coordinator: coord, ctx: throwingAllProxy });
  assert.equal(waited.status, 'triggered');
  assert.equal(waited.triggered[0].run_id, 'r-cordis');
});

test('RunLineageStore.hookDaemons enables full_access for container Codex runs while preserving read_only and bare-host modes', () => {
  const lineage = new RunLineageStore({});
  const fakeClient = { onClose() {} };
  const unhook = lineage.hookDaemons({ clients: new Map([['h1', fakeClient]]) });
  try {
    // Container Codex with unset or auto_edit -> full_access (avoids nested Linux bwrap panic inside --cap-drop=ALL Docker).
    assert.deepEqual(fakeClient.getStartMeta({ backend: 'codex', container_id: 'ctr-1' }), { permission_mode: 'full_access' });
    lineage.withDispatchMeta({ permission_mode: 'auto_edit', label: 'c1' }, () => {
      assert.deepEqual(fakeClient.getStartMeta({ backend: 'codex', container_id: 'ctr-1' }), { permission_mode: 'full_access', label: 'c1' });
      // Bare-host Codex keeps auto_edit untouched.
      assert.deepEqual(fakeClient.getStartMeta({ backend: 'codex' }), { permission_mode: 'auto_edit', label: 'c1' });
      // Container claude-code keeps auto_edit untouched.
      assert.deepEqual(fakeClient.getStartMeta({ backend: 'claude-code', container_id: 'ctr-1' }), { permission_mode: 'auto_edit', label: 'c1' });
    });
    // Explicit read_only is never weakened, even in container Codex.
    lineage.withDispatchMeta({ permission_mode: 'read_only' }, () => {
      assert.deepEqual(fakeClient.getStartMeta({ backend: 'codex', container_id: 'ctr-1' }), { permission_mode: 'read_only' });
    });
  } finally {
    unhook();
    lineage.dispose();
  }
});

test('resolveDefaultBackendModel & agent.dispatch auto-resolve host profile default model when omitted', async () => {
  const profileContent = {
    model_config: {
      providers: {
        'hroze-anthropic': { api: 'anthropic-messages', models: ['deepseek-v4.1-flash'] },
        'hroze-openai': { api: 'openai-responses', models: [{ id: 'deepseek-v4.1-flash' }] },
      },
      backend_bindings: {
        codex: { provider: 'hroze-openai', model: 'deepseek-v4.1-flash' },
      },
    },
  };
  assert.equal(resolveDefaultBackendModel(profileContent, 'codex'), 'hroze-openai/deepseek-v4.1-flash');
  assert.equal(resolveDefaultBackendModel(profileContent, 'claude-code'), 'hroze-anthropic/deepseek-v4.1-flash');
  assert.equal(resolveDefaultBackendModel(profileContent, 'opencode'), 'hroze-anthropic/deepseek-v4.1-flash');
  assert.equal(resolveDefaultBackendModel(profileContent, 'agy'), undefined);

  const dispatched = [];
  await dispatchAgentRpc('agent.dispatch', {
    op_id: 'op-def-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'review diff',
  }, undefined, 'owner', {
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h-1' }) },
    profiles: { assignedForExecution: () => ({ content: profileContent }) },
    coordinator: { dispatchAgentRun: async (_p, req) => { dispatched.push(req); return { run_id: 'r-def-1', ...req }; } },
  });
  assert.equal(dispatched[0].model, 'hroze-openai/deepseek-v4.1-flash');

  // Explicit model is never overridden.
  await dispatchAgentRpc('agent.dispatch', {
    op_id: 'op-def-2', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', model: 'subscription/gpt-5', prompt: 'hi',
  }, undefined, 'owner', {
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h-1' }) },
    profiles: { assignedForExecution: () => ({ content: profileContent }) },
    coordinator: { dispatchAgentRun: async (_p, req) => { dispatched.push(req); return { run_id: 'r-def-2', ...req }; } },
  });
  assert.equal(dispatched[1].model, 'subscription/gpt-5');
});
