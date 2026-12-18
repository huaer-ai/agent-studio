// Regression tests for Round-3 Batch G3 (#219, #220): BootstrapService ordering/catalog, daemon lock/PID replacement, and DaemonDeployer races.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { BootstrapService } from './bootstrap-service.mjs';
import { renderBootstrapScript } from './bootstrap-script.mjs';
import { DaemonDeployer, binaryDigest } from './daemon-deployer.mjs';
import { DaemonHub } from './daemon-hub.mjs';
import { buildEnsureDaemonCmd } from './daemon-ssh-connector.mjs';

const execFileAsync = promisify(execFile);

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeClient(identity) {
  return {
    closed: false,
    info: async () => ({ identity, arch: HostArch.amd64, hostname: 'box', docker: { available: true }, tools: {} }),
    close() { this.closed = true; },
  };
}

class TrackedProfileService extends ProfileService {
  constructor(opts, timeline) {
    super(opts);
    this.timeline = timeline;
  }
  async refresh(host_id) {
    this.timeline.push(['profile-refresh', host_id]);
    return super.refresh(host_id);
  }
}

describe('R3 Batch G3 (#219): BootstrapService atomic path ordering & catalog notifications', () => {
  it('invokes finalizeIdentityChange before profiles.refresh and emits onCatalogChange post-commit', async t => {
    const dir = makeTempDir(t, 'as-r3-g3-boot-');
    const store = new Store(dir);
    t.after(() => store.close());

    const distDir = join(dir, 'dist');
    mkdirSync(distDir, { recursive: true });
    const binPath = join(distDir, 'agent-studio-daemon-linux-amd64');
    writeFileSync(binPath, '#!/bin/sh\necho stub\n');
    const sha = binaryDigest(binPath);

    const timeline = [];
    const catalogEvents = [];
    const profiles = new TrackedProfileService({
      store,
      credentials: () => undefined,
      onCatalogChange: protocols => catalogEvents.push([...protocols].sort()),
    }, timeline);
    const hosts = new HostProvider({ store });
    hosts.onEvent(ev => timeline.push(['host-event', ev.type, ev.generation]));
    const daemons = new DaemonDeployer({ store, profiles, distDir });
    const daemonHub = new DaemonHub({ root: dir, store, daemons });
    const bootstrap = new BootstrapService({
      hosts, profiles, daemons, daemonHub, distDir,
      getOrigin: () => 'https://studio.example.com',
    });
    t.after(async () => { daemonHub.dispose(); daemons.dispose(); await hosts.dispose(); });

    const p1 = profiles.create(store.principal, {
      name: 'p-anth',
      content: { model_config: { providers: { p: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', models: ['claude-sonnet-4'] } } } },
    });
    const p2 = profiles.create(store.principal, {
      name: 'p-oai',
      content: { model_config: { providers: { p: { api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: ['gpt-5'] } } } },
    });
    catalogEvents.length = 0;

    // 1. Fresh atomic bootstrap with p1 emits p1's protocol.
    const idA = 'a'.repeat(64);
    const tok1 = bootstrap.issueToken(store.principal, { name: 'node-1', profile_id: p1.profile_id });
    const first = await bootstrap.completeCallback({
      token: tok1.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idA, hostname: 'node-1',
    }, '10.0.0.10');
    assert.deepEqual(catalogEvents, [['anthropic-messages']]);

    // 2. Atomic replacement with new identity idB & profile p2 runs finalizeIdentityChange BEFORE profiles.refresh and emits both protocols.
    timeline.length = 0;
    catalogEvents.length = 0;
    const idB = 'b'.repeat(64);
    const tok2 = bootstrap.issueToken(store.principal, { name: 'node-1', profile_id: p2.profile_id, replace_host: true });
    const second = await bootstrap.completeCallback({
      token: tok2.token, arch: HostArch.amd64, daemon_sha256: sha, identity: idB, hostname: 'node-1-new',
    }, '10.0.0.11');
    assert.equal(second.host_id, first.host_id);
    assert.deepEqual(catalogEvents, [['anthropic-messages', 'openai-responses']]);
    const evIdx = timeline.findIndex(e => e[0] === 'host-event' && e[1] === 'generation');
    const refIdx = timeline.findIndex(e => e[0] === 'profile-refresh' && e[1] === first.host_id);
    assert.ok(evIdx >= 0 && refIdx > evIdx, `expected generation event before profile.refresh, got ${JSON.stringify(timeline)}`);
  });
});

describe('R3 Batch G3 (#219): Daemon replacement PID exit wait & stale .start.lock reclamation', () => {
  it('reclaims stale .start.lock (dead PID and expired timestamp), releases lock on exit, and waits for old daemon exit before spawning replacement', async t => {
    const dir = makeTempDir(t, 'as-r3-g3-lock-');
    const stateDir = join(dir, 'state');
    const binDir = join(dir, 'bin');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const remoteBin = join(binDir, 'agent-studio-daemon');
    const remoteSock = join(stateDir, 'daemon.sock');
    const pidFile = join(stateDir, 'daemon.pid');
    const lockDir = join(stateDir, '.start.lock');
    const eventLog = join(stateDir, 'events.log');
    const slowFlag = join(stateDir, 'slow-exit');

    const killTrackedPids = () => {
      const pids = new Set();
      if (existsSync(pidFile)) pids.add(Number(readFileSync(pidFile, 'utf8').trim()));
      if (existsSync(eventLog)) {
        for (const line of readFileSync(eventLog, 'utf8').split('\n')) {
          const m = /^started:(\d+)$/.exec(line.trim());
          if (m) pids.add(Number(m[1]));
        }
      }
      for (const pid of pids) {
        if (Number.isInteger(pid) && pid > 1) {
          try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
        }
      }
    };
    t.after(killTrackedPids);

    writeFileSync(join(binDir, 'package.json'), '{"type":"commonjs"}\n');
    writeFileSync(remoteBin, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
if (args[0] === 'connect-uds') {
  const sock = args[args.indexOf('--socket') + 1];
  const c = net.createConnection(sock);
  c.on('connect', () => { c.end(); process.exit(0); });
  c.on('error', () => process.exit(1));
  return;
}
const state = args[args.indexOf('--state-dir') + 1];
const sock = args[args.indexOf('--listen-uds') + 1];
const log = state + '/events.log';
try { fs.unlinkSync(sock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
fs.appendFileSync(log, 'started:' + process.pid + '\\n');
const srv = net.createServer(conn => conn.end());
srv.listen(sock);
process.on('SIGTERM', () => {
  if (fs.existsSync(state + '/ignore-term')) return;
  const finish = () => {
    fs.appendFileSync(log, 'exited:' + process.pid + '\\n');
    srv.close(() => process.exit(0));
  };
  if (fs.existsSync(state + '/slow-exit')) setTimeout(finish, 300);
  else finish();
});
`);
    chmodSync(remoteBin, 0o755);

    // 1. Seed a stale .start.lock owned by a non-existent PID -> buildEnsureDaemonCmd must reclaim it and start daemon cleanly.
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'pid'), '999999 1\n');
    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: false })]);
    assert.equal(existsSync(lockDir), false, '.start.lock must be released on exit');
    assert.equal(existsSync(remoteSock), true);
    const oldPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(oldPid) && oldPid > 1);

    // 2. Seed an expired timestamp lock with a live PID (process.pid) AND trigger upgraded replacement with 300ms slow-exit old daemon.
    writeFileSync(slowFlag, '1');
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'pid'), `${process.pid} 1\n`);
    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: true })]);
    assert.equal(existsSync(lockDir), false, 'expired .start.lock must be reclaimed and released');
    const newPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.notEqual(newPid, oldPid);
    assert.throws(() => process.kill(oldPid, 0), err => err.code === 'ESRCH');

    const lines = readFileSync(eventLog, 'utf8').trim().split('\n');
    const exitIdx = lines.indexOf(`exited:${oldPid}`);
    const newStartIdx = lines.indexOf(`started:${newPid}`);
    assert.ok(exitIdx >= 0 && newStartIdx > exitIdx, `replacement must start AFTER old PID exits, log=${lines.join(',')}`);

    // 3. SIGTERM-ignoring old daemon triggers kill -9 escalation after graceful wait.
    writeFileSync(join(stateDir, 'ignore-term'), '1');
    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: true })]);
    const finalPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.notEqual(finalPid, newPid);
    assert.throws(() => process.kill(newPid, 0), err => err.code === 'ESRCH');

    // 4. Bootstrap script stops prior PID before BOTH systemd and nohup branches with graceful wait + kill -9 escalation.
    const script = renderBootstrapScript({
      origin: 'https://studio.example.com',
      name: 'prod-1',
      digests: { 'linux/amd64': 'a'.repeat(64) },
      allow_insecure: false,
    }, 'tok123');
    const stopIdx = script.indexOf('if [ -f "$PIDFILE" ]; then\n  stop_old_daemon');
    const systemdIdx = script.indexOf('if [ "$PERSIST_MODE" = "systemd-system" ]; then');
    assert.ok(stopIdx > 0 && stopIdx < systemdIdx, 'bootstrap script must stop prior daemon.pid before systemd branch');
    assert.match(script, /kill -9 "\$old_pid"/);
    assert.match(script, /while \[ "\$w" -lt 40 \] && kill -0 "\$old_pid"/);
  });
});

describe('R3 Batch G3 (#220): DaemonDeployer disconnectHost, dispose, and syncHostProfile re-check', () => {
  it('clears connecting on disconnectHost/dispose and aborts syncProfile if host becomes unready or identity-changed during secret resolve', async t => {
    const dir = makeTempDir(t, 'as-r3-g3-dep-');
    const store = new Store(dir);
    t.after(() => store.close());

    const idA = 'a'.repeat(64);
    const at = now();
    const insertSshHost = (host_id, name) => {
      store.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,1,'{}',?,?)`,
      ).run(host_id, store.principal, name, 'ssh', name, '[]', HostState.ready, 1, idA, HostArch.amd64, at, at);
    };
    insertSshHost('h-disc', 'hdisc');
    insertSshHost('h-disp', 'hdisp');
    insertSshHost('h-sync', 'hsync');

    // 1. disconnectHost clears connecting so retry does not coalesce onto invalidated attempt.
    const firstGate = Promise.withResolvers();
    const dispGate = Promise.withResolvers();
    let discCalls = 0;
    const client1 = makeFakeClient(idA);
    const client2 = makeFakeClient(idA);
    const clientDisp = makeFakeClient(idA);
    const deployer = new DaemonDeployer({
      store,
      connectFn: async row => {
        if (row.host_id === 'h-disc') {
          discCalls += 1;
          return discCalls === 1 ? firstGate.promise : client2;
        }
        return dispGate.promise;
      },
    });

    const p1 = deployer.ensureConnected('h-disc');
    assert.equal(deployer.connecting.has('h-disc'), true);
    deployer.disconnectHost('h-disc');
    assert.equal(deployer.connecting.has('h-disc'), false);

    const p2 = deployer.ensureConnected('h-disc');
    assert.equal(await p2, client2);
    assert.equal(discCalls, 2);
    firstGate.resolve(client1);
    await assert.rejects(() => p1, err => err instanceof StudioError && err.code === 'daemon-disconnected');
    assert.equal(client1.closed, true);
    assert.equal(deployer.getClient('h-disc'), client2);

    // 2. dispose() invalidates in-flight connecting hosts and clears connecting map.
    const pDisp = deployer.ensureConnected('h-disp');
    assert.equal(deployer.connecting.has('h-disp'), true);
    deployer.dispose();
    assert.equal(deployer.connecting.size, 0);
    dispGate.resolve(clientDisp);
    await assert.rejects(() => pDisp, err => err instanceof StudioError && err.code === 'daemon-disconnected');
    assert.equal(clientDisp.closed, true);
    assert.equal(deployer.clients.size, 0);

    // 3. #syncHostProfileSerialized re-checks host state & error_code after resolveAllSecrets().
    let mutateOnResolve = null;
    const profiles = new ProfileService({
      store,
      credentials: () => ({
        async describe() { return { configured: true }; },
        async resolve(ref) {
          if (mutateOnResolve) mutateOnResolve();
          return { value: `secret-for-${ref}` };
        },
      }),
    });
    const prof = profiles.create(store.principal, {
      name: 'sync-prof',
      content: { secrets: ['AGENT_STUDIO_API_TOKEN'] },
    });
    await profiles.assign(store.principal, 'h-sync', prof.profile_id);

    let syncCalls = 0;
    const syncClient = { closed: false, close() { this.closed = true; }, syncProfile: async () => { syncCalls += 1; return { ok: true }; } };
    const syncDeployer = new DaemonDeployer({ store, profiles });
    syncDeployer.registerClient('h-sync', syncClient);
    t.after(() => syncDeployer.dispose());

    mutateOnResolve = () => store.db.prepare('UPDATE hosts SET error_code=? WHERE host_id=?').run('host-identity-changed', 'h-sync');
    const r1 = await syncDeployer.syncHostProfile('h-sync');
    assert.deepEqual(r1, { synced: false, reason: 'host-identity-changed' });
    assert.equal(syncCalls, 0);

    store.db.prepare('UPDATE hosts SET error_code=NULL WHERE host_id=?').run('h-sync');
    mutateOnResolve = () => store.db.prepare('UPDATE hosts SET state=? WHERE host_id=?').run(HostState.removed, 'h-sync');
    const r2 = await syncDeployer.syncHostProfile('h-sync');
    assert.deepEqual(r2, { synced: false, reason: 'host-not-ready' });
    assert.equal(syncCalls, 0);
  });
});
