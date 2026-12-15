// Regression & real Go Daemon E2E tests for Issues #83 (unsafe-sandbox-root) and #84 (SSH fallback host-identity-changed).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { HostProvider } from './host-provider.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DAEMON_BIN = join(REPO, 'daemon', 'dist', `agent-studio-daemon-linux-${ARCH}`);

function makeTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-83-84-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

class FakeRouter {
  constructor() { this.workspaces = new Map(); this.bindings = []; }
  bindWorkspace(anchor, entry) { this.workspaces.set(anchor, entry); this.bindings.push(anchor); }
  unbindWorkspace(anchor) { this.workspaces.delete(anchor); }
  suspendWorkspace(anchor, code) { this.workspaces.set(anchor, { unavailable: code }); }
}

function makeFakeFs(dirs = new Set(['/'])) {
  return {
    async resolve(p, { cwd } = {}) {
      const target = p === '.' ? cwd : `${cwd}/${p}`;
      return { path: target };
    },
    async stat(t) {
      return dirs.has(t.path) || t.path.startsWith('/workspace') || t.path.includes('/projects/') || t.path.startsWith('/srv/')
        ? { type: 'directory' }
        : { type: 'not-found' };
    },
  };
}

describe('#83 sandbox workspace_root safety guard (I10, I7)', () => {
  it('blocks OS, home, and daemon-internal roots centrally with unsafe-sandbox-root while allowing normal project dirs', async t => {
    const { dir, store } = makeTempStore(t);
    const idA = 'a'.repeat(64);
    const at = now();
    const insertHost = (hostId, name, managedDir) => {
      store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,managed_config_dir,tools_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(hostId, store.principal, name, 'ssh', name, '[]', HostState.ready, 1, idA, HostArch.amd64, 1, managedDir, JSON.stringify({ daemon_managed: true, reverse_ws: true }), at, at);
    };
    insertHost('host-std', 'std-box', '/home/alice/.agent-studio/daemon-state/managed');
    insertHost('host-custom', 'custom-box', '/opt/agent-studio/managed');
    insertHost('host-inferred-home', 'home-box', '/data/users/alice/.agent-studio/daemon-state/managed');

    let createSandboxCalls = 0;
    const router = new FakeRouter();
    const daemon = {
      info: async () => ({ identity: idA, arch: HostArch.amd64, docker: { available: true } }),
      createSandbox: async p => {
        createSandboxCalls += 1;
        return { container_id: `cid-${createSandboxCalls}`, network_mode: 'none', root: p.workspace_root };
      },
      inspectSandbox: async cid => ({ exists: true, running: true, status: 'running', container_id: cid }),
      attachActiveRuns: async () => {},
      close() {},
    };
    const hosts = new HostProvider({ store, getDaemon: () => daemon });
    const wp = new WorkspaceProvider({
      store,
      hosts,
      router,
      registry: { create: async () => ({ id: 'dsh-ws-1' }), delete: async () => {} },
      anchorsRoot: join(dir, 'anchors'),
      daemons: { getClient: () => daemon },
    });
    // Stub openEnvironment fs probe to avoid needing live daemon RPC for allowed directory tests.
    hosts.openEnvironment = async (_principal, { root, key }) => ({
      key,
      host_id: 'host-std',
      generation: 1,
      root,
      isolation: 'docker-sandbox',
      fs: makeFakeFs(new Set([root, '/workspace'])),
      subprocess: {},
      lost: new Promise(() => {}),
      close: async () => {},
    });
    t.after(async () => { await wp.dispose(); await hosts.dispose(); });

    const unsafeCases = [
      ['host-std', '/'],
      ['host-std', '/home'],
      ['host-std', '/home/alice'],
      ['host-std', '/Users/alice'],
      ['host-std', '/etc'],
      ['host-std', '/etc/ssh'],
      ['host-std', '/usr'],
      ['host-std', '/usr/local'],
      ['host-std', '/var'],
      ['host-std', '/var/lib/docker'],
      ['host-std', '/root'],
      ['host-std', '/root/proj'],
      ['host-std', '/run'],
      ['host-std', '/tmp'],
      ['host-std', '/home/alice/.agent-studio'],
      ['host-std', '/home/alice/.agent-studio/daemon'],
      ['host-std', '/home/alice/.agent-studio/daemon-state'],
      ['host-std', '/home/alice/.agent-studio/daemon-state/managed'],
      ['host-std', '/home/alice/.agent-studio/daemon-state/egress'],
      ['host-std', '/home/alice/.agent-studio-daemon'],
      ['host-custom', '/opt/agent-studio'],
      ['host-custom', '/opt/agent-studio/managed'],
      ['host-custom', '/opt/agent-studio/managed/backends'],
      ['host-custom', '/opt/agent-studio/egress'],
      ['host-inferred-home', '/data/users/alice'],
    ];

    for (let i = 0; i < unsafeCases.length; i += 1) {
      const [host_id, root] = unsafeCases[i];
      await assert.rejects(
        () => wp.create(store.principal, { host_id, root, name: `bad-${i}`, kind: EnvironmentKind.sandbox, image: 'img:1' }),
        err => err instanceof StudioError && err.code === 'unsafe-sandbox-root',
        `expected unsafe-sandbox-root for (${host_id}, ${root})`,
      );
    }
    assert.equal(createSandboxCalls, 0, 'unsafe roots must be refused before calling daemon.createSandbox');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 0);

    // Safe project paths succeed for sandbox mode.
    const ok1 = await wp.create(store.principal, {
      host_id: 'host-std', root: '/home/alice/projects/app', name: 'safe-home-app', kind: EnvironmentKind.sandbox, image: 'img:1',
    });
    assert.equal(ok1.state, EnvironmentState.ready);
    const ok2 = await wp.create(store.principal, {
      host_id: 'host-inferred-home', root: '/data/users/alice/projects/app', name: 'safe-custom-home-app', kind: EnvironmentKind.sandbox, image: 'img:1',
    });
    assert.equal(ok2.state, EnvironmentState.ready);

    // Bare host mode remains unrestricted by sandbox-only guard.
    const tmpHostRoot = mkdtempSync(join(tmpdir(), 'as-host-mode-'));
    t.after(() => rmSync(tmpHostRoot, { recursive: true, force: true }));
    const hostWs = await wp.create(store.principal, {
      host_id: 'host-std', root: tmpHostRoot, name: 'bare-host-dir', kind: EnvironmentKind.host,
    });
    assert.equal(hostWs.state, EnvironmentState.ready);
  });

  it('real compiled Go Host Daemon resolves host symlinks pointing at daemon stateRoot and rejects via StudioError(unsafe-sandbox-root)', async t => {
    assert.ok(existsSync(DAEMON_BIN), `missing built daemon binary at ${DAEMON_BIN}`);
    const work = mkdtempSync(join(tmpdir(), 'as-83-daemon-'));
    const binDir = join(work, 'fake-bin');
    const stateDir = join(work, 'daemon-state');
    const projectsDir = join(work, 'projects');
    const linkToState = join(projectsDir, 'innocent-looking-dir');
    const dockerLog = join(work, 'docker.log');
    t.after(() => rmSync(work, { recursive: true, force: true }));

    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    symlinkSync(stateDir, linkToState);

    const dockerShim = join(binDir, 'docker');
    writeFileSync(dockerShim, `#!/bin/sh
echo "$@" >> "${dockerLog}"
case "$*" in
  *"context inspect"*) echo "unix:///tmp/fake-docker.sock"; exit 0 ;;
  *"info --format"*) echo "29.4.3|[name=rootless]"; exit 0 ;;
  *"inspect --format"*) printf '%s\\n' 'false|exited|true|[{"Type":"bind","Source":"${projectsDir}/home-link","Destination":"/workspace"}]'; exit 0 ;;
  *) echo "unexpected docker subcommand: $*" >&2; exit 2 ;;
esac
`);
    chmodSync(dockerShim, 0o755);

    const child = spawn(DAEMON_BIN, ['--state-dir', stateDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, DOCKER_HOST: '' },
    });
    const client = DaemonClient.fromStdio(child);
    t.after(async () => {
      client.close();
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise(resolve => child.once('exit', resolve));
      }
    });

    await assert.rejects(
      () => client.createSandbox({ env_id: 'ws-symlink', workspace_root: linkToState, image: 'img:1', owner: 'owner', generation: 1 }),
      err => err instanceof StudioError && err.code === 'unsafe-sandbox-root',
    );
    const dshHome = join(work, 'central-home');
    const alias = join(projectsDir, 'home-link');
    mkdirSync(dshHome);
    symlinkSync(dshHome, alias);
    const { localHostIdentity } = await import('../hosts/ssh-host.mjs');
    assert.equal((await client.info()).identity, await localHostIdentity());
    await assert.rejects(
      () => client.createSandbox({ env_id: 'ws-dsh', workspace_root: alias, image: 'img:1', protected_dsh_home: dshHome }),
      { code: 'unsafe-sandbox-root', message: /credential/ },
    );
    const guard = { workspace_root: alias, protected_roots: [dshHome] };
    await assert.rejects(client.inspectSandbox('old-cid', { guard }), { code: 'unsafe-sandbox-root' });
    await assert.rejects(client.startSandbox('old-cid', { guard }), { code: 'unsafe-sandbox-root' });
    const logged = existsSync(dockerLog) ? await import('node:fs').then(m => m.readFileSync(dockerLog, 'utf8')) : '';
    assert.doesNotMatch(logged, /start -- old-cid/);
    assert.equal(logged.includes('run -d'), false, 'docker run must NEVER be executed for a protected directory');
  });
});

