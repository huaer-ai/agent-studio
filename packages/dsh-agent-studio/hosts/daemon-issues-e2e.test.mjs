// End-to-end regression tests against the real compiled Go Host Daemon binary covering:
// #7 (concurrent save CAS serialization), #10 (search root error + subdir incomplete),
// #11 (upload overwrite preserves permissions), #12 (chunk failure sends abort once, zero leaked temp files),
// #13 (spawnTerminal rejects on startup failure with no fake PID 1),
// #14 (real Linux PTY TTY detection, window resize, foreground SIGINT keeps shell alive).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { DaemonClient } from './daemon-client.mjs';
import { openDaemonEnvironment } from './daemon-environment.mjs';
import { DaemonUpload, operateViaDaemon } from '../transfer/daemon-fsops.mjs';
import { FileTransfer, LIMITS, OPERATIONS_SOURCE } from '../transfer/file-transfer.mjs';
import { localSubprocess } from '../../../scripts/dev/local-subprocess.mjs';

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DIST_BIN = new URL(`../../../daemon/dist/agent-studio-daemon-linux-${arch}`, import.meta.url).pathname;
const DAEMON_DIR = new URL('../../../daemon', import.meta.url).pathname;
let builtTempDir = null;
let resolvedBin = null;

function ensureDaemonBin() {
  if (resolvedBin && existsSync(resolvedBin)) return resolvedBin;
  if (existsSync(DIST_BIN)) { resolvedBin = DIST_BIN; return resolvedBin; }
  builtTempDir = mkdtempSync(join(tmpdir(), 'agent-studio-daemon-bin-'));
  const out = join(builtTempDir, 'agent-studio-daemon');
  const pathEnv = `${process.env.HOME ?? ''}/.local/go/bin:${process.env.PATH ?? ''}`;
  execFileSync('go', ['build', '-o', out, './cmd/agent-studio-daemon'], { cwd: DAEMON_DIR, env: { ...process.env, PATH: pathEnv, CGO_ENABLED: '0' } });
  resolvedBin = out;
  return resolvedBin;
}
test.after(() => { if (builtTempDir) rmSync(builtTempDir, { recursive: true, force: true }); });

