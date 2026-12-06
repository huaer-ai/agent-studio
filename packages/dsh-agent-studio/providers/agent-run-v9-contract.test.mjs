import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { migrateLegacyOpFingerprints } from '../router/agent-run-bindings.mjs';
import { backupState } from '../cli/state.mjs';

const defer = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const settle = p => p.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));

function makeWiredClient(handlers) {
  let deliver = null;
  const client = new DaemonClient({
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
  return client;
}

function seedWorkspace(store, dir, wsId = 'ws-v9') {
  const ts = new Date().toISOString();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('h-v9', store.principal, 'v9-host', 'ssh', 'v9-alias', '[]', 'ready', 1, ts, ts);
  store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,state,generation,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(wsId, store.principal, wsId, 'h-v9', 'host', dir, join(dir, `anchor-${wsId}`), 'ready', 1, 0, ts, ts);
}

describe('AgentRun claim-scoped compensation, exclusive control claims, pending reconcile, and HMAC upgrade migration (review #6209117579)', () => {
  it('scopes unsent DELETE compensation to (claim_id, run_id) so old coordinator never deletes successor claim for dispatch or control (#4815621365)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v9-comp-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-c1');

      const startedIds = [];
      let inputCalls = 0;
      const healthyDaemon = makeWiredClient({
        'agent.start': async p => { startedIds.push(p.run_id); return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.input': async () => { inputCalls += 1; return { accepted: true }; },
      });
      const closedDaemon = makeWiredClient({});
      closedDaemon.close('pre-closed');

      let daemonA = closedDaemon;
      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon: daemonA, workdir: dir }) });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon: healthyDaemon, workdir: dir }) });

      // 1a. Dispatch: A fails unsent AND SQLite DELETE fails transiently -> arms A.pendingUnsentCleanups.
      storeA.db.exec(`CREATE TRIGGER fail_del_v9 BEFORE DELETE ON deployment WHEN OLD.key LIKE 'agent_dispatch_op:%' OR OLD.key LIKE 'agent_control_op:%' BEGIN SELECT RAISE(ABORT, 'transient delete fail'); END;`);
      await assert.rejects(
        () => coordA.dispatchAgentRun(owner, { op_id: 'op-comp-disp', environment_id: 'ws-c1', session_id: 's-c1', backend: AgentBackend.codex, prompt: 'go' }),
        err => String(err?.message ?? '').includes('transient delete fail'),
      );
      assert.equal(startedIds.length, 0);
      const unsentOp = JSON.parse(storeA.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_dispatch_op:${owner}:op-comp-disp`).value);
      assert.equal(unsentOp.status, 'unsent');
      const orphanedRunA = unsentOp.run_id;

      // SQLite DELETE recovers -> B retries same op_id and completes runB.
      storeA.db.exec('DROP TRIGGER fail_del_v9;');
      const runB = await coordB.dispatchAgentRun(owner, { op_id: 'op-comp-disp', environment_id: 'ws-c1', session_id: 's-c1', backend: AgentBackend.codex, prompt: 'go' });
      assert.equal(startedIds.length, 1);
      assert.notEqual(runB.run_id, orphanedRunA);

      // Now A retries same op_id on healthy daemon -> MUST preserve B's claim & replay runB without second startAgent!
      daemonA = healthyDaemon;
      const replayA = await coordA.dispatchAgentRun(owner, { op_id: 'op-comp-disp', environment_id: 'ws-c1', session_id: 's-c1', backend: AgentBackend.codex, prompt: 'go' });
      assert.equal(replayA.run_id, runB.run_id, 'old coordinator must replay successor run_id, not start a second run');
      assert.equal(startedIds.length, 1, 'startAgent must run ONCE');
      assert.ok(storeB.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${runB.run_id}`), 'B binding preserved');
      assert.equal(storeB.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${orphanedRunA}`), undefined, 'orphaned A binding removed');

      // 1b. Control input: A fails unsent + DELETE fails -> B retries & completes -> A retries & replays B's receipt!
      daemonA = closedDaemon;
      storeA.db.exec(`CREATE TRIGGER fail_del_ctrl_v9 BEFORE DELETE ON deployment WHEN OLD.key LIKE 'agent_control_op:%' BEGIN SELECT RAISE(ABORT, 'transient ctrl delete fail'); END;`);
      await assert.rejects(
        () => coordA.controlAgentRun(owner, { op_id: 'op-comp-in', run_id: runB.run_id, command: 'input', text: 'deliver-once' }),
        err => String(err?.message ?? '').includes('transient ctrl delete fail'),
      );
      assert.equal(inputCalls, 0);

      storeA.db.exec('DROP TRIGGER fail_del_ctrl_v9;');
      const inB = await coordB.controlAgentRun(owner, { op_id: 'op-comp-in', run_id: runB.run_id, command: 'input', text: 'deliver-once' });
      assert.equal(inB.accepted, true);
      assert.equal(inputCalls, 1);

      daemonA = healthyDaemon;
      const inA = await coordA.controlAgentRun(owner, { op_id: 'op-comp-in', run_id: runB.run_id, command: 'input', text: 'deliver-once' });
      assert.equal(inA.accepted, true);
      assert.equal(inputCalls, 1, 'old coordinator control cleanup must NOT delete B receipt or resend input');

      healthyDaemon.close();
      storeA.close();
      storeB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents losing coordinator from sending duplicate approve/interrupt RPCs or overwriting applied:true receipt (#4815621367)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v9-ctrl-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-ap');

      const approveGate = defer(), cancelGate = defer();
      let approveCalls = 0, cancelCalls = 0, approvedOnce = false, failFirstCancel = false;
      const daemon = makeWiredClient({
        'agent.start': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1 }),
        'agent.list': async () => ({ runs: [{ run_id: runId, env_id: 'ws-ap', state: RunState.running, last_seq: 1 }] }),
        'agent.attach': async p => ({ run_id: p.run_id, state: RunState.running, last_seq: 1, truncated: false, events: [] }),
        'agent.approve': async p => {
          approveCalls += 1;
          await approveGate.promise;
          const first = !approvedOnce;
          approvedOnce = true;
          return { decision: p.decision, applied: first };
        },
        'agent.cancel': async () => {
          cancelCalls += 1;
          if (failFirstCancel) { failFirstCancel = false; throw new StudioError('daemon-disconnected', 'transient link drop'); }
          await cancelGate.promise;
          return { state: RunState.interrupted, interrupted: true };
        },
      });

      const resolveBarrier = defer();
      let waiting = 0;
      const makeBarrierResolve = () => async () => {
        waiting += 1;
        if (waiting === 2) resolveBarrier.resolve();
        await resolveBarrier.promise;
        return { daemon, workdir: dir };
      };

      const setupCoord = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon, workdir: dir }) });
      const run = await setupCoord.dispatchAgentRun(owner, { op_id: 'op-ap-run', environment_id: 'ws-ap', session_id: 's-ap', backend: AgentBackend.codex, prompt: 'approve-me' });
      const runId = run.run_id;

      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: makeBarrierResolve() });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: makeBarrierResolve() });
      await coordA.reconcileEnvironment('ws-ap', daemon);
      await coordB.reconcileEnvironment('ws-ap', daemon);

      // Concurrent approve with same op_id across two independent coordinators!
      const pA = settle(coordA.controlAgentRun(owner, { op_id: 'op-conc-ap', run_id: runId, command: 'approve', approval_id: 'ap-1', decision: 'allow' }));
      const pB = settle(coordB.controlAgentRun(owner, { op_id: 'op-conc-ap', run_id: runId, command: 'approve', approval_id: 'ap-1', decision: 'allow' }));
      await new Promise(r => setTimeout(r, 25));
      assert.equal(approveCalls, 1, 'only the single claim winner may call agent.approve');
      approveGate.resolve();
      const [rA, rB] = await Promise.all([pA, pB]);
      const fulfilled = [rA, rB].filter(r => r.status === 'fulfilled');
      const rejected = [rA, rB].filter(r => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(fulfilled[0].value.applied, true);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, 'control-result-unknown');

      // Losing coordinator retry & fresh post-restart coordinator BOTH replay applied:true with 0 extra RPCs!
      const loserCoord = rA.status === 'rejected' ? coordA : coordB;
      const replayLoser = await loserCoord.controlAgentRun(owner, { op_id: 'op-conc-ap', run_id: runId, command: 'approve', approval_id: 'ap-1', decision: 'allow' });
      assert.equal(replayLoser.applied, true);

      const storeC = new Store(stateDir);
      const coordC = new AgentRunCoordinator({ store: storeC, resolveEnv: async () => ({ daemon, workdir: dir }) });
      const replayRestart = await coordC.controlAgentRun(owner, { op_id: 'op-conc-ap', run_id: runId, command: 'approve', approval_id: 'ap-1', decision: 'allow' });
      assert.equal(replayRestart.applied, true);
      assert.equal(approveCalls, 1, 'persisted receipt must remain applied:true across retries and restarts');

      // Concurrent interrupt across two independent coordinators also executes ONCE!
      const intBarrier = defer();
      let intWaiting = 0;
      const intResolve = async () => { intWaiting += 1; if (intWaiting === 2) intBarrier.resolve(); await intBarrier.promise; return { daemon, workdir: dir }; };
      coordA.resolveEnv = intResolve;
      coordB.resolveEnv = intResolve;
      const iA = settle(coordA.controlAgentRun(owner, { op_id: 'op-conc-int', run_id: runId, command: 'interrupt' }));
      const iB = settle(coordB.controlAgentRun(owner, { op_id: 'op-conc-int', run_id: runId, command: 'interrupt' }));
      await new Promise(r => setTimeout(r, 25));
      assert.equal(cancelCalls, 1, 'only the single claim winner may call agent.cancel');
      cancelGate.resolve();
      const [riA, riB] = await Promise.all([iA, iB]);
      assert.equal([riA, riB].filter(r => r.status === 'fulfilled').length, 1);
      assert.equal([riA, riB].filter(r => r.status === 'rejected' && r.reason.code === 'control-result-unknown').length, 1);
      assert.equal(cancelCalls, 1);

      // Single-coordinator interrupt transient disconnect releases its claim so retry with same op_id succeeds!
      const run2 = await setupCoord.dispatchAgentRun(owner, { op_id: 'op-int-retry-run', environment_id: 'ws-ap', session_id: 's-ap2', backend: AgentBackend.codex, prompt: 'r2' });
      const dropDaemon = {
        onEvent() {},
        async cancelAgent() { throw new StudioError('daemon-disconnected', 'link dropped'); },
      };
      setupCoord.resolveEnv = async () => ({ daemon: dropDaemon, workdir: dir });
      await assert.rejects(
        () => setupCoord.controlAgentRun(owner, { op_id: 'op-int-retry', run_id: run2.run_id, command: 'interrupt' }),
        err => err instanceof StudioError && err.code === 'daemon-disconnected',
      );
      setupCoord.resolveEnv = async () => ({ daemon, workdir: dir });
      const retriedInt = await setupCoord.controlAgentRun(owner, { op_id: 'op-int-retry', run_id: run2.run_id, command: 'interrupt' });
      assert.equal(retriedInt.interrupted, true);

      daemon.close();
      storeA.close();
      storeB.close();
      storeC.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT mark pending dispatch binding evicted during reconcileEnvironment so later failed replay-only history still recovers (#4815621372)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v9-pend-'));
    try {
      const stateDir = join(dir, 'state');
      const storeA = new Store(stateDir);
      const storeB = new Store(stateDir);
      const owner = storeA.principal;
      seedWorkspace(storeA, dir, 'ws-pr2');

      const startReached = defer(), releaseStart = defer();
      let failedRunId = null;
      let daemonHasFailedHistory = false;
      const daemon = makeWiredClient({
        'agent.start': async p => {
          failedRunId = p.run_id;
          startReached.resolve();
          await releaseStart.promise;
          daemonHasFailedHistory = true;
          throw new Error('acp init failed after pending reconcile');
        },
        'agent.list': async () => ({ runs: [] }),
        'agent.attach': async p => {
          if (!daemonHasFailedHistory || p.run_id !== failedRunId) throw new Error('run-not-found');
          return {
            run_id: failedRunId, state: RunState.failed, error: 'acp init failed after pending reconcile', last_seq: 1, truncated: false,
            events: [{ run_id: failedRunId, seq: 1, kind: 'exited', data: { exit_code: -1, error: 'acp init failed after pending reconcile', state: RunState.failed } }],
          };
        },
      });

      const coordA = new AgentRunCoordinator({ store: storeA, resolveEnv: async () => ({ daemon, workdir: dir }) });
      const coordB = new AgentRunCoordinator({ store: storeB, resolveEnv: async () => ({ daemon, workdir: dir }) });

      // A claims pending and invokes startAgent, paused before daemon registers/fails it.
      const dispPromise = coordA.dispatchAgentRun(owner, { op_id: 'op-pend-fail', environment_id: 'ws-pr2', session_id: 's-pr2', backend: AgentBackend.agy, prompt: 'init' });
      await startReached.promise;

      // While A's dispatch is still 'pending', B reconciles and gets run-not-found -> MUST NOT mark binding evicted!
      await coordB.reconcileEnvironment('ws-pr2', daemon);
      const bindingDuringPending = JSON.parse(storeB.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${failedRunId}`).value);
      assert.equal(bindingDuringPending.evicted, false, 'pending dispatch not-found during reconcile must NOT mark binding evicted');

      // Now A's startAgent fails and daemon retains unlisted replay-only failed snapshot.
      releaseStart.resolve();
      await assert.rejects(() => dispPromise, err => String(err?.message ?? '').includes('acp init failed'));

      // Fresh Coordinator C reconciles -> recovers the replay-only failed run into list() and get()!
      const storeC = new Store(stateDir);
      const coordC = new AgentRunCoordinator({ store: storeC, resolveEnv: async () => ({ daemon, workdir: dir }) });
      await coordC.reconcileEnvironment('ws-pr2', daemon);
      const listC = coordC.list(owner, { environment_id: 'ws-pr2' });
      assert.equal(listC.length, 1);
      assert.equal(listC[0].run_id, failedRunId);
      assert.equal(listC[0].state, RunState.failed);

      // Once daemon truly evicts the settled failed run, Coordinator D DOES mark evicted!
      daemonHasFailedHistory = false;
      const storeD = new Store(stateDir);
      const coordD = new AgentRunCoordinator({ store: storeD, resolveEnv: async () => ({ daemon, workdir: dir }) });
      await coordD.reconcileEnvironment('ws-pr2', daemon);
      const bindingAfterEvict = JSON.parse(storeD.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_run_binding:${failedRunId}`).value);
      assert.equal(bindingAfterEvict.evicted, true, 'settled failed binding should be marked evicted once daemon evicts it');

      daemon.close();
      storeA.close();
      storeB.close();
      storeC.close();
      storeD.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates ALL legacy plaintext JSON fingerprints (retried & never-retried) in one transaction on Store/Coordinator upgrade so backups hold zero plaintext (#4815621375)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v9-mig-'));
    try {
      const stateDir = join(dir, 'state');
      const store1 = new Store(stateDir);
      const owner = store1.principal;
      seedWorkspace(store1, dir, 'ws-mig');
      const runView = { run_id: 'run-leg-1', environment_id: 'ws-mig', session_id: 's-mig', backend: AgentBackend.codex, state: RunState.running, last_seq: 1 };

      // Seed 3 legacy plaintext rows (simulating pre-upgrade DB: 1 retried control, 1 never-retried control, 1 never-retried dispatch).
      const ins = store1.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)');
      ins.run(`agent_control_op:${owner}:op-leg-retried`, JSON.stringify({
        op_id: 'op-leg-retried', principal_id: owner, run_id: 'run-leg-1', command: 'input',
        fp: JSON.stringify({ run_id: 'run-leg-1', command: 'input', text: 'LEGACY_RETRIED_771', eof: false }),
        status: 'completed', result: { run: runView, accepted: true },
      }));
      ins.run(`agent_control_op:${owner}:op-leg-never`, JSON.stringify({
        op_id: 'op-leg-never', principal_id: owner, run_id: 'run-leg-1', command: 'input',
        fp: JSON.stringify({ run_id: 'run-leg-1', command: 'input', text: 'LEGACY_NEVER_RETRIED_772', eof: false }),
        status: 'completed', result: { run: runView, accepted: true },
      }));
      ins.run(`agent_dispatch_op:${owner}:op-leg-disp`, JSON.stringify({
        op_id: 'op-leg-disp', principal_id: owner, run_id: 'run-leg-1', environment_id: 'ws-mig',
        fp: JSON.stringify({ environment_id: 'ws-mig', session_id: 's-mig', backend: AgentBackend.codex, model: '', reasoning_effort: '', prompt: 'LEGACY_PROMPT_773', argv: null, native_session_id: '', env: [['TOKEN', 'LEGACY_ENV_774']] }),
        status: 'completed',
      }));
      store1.close();

      // Reopen Store (upgrade path) -> ALL 3 rows migrated immediately before any replay or backup!
      const store2 = new Store(stateDir);
      const migratedRows = store2.db.prepare("SELECT key, value FROM deployment WHERE key LIKE 'agent_dispatch_op:%' OR key LIKE 'agent_control_op:%'").all();
      assert.equal(migratedRows.length, 3);
      for (const row of migratedRows) {
        const rec = JSON.parse(row.value);
        assert.ok(rec.fp.startsWith('hmac-sha256:'), `${row.key} must be migrated to hmac-sha256 digest`);
      }
      const dump2 = store2.db.prepare('SELECT value FROM deployment').all().map(r => r.value).join('\n');
      for (const marker of ['LEGACY_RETRIED_771', 'LEGACY_NEVER_RETRIED_772', 'LEGACY_PROMPT_773', 'LEGACY_ENV_774']) {
        assert.equal(dump2.includes(marker), false, `SQLite must not retain plaintext ${marker} after upgrade`);
      }

      // Backup taken after upgrade must contain ZERO plaintext markers even in raw SQLite file bytes!
      const backupDir = join(dir, 'backup-after-upgrade');
      backupState({ state: stateDir, out: backupDir });
      const rawBackup = readFileSync(join(backupDir, 'bindings.sqlite'), 'latin1');
      for (const marker of ['LEGACY_RETRIED_771', 'LEGACY_NEVER_RETRIED_772', 'LEGACY_PROMPT_773', 'LEGACY_ENV_774']) {
        assert.equal(rawBackup.includes(marker), false, `backup snapshot must not contain plaintext ${marker}`);
      }

      // Upgraded coordinator still replays op-leg-retried accurately and rejects mismatches!
      const coord2 = new AgentRunCoordinator({ store: store2, resolveEnv: async () => { throw new Error('must not hit daemon'); } });
      const ok = await coord2.controlAgentRun(owner, { op_id: 'op-leg-retried', run_id: 'run-leg-1', command: 'input', text: 'LEGACY_RETRIED_771' });
      assert.equal(ok.accepted, true);
      await assert.rejects(
        () => coord2.controlAgentRun(owner, { op_id: 'op-leg-retried', run_id: 'run-leg-1', command: 'input', text: 'WRONG_TEXT' }),
        err => err instanceof StudioError && err.code === 'idempotency-key-conflict',
      );

      // Idempotent second call returns 0; inserting another legacy row into open store is migrated by migrateLegacyOpFingerprints!
      assert.equal(migrateLegacyOpFingerprints(store2), 0);
      store2.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_control_op:${owner}:op-late-leg`,
        JSON.stringify({ op_id: 'op-late-leg', principal_id: owner, run_id: 'run-leg-1', command: 'input', fp: '{"text":"LATE_SECRET_775"}', status: 'completed', result: { run: runView, accepted: true } }),
      );
      assert.equal(migrateLegacyOpFingerprints(store2), 1);
      const lateRec = JSON.parse(store2.db.prepare('SELECT value FROM deployment WHERE key=?').get(`agent_control_op:${owner}:op-late-leg`).value);
      assert.ok(lateRec.fp.startsWith('hmac-sha256:'));

      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
