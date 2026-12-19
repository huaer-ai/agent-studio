// Round-5 Batch I2 (#236, #237): DaemonDeployer TOCTOU & registerClient fencing,
// DaemonHub unconditional disconnectHost on token commit/revoke, and SSH connector pre-swap SHA-256 + upload timeout.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostArch, HostState, Store, StudioError, now } from '../store.mjs';
import { DaemonDeployer } from './daemon-deployer.mjs';
import { DaemonHub } from './daemon-hub.mjs';
import { binaryDigest, createSshDaemonConnector, sshUploadFile } from './daemon-ssh-connector.mjs';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const ID_C = 'c'.repeat(64);

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixture(t, prefix = 'as-r5-i2-hosts-') {
  const dir = makeTempDir(t, prefix);
  const store = new Store(dir);
  t.after(() => store.close());
  return { dir, store };
}

function seedSshHost(store, { host_id = 'h-ssh', name = 'sshbox', identity = ID_A, generation = 1, state = HostState.ready } = {}) {
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,arch,docker_ready,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(host_id, store.principal, name, 'ssh', name, '[]', state, generation, identity, HostArch.amd64, 1, '{}', at, at);
}

function makeFakeClient({ infoImpl = async () => ({ identity: ID_A, arch: HostArch.amd64, docker: { available: true } }) } = {}) {
  const client = {
    closed: false,
    closeCount: 0,
    info: infoImpl,
    close() { client.closed = true; client.closeCount += 1; },
  };
  return client;
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
}

