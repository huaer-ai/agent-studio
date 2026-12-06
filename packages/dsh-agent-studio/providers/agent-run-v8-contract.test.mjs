// End-to-end contract regression tests for PR #3 review #6208946580 Findings 1-6:
// - #4815488879: atomic conditional-INSERT op claim across two overlapping Store/Coordinator instances
// - #4815488883: keyed HMAC-SHA256 irreversible fingerprint digest (zero plaintext env/prompt/argv/input/reason in DB) + legacy compatibility
// - #4815488884: concurrent post-restart retries share one recovery promise and never publish unconfirmed runs to list/get
// - #4815488887: unsent compensation DELETE failure clears local run and allows clean retry after DB recovery
// - #4815488890: completed control receipt persist failure throws control-receipt-persist-failed without promising accepted:true or resending input
// - #4815488891: completed control receipts replay pre-reconcile & post-eviction before #requireRun while preserving cross-principal isolation
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentBackend, EnvironmentKind, EnvironmentState, HostState, Store, StudioError } from '../store.mjs';

function seedWorkspace(store, dir, envId) {
  const iso = new Date().toISOString();
  store.db.prepare(
    'INSERT OR IGNORE INTO hosts(host_id,principal_id,name,transport,alias,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run('host-v8', store.principal, 'h-v8', 'ssh', 'h-v8-alias', HostState.ready, iso, iso);
  store.db.prepare(
    'INSERT OR IGNORE INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(envId, store.principal, `ws-${envId}`, 'host-v8', EnvironmentKind.host, dir, join(dir, `anchor-${envId}`), EnvironmentState.ready, iso, iso);
}

function makeWiredClient(handlers) {
  let deliver = null;
  const client = new DaemonClient({
    onLine(fn) { deliver = fn; },
    sendLine(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(async () => {
        try {
          const result = await handlers[req.method](req.params, ev => deliver(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })));
          if (result !== undefined) deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        } catch (err) {
          deliver(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } }));
        }
      });
    },
  });
  return { client };
}

