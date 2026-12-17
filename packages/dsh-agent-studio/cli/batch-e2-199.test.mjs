// Regression tests for #199: probeOccupancyClient I4 identity check, connect() single-flight option upgrade,
// buildRouterEntry().generation + WorkspaceTransfers.#assertUploadLive, HostProvider.refresh & DaemonDeployer
// transactional tools_json/generation merges, and SSH POSIX single-quote escaping.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { DaemonDeployer, createSshDaemonConnector } from '../hosts/daemon-deployer.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { buildRouterEntry, removeSandboxOnDaemon } from '../providers/workspace-helpers.mjs';
import { WorkspaceTransfers } from '../transfer/file-transfer.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('#199 control-plane identity, generation, concurrency, and SSH quoting hardening', () => {
  it('probeOccupancyClient verifies I4 host identity and blocks removeSandbox on replaced SSH host', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-199-probe-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,'{"daemon_managed":true}',?,?)`,
    ).run('h-ssh', store.principal, 'ssh-id', 'ssh', 'ssh-id', '[]', HostState.ready, 1, idA, at, at);

    const removed = [];
    const mismatches = [];
    let closed = false;
    const daemons = new DaemonDeployer({
      store,
      profiles: { hostProfileForExecution: () => null },
      onIdentityMismatch: async (hostId, nextGen) => { mismatches.push({ hostId, nextGen }); },
      connectFn: async (_row, _art, opts) => {
        assert.equal(opts?.probeOnly, true);
        return {
          get closed() { return closed; },
          async info() { return { arch: HostArch.amd64, identity: idB, docker: { available: true, rootless: false } }; },
          async removeSandbox(cid) { removed.push(cid); },
          close() { closed = true; },
        };
      },
    });

    await assert.rejects(
      () => removeSandboxOnDaemon({
        daemons, store, workspace_id: 'ws-1', nowFn: now,
        row: { workspace_id: 'ws-1', host_id: 'h-ssh', container_id: 'cid-victim' },
      }),
      err => err.code === 'host-identity-changed',
    );
    assert.deepEqual(removed, [], 'removeSandbox must NEVER be called when host identity mismatches');
    assert.equal(closed, true, 'ephemeral probe client must be closed on identity mismatch');
    assert.deepEqual(mismatches, [{ hostId: 'h-ssh', nextGen: 2 }]);
    const hostRow = store.db.prepare('SELECT generation, error_code FROM hosts WHERE host_id=?').get('h-ssh');
    assert.deepEqual({ generation: hostRow.generation, error_code: hostRow.error_code }, { generation: 2, error_code: 'host-identity-changed' });
  });

  it('WorkspaceProvider.connect upgrades weaker in-flight single-flight options for concurrent explicit reconnect', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-199-sf-'));
    const store = new Store(dir);
    const router = new SessionRouter();
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const at = now();
    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?)`,
    ).run('h-sf', store.principal, 'sf-host', 'ssh', 'sf-host', '[]', HostState.ready, 2, idB, JSON.stringify({ pending_identity_workspaces: { 'ws-sf': idA } }), at, at);
    const anchor = join(dir, 'anchors', 'ws-sf', 'proj');
    mkdirSync(anchor, { recursive: true });
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,tombstone,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,2,?,0,?,?)`,
    ).run('ws-sf', store.principal, 'proj', 'h-sf', EnvironmentKind.sandbox, '/workspace', 'cid-sf', anchor, EnvironmentState.ready, at, at);

    const inspectGate = deferred();
    let containerRunning = false;
    let startCalls = 0;
    const daemon = {
      closed: false,
      async inspectSandbox(cid) {
        if (!containerRunning) await inspectGate.promise;
        return { exists: true, running: containerRunning, container_id: cid };
      },
      async startSandbox(cid) {
        startCalls += 1;
        containerRunning = true;
        return { exists: true, running: true, container_id: cid };
      },
      async attachActiveRuns() { return []; },
      close() {},
    };
    const hosts = {
      environments: new Map(),
      onEvent: () => () => {},
      get: () => ({ host_id: 'h-sf', identity: idB, state: HostState.ready, generation: 2, docker_ready: true }),
      async openEnvironment(_p, { key, root }) {
        const env = {
          key, generation: 2, isolation: 'docker-sandbox', daemon,
          fs: { async resolve(rel) { return rel === '.' ? root : join(root, rel); }, async stat() { return { type: 'directory' }; } },
          subprocess: { spawn() {} }, lost: new Promise(() => {}),
          async close() { hosts.environments.delete(key); },
        };
        hosts.environments.set(key, env);
        return env;
      },
      async closeEnvironment(key) { hosts.environments.delete(key); },
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { async create() { return { id: 'd1' }; }, async delete() {} },
      profiles: { async refresh() {} },
      daemons: { getClient: () => daemon },
    });
    t.after(async () => { await wp.dispose(); });

    // Background attempt with allowReplacedIdentity=true but startStopped=false blocks inside inspectSandbox.
    const bgConnect = wp.connect('ws-sf', { startStopped: false, allowReplacedIdentity: true });
    // Concurrent explicit reconnect wants startStopped=true & allowReplacedIdentity=true.
    const explicitReconnect = wp.reconnect(store.principal, 'ws-sf');
    inspectGate.resolve();

    await assert.rejects(() => bgConnect, err => err.code === 'container-stopped');
    const view = await explicitReconnect;
    assert.equal(view.connection.state, 'connected');
    assert.equal(startCalls, 1, 'explicit reconnect must retry with startStopped=true after weaker in-flight attempt fails');
    const afterTools = JSON.parse(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-sf').tools_json);
    assert.equal(afterTools.pending_identity_workspaces, undefined, 'explicit reconnect must clear pending_identity_workspaces');
  });

  it('buildRouterEntry populates .generation so WorkspaceTransfers.#assertUploadLive aborts on generation change', async () => {
    const router = new SessionRouter();
    const anchor = '/anchors/ws-gen';
    const makeEnv = gen => ({
      key: 'ws:ws-gen', generation: gen, isolation: 'host',
      fs: {}, subprocess: { spawn() {} }, sandbox: {}, node: undefined,
      daemon: {
        closed: false,
        async fsUploadBegin() { return { upload_id: 'u1' }; },
        async fsUploadChunk() { return { written: 4 }; },
        async fsUploadAbort() {},
      },
    });
    const entry1 = buildRouterEntry({
      environment: makeEnv(1),
      row: { workspace_id: 'ws-gen', host_id: 'h1', kind: EnvironmentKind.host, remote_root: '/srv/app', generation: 3 },
      activeDaemon: makeEnv(1).daemon,
    });
    assert.equal(entry1.generation, 3);
    router.bindWorkspace(anchor, entry1);

    const transfers = new WorkspaceTransfers(router);
    const started = await transfers.begin('owner', 'ws-gen', anchor, { path: '', name: 'a.txt', size: 4 });
    // Rebind workspace at newer generation (e.g. after host replacement / container recreation).
    const entry2 = buildRouterEntry({
      environment: makeEnv(2),
      row: { workspace_id: 'ws-gen', host_id: 'h1', kind: EnvironmentKind.host, remote_root: '/srv/app', generation: 4 },
      activeDaemon: makeEnv(2).daemon,
    });
    router.bindWorkspace(anchor, entry2);

    await assert.rejects(
      () => transfers.chunk('owner', started.upload_id, { offset: 0, data: Buffer.from('test').toString('base64') }),
      err => err.code === 'environment-generation-changed',
    );
    transfers.dispose();
  });

  it('HostProvider.refresh preserves SSH internal tool keys and merges fresh generation/tools_json atomically', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-199-refresh-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('h-ref', store.principal, 'ref-box', 'ssh', 'ref-box', '[]', HostState.ready, 1, idA,
      JSON.stringify({ daemon_managed: true, docker_rootless: true, daemon_token_hash: 'deadbeef', persistence_mode: 'systemd-user-linger', registration_id: 'reg-1', rg: '/old/rg' }), at, at);

    const verifyGate = deferred();
    const emitted = [];
    const hosts = new HostProvider({
      store,
      modules: dir,
      provision: async () => {
        await verifyGate.promise;
        return {
          identity: idB, hostname: 'ref-box-2', platform: 'linux-x86_64',
          version: '1.0.0', helper: '/h', sha256: 'c'.repeat(64), node: '/usr/bin/node', nodeVersion: '22.0.0',
          tools: { rg: '/usr/bin/rg', git: '/usr/bin/git' },
        };
      },
    });
    hosts.digest = { version: '1.0.0', sha256: 'c'.repeat(64) };
    hosts.onEvent(e => emitted.push(e));
    t.after(async () => { await hosts.dispose(); });

    const refreshPromise = hosts.refresh(store.principal, 'h-ref');
    // Simulate concurrent generation bump (e.g. identity mismatch recorded while verify() was in flight).
    store.db.prepare('UPDATE hosts SET generation=5 WHERE host_id=?').run('h-ref');
    verifyGate.resolve();

    const updated = await refreshPromise;
    assert.equal(updated.generation, 6, 'SSH refresh must increment fresh DB generation (5 -> 6), not stale snapshot (1 -> 2)');
    assert.deepEqual(emitted, [{ type: 'generation', host_id: 'h-ref', generation: 6 }]);
    const storedTools = JSON.parse(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-ref').tools_json);
    assert.equal(storedTools.daemon_managed, true);
    assert.equal(storedTools.docker_rootless, true);
    assert.equal(storedTools.daemon_token_hash, 'deadbeef');
    assert.equal(storedTools.persistence_mode, 'systemd-user-linger');
    assert.equal(storedTools.registration_id, 'reg-1');
    assert.equal(storedTools.rg, '/usr/bin/rg');
  });

  it('DaemonDeployer.#doEnsureConnected merges fresh tools_json transactionally without clobbering concurrent updates', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-199-ensure-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const idA = 'a'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'${at}','${at}')`,
    ).run('h-ens', store.principal, 'ens-box', 'ssh', 'ens-box', '[]', HostState.ready, 1, idA, '{}');

    const infoGate = deferred();
    const daemons = new DaemonDeployer({
      store,
      profiles: { hostProfileForExecution: () => null },
      connectFn: async () => ({
        closed: false,
        async info() {
          await infoGate.promise;
          return { arch: HostArch.amd64, identity: idA, docker: { available: true, rootless: true }, managed_config_dir: '/m' };
        },
        close() {},
      }),
    });

    const p = daemons.ensureConnected('h-ens');
    // Concurrent writer updates tools_json while daemon handshake is awaiting info().
    store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?')
      .run(JSON.stringify({ daemon_token_hash: 'keep-me', pinned: { rg: '/opt/rg' } }), 'h-ens');
    infoGate.resolve();

    await p;
    daemons.dispose();
    const tools = JSON.parse(store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=?').get('h-ens').tools_json);
    assert.equal(tools.daemon_token_hash, 'keep-me', 'concurrent tools_json update must not be clobbered');
    assert.deepEqual(tools.pinned, { rg: '/opt/rg' });
    assert.equal(tools.daemon_managed, true);
    assert.equal(tools.docker_rootless, true);
  });

  it('createSshDaemonConnector POSIX-single-quotes remoteBin and stateDir containing spaces and shell metacharacters', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-199-shq-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const pwnFile = join(dir, 'pwned');
    // Directory name contains spaces and $(touch ...) which would execute under unquoted or double-quoted shell interpolation.
    const remoteDir = join(dir, `bin $(touch ${pwnFile}) dir`);
    const stateDir = join(dir, `state $(touch ${pwnFile}) dir`);
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const remoteBin = join(remoteDir, 'agent-studio-daemon');
    const remoteSock = join(stateDir, 'daemon.sock');
    const sockSrv = createServer(c => c.end()).listen(remoteSock);
    t.after(() => sockSrv.close());

    writeFileSync(remoteBin, '#!/bin/sh\nwhile IFS= read -r line; do [ -n "$line" ] && printf \'{"jsonrpc":"2.0","id":1,"result":{"arch":"linux/amd64"}}\\n\'; done\n', 'utf8');
    chmodSync(remoteBin, 0o755);
    const sshLog = join(dir, 'ssh.log');
    const fakeSsh = join(dir, 'fake-ssh');
    writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\nfor arg in "$@"; do cmd="$arg"; done\nexec /bin/sh -c "$cmd"\n`, 'utf8');
    chmodSync(fakeSsh, 0o755);

    const connector = createSshDaemonConnector({ distDir: dir, sshBin: fakeSsh, remoteDir, stateDir });
    const client = await connector({ alias: 'box', arch: HostArch.amd64 }, undefined, { probeOnly: true });
    try {
      const info = await client.info();
      assert.equal(info.arch, 'linux/amd64');
    } finally {
      client.close();
    }
    assert.equal(readFileSync(sshLog, 'utf8').includes('connect-uds'), true);
    assert.throws(() => readFileSync(pwnFile), { code: 'ENOENT' }, 'shell metacharacters in path must NEVER execute');
  });
});