async function startRealDaemon() {
  const daemonBin = ensureDaemonBin();
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-issues-e2e-'));
  const stateDir = join(root, 'state');
  const workDir = join(root, 'work');
  const rpcSock = join(root, 'rpc.sock');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const child = spawn(daemonBin, ['--state-dir', stateDir, '--listen-uds', rpcSock], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });
  for (let i = 0; i < 100 && !existsSync(rpcSock); i += 1) await sleep(30);
  assert.ok(existsSync(rpcSock), `daemon socket did not appear: ${stderr}`);
  const client = await DaemonClient.connectUDS(rpcSock);
  return {
    root, workDir, client,
    async stop() {
      client.close();
      child.kill('SIGTERM');
      await new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 1000); });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('#7: concurrent saves to the same file with the same old version/mtime allow at most one winner and return fs-conflict to the other', { timeout: 15000 }, async () => {
  const d = await startRealDaemon();
  try {
    writeFileSync(join(d.workDir, 'doc.txt'), 'original\n');
    const firstRead = await operateViaDaemon(d.client, d.workDir, { op: 'read', path: 'doc.txt' });
    assert.ok(firstRead.version, 'daemon read returns full version token');

    // Concurrent saves using the same expectedVersion -> exactly 1 succeeds, 1 gets fs-conflict.
    const [a, b] = await Promise.allSettled([
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedVersion: firstRead.version }, { input: Buffer.from('editor-A\n') }),
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedVersion: firstRead.version }, { input: Buffer.from('editor-B\n') }),
    ]);
    const ok = [a, b].filter(r => r.status === 'fulfilled');
    const bad = [a, b].filter(r => r.status === 'rejected');
    assert.equal(ok.length, 1, 'exactly one concurrent versioned save wins');
    assert.equal(bad.length, 1, 'the other receives conflict');
    assert.equal(bad[0].reason.code, 'fs-conflict');

    // Concurrent saves using the same expectedMtimeMs -> exactly 1 succeeds, 1 gets fs-conflict.
    const secondRead = await operateViaDaemon(d.client, d.workDir, { op: 'read', path: 'doc.txt' });
    const [c, e] = await Promise.allSettled([
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedMtimeMs: secondRead.mtimeMs }, { input: Buffer.from('mtime-A\n') }),
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedMtimeMs: secondRead.mtimeMs }, { input: Buffer.from('mtime-B\n') }),
    ]);
    assert.equal([c, e].filter(r => r.status === 'fulfilled').length, 1);
    const conflict = [c, e].find(r => r.status === 'rejected');
    assert.equal(conflict.reason.code, 'fs-conflict');

    // Concurrent saves via doc.txt and symlink alias.txt on Go daemon with same expectedVersion -> exactly 1 winner.
    symlinkSync(join(d.workDir, 'doc.txt'), join(d.workDir, 'alias.txt'));
    const thirdRead = await operateViaDaemon(d.client, d.workDir, { op: 'read', path: 'doc.txt' });
    const [da, db] = await Promise.allSettled([
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedVersion: thirdRead.version }, { input: Buffer.from('daemon-doc\n') }),
      operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'alias.txt', expectedVersion: thirdRead.version }, { input: Buffer.from('daemon-alias\n') }),
    ]);
    assert.equal([da, db].filter(r => r.status === 'fulfilled').length, 1);
    assert.equal([da, db].find(r => r.status === 'rejected').reason.code, 'fs-conflict');
    assert.equal(lstatSync(join(d.workDir, 'alias.txt')).isSymbolicLink(), true);

    // #7 (SSH/Node fallback path): production fsops.host.mjs must enforce expectedVersion even without expectedMtimeMs,
    // keeping original file content untouched on conflict and serializing concurrent versioned saves.
    const sshDir = join(d.root, 'ssh-work');
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(join(sshDir, 'note.txt'), 'v0\n');
    const sshTransfer = new FileTransfer({ fs: null, subprocess: localSubprocess(), root: sshDir, node: process.execPath, limits: LIMITS });
    const sshRead0 = await sshTransfer.operate({ op: 'read', path: 'note.txt', maxEditable: 1024 * 1024, head: 256, lineProbe: 4096, maxLine: 1000 });
    assert.ok(sshRead0.version, 'fsops.host.mjs read returns full version token');
    const sshSaved1 = await sshTransfer.operate({ op: 'write', path: 'note.txt', maxBytes: 1024 * 1024, expectedVersion: sshRead0.version }, { input: Buffer.from('v1\n') });
    assert.ok(sshSaved1.version && sshSaved1.version !== sshRead0.version);
    assert.equal(readFileSync(join(sshDir, 'note.txt'), 'utf8'), 'v1\n');

    // Direct execution of production fsops.host.mjs with stale expectedVersion only (no expectedMtimeMs) -> fs-conflict, file unchanged.
    const rawOut = execFileSync(process.execPath, [
      '--input-type=module', '-e', OPERATIONS_SOURCE,
      JSON.stringify({ op: 'write', root: sshDir, path: 'note.txt', maxBytes: 1024 * 1024, expectedVersion: sshRead0.version }),
    ], { input: 'stale-overwrite\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    assert.fail(`expected non-zero exit from stale fsops.host.mjs write, got: ${rawOut}`);
  } catch (err) {
    if (err?.status === 1 && typeof err.stdout === 'string') {
      const reply = JSON.parse(err.stdout.trim());
      assert.equal(reply.ok, false);
      assert.equal(reply.code, 'fs-conflict');
      assert.equal(readFileSync(join(d.root, 'ssh-work', 'note.txt'), 'utf8'), 'v1\n', 'original content must remain untouched on version conflict');
    } else {
      throw err;
    }
  } finally {
    await d.stop();
  }
});

