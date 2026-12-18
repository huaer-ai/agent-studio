// Regression tests for Round-4 Batch H3 (#229, #230): WorkspaceProvider I6 no-resurrection & unseen-container cleanup,
// removingIds guards in openAndBind/reconnect/schedule, and HostProvider.refresh custom install_root preservation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-h3-prov-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedHost(store, {
  host_id = 'host-1', name = 'box-1', state = HostState.ready, identity = 'a'.repeat(64),
  generation = 1, docker_ready = 1, reverse_ws = true,
} = {}) {
  const at = now();
  const toolsObj = reverse_ws ? { reverse_ws: true, daemon_managed: true } : {};
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, '[]', state, generation, identity, HostArch.amd64, docker_ready, JSON.stringify(toolsObj), at, at);
}

function makeFakeEnv(hostsMap, { key, host_id, generation = 1, root = '/srv/proj', daemon } = {}) {
  const env = {
    key, host_id, generation, root, daemon, isolation: 'none',
    fs: { resolve: async () => root, stat: async () => ({ type: 'directory' }) },
    subprocess: { spawn() {} }, sandbox: {}, sandboxPolicy: {}, executables: {},
    lost: new Promise(() => {}),
    async close() { if (hostsMap.get(key) === env) hostsMap.delete(key); },
  };
  hostsMap.set(key, env);
  return env;
}

describe('R4 Batch H3 (#229): WorkspaceProvider unseen container cleanup & I6 removed-host protection', () => {
  it('persists pending cleanup when createSandbox returns an unseen container after concurrent remove() and cleanup fails', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-unseen', name: 'hunseen' });
    const router = new SessionRouter();
    let createdWsId = null;
    const daemon = {
      async createSandbox({ env_id }) {
        createdWsId = env_id;
        // Concurrent remove() completes while createSandbox is in flight (container_id is still NULL in DB!).
        store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL WHERE workspace_id=?')
          .run(EnvironmentState.removed, env_id);
        return { container_id: 'cid-unseen-1' };
      },
      async removeSandbox() { throw new StudioError('daemon-timeout', 'cleanup timed out'); },
    };
    const wp = new WorkspaceProvider({
      store, router, anchorsRoot: join(dir, 'anchors'),
      hosts: {
        environments: new Map(), onEvent: () => () => {},
        get: () => ({ host_id: 'h-unseen', state: HostState.ready, generation: 1, docker_ready: true }),
      },
      registry: { create: async () => ({ id: 'dsh-u1' }), delete: async () => {} },
      daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
    });
    t.after(() => wp.dispose());

    await assert.rejects(
      () => wp.create(store.principal, { host_id: 'h-unseen', root: '/srv/unseen', name: 'unseen', kind: EnvironmentKind.sandbox, image: 'img:1' }),
      err => err instanceof StudioError && err.code === 'workspace-removed',
    );
    const row = store.db.prepare('SELECT state,tombstone,error_code,container_id,anchor_path FROM workspaces WHERE workspace_id=?').get(createdWsId);
    assert.equal(row.state, EnvironmentState.unknown);
    assert.equal(row.tombstone, 0);
    assert.equal(row.error_code, 'remove-result-unknown');
    assert.equal(row.container_id, 'cid-unseen-1');
    assert.equal(router.workspaces.get(row.anchor_path)?.unavailable, 'remove-result-unknown');
    assert.equal(wp.state.get(createdWsId)?.state, ChannelState.suspended);
  });

  it('never resurrects a tombstoned workspace onto a removed host (I6) on unseen-container or ambiguous create failure', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-dead-1', name: 'hdead1' });
    seedHost(store, { host_id: 'h-dead-2', name: 'hdead2' });
    const router = new SessionRouter();

    const makeProvider = (host_id, mode) => {
      let wsId = null;
      const daemon = {
        async createSandbox({ env_id }) {
          wsId = env_id;
          // Concurrent workspace.remove() AND host.remove() both complete under I6!
          store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL WHERE workspace_id=?')
            .run(EnvironmentState.removed, env_id);
          store.db.prepare('UPDATE hosts SET state=? WHERE host_id=?').run(HostState.removed, host_id);
          if (mode === 'ambiguous') throw new StudioError('daemon-timeout', 'ambiguous timeout');
          return { container_id: 'cid-orphan-dead-host' };
        },
        async removeSandbox() { throw new StudioError('daemon-timeout', 'cleanup timed out'); },
      };
      const wp = new WorkspaceProvider({
        store, router, anchorsRoot: join(dir, 'anchors'),
        hosts: {
          environments: new Map(), onEvent: () => () => {},
          get: () => ({ host_id, state: HostState.ready, generation: 1, docker_ready: true }),
        },
        registry: { create: async () => ({ id: 'dsh-x' }), delete: async () => {} },
        daemons: { getClient: () => daemon, ensureConnected: async () => daemon },
      });
      t.after(() => wp.dispose());
      return { wp, getWsId: () => wsId };
    };

    // Case 1: unseen container cleanupFailed on an already-removed host.
    const c1 = makeProvider('h-dead-1', 'unseen');
    await assert.rejects(
      () => c1.wp.create(store.principal, { host_id: 'h-dead-1', root: '/srv/d1', name: 'd1', kind: EnvironmentKind.sandbox, image: 'img:1' }),
      err => err.code === 'workspace-removed',
    );
    const r1 = store.db.prepare('SELECT state,tombstone,anchor_path FROM workspaces WHERE workspace_id=?').get(c1.getWsId());
    assert.equal(r1.state, EnvironmentState.removed);
    assert.equal(r1.tombstone, 1);
    assert.equal(router.workspaces.get(r1.anchor_path)?.unavailable, 'workspace-removed');
    assert.equal(c1.wp.state.has(c1.getWsId()), false);
    assert.ok(store.db.prepare("SELECT 1 FROM audit_events WHERE action='workspace.create_cleanup_orphaned' AND resource_id=?").get(c1.getWsId()));

    // Case 2: ambiguous createSandbox timeout on an already-removed host.
    const c2 = makeProvider('h-dead-2', 'ambiguous');
    await assert.rejects(
      () => c2.wp.create(store.principal, { host_id: 'h-dead-2', root: '/srv/d2', name: 'd2', kind: EnvironmentKind.sandbox, image: 'img:1' }),
      err => err.code === 'daemon-timeout',
    );
    const r2 = store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(c2.getWsId());
    assert.equal(r2.state, EnvironmentState.removed);
    assert.equal(r2.tombstone, 1);
    assert.equal(c2.wp.state.has(c2.getWsId()), false);
  });
});

