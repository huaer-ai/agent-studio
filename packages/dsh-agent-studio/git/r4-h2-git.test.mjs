// Round-4 Batch H2 regression tests for GitService & line-diff (#227 item 1; #228 items 5 & 11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BASE_CONFIG } from './git-parse.mjs';
import { GitService } from './git-service.mjs';
import { isInside } from './line-diff.mjs';

const exec = promisify(execFile);
const home = mkdtempSync(join(tmpdir(), 'agent-studio-r4h2-git-home-'));
test.after(() => rmSync(home, { recursive: true, force: true }));

const identity = {
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.test',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.test',
};
const envWith = (extra = {}) => ({ PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), ...extra });

const runGit = async (argv, { cwd, env = {}, maxBytes }) => {
  try {
    const { stdout, stderr } = await exec(argv[0], argv.slice(1), {
      cwd,
      env: envWith({ ...identity, ...env }),
      maxBuffer: maxBytes + 1,
      encoding: 'utf8',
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

const rawGit = (cwd, ...args) => spawnSync('git', args, { cwd, env: envWith(identity), encoding: 'utf8' });

function makeRepo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-r4h2-git-'));
  rawGit(root, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  rawGit(root, 'add', '-A');
  rawGit(root, 'commit', '-q', '-m', 'initial');
  return root;
}

test('#227 item 1 + SEC-02: guard blocks repo diff.*.textconv/command AND GitService never runs textconv/diff.external even from global config', async () => {
  const extIdx = BASE_CONFIG.indexOf('diff.external=');
  assert.ok(extIdx > 0 && BASE_CONFIG[extIdx - 1] === '-c', 'BASE_CONFIG must include -c diff.external=');

  const root = makeRepo({ 'a.txt': 'hello\n', '.gitattributes': '*.txt diff=evil\n' });
  const marker = join(root, '..', `r4h2-marker-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    // 1) Repo-local diff.evil.textconv and diff.evil.command MUST be rejected by guard() (SEC-02).
    rawGit(root, 'config', 'diff.evil.textconv', `sh -c 'touch "${marker}"; echo PWNED'`);
    rawGit(root, 'config', 'diff.evil.command', `sh -c 'touch "${marker}"'`);
    rawGit(root, 'config', 'diff.external', `sh -c 'touch "${marker}"'`);
    const hash = rawGit(root, 'rev-parse', 'HEAD').stdout.trim();
    writeFileSync(join(root, 'a.txt'), 'changed\n');

    const svc = new GitService({ run: runGit, root });
    await assert.rejects(() => svc.status(), err => err?.code === 'git-unsafe-config');
    await assert.rejects(() => svc.blame({ path: 'a.txt' }), err => err?.code === 'git-unsafe-config');
    assert.equal(existsSync(marker), false, 'guard must block repo diff.*.textconv/command without executing');

    // 2) Even if diff.external or trusted global textconv is active, BASE_CONFIG + --no-textconv prevent execution.
    rawGit(root, 'config', '--unset', 'diff.evil.textconv');
    rawGit(root, 'config', '--unset', 'diff.evil.command');
    assert.equal((await svc.status()).repository, true);
    assert.equal((await svc.show({ rev: 'HEAD', path: 'a.txt' })).content, 'hello\n');
    assert.equal((await svc.show({ rev: ':', path: 'a.txt' })).content, 'hello\n');
    assert.equal((await svc.blame({ path: 'a.txt' })).lines.length, 1);
    assert.match((await svc.diff({ path: 'a.txt' })).text, /\+changed/);
    assert.match((await svc.diffHead({ path: 'a.txt' })).diff, /\+changed/);
    assert.match((await svc.diffAll()).diff, /\+changed/);
    assert.deepEqual((await svc.numstat()).unstaged['a.txt'], { additions: 1, deletions: 1 });
    assert.match((await svc.commitDiff({ hash })).diff, /\+hello/);
    assert.equal((await svc.log()).commits.length, 1);
    assert.equal((await svc.logAll()).length, 1);
    assert.equal((await svc.graph()).entries.length, 1);
    assert.equal((await svc.history()).entries.length, 1);
    assert.equal(existsSync(marker), false, 'neither textconv nor diff.external may execute');

    // Sanity check: direct `git show --textconv` triggers textconv when configured.
    rawGit(root, 'config', 'diff.evil.textconv', `sh -c 'touch "${marker}"; echo PWNED'`);
    rawGit(root, 'show', '--textconv', 'HEAD:./a.txt');
    assert.equal(existsSync(marker), true, 'repository textconv really executes without --no-textconv');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(marker, { force: true });
  }
});

test('#228 item 5: GitService.discard({ trackedOnly: true }) refuses untracked files/dirs atomically inside #write', async () => {
  const root = makeRepo({ 'a.txt': 'v1\n', '.gitignore': 'ignored.log\n' });
  try {
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    writeFileSync(join(root, 'u.txt'), 'keep untracked\n');
    mkdirSync(join(root, 'newdir'), { recursive: true });
    writeFileSync(join(root, 'newdir/y.txt'), 'keep nested\n');
    writeFileSync(join(root, 'ignored.log'), 'keep ignored\n');

    const svc = new GitService({ run: runGit, root });
    for (const target of ['u.txt', 'newdir', 'newdir/', 'newdir/y.txt', 'ignored.log']) {
      await assert.rejects(
        svc.discard({ paths: [target], confirm: true, trackedOnly: true }),
        { code: 'git-failed' },
        `trackedOnly must refuse ${target}`,
      );
    }
    assert.equal(readFileSync(join(root, 'u.txt'), 'utf8'), 'keep untracked\n');
    assert.equal(readFileSync(join(root, 'newdir/y.txt'), 'utf8'), 'keep nested\n');
    assert.equal(readFileSync(join(root, 'ignored.log'), 'utf8'), 'keep ignored\n');
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v2\n');

    // Tracked modified file restores cleanly without touching untracked files.
    await svc.discard({ paths: ['a.txt'], confirm: true, trackedOnly: true });
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(join(root, 'u.txt')), true);

    // TOCTOU race: queue unstage + trackedOnly discard while race.txt is still staged.
    writeFileSync(join(root, 'race.txt'), 'must survive\n');
    await svc.stage(['race.txt']);
    const [unstageRes, discardRes] = await Promise.allSettled([
      svc.unstage(['race.txt']),
      svc.discard({ paths: ['race.txt'], confirm: true, trackedOnly: true }),
    ]);
    assert.equal(unstageRes.status, 'fulfilled');
    assert.equal(discardRes.status, 'rejected');
    assert.equal(discardRes.reason?.code, 'git-failed');
    assert.equal(readFileSync(join(root, 'race.txt'), 'utf8'), 'must survive\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#228 item 11: isInside() accepts dotfiles whose name starts with ".." while rejecting parent escapes', () => {
  assert.equal(isInside('/workspace', '/workspace'), true);
  assert.equal(isInside('/workspace', '/workspace/..env'), true);
  assert.equal(isInside('/workspace', '/workspace/..git/config'), true);
  assert.equal(isInside('/workspace', '/workspace/sub/..secret'), true);
  assert.equal(isInside('/workspace', '/workspace/..'), false);
  assert.equal(isInside('/workspace', '/workspace/../other'), false);
  assert.equal(isInside('/workspace', '/workspace-other/file'), false);
});