test('#7 (Node/SSH path): concurrent FileTransfer.operate writes via doc and symlink aliases with same expectedVersion allow only one winner', { timeout: 20000 }, async () => {
  const sshDir = mkdtempSync(join(tmpdir(), 'agent-studio-ssh-cas-'));
  try {
    mkdirSync(join(sshDir, 'sub'), { recursive: true });
    writeFileSync(join(sshDir, 'doc.txt'), 'base\n');
    symlinkSync(join(sshDir, 'doc.txt'), join(sshDir, 'alias.txt'));
    symlinkSync('../doc.txt', join(sshDir, 'sub', 'nested-alias.txt'));
    const transfer = new FileTransfer({ fs: null, subprocess: localSubprocess(), root: sshDir, node: process.execPath, limits: LIMITS });

    // Run 4 rounds racing doc.txt, same-dir symlink alias.txt, and cross-dir symlink sub/nested-alias.txt against the same expectedVersion.
    for (let round = 0; round < 4; round += 1) {
      const r0 = await transfer.operate({ op: 'read', path: 'doc.txt', maxEditable: 1024 * 1024, head: 256, lineProbe: 4096, maxLine: 1000 });
      const candidates = [
        ['doc.txt', `winner-doc-${round}\n`],
        ['alias.txt', `winner-alias-${round}\n`],
        ['sub/nested-alias.txt', `winner-nested-${round}\n`],
      ];
      const settled = await Promise.allSettled(candidates.map(([path, text]) => (
        transfer.operate({ op: 'write', path, maxBytes: 1024 * 1024, expectedVersion: r0.version }, { input: Buffer.from(text) })
      )));
      const winners = settled.map((r, i) => ({ r, text: candidates[i][1] })).filter(x => x.r.status === 'fulfilled');
      const losers = settled.filter(r => r.status === 'rejected');
      assert.equal(winners.length, 1, `round ${round}: exactly 1 concurrent writer may win across doc + symlink aliases`);
      assert.equal(losers.length, 2, `round ${round}: the other 2 concurrent writers must fail with fs-conflict`);
      for (const l of losers) assert.equal(l.reason.code, 'fs-conflict');
      assert.equal(readFileSync(join(sshDir, 'doc.txt'), 'utf8'), winners[0].text, `round ${round}: winner content must not be clobbered`);
      assert.equal(lstatSync(join(sshDir, 'alias.txt')).isSymbolicLink(), true);
      assert.equal(lstatSync(join(sshDir, 'sub', 'nested-alias.txt')).isSymbolicLink(), true);
      assert.deepEqual(readdirSync(sshDir).filter(n => n.startsWith('.as-lock-') || n.endsWith('.write')), [], 'no lock or temp files left behind');
    }
  } finally {
    rmSync(sshDir, { recursive: true, force: true });
  }
});

test('#7 (cross-transport): concurrent SSH/Node fsops.host.mjs and Go Host Daemon saves share one mutex (1 winner, 1 conflict)', { timeout: 30000 }, async () => {
  const d = await startRealDaemon();
  try {
    const docPath = join(d.workDir, 'doc.txt');
    writeFileSync(docPath, 'seed\n', 'utf8');
    symlinkSync(docPath, join(d.workDir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const sshTransfer = new FileTransfer({ fs: null, subprocess: localSubprocess(), root: d.workDir, node: process.execPath, limits: LIMITS });
    const resolvedDoc = await d.client.fsResolve('doc.txt', d.workDir, { root: d.workDir });

    // 1. 12 concurrent rounds racing real SSH/Node fsops.host.mjs against real Go Host Daemon
    //    (operateViaDaemon doc.txt, operateViaDaemon symlink alias.txt, and daemon fs.writeText) with same expectedVersion.
    for (let round = 0; round < 12; round += 1) {
      const r0 = await operateViaDaemon(d.client, d.workDir, { op: 'read', path: 'doc.txt' });
      const nodeText = `node-winner-${round}\n`;
      const goText = `go-winner-${round}\n`;
      const goWrite = round < 6
        ? operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedVersion: r0.version }, { input: Buffer.from(goText) })
        : round < 9
          ? operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'alias.txt', expectedVersion: r0.version }, { input: Buffer.from(goText) })
          : d.client.fsWrite(resolvedDoc, goText, { kind: 'replaceIfVersion', version: r0.version }, { root: d.workDir });
      const nodeWrite = sshTransfer.operate(
        { op: 'write', path: 'doc.txt', maxBytes: 1024 * 1024, expectedVersion: r0.version },
        { input: Buffer.from(nodeText) },
      );
      const [goRes, nodeRes] = await Promise.allSettled([goWrite, nodeWrite]);
      const pair = [{ res: goRes, text: goText, who: 'go' }, { res: nodeRes, text: nodeText, who: 'node' }];
      const winners = pair.filter(x => x.res.status === 'fulfilled');
      const losers = pair.filter(x => x.res.status === 'rejected');
      assert.equal(winners.length, 1, `round ${round}: expected 1 cross-transport winner, got ${JSON.stringify(pair.map(p => ({ who: p.who, status: p.res.status, err: p.res.reason?.code ?? p.res.reason?.fsCode ?? p.res.reason?.message })))}`);
      assert.equal(losers.length, 1);
      const errCode = losers[0].res.reason?.code ?? losers[0].res.reason?.fsCode;
      const fsCode = losers[0].res.reason?.fsCode;
      assert.ok(errCode === 'fs-conflict' || fsCode === 'FS_CONFLICT', `round ${round}: expected conflict, got ${JSON.stringify({ errCode, fsCode, msg: losers[0].res.reason?.message })}`);
      assert.equal(readFileSync(realDoc, 'utf8'), winners[0].text, `round ${round}: winner (${winners[0].who}) content must not be overwritten`);
    }

    // 2. Deterministic overlap: Node holding the shared Linux abstract UDS lock blocks Go daemon until Node commits & releases.
    if (process.platform === 'linux') {
      const r1 = await operateViaDaemon(d.client, d.workDir, { op: 'read', path: 'doc.txt' });
      const ds = statSync(dirname(realDoc), { bigint: true });
      const lockKey = createHash('sha256').update(`${ds.dev}:${ds.ino}:${basename(realDoc)}`).digest('hex');
      const holder = createServer();
      await new Promise((resolve, reject) => { holder.once('error', reject); holder.listen(`\0agent-studio-fsops-lock:${lockKey}`, resolve); });
      try {
        let goSettled = false;
        const goPromise = operateViaDaemon(d.client, d.workDir, { op: 'write', path: 'doc.txt', expectedVersion: r1.version }, { input: Buffer.from('go-late\n') })
          .finally(() => { goSettled = true; });
        await sleep(200);
        assert.equal(goSettled, false, 'Go daemon must stay blocked while Node holds shared abstract UDS lock');
        const prev = statSync(realDoc, { bigint: true });
        writeFileSync(realDoc, 'node-locked-commit\n', 'utf8');
        const next = statSync(realDoc, { bigint: true });
        if (next.mtimeNs <= prev.mtimeNs) { const ms = Number(prev.mtimeNs / 1000000n) + 1; utimesSync(realDoc, new Date(ms), new Date(ms)); }
        await new Promise(resolve => holder.close(resolve));
        await assert.rejects(goPromise, { code: 'fs-conflict' });
        assert.equal(readFileSync(realDoc, 'utf8'), 'node-locked-commit\n');
      } finally {
        try { holder.close(); } catch (err) { void err; }
      }
    }
    assert.deepEqual(readdirSync(d.workDir).filter(n => n.startsWith('.as-lock-') || n.endsWith('.write')), []);
  } finally {
    await d.stop();
  }
});

