// Regression tests for Round-4 Batch H3 (#229, #230): DaemonClient holdback drain & mid-paging truncation,
// stop_old_daemon PID/empty-COMM guards, .start.lock reclaim mutex & release ownership, and probeRemoteState recycled PID handling.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { StudioError } from '../store.mjs';
import { DaemonClient } from './daemon-client.mjs';
import { createSubState, ingestAttachEvents, isRangeTruncated, prepareReattachCommit } from './daemon-replay-helpers.mjs';
import { buildEnsureDaemonCmd, buildProbeRemoteStateCmd, createSshDaemonConnector } from './daemon-ssh-connector.mjs';
import { renderBootstrapScript } from './bootstrap-script.mjs';

const execFileAsync = promisify(execFile);

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockDaemonClient(onCall) {
  let lineCb = null;
  let closeCb = null;
  let closed = false;
  const push = obj => { if (!closed && lineCb) lineCb(JSON.stringify(obj)); };
  const client = DaemonClient.fromTransport({
    sendLine(raw) {
      const req = JSON.parse(raw);
      Promise.resolve().then(() => onCall(req, push)).then(
        result => { if (result !== undefined) push({ jsonrpc: '2.0', id: req.id, result }); },
        err => push({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err?.message ?? String(err) } }),
      );
    },
    onLine(cb) { lineCb = cb; },
    onClose(cb) { closeCb = cb; },
    close() { if (!closed) { closed = true; closeCb?.('closed'); } },
  });
  return {
    client,
    emitEvent(ev) { push({ jsonrpc: '2.0', method: 'agent.event', params: ev }); },
  };
}

function seqRange(run_id, from, to) {
  const out = [];
  for (let s = from; s <= to; s += 1) out.push({ run_id, seq: s, kind: 'stdout', data: `e${s}` });
  return out;
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err?.code !== 'ESRCH') throw err; }
}