describe('R5 Batch I2 (#236): DaemonDeployer TOCTOU & registerClient fencing + DaemonHub unconditional disconnect', () => {
  it('#verifyDaemonIdentity re-reads live host row after daemon.info() so concurrent refresh never triggers false mismatch', async t => {
    const { store } = makeFixture(t);
    seedSshHost(store, { host_id: 'h-dd1', name: 'dd1', identity: ID_A, generation: 1 });
    seedSshHost(store, { host_id: 'h-dd2', name: 'dd2', identity: ID_A, generation: 1 });

    const mismatches = [];
    const clientsByHost = {
      'h-dd1': makeFakeClient({
        infoImpl: async () => {
          store.db.prepare('UPDATE hosts SET identity=?,generation=2,error_code=NULL WHERE host_id=?').run(ID_B, 'h-dd1');
          return { identity: ID_B, arch: HostArch.amd64, docker: { available: true } };
        },
      }),
      'h-dd2': makeFakeClient({
        infoImpl: async () => {
          store.db.prepare('UPDATE hosts SET identity=?,generation=2,error_code=NULL WHERE host_id=?').run(ID_B, 'h-dd2');
          return { identity: ID_C, arch: HostArch.amd64, docker: { available: true } };
        },
      }),
    };
    const daemons = new DaemonDeployer({
      store,
      connectFn: async row => clientsByHost[row.host_id],
      onIdentityMismatch: async (hid, gen) => { mismatches.push({ hid, gen }); },
    });
    t.after(() => daemons.dispose());

    // Case 1: concurrent refresh to ID_B and daemon reports ID_B -> connects cleanly.
    const c1 = await daemons.ensureConnected('h-dd1');
    assert.equal(c1, clientsByHost['h-dd1']);
    assert.equal(c1.closed, false);
    assert.equal(c1._verifiedIdentity, ID_B);
    assert.deepEqual(mismatches, []);
    assert.deepEqual({ ...store.db.prepare('SELECT identity,generation,error_code FROM hosts WHERE host_id=?').get('h-dd1') }, {
      identity: ID_B, generation: 2, error_code: null,
    });

    // Case 2: concurrent refresh to ID_B while stale daemon reports ID_C -> rejects connect, does not mark mismatch or call onIdentityMismatch.
    await assert.rejects(
      () => daemons.ensureConnected('h-dd2'),
      err => err instanceof StudioError && err.code === 'host-identity-changed',
    );
    assert.equal(clientsByHost['h-dd2'].closed, true);
    assert.deepEqual(mismatches, []);
    assert.deepEqual({ ...store.db.prepare('SELECT identity,generation,error_code FROM hosts WHERE host_id=?').get('h-dd2') }, {
      identity: ID_B, generation: 2, error_code: null,
    });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='host.identity'").get().n, 0);
  });

  it('DaemonDeployer.registerClient closes prior client and fences in-flight SSH ensureConnected()', async t => {
    const { store } = makeFixture(t);
    seedSshHost(store, { host_id: 'h-reg', name: 'hreg', identity: ID_A });

    const connectEntered = Promise.withResolvers();
    const connectRelease = Promise.withResolvers();
    const sshLate = makeFakeClient();
    const daemons = new DaemonDeployer({
      store,
      connectFn: async () => {
        connectEntered.resolve();
        await connectRelease.promise;
        return sshLate;
      },
    });
    t.after(() => daemons.dispose());

    const sshOld = makeFakeClient();
    const wsFirst = makeFakeClient();
    daemons.registerClient('h-reg', sshOld);
    daemons.registerClient('h-reg', wsFirst);
    assert.equal(sshOld.closed, true, 'prior SSH client must be closed when replaced');
    assert.equal(daemons.getClient('h-reg'), wsFirst);

    // Disconnect so ensureConnected launches an in-flight SSH connect; then Reverse-WS registerClient arrives mid-flight.
    daemons.disconnectHost('h-reg');
    const connP = daemons.ensureConnected('h-reg');
    await connectEntered.promise;

    const wsArrived = makeFakeClient();
    daemons.registerClient('h-reg', wsArrived);
    assert.equal(daemons.getClient('h-reg'), wsArrived);

    connectRelease.resolve();
    await assert.rejects(
      () => connP,
      err => err instanceof StudioError && err.code === 'daemon-disconnected',
    );
    assert.equal(sshLate.closed, true, 'fenced SSH client must be closed');
    assert.equal(daemons.getClient('h-reg'), wsArrived, 'registered WS client must stay installed');
  });

  it('DaemonHub.stageHostToken().commit() and revokeHostToken() unconditionally disconnect SSH clients & fence connects', async t => {
    const { dir, store } = makeFixture(t);
    seedSshHost(store, { host_id: 'h-hub', name: 'hhub', identity: ID_A });

    let entered = Promise.withResolvers();
    let release = Promise.withResolvers();
    let lateClient = makeFakeClient();
    const daemons = new DaemonDeployer({
      store,
      connectFn: async () => {
        entered.resolve();
        await release.promise;
        return lateClient;
      },
    });
    const hub = new DaemonHub({ root: dir, store, daemons });
    t.after(() => { hub.dispose(); daemons.dispose(); });

    // 1. Active SSH client (hub.live has NO entry) -> stageHostToken().commit() must still disconnect it.
    const sshActive = makeFakeClient();
    daemons.registerClient('h-hub', sshActive);
    assert.equal(hub.isOnline('h-hub'), false);
    const staged = hub.stageHostToken('h-hub');
    staged.commit();
    assert.equal(sshActive.closed, true);
    assert.equal(daemons.getClient('h-hub'), undefined);

    // 2. In-flight SSH ensureConnected -> stageHostToken().commit() must fence it.
    const p1 = daemons.ensureConnected('h-hub');
    await entered.promise;
    const staged2 = hub.stageHostToken('h-hub');
    staged2.commit();
    release.resolve();
    await assert.rejects(() => p1, err => err instanceof StudioError && err.code === 'daemon-disconnected');
    assert.equal(lateClient.closed, true);

    // 3. Active SSH client + in-flight connect -> revokeHostToken() (with hub.live empty) disconnects & fences both.
    const sshActive2 = makeFakeClient();
    daemons.registerClient('h-hub', sshActive2);
    hub.revokeHostToken('h-hub');
    assert.equal(sshActive2.closed, true);
    assert.equal(daemons.getClient('h-hub'), undefined);

    entered = Promise.withResolvers();
    release = Promise.withResolvers();
    lateClient = makeFakeClient();
    const p2 = daemons.ensureConnected('h-hub');
    await entered.promise;
    hub.revokeHostToken('h-hub');
    release.resolve();
    await assert.rejects(() => p2, err => err instanceof StudioError && err.code === 'daemon-disconnected');
    assert.equal(lateClient.closed, true);
  });
});