test('#10: fs.search fails with typed error on unlistable root and marks result incomplete on unreadable subdirectory', { timeout: 15000 }, async () => {
  const d = await startRealDaemon();
  try {
    const plainFile = join(d.workDir, 'not-a-dir.txt');
    writeFileSync(plainFile, 'hello');
    await assert.rejects(
      operateViaDaemon(d.client, plainFile, { op: 'search', query: 'hello' }),
      err => err.code === 'fs-error' || err.code === 'permission-denied' || err.code === 'not-a-directory',
    );

    if (process.getuid?.() !== 0) {
      const lockedRoot = join(d.workDir, 'locked-root');
      mkdirSync(lockedRoot, { mode: 0o755 });
      chmodSync(lockedRoot, 0o000);
      try {
        await assert.rejects(
          operateViaDaemon(d.client, lockedRoot, { op: 'search', query: 'x' }),
          { code: 'permission-denied' },
        );
      } finally {
        chmodSync(lockedRoot, 0o755);
      }

      const ws = join(d.workDir, 'tree');
      const good = join(ws, 'good');
      const hidden = join(ws, 'hidden');
      mkdirSync(good, { recursive: true });
      mkdirSync(hidden, { recursive: true });
      writeFileSync(join(good, 'needle.txt'), 'ok');
      writeFileSync(join(hidden, 'needle-secret.txt'), 'no');
      chmodSync(hidden, 0o000);
      try {
        const res = await operateViaDaemon(d.client, ws, { op: 'search', query: 'needle' });
        assert.deepEqual(res.matches, ['good/needle.txt']);
        assert.equal(res.incomplete, true);
        assert.equal(res.skippedDirs, 1);
      } finally {
        chmodSync(hidden, 0o755);
      }
    }
  } finally {
    await d.stop();
  }
});

