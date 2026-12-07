// End-to-end regression tests against the real compiled Go Host Daemon binary covering:
// #7 (concurrent save CAS serialization), #10 (search root error + subdir incomplete),
// #11 (upload overwrite preserves permissions), #12 (chunk failure sends abort once, zero leaked temp files),
// #13 (spawnTerminal rejects on startup failure with no fake PID 1),
// #14 (real Linux PTY TTY detection, window resize, foreground SIGINT keeps shell alive).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { DaemonClient } from './daemon-client.mjs';
import { openDaemonEnvironment } from './daemon-environment.mjs';
import { DaemonUpload, operateViaDaemon } from '../transfer/daemon-fsops.mjs';
import { FileTransfer, LIMITS } from '../transfer/file-transfer.mjs';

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

    await term.write('sleep 30; echo "JOB_ENDED:$?"\n');
    let fg;
    const fgDeadline = Date.now() + 5000;
    while (Date.now() < fgDeadline) {
      fg = await term.inspectForeground();
      if (fg?.pid && fg.pid !== term.pid) break;
      await sleep(25);
    }
    assert.ok(fg?.pid && fg.pid !== term.pid, `expected foreground job pid != shell pid (${term.pid}), got ${JSON.stringify(fg)}`);
    const signaledPid = await term.signalForeground('SIGINT');
    assert.equal(signaledPid, fg.pid);
    await waitFor('JOB_ENDED:');

    await term.write('echo "PARENT_SHELL_OK"\n');
    await waitFor('PARENT_SHELL_OK');

    await term.write('exit 0\n');
    const exit = await term.done;
    assert.equal(exit.exitCode, 0);
    await env.close();
  } finally {
    await d.stop();
  }
});
