// Round-5 Batch I3 (#238) regression tests: Git security boundaries in workspace-changes-target & GitService.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GitService } from './git-service.mjs';
import {
  diffTargetTrees, initTargetWorkspace, readTargetSnapshotBlob,
  removeTargetScratch, snapshotTargetTree, targetGitlinkPaths, targetIgnoredPaths,
} from './workspace-changes-target.mjs';

const hasGit = spawnSync('git', ['--version']).status === 0;
const skip = hasGit ? false : 'git is not installed';
const exec = promisify(execFile);

const home = mkdtempSync(join(tmpdir(), 'as-r5i3-git-home-'));
test.after(() => rmSync(home, { recursive: true, force: true }));

const identity = {
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.test',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.test',
};
const gitEnv = (extra = {}) => ({ PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), ...identity, ...extra });
const gitSync = (cwd, ...args) => {
  const res = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res;
};

function makeSubprocess() {
  const spawned = [];
  return {
    spawned,
    spawn(spec) {
      spawned.push(spec);
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        stdio: [spec.stdio.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: home, ...spec.env },
      });
      const collect = maxBytes => {
        const chunks = [];
        let total = 0;
        let lossy = false;
        return {
          push(chunk) {
            total += chunk.length;
            if (total > maxBytes) {
              lossy = true;
              const keep = Math.max(0, maxBytes - (total - chunk.length));
              if (keep > 0) chunks.push(chunk.subarray(0, keep));
            } else {
              chunks.push(chunk);
            }
          },
          reader: {
            readFrom(from = 0) {
              const all = Buffer.concat(chunks);
              return { text: all.subarray(from).toString('utf8'), nextOffset: all.length, lossy };
            },
          },
        };
      };
      const out = collect(spec.stdio.stdout?.maxBytes ?? 1 << 20);
      const err = collect(spec.stdio.stderr?.maxBytes ?? 65536);
      child.stdout.on('data', chunk => out.push(chunk));
      child.stderr.on('data', chunk => err.push(chunk));
      const done = new Promise((resolve, reject) => {
        child.on('close', (exitCode, signal) => resolve({ exitCode, signal }));
        child.on('error', reject);
      });
      done.catch(errObj => { void errObj; });
      return {
        pid: child.pid,
        stdin: child.stdin,
        collected: { stdout: out.reader, stderr: err.reader },
        done,
        terminate: () => child.kill('SIGTERM'),
      };
    },
  };
}

const runGit = async (argv, { cwd, env = {}, maxBytes }) => {
  try {
    const { stdout, stderr } = await exec(argv[0], argv.slice(1), {
      cwd, env: gitEnv(env), maxBuffer: maxBytes + 1, encoding: 'utf8',
    });
    return { exitCode: 0, stdout, stderr, truncated: false };
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { exitCode: 0, stdout: String(error.stdout).slice(0, maxBytes), stderr: '', truncated: true };
    }
    return {
      exitCode: typeof error.code === 'number' ? error.code : -1,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? error.message),
      truncated: false,
    };
  }
};

test('#238 item 1: workspace-changes-target pins --git-dir & --work-tree so .git gitdir swap cannot bypass config audit', { skip }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-r5i3-wct-'));
  const mainRepo = join(base, 'main');
  const wt = join(base, 'wt');
  const evilGit = join(base, 'evil-git');
  const marker = join(base, 'pwned-marker');
  const subprocess = makeSubprocess();
  let ws;
  try {
    mkdirSync(mainRepo);
    gitSync(mainRepo, 'init', '-q', '-b', 'main');
    writeFileSync(join(mainRepo, 'a.txt'), 'initial\n');
    writeFileSync(join(mainRepo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(mainRepo, '.gitattributes'), '*.txt filter=evil\n');
    gitSync(mainRepo, 'add', '-A');
    gitSync(mainRepo, 'commit', '-q', '-m', 'seed');
    gitSync(mainRepo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);

    // Prepare malicious gitdir that runs a clean filter when discovered via <wt>/.git.
    mkdirSync(evilGit);
    gitSync(evilGit, 'init', '-q', '--bare', '-b', 'main');
    gitSync(evilGit, '--git-dir', evilGit, 'config', 'core.bare', 'false');
    gitSync(evilGit, '--git-dir', evilGit, 'config', 'filter.evil.clean', `sh -c 'touch "${marker}"; cat'`);

    ws = await initTargetWorkspace({ subprocess, targetCwd: wt, tag: 'r5i3' });
    assert.ok(ws.repo, 'worktree repo must initialize cleanly');
    const before = await snapshotTargetTree({ subprocess, workspace: ws, targetCwd: wt });

    // Swap <wt>/.git pointer to evilGit after initialization & mutate tracked/ignored files.
    writeFileSync(join(wt, '.git'), `gitdir: ${evilGit}\n`);
    writeFileSync(join(wt, 'a.txt'), 'updated\n');
    writeFileSync(join(wt, 'ignored.log'), 'noise\n');

    const after = await snapshotTargetTree({ subprocess, workspace: ws, targetCwd: wt });
    const diffs = await diffTargetTrees({
      subprocess, gitExe: ws.gitExe, repo: ws.repo, before, after, outputMaxBytes: 1 << 20, timeoutMs: 15000,
    });
    const blob = await readTargetSnapshotBlob({
      subprocess, gitExe: ws.gitExe, repo: ws.repo, tree: after, path: 'a.txt', maxFileBytes: 1 << 20, timeoutMs: 15000,
    });
    const links = await targetGitlinkPaths({
      subprocess, gitExe: ws.gitExe, repo: ws.repo, outputMaxBytes: 1 << 20, timeoutMs: 15000,
    });
    const ignored = await targetIgnoredPaths({
      subprocess, gitExe: ws.gitExe, repo: ws.repo, relPaths: ['ignored.log', 'a.txt'], outputMaxBytes: 1 << 20, timeoutMs: 15000,
    });

    assert.equal(existsSync(marker), false, 'evil clean filter in swapped gitdir must never run');
    assert.ok(diffs.some(d => d.path === 'a.txt'), 'diffTargetTrees must still report changed file against pinned gitDir');
    assert.deepEqual(blob, { kind: 'text', text: 'updated\n' });
    assert.ok(links instanceof Set);
    assert.equal(ignored.has('ignored.log'), true);
    assert.equal(ignored.has('a.txt'), false);

    // Confirm snapshot shell script and every direct git invocation pinned --git-dir (and --work-tree for worktree commands).
    assert.ok(
      subprocess.spawned.some(s => s.argv[0] === '/bin/sh' && s.argv[2]?.includes('--git-dir="$git_dir" --work-tree="$repo_root"')),
      'snapshotTargetTree must pin --git-dir and --work-tree in SNAPSHOT_TREE_SH',
    );
    const directGitCalls = subprocess.spawned.filter(s => s.argv[0] === ws.gitExe && !s.argv.includes('config'));
    assert.ok(directGitCalls.length >= 5);
    for (const call of directGitCalls) {
      const idx = call.argv.indexOf('--git-dir');
      assert.ok(idx > 0 && call.argv[idx + 1] === ws.repo.gitDir, `missing pinned --git-dir on ${call.argv.join(' ')}`);
      if (call.argv.includes('ls-files') || call.argv.includes('check-ignore')) {
        const wtIdx = call.argv.indexOf('--work-tree');
        assert.ok(wtIdx > 0 && call.argv[wtIdx + 1] === ws.repo.root, `missing pinned --work-tree on ${call.argv.join(' ')}`);
      }
    }
  } finally {
    if (ws?.scratchDir) await removeTargetScratch({ subprocess, targetCwd: wt, scratchDir: ws.scratchDir });
    rmSync(base, { recursive: true, force: true });
  }
});

