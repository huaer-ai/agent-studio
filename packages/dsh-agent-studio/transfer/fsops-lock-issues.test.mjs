// Regression tests for Issue #7 (`fsops.host.mjs` unified write mutex):
//  1. Mixed-env regression: default helper + `AGENT_STUDIO_FSOPS_LOCK_MODE=file` helper share the
//     single Linux abstract UDS mutex (1 winner, 1 fs-conflict, final file matches winner).
//  2. Fail-closed on UDS bind failure (EPERM / ENOTSUP): never silently falls back to an
//     uncoordinated lockfile, refusing versioned writes and keeping the target untouched.
//  3. Linux abstract UDS mutex: slow live holder (SIGSTOP-paused or exceeding waiter timeout) is never evicted.
//  4. Linux abstract UDS mutex: two+ waiters simultaneously hitting a SIGKILL-abandoned lock allow exactly 1 winner.
//  5. Non-Linux lockfile mutex: 120s-old live holder is never reclaimed; concurrent waiters hitting
//     abandoned lockfiles (dead PID, dead reclaim-guard, corrupt) allow exactly 1 winner with zero leftovers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { OPERATIONS_SOURCE } from './file-transfer.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DARWIN_PRELOAD = 'data:text/javascript,Object.defineProperty(process,"platform",{value:"darwin"});';
const udsFailPreload = code =>
  `data:text/javascript,import net from "node:net";const o=net.Server.prototype.listen;net.Server.prototype.listen=function(p,...r){if(typeof p==="string"&&p.startsWith("\\0agent-studio-fsops-lock:")){queueMicrotask(()=>this.emit("error",Object.assign(new Error("${code}"),{code:"${code}"})));return this;}return o.call(this,p,...r);};`;

function targetLockKey(realTarget) {
  const s = statSync(dirname(realTarget), { bigint: true });
  return createHash('sha256').update(`${s.dev}:${s.ino}:${basename(realTarget)}`).digest('hex');
}

function spawnFsop(root, operation, { input = '', env = {}, preload } = {}) {
  const args = [
    ...(preload ? ['--import', preload] : []),
    '--input-type=module',
    '-e',
    OPERATIONS_SOURCE,
    JSON.stringify({ ...operation, root }),
  ];
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', c => { stdout += c.toString('utf8'); });
  child.stderr.on('data', c => { stderr += c.toString('utf8'); });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      try { resolve({ exitCode: code, reply: JSON.parse(stdout.split('\n')[0] ?? ''), stderr }); }
      catch (err) { reject(new Error(`invalid fsops output (code=${code}): ${stdout} | stderr=${stderr} (${err.message})`)); }
    });
  });
  child.stdin.end(input);
  return { child, done };
}

async function readVersion(root, path = 'doc.txt') {
  const { reply } = await spawnFsop(root, { op: 'read', path, maxEditable: 1024 * 1024, head: 64, lineProbe: 4096, maxLine: 4096 }).done;
  assert.equal(reply.ok, true, `read failed: ${JSON.stringify(reply)}`);
  return reply.value;
}

const writeSpec = (path, expectedVersion) => ({ op: 'write', path, expectedVersion, maxBytes: 1024 * 1024 });
const leftoverLockFiles = dir => readdirSync(dir).filter(n => n.startsWith('.as-lock-') || n.startsWith('.as-r') || n.endsWith('.write'));

async function getDeadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise(resolve => child.once('exit', resolve));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  return pid;
}

function makeLineWaiter(child) {
  let out = '';
  return needle => new Promise((resolve, reject) => {
    const check = () => {
      const idx = out.indexOf(needle);
      if (idx < 0) return;
      const nl = out.indexOf('\n', idx);
      if (nl < 0) return;
      child.stdout.off('data', onData);
      resolve(out.slice(idx + needle.length, nl));
    };
    const onData = c => { out += c.toString('utf8'); check(); };
    child.stdout.on('data', onData);
    child.once('exit', (code, sig) => reject(new Error(`holder exited before ${needle}: code=${code} sig=${sig}`)));
    check();
  });
}

