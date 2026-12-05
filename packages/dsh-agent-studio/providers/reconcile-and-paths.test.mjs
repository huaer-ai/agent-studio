// Regression tests for review #6203740469 items 2 (reconcile skips healthy connections & honors host filter)
// and 4 (sandbox host root under /workspace without double-mapping or relaxing confinement).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { openDaemonEnvironment, translateContainerCwd } from '../hosts/daemon-environment.mjs';
import { createWorkspacesTab } from '../client/workspaces-tab.mjs';

function makeReconcileFixture() {
  const root = mkdtempSync(join(tmpdir(), 'as-reconcile-paths-'));
  const store = new Store(root);
  const router = new SessionRouter();
  const liveContainers = new Map(); // hostId -> Map<envId, {env_id, container_id, running}>
  const fakeDaemons = new Map();
  const openedDirs = new Map(); // hostId -> Set<dir>

  const makeFakeDaemon = hostId => {
    const closeListeners = [];
    return {
      hostId,
      async inspectSandbox(cid) {
        const map = liveContainers.get(hostId) ?? new Map();
        for (const c of map.values()) if (c.container_id === cid) return { exists: true, running: c.running };
        return { exists: false, running: false };
      },
      async listSandboxes() {
        const map = liveContainers.get(hostId) ?? new Map();
        return { containers: [...map.values()] };
      },
      async createSandbox(params) {
        const cid = `cid-${params.env_id}`;
        if (!liveContainers.has(hostId)) liveContainers.set(hostId, new Map());
        liveContainers.get(hostId).set(params.env_id, { env_id: params.env_id, container_id: cid, running: true });
        return { container_id: cid, network_mode: 'none', rootless: true };
      },
      async removeSandbox(cid) {
        const map = liveContainers.get(hostId) ?? new Map();
        for (const [k, v] of map.entries()) if (v.container_id === cid) map.delete(k);
        return { removed: true };
      },
      async fsResolve(path, cwd) {
        const targetKey = posix.isAbsolute(path) ? posix.normalize(path) : posix.resolve(cwd, path);
        return { targetKey, displayPath: targetKey };
      },
      async fsStat(target) {
        const dirs = openedDirs.get(hostId) ?? new Set();
        if (dirs.has(target.targetKey)) return { info: { type: 'directory', size: 0, version: 'v1' } };
        return { info: undefined };
      },
      async fsLstat(path, cwd) {
        const targetKey = posix.isAbsolute(path) ? posix.normalize(path) : posix.resolve(cwd, path);
        const dirs = openedDirs.get(hostId) ?? new Set();
        return { info: dirs.has(targetKey) ? { type: 'directory', size: 0, version: 'v1' } : undefined };
      },
      async attachActiveRuns() {},
      onClose(fn) { closeListeners.push(fn); return () => {}; },
    };
  };

  const hosts = new HostProvider({
    store,
    getDaemon: hostId => fakeDaemons.get(hostId),
  });
  const daemons = {
    getClient: hostId => fakeDaemons.get(hostId),
    ensureConnected: async hostId => fakeDaemons.get(hostId),
  };
  let regSeq = 0;
  const registry = {
    async create(anchorPath, name) { return { id: `dsh-ws-${++regSeq}`, anchorPath, name }; },
    async delete() {},
  };
  const workspaces = new WorkspaceProvider({
    store, hosts, router, registry, daemons,
    anchorsRoot: join(root, 'anchors'),
    retry: { minMs: 20, maxMs: 50 },
  });

  const addHost = (hostId, dirs = []) => {
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,arch,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'[]',?,1,?,1,'{}',?,?)`,
    ).run(hostId, store.principal, hostId, hostId, HostState.ready, HostArch.arm64, now(), now());
    openedDirs.set(hostId, new Set(dirs));
    fakeDaemons.set(hostId, makeFakeDaemon(hostId));
  };

  return {
    root, store, router, hosts, workspaces, liveContainers, fakeDaemons, openedDirs, addHost,
    cleanup: async () => { await workspaces.dispose(); store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

describe('Workspace reconcile healthy preservation & host filter (review #6203740469 item 2)', () => {
  it('skips healthy connected environments, converges pending environments, and respects host_id filter', async () => {
    const fx = makeReconcileFixture();
    try {
      fx.addHost('host-1', ['/srv/h1-healthy', '/srv/h1-pending']);
      fx.addHost('host-2', ['/srv/h2-healthy', '/srv/h2-pending']);

      const h1Healthy = await fx.workspaces.create(fx.store.principal, { host_id: 'host-1', root: '/srv/h1-healthy', name: 'h1-ok', kind: EnvironmentKind.sandbox });
      const h2Healthy = await fx.workspaces.create(fx.store.principal, { host_id: 'host-2', root: '/srv/h2-healthy', name: 'h2-ok', kind: EnvironmentKind.sandbox });
      assert.equal(h1Healthy.connection.state, ChannelState.connected);
      assert.equal(h2Healthy.connection.state, ChannelState.connected);

      // Seed one pending unknown sandbox on host-1 and one on host-2.
      const seedPending = (wsId, hostId, remoteRoot, name) => {
        const anchor = join(fx.root, 'anchors', wsId, name);
        fx.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,tombstone,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,1,?,0,?,?)`).run(wsId, fx.store.principal, name, hostId, EnvironmentKind.sandbox, remoteRoot, `cid-${wsId}`, anchor, EnvironmentState.unknown, now(), now());
        if (!fx.liveContainers.has(hostId)) fx.liveContainers.set(hostId, new Map());
        fx.liveContainers.get(hostId).set(wsId, { env_id: wsId, container_id: `cid-${wsId}`, running: true });
      };
      seedPending('ws-h1-pend', 'host-1', '/srv/h1-pending', 'h1-pend');
      seedPending('ws-h2-pend', 'host-2', '/srv/h2-pending', 'h2-pend');

      const h1EnvBefore = fx.hosts.environments.get(`ws:${h1Healthy.workspace_id}`);
      const h2EnvBefore = fx.hosts.environments.get(`ws:${h2Healthy.workspace_id}`);
      const suspendedAnchors = [];
      const origSuspend = fx.router.suspendWorkspace.bind(fx.router);
      fx.router.suspendWorkspace = (anchor, code) => { suspendedAnchors.push({ anchor, code }); return origSuspend(anchor, code); };

      // 1. Reconcile scoped to host-1: h1-pend converges, h1-ok is NEVER suspended/interrupted, host-2 untouched!
      const rec1 = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await rec1.settled;
      assert.equal(rec1.reconciled, 1);
      assert.equal(fx.workspaces.get(fx.store.principal, h1Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.hosts.environments.get(`ws:${h1Healthy.workspace_id}`), h1EnvBefore, 'healthy env on host-1 must NOT be closed or reopened');
      assert.equal(suspendedAnchors.some(s => s.anchor === h1Healthy.anchor_path), false, 'healthy env on host-1 must NEVER be suspended during reconcile');
      assert.equal(fx.workspaces.get(fx.store.principal, 'ws-h1-pend').connection.state, ChannelState.connected);
      // host-2 pending row MUST remain untouched when scoped to host-1!
      assert.equal(fx.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get('ws-h2-pend').state, EnvironmentState.unknown);
      assert.equal(fx.hosts.environments.get(`ws:${h2Healthy.workspace_id}`), h2EnvBefore);

      // 2. Unscoped reconcile({}): h2-pend converges, all 3 existing healthy environments stay uninterrupted!
      const recAll = await fx.workspaces.reconcile({});
      await recAll.settled;
      assert.equal(recAll.reconciled, 1);
      assert.equal(fx.workspaces.get(fx.store.principal, 'ws-h2-pend').connection.state, ChannelState.connected);
      assert.equal(fx.workspaces.get(fx.store.principal, h1Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.workspaces.get(fx.store.principal, h2Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.hosts.environments.get(`ws:${h1Healthy.workspace_id}`), h1EnvBefore);
      assert.equal(fx.hosts.environments.get(`ws:${h2Healthy.workspace_id}`), h2EnvBefore);
    } finally {
      await fx.cleanup();
    }
  });

  it('WorkspacesTab Reconcile button passes active hostFilter to workspace.reconcile', async () => {
    const calls = [];
    const states = [false, undefined, null, 'host-filtered-1', ''];
    let idx = 0;
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: init => [states[idx++] ?? init, () => {}],
      useEffect: () => {},
    };
    const WorkspacesTab = createWorkspacesTab({
      React: fakeReact,
      call: async (method, payload) => { calls.push({ method, payload }); },
      Badge: 'Badge',
      Button: 'Button',
      Field: 'Field',
      TextInput: 'TextInput',
      Menu: 'Menu',
      Empty: 'Empty',
      SectionHead: 'SectionHead',
    });
    const tree = WorkspacesTab({
      t: { workspaces: 'Workspaces', reconcile: 'Reconcile', reconciling: '...', openDirectory: 'Open', allHosts: 'All', host: 'Host', sidebarHint: '', loading: '', noMatches: '' },
      data: {
        loaded: true,
        hosts: [{ host_id: 'host-filtered-1', name: 'h1', state: 'ready' }, { host_id: 'host-2', name: 'h2', state: 'ready' }],
        workspaces: [
          { workspace_id: 'ws-1', host_id: 'host-filtered-1', name: 'w1', remote_root: '/srv/a' },
          { workspace_id: 'ws-2', host_id: 'host-2', name: 'w2', remote_root: '/srv/b' },
        ],
      },
      hostName: id => id,
      run: async (_k, fn) => fn(),
      busy: null,
      load: async () => {},
      go: () => {},
      intent: null,
      consumeIntent: () => {},
    });
    const findByTestId = (node, id) => {
      if (!node || typeof node !== 'object') return null;
      if (node.props?.testId === id) return node;
      for (const child of node.children ?? []) {
        const hit = findByTestId(child, id);
        if (hit) return hit;
      }
      return null;
    };
    const btn = findByTestId(tree, 'workspace-reconcile');
    assert.ok(btn, 'expected workspace-reconcile button');
    await btn.props.onClick();
    assert.deepEqual(calls, [{ method: 'workspace.reconcile', payload: { host_id: 'host-filtered-1' } }]);
  });
});

