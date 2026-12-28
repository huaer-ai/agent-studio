// Wave 3 PR 1 verification: Private Forge host_egress routing (Issues + PR threads),
// real Sidebar git.worktrees & git.blame parity, and UX-P2 client fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentState } from '../store.mjs';
import { explainHostEgressWriteError, groupGitHubPullCommentsToThreads } from './forge-egress.mjs';
import { getWorkspaceIssue, listWorkspaceIssues } from './issue-tracker.mjs';
import { listPrReviewThreads, replyToPrReviewThread } from './pr-threads.mjs';
import { createPullRequest } from './pr-delivery.mjs';
import { GitService } from '../git/git-service.mjs';
import { parseBlame, parseWorktrees } from '../git/git-extra.mjs';
import { HANDLERS } from '../sidebar/bridge.mjs';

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

test('Product-P0-5: private GitLab & GHE issues route via Go Daemon forge.request (host_egress) without central fetch', async () => {
  const daemonCalls = [];
  const daemons = {
    getClient: hostId => (hostId === 'h-priv' ? {
      async forgeRequest(params) {
        daemonCalls.push(params);
        if (params.path === '/api/v4/projects/team%2Fcore/issues') {
          return { status: 200, body: JSON.stringify([{ iid: 42, title: 'Private GL bug', state: 'opened', web_url: 'https://gitlab.corp.internal/team/core/-/issues/42', author: { username: 'alice' }, labels: ['bug'], description: 'details' }]) };
        }
        if (params.path === '/api/v4/projects/team%2Fcore/issues/42') {
          return { status: 200, body: JSON.stringify({ iid: 42, title: 'Private GL bug', state: 'opened', description: 'full body', author: { username: 'alice' } }) };
        }
        if (params.path === '/api/v4/projects/team%2Fcore/issues/42/notes') {
          return { status: 200, body: JSON.stringify([{ author: { username: 'bob' }, body: 'reproduced', created_at: '2026-12-28T00:00:00Z' }]) };
        }
        return { status: 404, body: '{"message":"not found"}' };
      },
    } : null),
  };
  const ws = {
    workspace_id: 'ws-gl', host_id: 'h-priv', anchor_path: '/tmp/a',
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
    worktree: { upstream_url: 'https://gitlab.corp.internal/team/core.git' },
  };
  const workspaces = { get: () => ws };
  const profiles = {
    assignedForExecution: () => ({
      content: {
        forge: { hosts: { 'gitlab.corp.internal': { provider: 'gitlab', api_route: 'host_egress', token_ref: 'AGENT_STUDIO_GL' } } },
      },
    }),
  };
  const git = { for: () => ({ run: async () => ({ exitCode: 1, stdout: '' }) }) };
  const neverFetch = async () => { throw new Error('central fetch must not be called for host_egress'); };

  const listed = await listWorkspaceIssues('owner', { workspace_id: 'ws-gl', state: 'open' }, {
    workspaces, profiles, git, daemons, getCredentialProvider: () => null, fetchImpl: neverFetch,
  });
  assert.equal(listed.issues.length, 1);
  assert.equal(listed.issues[0].number, 42);
  assert.equal(listed.token_configured, true);

  const detail = await getWorkspaceIssue('owner', { workspace_id: 'ws-gl', issue_number: 42 }, {
    workspaces, profiles, git, daemons, getCredentialProvider: () => null, fetchImpl: neverFetch,
  });
  assert.equal(detail.issue.body, 'full body');
  assert.equal(detail.comments.length, 1);
  assert.equal(detail.comments[0].author, 'bob');
  assert.deepEqual(daemonCalls.map(c => c.path), [
    '/api/v4/projects/team%2Fcore/issues',
    '/api/v4/projects/team%2Fcore/issues/42',
    '/api/v4/projects/team%2Fcore/issues/42/notes',
  ]);
});

