// Regression tests for WorkspaceProvider: workspace_volume rejection (E14) and registry.delete ordering (E8).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'as-ws-test-'));
  const store = new Store(dir);
  const router = new SessionRouter();
  const profiles = new ProfileService({ store, credentials: () => undefined });
  const hostId = 'host-ws-1';
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(hostId, store.principal, 'box-ws', 'ssh', 'box-ws', '[]', HostState.ready, 1, at, at);

  const hosts = {
    environments: new Map(),
    onEvent: () => () => {},
    get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: true }),
    async openEnvironment(_principal, { root, key }) {
      const env = {
        key,
        generation: 1,
        isolation: 'docker-sandbox',
        fs: {
          async resolve(rel) { return rel === '.' ? root : join(root, rel); },
          async stat() { return { type: 'directory' }; },
        },
        subprocess: { spawn() {} },
        lost: new Promise(() => {}),
        async close() { hosts.environments.delete(key); },
      };
      hosts.environments.set(key, env);
      return env;
    },
  };

  let createdCount = 0;
  const removedContainers = [];
  const daemonClient = {
    async createSandbox() {
      createdCount += 1;
      return { container_id: `cid-${createdCount}` };
    },
    async inspectSandbox() { return { exists: true, running: true }; },
    async attachActiveRuns() {},
    async removeSandbox(cid) { removedContainers.push(cid); },
  };
  const daemons = {
    getClient: () => daemonClient,
    ensureConnected: async () => daemonClient,
  };

  let failDelete = false;
  let seq = 0;
  const deletedRegistryIds = [];
  const registry = {
    async create() { return { id: `dsh-ws-${++seq}` }; },
    async delete(id) {
      if (failDelete) throw new Error('dsh registry persistence failed');
      deletedRegistryIds.push(id);
    },
  };

  const workspaces = new WorkspaceProvider({
    store,
    hosts,
    router,
    registry,
    anchorsRoot: join(dir, 'anchors'),
    profiles,
    daemons,
  });

  return {
    store,
    profiles,
    workspaces,
    hostId,
    removedContainers,
    deletedRegistryIds,
    getCreatedCount: () => createdCount,
    setFailDelete: v => { failDelete = v; },
    async cleanup() {
      await workspaces.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('WorkspaceProvider regression guards', () => {
  it('rejects sandbox creation when profile sets workspace_volume instead of returning ready (E14)', async () => {
    const fx = makeFixture();
    try {
      const prof = fx.profiles.create(fx.store.principal, {
        name: 'vol-prof',
        content: { sandbox_spec: { image: 'ghcr.io/org/sandbox:v1', workspace_volume: 'named-vol-1' } },
      });
      await fx.profiles.assign(fx.store.principal, fx.hostId, prof.profile_id);

      await assert.rejects(
        () => fx.workspaces.create(fx.store.principal, {
          host_id: fx.hostId,
          root: '/srv/repo',
          name: 'vol-ws',
          kind: EnvironmentKind.sandbox,
        }),
        err => err.code === 'unsupported-workspace-volume',
      );
      assert.equal(fx.getCreatedCount(), 0);
      assert.equal(fx.workspaces.list(fx.store.principal, { include_failed: true }).length, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it('deletes dsh registry entry BEFORE destroying sandbox container and stays retryable if registry.delete throws (E8)', async () => {
    const fx = makeFixture();
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId,
        root: '/srv/repo',
        name: 'safe-remove',
        kind: EnvironmentKind.sandbox,
      });
      assert.equal(ws.state, EnvironmentState.ready);
      assert.equal(ws.container_id, 'cid-1');

      // Simulate dsh registry failure: removeSandbox MUST NOT be called, workspace remains ready and retryable.
      fx.setFailDelete(true);
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, ws.workspace_id),
        /dsh registry persistence failed/,
      );
      assert.deepEqual(fx.removedContainers, []);
      const stillReady = fx.workspaces.get(fx.store.principal, ws.workspace_id);
      assert.equal(stillReady.state, EnvironmentState.ready);
      assert.equal(stillReady.dsh_workspace_id, ws.dsh_workspace_id);

      // Once registry recovers, retry removes registry entry then destroys container and writes tombstone.
      fx.setFailDelete(false);
      await fx.workspaces.remove(fx.store.principal, ws.workspace_id);
      assert.deepEqual(fx.deletedRegistryIds, [ws.dsh_workspace_id]);
      assert.deepEqual(fx.removedContainers, ['cid-1']);
      const row = fx.store.db.prepare('SELECT state, tombstone, dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.removed);
      assert.equal(row.tombstone, 1);
      assert.equal(row.dsh_workspace_id, null);
    } finally {
      await fx.cleanup();
    }
  });
});
