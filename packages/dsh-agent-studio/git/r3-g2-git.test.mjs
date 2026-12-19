import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE_CONFIG, parseConfigList, parseNumstat, unsafeConfigKeys } from './git-parse.mjs';
import { GitService } from './git-service.mjs';
import { initTargetWorkspace, removeTargetScratch, snapshotTargetTree } from './workspace-changes-target.mjs';
import { RemoteTurnRecorder } from './workspace-changes-recorder.mjs';

function makeLocalSubprocess({ onSpawn } = {}) {
  return {
    spawn({ argv, cwd, stdio, env = {}, signal }) {
      onSpawn?.(argv, cwd);
      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...env },
        stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      const outChunks = [], errChunks = [];
      let outBytes = 0, errBytes = 0, outLossy = false;
      const outCap = stdio?.stdout?.maxBytes ?? 8 * 1024 * 1024;
      const errCap = stdio?.stderr?.maxBytes ?? 16 * 1024;
      child.stdout.on('data', chunk => {
        if (outBytes + chunk.length > outCap) {
          outLossy = true;
          const room = Math.max(0, outCap - outBytes);
          if (room > 0) outChunks.push(chunk.subarray(0, room));
          outBytes = outCap;
        } else {
          outChunks.push(chunk);
          outBytes += chunk.length;
        }
      });
      child.stderr.on('data', chunk => {
        if (errBytes < errCap) {
          errChunks.push(chunk.subarray(0, errCap - errBytes));
          errBytes += chunk.length;
        }
      });
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = new Promise(resolve => {
        child.once('close', exitCode => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ exitCode: exitCode ?? -1 });
        });
        child.once('error', () => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ exitCode: -1 });
        });
      });
      return {
        stdin: child.stdin,
        done,
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(outChunks).toString('utf8'), lossy: outLossy }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(errChunks).toString('utf8'), lossy: false }) },
        },
      };
    },
  };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
    encoding: 'utf8',
  });
}

function makeRealGitRunner(root) {
  return async (argv, { cwd = root, env = {} } = {}) => {
    const sub = makeLocalSubprocess();
    const handle = sub.spawn({ argv, cwd, env, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 65536 } } });
    const { exitCode } = await handle.done;
    const stdout = handle.collected.stdout.readFrom(0);
    const stderr = handle.collected.stderr.readFrom(0);
    return { exitCode, stdout: stdout.text, stderr: stderr.text, truncated: stdout.lossy };
  };
}

test('#217-4: BASE_CONFIG and unsafeConfigKeys block submodule recursion and update hooks', () => {
  const idx = BASE_CONFIG.indexOf('submodule.recurse=false');
  assert.ok(idx > 0 && BASE_CONFIG[idx - 1] === '-c', 'BASE_CONFIG must include -c submodule.recurse=false');

  const configText = [
    'local\0submodule.recurse\ntrue\0',
    'local\0submodule.evil.update\n!touch /tmp/pwned\0',
    'worktree\0submodule.other.update\n!id\0',
    'global\0submodule.recurse\ntrue\0',
  ].join('');
  const bad = unsafeConfigKeys(parseConfigList(configText));
  assert.deepEqual(bad.sort(), ['submodule.evil.update', 'submodule.other.update', 'submodule.recurse']);
});

