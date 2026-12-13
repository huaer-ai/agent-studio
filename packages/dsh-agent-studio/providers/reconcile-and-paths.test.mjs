// Regression tests for reviews #6203740469 & #6204346560:
// - Reconcile skips healthy connections, honors host_id filter, AND independently catches externally destroyed sandboxes (B / F3).
// - Sandbox hostRoot under /workspace distinguishes anchor vs container paths at the router boundary without double-mapping or relaxing confinement (C).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { createActs } from '../router/agent-act.mjs';
import { routeAgentServices } from '../router/agent-routing.mjs';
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
  const filesByHost = new Map(); // hostId -> Map<absHostPath, string>
  const inspectCalls = [];
  const execCalls = [];
  const inspectErrorByHost = new Map();

  const makeFakeDaemon = hostId => {
    const closeListeners = [];
    const notifListeners = new Map();
    return {
      hostId,
      async inspectSandbox(cid) {
        inspectCalls.push({ hostId, cid });
        const forcedErr = inspectErrorByHost.get(hostId);
        if (forcedErr) throw forcedErr;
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
        const files = filesByHost.get(hostId) ?? new Map();
        if (dirs.has(target.targetKey)) return { info: { type: 'directory', size: 0, version: 'v1' } };
        if (files.has(target.targetKey)) {
          const text = files.get(target.targetKey);
          return { info: { type: 'file', size: Buffer.byteLength(text), version: 'v1' } };
        }
        return { info: undefined };
      },
      async fsLstat(path, cwd) {
        const targetKey = posix.isAbsolute(path) ? posix.normalize(path) : posix.resolve(cwd, path);
        return this.fsStat({ targetKey });
      },
      async fsReadText(target) {
        const files = filesByHost.get(hostId) ?? new Map();
        if (!files.has(target.targetKey)) throw Object.assign(new Error(`ENOENT: ${target.targetKey}`), { fsCode: 'FS_NOT_FOUND' });
        return { text: files.get(target.targetKey), version: 'v1' };
      },
      async fsWrite(target, content) {
        if (!filesByHost.has(hostId)) filesByHost.set(hostId, new Map());
        filesByHost.get(hostId).set(target.targetKey, content);
        return { version: 'v2' };
      },
      async execStart(spec) {
        execCalls.push({ hostId, ...spec });
        queueMicrotask(() => {
          for (const fn of notifListeners.get('exec.event') ?? []) fn({ id: spec.id, kind: 'exit', exit_code: 0 });
        });
        return { pid: 4242 };
      },
      async execKill() { return { ok: true }; },
      onNotification(event, fn) {
        if (!notifListeners.has(event)) notifListeners.set(event, new Set());
        notifListeners.get(event).add(fn);
        return () => notifListeners.get(event)?.delete(fn);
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

  const addHost = (hostId, dirs = [], files = {}) => {
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,arch,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,'ssh',?,'[]',?,1,?,1,'{}',?,?)`,
    ).run(hostId, store.principal, hostId, hostId, HostState.ready, HostArch.arm64, now(), now());
    openedDirs.set(hostId, new Set(dirs));
    filesByHost.set(hostId, new Map(Object.entries(files)));
    fakeDaemons.set(hostId, makeFakeDaemon(hostId));
  };

  return {
    root, store, router, hosts, workspaces, liveContainers, fakeDaemons, openedDirs, filesByHost, inspectCalls, execCalls, inspectErrorByHost, addHost,
    cleanup: async () => { await workspaces.dispose(); store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

describe('Reverse host workspace creation and executable paths', () => {
  it('#87: sandbox tools resolve inside the image; bare workspaces keep host paths', async t => {
    const fx = makeReconcileFixture();
    t.after(fx.cleanup);
    fx.addHost('edge', ['/srv/bare', '/srv/box']);
    const tools = { reverse_ws: true, git: '/opt/host/git', rg: '/opt/host/rg', codex: '/opt/host/codex' };
    fx.store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(JSON.stringify(tools), 'edge');
    for (const [kind, name] of [[EnvironmentKind.host, 'bare'], [EnvironmentKind.sandbox, 'box']]) {
      const ws = await fx.workspaces.create(fx.store.principal, { host_id: 'edge', kind, name, root: `/srv/${name}`, image: 'studio:test' });
      const entry = fx.router.serving(ws.anchor_path);
      for (const cmd of ['git', 'rg', 'codex']) {
        assert.equal(entry.executables[cmd], kind === EnvironmentKind.sandbox ? cmd : tools[cmd]);
      }
    }
  });

  it('#88: a known-offline reverse host never reserves a path; both kinds can retry after reconnect', async t => {
    const fx = makeReconcileFixture();
    t.after(fx.cleanup);
    fx.addHost('edge', ['/srv/bare', '/srv/box']);
    fx.store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(JSON.stringify({ reverse_ws: true }), 'edge');
    const daemon = fx.fakeDaemons.get('edge');
    fx.fakeDaemons.delete('edge');
    const inputs = [
      { host_id: 'edge', root: '/srv/bare', name: 'bare' },
      { host_id: 'edge', root: '/srv/box', name: 'box', kind: EnvironmentKind.sandbox, image: 'studio:test' },
    ];
    for (const input of inputs) {
      await assert.rejects(fx.workspaces.create(fx.store.principal, input), { code: 'daemon-offline' });
      assert.deepEqual(fx.workspaces.list(fx.store.principal, { include_failed: true }), []);
    }
    assert.equal(fx.liveContainers.size, 0);
    fx.fakeDaemons.set('edge', daemon);
    for (const input of inputs) {
      const ws = await fx.workspaces.create(fx.store.principal, input);
      assert.equal(ws.connection.state, ChannelState.connected);
    }
  });
});

describe('Workspace reconcile healthy preservation, host filter & external container removal (B / F3)', () => {
  it('skips healthy connected environments, converges pending environments, respects host_id filter, and catches externally deleted sandboxes while daemon stays online', async () => {
    const fx = makeReconcileFixture();
    try {
      fx.addHost('host-1', ['/srv/h1-healthy', '/srv/h1-pending', '/srv/h1-doomed']);
      fx.addHost('host-2', ['/srv/h2-healthy', '/srv/h2-pending']);

      const h1Healthy = await fx.workspaces.create(fx.store.principal, { host_id: 'host-1', root: '/srv/h1-healthy', name: 'h1-ok', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
      const h1Doomed = await fx.workspaces.create(fx.store.principal, { host_id: 'host-1', root: '/srv/h1-doomed', name: 'h1-doomed', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
      const h2Healthy = await fx.workspaces.create(fx.store.principal, { host_id: 'host-2', root: '/srv/h2-healthy', name: 'h2-ok', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
      assert.equal(h1Healthy.connection.state, ChannelState.connected);
      assert.equal(h1Doomed.connection.state, ChannelState.connected);
      assert.equal(h2Healthy.connection.state, ChannelState.connected);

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

      // Externally remove h1Doomed's container while host-1's Go Host Daemon stays online!
      fx.liveContainers.get('host-1').delete(h1Doomed.workspace_id);
      fx.inspectCalls.length = 0;

      // 1. Reconcile scoped to host-1:
      //    - h1Doomed container is inspected, detected missing -> generation 1 -> 2, suspended(container-destroyed-externally), router.serving() rejects!
      //    - h1Healthy is inspected, confirmed alive -> NEVER suspended or reopened!
      //    - ws-h1-pend converges to ready/connected; host-2 stays completely untouched!
      const rec1 = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await rec1.settled;
      assert.ok(fx.inspectCalls.some(c => c.hostId === 'host-1' && c.cid === h1Doomed.container_id), 'reconcile must inspect connected sandbox container liveness');
      const doomedView = fx.workspaces.get(fx.store.principal, h1Doomed.workspace_id);
      assert.equal(doomedView.generation, 2, 'externally destroyed sandbox must bump generation 1 -> 2');
      assert.equal(doomedView.connection.state, ChannelState.suspended);
      assert.equal(doomedView.connection.code, 'container-destroyed-externally');
      assert.throws(() => fx.router.serving(h1Doomed.anchor_path), err => err.code === 'container-destroyed-externally', 'router.serving must fail closed for externally destroyed container');
      assert.equal(fx.hosts.environments.has(`ws:${h1Doomed.workspace_id}`), false, 'dead handle must be closed');

      assert.equal(fx.workspaces.get(fx.store.principal, h1Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.hosts.environments.get(`ws:${h1Healthy.workspace_id}`), h1EnvBefore, 'healthy env on host-1 must NOT be closed or reopened');
      assert.equal(suspendedAnchors.some(s => s.anchor === h1Healthy.anchor_path), false, 'healthy env on host-1 must NEVER be suspended');
      assert.equal(fx.workspaces.get(fx.store.principal, 'ws-h1-pend').connection.state, ChannelState.connected);
      assert.equal(fx.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get('ws-h2-pend').state, EnvironmentState.unknown);
      assert.equal(fx.hosts.environments.get(`ws:${h2Healthy.workspace_id}`), h2EnvBefore);

      // 2. Unscoped reconcile({}): host-2 pending converges, healthy envs remain uninterrupted, already-dead h1Doomed does not inflate generation further.
      const recAll = await fx.workspaces.reconcile({});
      await recAll.settled;
      assert.equal(fx.workspaces.get(fx.store.principal, 'ws-h2-pend').connection.state, ChannelState.connected);
      assert.equal(fx.workspaces.get(fx.store.principal, h1Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.workspaces.get(fx.store.principal, h2Healthy.workspace_id).connection.state, ChannelState.connected);
      assert.equal(fx.hosts.environments.get(`ws:${h1Healthy.workspace_id}`), h1EnvBefore);
      assert.equal(fx.hosts.environments.get(`ws:${h2Healthy.workspace_id}`), h2EnvBefore);
      assert.equal(fx.workspaces.get(fx.store.principal, h1Doomed.workspace_id).generation, 2);
    } finally {
      await fx.cleanup();
    }
  });

  it('#110: one deletion stays retired across explicit retries, a cold reconcile and a daemon reconnect', async () => {
    const fx = makeReconcileFixture();
    let cold;
    try {
      const { store, workspaces, hosts, fakeDaemons, liveContainers, inspectCalls } = fx;
      const host_id = 'host-1', root = '/srv/receipt';
      fx.addHost(host_id, [root]);
      const ws = await workspaces.create(store.principal, { host_id, root, name: 'receipt', kind: EnvironmentKind.sandbox, image: 'studio:test' });
      const id = ws.workspace_id, code = 'container-destroyed-externally';
      liveContainers.get(host_id).delete(id);
      await (await workspaces.reconcile({ host_id })).settled;
      const checks = inspectCalls.length;
      for (let i = 0; i < 2; i++) await assert.rejects(workspaces.reconnect(store.principal, id), { code });
      assert.equal(workspaces.get(store.principal, id).generation, ws.generation + 1);
      await workspaces.dispose();

      // No in-memory suspension survives a restart. A stale daemon reply must
      // not allow the old workspace to be bound, even to its former ID.
      const router = new SessionRouter();
      cold = new WorkspaceProvider({ store, hosts, router, daemons: { getClient: key => fakeDaemons.get(key) } });
      liveContainers.get(host_id).set(id, { env_id: id, container_id: ws.container_id, running: true });
      await (await cold.reconcile()).settled;
      await cold.reconnectSuspendedOnHost(host_id);
      await assert.rejects(cold.reconnect(store.principal, id), { code });
      const after = cold.get(store.principal, id);
      assert.equal(after.generation, ws.generation + 1);
      assert.deepEqual(after.connection, { state: ChannelState.suspended, code });
      assert.throws(() => router.serving(ws.anchor_path), { code });
      assert.equal(inspectCalls.length, checks, 'a known deletion must not touch Docker again');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action=? AND resource_id=?')
        .get('workspace.container_destroyed', id).n, 1);
    } finally {
      await cold?.dispose();
      await fx.cleanup();
    }
  });

  it('distinguishes transient Docker outage and stopped containers from external destruction, recovering the same container without generation bump', async () => {
    const fx = makeReconcileFixture();
    try {
      fx.addHost('host-1', ['/srv/transient', '/srv/stopped']);
      const wsTransient = await fx.workspaces.create(fx.store.principal, { host_id: 'host-1', root: '/srv/transient', name: 'trans', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
      const wsStopped = await fx.workspaces.create(fx.store.principal, { host_id: 'host-1', root: '/srv/stopped', name: 'stopd', kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
      assert.equal(wsTransient.generation, 1);
      assert.equal(wsStopped.generation, 1);

      // 1. Transient Docker daemon outage: MUST NOT declare container-destroyed-externally or bump generation!
      fx.inspectErrorByHost.set('host-1', Object.assign(new Error('docker-inspect-failed: Cannot connect to the Docker daemon'), { code: 'docker-unavailable' }));
      const recOutage = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await recOutage.settled;
      const transDown = fx.workspaces.get(fx.store.principal, wsTransient.workspace_id);
      assert.equal(transDown.generation, 1, 'transient Docker outage must NOT bump generation');
      assert.equal(transDown.connection.state, ChannelState.suspended);
      assert.equal(transDown.connection.code, 'docker-unavailable');
      assert.notEqual(transDown.connection.code, 'container-destroyed-externally');
      assert.throws(() => fx.router.serving(wsTransient.anchor_path), err => err.code === 'docker-unavailable');

      // Docker recovers -> exact same container returns to connected with generation still 1!
      fx.inspectErrorByHost.delete('host-1');
      const recRecover = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await recRecover.settled;
      const transUp = fx.workspaces.get(fx.store.principal, wsTransient.workspace_id);
      assert.equal(transUp.generation, 1);
      assert.equal(transUp.connection.state, ChannelState.connected);

      // 2. Stopped container (`docker stop`, exists:true, running:false): suspends with container-stopped, generation stays 1!
      fx.liveContainers.get('host-1').get(wsStopped.workspace_id).running = false;
      const recStop = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await recStop.settled;
      const stopView = fx.workspaces.get(fx.store.principal, wsStopped.workspace_id);
      assert.equal(stopView.generation, 1, 'stopped container must NOT increment destruction generation');
      assert.equal(stopView.connection.state, ChannelState.suspended);
      assert.equal(stopView.connection.code, 'container-stopped');
      assert.throws(() => fx.router.serving(wsStopped.anchor_path), err => err.code === 'container-stopped');

      // Container started again (`docker start`, running:true) -> recovers to connected with generation still 1!
      fx.liveContainers.get('host-1').get(wsStopped.workspace_id).running = true;
      const recStart = await fx.workspaces.reconcile({ host_id: 'host-1' });
      await recStart.settled;
      const startedView = fx.workspaces.get(fx.store.principal, wsStopped.workspace_id);
      assert.equal(startedView.generation, 1);
      assert.equal(startedView.connection.state, ChannelState.connected);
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
      Badge: 'Badge', Button: 'Button', Field: 'Field', TextInput: 'TextInput', Menu: 'Menu', Empty: 'Empty', SectionHead: 'SectionHead',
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
      hostName: id => id, run: async (_k, fn) => fn(), busy: null, load: async () => {}, go: () => {}, intent: null, consumeIntent: () => {},
    });
    const findByTestId = (node, id) => {
      if (!node || typeof node !== 'object') return null;
      if (node.props?.testId === id) return node;
      for (const child of node.children ?? []) { const hit = findByTestId(child, id); if (hit) return hit; }
      return null;
    };
    const btn = findByTestId(tree, 'workspace-reconcile');
    assert.ok(btn, 'expected workspace-reconcile button');
    await btn.props.onClick();
    assert.deepEqual(calls, [{ method: 'workspace.reconcile', payload: { host_id: 'host-filtered-1' } }]);
  });
});

describe('Sandbox path namespace boundary under /workspace/project vs /home/user/project (C)', () => {
  it('distinguishes top-level notes.md vs nested project/notes.md for both anchor and container paths, keeps cwd exact, and enforces strict confinement', async () => {
    const fx = makeReconcileFixture();
    try {
      fx.addHost(
        'host-ws',
        ['/workspace/project', '/workspace/project/project', '/home/user/project', '/home/user/project/project'],
        {
          '/workspace/project/notes.md': 'TOP_LEVEL_WS',
          '/workspace/project/project/notes.md': 'NESTED_FILE_WS',
          '/home/user/project/notes.md': 'TOP_LEVEL_HOME',
          '/home/user/project/project/notes.md': 'NESTED_FILE_HOME',
        },
      );

      for (const [name, rootPath, tag] of [
        ['ws-under-workspace', '/workspace/project', 'WS'],
        ['ws-under-home', '/home/user/project', 'HOME'],
      ]) {
        const ws = await fx.workspaces.create(fx.store.principal, { host_id: 'host-ws', root: rootPath, name, kind: EnvironmentKind.sandbox, image: 'agent-studio-sandbox:test' });
        assert.equal(ws.connection.state, ChannelState.connected, `create failed for ${rootPath}`);
        const reconnected = await fx.workspaces.reconnect(fx.store.principal, ws.workspace_id);
        assert.equal(reconnected.connection.state, ChannelState.connected, `reconnect failed for ${rootPath}`);

        // Wire real routeAgentServices + AgentActTracker to test the exact production call boundary!
        const hostFs = {
          async resolve() { throw new Error('must not hit central fs'); },
          async lstat() { throw new Error('must not hit central fs'); },
          processPath() { throw new Error('must not hit central fs'); },
          async readText() { throw new Error('must not hit central fs'); },
          async writeText() { throw new Error('must not hit central fs'); },
        };
        const hostSubprocess = {
          spawn() { throw new Error('must not hit central subprocess'); },
          spawnTerminal() { throw new Error('must not hit central subprocess'); },
        };
        const acts = createActs({ router: fx.router });
        const routing = routeAgentServices({ fs: hostFs, subprocess: hostSubprocess }, fx.router, acts);
        try {
          const act = { anchor: ws.anchor_path, strict: true };
          await acts.run(act, async () => {
            // 1. Anchor path <anchor>/notes.md -> reads & writes TOP-LEVEL file ONLY.
            const topTarget = await hostFs.resolve(`${ws.anchor_path}/notes.md`, { cwd: ws.anchor_path });
            assert.equal(await hostFs.readText(topTarget), `TOP_LEVEL_${tag}`);
            assert.equal(hostFs.processPath(topTarget), `${ws.anchor_path}/notes.md`);
            await hostFs.writeText(topTarget, `TOP_EDITED_${tag}`);
            assert.equal(fx.filesByHost.get('host-ws').get(`${rootPath}/notes.md`), `TOP_EDITED_${tag}`);
            assert.equal(fx.filesByHost.get('host-ws').get(`${rootPath}/project/notes.md`), `NESTED_FILE_${tag}`);

            // 2. Container-copied path /workspace/project/notes.md -> reads & writes NESTED file ONLY (never top-level!).
            const nestedTarget = await hostFs.resolve('/workspace/project/notes.md', { cwd: ws.anchor_path });
            assert.equal(await hostFs.readText(nestedTarget), `NESTED_FILE_${tag}`);
            assert.equal(hostFs.processPath(nestedTarget), `${ws.anchor_path}/project/notes.md`);
            await hostFs.writeText(nestedTarget, `NESTED_EDITED_${tag}`);
            assert.equal(fx.filesByHost.get('host-ws').get(`${rootPath}/project/notes.md`), `NESTED_EDITED_${tag}`);
            assert.equal(fx.filesByHost.get('host-ws').get(`${rootPath}/notes.md`), `TOP_EDITED_${tag}`);

            // 3. Subprocess cwd: anchor root -> /workspace; container-copied /workspace/project -> /workspace/project (NOT /workspace!).
            fx.execCalls.length = 0;
            const pRoot = hostSubprocess.spawn({ argv: ['pwd'], cwd: ws.anchor_path });
            await pRoot.done;
            const pNested = hostSubprocess.spawn({ argv: ['pwd'], cwd: '/workspace/project' });
            await pNested.done;
            assert.equal(fx.execCalls[0].cwd, '/workspace', `anchor root cwd for ${rootPath}`);
            assert.equal(fx.execCalls[1].cwd, '/workspace/project', `container-copied /workspace/project cwd for ${rootPath} must stay /workspace/project`);
          });
        } finally {
          routing.dispose();
        }
      }

      // Direct DaemonFileSystem & translateContainerCwd confinement checks.
      const env = openDaemonEnvironment({
        daemon: fx.fakeDaemons.get('host-ws'), host_id: 'host-ws', root: '/workspace/project', key: 'ws:direct-check', generation: 1, container_id: 'cid-check',
      });
      assert.equal(translateContainerCwd('/workspace/project', '/workspace'), '/workspace');
      assert.equal(translateContainerCwd('/workspace/project', '/workspace/project'), '/workspace/project');
      assert.equal(translateContainerCwd('/home/user/project', '/home/user/project/src'), '/workspace/src');
      for (const escapePath of ['/workspace/../etc/passwd', '/workspace/project/../../etc/passwd', '/etc/passwd', '../secret.txt']) {
        await assert.rejects(() => env.fs.resolve(escapePath, { cwd: '/workspace' }), err => err.code === 'FS_PERMISSION_DENIED', `resolve(${escapePath})`);
        await assert.rejects(() => env.fs.lstat(escapePath, { cwd: '/workspace' }), err => err.code === 'FS_PERMISSION_DENIED', `lstat(${escapePath})`);
      }
      await env.close();
    } finally {
      await fx.cleanup();
    }
  });
});
