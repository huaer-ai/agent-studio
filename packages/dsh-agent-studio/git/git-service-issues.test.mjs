// Regression tests for GitService issues #6, #9, #17, and #18.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GitService } from './git-service.mjs';

const exec = promisify(execFile);
const home = mkdtempSync(join(tmpdir(), 'agent-studio-git-issues-home-'));
test.after(() => rmSync(home, { recursive: true, force: true }));

const identity = {
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.test',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.test',
};
const envWith = (extra = {}) => ({ PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), ...extra });

const realRun = async (argv, { cwd, env = {}, maxBytes }) => {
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

const gitSync = (cwd, ...args) => {
  const res = spawnSync('git', args, { cwd, env: envWith(identity), encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
};

function makeRepo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-git-issues-'));
  gitSync(root, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

test('#6: guard() fails closed on non-zero exit and never executes subsequent Git commands or caches verdict', async () => {
  const calls = [];
  const svc = new GitService({
    root: '/work/repo',
    run: async argv => {
      calls.push(argv);
      if (argv.includes('config')) {
        return { exitCode: 128, stdout: '', stderr: 'fatal: unable to read config file', truncated: false };
      }
      return { exitCode: 0, stdout: '', stderr: '', truncated: false };
    },
  });

  await assert.rejects(svc.status(), { code: 'git-unsafe-config' });
  await assert.rejects(svc.diff({ path: 'a.txt' }), { code: 'git-unsafe-config' });
  await assert.rejects(svc.stage(['a.txt']), { code: 'git-unsafe-config' });
  await assert.rejects(svc.log(), { code: 'git-unsafe-config' });
  await assert.rejects(svc.branches(), { code: 'git-unsafe-config' });

  assert.equal(calls.length, 5, 'each call attempted config guard afresh (not cached)');
  assert.ok(calls.every(argv => argv.includes('config')), 'no subsequent git subcommand ran after guard failure');
});

test('#6: guard() fails closed on truncated config output and never caches truncated verdict', async () => {
  const calls = [];
  const svc = new GitService({
    root: '/work/repo',
    run: async argv => {
      calls.push(argv);
      if (argv.includes('config')) {
        return { exitCode: 0, stdout: 'local\0core.bare\nfalse\0', stderr: '', truncated: true };
      }
      return { exitCode: 0, stdout: '', stderr: '', truncated: false };
    },
  });

  await assert.rejects(svc.status(), err => err.code === 'git-unsafe-config' && /truncated/i.test(err.message));
  await assert.rejects(svc.status(), err => err.code === 'git-unsafe-config' && /truncated/i.test(err.message));
  await assert.rejects(svc.show({ rev: 'HEAD', path: 'a.txt' }), { code: 'git-unsafe-config' });

  assert.equal(calls.length, 3, 'truncated verdict must not be cached');
  assert.ok(calls.every(argv => argv.includes('config')), 'no subsequent git subcommand ran after truncated guard');
});

test('#9: show() in subdirectory workspace reads subdirectory file for HEAD, commit hash, and staged index', async () => {
  const top = makeRepo({
    'package.json': '{"name":"root-v1"}\n',
    'packages/app/package.json': '{"name":"app-v1"}\n',
    'only-at-root.txt': 'root-only\n',
  });
  try {
    gitSync(top, 'add', '-A');
    gitSync(top, 'commit', '-q', '-m', 'c1');
    const firstHash = gitSync(top, 'rev-parse', 'HEAD').trim();

    writeFileSync(join(top, 'package.json'), '{"name":"root-v2"}\n');
    writeFileSync(join(top, 'packages/app/package.json'), '{"name":"app-v2"}\n');
    gitSync(top, 'add', '-A');
    gitSync(top, 'commit', '-q', '-m', 'c2');

    writeFileSync(join(top, 'package.json'), '{"name":"root-staged"}\n');
    writeFileSync(join(top, 'packages/app/package.json'), '{"name":"app-staged"}\n');
    gitSync(top, 'add', '-A');

    const subSvc = new GitService({ run: realRun, root: join(top, 'packages/app') });
    assert.equal((await subSvc.show({ rev: 'HEAD', path: 'package.json' })).content, '{"name":"app-v2"}\n');
    assert.equal((await subSvc.show({ rev: firstHash, path: 'package.json' })).content, '{"name":"app-v1"}\n');
    assert.equal((await subSvc.show({ rev: ':', path: 'package.json' })).content, '{"name":"app-staged"}\n');
    assert.equal((await subSvc.show({ rev: 'HEAD', path: 'only-at-root.txt' })).content, null, 'must not leak repo-root file');

    const rootSvc = new GitService({ run: realRun, root: top });
    assert.equal((await rootSvc.show({ rev: 'HEAD', path: 'package.json' })).content, '{"name":"root-v2"}\n');
    assert.equal((await rootSvc.show({ rev: firstHash, path: 'package.json' })).content, '{"name":"root-v1"}\n');
    assert.equal((await rootSvc.show({ rev: ':', path: 'package.json' })).content, '{"name":"root-staged"}\n');
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test('#17: history() paginates and detects stale cursors above 1000 branches while graph() still enforces graph-limit', async () => {
  const root = makeRepo({ 'a.txt': '1\n' });
  try {
    gitSync(root, 'add', '-A');
    gitSync(root, 'commit', '-q', '-m', 'c1');
    writeFileSync(join(root, 'a.txt'), '2\n');
    gitSync(root, 'commit', '-q', '-am', 'c2');
    writeFileSync(join(root, 'a.txt'), '3\n');
    gitSync(root, 'commit', '-q', '-am', 'c3');

    const head = gitSync(root, 'rev-parse', 'HEAD').trim();
    const updates = Array.from({ length: 1001 }, (_, i) => `create refs/heads/bulk-${String(i).padStart(4, '0')} ${head}\n`).join('');
    const upd = spawnSync('git', ['update-ref', '--stdin'], { cwd: root, env: envWith(identity), input: updates, encoding: 'utf8' });
    assert.equal(upd.status, 0, upd.stderr);

    const svc = new GitService({ run: realRun, root });
    await assert.rejects(svc.graph({ count: 2 }), { code: 'graph-limit' }, 'graph() must still reject >1000 branches');

    const page1 = await svc.history({ count: 2 });
    assert.equal(page1.isRepo, true);
    assert.equal(page1.entries.length, 2);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = await svc.history({ count: 2, cursor: page1.nextCursor });
    assert.equal(page2.entries.length, 1);
    assert.equal(page2.hasMore, false);
    assert.deepEqual([...page1.entries, ...page2.entries].map(e => e.subject), ['c3', 'c2', 'c1']);

    // Mutate one ref: existing cursor must now be rejected as graph-stale.
    gitSync(root, 'update-ref', '-d', 'refs/heads/bulk-0000');
    await assert.rejects(svc.history({ count: 2, cursor: page1.nextCursor }), { code: 'graph-stale' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#18: history() returns commits from other branches when HEAD is unborn, stays empty on truly empty repo, and surfaces fatal exit-128 errors', async () => {
  const withOtherBranch = makeRepo({ 'a.txt': '1\n' });
  const trulyEmpty = makeRepo();
  try {
    gitSync(withOtherBranch, 'add', '-A');
    gitSync(withOtherBranch, 'commit', '-q', '-m', 'main-commit');
    gitSync(withOtherBranch, 'checkout', '-q', '--orphan', 'unborn');
    gitSync(withOtherBranch, 'rm', '-rfq', '.');

    const svc = new GitService({ run: realRun, root: withOtherBranch });
    const g = await svc.graph({ count: 10 });
    const h = await svc.history({ count: 10 });
    assert.equal(g.entries.length, 1);
    assert.equal(h.entries.length, 1);
    assert.equal(h.entries[0].subject, 'main-commit');

    const emptyHist = await new GitService({ run: realRun, root: trulyEmpty }).history({ count: 10 });
    assert.equal(emptyHist.isRepo, true);
    assert.deepEqual(emptyHist.entries, []);
    assert.equal(emptyHist.hasMore, false);

    // Fatal exit-128 from git log unrelated to an empty repo must NOT be disguised as empty history.
    const fatalSvc = new GitService({
      root: withOtherBranch,
      run: async (argv, opts) => {
        if (argv.includes('log')) {
          return { exitCode: 128, stdout: '', stderr: 'fatal: bad object HEAD\n', truncated: false };
        }
        return realRun(argv, opts);
      },
    });
    await assert.rejects(fatalSvc.history({ count: 10 }), err => err.code === 'git-failed' && /bad object/i.test(err.message));
  } finally {
    rmSync(withOtherBranch, { recursive: true, force: true });
    rmSync(trulyEmpty, { recursive: true, force: true });
  }
});