function spawnUdsHolder(lockKey, targetPath) {
  const script = `
    import { createServer } from 'node:net';
    import { writeFileSync, statSync, utimesSync } from 'node:fs';
    const [key, targetPath] = process.argv.slice(1);
    const server = createServer();
    server.listen('\\0agent-studio-fsops-lock:' + key, () => process.stdout.write('LOCKED\\n'));
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      const line = buf.trim();
      if (!line.startsWith('COMMIT:')) return;
      const prev = statSync(targetPath, { bigint: true });
      writeFileSync(targetPath, line.slice('COMMIT:'.length) + '\\n', 'utf8');
      const next = statSync(targetPath, { bigint: true });
      if (next.mtimeNs <= prev.mtimeNs) {
        const ms = Number(prev.mtimeNs / 1000000n) + 1;
        utimesSync(targetPath, new Date(ms), new Date(ms));
      }
      server.close(() => { process.stdout.write('RELEASED\\n'); process.exit(0); });
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, lockKey, targetPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waitFor = makeLineWaiter(child);
  return { child, waitLocked: () => waitFor('LOCKED'), waitReleased: () => waitFor('RELEASED') };
}

function spawnFileLockHolder(lockPath, targetPath, ageMs) {
  const script = `
    import { closeSync, constants, fstatSync, linkSync, openSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import { randomBytes } from 'node:crypto';
    const [lockPath, targetPath, ageMsStr] = process.argv.slice(1);
    const token = randomBytes(16).toString('hex');
    const claim = join(dirname(lockPath), '.holder-claim-' + token);
    const fd = openSync(claim, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeSync(fd, JSON.stringify({ token, pid: process.pid, startTime: null }) + '\\n');
    const ino = fstatSync(fd, { bigint: true }).ino;
    closeSync(fd);
    linkSync(claim, lockPath);
    unlinkSync(claim);
    const oldTime = new Date(Date.now() - Number(ageMsStr));
    utimesSync(lockPath, oldTime, oldTime);
    process.stdout.write('LOCKED:' + ino.toString() + '\\n');
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      const line = buf.trim();
      if (!line) return;
      if (line.startsWith('COMMIT:')) {
        const prev = statSync(targetPath, { bigint: true });
        writeFileSync(targetPath, line.slice('COMMIT:'.length) + '\\n', 'utf8');
        const next = statSync(targetPath, { bigint: true });
        if (next.mtimeNs <= prev.mtimeNs) {
          const ms = Number(prev.mtimeNs / 1000000n) + 1;
          utimesSync(targetPath, new Date(ms), new Date(ms));
        }
        unlinkSync(lockPath);
        process.stdout.write('RELEASED\\n');
        process.exit(0);
      }
      if (line === 'RELEASE') {
        try { unlinkSync(lockPath); } catch (err) { void err; }
        process.stdout.write('RELEASED\\n');
        process.exit(0);
      }
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, lockPath, targetPath, String(ageMs)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waitFor = makeLineWaiter(child);
  return { child, waitLockedIno: () => waitFor('LOCKED:'), waitReleased: () => waitFor('RELEASED') };
}

test('#7 (mixed env): default helper and AGENT_STUDIO_FSOPS_LOCK_MODE=file share one mutex (1 winner, 1 fs-conflict)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-mixed-mode-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'seed\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);

    for (let round = 0; round < 10; round++) {
      const baseline = await readVersion(dir, 'doc.txt');
      const pathB = round < 6 ? 'doc.txt' : 'alias.txt';
      const payloadA = `round-${round}-default-helper\n`;
      const payloadB = `round-${round}-file-env-helper\n`;
      const [resA, resB] = await Promise.all([
        spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: payloadA }).done,
        spawnFsop(dir, writeSpec(pathB, baseline.version), {
          input: payloadB,
          env: { AGENT_STUDIO_FSOPS_LOCK_MODE: 'file' },
        }).done,
      ]);
      const pair = [
        { res: resA, payload: payloadA },
        { res: resB, payload: payloadB },
      ];
      const winners = pair.filter(x => x.res.reply.ok);
      const losers = pair.filter(x => !x.res.reply.ok);
      assert.equal(winners.length, 1, `round ${round}: expected 1 winner, got ${JSON.stringify(pair)}`);
      assert.equal(losers.length, 1);
      assert.equal(losers[0].res.reply.code, 'fs-conflict');
      assert.equal(readFileSync(realDoc, 'utf8'), winners[0].payload, `round ${round}: winner content must be preserved`);
      assert.deepEqual(leftoverLockFiles(dir), []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7 (fail-closed): when shared Linux UDS lock is unavailable (EPERM/ENOTSUP), versioned write is refused without fallback', async () => {
  if (process.platform !== 'linux') return;
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-uds-failclosed-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'original\n', 'utf8');
    const realDoc = realpathSync(docPath);
    const baseline = await readVersion(dir, 'doc.txt');

    // Standalone EPERM and ENOTSUP must fail closed and never silently fall back to lockfile.
    const epermRes = await spawnFsop(dir, writeSpec('doc.txt', baseline.version), {
      input: 'should-not-write-eperm\n',
      preload: udsFailPreload('EPERM'),
    }).done;
    assert.equal(epermRes.reply.ok, false);
    assert.equal(epermRes.reply.code, 'permission-denied');
    assert.equal(readFileSync(realDoc, 'utf8'), 'original\n');
    assert.deepEqual(leftoverLockFiles(dir), []);

    const enotsupRes = await spawnFsop(dir, writeSpec('doc.txt', baseline.version), {
      input: 'should-not-write-enotsup\n',
      preload: udsFailPreload('ENOTSUP'),
    }).done;
    assert.equal(enotsupRes.reply.ok, false);
    assert.equal(enotsupRes.reply.code, 'fs-error');
    assert.equal(readFileSync(realDoc, 'utf8'), 'original\n');
    assert.deepEqual(leftoverLockFiles(dir), []);

    // Concurrent normal helper + EPERM helper with same expectedVersion: normal helper wins, restricted helper fails closed.
    const [normalRes, restrictedRes] = await Promise.all([
      spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: 'normal-winner\n' }).done,
      spawnFsop(dir, writeSpec('doc.txt', baseline.version), {
        input: 'restricted-must-refuse\n',
        preload: udsFailPreload('EPERM'),
      }).done,
    ]);
    assert.equal(normalRes.reply.ok, true);
    assert.equal(restrictedRes.reply.ok, false);
    assert.equal(restrictedRes.reply.code, 'permission-denied');
    assert.equal(readFileSync(realDoc, 'utf8'), 'normal-winner\n');
    assert.deepEqual(leftoverLockFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7 (Linux abstract UDS): slow live holder (SIGSTOP-paused or exceeding waiter timeout) is never evicted', async () => {
  if (process.platform !== 'linux') return;
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-uds-slow-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'v0\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const lockKey = targetLockKey(realDoc);
    const sockName = `\0agent-studio-fsops-lock:${lockKey}`;

    const baseline = await readVersion(dir, 'doc.txt');
    const holder = spawnUdsHolder(lockKey, realDoc);
    try {
      await holder.waitLocked();
      process.kill(holder.child.pid, 'SIGSTOP');

      const w1 = spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: 'writer-1\n' });
      const w2 = spawnFsop(dir, writeSpec('alias.txt', baseline.version), { input: 'writer-2\n' });
      let settledEarly = false;
      w1.done.then(() => { settledEarly = true; });
      w2.done.then(() => { settledEarly = true; });
      await sleep(300);
      assert.equal(settledEarly, false, 'waiters must stay blocked while live holder is SIGSTOP-paused');
      assert.equal(readFileSync(realDoc, 'utf8'), 'v0\n');

      process.kill(holder.child.pid, 'SIGCONT');
      holder.child.stdin.write('COMMIT:winner-slow-holder\n');
      await holder.waitReleased();

      const [r1, r2] = await Promise.all([w1.done, w2.done]);
      assert.equal(r1.reply.ok, false);
      assert.equal(r1.reply.code, 'fs-conflict');
      assert.equal(r2.reply.ok, false);
      assert.equal(r2.reply.code, 'fs-conflict');
      assert.equal(readFileSync(realDoc, 'utf8'), 'winner-slow-holder\n');
    } finally {
      try { process.kill(holder.child.pid, 'SIGKILL'); } catch (err) { void err; }
    }

    const baseline2 = await readVersion(dir, 'doc.txt');
    const holder2 = spawnUdsHolder(lockKey, realDoc);
    try {
      await holder2.waitLocked();
      const timedOut = await spawnFsop(dir, writeSpec('doc.txt', baseline2.version), {
        input: 'impatient-waiter\n',
        env: { AGENT_STUDIO_FSOPS_LOCK_WAIT_MS: '200' },
      }).done;
      assert.equal(timedOut.reply.ok, false);
      assert.equal(timedOut.reply.code, 'fs-conflict');

      await assert.rejects(
        new Promise((resolve, reject) => {
          const probe = createServer();
          probe.once('error', reject);
          probe.once('listening', () => probe.close(resolve));
          probe.listen(sockName);
        }),
        { code: 'EADDRINUSE' },
      );

      holder2.child.stdin.write('COMMIT:slow-holder-survived-timeout\n');
      await holder2.waitReleased();
      assert.equal(readFileSync(realDoc, 'utf8'), 'slow-holder-survived-timeout\n');
    } finally {
      try { process.kill(holder2.child.pid, 'SIGKILL'); } catch (err) { void err; }
    }
    assert.deepEqual(leftoverLockFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7 (Linux abstract UDS): two+ waiters simultaneously hitting a SIGKILL-abandoned lock allow exactly one winner', async () => {
  if (process.platform !== 'linux') return;
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-uds-kill-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'seed\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const lockKey = targetLockKey(realDoc);

    for (let round = 0; round < 6; round++) {
      const baseline = await readVersion(dir, 'doc.txt');
      const holder = spawnUdsHolder(lockKey, realDoc);
      await holder.waitLocked();

      const waiters = [
        spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: `r${round}-A\n` }),
        spawnFsop(dir, writeSpec('alias.txt', baseline.version), { input: `r${round}-B\n` }),
        ...(round >= 3 ? [spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: `r${round}-C\n` })] : []),
      ];
      await sleep(80);
      process.kill(holder.child.pid, 'SIGKILL');

      const outcomes = await Promise.all(waiters.map(w => w.done));
      const winners = outcomes.filter(o => o.reply.ok);
      const losers = outcomes.filter(o => !o.reply.ok);
      assert.equal(winners.length, 1, `round ${round}: expected 1 winner, got ${JSON.stringify(outcomes)}`);
      assert.equal(losers.length, waiters.length - 1);
      for (const l of losers) assert.equal(l.reply.code, 'fs-conflict');
      assert.match(readFileSync(realDoc, 'utf8'), new RegExp(`^r${round}-[ABC]\\n$`));
      assert.deepEqual(leftoverLockFiles(dir), []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7 (non-Linux lockfile mutex): 120s-old live holder is never reclaimed and abandoned locks yield at most one winner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-nonlinux-lock-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'v0\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const lockPath = join(dirname(realDoc), `.as-lock-${targetLockKey(realDoc).slice(0, 24)}.lock`);

    // 1. Live holder lockfile backdated 120s (> 30s) is NEVER reclaimed while alive.
    const baseline = await readVersion(dir, 'doc.txt');
    const holder = spawnFileLockHolder(lockPath, realDoc, 120_000);
    try {
      const holderIno = await holder.waitLockedIno();
      const waiter = spawnFsop(dir, writeSpec('alias.txt', baseline.version), { input: 'waiter\n', preload: DARWIN_PRELOAD });
      let settledEarly = false;
      waiter.done.then(() => { settledEarly = true; });
      await sleep(300);
      assert.equal(settledEarly, false);
      assert.equal(statSync(lockPath, { bigint: true }).ino.toString(), holderIno);

      holder.child.stdin.write('COMMIT:live-holder-120s\n');
      await holder.waitReleased();
      const res = await waiter.done;
      assert.equal(res.reply.ok, false);
      assert.equal(res.reply.code, 'fs-conflict');
      assert.equal(readFileSync(realDoc, 'utf8'), 'live-holder-120s\n');
    } finally {
      try { process.kill(holder.child.pid, 'SIGKILL'); } catch (err) { void err; }
    }

    // 2. Concurrent waiters hitting abandoned locks (dead PID + dead reclaim-guard + aged corrupt lock) -> 1 winner.
    const deadPid = await getDeadPid();
    for (let round = 0; round < 6; round++) {
      const cur = await readVersion(dir, 'doc.txt');
      const deadToken = randomBytes(16).toString('hex');
      if (round === 5) {
        writeFileSync(lockPath, 'corrupt-non-json', { mode: 0o600 });
        const old = new Date(Date.now() - 10_000);
        utimesSync(lockPath, old, old);
      } else {
        writeFileSync(lockPath, JSON.stringify({ token: deadToken, pid: deadPid, startTime: null }) + '\n', { mode: 0o600 });
        if (round === 4) {
          writeFileSync(
            `${lockPath}.r-${deadToken}`,
            JSON.stringify({ token: randomBytes(16).toString('hex'), pid: deadPid, startTime: null }) + '\n',
            { mode: 0o600 },
          );
        }
      }
      const paths = round < 3 ? ['doc.txt', 'alias.txt'] : ['doc.txt', 'alias.txt', 'doc.txt', 'alias.txt'];
      const outcomes = await Promise.all(
        paths.map((p, idx) => spawnFsop(dir, writeSpec(p, cur.version), { input: `abandoned-r${round}-${idx}\n`, preload: DARWIN_PRELOAD }).done),
      );
      assert.equal(outcomes.filter(o => o.reply.ok).length, 1, `round ${round}: ${JSON.stringify(outcomes)}`);
      assert.equal(outcomes.filter(o => !o.reply.ok && o.reply.code === 'fs-conflict').length, paths.length - 1);
      assert.match(readFileSync(realDoc, 'utf8'), new RegExp(`^abandoned-r${round}-[0-3]\\n$`));
      assert.deepEqual(leftoverLockFiles(dir), [], `round ${round}: leaked lock files`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
