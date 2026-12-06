import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { CURRENT_HOST_BOOT } from '../router/agent-run-helpers.mjs';
import { backupState, restoreState } from '../cli/state.mjs';

const defer = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const settle = p => p.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));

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

function seedWorkspace(store, dir, wsId = 'ws-v11', stateDir = null) {
  const ts = new Date().toISOString();
  const anchor = stateDir ? join(stateDir, 'anchors', wsId) : join(dir, `anchor-${wsId}`);
  store.db.prepare('INSERT OR IGNORE INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('h-v11', store.principal, 'v11-host', 'ssh', 'v11-alias', '[]', 'ready', 1, ts, ts);
  store.db.prepare('INSERT OR IGNORE INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,generation,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(wsId, store.principal, wsId, 'h-v11', 'host', dir, anchor, 'ready', 1, 0, ts, ts);
}

describe('AgentRun interrupt lease recovery, retryable persist failure, and strict corrupt-op migration (review #6209384274)', () => {
  it('renews live interrupt leases to block concurrent steals, yet recovers expired/crashed pending interrupts on restored snapshot (#4815784664)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v11-lease-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-lease', stateDir);

      let liveCancels = 0, snapCancels = 0;
      const holdCancel = defer();
      let runAId = null, runBId = null;
      const liveDaemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.list': async () => ({
          runs: [
            { run_id: runAId, env_id: 'ws-lease', state: RunState.running, last_seq: 1 },
            { run_id: runBId, env_id: 'ws-lease', state: RunState.running, last_seq: 1 },
          ],
        }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async () => { liveCancels += 1; await holdCancel.promise; return { state: RunState.interrupted, interrupted: true }; },
      });
      const dropDaemon = { onEvent() {}, async cancelAgent() { throw new StudioError('daemon-disconnected', 'lost reply'); } };

      let daemonA = liveDaemon;
      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: daemonA, workdir: dir }), interruptLeaseMs: 90 });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: liveDaemon, workdir: dir }), interruptLeaseMs: 90 });
      const runA = await coordA.dispatchAgentRun(owner, { op_id: 'op-la', environment_id: 'ws-lease', session_id: 's-1', backend: AgentBackend.codex, prompt: 'A' });
      const runB = await coordA.dispatchAgentRun(owner, { op_id: 'op-lb', environment_id: 'ws-lease', session_id: 's-2', backend: AgentBackend.codex, prompt: 'B' });
      runAId = runA.run_id; runBId = runB.run_id;
      await coordB.reconcileEnvironment('ws-lease', liveDaemon);

      // 1. First cancel drops reply -> retryable.
      daemonA = dropDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runAId, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'daemon-disconnected',
      );

      // 2. Second same-payload attempt re-claims into pending and stays in flight > 1.5x leaseMs; heartbeat keeps lease alive!
      daemonA = liveDaemon;
      const inFlightA = settle(coordA.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runAId, command: 'interrupt', force: false }));
      await new Promise(r => setTimeout(r, 150));
      assert.equal(liveCancels, 1);

      // Concurrent coordB MUST still be blocked while coordA is alive and renewing its lease!
      await assert.rejects(
        () => coordB.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runAId, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'control-result-unknown' && typeof err.lease_expires_at === 'number',
      );
      assert.equal(liveCancels, 1, 'live heartbeat must keep concurrent coordinator from stealing pending interrupt');

      // 3. Take snapshot BEFORE coordA commits receipt; release coordA and close live stores; restore snapshot!
      const snapDir = join(dir, 'snap-mid-pending');
      backupState({ state: stateDir, out: snapDir });
      holdCancel.resolve();
      const resA = await inFlightA;
      assert.equal(resA.status, 'fulfilled');
      storeA.close();
      storeB.close();

      // Restore mid-pending snapshot back into stateDir and open fresh coordinator with clock past lease_expires_at!
      restoreState({ from: snapDir, state: stateDir });
      const storeSnap = new Store(stateDir);
      const pendingRec = JSON.parse(storeSnap.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-lease-int`).value);
      assert.equal(pendingRec.status, 'pending');
      let fakeNow = pendingRec.lease_expires_at + 10;
      const snapDaemon = makeWiredClient({
        'agent.list': async () => ({
          runs: [
            { run_id: runAId, env_id: 'ws-lease', state: RunState.running, last_seq: 1 },
            { run_id: runBId, env_id: 'ws-lease', state: RunState.running, last_seq: 1 },
          ],
        }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async p => { snapCancels += 1; return { run_id: p.run_id, state: RunState.interrupted, interrupted: true }; },
      });
      const coordSnap = new AgentRunCoordinator({ store: storeSnap, resolveEnv: async () => ({ daemon: snapDaemon, workdir: dir }), clock: () => fakeNow });
      await coordSnap.reconcileEnvironment('ws-lease', snapDaemon);

      // Mismatched target/force STILL rejects with idempotency-key-conflict even after lease expiry!
      await assert.rejects(
        () => coordSnap.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runBId, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      await assert.rejects(
        () => coordSnap.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runAId, command: 'interrupt', force: true }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      assert.equal(snapCancels, 0);

      // Exact same-payload retry reclaims expired pending interrupt and completes!
      const recovered = await coordSnap.controlAgentRun(owner, { op_id: 'op-lease-int', run_id: runAId, command: 'interrupt', force: false });
      assert.equal(recovered.interrupted, true);
      assert.equal(snapCancels, 1);

      // 4. Dead same-host PID recovers IMMEDIATELY even while lease_expires_at is far in the future!
      const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      const deadPid = deadChild.pid;
      assert.ok(Number.isInteger(deadPid) && deadPid > 0 && deadPid !== process.pid);
      const deadKey = `agent_control_op:${owner}:op-dead-pid`;
      const origRec = JSON.parse(storeSnap.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-lease-int`).value);
      storeSnap.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(deadKey, JSON.stringify({
        op_id: 'op-dead-pid', claim_id: 'c-dead', principal_id: owner, run_id: runAId, command: 'interrupt',
        fp: origRec.fp, status: 'pending', ever_sent: true,
        owner_id: 'dead-owner', owner_pid: deadPid, owner_host_boot: CURRENT_HOST_BOOT, lease_expires_at: fakeNow + 60_000,
      }));
      const deadRec = await coordSnap.controlAgentRun(owner, { op_id: 'op-dead-pid', run_id: runAId, command: 'interrupt', force: false });
      assert.equal(deadRec.interrupted, true);
      assert.equal(snapCancels, 2);

      // 5. Pending input is NEVER auto-reclaimed even with expired timestamp!
      const inKey = `agent_control_op:${owner}:op-pend-in`;
      storeSnap.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(inKey, JSON.stringify({
        op_id: 'op-pend-in', claim_id: 'c-in', principal_id: owner, run_id: runBId, command: 'input',
        fp: JSON.stringify({ run_id: runBId, command: 'input', text: 'never-resend', eof: false }),
        status: 'pending', lease_expires_at: 1,
      }));
      await assert.rejects(
        () => coordSnap.controlAgentRun(owner, { op_id: 'op-pend-in', run_id: runBId, command: 'input', text: 'never-resend' }),
        err => err instanceof StudioError && err.code === 'control-result-unknown',
      );

      liveDaemon.close();
      snapDaemon.close();
      storeSnap.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports control-state-persist-failed when retryable write fails and recovers via claim-scoped flush on retry (#4815784667)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v11-rtfail-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-rt');

      let cancelCalls = 0;
      const healthyDaemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.list': async () => ({ runs: [{ run_id: runA.run_id, env_id: 'ws-rt', state: RunState.running, last_seq: 1 }] }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async () => { cancelCalls += 1; return { state: RunState.interrupted, interrupted: true }; },
      });
      const timeoutDaemon = { onEvent() {}, async cancelAgent() { throw new StudioError('daemon-timeout', 'cancel timed out'); } };

      let nowMs = 10_000;
      let daemonA = healthyDaemon;
      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: daemonA, workdir: dir }), interruptLeaseMs: 1000, clock: () => nowMs });
      const runA = await coordA.dispatchAgentRun(owner, { op_id: 'op-rta', environment_id: 'ws-rt', session_id: 's-1', backend: AgentBackend.codex, prompt: 'A' });
      const runB = await coordA.dispatchAgentRun(owner, { op_id: 'op-rtb', environment_id: 'ws-rt', session_id: 's-2', backend: AgentBackend.codex, prompt: 'B' });

      // Fail ONLY the retryable status write once (saveControlOp uses INSERT OR REPLACE -> fires BEFORE INSERT)!
      storeA.db.exec(`CREATE TRIGGER fail_retryable_v11 BEFORE INSERT ON deployment WHEN NEW.key = 'agent_control_op:${owner}:op-rt-fail' AND NEW.value LIKE '%"status":"retryable"%' BEGIN SELECT RAISE(ABORT, 'retryable write refused'); END;`);
      daemonA = timeoutDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-rt-fail', run_id: runA.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'control-state-persist-failed' && err.state_persisted === false && err.transport_error?.code === 'daemon-timeout',
      );
      const stillPending = JSON.parse(storeA.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-rt-fail`).value);
      assert.equal(stillPending.status, 'pending');

      // Recover DB: mismatched target MUST flush retryable (retaining runA fp) and reject with idempotency-key-conflict!
      storeA.db.exec('DROP TRIGGER fail_retryable_v11;');
      daemonA = healthyDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-rt-fail', run_id: runB.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      assert.equal(cancelCalls, 0);

      // Exact same-payload retry on original coordinator now succeeds cleanly (without waiting for lease expiry)!
      const retried = await coordA.controlAgentRun(owner, { op_id: 'op-rt-fail', run_id: runA.run_id, command: 'interrupt', force: false });
      assert.equal(retried.interrupted, true);
      assert.equal(cancelCalls, 1);

      // Verify superseded queued transition does NOT overwrite a successor coordinator's completed receipt!
      storeA.db.exec(`CREATE TRIGGER fail_retryable_sup BEFORE INSERT ON deployment WHEN NEW.key = 'agent_control_op:${owner}:op-rt-sup' AND NEW.value LIKE '%"status":"retryable"%' BEGIN SELECT RAISE(ABORT, 'retryable sup refused'); END;`);
      daemonA = timeoutDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-rt-sup', run_id: runA.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'control-state-persist-failed',
      );
      storeA.db.exec('DROP TRIGGER fail_retryable_sup;');

      // Lease expires -> coordB takes over and completes op-rt-sup.
      nowMs += 2000;
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: healthyDaemon, workdir: dir }), interruptLeaseMs: 1000, clock: () => nowMs });
      await coordB.reconcileEnvironment('ws-rt', healthyDaemon);
      const resB = await coordB.controlAgentRun(owner, { op_id: 'op-rt-sup', run_id: runA.run_id, command: 'interrupt', force: false });
      assert.equal(resB.interrupted, true);
      assert.equal(cancelCalls, 2);

      // coordA later retries -> detects superseded claim, drops stale queued transition, replays B's completed receipt with 0 extra RPCs!
      daemonA = healthyDaemon;
      const replayA = await coordA.controlAgentRun(owner, { op_id: 'op-rt-sup', run_id: runA.run_id, command: 'interrupt', force: false });
      assert.equal(replayA.interrupted, true);
      assert.equal(cancelCalls, 2);

      healthyDaemon.close();
      storeA.close();
      storeB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt/truncated op JSON in backupState, Store, and AgentRunCoordinator without leaking record body (#4815784672)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v11-corrupt-'));
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      // Truncated old control record containing a plaintext marker.
      store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-trunc`,
        '{"op_id":"op-trunc","fp":"{\\"text\\":\\"TRUNC_MARKER_912\\"',
      );
      store1.close();

      // 1. Offline backupState MUST fail closed, remove output directory, and NEVER leak marker in error or warnings!
      const badBackup = join(dir, 'corrupt-backup');
      let bakErr = null;
      try { backupState({ state: stateDir, out: badBackup }); } catch (err) { bakErr = err; }
      assert.ok(bakErr && bakErr.code === 'backup-failed', `expected backup-failed, got ${bakErr?.code}`);
      assert.equal(existsSync(badBackup), false, 'failed backup directory must be removed');
      assert.equal(String(bakErr.message).includes('TRUNC_MARKER_912'), false, 'error message must not leak raw record text');
      assert.equal(warnings.join('\n').includes('TRUNC_MARKER_912'), false, 'logs must not leak raw record text');

      // 2. Opening Store MUST also fail closed with corrupt-op-record without leaking marker!
      let storeErr = null;
      try { new Store(stateDir); } catch (err) { storeErr = err; }
      assert.ok(storeErr instanceof StudioError && storeErr.code === 'corrupt-op-record');
      assert.equal(String(storeErr.message).includes('TRUNC_MARKER_912'), false);

      // 3. Non-object JSON in agent_dispatch_op inserted into open Store MUST fail AgentRunCoordinator without leaking body!
      const stateDir2 = join(dir, 'state2');
      const store2 = new Store(stateDir2);
      store2.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_dispatch_op:${store2.principal}:op-nonobj`,
        '"NON_OBJECT_MARKER_913"',
      );
      let coordErr = null;
      try { new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({}) }); } catch (err) { coordErr = err; }
      assert.ok(coordErr instanceof StudioError && coordErr.code === 'corrupt-op-record');
      assert.equal(String(coordErr.message).includes('NON_OBJECT_MARKER_913'), false);
      store2.close();
    } finally {
      console.warn = origWarn;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