test('Product-P0-5: private GHE & GitLab PR review threads route via host_egress and group replies cleanly', async () => {
  const grouped = groupGitHubPullCommentsToThreads([
    { id: 10, node_id: 'PRRC_10', path: 'src/a.js', line: 12, diff_hunk: '@@ -10,3 +10,3 @@\n+x', user: { login: 'rev1' }, body: 'fix null', created_at: '2026-12-28T00:00:00Z', html_url: 'https://ghe.corp/c/10' },
    { id: 11, node_id: 'PRRC_11', in_reply_to_id: 10, path: 'src/a.js', line: 12, user: { login: 'dev1' }, body: 'done', created_at: '2026-12-28T00:01:00Z', html_url: 'https://ghe.corp/c/11' },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, 'PRRC_10');
  assert.equal(grouped[0].comments.length, 2);
  assert.match(grouped[0].diff_hunk, /\+x/);

  const calls = [];
  const daemons = {
    getClient: () => ({
      async forgeRequest(params) {
        calls.push(params);
        if (params.provider === 'github') {
          return { status: 200, body: JSON.stringify([{ id: 10, node_id: 'PRRC_10', path: 'a.go', line: 7, diff_hunk: '@@ -1 +1 @@', user: { login: 'rev' }, body: 'check err' }]) };
        }
        return {
          status: 200,
          body: JSON.stringify([{ id: 'disc-1', notes: [{ id: 1, resolvable: true, resolved: false, body: 'nit', author: { username: 'glrev' }, position: { new_path: 'b.go', new_line: 9 } }] }]),
        };
      },
    }),
  };
  const workspaces = { get: () => ({ workspace_id: 'ws-1', host_id: 'h-priv' }) };
  const profiles = {
    assignedForExecution: () => ({
      content: {
        forge: {
          hosts: {
            'ghe.corp.internal': { provider: 'github', api_route: 'host_egress' },
            'gitlab.corp.internal': { provider: 'gitlab', api_route: 'host_egress' },
          },
        },
      },
    }),
  };
  const prReactions = {
    get: (_p, id) => (id === 'b-ghe'
      ? { binding_id: 'b-ghe', environment_id: 'ws-1', provider: 'github', host: 'ghe.corp.internal', repo: 'org/app', pr_number: 5 }
      : { binding_id: 'b-gl', environment_id: 'ws-1', provider: 'gitlab', host: 'gitlab.corp.internal', repo: 'org/app', pr_number: 9 }),
  };
  const neverFetch = async () => { throw new Error('central fetch must not be called for host_egress'); };

  const ghe = await listPrReviewThreads('owner', { binding_id: 'b-ghe' }, { prReactions, workspaces, profiles, daemons, getCredentialProvider: () => null, fetchImpl: neverFetch });
  assert.equal(ghe.threads.length, 1);
  assert.equal(ghe.threads[0].path, 'a.go');

  const gl = await listPrReviewThreads('owner', { binding_id: 'b-gl' }, { prReactions, workspaces, profiles, daemons, getCredentialProvider: () => null, fetchImpl: neverFetch });
  assert.equal(gl.threads.length, 1);
  assert.equal(gl.threads[0].id, 'disc-1');
  assert.equal(calls.length, 2);

  // Actionable error when mutating write cannot reach a host_egress-only private forge.
  const wrapped = explainHostEgressWriteError(new TypeError('fetch failed'), {
    hostSpec: { api_route: 'host_egress' }, host: 'ghe.corp.internal', action: 'Creating PR/MR', compareUrl: 'https://ghe.corp.internal/org/app/compare/main...feat',
  });
  assert.equal(wrapped.code, 'forge-host-egress-read-only');
  assert.match(wrapped.message, /read-only \(M4-D1\)/);
  assert.match(wrapped.message, /compare\/main\.\.\.feat/);

  await assert.rejects(
    () => replyToPrReviewThread('owner', { binding_id: 'b-ghe', thread_id: 'PRRC_10', body: 'ok' }, {
      prReactions, workspaces, profiles,
      getCredentialProvider: () => ({ resolve: async () => ({ value: 'ghp_test' }) }),
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
    }),
    err => err?.code === 'forge-host-egress-read-only',
  );
  assert.equal(typeof createPullRequest, 'function');
});

test('Sidebar parity: real GitService.worktrees & GitService.blame wired into sidebar/bridge HANDLERS', async () => {
  const base = mkdtempSync(join(tmpdir(), 'as-w3-git-'));
  const repoDir = join(base, 'repo');
  const wtDir = join(base, 'wt-feat');
  try {
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'alice@example.com'], { stdio: 'ignore' });
    writeFileSync(join(repoDir, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    execFileSync('git', ['-C', repoDir, 'add', 'app.js'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'Initial app'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/x', wtDir], { stdio: 'ignore' });

    const gitSvc = new GitService({ run: localGitRunner(), root: repoDir });
    const wts = await gitSvc.worktrees();
    assert.equal(wts.length, 2);
    assert.equal(wts[0].isMain, true);
    assert.equal(wts[0].branch, 'main');
    assert.equal(wts[1].branch, 'feat/x');

    const blame = await gitSvc.blame({ path: 'app.js', startLine: 1, endLine: 2 });
    assert.equal(blame.lines.length, 2);
    assert.equal(blame.lines[0].line, 1);
    assert.equal(blame.lines[0].author, 'Alice');
    assert.equal(blame.lines[0].email, 'alice@example.com');
    assert.equal(blame.lines[0].summary, 'Initial app');

    // Bridge handlers delegate to real GitService and preserve empty fallback for minimal mocks.
    const session = { sessionId: 's1', anchor: '/anchors/ws1', cwd: '/anchors/ws1', workspace: { remote_root: repoDir } };
    const bridgedWts = await HANDLERS['git.worktrees']({ git: gitSvc });
    assert.equal(bridgedWts.length, 2);
    const bridgedBlame = await HANDLERS['git.blame']({ payload: { path: 'app.js', startLine: 2, endLine: 3 }, session, git: gitSvc });
    assert.equal(bridgedBlame.lines.length, 2);
    assert.equal(bridgedBlame.lines[0].line, 2);
    assert.deepEqual(await HANDLERS['git.worktrees']({ git: {} }), []);
    assert.deepEqual(await HANDLERS['git.blame']({ payload: { path: 'app.js' }, session, git: {} }), { lines: [] });
    await assert.rejects(() => HANDLERS['git.blame']({ payload: { path: '../etc/passwd' }, session, git: gitSvc }));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  assert.equal(parseWorktrees('').length, 0);
  assert.deepEqual(parseBlame(''), { lines: [] });
});

test('UX-P2-10~14 static & wiring checks: topology catch, palette history, usage analytics jump, inspector diff & dual scale', () => {
  const topo = readFileSync(new URL('../client/topology-map.mjs', import.meta.url), 'utf8');
  assert.match(topo, /Promise\.resolve\(openSession\(ws\)\)\.catch\(/);

  const pal = readFileSync(new URL('../client/command-palette.mjs', import.meta.url), 'utf8');
  assert.match(pal, /call\('agent\.history'/);
  assert.match(pal, /historyRuns:/);

  const cockpit = readFileSync(new URL('../client/session-cockpit.mjs', import.meta.url), 'utf8');
  assert.match(cockpit, /onOpenUsage:\s*\(\)\s*=>\s*\(typeof openStudioTab === 'function' \? openStudioTab\('runs', \{ view: 'analytics' \}\)/);

  const insp = readFileSync(new URL('../client/cockpit-run-inspector.mjs', import.meta.url), 'utf8');
  assert.match(insp, /if \(!effectiveDiff && run\?\.run_id\)/);

  const analytics = readFileSync(new URL('../client/runs-analytics-ui.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(analytics, /d\.cost_usd \* 1000 : d\.runs/);
  assert.match(analytics, /analytics-metric-runs/);
  assert.match(analytics, /analytics-metric-cost/);
});