test('#11 & #12: real Go daemon upload preserves 0755/0600/0640 on overwrite, sends fsUploadAbort once on chunk failure, and leaves zero temp files', { timeout: 15000 }, async () => {
  const d = await startRealDaemon();
  try {
    const env = openDaemonEnvironment({ daemon: d.client, host_id: 'h1', root: d.workDir, key: 'k1', generation: 1 });
    const transfer = new FileTransfer({ fs: env.fs, subprocess: env.subprocess, root: d.workDir, hostRoot: d.workDir, daemon: d.client });

    // #11: Overwriting 0755, 0600, 0640 preserves exact permissions.
    for (const [name, mode] of [['run.sh', 0o755], ['secret.key', 0o600], ['conf.ini', 0o640]]) {
      const full = join(d.workDir, name);
      writeFileSync(full, 'old-data');
      chmodSync(full, mode);
      const payload = Buffer.from(`new-${name}-data`);
      const up = await transfer.openUpload({ path: '', name, size: payload.length, overwrite: true });
      await up.write(0, payload);
      await up.finish();
      assert.equal(readFileSync(full, 'utf8'), payload.toString('utf8'));
      assert.equal(statSync(full).mode & 0o777, mode, `${name} must preserve ${mode.toString(8)}`);
    }

    // #12: Chunk RPC failure triggers fsUploadAbort ONCE (idempotent across repeated abort()), preserves original error,
    // and leaves ZERO temp files on disk while connection stays open with no further uploads.
    let abortCalls = 0;
    const origAbort = d.client.fsUploadAbort.bind(d.client);
    const wrappedDaemon = Object.create(d.client);
    wrappedDaemon.fsUploadChunk = async () => {
      const err = new Error('simulated chunk write failure');
      err.fsCode = 'no-space';
      throw err;
    };
    wrappedDaemon.fsUploadAbort = async uploadId => {
      abortCalls += 1;
      return origAbort(uploadId);
    };

    const begun = await d.client.fsUploadBegin({ root: d.workDir, dir: '', name: 'fail.bin', size: 100, maxBytes: LIMITS.file, overwrite: false });
    assert.ok(readdirSync(d.workDir).some(n => n.startsWith('.as-upload-')), 'temp file exists after Begin');
    const up = new DaemonUpload({ daemon: wrappedDaemon, id: begun.upload_id, size: 100, limits: LIMITS });
    await assert.rejects(up.write(0, Buffer.from('hello')), err => err.code === 'no-space' && /simulated chunk write failure/.test(err.message));
    up.abort();
    up.abort();
    assert.equal(abortCalls, 1, 'fsUploadAbort must be sent exactly once even after repeated abort()');
    assert.deepEqual(readdirSync(d.workDir).filter(n => n.startsWith('.as-upload-')), [], 'zero leaked temp files while connection remains open');
    assert.equal(existsSync(join(d.workDir, 'fail.bin')), false);
    await env.close();
  } finally {
    await d.stop();
  }
});