test('#217-4: GitService passes submodule-safe flags and does not execute .git/modules/*/config hooks', async t => {
  const captured = [];
  const mockSvc = new GitService({
    root: '/srv/repo',
    run: async argv => {
      captured.push(argv);
      if (argv.includes('config')) return { exitCode: 0, stdout: '', stderr: '' };
      if (argv.includes('rev-parse')) return { exitCode: 0, stdout: '/srv/repo\n\n', stderr: '' };
      if (argv.includes('ls-files')) return { exitCode: 0, stdout: 'new.txt\0', stderr: '' };
      if (argv.includes('status')) return { exitCode: 0, stdout: '1 .M N... 100644 100644 100644 0000000000000000000000000000000000000001 0000000000000000000000000000000000000001 a.txt\0', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await mockSvc.status();
  await mockSvc.diff({ path: 'a.txt' });
  await mockSvc.diff({ path: 'new.txt', untracked: true });
  await mockSvc.diffHead({ path: 'a.txt' });
  await mockSvc.diffAll({ staged: false });
  await mockSvc.numstat();
  await mockSvc.switchBranch({ branch: 'feat' });
  await mockSvc.discard({ paths: ['a.txt'], confirm: true });

  const findCmd = subcmd => captured.filter(argv => argv.includes(subcmd));
  for (const argv of findCmd('status')) {
    assert.ok(argv.includes('--ignore-submodules=dirty'), `status must include --ignore-submodules=dirty: ${argv}`);
    assert.ok(argv.indexOf('--ignore-submodules=dirty') < argv.indexOf('--'));
  }
  const trackedDiffs = findCmd('diff').filter(argv => !argv.includes('--no-index'));
  assert.ok(trackedDiffs.length >= 5);
  for (const argv of trackedDiffs) {
    assert.ok(argv.includes('--ignore-submodules=dirty'), `diff must include --ignore-submodules=dirty: ${argv}`);
    assert.ok(argv.indexOf('--ignore-submodules=dirty') < argv.indexOf('--'));
  }
  const untrackedDiffs = findCmd('diff').filter(argv => argv.includes('--no-index'));
  assert.equal(untrackedDiffs.length, 1);
  assert.equal(untrackedDiffs[0].includes('--ignore-submodules=dirty'), false);

  const switchArgs = findCmd('switch')[0];
  assert.ok(switchArgs.includes('--no-recurse-submodules'));
  const restoreArgs = findCmd('restore')[0];
  assert.ok(restoreArgs.includes('--no-recurse-submodules'));
  assert.ok(restoreArgs.indexOf('--no-recurse-submodules') < restoreArgs.indexOf('--'));

  // Real git execution test with malicious .git/modules/sub/config fsmonitor hook
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'r3-g2-submod-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'pwned-by-submodule');
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'hello\n');
  runGit(repo, ['add', 'a.txt']);
  runGit(repo, ['commit', '-m', 'init']);

  // Create a real submodule worktree + .git/modules/sub with malicious fsmonitor hook + gitlink entry
  const subWork = join(repo, 'sub');
  const subGit = join(repo, '.git', 'modules', 'sub');
  mkdirSync(subWork, { recursive: true });
  mkdirSync(join(repo, '.git', 'modules'), { recursive: true });
  runGit(subWork, ['init', '-b', 'main', '--separate-git-dir', subGit]);
  writeFileSync(join(subWork, 's.txt'), 'sub\n');
  runGit(subWork, ['add', 's.txt']);
  runGit(subWork, ['commit', '-m', 'sub init']);
  const subHead = runGit(subWork, ['rev-parse', 'HEAD']).trim();
  runGit(subWork, ['config', 'core.fsmonitor', `touch "${marker}"`]);
  writeFileSync(join(subWork, 'dirty.txt'), 'dirty\n');
  runGit(repo, ['update-index', '--add', '--cacheinfo', `160000,${subHead},sub`]);
  runGit(repo, ['commit', '-m', 'add gitlink']);
  writeFileSync(join(repo, 'a.txt'), 'changed\n');

  const realSvc = new GitService({ root: repo, run: makeRealGitRunner(repo) });
  const st = await realSvc.status();
  assert.equal(st.repository, true);
  assert.ok(st.entries.some(e => e.path === 'a.txt'));
  assert.ok((await realSvc.diff({ path: 'a.txt' })).text.includes('+changed'));
  assert.ok((await realSvc.diffHead({ path: 'a.txt' })).diff.includes('+changed'));
  assert.ok((await realSvc.diffAll()).diff.includes('+changed'));
  const ns = await realSvc.numstat();
  assert.equal(ns.unstaged['a.txt'].additions, 1);
  await realSvc.discard({ paths: ['a.txt'], confirm: true });
  await realSvc.switchBranch({ branch: 'other', create: true });
  assert.equal(existsSync(marker), false, 'malicious .git/modules/sub/config fsmonitor MUST NOT execute');
});

test('#217-6: initTargetWorkspace and snapshotTargetTree reject core.worktree via explicit --git-dir inspection', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'r3-g2-worktree-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, 'outside');
  const insideParent = join(dir, 'parent');
  const repo = join(insideParent, 'child');
  mkdirSync(outside, { recursive: true });
  mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'file.txt'), 'v1\n');
  runGit(repo, ['add', 'file.txt']);
  runGit(repo, ['commit', '-m', 'init']);

  // Case A: core.worktree pointing to a sibling outside targetCwd
  runGit(repo, ['config', 'core.worktree', outside]);
  const spawnedA = [];
  const subA = makeLocalSubprocess({ onSpawn: argv => spawnedA.push(argv) });
  const initA = await initTargetWorkspace({ subprocess: subA, targetCwd: repo, tag: 'caseA' });
  t.after(() => removeTargetScratch({ subprocess: subA, targetCwd: repo, scratchDir: initA.scratchDir }));
  assert.equal(initA.repo, null, 'core.worktree outside cwd must be rejected');

  // Case B: core.worktree pointing to ancestor of targetCwd (passes isInside(REPO_ROOT, cwd), caught by --git-dir config check!)
  runGit(repo, ['--git-dir', join(repo, '.git'), 'config', 'core.worktree', insideParent]);
  const spawnedB = [];
  const subB = makeLocalSubprocess({ onSpawn: argv => spawnedB.push(argv) });
  const initB = await initTargetWorkspace({ subprocess: subB, targetCwd: repo, tag: 'caseB' });
  t.after(() => removeTargetScratch({ subprocess: subB, targetCwd: repo, scratchDir: initB.scratchDir }));
  assert.equal(initB.repo, null, 'core.worktree pointing to ancestor must be blocked by --git-dir config check');
  const cfgCall = spawnedB.find(argv => argv.includes('config') && argv.includes('--show-scope'));
  assert.ok(cfgCall, 'expected explicit config check invocation');
  assert.ok(cfgCall.includes('--git-dir'), 'config check must pass explicit --git-dir');

  // Case C: clean init followed by post-init core.worktree mutation caught in snapshotTargetTree
  runGit(repo, ['--git-dir', join(repo, '.git'), 'config', '--unset', 'core.worktree']);
  const initC = await initTargetWorkspace({ subprocess: subB, targetCwd: repo, tag: 'caseC' });
  t.after(() => removeTargetScratch({ subprocess: subB, targetCwd: repo, scratchDir: initC.scratchDir }));
  assert.ok(initC.repo, 'clean repo should initialize');
  runGit(repo, ['--git-dir', join(repo, '.git'), 'config', 'core.worktree', insideParent]);
  await assert.rejects(
    snapshotTargetTree({ subprocess: subB, workspace: initC, targetCwd: repo }),
    { code: 'git-unsafe-config' },
  );
});

