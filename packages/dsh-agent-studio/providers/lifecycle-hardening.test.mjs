// Comprehensive regression suite for #36, #37, #38, #41, #42, #53, #56, #70, #71, #72.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_VERSION, ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../store.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { DaemonDeployer } from '../hosts/daemon-deployer.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { identityOf } from '../hosts/ssh-host.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { HostProvider } from './host-provider.mjs';
import { anchorHomeOf, buildRouterEntry, createWorkspaceInUseCheck } from './workspace-helpers.mjs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { DaemonHub, DAEMON_WS_PATH } from '../hosts/daemon-hub.mjs';
import { backupState, restoreState } from '../cli/state.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Providers & Hosts Lifecycle Hardening (#36, #37, #38, #41, #42, #56, #70, #71, #72)', () => {
  it('#36 & #59: sandbox never receives resolved backends.<name>.credentials; bare-host gets Profile.env + credentials', async () => {
    const dir = makeTempDir('as-36-');
    try {
      const store = new Store(dir);
      const creds = {
        resolve: async ref => (ref === 'AGENT_STUDIO_ANTHROPIC' ? { value: 'sk-ant-REAL-SECRET-36' } : undefined),
        describe: async ref => ({ configured: ref === 'AGENT_STUDIO_ANTHROPIC', writable: true }),
      };
      const profiles = new ProfileService({ store, credentials: () => creds });
      const at = now();
      store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('host-36', store.principal, 'h36', 'ssh', 'h36', '[]', HostState.ready, 1, at, at);
      const prof = profiles.create(store.principal, {
        name: 'p36',
        content: {
          env: { APP_MODE: 'staging' },
          backends: { claude: { env: { EXTRA: '1' }, credentials: { ANTHROPIC_API_KEY: 'AGENT_STUDIO_ANTHROPIC' } } },
        },
      });
      await profiles.assign(store.principal, 'host-36', prof.profile_id);

      // Bare host gets Profile.env + backend env + resolved credential; unassigned backend still gets Profile.env (#59).
      const hostEnv = profiles.backendEnv('host-36', 'claude');
      assert.equal(hostEnv.ANTHROPIC_API_KEY, 'sk-ant-REAL-SECRET-36');
      assert.equal(hostEnv.APP_MODE, 'staging');
      assert.equal(profiles.backendEnv('host-36', 'codex').APP_MODE, 'staging');

      // Sandbox MUST fail closed on declared backends.claude.credentials (#36).
      const sbEntry = buildRouterEntry({
        environment: { key: 'ws:1', generation: 1, fs: {}, subprocess: {}, sandbox: {} },
        row: { host_id: 'host-36', kind: EnvironmentKind.sandbox, remote_root: '/srv/app' },
        profiles,
      });
      assert.throws(() => sbEntry.backendEnv('claude'), err => err.code === 'sandbox-backend-credentials-forbidden');
      // Sandbox with a mock profile object lacking sandboxBackendEnv receives NO backendEnv function at all.
      const mockSbEntry = buildRouterEntry({
        environment: { key: 'ws:2', generation: 1, fs: {}, subprocess: {}, sandbox: {} },
        row: { host_id: 'host-36', kind: EnvironmentKind.sandbox, remote_root: '/srv/app' },
        profiles: { backendEnv: () => ({ ANTHROPIC_API_KEY: 'sk-ant-LEAK' }) },
      });
      assert.equal(mockSbEntry.backendEnv, undefined);
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('#38, #41 & #71: bootstrap rejects non-loopback http unless allow_insecure, unifies identity, validates before burn, and adds linger/warnings', () => {
    const dir = makeTempDir('as-38-');
    try {
      writeFileSync(join(dir, 'agent-studio-daemon-linux-amd64'), 'fake-daemon-bin');
      const svc = new BootstrapService({ hosts: {}, distDir: dir, getOrigin: () => 'http://10.20.30.40:8080' });
      assert.throws(() => svc.issueToken('owner', { name: 'box-1' }), err => err.code === 'insecure-origin');

      // Loopback http:// works without allow_insecure.
      const loopTok = svc.issueToken('owner', { name: 'box-loop', origin: 'http://127.0.0.1:8080' });
      assert.equal(loopTok.insecure_transport, undefined);
      const loopScript = svc.renderScript(loopTok.token);
      assert.ok(!loopScript.includes('--allow-insecure'));
      assert.ok(loopScript.includes('loginctl enable-linger'), 'systemd user linger must be configured (#71)');
      assert.ok(loopScript.includes('WARNING: systemd unavailable'), 'nohup warning must be emitted (#71)');
      assert.ok(loopScript.includes('_v="$(tr -d'), 'empty /etc/machine-id must fall back to dbus machine-id (#41)');

      // Non-loopback http:// succeeds ONLY with allow_insecure: true and passes --allow-insecure to daemon.
      const insecTok = svc.issueToken('owner', { name: 'box-1', origin: 'http://10.20.30.40:8080', allow_insecure: true });
      assert.equal(insecTok.insecure_transport, true);
      assert.ok(svc.renderScript(insecTok.token).includes('--allow-insecure'));

      // Invalid callback payload must NOT burn the single-use token (#62).
      assert.rejects(() => svc.completeCallback({ token: insecTok.token, arch: 'linux/amd64', daemon_sha256: 'bad', identity: 'bad' }, '10.0.0.2'));
      assert.ok(svc.renderScript(insecTok.token).includes('box-1'), 'token must remain usable after rejected malformed payload');
      svc.revokeForHost('box-1');
      assert.throws(() => svc.renderScript(insecTok.token), err => err.code === 'unauthorized');

      // #41: ssh-host identityOf matches canonical Go hostfs.MachineIdentity() formula sha256(mid + "\n" + shortHost + "\n").
      const want = createHash('sha256').update('abc123\nworker1\n').digest('hex');
      assert.equal(identityOf({ machine: 'abc123\n', hostname: 'worker1.prod.internal' }), want);
      const wantEmptyMid = createHash('sha256').update('worker1\nworker1\n').digest('hex');
      assert.equal(identityOf({ machine: '  \n', hostname: 'worker1.prod.internal' }), wantEmptyMid);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('#42, #56 & #70: strict monotonic generation, non-destructive reconnectHost (no exec.kill), offline host retirement, and state.mjs I9/state-moved', async () => {
    const dir = makeTempDir('as-56-');
    try {
      const store = new Store(dir);
      const anchorsRoot = join(dir, 'anchors');
      mkdirSync(anchorsRoot, { recursive: true });
      const router = new SessionRouter();
      const killedIds = [];
      const fakeDaemon = {
        closed: false,
        onClose: () => () => {},
        fsResolve: async (p, cwd) => {
          const resolved = String(p).startsWith('/') ? posix.normalize(String(p)) : posix.resolve(cwd || '/srv/repo', String(p));
          return { targetKey: resolved, displayPath: resolved };
        },
        fsStat: async () => ({ info: { type: 'directory' } }),
        attachActiveRuns: async () => [],
        execStart: async p => ({ pid: 4242, id: p.id }),
        execKill: async id => { killedIds.push(id); return { ok: true }; },
        onNotification: () => () => {},
        listSandboxes: async () => ({ containers: [] }),
        inspectSandbox: async () => ({ exists: true, running: true }),
      };
      const hosts = new HostProvider({ store, getDaemon: () => fakeDaemon });
      const at = now();
      store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run('host-56', store.principal, 'h56', 'ssh', 'h56', '[]', HostState.ready, 1, JSON.stringify({ reverse_ws: true, daemon_token_hash: 'b'.repeat(64) }), at, at);
      const registry = { deleted: [], create: async () => ({ id: 'dsh-ws-1' }), delete: async id => { registry.deleted.push(id); } };
      const workspaces = new WorkspaceProvider({
        store, hosts, router, registry, anchorsRoot,
        inUse: createWorkspaceInUseCheck({ daemons: { getClient: () => undefined, probeOccupancyClient: async () => { throw new Error('offline'); } } }),
      });

      const ws = await workspaces.create(store.principal, { host_id: 'host-56', root: '/srv/repo', name: 'repo', kind: EnvironmentKind.host });
      assert.equal(ws.generation, 1);

      // Start an active PTY inside the open daemon environment, then run Q1=C reconnectHost: ZERO exec.kill (#70)!
      const env = hosts.environments.get(`ws:${ws.workspace_id}`);
      const term = env.subprocess.spawnTerminal(['/bin/sh']);
      await term.started;
      await workspaces.reconnectHost('host-56');
      assert.deepEqual(killedIds, [], 'Q1=C reconnectHost must NEVER send exec.kill to active PTYs (#70)');

      // #42: bump workspace generation to 3 (e.g. external container destruction), then emit host generation 2 -> must strictly increment to 4!
      store.db.prepare('UPDATE workspaces SET generation=3 WHERE workspace_id=?').run(ws.workspace_id);
      hosts.emit({ type: 'generation', host_id: 'host-56', generation: 2 });
      assert.equal(workspaces.get(store.principal, ws.workspace_id).generation, 4);

      // #56: anchorHomeOf refuses escaping paths.
      assert.throws(() => anchorHomeOf(anchorsRoot, '/etc/passwd'), err => err.code === 'invalid-anchor-path');

      // #56: offline retirement removes workspace even when daemon occupancy probe fails.
      await assert.rejects(() => workspaces.remove(store.principal, ws.workspace_id), err => err.code === 'workspace-occupancy-unknown');
      await workspaces.remove(store.principal, ws.workspace_id, { retire_offline_host: true });
      assert.equal(store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id).tombstone, 1);

      // #56 state.mjs: backupState refuses newer schema BEFORE running writes (I9), and restoreState checks ALL rows for state-moved.
      const bak = join(dir, 'bak-1');
      backupState({ state: dir, out: bak });
      const otherDir = makeTempDir('as-56-other-');
      try {
        // Backup contains only a 'removed' row from `dir/anchors/...` -> restoring into `otherDir` MUST fail state-moved!
        assert.throws(() => restoreState({ from: bak, state: otherDir }), err => err.code === 'state-moved');
      } finally { rmSync(otherDir, { recursive: true, force: true }); }

      const newerDir = makeTempDir('as-56-newer-');
      try {
        const db = new DatabaseSync(join(newerDir, 'bindings.sqlite'));
        db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 5}; CREATE TABLE t(x INT);`);
        db.close();
        assert.throws(() => backupState({ state: newerDir, out: join(newerDir, 'out') }), err => err.code === 'newer-database');
      } finally { rmSync(newerDir, { recursive: true, force: true }); }

      await workspaces.dispose();
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('#72 & #53: DaemonDeployer.ensureConnected is single-flight and rejects identity mismatch or disconnectHost cancellation', async () => {
    const dir = makeTempDir('as-72-');
    try {
      const store = new Store(dir);
      const idA = 'a'.repeat(64);
      const at = now();
      store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('host-72', store.principal, 'h72', 'ssh', 'h72', '[]', HostState.ready, 1, idA, '{}', at, at);

      let calls = 0;
      const created = [];
      const deployer = new DaemonDeployer({
        store,
        connectFn: async () => {
          calls += 1;
          await new Promise(r => setTimeout(r, 40));
          const c = { id: calls, closed: false, close() { this.closed = true; }, info: async () => ({ identity: idA, arch: 'linux/amd64', docker: { available: true } }) };
          created.push(c);
          return c;
        },
      });
      const results = await Promise.all(Array.from({ length: 10 }, () => deployer.ensureConnected('host-72')));
      assert.equal(calls, 1, '10 concurrent ensureConnected calls must invoke connectFn ONCE (#72)');
      assert.ok(results.every(c => c === results[0]));

      // Disconnect during an in-flight connect closes and never leaks the client.
      deployer.disconnectHost('host-72');
      const slow = deployer.ensureConnected('host-72');
      deployer.disconnectHost('host-72');
      await assert.rejects(() => slow, err => err.code === 'daemon-disconnected');
      assert.equal(created[1].closed, true, 'cancelled in-flight client must be closed');
      assert.equal(deployer.getClient('host-72'), undefined);
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('#37: DaemonHub verifies 64-hex identity BEFORE promoting client or kicking live verified host', async () => {
    const dir = makeTempDir('as-37-');
    const idGood = '1'.repeat(64);
    const idRogue = '2'.repeat(64);
    let server;
    try {
      const store = new Store(dir);
      const at = now();
      store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('host-37', store.principal, 'h37', 'ssh', 'h37', '[]', HostState.ready, 1, idGood, JSON.stringify({ reverse_ws: true }), at, at);
      const daemons = new DaemonDeployer({ store });
      let onlineCalls = 0;
      let offlineCalls = 0;
      const hub = new DaemonHub({
        root: dir, store, daemons,
        onHostOnline: async () => { onlineCalls += 1; },
        onHostOffline: () => { offlineCalls += 1; },
      });
      const token = hub.issueHostToken('host-37');

      let upgradeHandler;
      const fakeWebServer = { registerUpgrade: ({ handler }) => { upgradeHandler = handler; return () => {}; } };
      hub.mount(fakeWebServer);
      server = createServer();
      server.on('upgrade', (req, sock, head) => upgradeHandler(req, sock, head));
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();

      const dialMockDaemon = (identityVal) => new Promise((resolve, reject) => {
        const sock = createConnection(port, '127.0.0.1');
        const key = randomBytes(16).toString('base64');
        let upgraded = false;
        let buf = Buffer.alloc(0);
        const sendMaskedText = str => {
          const payload = Buffer.from(str, 'utf8');
          const mask = randomBytes(4);
          const hdr = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
          const masked = Buffer.from(payload);
          for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
          sock.write(Buffer.concat([hdr, mask, masked]));
        };
        sock.once('error', reject);
        sock.once('connect', () => {
          sock.write(`GET ${DAEMON_WS_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token}\r\nX-Agent-Studio-Host-Id: host-37\r\n\r\n`);
        });
        sock.on('data', chunk => {
          buf = Buffer.concat([buf, chunk]);
          if (!upgraded) {
            const idx = buf.indexOf('\r\n\r\n');
            if (idx < 0) return;
            upgraded = true;
            buf = buf.subarray(idx + 4);
            resolve({ sock, closed: new Promise(r => sock.once('close', r)) });
          }
          while (buf.length >= 2) {
            const len = buf[1] & 0x7f;
            if (len >= 126 || buf.length < 2 + len) return;
            const text = buf.subarray(2, 2 + len).toString('utf8');
            buf = buf.subarray(2 + len);
            try {
              const req = JSON.parse(text);
              if (req.method === 'daemon.info') {
                sendMaskedText(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { identity: identityVal, arch: 'linux/amd64', docker: { available: true } } }));
              }
            } catch (parseErr) { void parseErr; }
          }
        });
      });

      // 1. Legitimate host connects and becomes live.
      const goodConn = await dialMockDaemon(idGood);
      for (let i = 0; i < 40 && !hub.isOnline('host-37'); i += 1) await new Promise(r => setTimeout(r, 15));
      assert.equal(hub.isOnline('host-37'), true);
      const originalClient = daemons.getClient('host-37');
      assert.equal(onlineCalls, 1);

      // 2. Rogue clone with mismatched identity connects using stolen token -> MUST be closed WITHOUT kicking originalClient!
      const rogueConn = await dialMockDaemon(idRogue);
      await rogueConn.closed;
      assert.equal(daemons.getClient('host-37'), originalClient, 'original verified client must stay active');
      assert.equal(originalClient.closed, false, 'original verified client must NOT be closed');
      assert.equal(onlineCalls, 1, 'rogue clone must never trigger onHostOnline / profile.sync');
      assert.equal(offlineCalls, 0);

      // 3. Malformed empty identity is also rejected without kicking originalClient (#37 comment 1).
      const emptyIdConn = await dialMockDaemon('');
      await emptyIdConn.closed;
      assert.equal(daemons.getClient('host-37'), originalClient);
      assert.equal(onlineCalls, 1);

      goodConn.sock.destroy();
      hub.dispose();
      store.close();
    } finally {
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