test('#13 & #14: spawnTerminal rejects directly on startup failure (no PID 1), provides real TTY, resizes window, and SIGINT kills foreground job while keeping shell alive', { timeout: 20000 }, async () => {
  const d = await startRealDaemon();
  try {
    const env = openDaemonEnvironment({ daemon: d.client, host_id: 'h1', root: d.workDir, key: 'k1', generation: 1 });

    // #13: Startup failure rejects spawnTerminal directly (no fake handle or PID 1).
    await assert.rejects(
      env.subprocess.spawnTerminal({ argv: ['/nonexistent/agent-studio-missing-bin'], cwd: d.workDir }),
      err => /no such file|not found|daemon-rpc-error/i.test(err?.message ?? ''),
    );
    // Plain spawn() still rejects handle.done cleanly without unhandled rejection.
    const badSpawn = env.subprocess.spawn({
      argv: ['/nonexistent/agent-studio-missing-bin'],
      cwd: d.workDir,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    });
    await assert.rejects(badSpawn.done);

    // #14: Real Linux PTY interactive shell: sees TTY, resizes window, foreground SIGINT ends sleep while keeping shell alive.
    const term = await env.subprocess.spawnTerminal({
      argv: ['/bin/bash', '--norc', '--noprofile', '-i'],
      cwd: d.workDir,
      cols: 90,
      rows: 26,
    });
    assert.ok(Number.isInteger(term.pid) && term.pid > 1, `expected real PID > 1, got ${term.pid}`);
    let buf = '';
    term.output.on('data', chunk => { buf += chunk.toString('utf8'); });

    const waitFor = async (needle, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (buf.includes(needle)) return buf;
        await sleep(25);
      }
      assert.fail(`timed out waiting for ${JSON.stringify(needle)}; output:\n${buf}`);
    };

    await term.write('if [ -t 0 ]; then echo "IS_TTY:$(tty):$(stty size)"; else echo "NOT_TTY"; fi\n');
    const out1 = await waitFor('IS_TTY:/dev/pts/');
    assert.ok(out1.includes('26 90'), `expected initial size 26 90 in:\n${out1}`);

    await term.resize(123, 45);
    await term.write('echo "SIZE_NOW:$(stty size)"\n');
    await waitFor('SIZE_NOW:45 123');

    const actBefore = await term.inspectActivity();
    assert.deepEqual(Object.keys(actBefore).sort(), ['revision', 'state']);
    assert.equal(actBefore.state, 'unknown', 'cannot prove idle without prompt observation');
    assert.ok(Number.isInteger(actBefore.revision));

    await term.write('sleep 30; echo "JOB_ENDED:$?"\n');
    let fg;
    const fgDeadline = Date.now() + 5000;
    while (Date.now() < fgDeadline) {
      fg = await term.inspectForeground();
      if (fg?.processGroupId && fg.processGroupId !== term.pid) break;
      await sleep(25);
    }
    assert.ok(fg && Number.isInteger(fg.processGroupId) && fg.processGroupId !== term.pid, `expected SubprocessTerminalForeground with processGroupId != ${term.pid}, got ${JSON.stringify(fg)}`);
    assert.deepEqual(Object.keys(fg).sort(), ['inputWaiting', 'processGroupId'], 'inspectForeground must match dsh SubprocessTerminalForeground contract');
    assert.equal(typeof fg.inputWaiting, 'boolean');

    const actBusy = await term.inspectActivity();
    assert.deepEqual(Object.keys(actBusy).sort(), ['revision', 'state']);
    assert.equal(actBusy.state, 'busy', 'running foreground job must report busy');
    assert.ok(actBusy.revision > actBefore.revision, 'activity revision must advance on activity/input change');

    const signaledPid = await term.signalForeground('SIGINT');
    assert.equal(signaledPid, fg.processGroupId);
    await waitFor('JOB_ENDED:');

    await term.write('echo "PARENT_SHELL_OK"\n');
    await waitFor('PARENT_SHELL_OK');

    await term.write('exit 0\n');
    const exit = await term.done;
    assert.equal(exit.exitCode, 0);
    assert.equal(await term.inspectForeground(), undefined, 'exited terminal has no foreground group');
    const actExited = await term.inspectActivity();
    assert.equal(actExited.state, 'unknown');
    await env.close();
  } finally {
    await d.stop();
  }
});

test('#13 (invalid PID path): execStart returning {} rejects started & done, resolves streamsClosed, and releases all daemon listeners', async () => {
  const notifListeners = new Set();
  const closeListeners = new Set();
  const fakeDaemon = {
    onNotification(_method, fn) { notifListeners.add(fn); return () => notifListeners.delete(fn); },
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
    async execStart() { return {}; },
    async execKill() { return { ok: true }; },
  };
  const env = openDaemonEnvironment({ daemon: fakeDaemon, host_id: 'h-bad-pid', root: '/tmp', key: 'k-bad', generation: 1 });
  const baseCloseCount = closeListeners.size; // openDaemonEnvironment holds 1 close listener for env.lost

  // 1. spawnTerminal rejects cleanly and leaks zero exec/close listeners.
  await assert.rejects(
    env.subprocess.spawnTerminal({ argv: ['/bin/bash'], cwd: '/tmp', cols: 80, rows: 24 }),
    { code: 'terminal-start-failed' },
  );
  assert.equal(notifListeners.size, 0, 'spawnTerminal invalid PID must release exec.event listener');
  assert.equal(closeListeners.size, baseCloseCount, 'spawnTerminal invalid PID must release onClose listener');

  // 2. Plain spawn() rejects done, resolves streamsClosed, removes from live set, and releases both listeners.
  const proc = env.subprocess.spawn({ argv: ['/bin/bash'], cwd: '/tmp', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } });
  await assert.rejects(proc.done, { code: 'terminal-start-failed' });
  await proc.streamsClosed;
  assert.equal(notifListeners.size, 0, 'plain spawn invalid PID must release exec.event listener');
  assert.equal(closeListeners.size, baseCloseCount, 'plain spawn invalid PID must release onClose listener');
  assert.equal(env.subprocess.live.size, 0, 'plain spawn invalid PID must clean up live set');

  await env.close();
  assert.equal(closeListeners.size, 0);
});
