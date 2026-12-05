// Regression tests for concurrent create/reconcile/remove races and F5 deterministic conflict rollback.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRaceFixture({ resolveAuthHook, createSandboxHook, regCreateHook, regDeleteHook } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-ws-race-'));
  const store = new Store(dir);
  const router = new SessionRouter();
  const hostId = 'host-race-1';
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(hostId, store.principal, 'box-race', 'ssh', 'box-race', '[]', HostState.ready, 1, at, at);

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
  let createSandboxCalls = 0;
  const liveContainers = new Map();
  const daemonClient = {
    async createSandbox(params) {
      createSandboxCalls += 1;
      if (createSandboxHook) await createSandboxHook(params);
      const cid = `cid-${++cidSeq}`;
      liveContainers.set(params.env_id, { env_id: params.env_id, container_id: cid, running: true });
      return { container_id: cid };
    },
    async inspectSandbox(cid) {
      const exists = [...liveContainers.values()].some(c => c.container_id === cid);
      return { exists, running: exists };
    },
    async listSandboxes() { return { containers: [...liveContainers.values()] }; },
    async attachActiveRuns() {},
    async removeSandbox(cid) {
      for (const [envId, entry] of liveContainers) {
        if (entry.container_id === cid) liveContainers.delete(envId);
      }
    },
  };
  const daemons = { getClient: () => daemonClient, ensureConnected: async () => daemonClient };

  let regSeq = 0;
  const liveRegistrations = new Set();
  const registry = {
    async create(anchor, name) {
      if (regCreateHook) await regCreateHook(anchor, name);
      const id = `dsh-ws-${++regSeq}`;
      liveRegistrations.add(id);
      return { id };
    },
    async delete(id) {
      if (regDeleteHook) await regDeleteHook(id);
      liveRegistrations.delete(id);
    },
  };

  const profiles = {
    assigned: () => 'prof-1',
    get: () => ({ content: { sandbox_spec: { image: 'registry-a.internal/team/sb:v1', registry_credential_ref: 'AGENT_STUDIO_REG' } } }),
    async refresh() {},
    async resolveRegistryAuth() {
      if (resolveAuthHook) return resolveAuthHook();
      return undefined;
    },
  };

  const workspaces = new WorkspaceProvider({
    store, hosts, router, registry, anchorsRoot: join(dir, 'anchors'), profiles, daemons,
  });
  return {
    store, router, workspaces, hostId, liveContainers, liveRegistrations,
    getCreateSandboxCalls: () => createSandboxCalls,
    async cleanup() {
      await workspaces.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('WorkspaceProvider concurrent create/reconcile/remove fencing and F5 conflict recovery', () => {
  it('blocks late createSandbox after remove completes while create was awaiting registry auth', async () => {
    const authStarted = deferred();
    const authRelease = deferred();
    const fx = makeRaceFixture({
      resolveAuthHook: async () => { authStarted.resolve(); await authRelease.promise; return undefined; },
    });
    try {
      const createPromise = fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/race-auth', name: 'race-auth', kind: EnvironmentKind.sandbox,
      });
      await authStarted.promise;
      const wsId = fx.store.db.prepare('SELECT workspace_id FROM workspaces WHERE name=?').get('race-auth').workspace_id;

      // Remove finishes and writes tombstone while create is still blocked on resolveRegistryAuth.
      await fx.workspaces.remove(fx.store.principal, wsId);
      // Release blocked auth -> create must abort WITHOUT calling createSandbox or altering tombstone.
      authRelease.resolve();
      await assert.rejects(() => createPromise, err => err.code === 'workspace-removed');

      assert.equal(fx.getCreateSandboxCalls(), 0);
      assert.equal(fx.liveContainers.size, 0);
      assert.equal(fx.liveRegistrations.size, 0);
      const row = fx.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(wsId);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx.cleanup();
    }
  });

  it('compensates late container and dsh registration when create or reconcile finishes after remove', async () => {
    // 1. Late createSandbox completing after remove must immediately remove the late container and preserve tombstone.
    const sbStarted = deferred();
    const sbRelease = deferred();
    const fx1 = makeRaceFixture({
      createSandboxHook: async () => { sbStarted.resolve(); await sbRelease.promise; },
    });
    try {
      const createPromise = fx1.workspaces.create(fx1.store.principal, {
        host_id: fx1.hostId, root: '/srv/race-sb', name: 'race-sb', kind: EnvironmentKind.sandbox,
      });
      await sbStarted.promise;
      const wsId = fx1.store.db.prepare('SELECT workspace_id FROM workspaces WHERE name=?').get('race-sb').workspace_id;
      await fx1.workspaces.remove(fx1.store.principal, wsId);
      sbRelease.resolve();
      await assert.rejects(() => createPromise, err => err.code === 'workspace-removed');
      assert.equal(fx1.liveContainers.size, 0, 'late container must be compensated and removed');
      assert.equal(fx1.liveRegistrations.size, 0);
      const row = fx1.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(wsId);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx1.cleanup();
    }

    // 2. Bare-host late registry.create completing after remove must delete the late registration and keep tombstone.
    const regStarted = deferred();
    const regRelease = deferred();
    const fx2 = makeRaceFixture({
      regCreateHook: async () => { regStarted.resolve(); await regRelease.promise; },
    });
    try {
      const createPromise = fx2.workspaces.create(fx2.store.principal, {
        host_id: fx2.hostId, root: '/srv/race-host', name: 'race-host', kind: EnvironmentKind.host,
      });
      await regStarted.promise;
      const wsId = fx2.store.db.prepare('SELECT workspace_id FROM workspaces WHERE name=?').get('race-host').workspace_id;
      await fx2.workspaces.remove(fx2.store.principal, wsId);
      regRelease.resolve();
      await assert.rejects(() => createPromise, err => err.code === 'workspace-removed');
      assert.equal(fx2.liveRegistrations.size, 0, 'late dsh registration must be deleted');
      const row = fx2.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(wsId);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx2.cleanup();
    }

    // 3. Reconcile with stale container list blocked on registry.create while remove runs must compensate & never set ready,tombstone=1.
    const recStarted = deferred();
    const recRelease = deferred();
    const fx3 = makeRaceFixture({
      regCreateHook: async () => { recStarted.resolve(); await recRelease.promise; },
    });
    try {
      const wsId = 'ws-stale-rec';
      const anchor = join(fx3.store.path, '..', 'anchors', wsId, 'stale');
      fx3.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,tombstone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,1,?,0,?,?)`).run(wsId, fx3.store.principal, 'stale', fx3.hostId, EnvironmentKind.sandbox, '/srv/stale', 'cid-stale', anchor, EnvironmentState.unknown, now(), now());
      fx3.liveContainers.set(wsId, { env_id: wsId, container_id: 'cid-stale', running: true });

      const recPromise = fx3.workspaces.reconcile();
      await recStarted.promise;
      await fx3.workspaces.remove(fx3.store.principal, wsId);
      recRelease.resolve();
      const recRes = await recPromise;
      await recRes.settled;

      assert.equal(fx3.liveContainers.size, 0);
      assert.equal(fx3.liveRegistrations.size, 0, 'late reconcile registration must be compensated');
      const row = fx3.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(wsId);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx3.cleanup();
    }
  });

  it('distinguishes F5 deterministic workspace-in-use conflict (restores ready + route) from unknown registry failure (keeps pending)', async () => {
    let deleteErr = null;
    const fx = makeRaceFixture({ regDeleteHook: async () => { if (deleteErr) throw deleteErr; } });
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/f5', name: 'f5-ws', kind: EnvironmentKind.sandbox,
      });
      assert.equal(fx.router.serving(ws.anchor_path).root, '/srv/f5');

      // 1. Deterministic F5 conflict (`workspace-in-use`): reverts pending deletion, restores ready state & live route, keeps container.
      deleteErr = new StudioError('workspace-in-use', 'active sessions exist');
      await assert.rejects(() => fx.workspaces.remove(fx.store.principal, ws.workspace_id), err => err.code === 'workspace-in-use');
      let row = fx.store.db.prepare('SELECT state, error_code, dsh_workspace_id, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.ready);
      assert.equal(row.error_code, null);
      assert.equal(row.dsh_workspace_id, ws.dsh_workspace_id);
      assert.equal(row.tombstone, 0);
      assert.equal(fx.router.serving(ws.anchor_path).root, '/srv/f5', 'live route must be restored after deterministic conflict');
      assert.equal(fx.workspaces.state.get(ws.workspace_id)?.state, ChannelState.connected);
      assert.equal(fx.liveContainers.size, 1);

      // 2. Ambiguous/unknown registry failure (timeout/I/O): retains pending deletion + suspended route + dsh_workspace_id for retry.
      deleteErr = new StudioError('daemon-timeout', 'registry persistence timed out');
      await assert.rejects(() => fx.workspaces.remove(fx.store.principal, ws.workspace_id), err => err.code === 'daemon-timeout');
      row = fx.store.db.prepare('SELECT state, error_code, dsh_workspace_id, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.unknown);
      assert.equal(row.error_code, 'remove-result-unknown');
      assert.equal(row.dsh_workspace_id, ws.dsh_workspace_id);
      assert.equal(row.tombstone, 0);
      assert.equal(fx.router.workspaces.get(ws.anchor_path)?.unavailable, 'remove-result-unknown');
      assert.equal(fx.liveContainers.size, 1);
    } finally {
      await fx.cleanup();
    }
  });
});
