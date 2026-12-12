import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService, gatewayGitConfig } from './git-service.mjs';
import { DaemonSubprocess } from '../hosts/daemon-subprocess.mjs';

function runGitLocal(argv, { cwd, env, maxBytes = 1 << 20 } = {}) {
  try {
    const stdout = execFileSync(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, maxBuffer: Math.max(maxBytes * 2, 1 << 20) });
    return { exitCode: 0, stdout: stdout.toString('utf8'), stderr: '', truncated: false };
  } catch (err) {
    return { exitCode: err.status ?? 1, stdout: err.stdout?.toString('utf8') ?? '', stderr: err.stderr?.toString('utf8') ?? '', truncated: false };
  }
}

function initRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-git-54-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('#54: rejects partialClone/promisor, core.alternateRefsCommand, and include.path on read-only ops without executing anything', async t => {
  const dir = initRepo(t);
  const marker = join(dir, 'pwned-marker');
  const svc = new GitService({ run: runGitLocal, root: dir });

  // 1. extensions.partialClone + core.sshCommand blocked even on read-only status/diff/log.
  execFileSync('git', ['config', 'core.repositoryformatversion', '1'], { cwd: dir });
  execFileSync('git', ['config', 'extensions.partialclone', 'origin'], { cwd: dir });
  execFileSync('git', ['config', 'core.sshCommand', `sh -c "touch ${marker}"`], { cwd: dir });
  await assert.rejects(svc.status(), { code: 'git-unsafe-config' });
  await assert.rejects(svc.diff({ path: 'a.txt' }), { code: 'git-unsafe-config' });
  await assert.rejects(svc.log(), { code: 'git-unsafe-config' });
  assert.equal(existsSync(marker), false);

  // 2. core.alternateRefsCommand blocked on read-only log/status.
  execFileSync('git', ['config', '--unset', 'extensions.partialclone'], { cwd: dir });
  execFileSync('git', ['config', 'core.repositoryformatversion', '0'], { cwd: dir });
  execFileSync('git', ['config', 'core.alternateRefsCommand', `touch ${marker}`], { cwd: dir });
  await assert.rejects(svc.log(), { code: 'git-unsafe-config' });
  assert.equal(existsSync(marker), false);

  // 3. include.path pointing to a nonexistent/host file is rejected by --no-includes guard without opening it.
  execFileSync('git', ['config', '--unset', 'core.alternateRefsCommand'], { cwd: dir });
  execFileSync('git', ['config', 'include.path', '/nonexistent/secret-or-fifo'], { cwd: dir });
  await assert.rejects(svc.status(), { code: 'git-unsafe-config' });
});

test('#54: gatewayGitConfig rewrites user-prefixed and SSH remotes through container-external gateway', () => {
  const { config } = gatewayGitConfig(['github.com']);
  const joined = config.join('\n');
  for (const needle of [
    'insteadOf=https://github.com/',
    'insteadOf=https://git@github.com/',
    'insteadOf=https://x-access-token@github.com/',
    'insteadOf=https://oauth2@github.com/',
    'insteadOf=git@github.com:',
    'insteadOf=ssh://git@github.com/',
  ]) {
    assert.ok(joined.includes(needle), `expected ${needle} in gatewayGitConfig`);
  }
});

test('#54: subdirectory workspace commit refuses staged changes outside workspace prefix', async t => {
  const dir = initRepo(t);
  const sub = join(dir, 'packages', 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(dir, 'outside.txt'), 'parent-change\n');
  writeFileSync(join(sub, 'inside.txt'), 'sub-change\n');
  execFileSync('git', ['add', 'outside.txt', 'packages/sub/inside.txt'], { cwd: dir });
  const svc = new GitService({ run: runGitLocal, root: sub });
  await assert.rejects(svc.commit({ message: 'should refuse outside staged' }), { code: 'git-outside-workspace' });
});

test('#54: DaemonSubprocess BoundedCollector preserves head bytes and multi-byte UTF-8 across chunk splits', async () => {
  const listeners = new Map();
  let procId = '';
  const fakeDaemon = {
    onNotification(method, fn) {
      listeners.set(method, fn);
      return () => listeners.delete(method);
    },
    onClose() { return () => {}; },
    async execStart(params) {
      procId = params.id;
      queueMicrotask(() => {
        const emit = listeners.get('exec.event');
        // Split a 3-byte UTF-8 char '中' (E4 B8 AD) across chunks and overflow maxBytes.
        const header = Buffer.from('# branch.head main\n');
        const cjk = Buffer.from('中');
        emit({ id: procId, kind: 'stdout', data_b64: Buffer.concat([header, cjk.subarray(0, 1)]).toString('base64') });
        emit({ id: procId, kind: 'stdout', data_b64: Buffer.concat([cjk.subarray(1), Buffer.from('X'.repeat(200))]).toString('base64') });
        emit({ id: procId, kind: 'exit', exit_code: 0 });
      });
      return { pid: 42 };
    },
    async execKill() { return { ok: true }; },
  };
  const sub = new DaemonSubprocess(fakeDaemon);
  const handle = sub.spawn({ argv: ['git', 'status'], cwd: '/tmp', stdio: { stdin: 'ignore', stdout: { maxBytes: 32 }, stderr: { maxBytes: 64 } } });
  await handle.done;
  const out = handle.collected.stdout.readFrom(0);
  assert.equal(out.lossy, true);
  assert.ok(out.text.startsWith('# branch.head main\n中'), `head lost or UTF-8 corrupted: ${JSON.stringify(out.text)}`);
  assert.equal(out.text.includes('\uFFFD'), false);
});