describe('R5 Batch I2 (#237): daemon-ssh-connector pre-swap SHA-256 verification & upload timeout', () => {
  it('verifies SHA-256 on remoteTmp BEFORE mv -f, keeping live remoteBin untouched on mismatch and removing remoteTmp', async t => {
    const dir = makeTempDir(t, 'as-r5-i2-ssh-mismatch-');
    const distDir = join(dir, 'dist');
    const remoteDir = join(dir, 'remote-bin');
    const stateDir = join(dir, 'remote-state');
    const argsLog = join(dir, 'ssh-args.log');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const localBin = join(distDir, 'agent-studio-daemon-linux-amd64');
    writeFileSync(localBin, 'GOOD_NEW_DAEMON_BYTES\n');
    const liveBin = join(remoteDir, 'agent-studio-daemon');
    writeFileSync(liveBin, 'LIVE_EXISTING_BINARY\n');
    chmodSync(liveBin, 0o755);

    const fakeSsh = join(dir, 'fake-ssh');
    writeFileSync(fakeSsh, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}
while [ "$#" -gt 2 ]; do shift; done
cmd="$2"
case "$cmd" in
  *"cat >"*)
    # Run upload then tamper with the uploaded temp file to simulate corruption in transit.
    sh -c "$cmd"
    for f in ${JSON.stringify(remoteDir)}/agent-studio-daemon.tmp.*; do
      [ -f "$f" ] && printf 'CORRUPTED_BYTES\\n' > "$f"
    done
    exit 0
    ;;
  *)
    exec sh -c "$cmd"
    ;;
esac
`);
    chmodSync(fakeSsh, 0o755);

    const connector = createSshDaemonConnector({ distDir, sshBin: fakeSsh, remoteDir, stateDir });
    await assert.rejects(
      () => connector({ alias: 'box-1', arch: HostArch.amd64 }, undefined, { allowUpgrade: true }),
      err => err instanceof StudioError && err.code === 'daemon-digest-mismatch',
    );

    assert.equal(readFileSync(liveBin, 'utf8'), 'LIVE_EXISTING_BINARY\n', 'live binary must never be overwritten on digest mismatch');
    const leftoverTmps = readdirSync(remoteDir).filter(f => f.includes('.tmp.'));
    assert.deepEqual(leftoverTmps, [], 'corrupted remoteTmp must be cleaned up');

    const logged = readFileSync(argsLog, 'utf8');
    assert.match(logged, /ConnectTimeout=15/);
    assert.match(logged, /ServerAliveInterval=10/);
    assert.match(logged, /ServerAliveCountMax=3/);
  });

  it('uploads to remoteTmp, hashes remoteTmp, then atomically chmod+mv into remoteBin in strict order', async t => {
    const dir = makeTempDir(t, 'as-r5-i2-ssh-order-');
    const distDir = join(dir, 'dist');
    const remoteDir = join(dir, 'remote-bin');
    const stateDir = join(dir, 'remote-state');
    const cmdsLog = join(dir, 'ssh-cmds.log');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const localBin = join(distDir, 'agent-studio-daemon-linux-amd64');
    writeFileSync(join(remoteDir, 'package.json'), '{"type":"commonjs"}\n');
    writeFileSync(localBin, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
if (args[0] === 'connect-uds') {
  const sock = args[args.indexOf('--socket') + 1];
  const c = net.createConnection(sock);
  c.on('connect', () => {
    process.stdin.pipe(c);
    c.pipe(process.stdout);
    process.stdin.on('end', () => { c.end(); process.exit(0); });
  });
  c.on('error', () => process.exit(1));
  return;
}
const sock = args[args.indexOf('--listen-uds') + 1];
try { fs.unlinkSync(sock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const srv = net.createServer(conn => { conn.on('error', err => { void err; }); });
srv.listen(sock);
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`);
    chmodSync(localBin, 0o755);
    const expectedSha = binaryDigest(localBin);

    const pidFile = join(stateDir, 'daemon.pid');
    t.after(() => {
      if (existsSync(pidFile)) killPidBestEffort(Number(readFileSync(pidFile, 'utf8').trim()));
    });

    const fakeSsh = join(dir, 'fake-ssh');
    writeFileSync(fakeSsh, `#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
cmd="$2"
printf '%s\\n---END---\\n' "$cmd" >> ${JSON.stringify(cmdsLog)}
exec sh -c "$cmd"
`);
    chmodSync(fakeSsh, 0o755);

    const connector = createSshDaemonConnector({ distDir, sshBin: fakeSsh, remoteDir, stateDir });
    const client = await connector({ alias: 'box-2', arch: HostArch.amd64 }, undefined, { allowUpgrade: true });
    t.after(() => client.close());

    assert.equal(client._verifiedDaemonSha, expectedSha);
    assert.equal(binaryDigest(join(remoteDir, 'agent-studio-daemon')), expectedSha);
    assert.deepEqual(readdirSync(remoteDir).filter(f => f.includes('.tmp.')), []);

    const cmds = readFileSync(cmdsLog, 'utf8').split('\n---END---\n').filter(Boolean);
    const uploadIdx = cmds.findIndex(c => c.includes('cat > "$TMP"'));
    const hashIdx = cmds.findIndex(c => c.includes('sha256sum') && c.includes('.tmp.'));
    const swapIdx = cmds.findIndex(c => c.includes('chmod 0755') && c.includes('mv -f'));
    assert.ok(uploadIdx >= 0, 'expected remoteTmp upload command');
    assert.ok(hashIdx > uploadIdx, 'sha256sum on remoteTmp must run after upload');
    assert.ok(swapIdx > hashIdx, 'chmod+mv into remoteBin must run only after sha256sum on remoteTmp');
    assert.equal(cmds[uploadIdx].includes('mv -f'), false, 'upload command must never move into live remoteBin');
  });

  it('sshUploadFile drains stdout without deadlocking and rejects with ssh-upload-timeout on hang', async t => {
    const dir = makeTempDir(t, 'as-r5-i2-ssh-upload-');
    const localFile = join(dir, 'payload.bin');
    const targetTmp = join(dir, 'out', 'daemon.tmp.1');
    writeFileSync(localFile, 'hello-daemon-upload\n');

    // 1. Noisy stdout (>128 KiB) must be drained without deadlocking.
    const noisySsh = join(dir, 'noisy-ssh');
    writeFileSync(noisySsh, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
process.stdout.write('X'.repeat(160 * 1024));
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  fs.mkdirSync(${JSON.stringify(join(dir, 'out'))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(targetTmp)}, Buffer.concat(chunks));
  process.exit(0);
});
`);
    chmodSync(noisySsh, 0o755);
    await sshUploadFile('box-noisy', localFile, targetTmp, { sshBin: noisySsh, timeoutMs: 5000 });
    assert.equal(readFileSync(targetTmp, 'utf8'), 'hello-daemon-upload\n');

    // 2. Hanging SSH upload must reject promptly with ssh-upload-timeout.
    const hangSsh = join(dir, 'hang-ssh');
    writeFileSync(hangSsh, `#!/bin/sh\nexec sleep 30\n`);
    chmodSync(hangSsh, 0o755);
    await assert.rejects(
      () => sshUploadFile('box-hang', localFile, join(dir, 'out', 'daemon.tmp.2'), { sshBin: hangSsh, timeoutMs: 150 }),
      err => err instanceof StudioError && err.code === 'ssh-upload-timeout',
    );
  });
});
