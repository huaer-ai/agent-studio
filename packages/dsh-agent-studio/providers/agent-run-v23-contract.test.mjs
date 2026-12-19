// Contract tests for PR #3 review #6211265239 (v23, 1 P1 + 3 P2 findings):
// - #4817254000 (P1): incompatible bound profile rejects NEW dispatchAgentRun while existing runs can still be attached & canceled via controlAgentRun
// - #4817254006 (P2): pendingActiveWrites checks mem/queued order before replacing so old Codex(1) replay during DB outage never overwrites Claude(2)
// - #4817254013 (P2): normalizeModelConfig validates models array/entries AND listCatalogModelsForBackend skips malformed legacy profiles without breaking catalog
// - #4817254016 (P2): validateStoredProfileShape checks real field backend_bindings (rejects [] / non-object entries / unknown model_config keys) before restore moves target state
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, CURRENT_SCHEMA_VERSION, HostState, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { canonical, digestOf } from '../profiles/schema.mjs';
import { createCoordinatorEnvResolver, listCatalogModelsForBackend } from '../cli/plugin-helpers.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v23-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  return { dir, stateDir, store, principal: store.principal, cleanup: () => { try { store.close(); } catch (e) { void e; } rmSync(dir, { recursive: true, force: true }); } };
}

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

async function drain(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return chunks;
}

