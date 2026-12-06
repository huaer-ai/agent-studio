import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { backupState, restoreState, verifyBackup } from '../cli/state.mjs';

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

function seedWorkspace(store, dir, wsId = 'ws-v10', stateDir = null) {
  const ts = new Date().toISOString();
  const anchor = stateDir ? join(stateDir, 'anchors', wsId) : join(dir, `anchor-${wsId}`);
  store.db.prepare('INSERT OR IGNORE INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('h-v10', store.principal, 'v10-host', 'ssh', 'v10-alias', '[]', 'ready', 1, ts, ts);
  store.db.prepare('INSERT OR IGNORE INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,generation,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(wsId, store.principal, wsId, 'h-v10', 'host', dir, anchor, 'ready', 1, 0, ts, ts);
}

describe('AgentRun retryable interrupt fp, durable dispatch lookup, offline backup migration, atomic rollback, and O(N) legacy reconcile (review #6209274308)', () => {
  it('retains interrupt fingerprint across uncertain post-send disconnect, rejects retargeting, atomically retries same payload, and frees initial unsent (#4815724050)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v10-int-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-int');

      const canceledTargets = [];
      const retryGate = defer();
      const healthyDaemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.list': async () => ({
          runs: [
            { run_id: runA.run_id, env_id: 'ws-int', state: RunState.running, last_seq: 1 },
            { run_id: runB.run_id, env_id: 'ws-int', state: RunState.running, last_seq: 1 },
          ],
        }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.cancel': async p => {
          canceledTargets.push(p.run_id);
          if (p.run_id === runA.run_id) await retryGate.promise;
          return { state: RunState.interrupted, interrupted: true };
        },
      });
      const dropAfterSendDaemon = {
        onEvent() {},
        async cancelAgent(id) {
          canceledTargets.push(id);
          throw new StudioError('daemon-disconnected', 'response lost after daemon accepted cancel');
        },
      };
      const closedDaemon = makeWiredClient({});
      closedDaemon.close('pre-closed');

      let daemonA = healthyDaemon;
      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: daemonA, workdir: dir }) });
      const runA = await coordA.dispatchAgentRun(owner, { op_id: 'op-run-a', environment_id: 'ws-int', session_id: 's-1', backend: AgentBackend.codex, prompt: 'A' });
      const runB = await coordA.dispatchAgentRun(owner, { op_id: 'op-run-b', environment_id: 'ws-int', session_id: 's-2', backend: AgentBackend.codex, prompt: 'B' });

      // 1. Uncertain post-send disconnect on interrupt(runA) -> persists status='retryable' + ever_sent=true with fp intact!
      daemonA = dropAfterSendDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runA.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'daemon-disconnected',
      );
      assert.deepEqual(canceledTargets, [runA.run_id]);
      const rec = JSON.parse(storeA.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-int-unc`).value);
      assert.equal(rec.status, 'retryable');
      assert.equal(rec.ever_sent, true);

      // 2. Reusing same op_id against runB OR with force:true MUST reject with idempotency-key-conflict!
      daemonA = healthyDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runB.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runA.run_id, command: 'interrupt', force: true }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      assert.deepEqual(canceledTargets, [runA.run_id], 'runB must NEVER receive cancel on conflicted op_id');

      // 3. Even if a retry for runA fails pre-send (unsent:true), ever_sent=true keeps fp intact (NEVER deletes)!
      daemonA = closedDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runA.run_id, command: 'interrupt', force: false }),
        err => err?.unsent === true,
      );
      daemonA = healthyDaemon;
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runB.run_id, command: 'interrupt', force: false }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );

      // 4. Concurrent same-payload retry across two coordinators atomically re-claims ONCE!
      const barrier = defer();
      let atBarrier = 0;
      const makeBarrier = () => async () => { atBarrier += 1; if (atBarrier === 2) barrier.resolve(); await barrier.promise; return { daemon: healthyDaemon, workdir: dir }; };
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: healthyDaemon, workdir: dir }) });
      await coordB.reconcileEnvironment('ws-int', healthyDaemon);
      coordA.resolveEnv = makeBarrier();
      coordB.resolveEnv = makeBarrier();
      const p1 = settle(coordA.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runA.run_id, command: 'interrupt', force: false }));
      const p2 = settle(coordB.controlAgentRun(owner, { op_id: 'op-int-unc', run_id: runA.run_id, command: 'interrupt', force: false }));
      await new Promise(r => setTimeout(r, 25));
      assert.equal(canceledTargets.filter(id => id === runA.run_id).length, 2, 'exactly one retrying coordinator sends cancel');
      retryGate.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal([r1, r2].filter(r => r.status === 'fulfilled' && r.value.interrupted === true).length, 1);
      assert.equal([r1, r2].filter(r => r.status === 'rejected' && r.reason.code === 'control-result-unknown').length, 1);

      // 5. Initial unsent interrupt (never sent) DOES release binding so op_id can be reused for runB!
      coordA.resolveEnv = async () => ({ daemon: closedDaemon, workdir: dir });
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-int-unsent', run_id: runA.run_id, command: 'interrupt' }),
        err => err?.unsent === true,
      );
      coordA.resolveEnv = async () => ({ daemon: healthyDaemon, workdir: dir });
      const okB = await coordA.controlAgentRun(owner, { op_id: 'op-int-unsent', run_id: runB.run_id, command: 'interrupt' });
      assert.equal(okB.interrupted, true);
      assert.ok(canceledTargets.includes(runB.run_id));

      healthyDaemon.close();
      storeA.close();
      storeB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never resurrects a deleted pending claim from stale in-memory dispatchOps on durable Store (#4815724054)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v10-revive-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-rev');

      const startGate = defer();
      let startCalls = 0;
      const failUnsentDaemon = {
        onEvent() {},
        async startAgent() {
          await startGate.promise;
          const err = new StudioError('daemon-closed', 'pre-send closed');
          err.unsent = true;
          throw err;
        },
      };
      const healthyDaemon = makeWiredClient({
        'agent.start': async p => { startCalls += 1; return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
        'agent.attach': async p => {
          if (startCalls === 0) throw new Error('run-not-found');
          return { run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] };
        },
      });

      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: failUnsentDaemon, workdir: dir }) });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: healthyDaemon, workdir: dir }) });

      // A writes pending claim and pauses before failing unsent.
      const pA = settle(coordA.dispatchAgentRun(owner, { op_id: 'op-revive', environment_id: 'ws-rev', session_id: 's-rev', backend: AgentBackend.codex, prompt: 'go' }));
      await new Promise(r => setTimeout(r, 15));

      // B observes A's pending row, probes daemon (run-not-found), throws dispatch-result-unknown (caching in B.dispatchOps).
      await assert.rejects(
        () => coordB.dispatchAgentRun(owner, { op_id: 'op-revive', environment_id: 'ws-rev', session_id: 's-rev', backend: AgentBackend.codex, prompt: 'go' }),
        err => err instanceof StudioError && err.code === 'dispatch-result-unknown',
      );
      assert.equal(startCalls, 0);

      // A now fails unsent and cleanly deletes the row from SQLite!
      startGate.resolve();
      const rA = await pA;
      assert.equal(rA.status, 'rejected');
      assert.equal(storeB.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_dispatch_op:${owner}:op-revive`), undefined);

      // B retries same op_id -> DB has no row, so B MUST NOT resurrect stale cached pending; B claims & starts ONCE!
      const runB = await coordB.dispatchAgentRun(owner, { op_id: 'op-revive', environment_id: 'ws-rev', session_id: 's-rev', backend: AgentBackend.codex, prompt: 'go' });
      assert.equal(runB.state, RunState.running);
      assert.equal(startCalls, 1);

      healthyDaemon.close();
      storeA.close();
      storeB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates legacy plaintext fingerprints in offline backupState snapshot without mutating source DB (#4815724057)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v10-offbak-'));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-ob', stateDir);
      const runView = { run_id: 'run-ob-1', environment_id: 'ws-ob', session_id: 's-ob', backend: AgentBackend.codex, state: RunState.running, last_seq: 1 };
      const ins = store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
      ins.run(`agent_control_op:${owner}:op-ob-in`, JSON.stringify({
        op_id: 'op-ob-in', principal_id: owner, run_id: 'run-ob-1', command: 'input',
        fp: JSON.stringify({ run_id: 'run-ob-1', command: 'input', text: 'OFFLINE_SECRET_881', eof: false }),
        status: 'completed', result: { run: runView, accepted: true },
      }));
      ins.run(`agent_dispatch_op:${owner}:op-ob-disp`, JSON.stringify({
        op_id: 'op-ob-disp', principal_id: owner, run_id: 'run-ob-1', environment_id: 'ws-ob',
        fp: JSON.stringify({ environment_id: 'ws-ob', session_id: 's-ob', backend: AgentBackend.codex, model: '', reasoning_effort: '', prompt: 'OFFLINE_PROMPT_882', argv: null, native_session_id: '', env: null }),
        status: 'completed',
      }));
      store1.close();

      // Run backupState DIRECTLY without opening Store!
      const backupDir = join(dir, 'offline-backup');
      backupState({ state: stateDir, out: backupDir });

      // Offline source DB must NOT have been mutated!
      const srcDb = new DatabaseSync(join(stateDir, 'bindings.sqlite'), { readOnly: true });
      const srcRec = JSON.parse(srcDb.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-ob-in`).value);
      assert.equal(srcRec.fp.includes('OFFLINE_SECRET_881'), true, 'offline source DB must stay untouched');
      srcDb.close();

      // Backup snapshot verifies cleanly and holds ZERO plaintext secrets in SQL or raw file bytes!
      const verified = verifyBackup(backupDir);
      assert.ok(verified.manifest.sha256);
      const rawSnap = readFileSync(join(backupDir, 'bindings.sqlite'), 'latin1');
      assert.equal(rawSnap.includes('OFFLINE_SECRET_881'), false);
      assert.equal(rawSnap.includes('OFFLINE_PROMPT_882'), false);

      // Restoring that backup back into stateDir still replays op-ob-in accurately and rejects mismatches!
      restoreState({ from: backupDir, state: stateDir });
      const restoredStore = new Store(stateDir);
      const restoredCoord = new AgentRunCoordinator({ store: restoredStore, resolveEnv: async () => { throw new Error('must not hit daemon'); } });
      const ok = await restoredCoord.controlAgentRun(owner, { op_id: 'op-ob-in', run_id: 'run-ob-1', command: 'input', text: 'OFFLINE_SECRET_881' });
      assert.equal(ok.accepted, true);
      await assert.rejects(
        () => restoredCoord.controlAgentRun(owner, { op_id: 'op-ob-in', run_id: 'run-ob-1', command: 'input', text: 'WRONG' }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );
      restoredStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back atomically and propagates SQLite UPDATE failure in Store, AgentRunCoordinator, and backupState (#4815724060)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v10-atom-'));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      const ins = store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
      ins.run(`agent_control_op:${owner}:op-atom-1`, JSON.stringify({ op_id: 'op-atom-1', principal_id: owner, run_id: 'r1', command: 'input', fp: '{"text":"ATOM_1"}', status: 'completed' }));
      ins.run(`agent_control_op:${owner}:op-atom-2`, JSON.stringify({ op_id: 'op-atom-2', principal_id: owner, run_id: 'r1', command: 'input', fp: '{"text":"ATOM_2"}', status: 'completed' }));
      store1.db.exec(`CREATE TRIGGER fail_atom_2 BEFORE UPDATE ON deployment WHEN NEW.key = 'agent_control_op:${owner}:op-atom-2' BEGIN SELECT RAISE(ABORT, 'injected migration write fail'); END;`);
      store1.close();

      // 1. new Store MUST throw (never swallow) and roll back row 1 so ZERO partial commit occurs!
      assert.throws(() => new Store(stateDir), err => String(err?.message ?? '').includes('injected migration write fail'));
      const checkDb = new DatabaseSync(join(stateDir, 'bindings.sqlite'), { readOnly: true });
      const r1 = JSON.parse(checkDb.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-atom-1`).value);
      const r2 = JSON.parse(checkDb.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-atom-2`).value);
      assert.equal(r1.fp, '{"text":"ATOM_1"}', 'first row must be rolled back on second row UPDATE failure');
      assert.equal(r2.fp, '{"text":"ATOM_2"}');
      checkDb.close();

      // 2. backupState MUST fail and clean up partial backup directory!
      const badBackup = join(dir, 'bad-backup');
      assert.throws(() => backupState({ state: stateDir, out: badBackup }), err => err?.code === 'backup-failed');
      assert.equal(existsSync(badBackup), false, 'failed backup directory must be removed');

      // 3. AgentRunCoordinator constructor MUST propagate migration write error without swallowing it!
      const stateDir2 = join(dir, 'state2');
      const store2 = new Store(stateDir2);
      const owner2 = store2.principal;
      store2.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(`agent_control_op:${owner2}:op-c1`, JSON.stringify({ op_id: 'op-c1', principal_id: owner2, run_id: 'r1', command: 'input', fp: '{"text":"C1"}', status: 'completed' }));
      store2.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(`agent_control_op:${owner2}:op-c2`, JSON.stringify({ op_id: 'op-c2', principal_id: owner2, run_id: 'r1', command: 'input', fp: '{"text":"C2"}', status: 'completed' }));
      store2.db.exec(`CREATE TRIGGER fail_c2 BEFORE UPDATE ON deployment WHEN NEW.key = 'agent_control_op:${owner2}:op-c2' BEGIN SELECT RAISE(ABORT, 'coord migration write fail'); END;`);
      assert.throws(() => new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({}) }), err => String(err?.message ?? '').includes('coord migration write fail'));
      const c1 = JSON.parse(store2.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner2}:op-c1`).value);
      assert.equal(c1.fp, '{"text":"C1"}', 'coordinator migration failure must roll back row 1 atomically');
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles 1000 legacy bindings without op_id in O(N) time and backfills binding.op_id on Store upgrade (#4815724064)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v10-perf-'));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-perf');

      // Create coord1 FIRST so the 1000 legacy bindings below genuinely lack op_id during reconcileEnvironment!
      const coord1 = new AgentRunCoordinator({ store: store1, resolveEnv: async () => ({}) });

      // Seed 1000 legacy bindings (no op_id) + 1000 dispatch ops in one transaction.
      const N = 1000;
      const iso = new Date().toISOString();
      store1.transaction(() => {
        const ins = store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
        for (let i = 0; i < N; i += 1) {
          const runId = `run-leg-${i}`;
          const opId = `op-leg-${i}`;
          const status = i % 2 === 0 ? 'pending' : 'failed';
          ins.run(`agent_run_binding:${runId}`, JSON.stringify({
            run_id: runId, principal_id: owner, environment_id: 'ws-perf', session_id: 's-perf',
            backend: AgentBackend.codex, dispatch_seq: i + 1, created_at: iso, evicted: false,
          }));
          ins.run(`agent_dispatch_op:${owner}:${opId}`, JSON.stringify({
            op_id: opId, principal_id: owner, run_id: runId, environment_id: 'ws-perf',
            fp: `hmac-sha256:${'0'.repeat(64)}`, status,
          }));
        }
      });

      // 1. Reconcile directly while bindings lack op_id -> assert deterministic O(N) scan count (1 scan/principal) & 1 batched eviction tx!
      assert.equal(JSON.parse(store1.db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_run_binding:run-leg-0').value).op_id, undefined);
      let dispatchOpScans = 0, txCount = 0;
      const origPrepare1 = store1.db.prepare.bind(store1.db);
      store1.db.prepare = sql => {
        if (String(sql).includes('FROM deployment WHERE key LIKE ? ESCAPE')) dispatchOpScans += 1;
        return origPrepare1(sql);
      };
      const origTx1 = store1.transaction.bind(store1);
      store1.transaction = fn => { txCount += 1; return origTx1(fn); };
      const stubDaemon = {
        onEvent() {},
        async attachActiveRuns() { return []; },
        async attachAgent() { const e = new StudioError('daemon-rpc-error', 'run-not-found'); throw e; },
      };
      await coord1.reconcileEnvironment('ws-perf', stubDaemon);
      store1.db.prepare = origPrepare1;
      store1.transaction = origTx1;
      assert.equal(dispatchOpScans, 1, `expected exactly 1 dispatch_op table scan per principal across ${N} legacy bindings (O(N)), got ${dispatchOpScans}`);
      assert.equal(txCount, 1, 'expected 1 batched SQLite transaction for all evicted bindings');

      const bPending = JSON.parse(store1.db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_run_binding:run-leg-0').value);
      const bFailed = JSON.parse(store1.db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_run_binding:run-leg-1').value);
      assert.equal(bPending.evicted, false, 'pending legacy binding must NOT be evicted');
      assert.equal(bFailed.evicted, true, 'failed legacy binding should be evicted on run-not-found');
      store1.close();

      // 2. Reopening Store backfills op_id onto all legacy bindings -> subsequent reconcile performs 0 LIKE scans!
      const store2 = new Store(stateDir);
      const backfilled = JSON.parse(store2.db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_run_binding:run-leg-0').value);
      assert.equal(backfilled.op_id, 'op-leg-0', 'upgrade migration must backfill missing op_id on legacy bindings');
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => ({}) });
      let postBackfillScans = 0;
      const origPrepare2 = store2.db.prepare.bind(store2.db);
      store2.db.prepare = sql => {
        if (String(sql).includes('FROM deployment WHERE key LIKE ? ESCAPE')) postBackfillScans += 1;
        return origPrepare2(sql);
      };
      await coord2.reconcileEnvironment('ws-perf', stubDaemon);
      store2.db.prepare = origPrepare2;
      assert.equal(postBackfillScans, 0, 'backfilled bindings must resolve dispatch status by keyed op_id with 0 table scans');
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
