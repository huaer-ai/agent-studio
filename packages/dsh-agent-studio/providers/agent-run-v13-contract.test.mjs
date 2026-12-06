// Contract tests for PR #3 review #6209530098 (5 findings: 1 P1 + 4 P2):
// - #4815911538 (P1): explicit controlAgentRun(attach) shares #isStartPending protection and never poisons starting runs to failed
// - #4815911544 (P2): switchSessionModel re-resolves active run after await profileForSession & re-checks expected_run_id after await #resolveDaemon
// - #4815911546 (P2): reconcileEnvironment records trusted terminal state from agent.list on already-tracked runs without advancing cursor & replays later
// - #4815911550 (P2): verifyBackup & restoreState validate Store openability/migration on a temp copy without mutating backups or moving active state
// - #4815911552 (P2): definite dispatch startup rejection persists strictly via claim-scoped repair so DB failure never turns known failure into fulfilled
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v13-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  const hostId = 'host-1';
  const wsId = 'ws-1';
  const anchor = join(stateDir, 'anchors', wsId);
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
     VALUES(?,?,?,'ssh',?,'[]','ready',1,'{}','t','t')`,
  ).run(hostId, principal, 'alpha', 'alpha');
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
     VALUES(?,?,?,?,?,?,'ready','t','t')`,
  ).run(wsId, principal, wsId, hostId, '/srv/ws-1', anchor);
  return {
    dir, stateDir, store, principal, hostId, wsId, anchor,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

function makeWireDaemon(handler) {
  let feed;
  const client = new DaemonClient({
    onLine: fn => { feed = fn; },
    sendLine: raw => {
      const req = JSON.parse(raw);
      Promise.resolve().then(() => handler(req, ev => feed(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })))).then(
        result => { if (result !== undefined) feed(JSON.stringify({ jsonrpc: '2.0', id: req.id, result })); },
        err => feed(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err?.message ?? String(err) } })),
      );
    },
  });
  return { client, pushEvent: ev => feed(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: ev })) };
}