function writeFakeDaemonScript(binDir, remoteBin, { overwriteLockPid = null, connectRefused = false } = {}) {
  writeFileSync(join(binDir, 'package.json'), '{"type":"commonjs"}\n');
  writeFileSync(remoteBin, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
if (args[0] === 'connect-uds') {
  if (${JSON.stringify(connectRefused)}) {
    process.stderr.write('dial unix: connection refused\\n');
    process.exit(1);
  }
  const sock = args[args.indexOf('--socket') + 1];
  const c = net.createConnection(sock);
  c.on('connect', () => { c.end(); process.exit(0); });
  c.on('error', () => { process.stderr.write('dial unix: connection refused\\n'); process.exit(1); });
  return;
}
const state = args[args.indexOf('--state-dir') + 1];
const sock = args[args.indexOf('--listen-uds') + 1];
if (${JSON.stringify(overwriteLockPid)} !== null) {
  fs.writeFileSync(state + '/.start.lock/pid', ${JSON.stringify(overwriteLockPid)} + ' 9999999999\\n');
}
try { fs.unlinkSync(sock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const srv = net.createServer(conn => conn.end());
srv.listen(sock);
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`);
  chmodSync(remoteBin, 0o755);
}

describe('R4 Batch H3 (#229): Mid-paging ring-buffer truncation handling', () => {
  it('resets pre-gap events on page > 0 truncation, drains post-truncation + live events, and flags isRangeTruncated accurately', async () => {
    let pageCalls = 0;
    const { client, emitEvent } = makeMockDaemonClient(req => {
      if (req.method !== 'agent.attach') return {};
      if (pageCalls === 0) {
        pageCalls += 1;
        return { last_seq: 0, truncated: false, has_more: false, events: [] };
      }
      if (req.params.last_seq === 0) {
        return { last_seq: 100, next_seq: 100, has_more: true, truncated: false, events: seqRange('r-trunc', 1, 100) };
      }
      // Ring buffer evicted 1..500 before page 1; live 601 & 602 also arrive in-flight.
      emitEvent({ run_id: 'r-trunc', seq: 601, kind: 'stdout' });
      emitEvent({ run_id: 'r-trunc', seq: 602, kind: 'stdout' });
      return { last_seq: 600, has_more: false, truncated: true, events: seqRange('r-trunc', 501, 600) };
    });

    // Initialize shared subscriber at cursor = 0 so wireFromSeq (0) < fromSeq (50).
    await client.attachAgent('r-trunc', 0);
    const seen = [];
    client.onEvent(ev => seen.push(ev.seq));

    const attached = await client.attachAndReplay('r-trunc', 50);
    assert.equal(attached.truncated, true, 'must report truncated=true when 101..500 were evicted after fromSeq=50');
    assert.deepEqual(attached.events.map(e => e.seq), seqRange('r-trunc', 501, 600).map(e => e.seq));

    // Shared stream advances cursor to 500 and drains 501..600 + live 601..602 without wedging at 101.
    const expectedShared = [];
    for (let s = 501; s <= 602; s += 1) expectedShared.push(s);
    assert.deepEqual(seen, expectedShared);
    assert.equal(client.lastSeqOf('r-trunc'), 602);

    emitEvent({ run_id: 'r-trunc', seq: 603, kind: 'stdout' });
    assert.equal(seen.at(-1), 603);
    client.close();
  });

  it('isRangeTruncated & prepareReattachCommit handle post-truncation boundaries and concurrent pre/post-wrap callers', () => {
    const attached = { truncated: true, last_seq: 600, events: seqRange('r', 501, 600) };
    assert.equal(isRangeTruncated(attached, 50, 0), true);
    assert.equal(isRangeTruncated(attached, 499, 0), true);
    assert.equal(isRangeTruncated(attached, 500, 0), false);
    assert.equal(isRangeTruncated(attached, 550, 0), false);
    assert.equal(isRangeTruncated({ truncated: true, last_seq: 600, events: [] }, 50, 0), true);

    const sub = createSubState();
    sub.callers.add({ wireFromSeq: 0, succeeded: true });
    sub.callers.add({ wireFromSeq: 0, succeeded: true });
    ingestAttachEvents(sub, 'r', { truncated: false, last_seq: 10, events: seqRange('r', 1, 10) });
    ingestAttachEvents(sub, 'r', { truncated: true, last_seq: 505, events: seqRange('r', 501, 505) });
    const committed = prepareReattachCommit(sub);
    assert.ok(committed);
    assert.equal(sub.cursor, 500);
    assert.deepEqual(committed.ordered.map(e => e.seq), [501, 502, 503, 504, 505]);
  });
});

describe('R4 Batch H3 (#229, #230): stop_old_daemon, .start.lock & probeRemoteState hardening', () => {
  it('stop_old_daemon rejects PID=0/1 and never kills unrelated or empty-COMM processes in SSH connector & bootstrap script', async t => {
    const dir = makeTempDir(t, 'as-r4-h3-stop-');
    const stateDir = join(dir, 'state');
    const binDir = join(dir, 'bin');
    const fakePathDir = join(dir, 'fake-path');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(fakePathDir, { recursive: true });

    const remoteBin = join(binDir, 'agent-studio-daemon');
    const remoteSock = join(stateDir, 'daemon.sock');
    const pidFile = join(stateDir, 'daemon.pid');
    writeFakeDaemonScript(binDir, remoteBin);

    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    t.after(() => {
      killPidBestEffort(sleeper.pid);
      if (existsSync(pidFile)) killPidBestEffort(Number(readFileSync(pidFile, 'utf8').trim()));
    });

    // 1. PID=0 and PID=1 in daemon.pid must NOT self-kill or error out.
    for (const badPid of ['0', '00', '1']) {
      writeFileSync(pidFile, `${badPid}\n`);
      await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: true })]);
      const startedPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(startedPid) && startedPid > 1);
      killPidBestEffort(startedPid);
    }

    // 2. Unrelated live PID in daemon.pid must NOT be killed, even when tr produces empty $COMM.
    const { stdout: realTr } = await execFileAsync('sh', ['-c', 'command -v tr']);
    writeFileSync(join(fakePathDir, 'tr'), `#!/bin/sh\nif [ "$1" = "-d" ]; then exec ${JSON.stringify(realTr.trim())} "$@"; fi\nexit 0\n`);
    chmodSync(join(fakePathDir, 'tr'), 0o755);

    writeFileSync(pidFile, `${sleeper.pid}\n`);
    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: true })], {
      env: { ...process.env, PATH: `${fakePathDir}:${process.env.PATH}` },
    });
    assert.doesNotThrow(() => process.kill(sleeper.pid, 0), 'empty $COMM must fail-closed and never kill unknown PID');
    killPidBestEffort(Number(readFileSync(pidFile, 'utf8').trim()));

    // 3. Bootstrap script stop_old_daemon also rejects 0*/<=1 and removes ""| from case "$comm".
    const script = renderBootstrapScript({
      origin: 'https://studio.example.com', name: 'box-1',
      digests: { 'linux/amd64': 'a'.repeat(64) }, allow_insecure: false,
    }, 'tok123');
    const stopStart = script.indexOf('stop_old_daemon() {');
    const stopEnd = script.indexOf('\n}\n', stopStart) + 3;
    const stopFn = script.slice(stopStart, stopEnd);
    assert.match(stopFn, /""\|0\*\|/);
    assert.match(stopFn, /-le 1/);
    assert.doesNotMatch(stopFn, /case "\$comm" in\s*\n\s*""\|/);

    writeFileSync(pidFile, `${sleeper.pid}\n`);
    await execFileAsync('bash', ['-c', `set -euo pipefail\nPIDFILE=${JSON.stringify(pidFile)}\nBIN_PATH=${JSON.stringify(remoteBin)}\nSTATE_DIR=${JSON.stringify(stateDir)}\n${stopFn}\nstop_old_daemon`], {
      env: { ...process.env, PATH: `${fakePathDir}:${process.env.PATH}` },
    });
    assert.doesNotThrow(() => process.kill(sleeper.pid, 0), 'bootstrap stop_old_daemon must not kill process when comm is empty');
    assert.equal(existsSync(pidFile), false);
  });

  it('.start.lock release_lock verifies holder PID and stale .reclaim (>5s) is recovered cleanly', async t => {
    const dir = makeTempDir(t, 'as-r4-h3-lock-');
    const stateDir = join(dir, 'state');
    const binDir = join(dir, 'bin');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const remoteBin = join(binDir, 'agent-studio-daemon');
    const remoteSock = join(stateDir, 'daemon.sock');
    const pidFile = join(stateDir, 'daemon.pid');
    const lockDir = join(stateDir, '.start.lock');
    const reclaimDir = `${lockDir}.reclaim`;
    t.after(() => {
      if (existsSync(pidFile)) killPidBestEffort(Number(readFileSync(pidFile, 'utf8').trim()));
    });

    // 1. Stale .start.lock + stale .start.lock.reclaim (>5s old) must be recovered cleanly.
    writeFakeDaemonScript(binDir, remoteBin);
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'pid'), '999999 1\n');
    mkdirSync(reclaimDir);
    const oldTime = new Date(Date.now() - 15_000);
    utimesSync(reclaimDir, oldTime, oldTime);

    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: false })]);
    assert.equal(existsSync(lockDir), false);
    assert.equal(existsSync(reclaimDir), false);
    killPidBestEffort(Number(readFileSync(pidFile, 'utf8').trim()));

    // 2. If another process reclaims .start.lock (changing pid file), exiting holder's release_lock MUST NOT delete new holder's lock.
    writeFakeDaemonScript(binDir, remoteBin, { overwriteLockPid: '999998' });
    await execFileAsync('sh', ['-c', buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState: stateDir, upgraded: true })]);
    assert.equal(existsSync(lockDir), true, 'release_lock must preserve lock owned by another PID');
    assert.match(readFileSync(join(lockDir, 'pid'), 'utf8'), /^999998 /);
  });

  it('probeRemoteState treats recycled unrelated PID as STOPPED while keeping live daemon & unreadable cmdline INDETERMINATE', async t => {
    const dir = makeTempDir(t, 'as-r4-h3-probe-');
    const remoteDir = join(dir, 'bin');
    const stateDir = join(dir, 'state');
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const pidFile = join(stateDir, 'daemon.pid');
    const remoteBin = join(remoteDir, 'agent-studio-daemon');
    writeFakeDaemonScript(remoteDir, remoteBin, { connectRefused: true });

    const unrelated = spawn('sleep', ['30'], { stdio: 'ignore' });
    const fakeDaemon = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)', 'agent-studio-daemon'], { stdio: 'ignore' });
    t.after(() => {
      killPidBestEffort(unrelated.pid);
      killPidBestEffort(fakeDaemon.pid);
    });

    const probeCmd = buildProbeRemoteStateCmd({ remoteDir, stateDir });

    // 1. Recycled unrelated PID (no socket) -> STOPPED not-running.
    writeFileSync(pidFile, `${unrelated.pid}\n`);
    const r1 = (await execFileAsync('sh', ['-c', probeCmd])).stdout.trim();
    assert.equal(r1, 'STOPPED\tnot-running');

    // 2. Live daemon PID matching agent-studio-daemon (no socket) -> INDETERMINATE.
    writeFileSync(pidFile, `${fakeDaemon.pid}\n`);
    const r2 = (await execFileAsync('sh', ['-c', probeCmd])).stdout.trim();
    assert.equal(r2, 'INDETERMINATE\tpid-alive-no-socket');

    // 3. Unreadable /proc/$PID/cmdline (e.g. missing/unreadable cmdline entry) -> fail-closed INDETERMINATE via connector.
    const fakeProc = join(dir, 'fake-proc');
    mkdirSync(join(fakeProc, String(unrelated.pid)), { recursive: true });
    const fakeSsh = join(dir, 'fake-ssh');
    writeFileSync(fakeSsh, `#!/bin/sh\nshift\nwhile [ "$#" -gt 2 ]; do shift; done\ncmd="$2"\npatched=$(printf '%s' "$cmd" | sed "s|/proc/|${fakeProc}/|g")\nexec sh -c "$patched"\n`);
    chmodSync(fakeSsh, 0o755);

    writeFileSync(pidFile, `${unrelated.pid}\n`);
    const connector = createSshDaemonConnector({ distDir: dir, sshBin: fakeSsh, remoteDir, stateDir });
    await assert.rejects(
      () => connector({ alias: 'test-box' }, undefined, { probeOnly: true }),
      err => err instanceof StudioError && err.code === 'daemon-state-unknown',
    );

    // 4. With real readable /proc and recycled unrelated PID, probeOnly throws daemon-not-running (not daemon-state-unknown).
    const passthroughSsh = join(dir, 'pass-ssh');
    writeFileSync(passthroughSsh, '#!/bin/sh\nshift\nwhile [ "$#" -gt 2 ]; do shift; done\nexec sh -c "$2"\n');
    chmodSync(passthroughSsh, 0o755);
    const connector2 = createSshDaemonConnector({ distDir: dir, sshBin: passthroughSsh, remoteDir, stateDir });
    await assert.rejects(
      () => connector2({ alias: 'test-box' }, undefined, { probeOnly: true }),
      err => err instanceof StudioError && err.code === 'daemon-not-running',
    );
  });
});
