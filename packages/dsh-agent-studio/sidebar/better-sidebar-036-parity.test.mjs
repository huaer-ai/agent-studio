// Comprehensive tests for dsh-better-sidebar@0.36.0 bridge parity (fs.realpath, git.repositories,
// git.publish, git.graph author inventory/filter, media.list path rebasing), registerAgentCardBadge,
// Super Agent checkpoint progress guidance, and description-first run titles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GitService } from '../git/git-service.mjs';
import { parseAuthorIdentity, authorRegexPattern, parseShortlogAuthors } from '../git/git-parse.mjs';
import { OPERATIONS_SOURCE } from '../transfer/file-transfer.mjs';
import { operateViaDaemon } from '../transfer/daemon-fsops.mjs';
import { HANDLERS, RELAYED_METHODS, SESSION_METHODS, installSidebarBridge } from './bridge.mjs';
import { buildSuperAgentPresetDefinition, SUPER_AGENT_PROGRESS_GUIDANCE } from '../cli/super-agent.mjs';
import { formatAgentCardBadge, installAgentCardBadges } from '../client/sidebar-agent-badge.mjs';
import { formatRunDisplayTitle } from '../client/runs-board.mjs';

const execFileAsync = promisify(execFile);

function localGitRunner() {
  return async (argv, { cwd, env, maxBytes, signal }) => {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
        cwd, env: { ...process.env, ...env }, maxBuffer: Math.max(maxBytes ?? 1 << 20, 1 << 20), signal, encoding: 'utf8',
      });
      return { exitCode: 0, stdout, stderr, truncated: false };
    } catch (err) {
      return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message, truncated: false };
    }
  };
}

function runFsops(spec) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', OPERATIONS_SOURCE, JSON.stringify(spec)], { encoding: 'utf8' });
  return JSON.parse(out.trim());
}

function makeBridgeHarness({ session, files = {}, git = {}, original = () => undefined } = {}) {
  const routes = new Map();
  const webServer = {
    register: route => { routes.set(route.path, route); return () => routes.delete(route.path); },
  };
  const dispose = installSidebarBridge({ webServer, admit: () => true, session, files: () => files, git: () => git, original, rawRoutes: false });
  const callApi = async (method, body) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const req = { url: `/sidebar/api/${method}`, method: 'POST', headers: { 'content-length': String(bytes.length) }, [Symbol.asyncIterator]: async function* () { yield bytes; } };
    const res = { status: undefined, headers: undefined, body: undefined, writeHead(s, h) { res.status = s; res.headers = h; }, end(b) { res.body = b === undefined ? undefined : JSON.parse(Buffer.isBuffer(b) ? b.toString('utf8') : b); }, once() {} };
    await routes.get(`/sidebar/api/${method}`).handler(req, res);
    return res;
  };
  return { routes, callApi, dispose };
}

