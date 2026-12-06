// Contract tests for PR #3 review #6211086750 (v21, 6 P2 findings):
// - #4817094525: backupState/verifyBackup/restoreState accept intact origin/main legacy-incompatible profiles (e.g. codex+sse MCP)
//                with explicit incompatible_profiles warning+migration hint while runtime assign/sync/check still reject activation
// - #4817094529: replaying old Codex A after Claude B never clears Claude B's persisted cursor or resurrects Codex A
// - #4817094531: backend switch persists active backend across restart so Claude B invalidates Codex A consistently
// - #4817094534: first scoped cursor write compares against & atomically migrates same-env legacy cursor (order_seq 20 beats 10)
// - #4817094538: recoverable out-of-order live seq3 during non-truncated initial attach seq1 finishes stop (123), NOT REPLAY_INCOMPLETE
// - #4817094541: pre-ACK execution evidence + ACK loss + SQLite write failure preserves dispatch-receipt-persist-failed (remote_started:true)
//                and cold-start restart repairs pending claim upon execution evidence while protecting in-flight/unconfirmed startups
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, HostState, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { canonical, digestOf } from '../profiles/schema.mjs';
import { DaemonDeployer } from '../hosts/daemon-deployer.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v21-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  return { dir, stateDir, store, principal: store.principal, cleanup: () => { try { store.close(); } catch (e) { void e; } rmSync(dir, { recursive: true, force: true }); } };
}

function makeBridge(store, principal, daemon, resolveSessionEnv = async () => ({ environment_id: 'ws-1' })) {
  const coordinator = new AgentRunCoordinator({ store, resolveEnv: async (_p, envId) => ({ daemon, workdir: `/srv/${envId}` }) });
  return { coordinator, bridge: new DshLlmBridgeAdapter({ coordinator, principal, resolveSessionEnv }) };
}

async function drain(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return chunks;
}

const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');

