// Round-6 convergence tests for WorkspaceProvider post-dispose() connect/reconcile/onLost races (#243).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

const ID_A = 'a'.repeat(64);

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'as-r6-conv-'));
  const anchorsRoot = join(root, 'anchors');
  mkdirSync(anchorsRoot, { recursive: true });
  const store = new Store(root);
  t.after(() => {
    try { store.close(); } catch (err) { void err; }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, anchorsRoot, store };
}

function seedHostAndWorkspace(store, anchorsRoot, { host_id = 'h1', workspace_id = 'ws-1', kind = EnvironmentKind.sandbox, container_id = 'cid-1' } = {}) {
  const ts = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, host_id, 'ssh', host_id, '[]', HostState.ready, 1, ID_A, HostArch.amd64, 1, JSON.stringify({ reverse_ws: true, daemon_managed: true }), null, ts, ts);
  const anchor = join(anchorsRoot, workspace_id, 'workspace');
  mkdirSync(anchor, { recursive: true });
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,kind,name,remote_root,container_id,anchor_path,dsh_workspace_id,generation,state,tombstone,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
  ).run(workspace_id, store.principal, host_id, kind, workspace_id, '/workspace', container_id, anchor, `dsh-${workspace_id}`, 1, EnvironmentState.ready, ts, ts);
  return { anchor };
}

describe('R6 (#243): WorkspaceProvider post-dispose() connect, reconcile & onLost guards', () => {
  it('coalesceConnect upgraded retry never calls startSandbox or hits closed DB after dispose()', async t => {
    const { anchorsRoot, store } = makeFixture(t);
    seedHostAndWorkspace(store, anchorsRoot, { workspace_id: 'ws-coal' });

    const firstEntered = Promise.withResolvers();
    const firstRelease = Promise.withResolvers();
    let openCalls = 0;
    let startSandboxCalls = 0;

    const daemonClient = {
      closed: false,
      async info() { return { identity: ID_A, state_dir: '/var/lib/as', docker: { available: true } }; },
      async inspectSandbox() {
        if (openCalls === 0) return { exists: true, running: true, container_id: 'cid-1', workspace_root: '/srv/ws-coal' };
        return { exists: true, running: false, container_id: 'cid-1', workspace_root: '/srv/ws-coal' };
      },
      async startSandbox() { startSandboxCalls += 1; return { exists: true, running: true }; },
      async attachActiveRuns() {},
    };
    const hosts = {
      environments: new Map(),
      onEvent: () => () => {},
      get: () => ({ host_id: 'h1', identity: ID_A, transport: 'ssh', reverse_ws: true }),
      async openEnvironment() {
        openCalls += 1;
        firstEntered.resolve();
        await firstRelease.promise;
        return {
          host_id: 'h1', generation: 1, daemon: daemonClient,
          fs: { resolve: async p => p, stat: async () => ({ isDirectory: true }) },
          subprocess: {}, lost: new Promise(() => {}),
          async close() {},
        };
      },
    };
    const router = { bindWorkspace() {}, suspendWorkspace() {} };
    const wp = new WorkspaceProvider({
      store, hosts, router,
      registry: { create: async () => ({ id: 'dsh-x' }), delete: async () => {} },
      daemons: { getClient: () => daemonClient, ensureConnected: async () => daemonClient },
      anchorsRoot,
    });

    const p1 = wp.connect('ws-coal', { startStopped: false });
    p1.catch(err => { void err; });
    await firstEntered.promise;
    const p2 = wp.connect('ws-coal', { startStopped: true });
    p2.catch(err => { void err; });
    const disposeP = wp.dispose();
    firstRelease.resolve();
    await disposeP;
    store.close();

    await assert.rejects(p1, err => err instanceof StudioError);
    await assert.rejects(p2, err => err instanceof StudioError && err.code === 'workspace-unavailable');
    assert.equal(startSandboxCalls, 0, 'must not start stopped sandbox after dispose()');
    assert.equal(openCalls, 1, 'must not open a second environment after dispose()');
  });

  it('dispose() drains reconcile close-then-connect and onLost ignores late events after store.close()', async t => {
    const { anchorsRoot, store } = makeFixture(t);
    const { anchor } = seedHostAndWorkspace(store, anchorsRoot, {
      workspace_id: 'ws-rec', kind: EnvironmentKind.host, container_id: null,
    });

    const closeEntered = Promise.withResolvers();
    const closeRelease = Promise.withResolvers();
    const lostDeferred = Promise.withResolvers();
    let openCalls = 0;

    const existingEnv = {
      host_id: 'h1', generation: 1,
      lost: lostDeferred.promise,
      async close() {
        closeEntered.resolve();
        await closeRelease.promise;
        hosts.environments.delete('ws:ws-rec');
      },
    };
    const hosts = {
      environments: new Map([['ws:ws-rec', existingEnv]]),
      onEvent: () => () => {},
      async openEnvironment() {
        openCalls += 1;
        return { host_id: 'h1', generation: 1, fs: {}, subprocess: {}, lost: new Promise(() => {}), async close() {} };
      },
    };
    const router = { bindWorkspace() {}, suspendWorkspace() {} };
    const wp = new WorkspaceProvider({
      store, hosts, router,
      registry: { create: async () => ({ id: 'dsh-x' }), delete: async () => {} },
      anchorsRoot,
    });
    wp.setConnection('ws-rec', ChannelState.suspended, 'channel-disconnected');

    const rec = await wp.reconcile();
    await closeEntered.promise;
    const disposeP = wp.dispose();
    closeRelease.resolve();
    await disposeP;
    await rec.settled;
    store.close();

    assert.equal(openCalls, 0, 'reconcile close-then-connect must not connect after dispose()');
    assert.doesNotThrow(() => wp.onLost('ws-rec', existingEnv, new Error('late disconnect')));
    assert.equal(anchor.length > 0, true);
  });
});