describe('R4 Batch H3 (#230): WorkspaceProvider removingIds guards in openAndBind, reconnect & schedule', () => {
  it('blocks openAndBind immediately and skips reconnectHost, reconnectSuspendedOnHost & scheduled retry while removal is in progress', async t => {
    const { dir, store } = makeTempEnv(t);
    seedHost(store, { host_id: 'h-rmg', name: 'hrmg' });
    const router = new SessionRouter();
    const envMap = new Map();
    const daemon = { attachActiveRuns: async () => {}, closed: false };
    let openCount = 0;
    const hosts = {
      environments: envMap,
      onEvent: () => () => {},
      get: () => ({ host_id: 'h-rmg', state: HostState.ready, generation: 1, docker_ready: true }),
      async openEnvironment(_p, { key, root }) {
        openCount += 1;
        return makeFakeEnv(envMap, { key, host_id: 'h-rmg', root, daemon });
      },
    };
    const scheduledCallbacks = [];
    const fakeTimers = {
      set(fn) { const token = { fn }; scheduledCallbacks.push(token); return token; },
      clear() {},
    };
    const inUseEntered = Promise.withResolvers();
    const releaseInUse = Promise.withResolvers();
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { create: async () => ({ id: 'dsh-rmg-1' }), delete: async () => {} },
      daemons: { getClient: () => daemon },
      timers: fakeTimers,
      inUse: async () => { inUseEntered.resolve(); await releaseInUse.promise; return null; },
    });
    t.after(() => wp.dispose());

    const ws = await wp.create(store.principal, { host_id: 'h-rmg', root: '/srv/rmg', name: 'rmg', kind: EnvironmentKind.host });
    assert.equal(openCount, 1);

    // Put workspace in suspended state and enqueue a retry timer BEFORE removal starts.
    wp.setConnection(ws.workspace_id, ChannelState.suspended, 'channel-disconnected');
    router.suspendWorkspace(ws.anchor_path, 'channel-disconnected');
    wp.schedule(ws.workspace_id);
    assert.equal(scheduledCallbacks.length, 1);

    // Start remove() and pause inside inUse (DB row is still ready, workspace_id is in removingIds).
    const removeP = wp.remove(store.principal, ws.workspace_id);
    await inUseEntered.promise;

    // 1. Direct openAndBind / connect rejects immediately with workspace-removing without mutating channel/router.
    await assert.rejects(
      () => wp.openAndBind(ws.workspace_id),
      err => err instanceof StudioError && err.code === 'workspace-removing',
    );
    assert.equal(wp.state.get(ws.workspace_id)?.code, 'channel-disconnected');
    assert.equal(router.workspaces.get(ws.anchor_path)?.unavailable, 'channel-disconnected');
    assert.equal(openCount, 1);

    // 2. reconnectHost, reconnectSuspendedOnHost, and firing the pending schedule callback all skip the removing workspace.
    await wp.reconnectHost('h-rmg');
    await wp.reconnectSuspendedOnHost('h-rmg');
    scheduledCallbacks[0].fn();
    await Promise.resolve();
    assert.equal(openCount, 1);
    assert.equal(scheduledCallbacks.length, 1, 'schedule callback must not re-enqueue while removing');

    releaseInUse.resolve();
    await removeP;
    const after = store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
    assert.equal(after.state, EnvironmentState.removed);
    assert.equal(after.tombstone, 1);
  });
});

