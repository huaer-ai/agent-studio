// Phase B · M4.2 Self-hosted & cloud GitLab REST v4 ForgeAdapter tests (I10, I12, I13).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeProvider, PrBindingState } from '../schema.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { ProfileService } from '../../dsh-agent-studio/ext-test-sdk.mjs';
import { createForgeRequester, getForgeAdapter } from './forge-adapter.mjs';
import { GitLabForgeAdapter, encodeGitLabProject } from './gitlab-adapter.mjs';
import { PrReactionService } from './pr-reactions.mjs';

function okJson(obj, etag = '"gl-e1"') {
  return {
    status: 200, etag, body: JSON.stringify(obj), truncated: false,
    rate_limit_remaining: '1999', rate_limit_reset: '', retry_after: '', redirected: false,
  };
}

describe('M4.2 GitLabForgeAdapter unit & security checks', () => {
  it('encodes multi-level nested GitLab group paths strictly with %2F and rejects unsafe paths', () => {
    assert.equal(encodeGitLabProject('org/repo'), 'org%2Frepo');
    assert.equal(encodeGitLabProject('platform/core/payments-svc'), 'platform%2Fcore%2Fpayments-svc');
    assert.throws(() => encodeGitLabProject('single'), { code: 'invalid-input' });
    assert.throws(() => encodeGitLabProject('org/../evil'), { code: 'invalid-input' });
    assert.throws(() => encodeGitLabProject('org/repo%20bad'), { code: 'invalid-input' });
  });

  it('auto-discovers open MR, honors 304 ETag, handles merged/closed, skips allow_failure/retried/manual/system/resolved items', async () => {
    const seenPaths = [];
    let mrMode = 'open_fail';
    const requester = async req => {
      seenPaths.push({ path: req.path, query: req.query, etag: req.if_none_match });
      if (req.path === '/api/v4/projects/platform%2Fcore%2Fpayments/merge_requests') {
        return okJson([{
          iid: 19, source_branch: 'feat/gl-fix', target_branch: 'main',
          sha: 'abc111', web_url: 'https://gitlab.corp.internal/platform/core/payments/-/merge_requests/19',
        }]);
      }
      if (req.path === '/api/v4/projects/platform%2Fcore%2Fpayments/merge_requests/19') {
        if (mrMode === '304') return { status: 304, etag: '"gl-e1"', body: '', rate_limit_remaining: '1998' };
        if (mrMode === 'merged') {
          return okJson({
            iid: 19, state: 'merged', merged_at: '2026-12-19T12:00:00Z',
            source_branch: 'feat/gl-fix', target_branch: 'main', sha: 'abc111',
            source_project_id: 10, target_project_id: 10,
          });
        }
        return okJson({
          iid: 19, state: 'opened', draft: false, has_conflicts: false,
          detailed_merge_status: 'ci_must_pass', blocking_discussions_resolved: false,
          source_branch: 'feat/gl-fix', target_branch: 'main', sha: 'abc111',
          source_project_id: 10, target_project_id: 10,
        }, '"gl-e2"');
      }
      if (req.path.endsWith('/merge_requests/19/pipelines')) {
        return okJson([{ id: 700, sha: 'abc111', status: 'failed' }]);
      }
      if (req.path.endsWith('/pipelines/700/jobs')) {
        return okJson([
          { id: 801, name: 'optional-bench', stage: 'test', status: 'failed', allow_failure: true },
          { id: 802, name: 'flaky-old', stage: 'test', status: 'failed', retried: true },
          { id: 803, name: 'deploy-prod', stage: 'deploy', status: 'manual' },
          { id: 804, name: 'unit-tests', stage: 'test', status: 'failed', failure_reason: 'script_failure' },
          { id: 805, name: 'lint', stage: 'lint', status: 'success' },
        ]);
      }
      if (req.path.endsWith('/jobs/804/trace')) {
        return { status: 200, etag: '', body: 'FAIL TestPay: expected 200 got 500\n', truncated: false };
      }
      if (req.path.endsWith('/merge_requests/19/discussions')) {
        return okJson([
          { notes: [{ id: 901, system: true, author: { username: 'bot' }, body: 'added 1 commit' }] },
          { notes: [{ id: 902, system: false, resolvable: true, resolved: true, author: { username: 'alice' }, body: 'already fixed' }] },
          {
            notes: [{
              id: 903, system: false, resolvable: true, resolved: false,
              author: { username: 'Alice' }, body: 'Please guard nil pointer',
              position: { new_path: 'internal/pay.go', new_line: 42 },
              created_at: '2026-12-19T11:30:00Z',
            }],
          },
        ]);
      }
      return okJson([]);
    };

    const adapter = getForgeAdapter(ForgeProvider.gitlab, requester);
    assert.ok(adapter instanceof GitLabForgeAdapter);

    const found = await adapter.findOpenPullRequest({
      host_id: 'h1', host: 'gitlab.corp.internal', repo: 'platform/core/payments', branch: 'feat/gl-fix',
    });
    assert.equal(found.pr_number, 19);
    assert.equal(found.head_sha, 'abc111');

    const snap = await adapter.fetchPullRequestSnapshot({
      host_id: 'h1', host: 'gitlab.corp.internal', repo: 'platform/core/payments', prNumber: 19,
    });
    assert.equal(snap.unchanged, false);
    assert.equal(snap.closed, false);
    assert.equal(snap.is_fork, false);
    assert.equal(snap.ci_state, 'failing');
    assert.equal(snap.checks_in_progress, false, 'manual job must NOT hold pipeline in pending');
    assert.equal(snap.failed_checks.length, 1, 'allow_failure and retried jobs must be skipped');
    assert.equal(snap.failed_checks[0].source_id, 'gl_job:804');
    assert.equal(snap.failed_checks[0].name, 'test/unit-tests');
    assert.match(snap.failed_checks[0].log_excerpt, /TestPay/);
    assert.equal(snap.review_state, 'changes_requested');
    assert.equal(snap.feedback.length, 1, 'system and resolved notes must be filtered');
    assert.equal(snap.feedback[0].source_id, 'gl_note:903');
    assert.equal(snap.feedback[0].actor_login, 'alice');
    assert.equal(snap.feedback[0].path, 'internal/pay.go');
    assert.equal(snap.feedback[0].line, 42);

    mrMode = '304';
    const cached = await adapter.fetchPullRequestSnapshot({
      host_id: 'h1', host: 'gitlab.corp.internal', repo: 'platform/core/payments', prNumber: 19, etag: '"gl-e1"',
    });
    assert.equal(cached.unchanged, true);

    mrMode = 'merged';
    const mergedSnap = await adapter.fetchPullRequestSnapshot({
      host_id: 'h1', host: 'gitlab.corp.internal', repo: 'platform/core/payments', prNumber: 19,
    });
    assert.equal(mergedSnap.closed, true);
    assert.equal(mergedSnap.merged, true);
  });

  it('central_direct injects PRIVATE-TOKEN, allows self-hosted RFC1918 GitLab with subpath, blocks loopback/metadata, and strips token on cross-host trace redirect', async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, headers: { ...opts.headers } });
      if (url.includes('/jobs/77/trace')) {
        return {
          status: 302,
          headers: new Headers({ location: 'https://artifacts.s3.corp.internal/traces/77.log' }),
          text: async () => '',
        };
      }
      return { status: 200, headers: new Headers({ etag: '"t1"' }), text: async () => 'trace-ok' };
    };
    const requester = createForgeRequester({
      fetchImpl,
      credentials: { resolve: async ref => (ref === 'AGENT_STUDIO_GL_TOKEN' ? { value: 'glpat-secret-123' } : null) },
    });

    const res = await requester({
      provider: ForgeProvider.gitlab,
      host: '10.20.30.40',
      path: '/api/v4/projects/team%2Fapp/jobs/77/trace',
      api_route: 'central_direct',
      hostSpec: { api_base: 'https://10.20.30.40/gitlab', token_ref: 'AGENT_STUDIO_GL_TOKEN' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.redirected, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://10.20.30.40/gitlab/api/v4/projects/team%2Fapp/jobs/77/trace');
    assert.equal(calls[0].headers['PRIVATE-TOKEN'], 'glpat-secret-123');
    assert.equal(calls[1].url, 'https://artifacts.s3.corp.internal/traces/77.log');
    assert.equal(calls[1].headers['PRIVATE-TOKEN'], undefined, 'cross-host redirect MUST strip PRIVATE-TOKEN');

    await assert.rejects(
      () => requester({
        provider: ForgeProvider.gitlab, host: '127.0.0.1',
        path: '/api/v4/projects/team%2Fapp/merge_requests', api_route: 'central_direct',
        hostSpec: { api_base: 'https://127.0.0.1' },
      }),
      { code: 'forge-egress-denied' },
    );
    await assert.rejects(
      () => requester({
        provider: ForgeProvider.gitlab, host: '169.254.169.254',
        path: '/api/v4/projects/team%2Fapp/merge_requests', api_route: 'central_direct',
        hostSpec: { api_base: 'https://169.254.169.254' },
      }),
      { code: 'forge-egress-denied' },
    );
  });

  it('integrates end-to-end with PrReactionService for self-hosted GitLab fork guard, secret redaction, trusted reviewer & ready_to_merge', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-m4-gl-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());
    const principal = store.principal;
    const at = now();
    const profiles = new ProfileService({ store, credentials: { get: async () => null }, onChange: () => {} });
    const prof = profiles.create(principal, {
      name: 'gl-corp',
      content: {
        forge: {
          hosts: {
            'gitlab.corp.internal': {
              provider: 'gitlab',
              token_ref: 'AGENT_STUDIO_GL_TOKEN',
              api_route: 'host_egress',
              trusted_reviewers: ['alice'],
            },
          },
        },
      },
    });
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    ).run('h1', principal, 'gl-box', 'ssh', 'gl-box', '[]', HostState.ready, 1, at, at);
    store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?)').run('h1', prof.profile_id, at);
    const worktreeMeta = {
      mode: 'sandbox-clone', parent_repo_root: '/srv/pay', base_ref: 'main', base_commit: 'base000',
      branch: 'feat/gl-mr', has_upstream: true, upstream_url: 'https://gitlab.corp.internal/platform/core/pay.git',
    };
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at,worktree_meta)
       VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?)`,
    ).run('env1', principal, 'pay-wt', 'h1', EnvironmentKind.sandbox, '/root/.agent-studio/worktrees/env1',
      join(dir, 'anchors', 'env1'), 1, EnvironmentState.ready, at, at, JSON.stringify(worktreeMeta));

    let sourceProjId = 999; // first poll: fork MR!
    let pipeStatus = 'failed';
    let jobsList = [];
    let discussions = [];
    const glSecret = 'glpat-abcdefghijklmnopqrstuv';
    const daemons = {
      getClient: () => ({
        closed: false,
        forgeRequest: async req => {
          if (req.path === '/api/v4/projects/platform%2Fcore%2Fpay/merge_requests/19') {
            return okJson({
              iid: 19, state: 'opened', draft: false, has_conflicts: false,
              detailed_merge_status: pipeStatus === 'success' ? 'mergeable' : 'ci_must_pass',
              blocking_discussions_resolved: discussions.length === 0,
              source_branch: 'feat/gl-mr', target_branch: 'main', sha: 'sha-gl-1',
              source_project_id: sourceProjId, target_project_id: 100,
            });
          }
          if (req.path.endsWith('/merge_requests/19/pipelines')) {
            return okJson([{ id: 50, sha: 'sha-gl-1', status: pipeStatus }]);
          }
          if (req.path.endsWith('/pipelines/50/jobs')) return okJson(jobsList);
          if (req.path.endsWith('/jobs/501/trace')) {
            return { status: 200, etag: '', body: `FAIL token=${glSecret}\u202E\n`, truncated: false };
          }
          if (req.path.endsWith('/merge_requests/19/discussions')) return okJson(discussions);
          return okJson([]);
        },
      }),
    };
    const dispatches = [];
    const service = new PrReactionService({
      store,
      workspaces: {
        get: () => ({
          workspace_id: 'env1', host_id: 'h1', kind: EnvironmentKind.sandbox, name: 'pay-wt',
          anchor_path: join(dir, 'anchors', 'env1'), state: EnvironmentState.ready,
          worktree: worktreeMeta, connection: { state: ChannelState.connected },
        }),
      },
      profiles,
      daemons,
      git: { for: () => ({ run: async () => ({ exitCode: 0, stdout: 'sha-gl-1\n', stderr: '' }) }) },
      coordinator: { listRuns: () => [], getRun: () => null, subscribe: () => () => {}, dispatch: async a => { dispatches.push(a); return { run_id: `r-${dispatches.length}` }; } },
      credentials: { get: async () => null },
    });
    t.after(() => service.stop());

    const bound = await service.bind(principal, {
      environment_id: 'env1',
      pr_url: 'https://gitlab.corp.internal/platform/core/pay/-/merge_requests/19',
      policy: { coalesce_sec: 0, min_interval_sec: 0, max_auto_rounds: 2 },
    });
    assert.equal(bound.provider, ForgeProvider.gitlab);
    assert.equal(bound.repo, 'platform/core/pay');
    assert.equal(bound.pr_number, 19);

    // 1) Fork MR CI failure (synthetic pipeline failure with 0 jobs) must be blocked (M4-D2).
    const forkPoll = await service.pollAndReact(principal, bound.binding_id, { force: true });
    assert.equal(forkPoll.held, 1);
    assert.equal(forkPoll.binding.state, PrBindingState.awaitingHuman);
    assert.equal(forkPoll.binding.error_code, 'pr-fork-ci-blocked');
    assert.equal(dispatches.length, 0);

    // 2) Same-repo MR with failing job trace containing GitLab PAT & BiDi override -> sanitized & dispatched.
    await service.control(principal, bound.binding_id, { command: 'resume' });
    sourceProjId = 100;
    jobsList = [{ id: 501, name: 'go-test', stage: 'test', status: 'failed', failure_reason: 'script_failure' }];
    const fixPoll = await service.pollAndReact(principal, bound.binding_id, { force: true });
    assert.ok(fixPoll.dispatched_run_id);
    assert.equal(fixPoll.binding.auto_rounds_used, 1);
    assert.equal(dispatches[0].prompt.includes(glSecret), false, 'glpat secret must be redacted');
    assert.equal(dispatches[0].prompt.includes('\u202E'), false, 'BiDi override must be stripped');
    assert.match(dispatches[0].prompt, /<untrusted_forge_feedback nonce="[0-9a-f]{16}">/);

    // 3) Green pipeline & no unresolved discussions -> ready_to_merge (never auto-merges).
    store.db.prepare('UPDATE pr_bindings SET state=?, active_run_id=NULL WHERE binding_id=?').run(PrBindingState.watching, bound.binding_id);
    pipeStatus = 'success';
    jobsList = [{ id: 502, name: 'go-test', stage: 'test', status: 'success' }];
    discussions = [];
    const green = await service.pollAndReact(principal, bound.binding_id, { force: true });
    assert.equal(green.ready_to_merge, true);
    assert.equal(green.binding.state, PrBindingState.readyToMerge);
  });
});