describe('Control vs dispatch guard, active-backend queue order, model catalog & backend_bindings v23 (#6211265239)', () => {
  it('P1: incompatible bound Codex SSE profile rejects new dispatchAgentRun while attach & interrupt on existing run succeed (#4817254000)', async () => {
    const env = makeTempStore();
    try {
      const legacy = canonical({
        backends: {},
        mcp_servers: { old_sse: { transport: 'sse', url: 'https://mcp.example/sse', backends: ['codex'] } },
      });
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-old-ctrl',?,'legacy-ctrl',?,?,'ready','t','t')`,
      ).run(env.principal, JSON.stringify(legacy), digestOf(legacy));
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,generation,created_at,updated_at)
         VALUES('h-ctrl',?,'ctrl-box','ssh','ctrl-box',?,1,'t','t')`,
      ).run(env.principal, HostState.ready);
      env.store.db.prepare("INSERT INTO host_profiles(host_id,profile_id,assigned_at) VALUES('h-ctrl','p-old-ctrl','t')").run();

      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      await profiles.refreshAll();

      let startCalls = 0, attachCalls = 0, cancelCalls = 0;
      const fakeDaemon = {
        onEvent() {},
        async startAgent(p) { startCalls += 1; return { run_id: p.run_id, backend: p.backend, model: p.model }; },
        async attachAgent(run_id) { attachCalls += 1; return { run_id, state: RunState.running, last_seq: 1, events: [{ run_id, seq: 1, kind: 'started', data: {} }] }; },
        async attachActiveRuns() { return []; },
        async cancelAgent(run_id) { cancelCalls += 1; return { run_id, state: RunState.interrupted }; },
      };
      const fakeWorkspaces = {
        get(principal, id) {
          assert.equal(principal, env.principal);
          return { workspace_id: id, host_id: 'h-ctrl', kind: 'host', remote_root: '/srv/app' };
        },
      };
      const coordinator = new AgentRunCoordinator({
        store: env.store,
        resolveEnv: createCoordinatorEnvResolver({
          workspaces: fakeWorkspaces,
          daemons: { getClient: () => fakeDaemon, ensureConnected: async () => fakeDaemon },
          profiles,
        }),
      });

      // Seed an already-active run (started before upgrade) via reconcileEnvironment!
      env.store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
        'agent_run_binding:run-existing-1',
        JSON.stringify({ run_id: 'run-existing-1', op_id: 'op-ex-1', principal_id: env.principal, environment_id: 'ws-ctrl', session_id: 's-ctrl', backend: AgentBackend.codex, dispatch_seq: 1, evicted: false }),
      );
      await coordinator.reconcileEnvironment('ws-ctrl', fakeDaemon);
      assert.equal(coordinator.get(env.principal, 'run-existing-1').state, RunState.running);

      // 1. NEW dispatchAgentRun MUST be rejected with incompatible-backend-protocol (even without explicit model)!
      await assert.rejects(
        () => coordinator.dispatchAgentRun(env.principal, {
          op_id: 'op-new-blocked', environment_id: 'ws-ctrl', session_id: 's-ctrl', backend: AgentBackend.codex, prompt: 'new task',
        }),
        err => err instanceof StudioError && err.code === 'incompatible-backend-protocol',
      );
      assert.equal(startCalls, 0, 'new dispatch must never call daemon.startAgent on incompatible profile');

      // 2. Observing (attach) AND canceling (interrupt) the existing run MUST succeed and reach daemon!
      const att = await coordinator.controlAgentRun(env.principal, { op_id: 'op-att-1', run_id: 'run-existing-1', command: 'attach', last_seq: 0 });
      assert.equal(att.run.state, RunState.running);
      assert.ok(attachCalls >= 2);
      const canceled = await coordinator.controlAgentRun(env.principal, { op_id: 'op-int-1', run_id: 'run-existing-1', command: 'interrupt' });
      assert.equal(cancelCalls, 1, 'interrupt request MUST reach daemon');
      assert.equal(canceled.interrupted, true);
      assert.equal(canceled.state, RunState.interrupted);
    } finally { env.cleanup(); }
  });

  it('P2: old Codex(1) replay during active-backend SQLite fault window never overwrites queued Claude(2) switch (#4817254006)', async () => {
    const env = makeTempStore();
    try {
      const starts = [];
      const history = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          starts.push({ backend: p.backend, prompt: p.prompt, native: p.native_session_id ?? null });
          const nativeId = `native-${starts.length}`;
          history.set(p.run_id, {
            run_id: p.run_id, state: RunState.completed, exit_code: 0, last_seq: 3, native_session_id: nativeId,
            events: [
              { run_id: p.run_id, seq: 1, kind: 'native_session', data: { session_id: nativeId } },
              { run_id: p.run_id, seq: 2, kind: 'assistant_delta', data: { delta: p.prompt } },
              { run_id: p.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          });
          return { run_id: p.run_id, backend: p.backend, model: p.model, native_session_id: nativeId };
        },
        async attachAgent(run_id) { return history.get(run_id); },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      // 1. Codex A (seq 1) completes -> persists native-1.
      const reqA = { provider: 'studio:codex', model: 'm', sessionId: 's-q', messages: [{ id: 'q-A', role: 'user', content: 'A' }] };
      const reqB = { provider: 'studio:claude-code', model: 'm', sessionId: 's-q', messages: [{ id: 'q-B', role: 'user', content: 'B' }] };
      await drain(bridge.stream(reqA));

      // 2. Inject SQLite fault ONLY on agent_bridge_active_backend writes.
      const actKey = `agent_bridge_active_backend:${env.principal}:s-q`;
      env.store.db.exec(`
        CREATE TRIGGER block_active_backend BEFORE INSERT ON deployment
        WHEN NEW.key = '${actKey}'
        BEGIN SELECT RAISE(ABORT, 'active backend write failed'); END;
      `);

      // 3. Claude B (seq 2) completes during outage, then old Codex A (seq 1) is replayed STILL during outage!
      await drain(bridge.stream(reqB));
      await drain(bridge.stream(reqA));
      assert.equal(starts.length, 2, 'replay of q-A must attach without starting a new run');

      // 4. Clear fault and trigger flush -> DB must persist Claude/2 and delete native-1 (NEVER revert to Codex/1)!
      env.store.db.exec('DROP TRIGGER block_active_backend');
      assert.equal(bridge.cursors.readContinuation('s-q', AgentBackend.codex, { environment_id: 'ws-1' }), undefined, 'stale native-1 must be invalidated');
      assert.equal(bridge.cursors.readContinuation('s-q', AgentBackend.claudeCode, { environment_id: 'ws-1' }), 'native-2');

      const actRow = JSON.parse(env.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(actKey).value);
      assert.equal(actRow.backend, AgentBackend.claudeCode);
      assert.equal(actRow.order_seq, 2);

      // Reopen SQLite to confirm persistence!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const c2 = new AgentRunCoordinator({ store: reopened, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
        const b2 = new DshLlmBridgeAdapter({ coordinator: c2, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
        assert.equal(b2.cursors.readContinuation('s-q', AgentBackend.codex, { environment_id: 'ws-1' }), undefined);
        assert.equal(b2.cursors.readContinuation('s-q', AgentBackend.claudeCode, { environment_id: 'ws-1' }), 'native-2');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: normalizeModelConfig rejects non-array models AND listCatalogModelsForBackend survives malformed legacy profiles (#4817254013)', () => {
    const env = makeTempStore();
    try {
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      // 1. ProfileService.create MUST reject models:{} and empty/non-string entries!
      assert.throws(
        () => profiles.create(env.principal, {
          name: 'bad-models-obj',
          content: { backends: {}, model_config: { providers: { p1: { api: 'openai-responses', baseURL: 'https://api.example/v1', models: {} } } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );
      assert.throws(
        () => profiles.create(env.principal, {
          name: 'bad-models-entry',
          content: { backends: {}, model_config: { providers: { p1: { api: 'openai-responses', baseURL: 'https://api.example/v1', models: [{ id: '' }] } } } },
        }),
        err => err instanceof StudioError && err.code === 'invalid-profile',
      );

      // 2. Create one healthy profile + inject one legacy unbound bad profile (models: {}) directly in SQLite!
      profiles.create(env.principal, {
        name: 'healthy',
        content: {
          backends: {},
          model_config: { providers: { good: { api: 'openai-responses', baseURL: 'https://api.example/v1', models: [{ id: 'gpt-5', contextWindow: 128000 }] } } },
        },
      });
      const legacyBad = canonical({
        backends: {},
        model_config: { providers: { broken: { api: 'openai-responses', baseURL: 'https://bad.example/v1', models: {} } } },
      });
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-legacy-bad-models',?,'legacy-bad-models',?,?,'ready','t','t')`,
      ).run(env.principal, JSON.stringify(legacyBad), digestOf(legacyBad));

      // 3. listCatalogModelsForBackend MUST NOT throw and MUST still return healthy models!
      const listed = listCatalogModelsForBackend(profiles, env.principal, AgentBackend.codex);
      assert.deepEqual(listed.map(m => m.id), ['good/gpt-5']);
    } finally { env.cleanup(); }
  });

  it('P2: model_config.backend_bindings:[] is rejected as backup-corrupt before restoreState moves healthy target state (#4817254016)', () => {
    const env = makeTempStore();
    try {
      // Seed healthy target state first.
      const healthyProfiles = new ProfileService({ store: env.store, credentials: () => undefined });
      healthyProfiles.create(env.principal, { name: 'ok', content: { backends: {} } });
      env.store.close();

      // Build bad state with valid canonical digest for model_config:{providers:{}, backend_bindings:[]}.
      const badCases = [
        ['arr', { backends: {}, model_config: { providers: {}, backend_bindings: [] } }],
        ['null-entry', { backends: {}, model_config: { providers: {}, backend_bindings: { codex: null } } }],
        ['unknown-key', { backends: {}, model_config: { providers: {}, bindings: {} } }],
      ];
      for (const [label, raw] of badCases) {
        const badDir = join(env.dir, `bad-${label}-state`);
        const badStore = new Store(badDir);
        const c = canonical(raw);
        badStore.db.prepare(
          `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
           VALUES('p-bad',?,'bad',?,?,'ready','t','t')`,
        ).run(badStore.principal, JSON.stringify(c), digestOf(c));
        badStore.close();

        assert.throws(() => backupState({ state: badDir, out: join(env.dir, `bad-${label}-out`) }), err => err instanceof StateError && err.code === 'backup-corrupt', `${label} backupState must fail backup-corrupt`);

        const forged = join(env.dir, `forged-${label}`);
        mkdirSync(forged, { recursive: true, mode: 0o700 });
        const forgedDb = join(forged, 'bindings.sqlite');
        writeFileSync(forgedDb, readFileSync(join(badDir, 'bindings.sqlite')));
        writeFileSync(join(forged, 'manifest.json'), JSON.stringify({
          format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
          schema_version: CURRENT_SCHEMA_VERSION, database: 'bindings.sqlite', sha256: sha256File(forgedDb), rows: { environment_profiles: 1 },
        }));
        assert.throws(() => verifyBackup(forged), err => err instanceof StateError && err.code === 'backup-corrupt', `${label} verifyBackup must fail backup-corrupt`);
        assert.throws(() => restoreState({ from: forged, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt', `${label} restoreState must fail backup-corrupt`);
      }
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must never be moved aside on corrupt restore');
    } finally { env.cleanup(); }
  });
});