describe('Legacy backup compat, persistent active backend, legacy cursor migration, reorder & pending repair v21 (#6211086750)', () => {
  it('P2: intact origin/main codex+sse MCP profile succeeds backup/verify/restore with incompatibility report while runtime activation refuses until migrated (#4817094525)', async () => {
    const env = makeTempStore();
    try {
      const legacyContent = canonical({
        backends: {},
        mcp_servers: {
          legacy_sse: { transport: 'sse', url: 'https://mcp.example.com/sse', backends: ['codex'] },
        },
      });
      const legacyJson = JSON.stringify(legacyContent);
      const legacyDigest = digestOf(legacyContent);
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-legacy-sse',?,'legacy-sse',?,?,'ready','t','t')`,
      ).run(env.principal, legacyJson, legacyDigest);
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,created_at,updated_at)
         VALUES('h-1',?,'box1','ssh','box1',?,'t','t')`,
      ).run(env.principal, HostState.ready);
      env.store.close();

      // 1. backupState, verifyBackup & restoreState MUST NOT misreport intact legacy profile as backup-corrupt!
      const snap = join(env.dir, 'legacy-sse-backup');
      const mf = backupState({ state: env.stateDir, out: snap });
      assert.equal(mf.rows.environment_profiles, 1);
      assert.equal(mf.incompatible_profiles?.length, 1);
      assert.equal(mf.incompatible_profiles[0].code, 'incompatible-backend-protocol');
      assert.match(mf.incompatible_profiles[0].migration, /profile\.apply|profile\.update/);

      const verified = verifyBackup(snap);
      assert.equal(verified.rows.environment_profiles, 1);
      assert.equal(verified.incompatible_profiles.length, 1);
      assert.equal(verified.incompatible_profiles[0].code, 'incompatible-backend-protocol');

      const restored = restoreState({ from: snap, state: env.stateDir });
      assert.equal(restored.incompatible_profiles?.length, 1);

      // 2. Runtime activation MUST remain strict (assign, check, syncHostProfile & backendEnv refuse until migrated)!
      const reopened = new Store(env.stateDir);
      try {
        const profiles = new ProfileService({ store: reopened, credentials: () => undefined });
        const chk = await profiles.check(reopened.principal, 'p-legacy-sse');
        assert.equal(chk.ready, false);
        assert.equal(chk.compatible, false);
        assert.equal(chk.compatibility_error?.code, 'incompatible-backend-protocol');

        await assert.rejects(
          () => profiles.assign(reopened.principal, 'h-1', 'p-legacy-sse'),
          err => err instanceof StudioError && err.code === 'incompatible-backend-protocol',
        );

        // Even if host_profiles already pointed to the legacy profile before upgrade, refreshAll does not crash startup
        // while backendEnv & DaemonDeployer.syncHostProfile refuse to activate it!
        reopened.db.prepare("INSERT INTO host_profiles(host_id,profile_id,assigned_at) VALUES('h-1','p-legacy-sse','t')").run();
        await profiles.refreshAll();
        assert.throws(() => profiles.backendEnv('h-1', 'codex'), err => err instanceof StudioError && err.code === 'incompatible-backend-protocol');

        const deployer = new DaemonDeployer({ store: reopened, profiles, binaryDir: env.dir });
        let syncedCalls = 0;
        deployer.clients.set('h-1', { syncProfile: async () => { syncedCalls += 1; return { ok: true }; }, close() {} });
        await assert.rejects(
          () => deployer.syncHostProfile('h-1'),
          err => err instanceof StudioError && err.code === 'incompatible-backend-protocol',
        );
        assert.equal(syncedCalls, 0);

        // 3. Migrating via ProfileService.update (transport: 'http') makes check, assign & syncHostProfile succeed!
        profiles.update(reopened.principal, 'p-legacy-sse', {
          content: { backends: {}, mcp_servers: { legacy_sse: { transport: 'http', url: 'https://mcp.example.com/mcp', backends: ['codex'] } } },
        });
        assert.equal((await profiles.check(reopened.principal, 'p-legacy-sse')).ready, true);
        await profiles.assign(reopened.principal, 'h-1', 'p-legacy-sse');
        const synced = await deployer.syncHostProfile('h-1');
        assert.equal(synced.synced, true);
        assert.equal(syncedCalls, 1);
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: replaying old Codex A never wipes Claude B cursor, AND backend switch persists across restart (#4817094529, #4817094531)', async () => {
    const env = makeTempStore();
    try {
      const starts = [];
      const history = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          starts.push({ backend: p.backend, prompt: p.prompt, native: p.native_session_id ?? null });
          const nativeId = `native-${p.backend}-${starts.length}`;
          history.set(p.run_id, {
            run_id: p.run_id, state: RunState.completed, exit_code: 0, last_seq: 3, native_session_id: nativeId,
            events: [
              { run_id: p.run_id, seq: 1, kind: 'native_session', data: { session_id: nativeId } },
              { run_id: p.run_id, seq: 2, kind: 'assistant_delta', data: { delta: `ok-${p.prompt}` } },
              { run_id: p.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          });
          return { run_id: p.run_id, backend: p.backend, model: p.model, native_session_id: nativeId };
        },
        async attachAgent(run_id) { return history.get(run_id); },
      };

      // Part A (#4817094529): Codex A -> Claude B -> replay Codex A -> Claude C keeps native-B!
      const { bridge } = makeBridge(env.store, env.principal, daemon);
      const reqA = { provider: 'studio:codex', model: 'm', sessionId: 'sess-replay', messages: [{ id: 'msg-A', role: 'user', content: 'A' }] };
      const reqB = { provider: 'studio:claude-code', model: 'm', sessionId: 'sess-replay', messages: [{ id: 'msg-B', role: 'user', content: 'B' }] };
      const reqC = { provider: 'studio:claude-code', model: 'm', sessionId: 'sess-replay', messages: [{ id: 'msg-C', role: 'user', content: 'C' }] };
      assert.equal(textOf(await drain(bridge.stream(reqA))), 'ok-A');
      assert.equal(textOf(await drain(bridge.stream(reqB))), 'ok-B');
      assert.equal(starts.length, 2);

      // Replay old Codex A (same msg-A -> attach only, zero new start)
      assert.equal(textOf(await drain(bridge.stream(reqA))), 'ok-A');
      assert.equal(starts.length, 2, 'replaying msg-A must attach without starting a new run');

      // Next Claude C MUST still carry native-claude-code-2!
      assert.equal(textOf(await drain(bridge.stream(reqC))), 'ok-C');
      assert.equal(starts.length, 3);
      assert.equal(starts[2].backend, AgentBackend.claudeCode);
      assert.equal(starts[2].native, 'native-claude-code-2', 'replaying old Codex A must not clear Claude B cursor');

      // Also switching back to Codex D must NOT resurrect native-codex-1 from Codex A replay!
      const reqD = { provider: 'studio:codex', model: 'm', sessionId: 'sess-replay', messages: [{ id: 'msg-D', role: 'user', content: 'D' }] };
      assert.equal(textOf(await drain(bridge.stream(reqD))), 'ok-D');
      assert.equal(starts[3].native, null, 'replaying old Codex A must not resurrect stale native-codex-1');

      // Part B (#4817094531): Codex A -> RESTART -> Claude B -> Codex C must NOT carry native-A!
      const { bridge: b1 } = makeBridge(env.store, env.principal, daemon);
      assert.equal(textOf(await drain(b1.stream({
        provider: 'studio:codex', model: 'm', sessionId: 'sess-restart', messages: [{ id: 'r-A', role: 'user', content: 'rA' }],
      }))), 'ok-rA');
      env.store.close();

      const reopened = new Store(env.stateDir);
      try {
        const { bridge: b2 } = makeBridge(reopened, env.principal, daemon);
        assert.equal(textOf(await drain(b2.stream({
          provider: 'studio:claude-code', model: 'm', sessionId: 'sess-restart', messages: [{ id: 'r-B', role: 'user', content: 'rB' }],
        }))), 'ok-rB');
        assert.equal(textOf(await drain(b2.stream({
          provider: 'studio:codex', model: 'm', sessionId: 'sess-restart', messages: [{ id: 'r-C', role: 'user', content: 'rC' }],
        }))), 'ok-rC');
        assert.equal(starts.at(-1).backend, AgentBackend.codex);
        assert.equal(starts.at(-1).native, null, 'Claude B after restart must invalidate prior Codex A cursor');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: first scoped cursor write compares against & migrates legacy same-env cursor so older A(10) cannot regress legacy B(20) (#4817094534)', async () => {
    const env = makeTempStore();
    try {
      // Seed upgraded DB with legacy unscoped cursor for ws-1 at order_seq=20 (run-B).
      const legacyKey = `agent_bridge_native_cursor:${env.principal}:sess-mig:codex`;
      env.store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
        legacyKey,
        JSON.stringify({ native_session_id: 'native-B', order_seq: 20, run_id: 'run-B', environment_id: 'ws-1' }),
      );
      const { bridge } = makeBridge(env.store, env.principal, { onEvent() {} });

      // 1. New version reads legacy B first.
      assert.equal(bridge.cursors.readContinuation('sess-mig', AgentBackend.codex, { environment_id: 'ws-1' }), 'native-B');
      // 2. Older replay A (order_seq=10) attempts first scoped write on ws-1 -> MUST NOT regress from B to A!
      bridge.cursors.record('sess-mig', AgentBackend.codex, 'native-A', 10, 'run-A', 'ws-1');
      assert.equal(bridge.cursors.readContinuation('sess-mig', AgentBackend.codex, { environment_id: 'ws-1' }), 'native-B');
      env.store.close();

      // 3. Reopen SQLite -> scoped key holds migrated native-B, NOT native-A!
      const reopened = new Store(env.stateDir);
      try {
        const { bridge: b2 } = makeBridge(reopened, env.principal, { onEvent() {} });
        assert.equal(b2.cursors.readContinuation('sess-mig', AgentBackend.codex, { environment_id: 'ws-1' }), 'native-B');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: non-truncated initial attach seq=1 with concurrent live seq=3 followed by seq=2 and exit=4 finishes stop (123) (#4817094538)', async () => {
    let liveCb = null;
    const coord = {
      subscribe(_runId, fn) { liveCb = fn; return () => { liveCb = null; }; },
      get() { return { run_id: 'run-ooo', state: RunState.completed, last_seq: 4 }; },
      async dispatchAgentRun() { return { run_id: 'run-ooo', state: RunState.running, last_seq: 0 }; },
      async controlAgentRun(_p, { command }) {
        assert.equal(command, 'attach');
        // Concurrent live seq=3 arrives before initial attach resolves with seq=1, truncated=false!
        liveCb({ run_id: 'run-ooo', seq: 3, kind: 'assistant_delta', data: { delta: '3' } });
        queueMicrotask(() => {
          liveCb?.({ run_id: 'run-ooo', seq: 2, kind: 'assistant_delta', data: { delta: '2' } });
          liveCb?.({ run_id: 'run-ooo', seq: 4, kind: 'exited', data: { exit_code: 0, state: RunState.completed } });
        });
        return {
          run: { run_id: 'run-ooo', state: RunState.running, last_seq: 1 },
          truncated: false,
          events: [{ run_id: 'run-ooo', seq: 1, kind: 'assistant_delta', data: { delta: '1' } }],
        };
      },
    };
    const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: 'p', resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
    const chunks = await drain(bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 's-ooo', messages: [{ id: 'm1', role: 'user', content: 'go' }] }));
    assert.equal(textOf(chunks), '123', 'must emit contiguous text 123 in strict order');
    assert.equal(chunks.at(-1)?.reason.kind, 'stop', 'recoverable out-of-order live seq must NOT finish as REPLAY_INCOMPLETE');
  });

  it('P2: pre-ACK execution + ACK loss + SQLite persist failure preserves dispatch-receipt-persist-failed and restart repairs pending claim (#4817094541)', async () => {
    const env = makeTempStore();
    try {
      const listeners = new Set();
      let starts = 0;
      const daemon = {
        onEvent(fn) { listeners.add(fn); },
        async startAgent(p) {
          starts += 1;
          for (const fn of listeners) {
            fn({ run_id: p.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'observed-body' } });
            fn({ run_id: p.run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'run-boom', state: RunState.failed } });
          }
          throw new StudioError('daemon-disconnected', 'ACK lost after execution');
        },
        async attachAgent(run_id) {
          return {
            run_id, state: RunState.failed, exit_code: 1, error: 'run-boom', last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'observed-body' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 1, error: 'run-boom', state: RunState.failed } },
            ],
          };
        },
      };

      const opKey = `agent_dispatch_op:${env.principal}:op-ack-persist-fail`;
      env.store.db.exec(`
        CREATE TRIGGER block_completed_once BEFORE INSERT ON deployment
        WHEN NEW.key = '${opKey}' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated sqlite busy'); END;
      `);

      const coord1 = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const req = { op_id: 'op-ack-persist-fail', environment_id: 'ws-1', session_id: 's-pf', backend: AgentBackend.codex, model: 'm', prompt: 'p' };
      let firstErr;
      await assert.rejects(
        () => coord1.dispatchAgentRun(env.principal, req),
        err => { firstErr = err; return err?.code === 'dispatch-receipt-persist-failed' && err.remote_started === true && err.receipt_persisted === false && Boolean(err.run_id); },
        'must preserve explicit dispatch-receipt-persist-failed with remote_started:true instead of swallowing it',
      );
      assert.equal(starts, 1);

      // Clear SQLite fault AND rebuild fresh coordinator (cold restart) -> 1st retry repairs pending -> completed & returns failed!
      env.store.db.exec('DROP TRIGGER block_completed_once');
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const coord2 = new AgentRunCoordinator({ store: reopened, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
        const recovered = await coord2.dispatchAgentRun(env.principal, req);
        assert.equal(starts, 1, 'must NEVER start duplicate run');
        assert.equal(recovered.run_id, firstErr.run_id);
        assert.equal(recovered.state, RunState.failed, '1st cold-start retry must return real failed state');
        const opRow = JSON.parse(reopened.db.prepare('SELECT value FROM deployment WHERE key=?').get(opKey).value);
        assert.equal(opRow.status, 'completed', 'cold-start execution evidence must repair stuck pending op to completed');

        // Contrast: still-starting empty reservation under pending MUST stay pending (never falsely promoted)!
        const startingDaemon = {
          onEvent() {},
          async startAgent() { throw new StudioError('daemon-disconnected', 'lost'); },
          async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 0, events: [] }; },
        };
        const pendingOpKey = `agent_dispatch_op:${env.principal}:op-still-starting`;
        reopened.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
          pendingOpKey,
          JSON.stringify({ op_id: 'op-still-starting', claim_id: 'c1', principal_id: env.principal, fp: `hmac-sha256:${'0'.repeat(64)}`, run_id: 'run-still-starting', environment_id: 'ws-1', status: 'pending' }),
        );
        reopened.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
          'agent_run_binding:run-still-starting',
          JSON.stringify({ run_id: 'run-still-starting', op_id: 'op-still-starting', principal_id: env.principal, environment_id: 'ws-1', session_id: 's-st', backend: AgentBackend.codex, dispatch_seq: 99, evicted: false }),
        );
        const coord3 = new AgentRunCoordinator({ store: reopened, resolveEnv: async () => ({ daemon: startingDaemon, workdir: '/srv/ws-1' }) });
        await coord3.reconcileEnvironment('ws-1', { ...startingDaemon, attachActiveRuns: async () => [] });
        const stillRow = JSON.parse(reopened.db.prepare('SELECT value FROM deployment WHERE key=?').get(pendingOpKey).value);
        assert.equal(stillRow.status, 'pending', 'empty starting reservation must keep pending claim untouched');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });
});