describe('AgentRun & state v13 contract regressions (PR #3 review #6209530098)', () => {
  it('P1: explicit controlAgentRun(attach) during in-flight startAgent throws run-starting without poisoning run to failed (#4815911538)', async () => {
    const env = makeTempStore();
    try {
      let releaseStart, startEntered;
      const enteredP = new Promise(r => { startEntered = r; });
      const startGate = new Promise(r => { releaseStart = r; });
      const startedSet = new Set();
      let lostAfterStart = false;
      const daemon = {
        onEvent() {},
        async startAgent(params) {
          startEntered();
          await startGate;
          startedSet.add(params.run_id);
          return { run_id: params.run_id, backend: params.backend, model: params.model, last_seq: 1 };
        },
        async attachAgent(run_id) {
          if (lostAfterStart || !startedSet.has(run_id)) throw new StudioError('daemon-rpc-error', `run-not-found: ${run_id}`);
          return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'started', data: { model: 'm-1' } }] };
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      let registeredId = '';
      const dispatchP = coord.dispatchAgentRun(env.principal, {
        op_id: 'op-p1-1', environment_id: env.wsId, session_id: 'sess-p1', backend: AgentBackend.codex, model: 'm-1',
        onRunRegistered: id => { registeredId = id; },
      });
      await enteredP;
      assert.ok(registeredId, 'run should be registered before startAgent returns');

      await assert.rejects(
        () => coord.controlAgentRun(env.principal, { op_id: 'op-att-1', run_id: registeredId, command: 'attach' }),
        err => err?.code === 'run-starting' && err?.cause?.code === 'daemon-rpc-error',
        'explicit attach while startAgent is pending must throw run-starting',
      );
      assert.equal(coord.get(env.principal, registeredId).state, RunState.running, 'in-flight run must stay running');
      assert.equal(coord.get(env.principal, registeredId).error, null);
      assert.equal(coord.activeForSession(env.principal, 'sess-p1')?.id, registeredId);

      releaseStart();
      const dispatched = await dispatchP;
      assert.equal(dispatched.state, RunState.running, 'dispatch must complete as running after earlier attach');
      const attOk = await coord.controlAgentRun(env.principal, { op_id: 'op-att-2', run_id: registeredId, command: 'attach', last_seq: 0 });
      assert.equal(attOk.run.state, RunState.running);

      // Once start completed (not pending), a real run-not-found from daemon DOES mark the run failed.
      lostAfterStart = true;
      await assert.rejects(
        () => coord.controlAgentRun(env.principal, { op_id: 'op-att-3', run_id: registeredId, command: 'attach' }),
        err => err?.code === 'daemon-rpc-error',
      );
      assert.equal(coord.get(env.principal, registeredId).state, RunState.failed);
    } finally { env.cleanup(); }
  });

  it('P2: switchSessionModel re-resolves active run after await profileForSession and re-checks expected_run_id after await #resolveDaemon (#4815911544)', async () => {
    const env = makeTempStore();
    try {
      const switchedCalls = [];
      const audited = [];
      const auditStore = { audit: (...args) => audited.push(args) };
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async switchModel(args) { switchedCalls.push(args); return { run_id: args.run_id, model: args.model, seq: 2 }; },
      };
      let resolveGate = null;
      const coord = new AgentRunCoordinator({
        store: env.store,
        resolveEnv: async () => {
          if (resolveGate) { const g = resolveGate; resolveGate = null; await g(); }
          return { daemon, workdir: '/srv/ws-1' };
        },
      });
      const sessionDefaults = new Map();

      // Part A: Run B starts while awaiting profileForSession -> expected_run_id=A rejects with run-target-mismatch.
      const runA = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-sw-a', environment_id: env.wsId, session_id: 'sess-r1', backend: AgentBackend.codex, model: 'm-1',
      });
      let releaseProfile, profileEntered;
      const profileEnteredP = new Promise(r => { profileEntered = r; });
      const profileGate = new Promise(r => { releaseProfile = r; });
      const swAP = switchSessionModel(
        env.principal,
        { session_id: 'sess-r1', backend: AgentBackend.codex, model: 'm-2', expected_run_id: runA.run_id },
        { coordinator: coord, store: auditStore, sessionDefaults, profileForSession: async () => { profileEntered(); await profileGate; return undefined; } },
      );
      await profileEnteredP;
      const runB = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-sw-b', environment_id: env.wsId, session_id: 'sess-r1', backend: AgentBackend.codex, model: 'm-1',
      });
      releaseProfile();
      await assert.rejects(
        () => swAP,
        err => err?.code === 'run-target-mismatch' && err.expected_run_id === runA.run_id && err.active_run_id === runB.run_id,
      );
      assert.equal(switchedCalls.length, 0, 'must not send switchModel to superseded run A');
      assert.equal(sessionDefaults.get('sess-r1'), undefined, 'sessionDefaults must remain untouched on mismatch');
      assert.equal(audited.at(-1)?.[3], 'target_mismatch');

      // Part B: Run C starts while awaiting #resolveDaemon inside applyModelSwitch -> expected_run_id=B rejects before RPC.
      let releaseResolve, resolveEntered;
      const resolveEnteredP = new Promise(r => { resolveEntered = r; });
      const resolveWait = new Promise(r => { releaseResolve = r; });
      resolveGate = async () => { resolveEntered(); await resolveWait; };
      const swBP = switchSessionModel(
        env.principal,
        { session_id: 'sess-r1', backend: AgentBackend.codex, model: 'm-3', expected_run_id: runB.run_id },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      await resolveEnteredP;
      const runC = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-sw-c', environment_id: env.wsId, session_id: 'sess-r1', backend: AgentBackend.codex, model: 'm-1',
      });
      releaseResolve();
      await assert.rejects(
        () => swBP,
        err => err?.code === 'run-target-mismatch' && err.expected_run_id === runB.run_id && err.active_run_id === runC.run_id,
      );
      assert.equal(switchedCalls.length, 0, 'must not send switchModel to superseded run B after resolveDaemon');
      assert.equal(sessionDefaults.get('sess-r1'), undefined);
      assert.equal(audited.at(-1)?.[3], 'target_mismatch');

      // Part C: Caller WITHOUT expected_run_id resolves active AFTER await profileForSession -> targets newer run Y.
      const runX = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-sw-x', environment_id: env.wsId, session_id: 'sess-r2', backend: AgentBackend.codex, model: 'm-1',
      });
      let releaseProf2, prof2Entered;
      const prof2EnteredP = new Promise(r => { prof2Entered = r; });
      const prof2Gate = new Promise(r => { releaseProf2 = r; });
      const swNoExpP = switchSessionModel(
        env.principal,
        { session_id: 'sess-r2', backend: AgentBackend.codex, model: 'm-9' },
        { coordinator: coord, store: auditStore, sessionDefaults, profileForSession: async () => { prof2Entered(); await prof2Gate; return undefined; } },
      );
      await prof2EnteredP;
      const runY = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-sw-y', environment_id: env.wsId, session_id: 'sess-r2', backend: AgentBackend.codex, model: 'm-1',
      });
      assert.notEqual(runX.run_id, runY.run_id);
      releaseProf2();
      const swRes = await swNoExpP;
      assert.equal(swRes.mode, 'switched');
      assert.equal(swRes.run_id, runY.run_id, 'non-expected_run_id switch must target newer run Y started during profile lookup');
      assert.deepEqual(switchedCalls.map(c => c.run_id), [runY.run_id]);
    } finally { env.cleanup(); }
  });

  it('P2: reconcileEnvironment updates already-tracked run to trusted terminal state from agent.list without advancing cursor and replays missed events later (#4815911546)', async () => {
    const env = makeTempStore();
    try {
      const initialDaemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'started', data: { model: 'm-1' } }] }; },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: initialDaemon, workdir: '/srv/ws-1' }) });
      const run1 = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-r3-1', environment_id: env.wsId, session_id: 'sess-r3', backend: AgentBackend.codex, model: 'm-1',
      });
      const seen = [];
      coord.subscribe(run1.run_id, ev => seen.push(ev));
      assert.equal(coord.get(env.principal, run1.run_id).state, RunState.running);
      assert.equal(coord.runs.get(run1.run_id).contiguous_seq, 1);

      // Reconnect 1: agent.list reports completed, then attach immediately disconnects.
      const wire1 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [{ run_id: run1.run_id, env_id: env.wsId, state: RunState.completed, exit_code: 0, last_seq: 3 }] };
        if (req.method === 'agent.attach') { wire1.client.close(); return undefined; }
        return {};
      });
      await assert.rejects(() => coord.reconcileEnvironment(env.wsId, wire1.client));

      const afterDrop = coord.get(env.principal, run1.run_id);
      assert.equal(afterDrop.state, RunState.completed, 'already-tracked run must immediately reflect trusted terminal state');
      assert.equal(afterDrop.exit_code, 0);
      assert.equal(coord.activeForSession(env.principal, 'sess-r3'), undefined, 'completed run must not remain selectable as activeForSession');
      assert.equal(coord.runs.get(run1.run_id).contiguous_seq, 1, 'event cursor must NOT advance before events are replayed');
      assert.equal(coord.runs.get(run1.run_id).last_seq, 1);
      assert.equal(coord.runs.get(run1.run_id).replayPending, true);

      // Reconnect 2: agent.list omits the completed run, but daemon ring buffer still serves missed events from seq 1.
      const attachFromSeqs = [];
      const wire2 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [] };
        if (req.method === 'agent.attach') {
          attachFromSeqs.push(req.params.last_seq);
          return {
            run_id: run1.run_id, state: RunState.completed, exit_code: 0, last_seq: 3,
            events: [
              { run_id: run1.run_id, seq: 2, kind: 'delta', data: { text: 'missed-output' } },
              { run_id: run1.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        }
        return {};
      });
      await coord.reconcileEnvironment(env.wsId, wire2.client);
      assert.deepEqual(attachFromSeqs, [1], 'later reconnect must replay starting from unadvanced contiguous_seq');
      assert.deepEqual(seen.map(e => [e.seq, e.kind]), [[2, 'delta'], [3, 'exited']]);
      assert.equal(coord.runs.get(run1.run_id).replayPending, false);
      assert.equal(coord.runs.get(run1.run_id).contiguous_seq, 3);
      assert.equal(coord.get(env.principal, run1.run_id).error, null);
      wire2.client.close();

      // Reconnect 3: if a replayPending completed run is evicted from daemon ring buffer (run-not-found), clear replayPending without polluting error.
      const run2 = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-r3-2', environment_id: env.wsId, session_id: 'sess-r3b', backend: AgentBackend.codex, model: 'm-1',
      });
      const wire3 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [{ run_id: run2.run_id, env_id: env.wsId, state: RunState.completed, exit_code: 0, last_seq: 2 }] };
        if (req.method === 'agent.attach') { wire3.client.close(); return undefined; }
        return {};
      });
      await assert.rejects(() => coord.reconcileEnvironment(env.wsId, wire3.client));
      const wire4 = makeWireDaemon(req => {
        if (req.method === 'agent.list') return { runs: [] };
        if (req.method === 'agent.attach') throw new Error('run-not-found');
        return {};
      });
      await coord.reconcileEnvironment(env.wsId, wire4.client);
      assert.equal(coord.runs.get(run2.run_id).replayPending, false);
      assert.equal(coord.get(env.principal, run2.run_id).state, RunState.completed);
      assert.equal(coord.get(env.principal, run2.run_id).error, null, 'completed run evicted from ring buffer must not get error=run-not-found');
      wire4.client.close();
    } finally { env.cleanup(); }
  });

  it('P2: verifyBackup & restoreState reject corrupt op-fingerprint backups on a temp copy without mutating backup or moving healthy active state (#4815911550)', () => {
    const env = makeTempStore();
    try {
      const validDir = join(env.dir, 'backup-valid');
      const corruptDir = join(env.dir, 'backup-corrupt-fp');
      backupState({ state: env.stateDir, out: validDir });
      backupState({ state: env.stateDir, out: corruptDir });

      // Read-only valid backup must still verify cleanly without mutating the original file.
      const validDbPath = join(validDir, 'bindings.sqlite');
      const validShaBefore = sha256File(validDbPath);
      chmodSync(validDbPath, 0o400);
      assert.equal(verifyBackup(validDir).manifest.sha256, validShaBefore);
      assert.equal(sha256File(validDbPath), validShaBefore);
      chmodSync(validDbPath, 0o600);

      // Inject an object-typed fp into corruptDir's backup DB (integrity_check remains ok) and recompute manifest sha256.
      const corruptDbPath = join(corruptDir, 'bindings.sqlite');
      const rawDb = new DatabaseSync(corruptDbPath);
      rawDb.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
        `agent_dispatch_op:${env.principal}:op-bad-fp`,
        JSON.stringify({ op_id: 'op-bad-fp', principal_id: env.principal, fp: { nested: 'legacy-bad' }, run_id: 'run-bad', environment_id: env.wsId, status: 'completed' }),
      );
      rawDb.close();
      const manifestPath = join(corruptDir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.sha256 = sha256File(corruptDbPath);
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const corruptShaBefore = sha256File(corruptDbPath);

      // Mutate active state with an extra host to prove healthy active state is preserved untouched on failed restore.
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
         VALUES('host-keep',?,'healthy-keep','ssh','healthy-keep','[]','ready',1,'{}','t','t')`,
      ).run(env.principal);
      env.store.close();

      assert.throws(
        () => verifyBackup(corruptDir),
        err => err instanceof StateError && err.code === 'backup-corrupt' && err.cause?.code === 'corrupt-op-record',
      );
      assert.equal(sha256File(corruptDbPath), corruptShaBefore, 'verifyBackup must never mutate original backup');

      assert.throws(
        () => restoreState({ from: corruptDir, state: env.stateDir }),
        err => err instanceof StateError && err.code === 'backup-corrupt',
      );
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'failed restore must NOT move healthy active state into previous-*');
      assert.equal(sha256File(corruptDbPath), corruptShaBefore);

      const reopened = new Store(env.stateDir);
      try {
        const names = reopened.db.prepare('SELECT name FROM hosts ORDER BY name').all().map(r => r.name);
        assert.deepEqual(names, ['alpha', 'healthy-keep'], 'active state must remain intact after rejected restore');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: definite dispatch startup rejection persists strictly via claim-scoped repair so transient DB failure never turns failure into fulfilled or duplicates startAgent (#4815911552)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      const daemon = {
        onEvent() {},
        async startAgent() {
          startCalls += 1;
          throw new StudioError('daemon-rpc-error', 'container image missing');
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const opKey = `agent_dispatch_op:${env.principal}:op-fail-1`;

      // Block status:'failed' writes via BEFORE INSERT trigger (INSERT OR REPLACE fires BEFORE INSERT).
      env.store.db.exec(`
        CREATE TRIGGER block_failed_dispatch_op BEFORE INSERT ON deployment
        WHEN NEW.key = '${opKey}' AND NEW.value LIKE '%"status":"failed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated sqlite write error'); END;
      `);

      const req = { op_id: 'op-fail-1', environment_id: env.wsId, session_id: 'sess-f5', backend: AgentBackend.codex, model: 'm-1', prompt: 'run build' };
      let firstErr;
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, req),
        err => { firstErr = err; return err?.code === 'dispatch-state-persist-failed' && err.state_persisted === false && err.dispatch_error?.code === 'daemon-rpc-error' && Boolean(err.run_id); },
      );
      assert.equal(startCalls, 1);
      assert.equal(JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey).value).status, 'pending');
      assert.equal(coord.get(env.principal, firstErr.run_id).state, RunState.failed);

      // Retry while DB still fails -> still rejects with dispatch-state-persist-failed (never fulfilled, never duplicate startAgent).
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, req),
        err => err?.code === 'dispatch-state-persist-failed' && err.state_persisted === false && err.run_id === firstErr.run_id,
      );
      assert.equal(startCalls, 1);

      // DB recovers -> conflicting payload flushes failed status & rejects with idempotency-key-conflict; same payload rejects with original daemon-rpc-error.
      env.store.db.exec('DROP TRIGGER block_failed_dispatch_op');
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, { ...req, prompt: 'different prompt' }),
        err => err?.code === 'idempotency-key-conflict',
      );
      assert.equal(JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey).value).status, 'failed');
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, req),
        err => err?.code === 'daemon-rpc-error' && err.run_id === firstErr.run_id && /container image missing/.test(err.message),
      );
      assert.equal(startCalls, 1, 'known failed dispatch must never send duplicate startAgent');

      // Fresh coordinator after restart also replays original failure without duplicate startAgent.
      const coord2 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      await assert.rejects(
        () => coord2.dispatchAgentRun(env.principal, req),
        err => err?.code === 'daemon-rpc-error' && err.run_id === firstErr.run_id,
      );
      assert.equal(startCalls, 1);
    } finally { env.cleanup(); }
  });
});