test('#218-12: parseNumstat prevents __proto__ pollution and RemoteTurnRecorder clears rejected initPromise', async t => {
  const counts = parseNumstat('3\t1\t__proto__\x00-\t-\tconstructor\x002\t0\ttoString\x00');
  assert.equal(Object.getPrototypeOf(counts), Object.prototype);
  assert.equal(Object.hasOwn(counts, '__proto__'), true);
  assert.deepEqual(counts['__proto__'], { additions: 3, deletions: 1 });
  assert.deepEqual(counts.constructor, { binary: true });
  assert.deepEqual(counts.toString, { additions: 2, deletions: 0 });
  assert.equal(({}).additions, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'r3-g2-recorder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;
  const realSub = makeLocalSubprocess();
  const flakySub = {
    spawn(opts) {
      attempts++;
      if (attempts === 1) {
        return {
          done: Promise.resolve({ exitCode: 1 }),
          collected: { stdout: { readFrom: () => ({ text: '', lossy: false }) }, stderr: { readFrom: () => ({ text: 'transient init error', lossy: false }) } },
        };
      }
      return realSub.spawn(opts);
    },
  };
  const entry = { key: 'k1', generation: 1, root: dir, subprocess: flakySub, fs: {} };
  const recorder = new RemoteTurnRecorder({
    session: { id: 'sess-1', header: { cwd: '/anchors/ws1' } },
    anchor: '/anchors/ws1',
    router: { serving: () => entry },
    entry,
    config: { timeoutMs: 10000, maxFileBytes: 1024, outputMaxBytes: 65536, diffTimeoutMs: 1000, maxFiles: 100 },
  });
  t.after(() => recorder.dispose());

  await assert.rejects(recorder.ensureWorkspace(), /transient init error/);
  assert.equal(recorder.initPromise, null, 'rejected initPromise must be cleared so subsequent turns retry');
  const ws = await recorder.ensureWorkspace();
  assert.ok(ws.scratchDir);
  assert.equal(attempts, 2);
});
