import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { digestFingerprint } from '../router/agent-run-bindings.mjs';
import { controlFingerprint } from '../router/agent-run-helpers.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { createWorkspacesTab, createRunsTab } from '../client/workspaces-tab.mjs';
import { TEXT } from '../client/i18n.mjs';
import { backupState } from '../cli/state.mjs';

const defer = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

function makeWiredClient(handlers) {
  let deliver = null;
  return new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(async () => {
        try {
          const fn = handlers[req.method];
          if (!fn) throw new Error(`unhandled ${req.method}`);
          const result = await fn(req.params ?? {});
          deliver?.(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        } catch (err) {
          deliver?.(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err?.message ?? String(err) } }));
        }
      });
    },
  });
}

function seedWorkspace(store, dir, wsId = 'ws-v12') {
  const ts = new Date().toISOString();
  store.db.prepare('INSERT OR IGNORE INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('h-v12', store.principal, 'v12-host', 'ssh', 'v12-alias', '[]', 'ready', 1, ts, ts);
  store.db.prepare('INSERT OR IGNORE INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,generation,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(wsId, store.principal, wsId, 'h-v12', 'host', dir, join(dir, `anchor-${wsId}`), 'ready', 1, 0, ts, ts);
}

describe('AgentRun holistic lifecycle, legacy lease takeover, superseded receipt, switch expected_run_id, strict fp, and failed dispatch replay (review #6209450576)', () => {
  it('does NOT mark an in-flight local dispatch run failed/run-not-found when reconcileEnvironment races before startAgent registers (#4815839638)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-race-'));
    try {
      const store = new Store(join(dir, 'state'));
      const owner = store.principal;
      seedWorkspace(store, dir, 'ws-r1');

      const startReached = defer(), allowStart = defer();
      let registered = false, runId = null;
      const daemon = makeWiredClient({
        'agent.start': async p => {
          runId = p.run_id;
          startReached.resolve();
          await allowStart.promise;
          registered = true;
          return { run_id: p.run_id, state: RunState.running, last_seq: 1 };
        },
        'agent.list': async () => ({ runs: registered ? [{ run_id: runId, env_id: 'ws-r1', state: RunState.running, last_seq: 1 }] : [] }),
        'agent.attach': async p => {
          if (!registered) throw new Error('run-not-found');
          return { run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] };
        },
      });

      const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: dir }) });
      const dispPromise = coord.dispatchAgentRun(owner, { op_id: 'op-inflight-rec', environment_id: 'ws-r1', session_id: 's-1', backend: AgentBackend.codex, prompt: 'hello' });
      await startReached.promise;

      // Reconcile while startAgent is still waiting -> list is empty & attach would return run-not-found.
      await coord.reconcileEnvironment('ws-r1', daemon);
      allowStart.resolve();
      const started = await dispPromise;
      assert.equal(started.state, RunState.running, 'in-flight start must NOT be poisoned to terminal failed/run-not-found');
      assert.equal(started.error, null);
      assert.equal(coord.get(owner, started.run_id).state, RunState.running);

      daemon.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT expose a completed run discovered via list as running when subsequent attach disconnects (#4815839644)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-disc-'));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-d1');
      const d1 = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: d1, workdir: dir }) });
      const run = await coord1.dispatchAgentRun(owner, { op_id: 'op-d1', environment_id: 'ws-d1', session_id: 's-d1', backend: AgentBackend.codex, prompt: 'done' });
      d1.close();
      store1.close();

      // Restart: daemon.list reports completed, but subsequent agent.attach disconnects!
      const store2 = new Store(stateDir);
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({}) });
      let dropClient;
      dropClient = makeWiredClient({
        'agent.list': async () => ({ runs: [{ run_id: run.run_id, env_id: 'ws-d1', state: RunState.completed, last_seq: 4, exit_code: 0 }] }),
        'agent.attach': async () => { dropClient.close('link dropped during attach'); return new Promise(() => {}); },
      });
      await assert.rejects(() => coord2.reconcileEnvironment('ws-d1', dropClient));
      assert.throws(() => coord2.get(owner, run.run_id), err => err instanceof StudioError && err.code === 'run-not-found');
      assert.equal(coord2.activeForSession(owner, 's-d1'), undefined, 'completed run whose attach failed must NEVER appear active');

      // Subsequent healthy reconnect publishes it cleanly as completed!
      const okClient = makeWiredClient({
        'agent.list': async () => ({ runs: [{ run_id: run.run_id, env_id: 'ws-d1', state: RunState.completed, last_seq: 4, exit_code: 0 }] }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.completed, last_seq: 4, exit_code: 0, truncated: false, events: [] }),
      });
      await coord2.reconcileEnvironment('ws-d1', okClient);
      assert.equal(coord2.get(owner, run.run_id).state, RunState.completed);
      assert.equal(coord2.activeForSession(owner, 's-d1'), undefined);

      okClient.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows bounded lease takeover of legacy unleased pending interrupt after coordinator grace window while protecting input/approve (#4815839646)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-leglease-'));
    try {
      const stateDir = join(dir, 'state');
      const store = new Store(stateDir);
      const owner = store.principal;
      seedWorkspace(store, dir, 'ws-ll');

      let cancels = 0;
      const daemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async () => { cancels += 1; return { state: RunState.interrupted, interrupted: true }; },
      });
      let nowMs = 100_000;
      const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: dir }), interruptLeaseMs: 5000, clock: () => nowMs });
      const runA = await coord.dispatchAgentRun(owner, { op_id: 'op-lla', environment_id: 'ws-ll', session_id: 's-1', backend: AgentBackend.codex, prompt: 'A' });
      const runB = await coord.dispatchAgentRun(owner, { op_id: 'op-llb', environment_id: 'ws-ll', session_id: 's-2', backend: AgentBackend.codex, prompt: 'B' });

      // Seed legacy pending interrupt (NO lease_expires_at, NO owner_pid, ever_sent:true, valid HMAC fp) + legacy pending approve!
      const intFp = digestFingerprint(store, controlFingerprint({ run_id: runA.run_id, command: 'interrupt', force: false }));
      const apFp = digestFingerprint(store, controlFingerprint({ run_id: runB.run_id, command: 'approve', approval_id: 'a1', decision: 'allow' }));
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-leg-int`,
        JSON.stringify({ op_id: 'op-leg-int', claim_id: 'c-old', principal_id: owner, run_id: runA.run_id, command: 'interrupt', fp: intFp, status: 'pending', ever_sent: true }),
      );
      store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-leg-ap`,
        JSON.stringify({ op_id: 'op-leg-ap', claim_id: 'c-old-ap', principal_id: owner, run_id: runB.run_id, command: 'approve', fp: apFp, status: 'pending' }),
      );

      // Within grace window -> still control-result-unknown.
      await assert.rejects(
        () => coord.controlAgentRun(owner, { op_id: 'op-leg-int', run_id: runA.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'control-result-unknown',
      );
      assert.equal(cancels, 0);

      // Advance clock by 1 year -> mismatched target STILL rejects, exact same payload reclaims and succeeds, legacy approve stays blocked!
      nowMs += 365 * 24 * 3600 * 1000;
      await assert.rejects(
        () => coord.controlAgentRun(owner, { op_id: 'op-leg-int', run_id: runB.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      const ok = await coord.controlAgentRun(owner, { op_id: 'op-leg-int', run_id: runA.run_id, command: 'interrupt', force: false });
      assert.equal(ok.interrupted, true);
      assert.equal(cancels, 1);

      await assert.rejects(
        () => coord.controlAgentRun(owner, { op_id: 'op-leg-ap', run_id: runB.run_id, command: 'approve', approval_id: 'a1', decision: 'allow' }),
        err => err instanceof StudioError && err.code === 'control-result-unknown',
      );

      daemon.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers to successor durable receipt on control-claim-superseded instead of poisoning uncertainControls (#4815839649)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-sup-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-sup');

      const holdA = defer();
      let runId = null;
      const daemonA = makeWiredClient({
        'agent.start': async p => { runId = p.run_id; return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async () => { await holdA.promise; return { state: RunState.interrupted, interrupted: true }; },
      });
      const daemonB = makeWiredClient({
        'agent.list': async () => ({ runs: [{ run_id: runId, env_id: 'ws-sup', state: RunState.running, last_seq: 1 }] }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async () => ({ state: RunState.interrupted, interrupted: true }),
      });

      let clockA = 50_000, clockB = 50_000;
      // Disable A's heartbeat renewal via clock jump so B can take over while A's RPC is still in flight.
      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: daemonA, workdir: dir }), interruptLeaseMs: 1000, clock: () => clockA });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: daemonB, workdir: dir }), interruptLeaseMs: 1000, clock: () => clockB });
      await coordA.dispatchAgentRun(owner, { op_id: 'op-sr', environment_id: 'ws-sup', session_id: 's-sup', backend: AgentBackend.codex, prompt: 'go' });
      await coordB.reconcileEnvironment('ws-sup', daemonB);

      const pA = coordA.controlAgentRun(owner, { op_id: 'op-sup-int', run_id: runId, command: 'interrupt' });
      await new Promise(r => setTimeout(r, 15));

      // Lease expires on clockB -> B takes over and commits completed interrupted receipt!
      clockB += 5000;
      const resB = await coordB.controlAgentRun(owner, { op_id: 'op-sup-int', run_id: runId, command: 'interrupt' });
      assert.equal(resB.interrupted, true);

      // Now A's late RPC finishes -> hits control-claim-superseded -> resolves to B's completed receipt cleanly!
      holdA.resolve();
      const resA = await pA;
      assert.equal(resA.interrupted, true);

      // Subsequent retry on A MUST also replay completed (NEVER control-receipt-persist-failed)!
      const retryA = await coordA.controlAgentRun(owner, { op_id: 'op-sup-int', run_id: runId, command: 'interrupt' });
      assert.equal(retryA.interrupted, true);

      daemonA.close();
      daemonB.close();
      storeA.close();
      storeB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects mismatched expected_run_id in switchSessionModel and restricts UI card switching to current target while showing non-live modes (#4815839651)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-sw-'));
    try {
      const store = new Store(join(dir, 'state'));
      const owner = store.principal;
      seedWorkspace(store, dir, 'ws-sw');
      const switchedTargets = [];
      const daemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, model: p.model }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.switch_model': async p => { switchedTargets.push(p.run_id); return { run_id: p.run_id, model: p.model, seq: 2 }; },
      });
      const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: dir }) });
      const runA = await coord.dispatchAgentRun(owner, { op_id: 'op-sw-a', environment_id: 'ws-sw', session_id: 'sess-shared', backend: AgentBackend.codex, model: 'm-1', prompt: 'A' });
      const runB = await coord.dispatchAgentRun(owner, { op_id: 'op-sw-b', environment_id: 'ws-sw', session_id: 'sess-shared', backend: AgentBackend.codex, model: 'm-1', prompt: 'B' });

      // 1. Server rejects expected_run_id pointing at older runA with ZERO daemon RPCs!
      const sessionDefaults = new Map();
      await assert.rejects(
        () => switchSessionModel(owner, { session_id: 'sess-shared', expected_run_id: runA.run_id, backend: AgentBackend.codex, model: 'm-2' }, { coordinator: coord, store, sessionDefaults }),
        err => err instanceof StudioError && err.code === 'run-target-mismatch' && err.expected_run_id === runA.run_id && err.active_run_id === runB.run_id,
      );
      assert.deepEqual(switchedTargets, []);
      assert.equal(sessionDefaults.size, 0);

      // 2. Server accepts expected_run_id matching current active runB!
      const swOk = await switchSessionModel(owner, { session_id: 'sess-shared', expected_run_id: runB.run_id, backend: AgentBackend.codex, model: 'm-2' }, { coordinator: coord, store, sessionDefaults });
      assert.equal(swOk.mode, 'switched');
      assert.deepEqual(switchedTargets, [runB.run_id]);

      // 3. UI createRunsTab: only latest active runB gets switch button; sends expected_run_id & displays non-live mode (next_turn)!
      const calls = [];
      const states = new Map();
      let hookIdx = 0, currentKey = '';
      const React = {
        Fragment: 'fragment',
        createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }; },
        useState(init) {
          const k = `${currentKey}:${hookIdx++}`;
          if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init);
          return [states.get(k), val => states.set(k, typeof val === 'function' ? val(states.get(k)) : val)];
        },
      };
      const renderTree = (node, keyPrefix = 'root') => {
        if (!node || typeof node !== 'object') return node;
        if (typeof node.type === 'function') {
          currentKey = `${keyPrefix}:${node.props?.entry?.run_id ?? node.type.name}`;
          hookIdx = 0;
          return renderTree(node.type(node.props), currentKey);
        }
        return { ...node, children: (node.children ?? []).map((c, i) => renderTree(c, `${keyPrefix}.${i}`)) };
      };
      const findAll = (node, pred, acc = []) => {
        if (!node || typeof node !== 'object') return acc;
        if (pred(node)) acc.push(node);
        for (const c of node.children ?? []) findAll(c, pred, acc);
        return acc;
      };
      const RunsTab = createRunsTab({
        React,
        call: async (m, p) => { calls.push({ m, p }); return { mode: 'next_turn', reason: 'live_switch_unsupported', model: p.model }; },
        Badge: () => null,
        Button: props => React.createElement('button', { 'data-testid': props.testId, onClick: props.onClick }, props.label),
        TextInput: props => React.createElement('input', { 'data-testid': props.testId, value: props.value }),
        Empty: () => null,
        SectionHead: () => null,
      });
      assert.equal(typeof createWorkspacesTab, 'function');
      const props = { t: TEXT.en, data: { runs: [runA, runB], egress: {} }, hostName: id => id, run: async (_k, fn) => fn(), busy: null, load: async () => {} };
      const tree1 = renderTree(React.createElement(RunsTab, props));
      const switchBtns = findAll(tree1, n => n.props?.['data-testid'] === 'run-switch-model');
      const supersededNotes = findAll(tree1, n => n.props?.['data-testid'] === 'run-switch-superseded');
      assert.equal(switchBtns.length, 1, 'only current session target card should expose switch button');
      assert.equal(supersededNotes.length, 1, 'older active run card should explain session target');

      await switchBtns[0].props.onClick();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].m, 'session.switch_model');
      assert.equal(calls[0].p.expected_run_id, runB.run_id);

      const tree2 = renderTree(React.createElement(RunsTab, props));
      const resNotes = findAll(tree2, n => n.props?.['data-testid'] === 'run-switch-result');
      assert.equal(resNotes.length, 1);
      assert.equal(resNotes[0].props['data-mode'], 'next_turn');
      assert.equal(resNotes[0].props['data-tone'], 'warn');

      daemon.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-string fp, malformed hmac fp, and non-JSON string fp in backupState and Store without leaking marker (#4815839653)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-strictfp-'));
    try {
      const badFps = [
        { name: 'object-fp', fp: { text: 'OBJ_MARKER_951' }, marker: 'OBJ_MARKER_951' },
        { name: 'bad-hmac', fp: 'hmac-sha256:NOT_HEX_MARKER_952', marker: 'NOT_HEX_MARKER_952' },
        { name: 'plain-str', fp: 'PLAIN_NON_JSON_MARKER_953', marker: 'PLAIN_NON_JSON_MARKER_953' },
      ];
      for (const tc of badFps) {
        const stateDir = join(dir, `state-${tc.name}`);
        const s = new Store(stateDir);
        s.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
          `agent_control_op:${s.principal}:op-${tc.name}`,
          JSON.stringify({ op_id: `op-${tc.name}`, principal_id: s.principal, run_id: 'r1', command: 'input', fp: tc.fp, status: 'completed' }),
        );
        s.close();

        const bakDir = join(dir, `bak-${tc.name}`);
        let bakErr = null;
        try { backupState({ state: stateDir, out: bakDir }); } catch (e) { bakErr = e; }
        assert.ok(bakErr && bakErr.code === 'backup-failed', `${tc.name} must fail backupState`);
        assert.equal(existsSync(bakDir), false, `${tc.name} must remove incomplete backup dir`);
        assert.equal(String(bakErr.message).includes(tc.marker), false, `${tc.name} backup error must not leak marker`);

        let storeErr = null;
        try { new Store(stateDir); } catch (e) { storeErr = e; }
        assert.ok(storeErr instanceof StudioError && storeErr.code === 'corrupt-op-record', `${tc.name} must fail Store open`);
        assert.equal(String(storeErr.message).includes(tc.marker), false, `${tc.name} Store error must not leak marker`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays definite startup rejection as rejection (preserving error code & run_id), distinct from started run that later exited failed (#4815839656)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v12-failrep-'));
    try {
      const stateDir = join(dir, 'state');
      const store = new Store(stateDir);
      const owner = store.principal;
      seedWorkspace(store, dir, 'ws-fr');

      let startRejectCalls = 0, startLaterFailCalls = 0;
      const daemon = makeWiredClient({
        'agent.start': async p => {
          if (p.prompt === 'reject-start') { startRejectCalls += 1; throw new Error('binary missing on host'); }
          startLaterFailCalls += 1;
          return { run_id: p.run_id, state: RunState.running, last_seq: 1 };
        },
        'agent.attach': async p => ({
          run_id: p.run_id, state: RunState.failed, exit_code: 1, error: 'process crashed', last_seq: 2, truncated: false,
          events: [{ run_id: p.run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'process crashed', state: RunState.failed } }],
        }),
      });
      const coord = new AgentRunCoordinator({ store, resolveEnv: async () => ({ daemon, workdir: dir }) });

      // 1. Definite startup rejection -> first call AND retry on same coordinator AND after restart ALL reject with original code & run_id!
      let firstErr = null;
      try {
        await coord.dispatchAgentRun(owner, { op_id: 'op-reject-start', environment_id: 'ws-fr', session_id: 's-1', backend: AgentBackend.codex, prompt: 'reject-start' });
      } catch (e) { firstErr = e; }
      assert.ok(firstErr instanceof StudioError && firstErr.code === 'daemon-rpc-error' && firstErr.run_id);
      assert.equal(startRejectCalls, 1);

      await assert.rejects(
        () => coord.dispatchAgentRun(owner, { op_id: 'op-reject-start', environment_id: 'ws-fr', session_id: 's-1', backend: AgentBackend.codex, prompt: 'reject-start' }),
        err => err instanceof StudioError && err.code === 'daemon-rpc-error' && err.run_id === firstErr.run_id,
      );
      assert.equal(startRejectCalls, 1, 'must NOT re-invoke startAgent on startup rejection retry');

      // 2. Startup SUCCEEDED, run later exited failed -> retry STILL fulfills with state:failed!
      const okRun = await coord.dispatchAgentRun(owner, { op_id: 'op-later-fail', environment_id: 'ws-fr', session_id: 's-2', backend: AgentBackend.codex, prompt: 'crash-later' });
      assert.equal(okRun.state, RunState.failed);
      assert.equal(startLaterFailCalls, 1);
      const replayOk = await coord.dispatchAgentRun(owner, { op_id: 'op-later-fail', environment_id: 'ws-fr', session_id: 's-2', backend: AgentBackend.codex, prompt: 'crash-later' });
      assert.equal(replayOk.run_id, okRun.run_id);
      assert.equal(replayOk.state, RunState.failed);
      assert.equal(startLaterFailCalls, 1);

      // Post-restart retry of definite startup rejection ALSO rejects with original error code & run_id!
      store.close();
      const store2 = new Store(stateDir);
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon, workdir: dir }) });
      await assert.rejects(
        () => coord2.dispatchAgentRun(owner, { op_id: 'op-reject-start', environment_id: 'ws-fr', session_id: 's-1', backend: AgentBackend.codex, prompt: 'reject-start' }),
        err => err instanceof StudioError && err.code === 'daemon-rpc-error' && err.run_id === firstErr.run_id,
      );

      daemon.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
