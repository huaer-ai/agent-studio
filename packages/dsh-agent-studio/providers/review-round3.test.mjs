import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { DaemonDeployer, binaryDigest } from '../hosts/daemon-deployer.mjs';
import { DaemonHub } from '../hosts/daemon-hub.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { WorkspaceTransfers } from '../transfer/file-transfer.mjs';
import { normalizeContent } from '../profiles/schema.mjs';
import { hostView } from './host-view.mjs';
import { createHostsTab } from '../client/hosts-tab.mjs';
import { dictionary } from '../client/i18n.mjs';

function makeTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-rev3-'));
  const store = new Store(join(dir, 'studio.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function seedSshHost(store, { host_id = 'host-ssh-1', name = 'ssh1', identity = 'a'.repeat(64), error_code = null } = {}) {
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    host_id, store.principal, name, 'ssh', name, '[]', HostState.ready, 1, identity, HostArch.amd64, 1,
    JSON.stringify({ daemon_managed: true }), error_code, at, at,
  );
}

describe('PR #73 Review Round-3 Fixes (#53 SSH identity suspension & HostProvider.remove token revocation)', () => {
  it('#53.1: DaemonDeployer.ensureConnected records host-identity-changed, bumps generation, suspends workspaces, and recovers on verified host', async t => {
    const { dir, store } = makeTempStore(t);
    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    seedSshHost(store, { host_id: 'host-ssh', name: 'ssh-box', identity: idA });

    const hosts = new HostProvider({ store });
    const router = new SessionRouter();
    const anchor = join(dir, 'anchors', 'ws-ssh', 'proj');
    const at = now();
    store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run('ws-ssh', store.principal, 'proj', 'host-ssh', EnvironmentKind.host, '/srv/proj', anchor, 1, 'ready', at, at);

    const wp = new WorkspaceProvider({
      store, hosts, router,
      registry: { create: async () => ({ id: 'dsh-ssh' }), delete: async () => {} },
      anchorsRoot: join(dir, 'anchors'),
    });
    wp.setConnection('ws-ssh', ChannelState.connected, null);
    t.after(async () => { await wp.dispose(); });

    let liveIdentity = idB;
    let closedCount = 0;
    let syncCalls = 0;
    const mismatches = [];
    const daemons = new DaemonDeployer({
      store,
      profiles: { resolveAllSecrets: async () => ({}) },
      connectFn: async () => ({
        closed: false,
        info: async () => ({ identity: liveIdentity, arch: HostArch.amd64, docker: { available: true, rootless: false } }),
        syncProfile: async () => { syncCalls += 1; return { ok: true }; },
        close() { this.closed = true; closedCount += 1; },
      }),
      onIdentityMismatch: async (host_id, generation) => {
        mismatches.push({ host_id, generation });
        await hosts.closeHost(host_id);
        hosts.emit({ type: 'generation', host_id, generation });
      },
    });

    // 1. Mismatched SSH daemon identity must reject, close client, record host-identity-changed, bump generation, and suspend workspace.
    await assert.rejects(
      () => daemons.ensureConnected('host-ssh'),
      err => err.code === 'host-identity-changed',
    );
    assert.equal(closedCount, 1, 'mismatched SSH daemon client must be closed');
    assert.equal(syncCalls, 0, 'profile must never be pushed to mismatched host');
    assert.equal(daemons.getClient('host-ssh'), undefined);
    assert.deepEqual(mismatches, [{ host_id: 'host-ssh', generation: 2 }]);

    let row = store.db.prepare('SELECT state, generation, error_code FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(row.state, HostState.ready, 'K4: DaemonDeployer must never write hosts.state');
    assert.equal(row.generation, 2);
    assert.equal(row.error_code, 'host-identity-changed');
    assert.equal(wp.get(store.principal, 'ws-ssh').connection.state, ChannelState.suspended);
    assert.equal(wp.get(store.principal, 'ws-ssh').connection.code, 'host-identity-changed');

    const syncRes = await daemons.syncHostProfile('host-ssh');
    assert.deepEqual(syncRes, { synced: false, reason: 'host-identity-changed' });

    // 2. Verified original host (idA) connects -> clears ONLY host-identity-changed.
    liveIdentity = idA;
    const okClient = await daemons.ensureConnected('host-ssh');
    assert.equal(okClient._verifiedIdentity, idA);
    row = store.db.prepare('SELECT state, generation, error_code FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(row.state, HostState.ready);
    assert.equal(row.error_code, null, 'verified SSH host reconnect must clear host-identity-changed');

    // 3. Unrelated error_code (e.g. host-profile-sync-failed) is preserved across verified SSH reconnect.
    daemons.disconnectHost('host-ssh');
    store.db.prepare('UPDATE hosts SET error_code=? WHERE host_id=?').run('host-profile-sync-failed', 'host-ssh');
    await daemons.ensureConnected('host-ssh');
    row = store.db.prepare('SELECT error_code FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(row.error_code, 'host-profile-sync-failed', 'verified reconnect must not wipe unrelated error_code');

    const depSrc = readFileSync(new URL('../hosts/daemon-deployer.mjs', import.meta.url), 'utf8');
    assert.equal(/UPDATE\s+hosts\s+SET[^;]*\bstate\s*=/i.test(depSrc), false, 'daemon-deployer.mjs must NEVER write hosts.state (K4)');
  });

  it('#53.2: HostProvider.remove and restoreBootstrapSnapshot rollback always revoke host & bootstrap tokens', async t => {
    const { dir, store } = makeTempStore(t);
    const distDir = join(dir, 'dist');
    const binPath = join(distDir, 'agent-studio-daemon-linux-amd64');
    const fsMod = await import('node:fs');
    fsMod.mkdirSync(distDir, { recursive: true });
    writeFileSync(binPath, 'fake-go-daemon-binary');
    const binSha = binaryDigest(binPath);

    let daemonHub;
    let bootstrap;
    const disconnected = [];
    const daemons = { disconnectHost: id => disconnected.push(id), registerClient() {}, clients: new Map() };
    const hosts = new HostProvider({
      store,
      onRemove: (host_id, hostName, principal) => {
        daemons.disconnectHost(host_id);
        daemonHub?.revokeHostToken(host_id);
        bootstrap?.revokeForHost(hostName, principal);
      },
    });
    daemonHub = new DaemonHub({ root: dir, store, daemons });
    t.after(() => daemonHub.dispose());

    // 1. Direct HostProvider.remove refuses when workspaces exist WITHOUT triggering revocation.
    seedSshHost(store, { host_id: 'host-busy', name: 'busy-box', identity: 'c'.repeat(64) });
    const busyTok = daemonHub.issueHostToken('host-busy');
    assert.equal(daemonHub.verifyToken('host-busy', busyTok), true);
    const at = now();
    store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run('ws-busy', store.principal, 'p', 'host-busy', EnvironmentKind.host, '/srv/p', join(dir, 'a1'), 1, 'ready', at, at);

    await assert.rejects(() => hosts.remove(store.principal, 'host-busy'), err => err.code === 'host-has-workspaces');
    assert.equal(daemonHub.verifyToken('host-busy', busyTok), true, 'failed remove must NOT revoke token');

    // Removing workspace then calling HostProvider.remove directly revokes token + disconnects daemon.
    store.db.prepare('UPDATE workspaces SET state=? WHERE workspace_id=?').run('removed', 'ws-busy');
    await hosts.remove(store.principal, 'host-busy');
    assert.equal(daemonHub.verifyToken('host-busy', busyTok), false, 'HostProvider.remove must revoke host token');
    assert.ok(disconnected.includes('host-busy'));

    // 2. Failed non-atomic bootstrap rollback calls restoreBootstrapSnapshot(..., null) -> hosts.remove -> revokes host & pending bootstrap tokens!
    let issuedHostId = null;
    const issuedTokens = [];
    const origIssue = daemonHub.issueHostToken.bind(daemonHub);
    daemonHub.issueHostToken = hostId => {
      issuedHostId = hostId;
      const tok = origIssue(hostId);
      issuedTokens.push(tok);
      throw new Error('simulated-post-issue-failure');
    };
    bootstrap = new BootstrapService({
      hosts,
      profiles: { assign: async () => {}, dropHost() {} },
      daemons,
      daemonHub,
      distDir,
      getOrigin: () => 'http://127.0.0.1:4096',
    });
    const t1 = bootstrap.issueToken(store.principal, { name: 'rb-box' });
    const t2 = bootstrap.issueToken(store.principal, { name: 'rb-box' }); // extra pending token for same host name
    assert.equal(bootstrap.tokens.size, 2);

    await assert.rejects(
      () => bootstrap.completeCallback({
        token: t1.token, identity: 'd'.repeat(64), arch: HostArch.amd64, daemon_sha256: binSha, hostname: 'rb-box',
      }),
      /simulated-post-issue-failure/,
    );
    assert.ok(issuedHostId, 'rollback path must have exercised issueHostToken');
    assert.equal(daemonHub.verifyToken(issuedHostId, issuedTokens[0]), false, 'bootstrap rollback must revoke issued host token');
    assert.equal(bootstrap.tokens.size, 0, 'bootstrap rollback must revoke remaining pending bootstrap tokens for rb-box');
    const rbRow = store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get(issuedHostId);
    assert.equal(rbRow.state, HostState.removed);
  });

  it('#55/#59/#71: WorkspaceTransfers.forget isolates by anchor, stdio MCP credentials fail closed, and host persistence_mode renders', async () => {
    // 1. #55: WorkspaceTransfers.forget(anchorA) must abort ONLY workspace A uploads and preserve workspace B!
    const aborted = [];
    const fakeEntry = (anchor, tag) => ({
      key: `k-${tag}`,
      root: `/srv/${tag}`,
      generation: 1,
      fs: {},
      subprocess: {},
      daemon: {
        closed: false,
        fsUploadBegin: async () => ({ upload_id: `u-${tag}` }),
        fsUploadAbort: async id => { aborted.push(id); },
      },
    });
    const servingMap = new Map([['/anchors/a', fakeEntry('/anchors/a', 'a')], ['/anchors/b', fakeEntry('/anchors/b', 'b')]]);
    const transfers = new WorkspaceTransfers({ serving: anchor => servingMap.get(anchor) });
    const upA = await transfers.begin('owner', 'ws-a', '/anchors/a', { path: '', name: 'a.txt', size: 4, overwrite: true });
    const upB = await transfers.begin('owner', 'ws-b', '/anchors/b', { path: '', name: 'b.txt', size: 4, overwrite: true });
    transfers.forget('/anchors/a');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(aborted, ['u-a']);
    assert.equal(transfers.uploads.has(upA.upload_id), false);
    assert.equal(transfers.uploads.has(upB.upload_id), true, 'unrelated workspace B upload must NOT be aborted by forget(anchorA)');
    transfers.dispose();

    // 2. #59: stdio MCP with credentials fails closed (Q6=B) instead of silently dropping credentials.
    assert.throws(
      () => normalizeContent({
        mcp_servers: {
          local_tool: { transport: 'stdio', command: 'npx', args: ['-y', 'tool'], credentials: { API_KEY: 'AGENT_STUDIO_MCP_STDIO' } },
        },
      }),
      err => err.code === 'unsupported-stdio-mcp-credentials',
    );
    assert.ok(normalizeContent({
      mcp_servers: { local_tool: { transport: 'stdio', command: 'npx', args: ['-y', 'tool'] } },
    }).mcp_servers.local_tool);

    // 3. #71: hostView projects persistence_mode and HostRow displays it cleanly.
    const view = hostView({
      host_id: 'h1', name: 'box-p', transport: 'ssh', alias: 'box-p', tags_json: '[]', state: 'ready',
      generation: 1, identity: 'a'.repeat(64), hostname: 'box-p', platform: 'linux', arch: 'linux/amd64',
      daemon_sha256: null, docker_ready: 1, managed_config_dir: '/m', helper_version: null, helper_path: null,
      helper_sha256: null, node_path: null, node_version: null,
      tools_json: JSON.stringify({ reverse_ws: true, persistence_mode: 'systemd-user-linger' }),
      error_code: null, created_at: now(), updated_at: now(),
    });
    assert.equal(view.persistence_mode, 'systemd-user-linger');
    assert.equal(view.tools.persistence_mode, undefined);

    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: v => ({ current: v }),
    };
    const HostsTab = createHostsTab({
      React: fakeReact, call: async () => ({}),
      Badge: () => null, Button: () => null, Field: () => null, TextInput: () => null, Empty: () => null, SectionHead: () => null, Menu: () => null,
      parseTags: () => [], hostNameValid: () => true, aliasValid: () => true,
    });
    let persistenceChip = null;
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.type === 'function') return walk(node.type({ ...node.props, children: node.children }));
      if (node.props?.['data-testid'] === 'host-persistence') persistenceChip = node.children.join('');
      for (const c of node.children ?? []) walk(c);
    };
    walk(HostsTab({
      t: dictionary(), profiles: [], checks: {}, run: async () => {}, busy: null, load: async () => {}, go: () => {}, openHere: () => {},
      data: { loaded: true, hosts: [view], workspaces: [], profiles: [], checks: {} },
    }));
    assert.equal(persistenceChip, 'systemd+linger');
  });
});
