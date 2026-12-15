// Regression tests for WorkspaceProvider: workspace_volume rejection (E14) and registry.delete ordering (E8).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, StudioError, now } from '../store.mjs';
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

  let openEnvCalls = 0;
  const hosts = {
    environments: new Map(),
    onEvent: () => () => {},
    get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: true }),
    async openEnvironment(_principal, { root, key }) {
      openEnvCalls += 1;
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
  let createErrorAfterSpawn = null;
  let listError = null;
  let removeError = null;
  let removeHook = null;
  const removedContainers = [];
  const liveContainers = new Map();
  const daemonClient = {
    async createSandbox(params) {
      createdCount += 1;
      const cid = `cid-${createdCount}`;
      liveContainers.set(params.env_id, { env_id: params.env_id, container_id: cid, running: true });
      if (createErrorAfterSpawn) throw createErrorAfterSpawn;
      return { container_id: cid };
    },
    async inspectSandbox(cid) {
      const exists = [...liveContainers.values()].some(c => c.container_id === cid);
      return { exists, running: exists };
    },
    async listSandboxes() {
      if (listError) throw listError;
      return { containers: [...liveContainers.values()] };
    },
    async attachActiveRuns() {},
    async removeSandbox(cid) {
      if (removeHook) return removeHook(cid);
      if (removeError) throw removeError;
      removedContainers.push(cid);
      for (const [envId, entry] of liveContainers) {
        if (entry.container_id === cid) liveContainers.delete(envId);
      }
    },
  };
  const daemons = {
    getClient: () => daemonClient,
    ensureConnected: async () => daemonClient,
  };

  let failDelete = false;
  let seq = 0;
  let registryCreateCount = 0;
  const deletedRegistryIds = [];
  const registry = {
    async create() { registryCreateCount += 1; return { id: `dsh-ws-${++seq}` }; },
    async delete(id) {
      if (failDelete) throw new Error('dsh registry persistence failed');
      deletedRegistryIds.push(id);
    },
  };

  const anchorsRoot = join(dir, 'anchors');
  const workspaces = new WorkspaceProvider({
    store,
    hosts,
    router,
    registry,
    anchorsRoot,
    profiles,
    daemons,
  });

  return {
    dir,
    anchorsRoot,
    store,
    hosts,
    router,
    profiles,
    registry,
    daemons,
    workspaces,
    hostId,
    liveContainers,
    removedContainers,
    deletedRegistryIds,
    getOpenEnvCalls: () => openEnvCalls,
    getCreatedCount: () => createdCount,
    getRegistryCreateCount: () => registryCreateCount,
    setFailDelete: v => { failDelete = v; },
    setCreateErrorAfterSpawn: err => { createErrorAfterSpawn = err; },
    setListError: err => { listError = err; },
    setRemoveError: err => { removeError = err; },
    setRemoveHook: fn => { removeHook = fn; },
    async cleanup() {
      await workspaces.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('WorkspaceProvider regression guards', () => {
  it('#169 suspends an existing sandbox before rebinding or restarting when a root becomes private', async context => {
    const fixture = makeFixture();
    context.after(() => fixture.cleanup());
    const { store, workspaces, hostId, daemons } = fixture;
    const workspace = await workspaces.create(store.principal, {
      host_id: hostId, root: '/srv/private', name: 'test', image: 'image:1', kind: EnvironmentKind.sandbox,
    });
    workspaces.privateRoots = ['/srv/private/control'];
    const daemon = daemons.getClient();
    daemon.inspectSandbox = daemon.startSandbox = () => assert.fail('unsafe root reached the daemon');
    const status = () => workspaces.get(store.principal, workspace.workspace_id).connection;
    await (await workspaces.reconcile()).settled;
    assert.equal(status().state, ChannelState.suspended);
    assert.equal(status().code, 'unsafe-sandbox-root');
    assert.equal(workspaces.pending.size, 0);
    await assert.rejects(workspaces.reconnect(store.principal, workspace.workspace_id), { code: 'unsafe-sandbox-root' });
    assert.equal(fixture.getOpenEnvCalls(), 1);
  });
  it('projects only the exact owner-scoped anchor with the current channel state', async () => {
    const fx = makeFixture();
    try {
      const owner = fx.store.principal, ws = await fx.workspaces.create(owner, {
        host_id: fx.hostId, root: '/srv/one', name: 'one', kind: EnvironmentKind.host,
      });
      const byAnchor = () => fx.workspaces.byAnchor(owner, ws.anchor_path);
      assert.deepEqual(byAnchor(), fx.workspaces.get(owner, ws.workspace_id));
      assert.equal(fx.workspaces.byAnchor('another-owner', ws.anchor_path), undefined);
      assert.equal(fx.workspaces.byAnchor(owner, ws.anchor_path + '/child'), undefined);
      fx.workspaces.setConnection(ws.workspace_id, ChannelState.suspended, 'daemon-unavailable');
      const setState = fx.store.db.prepare('UPDATE workspaces SET state=? WHERE workspace_id=?');
      for (const state of [EnvironmentState.creating, EnvironmentState.unknown, EnvironmentState.failed]) {
        setState.run(state, ws.workspace_id);
        assert.deepEqual(byAnchor(), fx.workspaces.list(owner, {include_failed:true})[0]);
        assert.equal(byAnchor().connection.state, ChannelState.suspended);
      }
      setState.run(EnvironmentState.removed, ws.workspace_id);
      assert.equal(byAnchor(), undefined);
    } finally { await fx.cleanup(); }
  });
  it('#136 I7: a stale ready host view cannot reserve a slot after the stored host stops being ready', async () => {
    const fx = makeFixture();
    try {
      const owner = fx.store.principal;
      const request = { host_id: fx.hostId, name: 'repo', root: '/srv/repo/', kind: EnvironmentKind.sandbox, image: 'test' };
      const setHost = fx.store.db.prepare('UPDATE hosts SET state=? WHERE host_id=?');
      setHost.run(HostState.failed, fx.hostId);
      assert.equal(fx.hosts.get(owner, fx.hostId).state, HostState.ready);
      await assert.rejects(fx.workspaces.create(owner, request), { code: 'host-not-ready' });
      assert.deepEqual(fx.workspaces.list(owner, { include_failed: true }), []);
      assert.equal(fx.getCreatedCount(), 0);
      setHost.run(HostState.ready, fx.hostId);
      assert.equal((await fx.workspaces.create(owner, request)).remote_root, '/srv/repo');
    } finally { await fx.cleanup(); }
  });

  it('#120 I1: canonicalizes slashes before creation and detects legacy live roots without modifying them', async () => {
    const fx = makeFixture();
    try {
      const p = fx.store.principal;
      const create = root => fx.workspaces.create(p, { host_id: fx.hostId, name: 'repo', root });
      for (const root of ['~/repo', '/srv/../repo', '/srv//./repo', '/srv/repo\0']) {
        await assert.rejects(create(root), { code: 'invalid-environment-root' });
      }
      const ws = await create('/srv//repo///');
      assert.equal(ws.remote_root, '/srv/repo');
      await assert.rejects(create('/srv/repo/'), { code: 'workspace-already-exists' });
      fx.store.db.prepare('UPDATE workspaces SET remote_root=? WHERE workspace_id=?').run('/srv/repo/', ws.workspace_id);
      await assert.rejects(create('/srv/repo'), { code: 'workspace-already-exists' });
      await assert.rejects(fx.workspaces.create(p, { host_id: fx.hostId, root: '/srv//repo/', name: 'other', kind: EnvironmentKind.sandbox, image: 'test' }), { code: 'workspace-already-exists' });
      assert.equal(fx.workspaces.get(p, ws.workspace_id).remote_root, '/srv/repo/');
      assert.equal(fx.getCreatedCount(), 0);
      assert.equal(fx.getOpenEnvCalls(), 1);
      await fx.workspaces.remove(p, ws.workspace_id);
      assert.equal((await create('/srv/repo')).remote_root, '/srv/repo');
      assert.equal((await create('///')).remote_root, '/');
      await assert.rejects(create('/'), { code: 'workspace-already-exists' });
    } finally { await fx.cleanup(); }
  });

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
        image: 'agent-studio-sandbox:test',
      });
      assert.equal(ws.state, EnvironmentState.ready);
      assert.equal(ws.container_id, 'cid-1');

      // Simulate dsh registry failure: removeSandbox MUST NOT be called, pending-removal intent + dsh_workspace_id stay persisted & retryable.
      fx.setFailDelete(true);
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, ws.workspace_id),
        /dsh registry persistence failed/,
      );
      assert.deepEqual(fx.removedContainers, []);
      const pending = fx.store.db.prepare('SELECT state, error_code, dsh_workspace_id, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(pending.state, EnvironmentState.unknown);
      assert.equal(pending.error_code, 'remove-result-unknown');
      assert.equal(pending.dsh_workspace_id, ws.dsh_workspace_id);
      assert.equal(pending.tombstone, 0);
      assert.equal(fx.router.workspaces.get(ws.anchor_path)?.unavailable, 'remove-result-unknown');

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

  it('preserves deletion intent across timeout + reconcile (never re-registers or restores ready while container exists) (E8/F4)', async () => {
    const fx = makeFixture();
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId,
        root: '/srv/repo-timeout',
        name: 'timeout-reconcile',
        kind: EnvironmentKind.sandbox,
        image: 'agent-studio-sandbox:test',
      });
      const createsBefore = fx.getRegistryCreateCount();

      // 1. registry.delete succeeds, then removeSandbox times out -> state=unknown (remove-result-unknown), router suspended.
      fx.setRemoveError(new StudioError('daemon-timeout', 'rpc timed out'));
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, ws.workspace_id),
        err => err.code === 'environment-result-unknown',
      );
      let row = fx.store.db.prepare('SELECT state, tombstone, error_code, dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.unknown);
      assert.equal(row.error_code, 'remove-result-unknown');
      assert.equal(row.tombstone, 0);
      assert.equal(row.dsh_workspace_id, null);
      assert.equal(fx.router.workspaces.get(ws.anchor_path)?.unavailable, 'remove-result-unknown');

      // 2. Reconcile while container STILL exists on host -> MUST NOT re-register with dsh or restore ready!
      const rec1 = await fx.workspaces.reconcile();
      await rec1.settled;
      assert.equal(fx.getRegistryCreateCount(), createsBefore);
      row = fx.store.db.prepare('SELECT state, tombstone, error_code, dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.unknown);
      assert.equal(row.error_code, 'remove-result-unknown');
      assert.equal(row.tombstone, 0);
      assert.equal(row.dsh_workspace_id, null);
      assert.equal(fx.workspaces.state.get(ws.workspace_id)?.state, ChannelState.suspended);

      // 3. Once container is confirmed absent on host, reconcile finalizes removed + tombstone=1.
      fx.liveContainers.delete(ws.workspace_id);
      const rec2 = await fx.workspaces.reconcile();
      await rec2.settled;
      row = fx.store.db.prepare('SELECT state, tombstone, error_code FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.removed);
      assert.equal(row.tombstone, 1);
      assert.equal(fx.router.workspaces.get(ws.anchor_path)?.unavailable, 'workspace-removed');
    } finally {
      await fx.cleanup();
    }
  });

  it('keeps unknown + suspended across two consecutive disconnects on remove retry and only tombstones after removal succeeds (E8/F4)', async () => {
    const fx = makeFixture();
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId,
        root: '/srv/repo-double-drop',
        name: 'double-disconnect',
        kind: EnvironmentKind.sandbox,
        image: 'agent-studio-sandbox:test',
      });

      fx.setRemoveError(new StudioError('daemon-disconnected', 'link lost #1'));
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, ws.workspace_id),
        err => err.code === 'environment-result-unknown',
      );
      assert.equal(fx.deletedRegistryIds.length, 1);

      // Second disconnect during retry on `unknown` row MUST NOT write removed/tombstone while container may still live.
      fx.setRemoveError(new StudioError('daemon-disconnected', 'link lost #2'));
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, ws.workspace_id),
        err => err.code === 'environment-result-unknown',
      );
      assert.equal(fx.deletedRegistryIds.length, 1);
      let row = fx.store.db.prepare('SELECT state, tombstone, error_code FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.unknown);
      assert.equal(row.error_code, 'remove-result-unknown');
      assert.equal(row.tombstone, 0);

      // Third attempt succeeds once host reconnects -> container removed and tombstone persisted.
      fx.setRemoveError(null);
      await fx.workspaces.remove(fx.store.principal, ws.workspace_id);
      assert.deepEqual(fx.removedContainers, ['cid-1']);
      row = fx.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.removed);
      assert.equal(row.tombstone, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it('discovers and removes orphan container by env_id label when unknown sandbox has container_id=NULL (E8/F4/E12)', async () => {
    const fx = makeFixture();
    try {
      // Simulate lost createSandbox response: container cid-1 exists on host, central DB has unknown + container_id=NULL.
      fx.setCreateErrorAfterSpawn(new StudioError('daemon-timeout', 'create response lost'));
      await assert.rejects(
        () => fx.workspaces.create(fx.store.principal, {
          host_id: fx.hostId,
          root: '/srv/repo-lost-cid',
          name: 'lost-cid',
          kind: EnvironmentKind.sandbox,
          image: 'agent-studio-sandbox:test',
        }),
        err => err.code === 'daemon-timeout',
      );
      const created = fx.store.db.prepare('SELECT workspace_id, state, container_id FROM workspaces WHERE name=?').get('lost-cid');
      assert.equal(created.state, EnvironmentState.unknown);
      assert.equal(created.container_id, null);
      assert.equal(fx.liveContainers.size, 1);

      // 1. If host is unreachable during remove(), MUST stay pending (never tombstone while container may exist).
      fx.setListError(new StudioError('daemon-unreachable', 'host offline'));
      await assert.rejects(
        () => fx.workspaces.remove(fx.store.principal, created.workspace_id),
        err => err.code === 'environment-result-unknown',
      );
      let row = fx.store.db.prepare('SELECT state, tombstone, error_code FROM workspaces WHERE workspace_id=?').get(created.workspace_id);
      assert.equal(row.state, EnvironmentState.unknown);
      assert.equal(row.error_code, 'remove-result-unknown');
      assert.equal(row.tombstone, 0);
      assert.equal(fx.liveContainers.size, 1);

      // 2. Once host is reachable, remove() discovers cid-1 via env_id label, calls removeSandbox('cid-1'), THEN tombstones.
      fx.setListError(null);
      await fx.workspaces.remove(fx.store.principal, created.workspace_id);
      assert.deepEqual(fx.removedContainers, ['cid-1']);
      assert.equal(fx.liveContainers.size, 0);
      row = fx.store.db.prepare('SELECT state, tombstone, container_id FROM workspaces WHERE workspace_id=?').get(created.workspace_id);
      assert.equal(row.state, EnvironmentState.removed);
      assert.equal(row.tombstone, 1);
      assert.equal(row.container_id, 'cid-1');
    } finally {
      await fx.cleanup();
    }
  });

  it('persists deletion intent before removeSandbox returns so a mid-RPC central restart never reconnects or revives (E8/F4)', async () => {
    const fx = makeFixture();
    try {
      const ws = await fx.workspaces.create(fx.store.principal, {
        host_id: fx.hostId,
        root: '/srv/repo-hang',
        name: 'mid-rpc-restart',
        kind: EnvironmentKind.sandbox,
        image: 'agent-studio-sandbox:test',
      });
      const openCallsBefore = fx.getOpenEnvCalls();
      const regCreatesBefore = fx.getRegistryCreateCount();

      // Hang removeSandbox forever (simulating central crash/restart before catch block ever executes).
      let removeStarted;
      const startedPromise = new Promise(resolve => { removeStarted = resolve; });
      fx.setRemoveHook(() => {
        removeStarted();
        return new Promise(() => {});
      });
      // Kick off remove without awaiting (the in-flight promise simulates a process killed mid-RPC).
      void fx.workspaces.remove(fx.store.principal, ws.workspace_id);
      await startedPromise;

      // Simulate central process restart: brand-new WorkspaceProvider + fresh SessionRouter over the SAME SQLite store.
      const restartedRouter = new SessionRouter();
      const restartedWP = new WorkspaceProvider({
        store: fx.store,
        hosts: fx.hosts,
        router: restartedRouter,
        registry: fx.registry,
        anchorsRoot: fx.anchorsRoot,
        profiles: fx.profiles,
        daemons: fx.daemons,
      });
      try {
        const rec = await restartedWP.reconcile();
        await rec.settled;
        assert.equal(rec.workspaces, 0, 'deleting workspace must NOT be queued for reconnect after restart');
        assert.equal(fx.getOpenEnvCalls(), openCallsBefore, 'must NOT openEnvironment on deleting workspace');
        assert.equal(fx.getRegistryCreateCount(), regCreatesBefore, 'must NOT re-register deleting workspace');
        const row = fx.store.db.prepare('SELECT state, error_code, tombstone, dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
        assert.equal(row.state, EnvironmentState.unknown);
        assert.equal(row.error_code, 'remove-result-unknown');
        assert.equal(row.tombstone, 0);
        assert.equal(row.dsh_workspace_id, null);
        assert.equal(restartedRouter.workspaces.get(ws.anchor_path)?.unavailable, 'remove-result-unknown');
      } finally {
        await restartedWP.dispose();
      }
    } finally {
      await fx.cleanup();
    }
  });
});
