// #84 follow-up: a repeated identical host identity mismatch is handled once (one generation bump),
// the original machine's return clears it, and the next independent mismatch counts again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

class FakeRouter {
  constructor() { this.workspaces = new Map(); }
  bindWorkspace(anchor, entry) { this.workspaces.set(anchor, entry); }
  unbindWorkspace(anchor) { this.workspaces.delete(anchor); }
  suspendWorkspace(anchor, code) { this.workspaces.set(anchor, { unavailable: code }); }
}

const fakeFs = {
  async resolve(p, { cwd } = {}) { return { path: p === '.' ? cwd : `${cwd}/${p}` }; },
  async stat(t) { return t.path.startsWith('/srv/') ? { type: 'directory' } : { type: 'not-found' }; },
};

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-84-once-'));
  const store = new Store(dir);
  const modules = join(dir, 'modules');
  mkdirSync(join(modules, '@deepseek-ai', 'dsh-ssh', 'lib'), { recursive: true });
  writeFileSync(join(modules, '@deepseek-ai', 'dsh-ssh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-ssh', version: '0.1.0' }));
  writeFileSync(join(modules, '@deepseek-ai', 'dsh-ssh', 'lib', 'helper.js'), '// test helper\n');
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,helper_path,helper_sha256,node_path,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('host-ssh', store.principal, 'ssh-box', 'ssh', 'ssh-box', '[]', HostState.ready, 1, 'a'.repeat(64), 'box-a', 'Linux x86_64', HostArch.amd64, '/h/helper', '0'.repeat(64), '/usr/bin/node', '{}', at, at);
  const live = { id: 'a'.repeat(64) };
  const hosts = new HostProvider({
    store, modules, residentSearch: false,
    identity: async () => live.id,
    open: async () => ({ fs: fakeFs, subprocess: {}, sandbox: {}, connection: {}, lost: new Promise(() => {}), async close() {} }),
  });
  const generationEvents = [];
  hosts.onEvent(event => { if (event.type === 'generation') generationEvents.push(event.generation); });
  let n = 0;
  const wp = new WorkspaceProvider({
    store, hosts, router: new FakeRouter(),
    registry: { create: async () => ({ id: `dsh-${++n}` }), delete: async () => {} },
    anchorsRoot: join(dir, 'anchors'), retry: { minMs: 40, maxMs: 80 },
  });
  t.after(async () => { await wp.dispose(); await hosts.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const host = () => store.db.prepare('SELECT generation, error_code FROM hosts WHERE host_id=?').get('host-ssh');
  return { store, hosts, wp, live, host, generationEvents };
}

const identityChanged = err => err instanceof StudioError && err.code === 'host-identity-changed';

describe('#84 repeated identity mismatch is handled once', () => {
  it('bumps generation once per mismatch episode and counts again after the original machine returns', async t => {
    const { store, wp, live, host, generationEvents } = setup(t);
    const ws1 = await wp.create(store.principal, { host_id: 'host-ssh', root: '/srv/one', name: 'one', kind: EnvironmentKind.host });
    const ws2 = await wp.create(store.principal, { host_id: 'host-ssh', root: '/srv/two', name: 'two', kind: EnvironmentKind.host });

    live.id = 'b'.repeat(64);
    await assert.rejects(() => wp.reconnect(store.principal, ws2.workspace_id), identityChanged);
    assert.deepEqual({ ...host() }, { generation: 2, error_code: 'host-identity-changed' });
    assert.deepEqual(generationEvents, [2]);

    // The same failure seen again (another workspace, then the same one) is still refused but not counted again.
    await assert.rejects(() => wp.reconnect(store.principal, ws1.workspace_id), identityChanged);
    await assert.rejects(() => wp.reconnect(store.principal, ws2.workspace_id), identityChanged);
    assert.deepEqual({ ...host() }, { generation: 2, error_code: 'host-identity-changed' });
    assert.deepEqual(generationEvents, [2]);
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.state, ChannelState.suspended);
    assert.equal(wp.get(store.principal, ws2.workspace_id).connection.code, 'host-identity-changed');
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action='host.identity' AND outcome='mismatch'").get().c, 3);

    // The registered machine returns: the mark clears and the generation stays.
    live.id = 'a'.repeat(64);
    assert.equal((await wp.reconnect(store.principal, ws1.workspace_id)).connection.state, ChannelState.connected);
    assert.deepEqual({ ...host() }, { generation: 2, error_code: null });

    // The next independent mismatch counts again.
    live.id = 'c'.repeat(64);
    await assert.rejects(() => wp.reconnect(store.principal, ws1.workspace_id), identityChanged);
    assert.deepEqual({ ...host() }, { generation: 3, error_code: 'host-identity-changed' });
    assert.deepEqual(generationEvents, [2, 3]);
  });

  it('a mismatch while an unrelated host error is set still counts and is still refused', async t => {
    const { store, wp, live, host } = setup(t);
    const ws = await wp.create(store.principal, { host_id: 'host-ssh', root: '/srv/one', name: 'one', kind: EnvironmentKind.host });
    store.db.prepare('UPDATE hosts SET error_code=? WHERE host_id=?').run('host-profile-sync-failed', 'host-ssh');
    live.id = 'b'.repeat(64);
    await assert.rejects(() => wp.reconnect(store.principal, ws.workspace_id), identityChanged);
    assert.deepEqual({ ...host() }, { generation: 2, error_code: 'host-identity-changed' });
  });
});