describe('Sandbox hostRoot under /workspace without double-mapping or confinement bypass (review #6203740469 item 4)', () => {
  it('creates and reconnects sandboxes rooted at both /workspace/project and /home/user/project while preserving strict confinement', async () => {
    const fx = makeReconcileFixture();
    try {
      fx.addHost('host-ws', ['/workspace/project', '/workspace/project/src', '/home/user/project', '/home/user/project/src']);

      for (const [name, rootPath] of [['ws-under-workspace', '/workspace/project'], ['ws-under-home', '/home/user/project']]) {
        const ws = await fx.workspaces.create(fx.store.principal, {
          host_id: 'host-ws', root: rootPath, name, kind: EnvironmentKind.sandbox,
        });
        assert.equal(ws.connection.state, ChannelState.connected, `create failed for ${rootPath}`);
        const reconnected = await fx.workspaces.reconnect(fx.store.principal, ws.workspace_id);
        assert.equal(reconnected.connection.state, ChannelState.connected, `reconnect failed for ${rootPath}`);
      }

      // Verify DaemonFileSystem path resolution and strict confinement when hostRoot = /workspace/project.
      const env = openDaemonEnvironment({
        daemon: fx.fakeDaemons.get('host-ws'),
        host_id: 'host-ws',
        root: '/workspace/project',
        key: 'ws:direct-check',
        generation: 1,
        container_id: 'cid-check',
      });
      assert.equal((await env.fs.resolve('.', { cwd: '/workspace/project' })).targetKey, '/workspace/project');
      assert.equal((await env.fs.resolve('/workspace/project/src', { cwd: '/workspace/project' })).targetKey, '/workspace/project/src');
      assert.equal((await env.fs.resolve('/workspace/src', { cwd: '/workspace/project' })).targetKey, '/workspace/project/src');
      assert.equal((await env.fs.resolve('/workspace', { cwd: '/workspace/project' })).targetKey, '/workspace/project');

      // Subprocess container cwd translation must map /workspace/project/src -> /workspace/src!
      assert.equal(translateContainerCwd('/workspace/project', '/workspace/project'), '/workspace');
      assert.equal(translateContainerCwd('/workspace/project/', '/workspace/project/src/'), '/workspace/src');
      assert.equal(translateContainerCwd('/workspace/project', '/workspace/project/src'), '/workspace/src');
      assert.equal(translateContainerCwd('/workspace/project', '/workspace/src'), '/workspace/src');
      assert.equal(translateContainerCwd('/home/user/project', '/home/user/project/src'), '/workspace/src');

      // Confinement MUST NOT be relaxed for any traversal or out-of-root path!
      for (const escapePath of ['/workspace/project/../secret.txt', '/workspace//project/../secret.txt', '/workspace/../etc/passwd', '/etc/passwd', '../secret.txt']) {
        await assert.rejects(
          () => env.fs.resolve(escapePath, { cwd: '/workspace/project' }),
          err => err.code === 'FS_PERMISSION_DENIED',
          `expected FS_PERMISSION_DENIED for resolve(${escapePath})`,
        );
        await assert.rejects(
          () => env.fs.lstat(escapePath, { cwd: '/workspace/project' }),
          err => err.code === 'FS_PERMISSION_DENIED',
          `expected FS_PERMISSION_DENIED for lstat(${escapePath})`,
        );
      }
      await env.close();
    } finally {
      await fx.cleanup();
    }
  });
});
