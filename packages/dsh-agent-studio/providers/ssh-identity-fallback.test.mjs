// #84 (follow-up to #53): the plain SSH fallback path in HostProvider.openEnvironment must handle a machine
// identity mismatch like the daemon path: mark the host row, bump generation once, suspend workspaces,
// and clear only host-identity-changed once the registered machine answers again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

function setup(t, { error_code = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-ssh-id-'));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('host-ssh', store.principal, 'ssh-box', 'ssh', 'ssh-box', '[]', HostState.ready, 1,
    'a'.repeat(64), HostArch.amd64, 0, JSON.stringify({}), error_code, at, at);
  const identity = { live: 'b'.repeat(64) };
  let opened = 0;
  const hosts = new HostProvider({
    store,
    identity: async () => identity.live,
    open: async () => {
      opened += 1;
      return { fs: {}, subprocess: {}, sandbox: undefined, connection: {}, lost: new Promise(() => {}), close: async () => {} };
    },
  });
  const anchor = join(dir, 'anchors', 'ws-ssh', 'proj');
  store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run('ws-ssh', store.principal, 'proj', 'host-ssh', EnvironmentKind.host, '/srv/proj', anchor, 1, 'ready', at, at);
  const wp = new WorkspaceProvider({
    store, hosts, router: new SessionRouter(),
    registry: { create: async () => ({ id: 'dsh-ssh' }), delete: async () => {} },
    anchorsRoot: join(dir, 'anchors'),
  });
  wp.setConnection('ws-ssh', ChannelState.connected, null);
  t.after(async () => { await wp.dispose(); });
  const hostRow = () => ({ ...store.db.prepare('SELECT generation,error_code FROM hosts WHERE host_id=?').get('host-ssh') });
  return { store, hosts, wp, identity, hostRow, opened: () => opened };
}

describe('#84 SSH fallback identity mismatch', () => {
  it('marks the host, bumps generation once, suspends workspaces, then clears only host-identity-changed', async t => {
    const { store, hosts, wp, identity, hostRow, opened } = setup(t);
    const open = key => hosts.openEnvironment(store.principal, { host_id: 'host-ssh', root: '/srv/proj', key });

    await assert.rejects(() => open('k1'), err => err.code === 'host-identity-changed');
    assert.deepEqual(hostRow(), { generation: 2, error_code: 'host-identity-changed' });
    assert.equal(wp.get(store.principal, 'ws-ssh').connection.code, 'host-identity-changed');
    assert.equal(opened(), 0, 'no environment may open on the wrong machine');

    // A repeated attempt while the mark stands must not bump the generation again.
    await assert.rejects(() => open('k2'), err => err.code === 'host-identity-changed');
    assert.equal(hostRow().generation, 2);

    // The registered machine answers again: only host-identity-changed is cleared.
    identity.live = 'a'.repeat(64);
    const env = await open('k3');
    assert.equal(opened(), 1);
    assert.deepEqual(hostRow(), { generation: 2, error_code: null });
    await env.close();
  });

  it('leaves any other error_code alone when the identity matches', async t => {
    const { store, hosts, identity, hostRow } = setup(t, { error_code: 'ssh-auth-failed' });
    identity.live = 'a'.repeat(64);
    const env = await hosts.openEnvironment(store.principal, { host_id: 'host-ssh', root: '/srv/proj', key: 'k1' });
    assert.deepEqual(hostRow(), { generation: 1, error_code: 'ssh-auth-failed' });
    await env.close();
  });
});
