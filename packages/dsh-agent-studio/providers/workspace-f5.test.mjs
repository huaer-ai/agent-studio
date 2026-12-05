// Regression tests for F5/E8 remove CAS re-check against concurrent create and I11 central-restart daemon occupancy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { createWorkspaceInUseCheck } from './workspace-helpers.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFixture({ regCreateHook, inUseOverride } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-ws-f5-'));
  const store = new Store(dir);
  const router = new SessionRouter();
  const hostId = 'host-f5-1';
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(hostId, store.principal, 'box-f5', 'ssh', 'box-f5', '[]', HostState.ready, 1, at, at);

  const hosts = {
    environments: new Map(),
    onEvent: () => () => {},
    get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: true }),
    async openEnvironment(_principal, { root, key }) {
      const env = {
        key, generation: 1, isolation: 'docker-sandbox',
        fs: { async resolve(rel) { return rel === '.' ? root : join(root, rel); }, async stat() { return { type: 'directory' }; } },
        subprocess: { spawn() {} },
        lost: new Promise(() => {}),
        async close() { hosts.environments.delete(key); },
      };
      hosts.environments.set(key, env);
      return env;
    },
  };

  let cidSeq = 0;
  const liveContainers = new Map();
  const daemonRuns = new Map();
  let daemonOnline = true;
  const daemonClient = {
    async createSandbox(params) {
      const cid = `cid-${++cidSeq}`;
      liveContainers.set(params.env_id, { env_id: params.env_id, container_id: cid, running: true });
      return { container_id: cid };
    },
    async inspectSandbox(cid) {
      const exists = [...liveContainers.values()].some(c => c.container_id === cid);
      return { exists, running: exists };
    },
    async listSandboxes() { return { containers: [...liveContainers.values()] }; },
    async listAgents(env_id) {
      if (!daemonOnline) throw new StudioError('daemon-disconnected', 'host daemon offline');
      const runs = [...daemonRuns.values()].filter(r => !env_id || r.env_id === env_id);
      return { runs };
    },
    async attachActiveRuns() { return []; },
    async removeSandbox(cid) {
      for (const [envId, entry] of liveContainers) {
        if (entry.container_id === cid) liveContainers.delete(envId);
      }
    },
  };
  let ensureConnectedCalls = 0;
  const daemons = {
    store,
    getClient: () => (daemonOnline ? daemonClient : undefined),
    ensureConnected: async () => {
      ensureConnectedCalls += 1;
      if (!daemonOnline) throw new StudioError('daemon-disconnected', 'host daemon offline');
      return daemonClient;
    },
  };

  let regSeq = 0;
  const liveRegistrations = new Set();
  const byPath = new Map();
  const registry = {
    async create(anchor, name) {
      if (regCreateHook) await regCreateHook(anchor, name);
      if (byPath.has(anchor)) {
        const id = byPath.get(anchor);
        liveRegistrations.add(id);
        return { id, path: anchor, sessionIds: [] };
      }
      const id = `dsh-ws-${++regSeq}`;
      byPath.set(anchor, id);
      liveRegistrations.add(id);
      return { id, path: anchor, sessionIds: [] };
    },
    list() {
      return [...byPath.entries()].filter(([, id]) => liveRegistrations.has(id)).map(([path, id]) => ({ id, path, sessionIds: [] }));
    },
    async delete(id) {
      liveRegistrations.delete(id);
      for (const [p, existing] of byPath) if (existing === id) byPath.delete(p);
    },
  };

  const profiles = {
    assigned: () => 'prof-1',
    get: () => ({ content: { sandbox_spec: { image: 'ghcr.io/team/sb:v1' } } }),
    async refresh() {},
  };

  const providers = [];
  const makeProvider = (inUse) => {
    const wp = new WorkspaceProvider({
      store, hosts, router, registry, anchorsRoot: join(dir, 'anchors'), profiles, daemons, inUse,
    });
    providers.push(wp);
    return wp;
  };
  const workspaces = makeProvider(inUseOverride);
  return {
    store, router, workspaces, hostId, liveContainers, liveRegistrations, daemonRuns, registry, daemons,
    setDaemonOnline: v => { daemonOnline = v; },
    getEnsureConnectedCalls: () => ensureConnectedCalls,
    makeProvider,
    async cleanup() {
      for (const wp of providers) await wp.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('WorkspaceProvider F5 remove CAS & post-restart daemon occupancy', () => {
  it('re-checks row and deletes dsh registration when create publishes dsh_workspace_id while remove awaited inUse', async () => {
    const regHookStarted = deferred();
    const regHookRelease = deferred();
    const inUseFirstEntered = deferred();
    const inUseFirstRelease = deferred();
    let inUseCalls = 0;

    const fx = makeFixture({
      regCreateHook: async () => {
        regHookStarted.resolve();
        await regHookRelease.promise;
      },
      inUseOverride: async () => {
        inUseCalls += 1;
        if (inUseCalls === 1) {
          inUseFirstEntered.resolve();
          await inUseFirstRelease.promise;
        }
        return null;
      },
    });
    try {
      const createPromise = fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/cas-inuse', name: 'cas-inuse', kind: EnvironmentKind.sandbox,
      });
      await regHookStarted.promise;
      const wsId = fx.store.db.prepare('SELECT workspace_id FROM workspaces WHERE name=?').get('cas-inuse').workspace_id;

      // remove() reads creating row (dsh_workspace_id = NULL) and pauses inside async inUse().
      const removePromise = fx.workspaces.remove(fx.store.principal, wsId);
      await inUseFirstEntered.promise;

      // create() now publishes dsh-ws-1 and transitions row to ready BEFORE remove claims deletion!
      regHookRelease.resolve();
      const created = await createPromise;
      assert.equal(created.state, EnvironmentState.ready);
      assert.equal(fx.liveRegistrations.has(created.dsh_workspace_id), true);

      // Release inUse(): CAS claim sees row mutated, re-reads fresh ready row with dsh-ws-1, and cleans up EVERYTHING.
      inUseFirstRelease.resolve();
      await removePromise;

      assert.equal(inUseCalls, 2, 'remove must re-run inUse after CAS detects row mutation');
      assert.equal(fx.liveRegistrations.size, 0, 'registry must NOT leak dsh-ws-1');
      assert.equal(fx.liveContainers.size, 0, 'sandbox container must be destroyed');
      const row = fx.store.db.prepare('SELECT state, tombstone, dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(wsId);
      assert.deepEqual(
        { state: row.state, tombstone: row.tombstone, dsh_workspace_id: row.dsh_workspace_id },
        { state: EnvironmentState.removed, tombstone: 1, dsh_workspace_id: null },
      );
    } finally {
      await fx.cleanup();
    }
  });

  it('blocks remove after central restart when coordinator Map is empty but Go Host Daemon still has a surviving running AgentRun (F5/I11)', async () => {
    const fx = makeFixture();
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/restart-occ', name: 'restart-occ', kind: EnvironmentKind.sandbox,
      });
      // External orchestrator launched a run that survives on Go Host Daemon across central restart.
      fx.daemonRuns.set('run-surviving-1', { run_id: 'run-surviving-1', env_id: ws.workspace_id, state: RunState.running });

      // Simulated central restart: brand-new empty AgentRunCoordinator and brand-new WorkspaceProvider over same SQLite DB & daemon.
      const freshCoordinator = new AgentRunCoordinator({ store: fx.store, resolveEnv: async () => ({}) });
      assert.equal(freshCoordinator.list(fx.store.principal, { environment_id: ws.workspace_id }).length, 0);
      const restartedWorkspaces = fx.makeProvider(createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry,
        router: fx.router,
        getCoordinator: () => freshCoordinator,
        daemons: fx.daemons,
      }));
      const rec = await restartedWorkspaces.reconcile();
      await rec.settled;

      // 1. Daemon reports surviving running run -> remove MUST fail with workspace-in-use and keep registry/container/ready intact!
      await assert.rejects(
        () => restartedWorkspaces.remove(fx.store.principal, ws.workspace_id),
        err => err.code === 'workspace-in-use',
      );
      assert.equal(fx.liveRegistrations.has(ws.dsh_workspace_id), true);
      assert.equal(fx.liveContainers.size, 1);
      assert.equal(fx.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get(ws.workspace_id).state, EnvironmentState.ready);

      // 2. Daemon unreachable -> cannot confirm sandbox idle -> MUST fail closed and keep registry/container/ready intact!
      fx.setDaemonOnline(false);
      await assert.rejects(
        () => restartedWorkspaces.remove(fx.store.principal, ws.workspace_id),
        err => err.code === 'workspace-occupancy-unknown',
      );
      assert.equal(fx.liveRegistrations.has(ws.dsh_workspace_id), true);
      assert.equal(fx.liveContainers.size, 1);
      assert.equal(fx.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get(ws.workspace_id).state, EnvironmentState.ready);

      // 3. Daemon reconnects and run finishes -> remove succeeds cleanly!
      fx.setDaemonOnline(true);
      fx.daemonRuns.set('run-surviving-1', { run_id: 'run-surviving-1', env_id: ws.workspace_id, state: RunState.completed });
      await restartedWorkspaces.remove(fx.store.principal, ws.workspace_id);
      assert.equal(fx.liveRegistrations.size, 0);
      assert.equal(fx.liveContainers.size, 0);
      const row = fx.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces daemon occupancy on reverse-ws bare-host while keeping legacy SSH-only hosts compatible', async () => {
    const fx = makeFixture();
    try {
      // 1. Pure legacy SSH host (no daemon_sha256, no reverse_ws) -> offline daemon must NOT be probed via SSH on remove.
      const wsLegacy = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/legacy-host', name: 'legacy-host', kind: EnvironmentKind.host,
      });
      fx.setDaemonOnline(false);
      const legacyProvider = fx.makeProvider(createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, daemons: fx.daemons,
      }));
      await legacyProvider.remove(fx.store.principal, wsLegacy.workspace_id);
      assert.equal(fx.getEnsureConnectedCalls(), 0, 'legacy SSH host without daemon must not invoke ensureConnected');

      // 2. Reverse-WS bare-host -> offline daemon after restart MUST fail closed with workspace-occupancy-unknown.
      fx.store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(JSON.stringify({ reverse_ws: true }), fx.hostId);
      const wsRws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/rws-host', name: 'rws-host', kind: EnvironmentKind.host,
      });
      await assert.rejects(
        () => legacyProvider.remove(fx.store.principal, wsRws.workspace_id),
        err => err.code === 'workspace-occupancy-unknown',
      );
      assert.equal(fx.getEnsureConnectedCalls(), 1, 'reverse-ws bare-host must verify occupancy fail-closed');
    } finally {
      await fx.cleanup();
    }
  });
});
