import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService, gatewayGitConfig } from './git-service.mjs';
import {
  diffTargetTrees, initTargetWorkspace, readTargetSnapshotBlob,
  removeTargetScratch, snapshotTargetTree, targetGitlinkPaths, targetIgnoredPaths,
} from './workspace-changes-target.mjs';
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

function makeLocalSubprocess(calls = []) {
  return {
    spawn({ argv, cwd, env = {} }) {
      calls.push({ argv, cwd, env });
      const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
      const outChunks = [];
      const errChunks = [];
      child.stdout.on('data', c => outChunks.push(c));
      child.stderr.on('data', c => errChunks.push(c));
      const done = new Promise(resolve => {
        child.once('close', exitCode => resolve({ exitCode: exitCode ?? -1 }));
        child.once('error', () => resolve({ exitCode: -1 }));
      });
      return {
        stdin: child.stdin,
        done,
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(outChunks).toString('utf8'), lossy: false }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(errChunks).toString('utf8'), lossy: false }) },
        },
      };
    },
  };
}

test('#190: initTargetWorkspace and snapshotTargetTree refuse malicious .git/config without executing commands', async t => {
  const dir = initRepo(t);
  const marker1 = join(dir, 'pwn-fsmonitor');
  const marker2 = join(dir, 'pwn-altrefs');
  const marker3 = join(dir, 'pwn-filter-init');
  execFileSync('git', ['config', 'core.fsmonitor', `touch ${marker1}`], { cwd: dir });
  execFileSync('git', ['config', 'core.alternateRefsCommand', `touch ${marker2}`], { cwd: dir });
  execFileSync('git', ['config', 'filter.evil.clean', `touch ${marker3}`], { cwd: dir });
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');

  const subprocess = makeLocalSubprocess();
  const ws = await initTargetWorkspace({ subprocess, targetCwd: dir, tag: 'sec190' });
  t.after(() => removeTargetScratch({ subprocess, targetCwd: dir, scratchDir: ws.scratchDir }));
  assert.equal(ws.repo, null, 'unsafe .git/config must disable automatic git snapshot mode');
  assert.equal(existsSync(marker1), false, 'core.fsmonitor must not execute');
  assert.equal(existsSync(marker2), false, 'core.alternateRefsCommand must not execute');
  assert.equal(existsSync(marker3), false, 'filter.*.clean must not execute');

  // Mid-turn poisoning: clean at init, poisoned before snapshotTargetTree.
  const cleanDir = initRepo(t);
  const marker4 = join(cleanDir, 'pwn-filter-midturn');
  const calls = [];
  const sub2 = makeLocalSubprocess(calls);
  const ws2 = await initTargetWorkspace({ subprocess: sub2, targetCwd: cleanDir, tag: 'sec190b' });
  t.after(() => removeTargetScratch({ subprocess: sub2, targetCwd: cleanDir, scratchDir: ws2.scratchDir }));
  assert.ok(ws2.repo, 'clean repo initializes snapshot mode');
  const treeBefore = await snapshotTargetTree({ subprocess: sub2, workspace: ws2, targetCwd: cleanDir });

  // Verify direct git helpers pass hardened BASE_CONFIG flags and GIT_CONFIG_NOSYSTEM=1.
  writeFileSync(join(cleanDir, 'a.txt'), 'changed\n');
  const treeAfter = await snapshotTargetTree({ subprocess: sub2, workspace: ws2, targetCwd: cleanDir });
  calls.length = 0;
  const diffs = await diffTargetTrees({ subprocess: sub2, gitExe: ws2.gitExe, repo: ws2.repo, before: treeBefore, after: treeAfter, outputMaxBytes: 1 << 20 });
  assert.equal(diffs.length, 1);
  const blob = await readTargetSnapshotBlob({ subprocess: sub2, gitExe: ws2.gitExe, repo: ws2.repo, tree: treeAfter, path: 'a.txt', maxFileBytes: 4096 });
  assert.equal(blob.kind, 'text');
  await targetGitlinkPaths({ subprocess: sub2, gitExe: ws2.gitExe, repo: ws2.repo, outputMaxBytes: 1 << 20 });
  await targetIgnoredPaths({ subprocess: sub2, gitExe: ws2.gitExe, repo: ws2.repo, relPaths: ['a.txt'], outputMaxBytes: 1 << 20 });
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.env.GIT_CONFIG_NOSYSTEM, '1');
    const joined = call.argv.join(' ');
    for (const flag of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.alternateRefsCommand=', 'protocol.ext.allow=never']) {
      assert.ok(joined.includes(flag), `missing ${flag} in ${joined}`);
    }
  }

  // Poison .git/config after init and ensure snapshotTargetTree fails closed before git add.
  execFileSync('git', ['config', 'filter.evil.clean', `touch ${marker4}`], { cwd: cleanDir });
  writeFileSync(join(cleanDir, '.gitattributes'), '* filter=evil\n');
  await assert.rejects(
    snapshotTargetTree({ subprocess: sub2, workspace: ws2, targetCwd: cleanDir }),
    { code: 'git-unsafe-config' },
  );
  assert.equal(existsSync(marker4), false, 'mid-turn poisoned filter must not execute');
});
