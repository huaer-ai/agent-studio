// Contract tests for PR #3 review #6211180659 (v22, 4 P2 findings):
// - #4817175955: WorkspaceProvider.create(kind:'sandbox') rejects host bound to legacy-incompatible profile BEFORE DB insert or daemon.createSandbox, while get/export still work for migration
// - #4817175958: {backends:{},model_config:{providers:{route:null}}} is rejected as backup-corrupt AND ProfileService.check never throws TypeError across all verify-allowed & malformed legacy profiles
// - #4817175962: transient SQLite write failure on Turn B's cursor keeps native-b in memory & flushes on next op so Turn C never silently reverts to native-a
// - #4817175968: binary case-sensitive SQLite cursor prefix matching ensures switching session "Case" never deletes session "case"'s cursors
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBackend, CURRENT_SCHEMA_VERSION, EnvironmentKind, HostState, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { canonical, digestOf } from '../profiles/schema.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { SessionRouter } from '../router/session-router.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v22-'));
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

describe('Execution profile guard, safe check, cursor persist retry & binary prefix v22 (#6211180659)', () => {
  it('P2: WorkspaceProvider.create refuses legacy-incompatible bound profile BEFORE creating DB row or calling daemon.createSandbox while get/export remain usable (#4817175955)', async () => {
    const env = makeTempStore();
    try {
      const legacy = canonical({
        backends: {},
        mcp_servers: { old_sse: { transport: 'sse', url: 'https://mcp.example/sse', backends: ['codex'] } },
        sandbox_spec: { image: 'registry.example.com/legacy-sandbox:1' },
      });
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-old-sbx',?,'legacy-sbx',?,?,'ready','t','t')`,
      ).run(env.principal, JSON.stringify(legacy), digestOf(legacy));
      env.store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,state,docker_ready,generation,created_at,updated_at)
         VALUES('h-sbx',?,'sbx-box','ssh','sbx-box',?,1,1,'t','t')`,
      ).run(env.principal, HostState.ready);
      env.store.db.prepare("INSERT INTO host_profiles(host_id,profile_id,assigned_at) VALUES('h-sbx','p-old-sbx','t')").run();

      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      await profiles.refreshAll();
      assert.equal((await profiles.check(env.principal, 'p-old-sbx')).ready, false);

      let createSandboxCalls = 0;
      const fakeDaemon = {
        async createSandbox(payload) { createSandboxCalls += 1; return { container_id: `ctr-${createSandboxCalls}`, image: payload.image }; },
        async inspectSandbox() { return { exists: true, running: true }; },
        async attachActiveRuns() { return []; },
        close() {},
      };
      const fakeHosts = {
        environments: new Map(),
        onEvent() { return () => {}; },
        get(_p, hid) { return { host_id: hid, name: 'sbx-box', state: HostState.ready, docker_ready: true, generation: 1 }; },
        async openEnvironment(_p, { host_id, key }) {
          const envObj = {
            key, generation: 1, isolation: 'docker-sandbox',
            fs: { resolve: async () => '/workspace', stat: async () => ({ type: 'directory' }) },
            subprocess: {}, sandbox: {}, search: { warm() {}, wrap: fn => fn }, executables: {}, node: {},
            lost: new Promise(() => {}), close: async () => {},
          };
          fakeHosts.environments.set(key, envObj);
          return envObj;
        },
      };
      const router = new SessionRouter();
      const wsProvider = new WorkspaceProvider({
        store: env.store, hosts: fakeHosts, router, profiles,
        daemons: { getClient: () => fakeDaemon, ensureConnected: async () => fakeDaemon },
        registry: { create: async () => ({ id: 'dsh-ws-1' }), delete: async () => {} },
        anchorsRoot: join(env.dir, 'anchors'),
      });

      // 1. Creating a sandbox on a host bound to an incompatible legacy profile MUST fail BEFORE DB insert or daemon call!
      await assert.rejects(
        () => wsProvider.create(env.principal, { host_id: 'h-sbx', root: '/srv/app', name: 'app', kind: EnvironmentKind.sandbox }),
        err => err instanceof StudioError && err.code === 'incompatible-backend-protocol',
      );
      assert.equal(createSandboxCalls, 0, 'daemon.createSandbox must never be called for an incompatible bound profile');
      assert.equal(env.store.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 0, 'no creating workspace row may be inserted');

      // 2. get() and exportDocument() MUST still succeed so the owner can inspect and migrate the profile!
      assert.equal(profiles.get(env.principal, 'p-old-sbx').content.sandbox_spec.image, 'registry.example.com/legacy-sandbox:1');
      const exported = profiles.exportDocument(env.principal, { profile_ids: ['p-old-sbx'] });
      assert.equal(exported.profiles.length, 1);
      assert.equal(exported.profiles[0].content.mcp_servers.old_sse.transport, 'sse');

      // 3. Migrating the profile via update() unblocks WorkspaceProvider.create(kind:'sandbox')!
      profiles.update(env.principal, 'p-old-sbx', {
        content: {
          backends: {},
          mcp_servers: { old_sse: { transport: 'http', url: 'https://mcp.example/mcp', backends: ['codex'] } },
          sandbox_spec: { image: 'registry.example.com/legacy-sandbox:1' },
        },
      });
      const created = await wsProvider.create(env.principal, { host_id: 'h-sbx', root: '/srv/app', name: 'app', kind: EnvironmentKind.sandbox });
      assert.equal(createSandboxCalls, 1);
      assert.equal(created.container_id, 'ctr-1');
    } finally { env.cleanup(); }
  });

  it('P2: invalid nested model_config.providers:{route:null} is rejected as backup-corrupt AND ProfileService.check never throws TypeError (#4817175958)', async () => {
    const env = makeTempStore();
    try {
      // 1. Historical-invalid nested null provider with matching digest -> rejected by backupState / verifyBackup / restoreState!
      const badProv = canonical({ backends: {}, model_config: { providers: { route: null } } });
      env.store.db.prepare(
        `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
         VALUES('p-null-prov',?,'null-prov',?,?,'ready','t','t')`,
      ).run(env.principal, JSON.stringify(badProv), digestOf(badProv));

      // Even directly in SQLite, ProfileService.check MUST safely return ready:false + compatibility_error (zero TypeError)!
      const profiles = new ProfileService({ store: env.store, credentials: () => undefined });
      const badChk = await profiles.check(env.principal, 'p-null-prov');
      assert.equal(badChk.ready, false);
      assert.equal(badChk.compatible, false);
      assert.ok(badChk.compatibility_error?.code);
      assert.ok(badChk.compatibility_error?.migration);

      env.store.close();
      assert.throws(() => backupState({ state: env.stateDir, out: join(env.dir, 'bad-out') }), err => err instanceof StateError && err.code === 'backup-corrupt');
      const forged = join(env.dir, 'forged-null-prov');
      mkdirSync(forged, { recursive: true, mode: 0o700 });
      const forgedDb = join(forged, 'bindings.sqlite');
      writeFileSync(forgedDb, readFileSync(join(env.stateDir, 'bindings.sqlite')));
      writeFileSync(join(forged, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: CURRENT_SCHEMA_VERSION, database: 'bindings.sqlite', sha256: sha256File(forgedDb), rows: { environment_profiles: 1 },
      }));
      assert.throws(() => verifyBackup(forged), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: forged, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');

      // 2. Every verify-allowed legacy-incompatible profile class passes verifyBackup AND runs ProfileService.check safely!
      const legacyCases = [
        ['p-sse', { backends: {}, mcp_servers: { s: { transport: 'sse', url: 'https://mcp.example/sse', backends: ['codex'] } } }],
        ['p-codex-comp', { backends: {}, model_config: { providers: { p1: { api: 'openai-completions', baseURL: 'https://api.example/v1', apiKeyRef: 'AGENT_STUDIO_KEY', models: [{ id: 'm1' }] } }, backend_bindings: { codex: { provider: 'p1', model: 'm1' } } } }],
        ['p-reg-unbound', { backends: {}, sandbox_spec: { registry_credential_ref: 'AGENT_STUDIO_REG' } }],
        ['p-plugin-col', { backends: {}, plugins: [{ name: 'a/1', source_kind: 'github', repo: 'org/a' }, { name: 'a 1', source_kind: 'github', repo: 'org/b' }] }],
      ];
      const legStore = new Store(join(env.dir, 'leg-state'));
      for (const [pid, raw] of legacyCases) {
        const c = canonical(raw);
        legStore.db.prepare(
          `INSERT INTO environment_profiles(profile_id,principal_id,name,content_json,digest,state,created_at,updated_at)
           VALUES(?,?,?, ?,?,'ready','t','t')`,
        ).run(pid, legStore.principal, pid, JSON.stringify(c), digestOf(c));
      }
      const legProfiles = new ProfileService({ store: legStore, credentials: () => undefined });
      for (const [pid] of legacyCases) {
        const res = await legProfiles.check(legStore.principal, pid);
        assert.equal(res.ready, false, `${pid} must report ready:false`);
        assert.equal(res.compatible, false, `${pid} must report compatible:false`);
        assert.ok(res.compatibility_error?.migration, `${pid} must include migration hint`);
      }
      legStore.close();
      const legSnap = join(env.dir, 'leg-snap');
      backupState({ state: join(env.dir, 'leg-state'), out: legSnap });
      assert.equal(verifyBackup(legSnap).incompatible_profiles.length, legacyCases.length);
    } finally { env.cleanup(); }
  });

  it('P2: transient SQLite cursor persist failure retains native-b in memory and flushes before Turn C instead of reverting to native-a (#4817175962)', async () => {
    const env = makeTempStore();
    try {
      const starts = [];
      const history = new Map();
      const daemon = {
        onEvent() {},
        async startAgent(p) {
          starts.push({ prompt: p.prompt, native: p.native_session_id ?? null });
          const nativeId = `native-${p.prompt}`;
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
      const coordinator = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      // Turn A succeeds -> persists native-a.
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 's-cur', messages: [{ id: 'm-a', role: 'user', content: 'a' }] }));
      assert.equal(starts[0].native, null);

      // Inject SQLite fault ONLY for Turn B's cursor write (native-b).
      const cursorDbKey = `agent_bridge_native_cursor:${env.principal}:s-cur:codex:ws-1`;
      env.store.db.exec(`
        CREATE TRIGGER block_cursor_b BEFORE INSERT ON deployment
        WHEN NEW.key = '${cursorDbKey}' AND NEW.value LIKE '%"native-b"%'
        BEGIN SELECT RAISE(ABORT, 'transient cursor write failure'); END;
      `);
      const chunksB = await drain(bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 's-cur', messages: [{ id: 'm-b', role: 'user', content: 'b' }] }));
      assert.equal(starts[1].native, 'native-a');
      assert.equal(chunksB.at(-1)?.reason.kind, 'stop');
      assert.equal(chunksB.at(-1)?.replayState?.response?.native_session_id, 'native-b');

      // Clear SQLite fault -> Turn C on the same bridge MUST use native-b (never revert to native-a) and flush native-b to SQLite!
      env.store.db.exec('DROP TRIGGER block_cursor_b');
      await drain(bridge.stream({ provider: 'studio:codex', model: 'm', sessionId: 's-cur', messages: [{ id: 'm-c', role: 'user', content: 'c' }] }));
      assert.equal(starts[2].native, 'native-b', 'Turn C must continue from native-b, never revert to native-a');

      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const c2 = new AgentRunCoordinator({ store: reopened, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
        const b2 = new DshLlmBridgeAdapter({ coordinator: c2, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
        assert.equal(b2.cursors.readContinuation('s-cur', AgentBackend.codex, { environment_id: 'ws-1' }), 'native-c');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });

  it('P2: switching backend on session "Case" never deletes session "case" cursors in SQLite (#4817175968)', () => {
    const env = makeTempStore();
    try {
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon: { onEvent() {} }, workdir: '/srv/ws-1' }) });
      const b1 = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
      b1.cursors.advanceActiveBackend('Case', AgentBackend.codex, 1, 'run-Case-1');
      b1.cursors.record('Case', AgentBackend.codex, 'native-Case', 1, 'run-Case-1', 'ws-1');
      b1.cursors.advanceActiveBackend('case', AgentBackend.codex, 2, 'run-case-1');
      b1.cursors.record('case', AgentBackend.codex, 'native-case', 2, 'run-case-1', 'ws-1');

      // Only "Case" switches to claude-code!
      b1.cursors.advanceActiveBackend('Case', AgentBackend.claudeCode, 3, 'run-Case-2');

      // Fresh bridge/tracker after SQLite reopen: "Case" codex cursor is gone, while "case" codex cursor MUST remain intact!
      env.store.close();
      const reopened = new Store(env.stateDir);
      try {
        const coord2 = new AgentRunCoordinator({ store: reopened, resolveEnv: async () => ({ daemon: { onEvent() {} }, workdir: '/srv/ws-1' }) });
        const b2 = new DshLlmBridgeAdapter({ coordinator: coord2, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });
        assert.equal(b2.cursors.readContinuation('Case', AgentBackend.codex, { environment_id: 'ws-1' }), undefined, '"Case" codex cursor must be invalidated');
        assert.equal(b2.cursors.readContinuation('case', AgentBackend.codex, { environment_id: 'ws-1' }), 'native-case', '"case" codex cursor must NOT be deleted by "Case" switch');
      } finally { reopened.close(); }
    } finally { env.cleanup(); }
  });
});
