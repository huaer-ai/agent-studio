// Regression tests for PR #3 review #6201143734 Findings 1 (remove vs dispatchAgentRun mutual exclusion)
// and 2 (SSH bare-host daemon_managed persistence + read-only probeOccupancyClient without upgrade/restart).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DaemonDeployer, createSshDaemonConnector } from '../hosts/daemon-deployer.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { createWorkspaceInUseCheck } from './workspace-helpers.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeControlFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'as-f5-disp-'));
  const store = new Store(dir);
  const router = new SessionRouter();
  const hostId = 'host-ssh-1';
  const at = now();
  // Legacy SSH host initially has arch=NULL, daemon_sha256=NULL, tools_json='{}'.
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,tools_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,0,'{}',?,?)`).run(hostId, store.principal, 'ssh-box', 'ssh', 'ssh-box', '[]', HostState.ready, 1, at, at);

  const hosts = {
    environments: new Map(),
    onEvent: () => () => {},
    get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: false }),
    async openEnvironment(_principal, { root, key }) {
      const env = {
        key, generation: 1, isolation: 'host',
        fs: { async resolve(rel) { return rel === '.' ? root : join(root, rel); }, async stat() { return { type: 'directory' }; } },
        subprocess: { spawn() {} }, lost: new Promise(() => {}),
        async close() { hosts.environments.delete(key); },
      };
      hosts.environments.set(key, env);
      return env;
    },
  };
  let regSeq = 0;
  const liveRegs = new Set();
  const registry = {
    async create(anchor) { const id = `dsh-${++regSeq}`; liveRegs.add(id); return { id, path: anchor, sessionIds: [] }; },
    list: () => [...liveRegs].map(id => ({ id, sessionIds: [] })),
    async delete(id) { liveRegs.delete(id); },
  };
  const profiles = { assigned: () => null, get: () => ({ content: {} }), async refresh() {} };
  const providers = [];
  const makeWorkspaceProvider = (daemons, inUse) => {
    const wp = new WorkspaceProvider({ store, hosts, router, registry, anchorsRoot: join(dir, 'anchors'), profiles, daemons, inUse });
    providers.push(wp);
    return wp;
  };
  return {
    dir, store, router, hostId, liveRegs, registry, profiles, makeWorkspaceProvider,
    async cleanup() {
      for (const wp of providers) await wp.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('F5 remove/dispatch mutual exclusion & I11 SSH daemon persistence/read-only probe', () => {
  it('blocks new dispatchAgentRun while remove awaits daemon.listAgents so running run and removed workspace never coexist', async () => {
    const fx = makeControlFixture();
    try {
      const listEntered = deferred();
      const listRelease = deferred();
      const startedRuns = [];
      const daemon = {
        closed: false,
        onEvent: () => () => {},
        async info() { return { arch: HostArch.amd64, docker: { available: false, rootless: false } }; },
        async listAgents() { listEntered.resolve(); await listRelease.promise; return { runs: [] }; },
        async startAgent(p) { startedRuns.push(p.run_id); return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
        async attachAgent() { return { events: [], truncated: false }; },
        async attachActiveRuns() { return []; },
        close() {},
      };
      const daemons = new DaemonDeployer({ store: fx.store, profiles: fx.profiles, connectFn: async () => daemon });
      await daemons.ensureConnected(fx.hostId);

      let coordinator;
      const workspaces = fx.makeWorkspaceProvider(daemons, createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, getCoordinator: () => coordinator, daemons,
      }));
      coordinator = new AgentRunCoordinator({
        store: fx.store,
        resolveEnv: async (principal, envId) => {
          const ws = workspaces.get(principal, envId);
          return { workspace: ws, daemon, workdir: ws.remote_root };
        },
      });
      const ws = await workspaces.create(fx.store.principal, { host_id: fx.hostId, root: '/srv/race', name: 'race', kind: EnvironmentKind.host });

      // Start remove and pause inside daemon.listAgents.
      const removePromise = workspaces.remove(fx.store.principal, ws.workspace_id);
      await listEntered.promise;

      // Concurrent dispatchAgentRun MUST be blocked by remove gate (workspace-removing), NOT start a run!
      await assert.rejects(
        () => coordinator.dispatchAgentRun(fx.store.principal, {
          op_id: 'op-r1', environment_id: ws.workspace_id, session_id: 'sess-orch', backend: 'opencode', prompt: 'hi',
        }),
        err => err.code === 'workspace-removing',
      );
      assert.equal(startedRuns.length, 0, 'daemon.startAgent must never be invoked while remove is in flight');

      listRelease.resolve();
      await removePromise;
      const row = fx.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.deepEqual({ state: row.state, tombstone: row.tombstone }, { state: EnvironmentState.removed, tombstone: 1 });
    } finally {
      await fx.cleanup();
    }
  });

  it('drains in-flight dispatchAgentRun that passed workspaces.get before remove started and keeps workspace ready (F5)', async () => {
    const fx = makeControlFixture();
    try {
      const resolveEntered = deferred();
      const resolveRelease = deferred();
      const daemon = {
        closed: false,
        onEvent: () => () => {},
        async info() { return { arch: HostArch.amd64, docker: { available: false, rootless: false } }; },
        async listAgents() { return { runs: [] }; },
        async startAgent(p) { return { run_id: p.run_id, state: RunState.running, last_seq: 1 }; },
        async attachAgent() { return { events: [], truncated: false }; },
        async attachActiveRuns() { return []; },
        close() {},
      };
      const daemons = new DaemonDeployer({ store: fx.store, profiles: fx.profiles, connectFn: async () => daemon });
      await daemons.ensureConnected(fx.hostId);

      let coordinator;
      const workspaces = fx.makeWorkspaceProvider(daemons, createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, getCoordinator: () => coordinator, daemons,
      }));
      coordinator = new AgentRunCoordinator({
        store: fx.store,
        resolveEnv: async (principal, envId) => {
          const ws = workspaces.get(principal, envId);
          resolveEntered.resolve();
          await resolveRelease.promise;
          return { workspace: ws, daemon, workdir: ws.remote_root };
        },
      });
      const ws = await workspaces.create(fx.store.principal, { host_id: fx.hostId, root: '/srv/inflight', name: 'inflight', kind: EnvironmentKind.host });

      // 1. Dispatch passes workspaces.get() while ready, then pauses inside async resolveEnv.
      const dispatchPromise = coordinator.dispatchAgentRun(fx.store.principal, {
        op_id: 'op-inflight', environment_id: ws.workspace_id, session_id: 'sess-orch', backend: 'opencode', prompt: 'hi',
      });
      await resolveEntered.promise;

      // 2. Concurrent remove starts -> drains in-flight dispatch -> sees registered running AgentRun -> MUST reject with workspace-in-use!
      const removePromise = workspaces.remove(fx.store.principal, ws.workspace_id);
      resolveRelease.resolve();

      const [runView] = await Promise.all([
        dispatchPromise,
        assert.rejects(() => removePromise, err => err.code === 'workspace-in-use'),
      ]);
      assert.equal(runView.state, RunState.running);
      assert.equal(fx.liveRegs.size, 1, 'registry entry must remain intact when remove is rejected by in-flight dispatch');
      assert.equal(workspaces.get(fx.store.principal, ws.workspace_id).state, EnvironmentState.ready, 'workspace must remain ready after rejected remove');
    } finally {
      await fx.cleanup();
    }
  });

  it('persists daemon_managed on first SSH ensureConnected with NULL arch and probes read-only after central restart (I11)', async () => {
    const fx = makeControlFixture();
    try {
      const daemonRuns = new Map();
      const probeCalls = [];
      const mockClient = {
        closed: false,
        async info() { return { arch: HostArch.amd64, docker: { available: false, rootless: false }, managed_config_dir: '/tmp/m' }; },
        async listAgents(envId) { return { runs: [...daemonRuns.values()].filter(r => r.env_id === envId) }; },
        async attachActiveRuns() { return []; },
        close() {},
      };
      // First connect BEFORE restart: host row starts with arch=NULL and daemon_sha256=NULL (no distDir binaries).
      const daemons1 = new DaemonDeployer({ store: fx.store, profiles: fx.profiles, connectFn: async () => mockClient });
      await daemons1.ensureConnected(fx.hostId);
      const hostAfter = fx.store.db.prepare('SELECT arch, tools_json FROM hosts WHERE host_id=?').get(fx.hostId);
      assert.equal(hostAfter.arch, HostArch.amd64);
      assert.equal(JSON.parse(hostAfter.tools_json).daemon_managed, true, 'first ensureConnected must persist daemon_managed=true');

      const ws1 = fx.makeWorkspaceProvider(daemons1);
      const ws = await ws1.create(fx.store.principal, { host_id: fx.hostId, root: '/srv/ssh-i11', name: 'ssh-i11', kind: EnvironmentKind.host });
      daemonRuns.set('run-survive', { run_id: 'run-survive', env_id: ws.workspace_id, state: RunState.running });

      // Simulate central restart: brand-new DaemonDeployer & WorkspaceProvider over same SQLite DB; connectFn records probeOnly!
      const daemons2 = new DaemonDeployer({
        store: fx.store, profiles: fx.profiles,
        connectFn: async (_row, _artifact, opts) => {
          probeCalls.push(opts);
          return mockClient;
        },
      });
      const ws2 = fx.makeWorkspaceProvider(daemons2, createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, daemons: daemons2,
      }));

      // 1. Surviving daemon run MUST be discovered via read-only probeOnly=true and block remove with workspace-in-use!
      await assert.rejects(() => ws2.remove(fx.store.principal, ws.workspace_id), err => err.code === 'workspace-in-use');
      assert.equal(probeCalls.length, 1);
      assert.equal(probeCalls[0]?.probeOnly, true, 'occupancy probe must pass probeOnly=true (never upgrade/restart daemon)');

      // 2. When existing daemon socket is unreachable via createSshDaemonConnector probeOnly, fail closed without upload/kill!
      const sshLog = join(fx.dir, 'ssh.log');
      const fakeSsh = join(fx.dir, 'fake-ssh');
      writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sshLog)}\nexit 1\n`, 'utf8');
      chmodSync(fakeSsh, 0o755);
      const realProbeDeployer = new DaemonDeployer({
        store: fx.store, profiles: fx.profiles, distDir: fx.dir,
        connectFn: createSshDaemonConnector({ distDir: fx.dir, sshBin: fakeSsh }),
      });
      const ws3 = fx.makeWorkspaceProvider(realProbeDeployer, createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, daemons: realProbeDeployer,
      }));
      await assert.rejects(() => ws3.remove(fx.store.principal, ws.workspace_id), err => err.code === 'workspace-occupancy-unknown');
      const invoked = await import('node:fs').then(m => m.readFileSync(sshLog, 'utf8'));
      assert.equal(invoked.includes('nohup'), false, 'probeOnly must NEVER launch/restart daemon');
      assert.equal(invoked.includes('kill'), false, 'probeOnly must NEVER kill existing daemon');
      assert.equal(invoked.includes('sha256sum'), false, 'probeOnly must NEVER upload/upgrade binary');
    } finally {
      await fx.cleanup();
    }
  });

  it('detects upgraded pre-flag SSH host rows (managed_config_dir / docker_rootless) while keeping pure SSH hosts removable, and removes SSH sandboxes read-only without upgrading shared daemon', async () => {
    const fx = makeControlFixture();
    try {
      // Finding 1: Exact SQLite row written by older 4589b0d DaemonDeployer when arch was NULL:
      // arch='linux/amd64', managed_config_dir='/test', daemon_sha256=NULL, tools_json='{"docker_rootless":false}'.
      fx.store.db.prepare('UPDATE hosts SET arch=?,managed_config_dir=?,daemon_sha256=NULL,docker_ready=1,tools_json=? WHERE host_id=?')
        .run(HostArch.amd64, '/test', JSON.stringify({ docker_rootless: false }), fx.hostId);
      const wsLegacyUpgraded = await fx.makeWorkspaceProvider().create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/upgraded-bare', name: 'upgraded-bare', kind: EnvironmentKind.host,
      });

      const connectModes = [];
      const removedContainers = [];
      const daemonRuns = new Map([['run-old-ssh', { run_id: 'run-old-ssh', env_id: wsLegacyUpgraded.workspace_id, state: RunState.running }]]);
      const probeClient = {
        closed: false,
        async listAgents(envId) { return { runs: [...daemonRuns.values()].filter(r => r.env_id === envId) }; },
        async listSandboxes() { return { containers: [] }; },
        async removeSandbox(cid) { removedContainers.push(cid); },
        close() { this.closed = true; },
      };
      const coldDeployer = new DaemonDeployer({
        store: fx.store, profiles: fx.profiles,
        connectFn: async (_row, _art, opts) => {
          connectModes.push(Boolean(opts?.probeOnly));
          return { ...probeClient, closed: false };
        },
      });
      const coldWs = fx.makeWorkspaceProvider(coldDeployer, createWorkspaceInUseCheck({
        sessions: { list: () => [], get: () => undefined },
        workspaceRegistry: fx.registry, router: fx.router, daemons: coldDeployer,
      }));

      // 1a. Upgraded pre-flag SSH bare-host with running agent MUST probe via probeOnly=true and refuse remove!
      await assert.rejects(() => coldWs.remove(fx.store.principal, wsLegacyUpgraded.workspace_id), err => err.code === 'workspace-in-use');
      assert.deepEqual(connectModes, [true], 'upgraded pre-flag SSH bare-host must probe existing daemon read-only');

      // 1b. Pure SSH host (no daemon_sha256, no managed_config_dir, no docker_rootless/reverse_ws/daemon_managed) removes with 0 daemon calls!
      const pureHostId = 'host-pure-ssh';
      const at = now();
      fx.store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,tools_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,0,?,?,?)`).run(pureHostId, fx.store.principal, 'pure-ssh', 'ssh', 'pure-ssh', '[]', HostState.ready, 1, JSON.stringify({ rg: '/usr/bin/rg' }), at, at);
      const wsPure = await fx.makeWorkspaceProvider().create(fx.store.principal, {
        host_id: pureHostId, root: '/srv/pure', name: 'pure', kind: EnvironmentKind.host,
      });
      connectModes.length = 0;
      await coldWs.remove(fx.store.principal, wsPure.workspace_id);
      assert.deepEqual(connectModes, [], 'truly pure SSH host must not probe Go daemon on remove');

      // Finding 2: Cold removal of idle SSH sandbox A on host also running B MUST use probeOnly=true for BOTH listAgents AND removeSandbox (never deploy/restart)!
      const wsSbId = 'ws-sb-idle-a';
      fx.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,tombstone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,1,?,0,?,?)`).run(wsSbId, fx.store.principal, 'sb-a', fx.hostId, EnvironmentKind.sandbox, '/workspace', 'cid-sb-a', join(fx.dir, 'anchors', wsSbId, 'sb-a'), EnvironmentState.ready, at, at);
      connectModes.length = 0;
      await coldWs.remove(fx.store.principal, wsSbId);
      assert.deepEqual(removedContainers, ['cid-sb-a']);
      assert.ok(connectModes.length >= 2 && connectModes.every(m => m === true), `sandbox remove must ONLY use probeOnly=true connections (never deploy/restart), saw: ${JSON.stringify(connectModes)}`);
    } finally {
      await fx.cleanup();
    }
  });

  it('converges create-interrupted unknown sandbox on SSH host when daemon not yet running (E12) AND attaches existing daemon without upgrading on ordinary reconnect (I11)', async () => {
    const fx = makeControlFixture();
    try {
      const at = now();
      const wsUnkId = 'ws-unk-create';
      fx.store.db.prepare('UPDATE hosts SET arch=?,docker_ready=1 WHERE host_id=?').run(HostArch.amd64, fx.hostId);
      fx.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,error_code,tombstone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,1,?,?,0,?,?)`).run(wsUnkId, fx.store.principal, 'unk-sb', fx.hostId, EnvironmentKind.sandbox, '/workspace', null, join(fx.dir, 'anchors', wsUnkId, 'unk-sb'), EnvironmentState.unknown, 'daemon-disconnected', at, at);

      // 1. Finding 6 (E12): daemon not yet running (probeOnly fails), but ensureConnected starts it cleanly -> unknown sandbox converges to ready!
      let daemonRunning = false;
      const calls = [];
      const recDeployer = new DaemonDeployer({
        store: fx.store, profiles: fx.profiles,
        connectFn: async (_row, _art, opts) => {
          calls.push(opts ?? {});
          if (opts?.probeOnly && !daemonRunning) throw Object.assign(new Error('not running'), { code: 'daemon-not-running' });
          daemonRunning = true;
          return {
            closed: false,
            async info() { return { arch: HostArch.amd64, docker: { available: true, rootless: false }, managed_config_dir: '/m' }; },
            async listSandboxes() { return { containers: [{ env_id: wsUnkId, container_id: 'cid-recovered', running: true }] }; },
            async listAgents() { return { runs: [] }; },
            async attachActiveRuns() { return []; },
            close() {},
          };
        },
      });
      const recWs = fx.makeWorkspaceProvider(recDeployer);
      const rec = await recWs.reconcile();
      await rec.settled;
      assert.equal(rec.reconciled, 1, 'reconcile must start/connect daemon for create-interrupted unknown sandbox');
      assert.equal(calls[0]?.allowUpgrade, false, 'reconcile connect must NOT request daemon upgrade');
      const converged = fx.store.db.prepare('SELECT state, container_id FROM workspaces WHERE workspace_id=?').get(wsUnkId);
      assert.deepEqual({ state: converged.state, container_id: converged.container_id }, { state: EnvironmentState.ready, container_id: 'cid-recovered' });

      // 2. I11 + Finding 6: createSshDaemonConnector with allowUpgrade=false attaches to running socket WITHOUT sha256sum/upload/kill AND preserves hosts.daemon_sha256!
      const sshLog = join(fx.dir, 'ssh-existing.log');
      const fakeSsh = join(fx.dir, 'fake-ssh-existing');
      const remoteDir = join(fx.dir, 'remote-bin');
      const stateDir = join(fx.dir, 'remote-state');
      mkdirSync(remoteDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const remoteBin = join(remoteDir, 'agent-studio-daemon');
      const remoteSock = join(stateDir, 'daemon.sock');
      // Local distDir holds a DIFFERENT binary than the pre-recorded remote daemon SHA (Finding 6).
      writeFileSync(join(fx.dir, 'agent-studio-daemon-linux-amd64'), 'LOCAL-DIFFERENT-BINARY-V2', 'utf8');
      const oldRemoteSha = 'a'.repeat(64);
      fx.store.db.prepare('UPDATE hosts SET daemon_sha256=? WHERE host_id=?').run(oldRemoteSha, fx.hostId);
      // Real listening Unix socket + shim executable so the REAL POSIX shell probe script runs end-to-end!
      const sockSrv = createServer(c => c.end()).listen(remoteSock);
      const modeFile = join(fx.dir, 'probe-mode');
      writeFileSync(modeFile, 'alive', 'utf8');
      writeFileSync(remoteBin, `#!/bin/sh\nmode=$(cat ${JSON.stringify(modeFile)})\nif [ "$mode" = "eacces" ]; then echo "connect-uds: dial failed: connect: permission denied" >&2; exit 1; fi\nif [ "$mode" = "refused" ]; then echo "connect-uds: dial failed: connect: connection refused" >&2; exit 1; fi\nwhile IFS= read -r line; do [ -n "$line" ] && printf '{"jsonrpc":"2.0","id":1,"result":{"arch":"linux/amd64","docker":{"available":true,"rootless":false},"managed_config_dir":"/m"}}\\n'; done\n`, 'utf8');
      chmodSync(remoteBin, 0o755);
      writeFileSync(fakeSsh, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sshLog)}\nfor arg in "$@"; do cmd="$arg"; done\nexec /bin/sh -c "$cmd"\n`, 'utf8');
      chmodSync(fakeSsh, 0o755);
      const connector = createSshDaemonConnector({ distDir: fx.dir, sshBin: fakeSsh, remoteDir, stateDir });
      try {
        // 2a. ALIVE attach via DaemonDeployer.ensureConnected: zero upgrade/restart AND preserves oldRemoteSha!
        const liveDeployer = new DaemonDeployer({ store: fx.store, profiles: fx.profiles, distDir: fx.dir, connectFn: connector });
        await liveDeployer.ensureConnected(fx.hostId, { allowUpgrade: false });
        liveDeployer.dispose();
        const afterAttach = fx.store.db.prepare('SELECT daemon_sha256 FROM hosts WHERE host_id=?').get(fx.hostId);
        assert.equal(afterAttach.daemon_sha256, oldRemoteSha, 'pure attach must NOT overwrite hosts.daemon_sha256 with local artifact digest (Finding 6)');
        const logAlive = readFileSync(sshLog, 'utf8');
        assert.equal(logAlive.includes('sha256sum'), false, 'ordinary reconnect to running daemon must NOT upgrade binary');
        assert.equal(logAlive.includes('kill'), false, 'ordinary reconnect to running daemon must NOT kill running daemon');
        assert.equal(logAlive.includes('nohup'), false, 'ordinary reconnect to running daemon must NOT restart daemon');

        // 2b. Finding 2 (EACCES / INDETERMINATE): inaccessible existing socket MUST fail closed with daemon-state-unknown (ZERO upload/kill/restart)!
        writeFileSync(sshLog, '', 'utf8');
        writeFileSync(modeFile, 'eacces', 'utf8');
        const wsEaccesId = 'ws-unk-eacces';
        fx.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,generation,state,error_code,tombstone,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,1,?,?,0,?,?)`).run(wsEaccesId, fx.store.principal, 'unk-ea', fx.hostId, EnvironmentKind.sandbox, '/workspace-eacces', null, join(fx.dir, 'anchors', wsEaccesId, 'unk-ea'), EnvironmentState.unknown, 'daemon-disconnected', at, at);
        await assert.rejects(() => connector({ alias: 'ssh-box', arch: HostArch.amd64 }, undefined, { allowUpgrade: false }), err => err.code === 'daemon-state-unknown');
        const eaDeployer = new DaemonDeployer({ store: fx.store, profiles: fx.profiles, distDir: fx.dir, connectFn: connector });
        const eaRec = await fx.makeWorkspaceProvider(eaDeployer).reconcile();
        await eaRec.settled;
        assert.equal(fx.store.db.prepare('SELECT state FROM workspaces WHERE workspace_id=?').get(wsEaccesId).state, EnvironmentState.unknown, 'EACCES indeterminate host must leave unknown sandbox untouched');
        const logEa = readFileSync(sshLog, 'utf8');
        assert.equal(logEa.includes('sha256sum'), false, 'INDETERMINATE probe must NEVER upload/upgrade binary');
        assert.equal(logEa.includes('kill'), false, 'INDETERMINATE probe must NEVER kill existing daemon');
        assert.equal(logEa.includes('nohup'), false, 'INDETERMINATE probe must NEVER restart daemon');

        // 2c. STOPPED (stale socket connection refused) still rejects probeOnly with daemon-not-running!
        writeFileSync(modeFile, 'refused', 'utf8');
        await assert.rejects(() => connector({ alias: 'ssh-box', arch: HostArch.amd64 }, undefined, { probeOnly: true }), err => err.code === 'daemon-not-running');

        // 2d. Finding 3 (review #6201788569): read-only connect succeeds even with stateDir=0300 (non-listable) OR pidfile=000 (unreadable), while stateDir=000 still fails closed!
        writeFileSync(modeFile, 'alive', 'utf8');
        const pidFile = join(stateDir, 'daemon.pid');
        writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
        try {
          chmodSync(stateDir, 0o300);
          const c300 = await connector({ alias: 'ssh-box', arch: HostArch.amd64 }, undefined, { probeOnly: true });
          c300.close();
          chmodSync(stateDir, 0o700);
          chmodSync(pidFile, 0o000);
          const cPid0 = await connector({ alias: 'ssh-box', arch: HostArch.amd64 }, undefined, { probeOnly: true });
          cPid0.close();
          chmodSync(pidFile, 0o600);
          chmodSync(stateDir, 0o000);
          await assert.rejects(() => connector({ alias: 'ssh-box', arch: HostArch.amd64 }, undefined, { allowUpgrade: false }), err => err.code === 'daemon-state-unknown');
        } finally {
          chmodSync(stateDir, 0o700);
          chmodSync(pidFile, 0o600);
        }
      } finally {
        sockSrv.close();
      }
    } finally {
      await fx.cleanup();
    }
  });
});
