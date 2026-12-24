import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CODE_AGENT_SPECS } from './code-agents-auth.mjs';
import { adaptDefaultPolicyForSandbox } from './sandbox-tools-probe.mjs';
import { computeSessionContextMeter } from './session-search.mjs';
import { collectPreviewServerErrors } from './preview-inspect.mjs';
import { createPullRequest, fetchPrCiLogs } from './pr-delivery.mjs';
import { GitService } from '../git/git-service.mjs';

describe('v3.1 Stage 6 P0 closure & delivery loop fixes', () => {
  it('excludes non-Google gateways from Antigravity UI Code Agent spec', () => {
    const agySpec = CODE_AGENT_SPECS.find(s => s.id === 'agy');
    assert.deepEqual(agySpec.protocols, ['google-generative-ai']);
    assert.equal(agySpec.protocols.includes('anthropic-messages'), false);
    assert.equal(agySpec.protocols.includes('openai-responses'), false);
    assert.equal(agySpec.protocols.includes('openai-completions'), false);
  });

  it('adaptDefaultPolicyForSandbox preserves exact API model on opencode instead of picking agy subscription', () => {
    const projectedAgents = [
      { id: 'dsh', ready: true, workspace_cli_missing: false, models: [{ id: 'deepseek-v4.1-flash', dsh_provider: 'hroze-anthropic', dsh_model: 'deepseek-v4.1-flash', source: 'dsh', configured: true }] },
      { id: 'claude-code', ready: false, workspace_cli_missing: true, dsh_provider: 'studio:claude-code', models: [{ id: 'hroze-anthropic/deepseek-v4.1-flash', dsh_model: 'hroze-anthropic/deepseek-v4.1-flash', source: 'dsh', configured: true }] },
      { id: 'agy', ready: true, workspace_cli_missing: false, dsh_provider: 'studio:agy', hosts: [{ agy_sandbox_token_support: true }], models: [{ id: 'subscription/gemini-helium-high', dsh_model: 'subscription/gemini-helium-high', source: 'subscription', configured: true }] },
      { id: 'opencode', ready: true, workspace_cli_missing: false, dsh_provider: 'studio:opencode', models: [{ id: 'hroze-anthropic/deepseek-v4.1-flash', dsh_model: 'hroze-anthropic/deepseek-v4.1-flash', source: 'dsh', configured: true }] },
    ];
    const adapted = adaptDefaultPolicyForSandbox(
      { backend: 'claude-code', dsh_provider: 'studio:claude-code', model: 'hroze-anthropic/deepseek-v4.1-flash', reasoning_effort: '' },
      projectedAgents,
      { bindings: {}, hasExplicitDefault: false, hasRuns: false },
    );
    assert.equal(adapted.backend, 'opencode');
    assert.equal(adapted.dsh_provider, 'studio:opencode');
    assert.equal(adapted.model, 'hroze-anthropic/deepseek-v4.1-flash');
    assert.equal(adapted.auto_adapted_for_sandbox, true);
  });

  it('computeSessionContextMeter reads real contextWindow from codeAgentsCatalog.agents', () => {
    const meter = computeSessionContextMeter({
      sessionPolicy: { backend: 'opencode', model: 'custom/my-special-model' },
      sessionRuns: [{ backend: 'opencode', model: 'custom/my-special-model', usage: { input_tokens: 12000, output_tokens: 500 } }],
      codeAgentsCatalog: {
        agents: [{ id: 'opencode', models: [{ id: 'custom/my-special-model', contextWindow: 333000 }] }],
      },
    });
    assert.equal(meter.context_window, 333000);
  });

  it('preview.inspect captures dev-server errors from WorkspaceScriptRunner output field', () => {
    const fakeScriptRunner = {
      list: () => [{ name: 'dev', preview_port: 5173, state: 'running', output: 'ready\nSyntaxError: Unexpected token in App.tsx:12\n' }],
    };
    const errors = collectPreviewServerErrors('ws-1', 5173, fakeScriptRunner);
    assert.ok(errors.some(e => e.includes('SyntaxError: Unexpected token')), `expected server_log_errors, got ${JSON.stringify(errors)}`);
  });

  it('GitService pushes untracked branch with -u, fetches remote refs, and checks out tracking branch', async () => {
    const base = mkdtempSync(join(tmpdir(), 'as-stage6-git-'));
    const bare = join(base, 'origin.git');
    const repo = join(base, 'work');
    const peer = join(base, 'peer');
    try {
      execFileSync('git', ['init', '--bare', '-q', bare]);
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', bare]);
      writeFileSync(join(repo, 'README.md'), 'init\n');
      execFileSync('git', ['-C', repo, 'add', '.']);
      execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);

      const runGit = (argv, opts = {}) => new Promise(resolve => {
        execFile(argv[0], argv.slice(1), { cwd: opts.cwd, env: { ...process.env, ...(opts.env ?? {}) }, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), truncated: false });
        });
      });
      const svc = new GitService({ run: runGit, root: repo, protocols: 'file:http:https' });
      // Push untracked main branch with setUpstream: true
      await svc.push({ setUpstream: true });
      const stMain = await svc.status();
      assert.equal(stMain.branch.upstream, 'origin/main');

      // Create new feature branch with no upstream, commit, push -u
      await svc.switchBranch({ branch: 'feat/new-branch', create: true });
      writeFileSync(join(repo, 'feat.txt'), 'hello\n');
      await svc.stage(['feat.txt']);
      await svc.commit({ message: 'feat: add feat.txt' });
      const stBefore = await svc.status();
      assert.equal(stBefore.branch.upstream, null);
      await svc.push({ setUpstream: true });
      const stAfter = await svc.status();
      assert.equal(stAfter.branch.upstream, 'origin/feat/new-branch');

      // Peer pushes a remote-only branch -> fetch + track checkout!
      execFileSync('git', ['clone', '-q', bare, peer]);
      execFileSync('git', ['-C', peer, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', peer, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', peer, 'switch', '-q', '-c', 'remote-only']);
      writeFileSync(join(peer, 'remote.txt'), 'from peer\n');
      execFileSync('git', ['-C', peer, 'add', '.']);
      execFileSync('git', ['-C', peer, 'commit', '-q', '-m', 'peer commit']);
      execFileSync('git', ['-C', peer, 'push', '-q', '-u', 'origin', 'remote-only']);

      await svc.fetch();
      const { branches } = await svc.branches();
      assert.ok(branches.some(b => b.remote && b.name === 'origin/remote-only'));
      const switched = await svc.switchBranch({ branch: 'origin/remote-only', track: true });
      assert.equal(switched.branch.head, 'remote-only');
      assert.equal(switched.branch.upstream, 'origin/remote-only');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('createPullRequest passes credentials + setUpstream + signal properly and fetchPrCiLogs honors binding.policy.api_route', async () => {
    const pushCalls = [];
    const fakeGitSvc = {
      status: async () => ({ branch: { head: 'feat/p0', upstream: null } }),
      log: async () => ({ commits: [{ subject: 'feat: p0 fix', hash: 'abc1234' }] }),
      remotes: async () => ({ remotes: [{ name: 'origin', url: 'https://github.com/org/repo.git' }] }),
      run: async () => ({ exitCode: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' }),
      push: async (opts, sig) => { pushCalls.push({ opts, sig }); return { output: 'ok' }; },
      git: 'git', root: '/tmp',
    };
    const ac = new AbortController();
    const res = await createPullRequest('owner', { workspace_id: 'ws-sb', title: 'Test PR', base: 'main', draft: true }, {
      workspaces: { get: () => ({ workspace_id: 'ws-sb', host_id: 'h1', kind: 'sandbox', state: 'ready', anchor_path: '/tmp/a', worktree: { branch: 'feat/p0', upstream_url: 'https://github.com/org/repo.git' } }) },
      profiles: {
        assigned: () => null,
        gitHosts: () => ['github.com'],
        gitCredentials: async () => [],
      },
      git: { for: () => fakeGitSvc },
      prReactions: null,
      getCredentialProvider: () => null,
      signal: ac.signal,
    });
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].opts.setUpstream, true);
    assert.deepEqual(pushCalls[0].opts.credentials, [{ host: 'github.com' }]);
    assert.equal(pushCalls[0].sig, ac.signal);
    assert.equal(res.needs_token, true);

    let capturedRoute = null;
    await fetchPrCiLogs('owner', { binding_id: 'b1' }, {
      workspaces: { get: () => ({ workspace_id: 'ws-sb', host_id: 'h1' }) },
      profiles: { assigned: () => null },
      prReactions: {
        get: () => ({ binding_id: 'b1', environment_id: 'ws-sb', provider: 'github', host: 'github.com', repo: 'org/repo', pr_number: 7, policy: { api_route: 'central_direct' } }),
        adapterFactory: () => ({
          fetchPullRequestSnapshot: async p => { capturedRoute = p.api_route; return { ci_state: 'failing', failed_checks: [], feedback: [] }; },
        }),
        requester: {},
      },
    });
    assert.equal(capturedRoute, 'central_direct');
  });
});
