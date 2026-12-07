// Regression tests for Issue #7 (`fsops.host.mjs` write mutex):
//  1. Linux abstract UDS mutex: slow live holder (SIGSTOP-paused or exceeding waiter timeout) is never evicted.
//  2. Linux abstract UDS mutex: two+ waiters simultaneously hitting a SIGKILL-abandoned lock allow exactly 1 winner.
//  3. Lockfile fallback (`AGENT_STUDIO_FSOPS_LOCK_MODE=file`): slow live holder (lockfile age 120s > 30s) is never reclaimed.
//  4. Lockfile fallback: concurrent waiters hitting abandoned lockfiles (dead PID, dead reclaim-guard, PID reuse, corrupt)
//     reclaim with generation fencing, allow exactly 1 winner for the same expectedVersion, and leave zero lock files.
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

function targetLockKey(realTarget) {
  const s = statSync(dirname(realTarget), { bigint: true });
  return createHash('sha256').update(`${s.dev}:${s.ino}:${basename(realTarget)}`).digest('hex');
}

function readLinuxStartTime(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
}

function spawnFsop(root, operation, { input = '', env = {} } = {}) {
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', OPERATIONS_SOURCE, JSON.stringify({ ...operation, root })],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } },
  );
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

async function getDeadPidAndStartTime() {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write(String(process.pid)+"\\n");'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let startTime = null;
  if (process.platform === 'linux') {
    try { startTime = readLinuxStartTime(child.pid); } catch (err) { void err; }
  }
  const pid = child.pid;
  await new Promise(resolve => child.once('exit', resolve));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  return { pid, startTime };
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
    import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import { randomBytes } from 'node:crypto';
    const [lockPath, targetPath, ageMsStr] = process.argv.slice(1);
    const token = randomBytes(16).toString('hex');
    let startTime = null;
    if (process.platform === 'linux') {
      const t = readFileSync('/proc/' + process.pid + '/stat', 'utf8');
      startTime = t.slice(t.lastIndexOf(')') + 2).split(' ')[19] ?? null;
    }
    const claim = join(dirname(lockPath), '.holder-claim-' + token);
    const fd = openSync(claim, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeSync(fd, JSON.stringify({ token, pid: process.pid, startTime }) + '\\n');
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

    // Subcase A: live holder is SIGSTOP-paused while two writers arrive with the same expectedVersion.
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

    // Subcase B: slow live holder exceeds waiter's lock wait threshold -> waiter times out without stealing lock.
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

test('#7 (lockfile fallback): slow live holder whose lock age exceeds 30s (120s old) is never reclaimed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-file-slow-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'v0\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const lockPath = join(dirname(realDoc), `.as-lock-${targetLockKey(realDoc).slice(0, 24)}.lock`);
    const fileEnv = { AGENT_STUDIO_FSOPS_LOCK_MODE: 'file' };

    const baseline = await readVersion(dir, 'doc.txt');
    const holder = spawnFileLockHolder(lockPath, realDoc, 120_000);
    try {
      const holderIno = await holder.waitLockedIno();
      const waiter = spawnFsop(dir, writeSpec('alias.txt', baseline.version), { input: 'waiter-should-not-steal\n', env: fileEnv });
      let settledEarly = false;
      waiter.done.then(() => { settledEarly = true; });
      await sleep(350);
      assert.equal(settledEarly, false, 'waiter must NOT steal a 120s-old lockfile owned by a live PID');
      assert.equal(statSync(lockPath, { bigint: true }).ino.toString(), holderIno, 'live lockfile inode must be untouched');
      assert.equal(readFileSync(realDoc, 'utf8'), 'v0\n');

      holder.child.stdin.write('COMMIT:live-holder-120s\n');
      await holder.waitReleased();

      const res = await waiter.done;
      assert.equal(res.reply.ok, false);
      assert.equal(res.reply.code, 'fs-conflict');
      assert.equal(readFileSync(realDoc, 'utf8'), 'live-holder-120s\n');
    } finally {
      try { process.kill(holder.child.pid, 'SIGKILL'); } catch (err) { void err; }
    }

    const baseline2 = await readVersion(dir, 'doc.txt');
    const holder2 = spawnFileLockHolder(lockPath, realDoc, 120_000);
    try {
      const holder2Ino = await holder2.waitLockedIno();
      const res = await spawnFsop(dir, writeSpec('doc.txt', baseline2.version), {
        input: 'timed-out-waiter\n',
        env: { ...fileEnv, AGENT_STUDIO_FSOPS_LOCK_WAIT_MS: '250' },
      }).done;
      assert.equal(res.reply.ok, false);
      assert.equal(res.reply.code, 'fs-conflict');
      assert.equal(statSync(lockPath, { bigint: true }).ino.toString(), holder2Ino, 'timed-out waiter must never unlink live lock');
      holder2.child.stdin.write('RELEASE\n');
      await holder2.waitReleased();
    } finally {
      try { process.kill(holder2.child.pid, 'SIGKILL'); } catch (err) { void err; }
    }
    assert.deepEqual(leftoverLockFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7 (lockfile fallback): concurrent waiters encountering abandoned locks allow at most one winner and leave zero artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-fsops-file-abandoned-'));
  try {
    const docPath = join(dir, 'doc.txt');
    writeFileSync(docPath, 'seed\n', 'utf8');
    symlinkSync('doc.txt', join(dir, 'alias.txt'));
    const realDoc = realpathSync(docPath);
    const lockPath = join(dirname(realDoc), `.as-lock-${targetLockKey(realDoc).slice(0, 24)}.lock`);
    const fileEnv = { AGENT_STUDIO_FSOPS_LOCK_MODE: 'file' };
    const dead = await getDeadPidAndStartTime();

    // 1. Dead-PID abandoned lock (fresh + 120s-old + dead reclaim-guard): 2-4 simultaneous waiters -> 1 winner.
    for (let round = 0; round < 10; round++) {
      const baseline = await readVersion(dir, 'doc.txt');
      const deadToken = randomBytes(16).toString('hex');
      writeFileSync(lockPath, JSON.stringify({ token: deadToken, pid: dead.pid, startTime: dead.startTime }) + '\n', { mode: 0o600 });
      if (round % 2 === 1) {
        const old = new Date(Date.now() - 120_000);
        utimesSync(lockPath, old, old);
      }
      if (round === 4 || round === 9) {
        writeFileSync(
          `${lockPath}.r-${deadToken}`,
          JSON.stringify({ token: randomBytes(16).toString('hex'), pid: dead.pid, startTime: dead.startTime }) + '\n',
          { mode: 0o600 },
        );
      }
      const paths = round < 5 ? ['doc.txt', 'alias.txt'] : ['doc.txt', 'alias.txt', 'doc.txt', 'alias.txt'];
      const outcomes = await Promise.all(
        paths.map((p, idx) => spawnFsop(dir, writeSpec(p, baseline.version), { input: `abandoned-r${round}-${idx}\n`, env: fileEnv }).done),
      );
      assert.equal(outcomes.filter(o => o.reply.ok).length, 1, `round ${round}: ${JSON.stringify(outcomes)}`);
      assert.equal(outcomes.filter(o => !o.reply.ok && o.reply.code === 'fs-conflict').length, paths.length - 1);
      assert.match(readFileSync(realDoc, 'utf8'), new RegExp(`^abandoned-r${round}-[0-3]\\n$`));
      assert.deepEqual(leftoverLockFiles(dir), [], `round ${round}: leaked lock files`);
    }

    // 2. Linux PID reuse: live PID whose startTime mismatches lock metadata IS reclaimed safely.
    if (process.platform === 'linux') {
      const baseline = await readVersion(dir, 'doc.txt');
      const staleStart = readLinuxStartTime(process.pid) === '1' ? '2' : '1';
      writeFileSync(lockPath, JSON.stringify({ token: randomBytes(16).toString('hex'), pid: process.pid, startTime: staleStart }) + '\n', { mode: 0o600 });
      const outcomes = await Promise.all([
        spawnFsop(dir, writeSpec('doc.txt', baseline.version), { input: 'pid-reuse-A\n', env: fileEnv }).done,
        spawnFsop(dir, writeSpec('alias.txt', baseline.version), { input: 'pid-reuse-B\n', env: fileEnv }).done,
      ]);
      assert.equal(outcomes.filter(o => o.reply.ok).length, 1);
      assert.equal(outcomes.filter(o => !o.reply.ok && o.reply.code === 'fs-conflict').length, 1);
      assert.deepEqual(leftoverLockFiles(dir), []);
    }

    // 3. Aged corrupt (non-JSON) abandoned lockfile: two simultaneous waiters reclaim safely with <= 1 winner.
    const baseline3 = await readVersion(dir, 'doc.txt');
    writeFileSync(lockPath, 'corrupt-non-json', { mode: 0o600 });
    const oldCorrupt = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldCorrupt, oldCorrupt);
    const corruptOutcomes = await Promise.all([
      spawnFsop(dir, writeSpec('doc.txt', baseline3.version), { input: 'corrupt-A\n', env: fileEnv }).done,
      spawnFsop(dir, writeSpec('alias.txt', baseline3.version), { input: 'corrupt-B\n', env: fileEnv }).done,
    ]);
    assert.equal(corruptOutcomes.filter(o => o.reply.ok).length, 1);
    assert.equal(corruptOutcomes.filter(o => !o.reply.ok && o.reply.code === 'fs-conflict').length, 1);
    assert.deepEqual(leftoverLockFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