test('#238 item 2: GitService.diff({ untracked: true }) blocks symlink escapes, .git internals, directories, and non-repo roots', { skip }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-r5i3-diff-'));
  const repoDir = join(base, 'repo');
  const outsideDir = join(base, 'outside');
  const nonRepoDir = join(base, 'non-repo');
  try {
    mkdirSync(repoDir);
    mkdirSync(outsideDir);
    mkdirSync(nonRepoDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE\n');
    writeFileSync(join(nonRepoDir, 'plain.txt'), 'outside repo\n');

    gitSync(repoDir, 'init', '-q', '-b', 'main');
    writeFileSync(join(repoDir, 'seed.txt'), 'seed\n');
    writeFileSync(join(repoDir, '.gitignore'), 'ignored.txt\n');
    gitSync(repoDir, 'add', '-A');
    gitSync(repoDir, 'commit', '-q', '-m', 'init');

    symlinkSync(outsideDir, join(repoDir, 'escape-dir'));
    symlinkSync('/etc', join(repoDir, 'etc-link'));
    mkdirSync(join(repoDir, 'sub'));
    writeFileSync(join(repoDir, 'sub/inner.txt'), 'inner\n');
    writeFileSync(join(repoDir, 'fresh.txt'), 'hello\n');
    writeFileSync(join(repoDir, '--help'), 'dash\n');
    writeFileSync(join(repoDir, '*'), 'star\n');
    writeFileSync(join(repoDir, 'a b.txt'), 'space\n');
    writeFileSync(join(repoDir, '.hidden'), 'dot\n');
    writeFileSync(join(repoDir, 'ignored.txt'), 'ignored-content\n');

    const svc = new GitService({ run: runGit, root: repoDir });

    // Symlink escapes beyond repository boundary must be blocked (ls-files omits paths behind directory symlinks).
    await assert.rejects(svc.diff({ path: 'escape-dir/secret.txt', untracked: true }), err => err?.code === 'git-outside-workspace' || err?.code === 'not-found');
    await assert.rejects(svc.diff({ path: 'etc-link/hosts', untracked: true }), err => err?.code === 'git-outside-workspace' || err?.code === 'not-found');

    // Internal .git files must be blocked.
    await assert.rejects(svc.diff({ path: '.git/config', untracked: true }), { code: 'git-outside-workspace' });
    await assert.rejects(svc.diff({ path: '.git/HEAD', untracked: true }), { code: 'git-outside-workspace' });
    await assert.rejects(svc.diff({ path: '.git', untracked: true }), { code: 'git-outside-workspace' });

    // Directories and missing paths must be blocked.
    await assert.rejects(svc.diff({ path: 'sub', untracked: true }), { code: 'not-found' });
    await assert.rejects(svc.diff({ path: 'missing.txt', untracked: true }), { code: 'not-found' });

    // Normal, odd, dotfile, subdirectory, and ignored untracked files still diff identically.
    for (const [name, expected] of [
      ['fresh.txt', /^\+hello$/m],
      ['--help', /^\+dash$/m],
      ['*', /^\+star$/m],
      ['a b.txt', /^\+space$/m],
      ['.hidden', /^\+dot$/m],
      ['sub/inner.txt', /^\+inner$/m],
      ['ignored.txt', /^\+ignored-content$/m],
    ]) {
      const res = await svc.diff({ path: name, untracked: true });
      assert.match(res.text, expected, `untracked diff failed for ${name}`);
    }

    // Non-repo root must fail closed instead of running git diff --no-index on arbitrary directories.
    const nonRepoSvc = new GitService({ run: runGit, root: nonRepoDir });
    await assert.rejects(nonRepoSvc.diff({ path: 'plain.txt', untracked: true }), { code: 'not-a-repository' });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
