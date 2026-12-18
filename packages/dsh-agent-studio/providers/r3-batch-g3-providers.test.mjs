// Regression tests for Round-3 Batch G3 (#219, #220): WorkspaceProvider & HostProvider lifecycle, identity isolation, and K4 state guards.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HostProvider } from './host-provider.mjs';
import { HOST_IDENTITY_CHANGED, readPendingIdentityWorkspaces } from './host-view.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r3-g3-prov-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedHost(store, {
  host_id = 'host-1', name = 'box-1', state = HostState.ready, identity = 'a'.repeat(64),
  generation = 1, docker_ready = 1, reverse_ws = true, tools = {}, error_code = null,
} = {}) {
  const at = now();
  const toolsObj = reverse_ws ? { reverse_ws: true, daemon_managed: true, ...tools } : { ...tools };
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, '[]', state, generation, identity, HostArch.amd64, docker_ready, JSON.stringify(toolsObj), error_code, at, at);
}

function seedWorkspace(store, dir, {
  workspace_id = 'ws-1', host_id = 'host-1', name = 'proj', kind = EnvironmentKind.host,
  root = '/srv/proj', container_id = null, dsh_workspace_id = 'dsh-1', generation = 1,
  state = EnvironmentState.ready, tombstone = 0, error_code = null,
} = {}) {
  const at = now();
  const anchor = join(dir, 'anchors', workspace_id, name);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,dsh_workspace_id,generation,state,tombstone,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(workspace_id, store.principal, name, host_id, kind, root, container_id, anchor, dsh_workspace_id, generation, state, tombstone, error_code, at, at);
  return anchor;
}

function makeFakeEnv(hostsMap, { key, host_id, generation = 1, root = '/srv/proj', daemon, onClose } = {}) {
  const env = {
    key, host_id, generation, root, daemon, isolation: 'none',
    fs: { resolve: async () => root, stat: async () => ({ type: 'directory' }) },
    subprocess: { spawn() {} }, sandbox: {}, sandboxPolicy: {}, executables: {},
    lost: new Promise(() => {}),
    async close() {
      onClose?.();
      if (hostsMap.get(key) === env) hostsMap.delete(key);
    },
  };
  hostsMap.set(key, env);
  return env;
}

