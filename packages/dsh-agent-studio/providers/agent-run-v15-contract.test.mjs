// Contract tests for PR #3 review #6209950969 (6 P2 findings):
// - #4816198383: reject unrelated user_version=0 DB in backup/verify/restore (preserving schema-11 positive case)
// - #4816198388: validate daemon-tokens.json against DaemonHub format before moving active state
// - #4816198393: strict completed-receipt persistence + claim-scoped repair on retry after DB recovery & interrupt
// - #4816198401: prevent out-of-order same-run model switches across profileForSession and #resolveDaemon
// - #4816198410: prioritize activeForSession over list().at(-1) for ownership and never report unsaved next_turn
// - #4816198415: complete stream, wake next(), and clean up subscription on confirmed interrupted without exited
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v15-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  const anchor = join(stateDir, 'anchors', 'ws-1');
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
     VALUES('host-1',?,'alpha','ssh','alpha','[]','ready',1,'{}','t','t')`,
  ).run(principal);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
     VALUES('ws-1',?,'ws-1','host-1','/srv/ws-1',?,'ready','t','t')`,
  ).run(principal, anchor);
  return {
    dir, stateDir, store, principal,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('AgentRun, bridge & state v15 contract regressions (PR #3 review #6209950969)', () => {
  it('P2: rejects unrelated user_version=0 DB in backupState, verifyBackup & restoreState while preserving healthy state (#4816198383)', () => {
    const env = makeTempStore();
    try {
      const healthyPrincipal = env.principal;
      env.store.close();

      // Build an unrelated SQLite database (user_version=0, table unrelated).
      const bogusState = join(env.dir, 'bogus-state');
      mkdirSync(bogusState, { recursive: true, mode: 0o700 });
      const bogusDbPath = join(bogusState, 'bindings.sqlite');
      const raw = new DatabaseSync(bogusDbPath);
      raw.exec("CREATE TABLE unrelated(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO unrelated VALUES(1, 'nope');");
      raw.close();

      // Official backupState must reject unrelated user_version=0 DB.
      const bogusBackup = join(env.dir, 'bogus-backup');
      assert.throws(
        () => backupState({ state: bogusState, out: bogusBackup }),
        err => err instanceof StateError && err.code === 'backup-corrupt',
      );

      // Even a pre-existing backup directory with matching sha256 & user_version=0 must be rejected by verifyBackup & restoreState!
      const forgedDir = join(env.dir, 'forged-v0-backup');
      mkdirSync(forgedDir, { recursive: true, mode: 0o700 });
      const forgedDb = join(forgedDir, 'bindings.sqlite');
      writeFileSync(forgedDb, readFileSync(bogusDbPath));
      writeFileSync(join(forgedDir, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: 0, database: 'bindings.sqlite', sha256: sha256File(forgedDb), rows: {},
      }));
      assert.throws(() => verifyBackup(forgedDir), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: forgedDir, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy state must not be moved aside');

      const reopened = new Store(env.stateDir);
      try {
        assert.equal(reopened.principal, healthyPrincipal);
        assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n, 1);
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: rejects truncated or invalid daemon-tokens.json in backupState, verifyBackup & restoreState before moving healthy state (#4816198388)', () => {
    const env = makeTempStore();
    try {
      const validHash = 'b'.repeat(64);
      const tokenPath = join(env.stateDir, 'daemon-tokens.json');
      writeFileSync(tokenPath, JSON.stringify({ 'host-1': validHash }), { mode: 0o600 });
      const hubBefore = new DaemonHub({ root: env.stateDir, store: env.store, daemons: { disconnectHost() {} } });
      assert.equal(hubBefore.tokenHashes.size, 1);

      // Take a valid backup first, then build a corrupted-token source state and a corrupted-token backup with matching checksum.
      const goodBackup = join(env.dir, 'good-backup');
      backupState({ state: env.stateDir, out: goodBackup });

      // Corrupt source state with truncated JSON -> backupState must reject!
      const badStateDir = join(env.dir, 'bad-tok-state');
      mkdirSync(badStateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(badStateDir, 'bindings.sqlite'), readFileSync(join(goodBackup, 'bindings.sqlite')));
      writeFileSync(join(badStateDir, 'daemon-tokens.json'), '{"host-1": "trunc', { mode: 0o600 });
      assert.throws(
        () => backupState({ state: badStateDir, out: join(env.dir, 'bad-tok-out') }),
        err => err instanceof StateError && err.code === 'backup-corrupt',
      );

      // Corrupt an existing backup's daemon-tokens.json (truncated AND non-64-hex entry) with updated manifest sha256 -> verify & restore reject!
      env.store.close();
      for (const [label, body] of [['truncated', '{"host-1": "dead'], ['bad-format', JSON.stringify({ 'host-1': { hash: 'not-hex' } })]]) {
        const badBackup = join(env.dir, `bad-backup-${label}`);
        mkdirSync(badBackup, { recursive: true, mode: 0o700 });
        writeFileSync(join(badBackup, 'bindings.sqlite'), readFileSync(join(goodBackup, 'bindings.sqlite')));
        const badTok = join(badBackup, 'daemon-tokens.json');
        writeFileSync(badTok, body, { mode: 0o600 });
        const m = JSON.parse(readFileSync(join(goodBackup, 'manifest.json'), 'utf8'));
        m.daemon_tokens_sha256 = sha256File(badTok);
        writeFileSync(join(badBackup, 'manifest.json'), JSON.stringify(m));

        assert.throws(() => verifyBackup(badBackup), err => err instanceof StateError && err.code === 'backup-corrupt');
        assert.throws(() => restoreState({ from: badBackup, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      }

      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must stay untouched');
      const reopened = new Store(env.stateDir);
      try {
        const hubAfter = new DaemonHub({ root: env.stateDir, store: reopened, daemons: { disconnectHost() {} } });
        assert.equal(hubAfter.tokenHashes.get('host-1'), validHash, 'healthy reverse host token mapping must survive rejected restores');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: completed-receipt SQLite failure throws dispatch-receipt-persist-failed and repairs under original claim after DB recovery & interrupt (#4816198393)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      const daemon = {
        onEvent() {},
        async startAgent(p) { startCalls += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async cancelAgent(run_id) { return { run_id, state: RunState.interrupted }; },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const opKey = `agent_dispatch_op:${env.principal}:op-comp-1`;
      env.store.db.exec(`
        CREATE TRIGGER block_completed_dispatch_op BEFORE INSERT ON deployment
        WHEN NEW.key = '${opKey}' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated sqlite completed write failure'); END;
      `);

      const req = { op_id: 'op-comp-1', environment_id: 'ws-1', session_id: 'sess-c1', backend: AgentBackend.codex, model: 'm-1', prompt: 'go' };
      let persistErr;
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, req),
        err => { persistErr = err; return err?.code === 'dispatch-receipt-persist-failed' && err.remote_started === true && err.receipt_persisted === false && Boolean(err.run_id); },
      );
      assert.equal(startCalls, 1);
      assert.equal(JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey).value).status, 'pending');

      // Retry while DB still blocks completed write -> still throws dispatch-receipt-persist-failed (0 duplicate startAgent).
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, req),
        err => err?.code === 'dispatch-receipt-persist-failed' && err.run_id === persistErr.run_id,
      );
      assert.equal(startCalls, 1);

      // DB recovers, and user interrupts the started run before retrying the same op_id!
      env.store.db.exec('DROP TRIGGER block_completed_dispatch_op');
      const intRes = await coord.controlAgentRun(env.principal, { op_id: 'op-int-1', run_id: persistErr.run_id, command: 'interrupt' });
      assert.equal(intRes.state, RunState.interrupted);

      // Conflicting payload repairs receipt and throws idempotency-key-conflict; original payload replays interrupted run (never dispatch-result-unknown, never duplicate start!).
      await assert.rejects(
        () => coord.dispatchAgentRun(env.principal, { ...req, prompt: 'different' }),
        err => err?.code === 'idempotency-key-conflict',
      );
      assert.equal(JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey).value).status, 'completed');

      const replayed = await coord.dispatchAgentRun(env.principal, req);
      assert.equal(replayed.run_id, persistErr.run_id);
      assert.equal(replayed.state, RunState.interrupted);
      assert.equal(startCalls, 1, 'startAgent must only be called once');
    } finally { env.cleanup(); }
  });

  it('P2: blocks out-of-order same-run model switches across profileForSession and #resolveDaemon so daemon and sessionDefaults stay aligned (#4816198401)', async () => {
    const env = makeTempStore();
    try {
      const daemonSwitches = [];
      const audited = [];
      const auditStore = { audit: (...a) => audited.push(a) };
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async switchModel(args) { daemonSwitches.push(args.model); return { run_id: args.run_id, model: args.model, seq: daemonSwitches.length + 1 }; },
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
      const run = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-ord-1', environment_id: 'ws-1', session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-init',
      });

      // Part A: Request A waits on profileForSession while newer Request B succeeds -> releasing A rejects model-switch-superseded!
      let releaseProfA, enteredProfA;
      const profAEnteredP = new Promise(r => { enteredProfA = r; });
      const profAGate = new Promise(r => { releaseProfA = r; });
      const swAP = switchSessionModel(
        env.principal,
        { session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-A', expected_run_id: run.run_id },
        { coordinator: coord, store: auditStore, sessionDefaults, profileForSession: async () => { enteredProfA(); await profAGate; return undefined; } },
      );
      await profAEnteredP;
      const resB = await switchSessionModel(
        env.principal,
        { session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-B', expected_run_id: run.run_id },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      assert.equal(resB.mode, 'switched');
      releaseProfA();
      await assert.rejects(() => swAP, err => err?.code === 'model-switch-superseded');
      assert.deepEqual(daemonSwitches, ['m-B']);
      assert.equal(coord.get(env.principal, run.run_id).model, 'm-B');
      assert.equal(sessionDefaults.get('sess-ord')?.model, 'm-B');

      // Part B: Request C waits on #resolveDaemon while newer Request D succeeds -> releasing C rejects model-switch-superseded before RPC!
      let releaseResC, enteredResC;
      const resCEnteredP = new Promise(r => { enteredResC = r; });
      const resCGate = new Promise(r => { releaseResC = r; });
      resolveGate = async () => { enteredResC(); await resCGate; };
      const swCP = switchSessionModel(
        env.principal,
        { session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-C' },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      await resCEnteredP;
      const resD = await switchSessionModel(
        env.principal,
        { session_id: 'sess-ord', backend: AgentBackend.codex, model: 'm-D' },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      assert.equal(resD.mode, 'switched');
      releaseResC();
      await assert.rejects(() => swCP, err => err?.code === 'model-switch-superseded');
      assert.deepEqual(daemonSwitches, ['m-B', 'm-D']);
      assert.equal(coord.get(env.principal, run.run_id).model, 'm-D');
      assert.equal(sessionDefaults.get('sess-ord')?.model, 'm-D');
      assert.equal(audited.at(-1)?.[3], 'superseded');
    } finally { env.cleanup(); }
  });

  it('P2: prioritizes activeForSession over newer terminated run for next_turn defaults and reports superseded when default is not saved (#4816198410)', async () => {
    const env = makeTempStore();
    try {
      let switchGate = null;
      const audited = [];
      const auditStore = { audit: (...a) => audited.push(a) };
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async cancelAgent(run_id) { return { run_id, state: RunState.interrupted }; },
        async switchModel() {
          if (switchGate) { const g = switchGate; switchGate = null; await g(); }
          throw new Error('model-switch-next-turn-only: non-interactive');
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const sessionDefaults = new Map();

      // Dispatch A (stays active) and B (terminated), so list().at(-1) === B while activeForSession === A!
      const runA = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-own-a', environment_id: 'ws-1', session_id: 'sess-own', backend: AgentBackend.codex, model: 'm-1',
      });
      const runB = await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-own-b', environment_id: 'ws-1', session_id: 'sess-own', backend: AgentBackend.codex, model: 'm-1',
      });
      await coord.controlAgentRun(env.principal, { op_id: 'op-own-int-b', run_id: runB.run_id, command: 'interrupt' });
      assert.equal(coord.activeForSession(env.principal, 'sess-own')?.id, runA.run_id);

      const resNt = await switchSessionModel(
        env.principal,
        { session_id: 'sess-own', backend: AgentBackend.codex, model: 'm-next' },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      assert.equal(resNt.mode, 'next_turn');
      assert.equal(resNt.saved, true);
      assert.equal(sessionDefaults.get('sess-own')?.model, 'm-next', 'active run A must be able to save next_turn default even though terminated B is newer in list()');
      assert.equal(audited.at(-1)?.[3], 'next_turn');

      // Now if a newer active run C takes over WHILE A's next_turn RPC is in flight -> default is NOT saved and API reports superseded (NOT next_turn)!
      let releaseSw, enteredSw;
      const enteredSwP = new Promise(r => { enteredSw = r; });
      const waitSw = new Promise(r => { releaseSw = r; });
      switchGate = async () => { enteredSw(); await waitSw; };
      const staleNtP = switchSessionModel(
        env.principal,
        { session_id: 'sess-own', backend: AgentBackend.codex, model: 'm-stale' },
        { coordinator: coord, store: auditStore, sessionDefaults },
      );
      await enteredSwP;
      await coord.dispatchAgentRun(env.principal, {
        op_id: 'op-own-c', environment_id: 'ws-1', session_id: 'sess-own', backend: AgentBackend.codex, model: 'm-1',
      });
      releaseSw();
      const staleRes = await staleNtP;
      assert.equal(staleRes.mode, 'superseded');
      assert.equal(staleRes.saved, false);
      assert.equal(sessionDefaults.get('sess-own')?.model, 'm-next', 'unsaved stale next_turn must not clobber existing default');
      assert.equal(audited.at(-1)?.[3], 'superseded');
    } finally { env.cleanup(); }
  });

  it('P2: finishes attached stream, wakes next() and unsubscribes on confirmed interrupted without exited, while preserving completed output replay (#4816198415)', async () => {
    // Part A: confirmed interrupted without exited event -> resolves immediately with aborted and cleans up subscription!
    let unsubCountA = 0, interruptCallsA = 0;
    const adapterA = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-int-no-exit', state: RunState.running }; },
        async controlAgentRun(_p, params) {
          if (params.command === 'attach') return { run: { run_id: params.run_id, state: RunState.running }, events: [], truncated: false };
          interruptCallsA += 1;
          return { run: { run_id: params.run_id, state: RunState.interrupted }, state: RunState.interrupted, interrupted: true };
        },
        subscribe() { return () => { unsubCountA += 1; }; },
        get(_p, run_id) { return { run_id, state: RunState.interrupted }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });
    const acA = new AbortController();
    const iterA = adapterA.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 's-int-a', messages: [{ role: 'user', content: 'hi' }], signal: acA.signal });
    const nextAP = iterA.next();
    await new Promise(r => setImmediate(r));
    acA.abort();
    const resA = await nextAP;
    assert.equal(resA.done, false);
    assert.equal(resA.value.type, 'finish');
    assert.equal(resA.value.reason.kind, 'aborted');
    const tailA = await iterA.next();
    assert.equal(tailA.done, true);
    assert.equal(interruptCallsA, 1);
    assert.equal(unsubCountA, 1, 'subscription must be cleaned up when confirmed interrupted completes stream');

    // Part B: completed race while already attached -> does NOT emit false aborted, delivers remaining output + stop finish!
    let listenerB = null, unsubCountB = 0;
    const adapterB = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-comp-race', state: RunState.running }; },
        async controlAgentRun(_p, params) {
          if (params.command === 'attach') return { run: { run_id: params.run_id, state: RunState.running }, events: [], truncated: false };
          return { run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 }, state: RunState.completed, interrupted: false };
        },
        subscribe(_id, fn) { listenerB = fn; return () => { unsubCountB += 1; }; },
        get(_p, run_id) { return { run_id, state: RunState.completed, exit_code: 0 }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });
    const acB = new AbortController();
    const chunksB = [];
    const doneB = (async () => {
      for await (const c of adapterB.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 's-int-b', messages: [{ role: 'user', content: 'hi' }], signal: acB.signal })) chunksB.push(c);
    })();
    await new Promise(r => setImmediate(r));
    acB.abort();
    await new Promise(r => setImmediate(r));
    assert.equal(chunksB.length, 0, 'completed interrupt race must wait for remaining output instead of emitting false aborted');
    listenerB({ run_id: 'run-comp-race', seq: 1, kind: 'assistant_delta', data: { delta: 'completed-answer' } });
    listenerB({ run_id: 'run-comp-race', seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
    await doneB;
    assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'completed-answer');
    assert.equal(chunksB.at(-1)?.type, 'finish');
    assert.equal(chunksB.at(-1)?.reason.kind, 'stop');
    assert.equal(unsubCountB, 1);
  });
});