describe('R4 Batch H3 (#230): HostProvider.refresh custom install_root preservation', () => {
  it('derives custom installRoot from stored helper_path when omitted, honors explicit override, and ignores non-matching paths', async t => {
    const { dir, store } = makeTempEnv(t);
    const fakeModules = join(dir, 'modules');
    mkdirSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib'), { recursive: true });
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-ssh', version: '0.1.0' }));
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib', 'helper.js'), '// stub\n');

    const seenInstallRoots = [];
    const idA = 'a'.repeat(64);
    const hosts = new HostProvider({
      store, modules: fakeModules, residentSearch: false,
      provision: async (_alias, opts) => {
        seenInstallRoots.push(opts.installRoot);
        const base = opts.installRoot ?? '/home/u/.agent-studio/helper';
        return {
          version: '0.1.0',
          helper: `${base}/0.1.0/node_modules/@deepseek-ai/dsh-ssh/lib/helper.js`,
          sha256: '0'.repeat(64), node: '/usr/bin/node', nodeVersion: 'v24.0.0',
          identity: idA, hostname: 'ssh-box', platform: 'Linux x86_64', tools: {},
        };
      },
    });
    t.after(() => hosts.dispose());

    const reg = await hosts.register(store.principal, {
      name: 'custom-ssh', alias: 'custom-ssh', installRoot: '/opt/custom/helper',
    });
    assert.equal(seenInstallRoots.at(-1), '/opt/custom/helper');

    // Refresh without installRoot must preserve /opt/custom/helper from row.helper_path.
    await hosts.refresh(store.principal, reg.host_id);
    assert.equal(seenInstallRoots.at(-1), '/opt/custom/helper');

    // Explicit installRoot overrides the derived path.
    await hosts.refresh(store.principal, reg.host_id, { installRoot: '/srv/new-helper' });
    assert.equal(seenInstallRoots.at(-1), '/srv/new-helper');

    // Non-matching helper_path falls back to undefined.
    store.db.prepare('UPDATE hosts SET helper_path=? WHERE host_id=?').run('/legacy/helper.js', reg.host_id);
    await hosts.refresh(store.principal, reg.host_id);
    assert.equal(seenInstallRoots.at(-1), undefined);
  });
});