describe('R3 Batch G3 (#219): I4 identity-isolation race & onHostEvent suspension', () => {
  it('blocks mid-connect identity replacement in openAndBind and only clears pending marker when allowReplacedIdentity=true and identity still matches', async t => {
    const { dir, store } = makeTempEnv(t);
    const idA = 'a'.repeat(64), idB = 'b'.repeat(64), idC = 'c'.repeat(64);
    seedHost(store, { host_id: 'h-id', name: 'hid', identity: idA, generation: 1 });
    const anchor = seedWorkspace(store, dir, { workspace_id: 'ws-id', host_id: 'h-id', generation: 1 });

    const router = new SessionRouter();
    const envMap = new Map();
    const daemon = { attachActiveRuns: async () => {} };
    let onOpenHook = null;
    let onReconcileHook = null;
    const hosts = {
      environments: envMap,
      onEvent: () => () => {},
      async openEnvironment(_p, { key, root }) {
        if (onOpenHook) await onOpenHook();
        return makeFakeEnv(envMap, { key, host_id: 'h-id', root, daemon });
      },
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-x' }), delete: async () => {} },
      daemons: { getClient: () => daemon },
      getCoordinator: () => ({ reconcileEnvironment: async () => { if (onReconcileHook) await onReconcileHook(); } }),
    });
    t.after(() => wp.dispose());

    // 1. Host identity & generation change silently during openEnvironment (before hostNow check).
    onOpenHook = () => {
      store.db.prepare('UPDATE hosts SET identity=?,generation=?,tools_json=? WHERE host_id=?')
        .run(idB, 2, JSON.stringify({ reverse_ws: true, pending_identity_workspaces: { 'ws-id': idA } }), 'h-id');
    };
    await assert.rejects(() => wp.connect('ws-id'), err => err instanceof StudioError && err.code === HOST_IDENTITY_CHANGED);
    assert.equal(router.workspaces.get(anchor)?.unavailable, HOST_IDENTITY_CHANGED);
    assert.equal(wp.state.get('ws-id')?.state, ChannelState.suspended);
    assert.equal(readPendingIdentityWorkspaces(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-id').tools_json)['ws-id'], idA);

    // 2. Subsequent auto-connect (allowReplacedIdentity=false) still refuses and leaves pending marker intact.
    onOpenHook = null;
    await assert.rejects(() => wp.connect('ws-id'), err => err.code === HOST_IDENTITY_CHANGED);
    assert.equal(readPendingIdentityWorkspaces(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-id').tools_json)['ws-id'], idA);

    // 3. Explicit reconnect (allowReplacedIdentity=true) aborts without clearing if a SECOND replacement lands during reconcileEnvironment.
    onReconcileHook = () => {
      store.db.prepare('UPDATE hosts SET identity=?,generation=?,tools_json=? WHERE host_id=?')
        .run(idC, 3, JSON.stringify({ reverse_ws: true, pending_identity_workspaces: { 'ws-id': idA } }), 'h-id');
    };
    await assert.rejects(() => wp.connect('ws-id', { allowReplacedIdentity: true }), err => err.code === HOST_IDENTITY_CHANGED);
    assert.equal(readPendingIdentityWorkspaces(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-id').tools_json)['ws-id'], idA);

    // 4. Once identity is stable, explicit reconnect succeeds and clears pending_identity_workspaces['ws-id'].
    onReconcileHook = null;
    await wp.connect('ws-id', { allowReplacedIdentity: true });
    assert.equal(wp.state.get('ws-id')?.state, ChannelState.connected);
    assert.equal(readPendingIdentityWorkspaces(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-id').tools_json)['ws-id'], undefined);
  });

  it('onHostEvent generation bump suspends creating and ready workspaces while preserving remove-pending code and skipping removed', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-ev', name: 'hev', generation: 1 });
    const aCreating = seedWorkspace(store, dir, { workspace_id: 'ws-c', host_id: 'h-ev', name: 'c', root: '/srv/c', state: EnvironmentState.creating, generation: 1 });
    const aReady = seedWorkspace(store, dir, { workspace_id: 'ws-r', host_id: 'h-ev', name: 'r', root: '/srv/r', state: EnvironmentState.ready, generation: 1 });
    const aPending = seedWorkspace(store, dir, { workspace_id: 'ws-p', host_id: 'h-ev', name: 'p', root: '/srv/p', state: EnvironmentState.unknown, error_code: 'remove-result-unknown', generation: 1 });
    seedWorkspace(store, dir, { workspace_id: 'ws-d', host_id: 'h-ev', name: 'd', root: '/srv/d', state: EnvironmentState.removed, tombstone: 1, generation: 1 });

    let listener;
    const router = new SessionRouter();
    const wp = new WorkspaceProvider({
      store, router, anchorsRoot: join(dir, 'anchors'),
      hosts: { environments: new Map(), onEvent: fn => { listener = fn; return () => {}; } },
      registry: { create: async () => ({ id: 'dsh' }), delete: async () => {} },
    });
    t.after(() => wp.dispose());

    listener({ type: 'generation', host_id: 'h-ev', generation: 2 });

    const rows = Object.fromEntries(store.db.prepare('SELECT workspace_id,generation FROM workspaces').all().map(r => [r.workspace_id, r.generation]));
    assert.equal(rows['ws-c'], 3);
    assert.equal(rows['ws-r'], 3);
    assert.equal(rows['ws-p'], 3);
    assert.equal(rows['ws-d'], 1);
    assert.equal(router.workspaces.get(aCreating)?.unavailable, HOST_IDENTITY_CHANGED);
    assert.equal(router.workspaces.get(aReady)?.unavailable, HOST_IDENTITY_CHANGED);
    assert.equal(router.workspaces.get(aPending)?.unavailable, 'remove-result-unknown');
    assert.equal(wp.state.get('ws-c')?.code, HOST_IDENTITY_CHANGED);
  });
});

describe('R3 Batch G3 (#219): WorkspaceProvider concurrent create / remove / reconcile / openAndBind races', () => {
  it('marks pre-createSandbox ensureConnected failure as failed (not unknown)', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-pre', name: 'hpre' });
    const router = new SessionRouter();
    const wp = new WorkspaceProvider({
      store, router, anchorsRoot: join(dir, 'anchors'),
      hosts: { environments: new Map(), onEvent: () => () => {}, get: () => ({ host_id: 'h-pre', state: HostState.ready, generation: 1, docker_ready: true }) },
      registry: { create: async () => ({ id: 'dsh-1' }), delete: async () => {} },
      daemons: {
        getClient: () => undefined,
        ensureConnected: async () => { throw new StudioError('daemon-disconnected', 'connect dropped before createSandbox'); },
      },
    });
    t.after(() => wp.dispose());

    await assert.rejects(
      () => wp.create(store.principal, { host_id: 'h-pre', root: '/srv/pre', name: 'pre', kind: EnvironmentKind.sandbox, image: 'img:1' }),
      err => err.code === 'daemon-disconnected',
    );
    const row = store.db.prepare('SELECT state,error_code,container_id,tombstone FROM workspaces WHERE name=?').get('pre');
    assert.equal(row.state, EnvironmentState.failed);
    assert.equal(row.error_code, 'daemon-disconnected');
    assert.equal(row.container_id, null);
    assert.equal(row.tombstone, 0);
  });

  it('create() failure cleanup uses fresh daemons.getClient and never resurrects a concurrently removed tombstone', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-tomb', name: 'htomb' });
    const router = new SessionRouter();
    const envMap = new Map();
    const removedBy = [];
    const oldClient = {
      async createSandbox() { return { container_id: 'cid-tomb-1' }; },
      async inspectSandbox() { return { exists: true, running: true }; },
      async attachActiveRuns() {},
      async removeSandbox(cid) { removedBy.push(['old', cid]); },
    };
    let createdWsId = null;
    const freshClient = {
      async removeSandbox(cid) {
        removedBy.push(['fresh', cid]);
        // Simulate concurrent remove() finalizing tombstone while create() cleanup is awaiting removeSandbox!
        store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL WHERE workspace_id=?').run(EnvironmentState.removed, createdWsId);
        throw new StudioError('daemon-timeout', 'cleanup rpc timed out');
      },
    };
    let activeClient = oldClient;
    const hosts = {
      environments: envMap,
      onEvent: () => () => {},
      get: () => ({ host_id: 'h-tomb', state: HostState.ready, generation: 1, docker_ready: true }),
      async openEnvironment(_p, { key, root }) { return makeFakeEnv(envMap, { key, host_id: 'h-tomb', root, daemon: oldClient }); },
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: {
        async create() {
          createdWsId = store.db.prepare('SELECT workspace_id FROM workspaces WHERE name=?').get('tomb-race').workspace_id;
          activeClient = freshClient;
          throw new Error('registry-unavailable');
        },
        async delete() {},
      },
      daemons: { getClient: () => activeClient, ensureConnected: async () => activeClient },
    });
    t.after(() => wp.dispose());

    await assert.rejects(
      () => wp.create(store.principal, { host_id: 'h-tomb', root: '/srv/tomb', name: 'tomb-race', kind: EnvironmentKind.sandbox, image: 'img:1' }),
      /registry-unavailable/,
    );
    assert.deepEqual(removedBy, [['fresh', 'cid-tomb-1']]);
    const row = store.db.prepare('SELECT state,tombstone,anchor_path FROM workspaces WHERE workspace_id=?').get(createdWsId);
    assert.equal(row.state, EnvironmentState.removed);
    assert.equal(row.tombstone, 1);
    assert.equal(router.workspaces.get(row.anchor_path)?.unavailable, 'workspace-removed');
    assert.equal(wp.state.has(createdWsId), false);
    assert.ok(store.db.prepare("SELECT 1 FROM audit_events WHERE action='workspace.create_cleanup_orphaned' AND resource_id=?").get(createdWsId));
  });

  it('remove() closes live channel before removeSandbox and openAndBind aborts cleanly if remove() runs mid-connect', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-rm', name: 'hrm' });
    const router = new SessionRouter();
    const envMap = new Map();
    const order = [];
    let removeErr = new StudioError('daemon-timeout', 'remove timed out');
    const daemon = {
      async createSandbox() { return { container_id: `cid-rm-${order.length + 1}` }; },
      async inspectSandbox() { return { exists: true, running: true }; },
      async attachActiveRuns() {},
      async removeSandbox() { order.push('removeSandbox'); if (removeErr) throw removeErr; },
    };
    const hosts = {
      environments: envMap,
      onEvent: () => () => {},
      get: () => ({ host_id: 'h-rm', state: HostState.ready, generation: 1, docker_ready: true }),
      async openEnvironment(_p, { key, root }) {
        return makeFakeEnv(envMap, { key, host_id: 'h-rm', root, daemon, onClose: () => order.push(`close:${key}`) });
      },
    };
    let recGate = null;
    let recEntered = null;
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: `dsh-${Math.random()}` }), delete: async () => {} },
      daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
      getCoordinator: () => ({
        async reconcileEnvironment() {
          if (recEntered) recEntered();
          if (recGate) await recGate;
        },
      }),
    });
    t.after(() => wp.dispose());

    // Part A: remove() closes channel BEFORE removeSandbox and stays suspended on failure.
    const ws1 = await wp.create(store.principal, { host_id: 'h-rm', root: '/srv/rm1', name: 'rm1', kind: EnvironmentKind.sandbox, image: 'img:1' });
    order.length = 0;
    await assert.rejects(() => wp.remove(store.principal, ws1.workspace_id), err => err.code === 'environment-result-unknown');
    assert.ok(order.indexOf(`close:ws:${ws1.workspace_id}`) !== -1);
    assert.ok(order.indexOf(`close:ws:${ws1.workspace_id}`) < order.indexOf('removeSandbox'), `expected close before removeSandbox, got ${order.join(',')}`);
    assert.equal(wp.state.get(ws1.workspace_id)?.state, ChannelState.suspended);
    assert.equal(wp.state.get(ws1.workspace_id)?.code, 'remove-result-unknown');
    assert.equal(router.workspaces.get(ws1.anchor_path)?.unavailable, 'remove-result-unknown');

    // Part B: concurrent remove() during openAndBind's reconcileEnvironment never leaves channel connected.
    const ws2 = await wp.create(store.principal, { host_id: 'h-rm', root: '/srv/rm2', name: 'rm2', kind: EnvironmentKind.sandbox, image: 'img:1' });
    await wp.close(ws2.workspace_id);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    recEntered = entered.resolve;
    recGate = release.promise;
    const connP = wp.connect(ws2.workspace_id);
    await entered.promise;
    await assert.rejects(() => wp.remove(store.principal, ws2.workspace_id), err => err.code === 'environment-result-unknown');
    release.resolve();
    await assert.rejects(() => connP, err => err.code === 'workspace-not-found');
    assert.equal(wp.state.get(ws2.workspace_id)?.state, ChannelState.suspended);
    assert.equal(wp.state.get(ws2.workspace_id)?.code, 'remove-result-unknown');
    assert.equal(router.workspaces.get(ws2.anchor_path)?.unavailable, 'remove-result-unknown');
  });

  it('reconcile() skips draining a remove-pending workspace if remove() starts while listSandboxes is in flight', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-rec', name: 'hrec' });
    seedWorkspace(store, dir, {
      workspace_id: 'ws-rec', host_id: 'h-rec', name: 'rec', kind: EnvironmentKind.sandbox,
      container_id: 'cid-rec', dsh_workspace_id: null, state: EnvironmentState.unknown, error_code: 'remove-result-unknown',
    });

    const listStarted = Promise.withResolvers();
    const releaseList = Promise.withResolvers();
    const rmStarted = Promise.withResolvers();
    const releaseRm = Promise.withResolvers();
    const daemon = {
      async listSandboxes() { listStarted.resolve(); await releaseList.promise; return { containers: [] }; },
      async removeSandbox() { rmStarted.resolve(); await releaseRm.promise; },
    };
    const router = new SessionRouter();
    const wp = new WorkspaceProvider({
      store, router, anchorsRoot: join(dir, 'anchors'),
      hosts: { environments: new Map(), onEvent: () => () => {} },
      registry: { create: async () => ({ id: 'dsh-x' }), delete: async () => {} },
      daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
    });
    t.after(() => wp.dispose());

    const recP = wp.reconcile();
    await listStarted.promise;
    const rmP = wp.remove(store.principal, 'ws-rec');
    await rmStarted.promise;

    releaseList.resolve();
    const rec = await recP;
    await rec.settled;
    assert.equal(rec.reconciled, 0, 'reconcile must not drain a workspace actively inside remove()');
    let row = store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get('ws-rec');
    assert.equal(row.state, EnvironmentState.unknown);
    assert.equal(row.tombstone, 0);

    releaseRm.resolve();
    await rmP;
    row = store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get('ws-rec');
    assert.equal(row.state, EnvironmentState.removed);
    assert.equal(row.tombstone, 1);
  });
});

