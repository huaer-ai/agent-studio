// Round-5 Batch I2 (#236): HostProvider/host-view I4 TOCTOU guards, preserveProcesses dispose,
// WorkspaceProvider fault-isolated sandbox reconcile, dispose() awaiting reconcileChain, and reconnectHost disposed guard.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HOST_IDENTITY_CHANGED, recordIdentityMismatchOnce } from './host-view.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const ID_C = 'c'.repeat(64);

function makeTempEnv(t, prefix = 'as-r5-i2-prov-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedHost(store, {
  host_id = 'host-1', name = 'box-1', state = HostState.ready, identity = ID_A,
  generation = 1, docker_ready = 1, reverse_ws = true, error_code = null,
} = {}) {
  const at = now();
  const toolsObj = reverse_ws ? { reverse_ws: true, daemon_managed: true } : {};
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, '[]', state, generation, identity, HostArch.amd64, docker_ready, JSON.stringify(toolsObj), error_code, at, at);
}

function seedWorkspace(store, {
  workspace_id, name, host_id = 'host-1', kind = EnvironmentKind.sandbox, remote_root,
  anchor_path, container_id = null, dsh_workspace_id = null, generation = 1,
  state = EnvironmentState.unknown, tombstone = 0, error_code = null,
}) {
  const at = now();
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,dsh_workspace_id,generation,state,tombstone,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(workspace_id, store.principal, name, host_id, kind, remote_root, container_id, anchor_path, dsh_workspace_id, generation, state, tombstone, error_code, at, at);
}

function makeMockDaemon({ infoImpl = async () => ({ identity: ID_A }) } = {}) {
  const closeListeners = new Set();
  const notifListeners = new Map();
  const kills = [];
  const daemon = {
    closed: false,
    kills,
    info: infoImpl,
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
    onNotification(method, fn) {
      let set = notifListeners.get(method);
      if (!set) { set = new Set(); notifListeners.set(method, set); }
      set.add(fn);
      return () => set.delete(fn);
    },
    async execStart() { return { pid: 4242 }; },
    async execKill(id, grace) { kills.push({ id, grace }); return { ok: true }; },
    triggerClose(reason = 'socket-closed') {
      daemon.closed = true;
      for (const fn of [...closeListeners]) fn(reason);
    },
  };
  return daemon;
}