test('fsops.host.mjs realpath resolves intra-workspace symlinks, falls back on missing files, and blocks escaping symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-realpath-'));
  const outside = mkdtempSync(join(tmpdir(), 'as-realpath-out-'));
  try {
    const root = realpathSync(dir);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.js'), 'export const x = 1;\n');
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    symlinkSync(join(root, 'src', 'app.js'), join(root, 'link-app.js'));
    symlinkSync(join(root, 'src'), join(root, 'link-src'));
    symlinkSync(outside, join(root, 'escape-dir'));
    symlinkSync(join(outside, 'secret.txt'), join(root, 'escape-file'));

    assert.deepEqual(runFsops({ op: 'realpath', root, path: 'link-app.js' }), { ok: true, value: { path: 'src/app.js' } });
    assert.deepEqual(runFsops({ op: 'realpath', root, path: 'link-src/app.js' }), { ok: true, value: { path: 'src/app.js' } });
    assert.deepEqual(runFsops({ op: 'realpath', root, path: '' }), { ok: true, value: { path: '' } });
    assert.deepEqual(runFsops({ op: 'realpath', root, path: 'src/does-not-exist.js' }), { ok: true, value: { path: 'src/does-not-exist.js' } });

    assert.throws(() => runFsops({ op: 'realpath', root, path: 'escape-file' }), err => /outside-workspace/.test(String(err.stdout ?? err.message)));
    assert.throws(() => runFsops({ op: 'realpath', root, path: 'escape-dir/missing.txt' }), err => /outside-workspace/.test(String(err.stdout ?? err.message)));
    assert.throws(() => runFsops({ op: 'realpath', root, path: 'escape-dir/nested/deep/missing.txt' }), err => /outside-workspace/.test(String(err.stdout ?? err.message)));
    assert.deepEqual(runFsops({ op: 'realpath', root, path: 'src/nested/missing.js' }), { ok: true, value: { path: 'src/nested/missing.js' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('daemon-fsops realpath resolves inside workspace, falls back on not-found, and rejects outside-workspace', async () => {
  const daemon = {
    async fsResolve(rel, root) {
      if (rel === '.') return { targetKey: root };
      if (rel === 'link.txt') return { targetKey: `${root}/real/target.txt` };
      if (rel === 'missing.txt' || rel === 'escape-dir/nested/missing.txt' || rel === 'escape-dir/nested') throw Object.assign(new Error('not found'), { fsCode: 'FS_NOT_FOUND' });
      if (rel === 'escape.txt' || rel === 'escape-dir') return { targetKey: '/etc/passwd' };
      return { targetKey: `${root}/${rel}` };
    },
  };
  assert.deepEqual(await operateViaDaemon(daemon, '/work/repo', { op: 'realpath', path: 'link.txt' }), { path: 'real/target.txt' });
  assert.deepEqual(await operateViaDaemon(daemon, '/work/repo', { op: 'realpath', path: 'missing.txt' }), { path: 'missing.txt' });
  assert.deepEqual(await operateViaDaemon(daemon, '/work/repo', { op: 'realpath', path: '' }), { path: '' });
  await assert.rejects(() => operateViaDaemon(daemon, '/work/repo', { op: 'realpath', path: 'escape.txt' }), err => err.code === 'outside-workspace');
  await assert.rejects(() => operateViaDaemon(daemon, '/work/repo', { op: 'realpath', path: 'escape-dir/nested/missing.txt' }), err => err.code === 'outside-workspace');
});

test('GitService repositories, publish, and graph author inventory + filtering against a real git repository', async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-git36-'));
  const repoDir = join(base, 'demo-repo');
  const bareRemote = join(base, 'remote.git');
  const wtDir = join(base, 'demo-wt');
  try {
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(bareRemote, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice Dev'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'alice+dev@example.com'], { stdio: 'ignore' });
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n');
    execFileSync('git', ['-C', repoDir, 'add', 'a.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'Initial commit'], { stdio: 'ignore' });

    writeFileSync(join(repoDir, 'b.txt'), 'v2\n');
    execFileSync('git', ['-C', repoDir, 'add', 'b.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, '-c', 'user.name=Bob Ops', '-c', 'user.email=bob@example.com', 'commit', '-m', 'Add b'], { stdio: 'ignore' });

    const git = new GitService({ run: localGitRunner(), root: repoDir });

    // 1. repositories() before remote configured
    const repos0 = await git.repositories();
    assert.equal(repos0.length, 1);
    assert.equal(repos0[0].root, repoDir);
    assert.equal(repos0[0].name, 'demo-repo');
    assert.equal(repos0[0].kind, 'repository');
    assert.equal(repos0[0].head?.type, 'branch');
    assert.equal(repos0[0].head?.name, 'main');
    assert.equal(repos0[0].hasRemotes, false);

    // 2. publish() fails cleanly when no remote configured
    await assert.rejects(() => git.publish(), err => err.code === 'git-failed' && /no remote configured/i.test(err.message));

    // 3. Add remote and publish() sets upstream HEAD
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareRemote], { stdio: 'ignore' });
    await git.publish();
    const repos1 = await git.repositories();
    assert.equal(repos1[0].hasRemotes, true);
    assert.equal(repos1[0].upstream, 'origin/main');
    assert.equal(repos1[0].ahead, 0);
    assert.equal(repos1[0].behind, 0);

    // 4. Worktree detection
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat-x', wtDir], { stdio: 'ignore' });
    const wtGit = new GitService({ run: localGitRunner(), root: wtDir });
    const wtRepos = await wtGit.repositories();
    assert.equal(wtRepos[0].kind, 'worktree');
    assert.equal(wtRepos[0].head?.name, 'feat-x');

    // 5. graph() returns author inventory and filters exactly (including regex metacharacters like `+`)
    const gAll = await git.graph({ count: 20 });
    assert.equal(gAll.isRepo, true);
    assert.equal(gAll.entries.length, 2);
    assert.equal(gAll.authors.length, 2);
    assert.ok(gAll.authors.some(a => a.name === 'Alice Dev' && a.email === 'alice+dev@example.com'));
    assert.ok(gAll.authors.some(a => a.name === 'Bob Ops' && a.email === 'bob@example.com'));

    const gAlice = await git.graph({ author: 'Alice Dev <alice+dev@example.com>', count: 20 });
    assert.equal(gAlice.entries.length, 1);
    assert.equal(gAlice.entries[0].subject, 'Initial commit');
    assert.equal(gAlice.authors.length, 2, 'author inventory stays full while filtered');

    await assert.rejects(() => git.graph({ author: 'bad-author' }), err => err.code === 'bad-request');
    assert.equal(authorRegexPattern('A+B', 'x.y@z'), '^A\\+B <x\\.y@z>$');
    assert.deepEqual(parseAuthorIdentity('Li <li@example.com>'), { name: 'Li', email: 'li@example.com' });
    assert.deepEqual(parseShortlogAuthors('  5\tAlice <a@b.c>\n  2\tAlice <a@b.c>\n  1\tBob <>\n'), [
      { name: 'Alice', email: 'a@b.c' },
      { name: 'Bob', email: '' },
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('sidebar bridge exposes fs.realpath, git.repositories, git.publish, graph author passthrough, and rebases media.list rows', async () => {
  const ANCHOR = '/central/anchors/ws-1/app';
  const HOST = '/workspace/app';
  const live = { sessionId: 's-1', cwd: ANCHOR, anchor: ANCHOR, workspace: { name: 'app', anchor_path: ANCHOR, remote_root: HOST } };
  const calls = [];
  const h = makeBridgeHarness({
    session: id => (id === 's-1' ? live : undefined),
    files: {
      operate: async op => {
        calls.push(op);
        if (op.op === 'realpath') return { path: 'src/real.png' };
        return {};
      },
    },
    git: {
      repositories: async () => [{ root: '/workspace', name: 'workspace', kind: 'repository', head: { type: 'branch', name: 'main', hash: 'abc' }, hasRemotes: true }],
      publish: async () => { calls.push({ git: 'publish' }); },
      graph: async opts => { calls.push({ git: 'graph', opts }); return { isRepo: true, entries: [], branches: [], authors: [{ name: 'Alice', email: 'a@b.c' }], hasMore: false, snapshot: 'snap' }; },
      status: async () => ({ repository: true, branch: { head: 'main', upstream: 'origin/main', ahead: 0, behind: 0, detached: false }, entries: [] }),
    },
    original: () => async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          rows: [
            { id: `${ANCHOR}/out/chart.png`, kind: 'image', source: 'presented', path: `${ANCHOR}/out/chart.png`, seq: 10, time: 1 },
            { id: 'sha256:deadbeef', kind: 'image', source: 'user', block: 'image', seq: 2, time: 1 },
          ],
        },
      }));
    },
  });
  try {
    for (const m of ['fs.realpath', 'git.repositories', 'git.publish']) {
      assert.equal(SESSION_METHODS.includes(m), true, `${m} must be in SESSION_METHODS`);
      assert.equal(m in HANDLERS, true, `${m} must have a bridge handler`);
    }
    assert.equal(RELAYED_METHODS.includes('media.list'), true, 'media.list must be relayed with path rebasing');

    const rp = await h.callApi('fs.realpath', { sessionId: 's-1', path: `${ANCHOR}/link.png` });
    assert.deepEqual(rp.body, { ok: true, value: { path: `${HOST}/src/real.png` } });

    const repos = await h.callApi('git.repositories', { sessionId: 's-1' });
    assert.equal(repos.status, 200);
    assert.equal(repos.body.value[0].root, HOST);
    assert.equal(repos.body.value[0].name, 'app');
    assert.equal(repos.body.value[0].head.name, 'main');

    const st = await h.callApi('git.status', { sessionId: 's-1' });
    assert.deepEqual(st.body.value.repositories, [HOST]);

    const pub = await h.callApi('git.publish', { sessionId: 's-1' });
    assert.deepEqual(pub.body, { ok: true, value: { ok: true } });

    const gr = await h.callApi('git.graph', { sessionId: 's-1', author: 'Alice <a@b.c>', count: 10 });
    assert.equal(gr.status, 200);
    assert.equal(calls.find(c => c.git === 'graph').opts.author, 'Alice <a@b.c>');
    assert.equal(gr.body.value.authors.length, 1);

    const media = await h.callApi('media.list', { sessionId: 's-1' });
    assert.equal(media.status, 200);
    assert.equal(media.body.value.rows[0].path, `${HOST}/out/chart.png`);
    assert.equal(media.body.value.rows[0].id, `${HOST}/out/chart.png`);
    assert.equal(media.body.value.rows[1].id, 'sha256:deadbeef');
  } finally {
    h.dispose();
  }
});

test('formatAgentCardBadge & installAgentCardBadges register on Better Sidebar 0.36 and stay silent for local sessions', () => {
  assert.equal(formatAgentCardBadge({ local: true }), null);
  assert.equal(formatAgentCardBadge({ unavailable: true }), null);
  assert.deepEqual(formatAgentCardBadge({ kind: 'sandbox', host: 'rb-arm64', name: 'demo', path: '/work/demo' }, { zh: true }), {
    text: '沙箱 · rb-arm64',
    title: '沙箱 · rb-arm64 / demo\n/work/demo',
    tone: 'ok',
  });
  assert.deepEqual(formatAgentCardBadge({ kind: 'host', host: 'dev-1', name: 'api', path: '/srv/api' }, { zh: false, hasApproval: true }), {
    text: 'Host · dev-1 · Approval',
    title: 'Host · dev-1 / api\n/srv/api',
    tone: 'bad',
  });

  // No-op when registerAgentCardBadge is absent (backward compat)
  const noop = installAgentCardBadges({ sidebar: {}, React: { createElement: () => null, useState: v => [v, () => {}], useEffect: () => {} }, call: async () => ({}), isZh: () => false });
  assert.equal(typeof noop, 'function');
  noop();

  // Registers and unregisters cleanly when present
  let reg = null, disposed = 0;
  const off = installAgentCardBadges({
    sidebar: { registerAgentCardBadge: d => { reg = d; return () => { disposed += 1; }; } },
    React: { createElement: () => null, useState: v => [v, () => {}], useEffect: () => {} },
    call: async () => ({ local: true }),
    isZh: () => true,
  });
  assert.equal(reg?.id, 'agent-studio:env-badge');
  assert.equal(typeof reg?.Component, 'function');
  off();
  assert.equal(disposed, 1);
});

test('Super Agent preset embeds checkpoint progress guidance and formatRunDisplayTitle prefers human-readable labels', () => {
  const preset = buildSuperAgentPresetDefinition({ studioToolNames: ['studio_host_list'] });
  const persona = preset.plugins.find(p => p.id === 'persona')?.config?.prefix ?? '';
  assert.ok(persona.includes(SUPER_AGENT_PROGRESS_GUIDANCE));

  assert.deepEqual(formatRunDisplayTitle({ label: 'Fix auth token', backend: 'claude-code', model: 'anthropic/claude-opus-4' }), {
    primary: 'Fix auth token',
    hasLabel: true,
    meta: 'claude-code · anthropic/claude-opus-4',
    shortModel: 'claude-opus-4',
  });
  assert.deepEqual(formatRunDisplayTitle({ backend: 'codex', model: 'openai/gpt-5.4' }), {
    primary: 'codex · gpt-5.4',
    hasLabel: false,
    meta: 'codex · openai/gpt-5.4',
    shortModel: 'gpt-5.4',
  });
});