describe('R3 Batch G3 (#220): HostProvider.refresh K4 HostState guards', () => {
  it('refuses refreshing hosts in registering state and never resurrects a host removed concurrently during probe', async t => {
    const { dir, store } = makeTempEnv(t);
    const fakeModules = join(dir, 'modules');
    mkdirSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib'), { recursive: true });
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-ssh', version: '0.1.0' }));
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib', 'helper.js'), '// stub\n');

    const idA = 'a'.repeat(64);
    seedHost(store, { host_id: 'h-reg-ssh', name: 'reg-ssh', state: HostState.registering, reverse_ws: false });
    seedHost(store, { host_id: 'h-reg-ws', name: 'reg-ws', state: HostState.registering, reverse_ws: true });
    seedHost(store, { host_id: 'h-rm-ws', name: 'rm-ws', state: HostState.ready, identity: idA, reverse_ws: true });
    seedHost(store, { host_id: 'h-rm-ssh', name: 'rm-ssh', state: HostState.ready, identity: idA, reverse_ws: false });

    let probeCalls = 0;
    const daemonMap = new Map([
      ['h-reg-ws', { info: async () => { probeCalls += 1; return { identity: idA }; } }],
      ['h-rm-ws', {
        info: async () => {
          store.db.prepare('UPDATE hosts SET state=? WHERE host_id=?').run(HostState.removed, 'h-rm-ws');
          return { identity: idA, arch: HostArch.amd64, hostname: 'box', docker: { available: true }, tools: {} };
        },
      }],
    ]);
    const hosts = new HostProvider({
      store, modules: fakeModules, residentSearch: false,
      getDaemon: hid => daemonMap.get(hid),
      provision: async alias => {
        if (alias === 'reg-ssh') { probeCalls += 1; throw new Error('must not probe registering host'); }
        store.db.prepare('UPDATE hosts SET state=? WHERE host_id=?').run(HostState.removed, 'h-rm-ssh');
        return {
          version: '0.1.0', helper: '/h/helper', sha256: '0'.repeat(64), node: '/usr/bin/node', nodeVersion: 'v24.0.0',
          identity: idA, hostname: 'box', platform: 'Linux x86_64', tools: {},
        };
      },
    });
    t.after(() => hosts.dispose());

    await assert.rejects(() => hosts.refresh(store.principal, 'h-reg-ssh'), err => err instanceof StudioError && err.code === 'host-registering');
    await assert.rejects(() => hosts.refresh(store.principal, 'h-reg-ws'), err => err instanceof StudioError && err.code === 'host-registering');
    assert.equal(probeCalls, 0);

    await assert.rejects(() => hosts.refresh(store.principal, 'h-rm-ws'), err => err instanceof StudioError && err.code === 'host-not-found');
    assert.equal(store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get('h-rm-ws').state, HostState.removed);

    await assert.rejects(() => hosts.refresh(store.principal, 'h-rm-ssh'), err => err instanceof StudioError && err.code === 'host-not-found');
    assert.equal(store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get('h-rm-ssh').state, HostState.removed);
  });
});