describe('AgentRun atomic multi-coordinator claim, HMAC digests, shared probe, unsent/receipt failure & pre-reconcile replay (review #6208946580)', () => {
  it('claims dispatch and control ops atomically across two overlapping Store/Coordinator instances so RPC runs ONCE (#4815488879)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v8-overlap-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const store2 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-ov');

      const startedIds = [];
      let inputCalls = 0;
      let releaseEnvGate, releaseInputEnvGate;
      const envGate = new Promise(resolve => { releaseEnvGate = resolve; });
      const inputEnvGate = new Promise(resolve => { releaseInputEnvGate = resolve; });
      let holdInputEnv = false;

      const daemonRuns = new Map();
      const makeConn = () => makeWiredClient({
        'agent.start': async params => {
          startedIds.push(params.run_id);
          daemonRuns.set(params.run_id, { run_id: params.run_id, env_id: 'ws-ov', state: RunState.running, last_seq: 1 });
          return { run_id: params.run_id, state: RunState.running, last_seq: 1 };
        },
        'agent.list': async () => ({ runs: [...daemonRuns.values()] }),
        'agent.attach': async params => {
          const r = daemonRuns.get(params.run_id);
          if (!r) throw new Error('run-not-found');
          return { run_id: params.run_id, state: r.state, last_seq: 1, truncated: false, events: [] };
        },
        'agent.input': async () => { inputCalls += 1; return { accepted: true }; },
      });
      const c1 = makeConn();
      const c2 = makeConn();
      const coord1 = new AgentRunCoordinator({
        store: store1,
        resolveEnv: async () => { await (holdInputEnv ? inputEnvGate : envGate); return { daemon: c1.client, workdir: dir }; },
      });
      const coord2 = new AgentRunCoordinator({
        store: store2,
        resolveEnv: async () => { await (holdInputEnv ? inputEnvGate : envGate); return { daemon: c2.client, workdir: dir }; },
      });

      // 1. Both coordinators concurrently pass initial lookup and pause in resolveEnv -> atomic SQLite claim MUST allow ONLY 1 startAgent!
      const p1 = coord1.dispatchAgentRun(owner, { op_id: 'op-race-d', environment_id: 'ws-ov', session_id: 's1', backend: AgentBackend.codex, prompt: 'go' });
      const p2 = coord2.dispatchAgentRun(owner, { op_id: 'op-race-d', environment_id: 'ws-ov', session_id: 's1', backend: AgentBackend.codex, prompt: 'go' });
      await new Promise(r => setImmediate(r));
      releaseEnvGate();
      const settled = await Promise.allSettled([p1, p2]);
      assert.equal(startedIds.length, 1, 'overlapping coordinators MUST invoke startAgent strictly ONCE');
      const fulfilled = settled.filter(s => s.status === 'fulfilled');
      assert.ok(fulfilled.length >= 1, 'winner must succeed');
      for (const s of settled) {
        if (s.status === 'fulfilled') assert.equal(s.value.run_id, startedIds[0]);
        else assert.equal(s.reason.code, 'dispatch-result-unknown');
      }

      // Ensure both coordinators have the single run reconciled, then race controlAgentRun('input') with same op_id!
      await coord2.reconcileEnvironment('ws-ov', c2.client);
      holdInputEnv = true;
      const in1 = coord1.controlAgentRun(owner, { op_id: 'op-race-in', run_id: startedIds[0], command: 'input', text: 'ONCE\n' });
      const in2 = coord2.controlAgentRun(owner, { op_id: 'op-race-in', run_id: startedIds[0], command: 'input', text: 'ONCE\n' });
      await new Promise(r => setImmediate(r));
      releaseInputEnvGate();
      const inSettled = await Promise.allSettled([in1, in2]);
      assert.equal(inputCalls, 1, 'overlapping coordinators MUST send input strictly ONCE');
      assert.ok(inSettled.some(s => s.status === 'fulfilled' && s.value.accepted === true));

      // Once winner has committed 'completed', retrying the same op_id on loser coord2 cleanly replays accepted:true!
      const replayOnLoser = await coord2.controlAgentRun(owner, { op_id: 'op-race-in', run_id: startedIds[0], command: 'input', text: 'ONCE\n' });
      assert.equal(replayOnLoser.accepted, true);
      assert.equal(inputCalls, 1);

      c1.client.close(); c2.client.close();
      store1.close(); store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores keyed HMAC-SHA256 digests with zero plaintext env/prompt/argv/input/reason in SQLite and supports legacy plaintext rows (#4815488883)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v8-hmac-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-hm');
      const conn = makeWiredClient({
        'agent.start': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1 }),
        'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.input': async () => ({ accepted: true }),
        'agent.approve': async params => ({ run_id: params.run_id, approval_id: params.approval_id, decision: params.decision, applied: true }),
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: conn.client, workdir: dir }) });
      const run = await coord1.dispatchAgentRun(owner, {
        op_id: 'op-hm-d', environment_id: 'ws-hm', session_id: 's-hm', backend: AgentBackend.codex,
        prompt: 'MARKER_PROMPT_991', argv: ['MARKER_ARGV_992'], env: { SECRET_TOKEN: 'MARKER_ENV_993' },
      });
      await coord1.controlAgentRun(owner, { op_id: 'op-hm-in', run_id: run.run_id, command: 'input', text: 'MARKER_INPUT_994' });
      await coord1.controlAgentRun(owner, { op_id: 'op-hm-ap', run_id: run.run_id, command: 'approve', approval_id: 'a1', decision: 'allow', reason: 'MARKER_REASON_995' });

      const rows = store1.db.prepare('SELECT key, value FROM deployment').all();
      const dump = rows.map(r => r.value).join('\n');
      for (const secret of ['MARKER_PROMPT_991', 'MARKER_ARGV_992', 'MARKER_ENV_993', 'MARKER_INPUT_994', 'MARKER_REASON_995']) {
        assert.equal(dump.includes(secret), false, `deployment table must NEVER persist plaintext ${secret}`);
      }
      const opRows = rows.filter(r => r.key.startsWith('agent_dispatch_op:') || r.key.startsWith('agent_control_op:'));
      assert.equal(opRows.length, 3);
      for (const r of opRows) assert.ok(JSON.parse(r.value).fp.startsWith('hmac-sha256:'));

      // Insert a legacy plaintext JSON control op row to verify backward-compatible fingerprint verification after reopen.
      store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-legacy-plain`,
        JSON.stringify({
          op_id: 'op-legacy-plain', principal_id: owner, run_id: run.run_id, command: 'input',
          fp: JSON.stringify({ run_id: run.run_id, command: 'input', text: 'LEGACY_TEXT', eof: false }),
          status: 'completed', result: { run, accepted: true },
        }),
      );
      store1.close();

      const store2 = new Store(join(dir, 'state'));
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: conn.client, workdir: dir }) });
      const legOk = await coord2.controlAgentRun(owner, { op_id: 'op-legacy-plain', run_id: run.run_id, command: 'input', text: 'LEGACY_TEXT' });
      assert.equal(legOk.accepted, true);
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-legacy-plain', run_id: run.run_id, command: 'input', text: 'OTHER_TEXT' }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      conn.client.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent post-restart dispatch retries and never exposes unconfirmed probed runs to list/get (#4815488884)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v8-probe-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-pr');
      let capturedRunId = null;
      const dropConn = makeWiredClient({
        'agent.start': async params => { capturedRunId = params.run_id; queueMicrotask(() => dropConn.client.close()); return new Promise(() => {}); },
      });
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: dropConn.client, workdir: dir }) });
      await assert.rejects(
        () => coord1.dispatchAgentRun(owner, { op_id: 'op-pr-1', environment_id: 'ws-pr', session_id: 's-pr', backend: AgentBackend.codex, prompt: 'go' }),
        err => err instanceof StudioError && err.code === 'dispatch-result-unknown',
      );
      store1.close();

      // Reopen with delayed attach returning run-not-found; launch TWO concurrent retries for op-pr-1!
      const store2 = new Store(join(dir, 'state'));
      let releaseAttach;
      const attachGate = new Promise(resolve => { releaseAttach = resolve; });
      let attachCalls = 0;
      const conn2 = makeWiredClient({
        'agent.attach': async () => { attachCalls += 1; await attachGate; throw new Error('run-not-found'); },
      });
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({ daemon: conn2.client, workdir: dir }) });

      const p1 = coord2.dispatchAgentRun(owner, { op_id: 'op-pr-1', environment_id: 'ws-pr', session_id: 's-pr', backend: AgentBackend.codex, prompt: 'go' });
      const p2 = coord2.dispatchAgentRun(owner, { op_id: 'op-pr-1', environment_id: 'ws-pr', session_id: 's-pr', backend: AgentBackend.codex, prompt: 'go' });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));

      // While attach is still pending: only 1 probe, ZERO unconfirmed runs published to list/get!
      assert.equal(attachCalls, 1);
      assert.deepEqual(coord2.list(owner), [], 'unconfirmed probed run MUST NOT appear in list()');
      assert.throws(() => coord2.get(owner, capturedRunId), err => err instanceof StudioError && err.code === 'run-not-found');

      releaseAttach();
      const [r1, r2] = await Promise.allSettled([p1, p2]);
      assert.equal(r1.status, 'rejected');
      assert.equal(r1.reason.code, 'dispatch-result-unknown');
      assert.equal(r2.status, 'rejected');
      assert.equal(r2.reason.code, 'dispatch-result-unknown');
      assert.deepEqual(coord2.list(owner), []);

      conn2.client.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles unsent DELETE failure, receipt persist failure, and pre-reconcile completed control replay (#4815488887, #4815488890, #4815488891)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v8-p2-'));
    try {
      const store1 = new Store(join(dir, 'state'));
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-p2');
      let startCalls = 0;
      let inputCalls = 0;
      const healthyConn = makeWiredClient({
        'agent.start': async params => { startCalls += 1; return { run_id: params.run_id, state: RunState.running, last_seq: 1 }; },
        'agent.attach': async params => ({ run_id: params.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.input': async () => { inputCalls += 1; return { accepted: true }; },
      });
      const closedConn = makeWiredClient({ 'agent.start': async () => ({}) });
      closedConn.client.close();
      let activeClient = closedConn.client;
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({ daemon: activeClient, workdir: dir }) });

      // 1. (#4815488887) unsent startAgent + SQLite DELETE failure -> local run removed (NOT running), DB recovery + retry starts once!
      store1.db.exec("CREATE TRIGGER fail_del BEFORE DELETE ON deployment BEGIN SELECT RAISE(ABORT, 'del-failed'); END;");
      await assert.rejects(
        () => coord1.dispatchAgentRun(owner, { op_id: 'op-unsent-del', environment_id: 'ws-p2', session_id: 's-p2', backend: AgentBackend.codex, prompt: 'hi' }),
        err => String(err?.message ?? '').includes('del-failed'),
      );
      assert.equal(startCalls, 0);
      assert.deepEqual(coord1.list(owner), [], 'failed unsent start must NEVER remain running in memory');

      store1.db.exec('DROP TRIGGER fail_del;');
      activeClient = healthyConn.client;
      const run1 = await coord1.dispatchAgentRun(owner, { op_id: 'op-unsent-del', environment_id: 'ws-p2', session_id: 's-p2', backend: AgentBackend.codex, prompt: 'hi' });
      assert.equal(startCalls, 1);
      assert.equal(run1.state, RunState.running);

      // 2. (#4815488890) pending input write succeeds, daemon accepts ONCE, completed write fails -> rejects control-receipt-persist-failed & never resends!
      store1.db.exec("CREATE TRIGGER fail_completed BEFORE INSERT ON deployment WHEN NEW.value LIKE '%\"status\":\"completed\"%' BEGIN SELECT RAISE(ABORT, 'completed-write-failed'); END;");
      await assert.rejects(
        () => coord1.controlAgentRun(owner, { op_id: 'op-rcpt-fail', run_id: run1.run_id, command: 'input', text: 'ONCE\n' }),
        err => err instanceof StudioError && err.code === 'control-receipt-persist-failed' && err.daemon_confirmed === true && err.receipt_persisted === false,
      );
      assert.equal(inputCalls, 1);
      store1.db.exec('DROP TRIGGER fail_completed;');
      await assert.rejects(
        () => coord1.controlAgentRun(owner, { op_id: 'op-rcpt-fail', run_id: run1.run_id, command: 'input', text: 'ONCE\n' }),
        err => err instanceof StudioError && err.code === 'control-receipt-persist-failed',
      );
      assert.equal(inputCalls, 1, 'same-coordinator retry after receipt persist failure must NOT resend input');

      // 3. (#4815488891) Succeeding input receipt replays on a brand-new coordinator BEFORE reconcile & even if daemon evicted run!
      const okIn = await coord1.controlAgentRun(owner, { op_id: 'op-prerec-ok', run_id: run1.run_id, command: 'input', text: 'SAVED\n' });
      assert.equal(okIn.accepted, true);
      assert.equal(inputCalls, 2);
      store1.close();

      const store2 = new Store(join(dir, 'state'));
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => { throw new Error('daemon should not be called for persisted receipt'); } });
      // Replaying op-rcpt-fail on new coordinator -> control-result-unknown, still 0 resends!
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-rcpt-fail', run_id: run1.run_id, command: 'input', text: 'ONCE\n' }),
        err => err instanceof StudioError && err.code === 'control-result-unknown',
      );
      // Replaying op-prerec-ok BEFORE reconcile -> returns saved accepted:true + saved run snapshot!
      const preRec = await coord2.controlAgentRun(owner, { op_id: 'op-prerec-ok', run_id: run1.run_id, command: 'input', text: 'SAVED\n' });
      assert.equal(preRec.accepted, true);
      assert.equal(preRec.run.run_id, run1.run_id);
      assert.equal(inputCalls, 2);
      // Mismatched payload on owner -> idempotency-key-conflict; different principal -> run-not-found!
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-prerec-ok', run_id: run1.run_id, command: 'interrupt' }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      await assert.rejects(
        () => coord2.controlAgentRun('other-principal', { op_id: 'op-prerec-ok', run_id: run1.run_id, command: 'input', text: 'SAVED\n' }),
        err => err instanceof StudioError && err.code === 'run-not-found',
      );

      healthyConn.client.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