describe('R5 Batch I2 (#236): recordIdentityMismatchOnce & HostProvider identity TOCTOU guards', () => {
  it('recordIdentityMismatchOnce ignores stale expected identity after concurrent refresh without DB or audit writes', t => {
    const { store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-stale', name: 'hstale', identity: ID_B, generation: 2, error_code: null });

    const r1 = recordIdentityMismatchOnce(store, {
      host_id: 'h-stale', principal_id: store.principal, expected: ID_A, found: ID_B, transport: 'daemon',
    });
    assert.deepEqual(r1, { nextGen: null, repeated: true, stale: true });

    const r2 = recordIdentityMismatchOnce(store, {
      host_id: 'h-stale', principal_id: store.principal, expected: ID_A, found: ID_C, transport: 'daemon',
    });
    assert.deepEqual(r2, { nextGen: null, repeated: true, stale: true });

    const row = store.db.prepare('SELECT identity,generation,error_code FROM hosts WHERE host_id=?').get('h-stale');
    assert.deepEqual({ ...row }, { identity: ID_B, generation: 2, error_code: null });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='host.identity'").get().n, 0);

    // Genuine mismatch against current identity still increments generation once and records audit.
    const r3 = recordIdentityMismatchOnce(store, {
      host_id: 'h-stale', principal_id: store.principal, expected: ID_B, found: ID_C, transport: 'daemon',
    });
    assert.deepEqual(r3, { nextGen: 3, repeated: false, stale: false });
    const after = store.db.prepare('SELECT generation,error_code FROM hosts WHERE host_id=?').get('h-stale');
    assert.deepEqual({ ...after }, { generation: 3, error_code: HOST_IDENTITY_CHANGED });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='host.identity'").get().n, 1);
  });

  it('#verifyOpenIdentity re-reads live host row after async probe and never closes healthy envs on concurrent refresh', async t => {
    const { store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-ref', name: 'href', identity: ID_A, generation: 1, reverse_ws: true });

    let probeMode = 'refresh-match';
    const daemon = makeMockDaemon({
      infoImpl: async () => {
        // Simulate concurrent host.refresh accepting ID_B at generation 2 while probe is in flight.
        store.db.prepare('UPDATE hosts SET identity=?,generation=?,error_code=NULL WHERE host_id=?').run(ID_B, 2, 'h-ref');
        return { identity: probeMode === 'refresh-match' ? ID_B : ID_C };
      },
    });
    const events = [];
    const hosts = new HostProvider({ store, residentSearch: false, getDaemon: () => daemon });
    hosts.onEvent(ev => events.push(ev));
    t.after(() => hosts.dispose({ preserveProcesses: true }));

    let healthyClosed = false;
    hosts.environments.set('ws:healthy', {
      key: 'ws:healthy', host_id: 'h-ref', generation: 2,
      async close() { healthyClosed = true; hosts.environments.delete('ws:healthy'); },
    });

    // Case 1: probe returns refreshed ID_B -> succeeds at generation 2 without mismatch or closing healthy env.
    const env = await hosts.openEnvironment(store.principal, { host_id: 'h-ref', root: '/srv/a', key: 'ws:a' });
    assert.equal(env.generation, 2);
    assert.equal(daemon._verifiedIdentity, ID_B);
    assert.equal(healthyClosed, false);
    assert.deepEqual(events, []);
    assert.equal(store.db.prepare('SELECT error_code FROM hosts WHERE host_id=?').get('h-ref').error_code, null);
    await env.close({ preserveProcesses: true });

    // Case 2: reset host to ID_A, concurrent refresh moves DB to ID_B while stale probe returns ID_C -> rejects open, keeps DB & healthy env clean.
    store.db.prepare('UPDATE hosts SET identity=?,generation=?,error_code=NULL WHERE host_id=?').run(ID_A, 1, 'h-ref');
    delete daemon._verifiedIdentity;
    probeMode = 'refresh-stale';
    await assert.rejects(
      () => hosts.openEnvironment(store.principal, { host_id: 'h-ref', root: '/srv/b', key: 'ws:b' }),
      err => err instanceof StudioError && err.code === HOST_IDENTITY_CHANGED,
    );
    assert.equal(healthyClosed, false);
    assert.deepEqual(events, []);
    const row = store.db.prepare('SELECT identity,generation,error_code FROM hosts WHERE host_id=?').get('h-ref');
    assert.deepEqual({ ...row }, { identity: ID_B, generation: 2, error_code: null });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='host.identity'").get().n, 0);
  });

  it('#clearIdentityMismatchError constrains UPDATE by identity and generation', async t => {
    const { store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-clr', name: 'hclr', identity: ID_A, generation: 1, reverse_ws: false });

    let bumpDuringProbe = true;
    const hosts = new HostProvider({
      store, residentSearch: false,
      identity: async () => {
        if (bumpDuringProbe) {
          // Concurrent mismatch advances generation 1 -> 2 and marks host-identity-changed.
          store.db.prepare('UPDATE hosts SET generation=2,error_code=? WHERE host_id=?').run(HOST_IDENTITY_CHANGED, 'h-clr');
        }
        return ID_A;
      },
      open: async () => ({
        fs: {}, subprocess: {}, sandbox: {}, connection: {},
        lost: new Promise(() => {}),
        close: async () => {},
      }),
    });
    t.after(() => hosts.dispose());

    const env1 = await hosts.openEnvironment(store.principal, { host_id: 'h-clr', root: '/srv/1', key: 'ws:1' });
    await env1.close();
    const afterStale = store.db.prepare('SELECT generation,error_code FROM hosts WHERE host_id=?').get('h-clr');
    assert.deepEqual({ ...afterStale }, { generation: 2, error_code: HOST_IDENTITY_CHANGED });

    // A fresh open starting at generation 2 observing ID_A legitimately clears host-identity-changed.
    bumpDuringProbe = false;
    const env2 = await hosts.openEnvironment(store.principal, { host_id: 'h-clr', root: '/srv/2', key: 'ws:2' });
    await env2.close();
    const afterFresh = store.db.prepare('SELECT generation,error_code FROM hosts WHERE host_id=?').get('h-clr');
    assert.deepEqual({ ...afterFresh }, { generation: 2, error_code: null });
  });

  it('HostProvider.dispose({ preserveProcesses: true }) unsubscribes onClose without killing daemon processes', async t => {
    const { store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-pres', name: 'hpres', identity: ID_A, reverse_ws: true });
    const daemon = makeMockDaemon({ infoImpl: async () => ({ identity: ID_A }) });
    const events = [];
    const hosts = new HostProvider({ store, residentSearch: false, getDaemon: () => daemon });
    hosts.onEvent(ev => events.push(ev));

    const env = await hosts.openEnvironment(store.principal, { host_id: 'h-pres', root: '/srv/p', key: 'ws:p' });
    const proc = env.subprocess.spawn({ argv: ['sleep', '60'], cwd: '/srv/p', stdio: {} });
    await proc.started;

    await hosts.dispose({ preserveProcesses: true });
    assert.equal(daemon.kills.length, 0, 'preserveProcesses must not send exec.kill');
    daemon.triggerClose('hub-shutdown');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.filter(e => e.type === 'lost').length, 0, 'dispose must unsubscribe lost listener');
  });
});

describe('R5 Batch I2 (#236): WorkspaceProvider reconcile resilience, dispose() & reconnectHost guards', () => {
  it('isolates ENOENT race and registry errors in #reconcileSandboxRow without aborting remaining rows', async t => {
    const { dir, store } = makeTempEnv(t);
    const anchorsRoot = join(dir, 'anchors');
    seedHost(store, { host_id: 'h-rec', name: 'hrec', identity: ID_A, reverse_ws: true });

    const aRace = join(anchorsRoot, 'ws-race', 'race');
    const aErr = join(anchorsRoot, 'ws-err', 'err');
    const aOk = join(anchorsRoot, 'ws-ok', 'ok');
    const aBad = join(anchorsRoot, 'ws-bad', 'bad');
    const aReady = join(anchorsRoot, 'ws-ready', 'ready');
    seedWorkspace(store, { workspace_id: 'ws-race', name: 'race', host_id: 'h-rec', remote_root: '/srv/race', anchor_path: aRace, state: EnvironmentState.unknown });
    seedWorkspace(store, { workspace_id: 'ws-err', name: 'err', host_id: 'h-rec', remote_root: '/srv/err', anchor_path: aErr, state: EnvironmentState.unknown });
    seedWorkspace(store, { workspace_id: 'ws-ok', name: 'ok', host_id: 'h-rec', remote_root: '/srv/ok', anchor_path: aOk, state: EnvironmentState.unknown });
    seedWorkspace(store, { workspace_id: 'ws-bad', name: 'bad', host_id: 'h-rec', kind: EnvironmentKind.host, remote_root: '/srv/bad', anchor_path: aBad, state: EnvironmentState.failed, error_code: 'host-create-interrupted' });
    seedWorkspace(store, { workspace_id: 'ws-ready', name: 'ready', host_id: 'h-rec', kind: EnvironmentKind.host, remote_root: '/srv/ready', anchor_path: aReady, state: EnvironmentState.ready, dsh_workspace_id: 'dsh-ready' });
    mkdirSync(aReady, { recursive: true });

    const router = new SessionRouter();
    const envMap = new Map();
    const daemon = {
      closed: false,
      attachActiveRuns: async () => {},
      async listSandboxes() {
        return {
          containers: [
            { env_id: 'ws-race', container_id: 'cid-race', owner: store.principal, generation: 1, running: true },
            { env_id: 'ws-err', container_id: 'cid-err', owner: store.principal, generation: 1, running: true },
            { env_id: 'ws-ok', container_id: 'cid-ok', owner: store.principal, generation: 1, running: true },
          ],
        };
      },
      async inspectSandbox() { return { exists: true, running: true }; },
    };
    const hosts = {
      environments: envMap,
      onEvent: () => () => {},
      get: () => ({ host_id: 'h-rec', identity: ID_A, state: HostState.ready, generation: 1, docker_ready: true }),
      async openEnvironment(_p, { key, root }) {
        const env = {
          key, host_id: 'h-rec', generation: 1, root, daemon, isolation: 'none',
          fs: { resolve: async () => root, stat: async () => ({ type: 'directory' }) },
          subprocess: { spawn() {} }, sandbox: {}, executables: {},
          lost: new Promise(() => {}),
          async close() { if (envMap.get(key) === env) envMap.delete(key); },
        };
        envMap.set(key, env);
        return env;
      },
    };
    const registry = {
      async create(anchor, name) {
        if (name === 'race') {
          // Simulate concurrent workspace.remove() marking row removed before registry.create fails with ENOENT.
          store.db.prepare('UPDATE workspaces SET state=?,tombstone=1 WHERE workspace_id=?').run(EnvironmentState.removed, 'ws-race');
          throw Object.assign(new Error('ENOENT: anchor vanished'), { code: 'ENOENT' });
        }
        if (name === 'err') throw new Error('registry-temporary-failure');
        return { id: `dsh-${name}` };
      },
      async delete() {},
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, registry, anchorsRoot,
      daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
    });
    t.after(() => wp.dispose());

    const res = await wp.reconcile();
    await res.settled;

    assert.equal(res.reconciled, 1, 'ws-ok must still promote despite earlier row failures');
    assert.equal(existsSync(join(anchorsRoot, 'ws-race')), false, 'removed race anchor home must be cleaned up');
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE resource_id='ws-race' AND outcome='error'").get().n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE resource_id='ws-err' AND action='workspace.reconcile' AND outcome='error'").get().n, 1);
    assert.equal(store.db.prepare('SELECT state,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get('ws-ok').state, EnvironmentState.ready);
    assert.equal(router.workspaces.get(aBad)?.unavailable, 'host-create-interrupted');
    assert.equal(wp.state.get('ws-ready')?.state, ChannelState.connected);
    assert.equal(wp.state.get('ws-ok')?.state, ChannelState.connected);
  });

  it('dispose() awaits in-flight reconcileChain and reconnectHost aborts if disposed during profiles.refresh()', async t => {
    const { dir, store } = makeTempEnv(t);
    const anchorsRoot = join(dir, 'anchors');
    seedHost(store, { host_id: 'h-disp', name: 'hdisp', identity: ID_A, reverse_ws: true });
    const anchor = join(anchorsRoot, 'ws-d1', 'd1');
    seedWorkspace(store, { workspace_id: 'ws-d1', name: 'd1', host_id: 'h-disp', remote_root: '/srv/d1', anchor_path: anchor, state: EnvironmentState.unknown });

    const listEntered = Promise.withResolvers();
    const listRelease = Promise.withResolvers();
    const daemon = {
      closed: false,
      async listSandboxes() { listEntered.resolve(); await listRelease.promise; return { containers: [] }; },
    };
    const router = new SessionRouter();
    const wp = new WorkspaceProvider({
      store, router, anchorsRoot,
      hosts: { environments: new Map(), onEvent: () => () => {} },
      registry: { create: async () => ({ id: 'dsh-1' }), delete: async () => {} },
      daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
    });

    const recP = wp.reconcile();
    await listEntered.promise;
    let disposeDone = false;
    const dispP = wp.dispose().then(() => { disposeDone = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposeDone, false, 'dispose() must wait for active reconcileChain');
    listRelease.resolve();
    await Promise.all([recP, dispP]);
    assert.equal(disposeDone, true);

    // Part 2: reconnectHost must not bind/open if disposed while awaiting profiles.refresh().
    const anchor2 = join(anchorsRoot, 'ws-d2', 'd2');
    seedWorkspace(store, { workspace_id: 'ws-d2', name: 'd2', host_id: 'h-disp', kind: EnvironmentKind.host, remote_root: '/srv/d2', anchor_path: anchor2, state: EnvironmentState.ready, dsh_workspace_id: 'dsh-d2' });
    const refEntered = Promise.withResolvers();
    const refRelease = Promise.withResolvers();
    let bindCalls = 0;
    let openCalls = 0;
    const router2 = new SessionRouter();
    const origBind = router2.bindWorkspace.bind(router2);
    router2.bindWorkspace = (...args) => { bindCalls += 1; return origBind(...args); };
    const envMap2 = new Map();
    envMap2.set('ws:ws-d2', {
      key: 'ws:ws-d2', host_id: 'h-disp', generation: 1, root: '/srv/d2', daemon: { closed: false },
      fs: {}, subprocess: {}, sandbox: {}, executables: {}, close: async () => {},
    });
    const wp2 = new WorkspaceProvider({
      store, router: router2, anchorsRoot,
      hosts: { environments: envMap2, onEvent: () => () => {}, openEnvironment: async () => { openCalls += 1; } },
      profiles: { async refresh() { refEntered.resolve(); await refRelease.promise; } },
      registry: { create: async () => ({ id: 'dsh-2' }), delete: async () => {} },
    });
    wp2.setConnection('ws-d2', ChannelState.connected);

    const rhP = wp2.reconnectHost('h-disp');
    await refEntered.promise;
    await wp2.dispose();
    refRelease.resolve();
    await rhP;
    assert.equal(bindCalls, 0, 'reconnectHost must not rebind after dispose()');
    assert.equal(openCalls, 0, 'reconnectHost must not openEnvironment after dispose()');
  });
});