describe('#84 SSH fallback host-identity-changed state, generation bump, and suspension', () => {
  it('marks hosts.error_code, increments generation, closes active SSH envs, suspends workspaces, and clears only host-identity-changed on recovery', async t => {
    const { dir, store } = makeTempStore(t);
    const fakeModules = join(dir, 'modules');
    mkdirSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib'), { recursive: true });
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-ssh', version: '0.1.0' }));
    writeFileSync(join(fakeModules, '@deepseek-ai', 'dsh-ssh', 'lib', 'helper.js'), '// test helper\n');
    const idA = 'a'.repeat(64);
    const idB = 'b'.repeat(64);
    const idC = 'c'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,helper_path,helper_sha256,node_path,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('host-ssh', store.principal, 'ssh-fallback', 'ssh', 'ssh-fallback', '[]', HostState.ready, 1, idA, 'box-a', 'Linux x86_64', HostArch.amd64, '/h/helper', '0'.repeat(64), '/usr/bin/node', '{}', at, at);

    let liveIdentity = idA;
    let closedHandles = 0;
    const hosts = new HostProvider({
      store,
      modules: fakeModules,
      residentSearch: false,
      identity: async () => liveIdentity,
      provision: async () => ({
        version: '0.1.0', helper: '/h/helper', sha256: '0'.repeat(64), node: '/usr/bin/node', nodeVersion: 'v24.0.0',
        identity: liveIdentity, hostname: 'box-c', platform: 'Linux x86_64', tools: { pinned: {} },
      }),
      open: async ({ workspace }) => {
        const lostDeferred = Promise.withResolvers();
        let closed = false;
        return {
          fs: makeFakeFs(new Set([workspace])),
          subprocess: {},
          sandbox: {},
          connection: {},
          lost: lostDeferred.promise,
          async close() {
            if (closed) return;
            closed = true;
            closedHandles += 1;
          },
        };
      },
    });
    const router = new FakeRouter();
    let regCounter = 0;
    const wp = new WorkspaceProvider({
      store, hosts, router,
      registry: { create: async () => ({ id: `dsh-ssh-${++regCounter}` }), delete: async () => {} },
      anchorsRoot: join(dir, 'anchors'),
      retry: { minMs: 40, maxMs: 80 },
    });
    t.after(async () => { await wp.dispose(); await hosts.dispose(); });

    const ws1 = await wp.create(store.principal, { host_id: 'host-ssh', root: '/srv/proj1', name: 'proj1', kind: EnvironmentKind.host });
    const ws2 = await wp.create(store.principal, { host_id: 'host-ssh', root: '/srv/proj2', name: 'proj2', kind: EnvironmentKind.host });
    assert.equal(ws1.connection.state, ChannelState.connected);
    assert.equal(ws2.connection.state, ChannelState.connected);
    const closedBeforeSwap = closedHandles;

    // 1. Machine behind SSH alias changes to idB while reconnecting ws2 -> must mark host error_code, bump generation, close ws1, suspend both!
    liveIdentity = idB;
    await assert.rejects(
      () => wp.reconnect(store.principal, ws2.workspace_id),
      err => err instanceof StudioError && err.code === 'host-identity-changed',
    );

    assert.ok(closedHandles > closedBeforeSwap, 'active SSH environment on ws1 must be closed on identity mismatch');
    let hostRow = store.db.prepare('SELECT state, generation, error_code, identity FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(hostRow.state, HostState.ready);
    assert.equal(hostRow.generation, 2);
    assert.equal(hostRow.error_code, 'host-identity-changed');
    assert.equal(hostRow.identity, idA);
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.state, ChannelState.suspended);
    assert.equal(wp.get(store.principal, ws1.workspace_id).connection.code, 'host-identity-changed');
    assert.equal(wp.get(store.principal, ws2.workspace_id).connection.state, ChannelState.suspended);
    assert.equal(wp.get(store.principal, ws2.workspace_id).connection.code, 'host-identity-changed');
    assert.equal(hosts.environments.size, 0);
    assert.ok(store.db.prepare("SELECT 1 FROM audit_events WHERE action='host.identity' AND outcome='mismatch'").get());

    // Wait past retry window -> permanent stop must prevent any automatic retry.
    const attemptsBefore = wp.attempts.size;
    await sleep(160);
    assert.equal(hosts.environments.size, 0, 'host-identity-changed must stop background reconnect retries');
    assert.equal(wp.attempts.size, attemptsBefore);

    // 2. Original machine (idA) returns -> reconnect succeeds and clears host-identity-changed.
    liveIdentity = idA;
    const rec2 = await wp.reconnect(store.principal, ws2.workspace_id);
    assert.equal(rec2.connection.state, ChannelState.connected);
    hostRow = store.db.prepare('SELECT generation, error_code FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(hostRow.error_code, null, 'verified original SSH identity must clear host-identity-changed');

    // 3. Unrelated error_code must NOT be cleared when SSH identity matches.
    store.db.prepare('UPDATE hosts SET error_code=? WHERE host_id=?').run('host-profile-sync-failed', 'host-ssh');
    const rec1 = await wp.reconnect(store.principal, ws1.workspace_id);
    assert.equal(rec1.connection.state, ChannelState.connected);
    hostRow = store.db.prepare('SELECT error_code FROM hosts WHERE host_id=?').get('host-ssh');
    assert.equal(hostRow.error_code, 'host-profile-sync-failed', 'unrelated host error_code must be preserved');

    // 4. Permanent replacement host (idC) mismatches until accepted via hosts.refresh, then reconnect succeeds.
    liveIdentity = idC;
    await assert.rejects(() => wp.reconnect(store.principal, ws1.workspace_id), err => err.code === 'host-identity-changed');
    const refreshed = await hosts.refresh(store.principal, 'host-ssh');
    assert.equal(refreshed.identity, idC);
    assert.equal(refreshed.error_code, null);
    assert.equal((await wp.reconnect(store.principal, ws1.workspace_id)).connection.state, ChannelState.connected);
  });
});
