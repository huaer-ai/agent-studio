// v2.1 Verification Tests:
// 1. P0-1 Line-Level Diff Review Comments, Prompt Formatters & :ro Verifier Send-to-Agent Delivery
// 2. P0-2 GitHub/GitLab Issues Browser, SSRF Guards, Linked Issue -> Auto `Closes #N` in `pr.draft`,
//    and 1-Click `issues.start_worktree` (Worktree + Issue Link + One-Shot Handoff + Setup Hook)
// 3. EN/ZH copy symmetry, RPC registration & 5-asset client bundle integrity
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { draftPullRequest } from './pr-delivery.mjs';
import {
  buildIssueBranchName,
  getWorkspaceIssue,
  handleLinkWorkspaceIssue,
  listWorkspaceIssues,
  startIssueWorktree,
} from './issue-tracker.mjs';
import {
  consumeWorkspaceHandoff,
  getWorkspaceLinkedIssue,
  linkWorkspaceIssue,
} from './worktree-handoff.mjs';
import { saveWorkspaceScript } from './workspace-scripts.mjs';
import { STUDIO_UX_RPC_METHODS, dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import {
  cdrAnnotateUnifiedLines,
  cdrDeliverPrompt,
  cdrFormatIssuePrompt,
  cdrFormatReviewPrompt,
  cdrFormatVerifierPrompt,
  cdrIsDiffPlumbingHeader,
} from '../client/cockpit-diff-review.mjs';
import { cdhParseSplitRows } from '../client/cockpit-diff-helpers.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const execFileAsync = promisify(execFile);
const OWNER = 'owner';

function makeLocalGitService(root) {
  return new GitService({
    root,
    run: async (argv, { cwd, env, signal } = {}) => {
      try {
        const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
          cwd: cwd ?? root, env: { ...process.env, ...(env ?? {}) }, signal, maxBuffer: 2 * 1024 * 1024,
        });
        return { exitCode: 0, stdout, stderr };
      } catch (err) {
        return { exitCode: typeof err?.code === 'number' ? err.code : 1, stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? err?.message ?? '') };
      }
    },
  });
}

function gitExec(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' });
}

function makeTempGitRepo(remoteUrl = 'https://github.com/acme/demo-repo.git') {
  const dir = mkdtempSync(join(tmpdir(), 'as-v21-git-'));
  gitExec(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');
  gitExec(dir, ['add', 'README.md']);
  gitExec(dir, ['commit', '-m', 'chore: init']);
  if (remoteUrl) gitExec(dir, ['remote', 'add', 'origin', remoteUrl]);
  return dir;
}

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v21-store-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('v2.1 P0-1: diff line annotator, review/verifier/issue formatters, and prompt delivery', async () => {
  const unified = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111..2222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -10,3 +10,4 @@ function run() {',
    ' const a = 1;',
    '-const oldVal = true;',
    '+const newVal = false;',
    '+const extra = 2;',
  ];
  const annotated = cdrAnnotateUnifiedLines(unified);
  assert.equal(annotated[0].commentable, false);
  assert.equal(annotated[4].kind, 'hunk');
  assert.equal(annotated[4].commentable, false);
  assert.equal(annotated[5].kind, 'ctx');
  assert.equal(annotated[5].newNo, 10);
  assert.equal(annotated[6].kind, 'del');
  assert.equal(annotated[6].oldNo, 11);
  assert.equal(annotated[6].side, 'old');
  assert.equal(annotated[7].kind, 'add');
  assert.equal(annotated[7].newNo, 11);
  assert.equal(annotated[7].side, 'new');
  assert.equal(annotated[8].newNo, 12);

  // Untracked/new-file/rename/binary git header lines must stay non-commentable meta in both Unified & Split views
  const newFileDiff = [
    'diff --git a/src/probe.py b/src/probe.py',
    'new file mode 100644',
    'index 0000000..86da10b',
    '--- /dev/null',
    '+++ b/src/probe.py',
    '@@ -0,0 +1,2 @@',
    '+def greet(name):',
    '+    return name',
  ];
  const newAnn = cdrAnnotateUnifiedLines(newFileDiff);
  for (let idx = 0; idx <= 4; idx += 1) {
    assert.equal(newAnn[idx].kind, 'meta');
    assert.equal(newAnn[idx].commentable, false);
    assert.equal(cdrIsDiffPlumbingHeader(newAnn[idx].raw), true);
  }
  assert.equal(cdrIsDiffPlumbingHeader('rename from old.py'), false);
  assert.equal(cdrIsDiffPlumbingHeader('Binary files a/x.png and b/x.png differ'), false);
  const splitRows = cdhParseSplitRows(newFileDiff);
  assert.equal(splitRows.some(r => r.type === 'pair' && /new file mode/.test(r.leftText || r.rightText || '')), false);
  assert.equal(splitRows.filter(r => r.type === 'pair').length, 2);

  const reviewPrompt = cdrFormatReviewPrompt([
    { path: 'src/app.js', line: 11, side: 'old', snippet: 'const oldVal = true;', body: 'Keep fallback behavior.' },
    { path: 'src/app.js', line: 12, side: 'new', snippet: 'const extra = 2;', body: 'Rename to retryLimit.' },
    { path: 'src/util.js', line: 4, side: 'new', snippet: 'return null;', body: 'Throw explicit error.' },
  ]);
  assert.match(reviewPrompt, /### `src\/app\.js`/);
  assert.match(reviewPrompt, /\*\*L11 \(removed line\)\*\*: Keep fallback behavior\./);
  assert.match(reviewPrompt, /\*\*L12\*\*: Rename to retryLimit\./);
  assert.match(reviewPrompt, /### `src\/util\.js`/);

  const verifierPrompt = cdrFormatVerifierPrompt({
    verdict: 'fail',
    summary: 'Found one race condition.',
    findings: ['Missing lock around state transition', 'Unhandled null workspace_id'],
  });
  assert.match(verifierPrompt, /verdict \*\*FAIL\*\*/);
  assert.match(verifierPrompt, /1\. Missing lock around state transition/);
  assert.match(verifierPrompt, /2\. Unhandled null workspace_id/);

  const issuePrompt = cdrFormatIssuePrompt({
    number: 88,
    title: 'Support dark mode toggle',
    repo: 'acme/demo-repo',
    url: 'https://github.com/acme/demo-repo/issues/88',
    labels: ['ui', 'enhancement'],
    body: 'Users want a persistent theme switch.',
  });
  assert.match(issuePrompt, /Issue #88: Support dark mode toggle/);
  assert.match(issuePrompt, /Closes #88/);

  // Direct session delivery
  const sent = [];
  const res1 = await cdrDeliverPrompt(async txt => { sent.push(txt); return { ok: true }; }, reviewPrompt, INBOX_TEXT.en);
  assert.equal(res1.delivered, 'session');
  assert.equal(sent.length, 1);
  assert.equal(sent[0], reviewPrompt);

  // Clean error propagation on real session failure
  await assert.rejects(
    () => cdrDeliverPrompt(async () => ({ ok: false, error: { message: 'session busy' } }), 'hi', INBOX_TEXT.en),
    /session busy/,
  );
});

test('v2.1 P0-2: GitHub & GitLab issues.list, PR filtering, SSRF guards, getWorkspaceIssue & local fallback', async () => {
  const repoGh = makeTempGitRepo('https://github.com/acme/demo-repo.git');
  const repoGl = makeTempGitRepo('https://gitlab.com/acme/sub/gl-repo.git');
  const repoLocal = makeTempGitRepo(null);
  const { store, cleanup } = makeTempStore();
  try {
    const wsGh = { workspace_id: 'ws-gh', host_id: 'h1', name: 'gh', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: repoGh, remote_root: repoGh };
    const wsGl = { workspace_id: 'ws-gl', host_id: 'h1', name: 'gl', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: repoGl, remote_root: repoGl };
    const wsLocal = { workspace_id: 'ws-loc', host_id: 'h1', name: 'loc', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: repoLocal, remote_root: repoLocal };
    const wsMap = new Map([['ws-gh', wsGh], ['ws-gl', wsGl], ['ws-loc', wsLocal]]);
    const workspaces = { get: (_p, id) => wsMap.get(id) };
    const git = { for: anchor => makeLocalGitService(anchor) };
    const credProvider = { resolve: async ref => (ref === 'AGENT_STUDIO_GIT_TOKEN' ? { value: 'tok-secret-123' } : null) };

    // 1. GitHub list filters out pull_request items and respects search query
    let seenAuth = '';
    const ghFetch = async (url, init) => {
      seenAuth = init?.headers?.Authorization ?? '';
      if (url.includes('/issues/12/comments')) {
        return new Response(JSON.stringify([{ user: { login: 'alice' }, body: 'Reproduced on Linux' }]), { status: 200 });
      }
      if (url.includes('/issues/12')) {
        return new Response(JSON.stringify({
          number: 12, title: 'Fix crash on startup', state: 'open', html_url: 'https://github.com/acme/demo-repo/issues/12',
          user: { login: 'bob' }, labels: [{ name: 'bug' }], comments: 1, body: 'Stack trace here',
        }), { status: 200 });
      }
      return new Response(JSON.stringify([
        { number: 12, title: 'Fix crash on startup', state: 'open', html_url: 'https://github.com/acme/demo-repo/issues/12', user: { login: 'bob' }, labels: [{ name: 'bug' }], body: 'Stack trace' },
        { number: 13, title: 'Open PR should be hidden', state: 'open', pull_request: { url: 'https://api.github.com/repos/acme/demo-repo/pulls/13' } },
        { number: 14, title: 'Add dark mode', state: 'open', html_url: 'https://github.com/acme/demo-repo/issues/14', user: { login: 'carol' }, labels: [{ name: 'ui' }], body: 'Theme switch' },
      ]), { status: 200 });
    };

    const ghList = await listWorkspaceIssues(OWNER, { workspace_id: 'ws-gh', state: 'open' }, {
      workspaces, profiles: null, git, store, getCredentialProvider: () => credProvider, fetchImpl: ghFetch,
    });
    assert.equal(ghList.provider, 'github');
    assert.equal(ghList.repo, 'acme/demo-repo');
    assert.equal(ghList.token_configured, true);
    assert.equal(seenAuth, 'Bearer tok-secret-123');
    assert.deepEqual(ghList.issues.map(i => i.number), [12, 14]);

    const filtered = await listWorkspaceIssues(OWNER, { workspace_id: 'ws-gh', query: 'bug' }, {
      workspaces, profiles: null, git, store, getCredentialProvider: () => credProvider, fetchImpl: ghFetch,
    });
    assert.deepEqual(filtered.issues.map(i => i.number), [12]);

    const detail = await getWorkspaceIssue(OWNER, { workspace_id: 'ws-gh', issue_number: 12 }, {
      workspaces, profiles: null, git, getCredentialProvider: () => credProvider, fetchImpl: ghFetch,
    });
    assert.equal(detail.issue.number, 12);
    assert.equal(detail.comments.length, 1);
    assert.equal(detail.comments[0].author, 'alice');

    // 2. GitLab list + encoded namespace + PRIVATE-TOKEN
    let glUrl = '', glToken = '';
    const glFetch = async (url, init) => {
      glUrl = url;
      glToken = init?.headers?.['PRIVATE-TOKEN'] ?? '';
      return new Response(JSON.stringify([
        { iid: 5, title: 'GitLab issue', state: 'opened', web_url: 'https://gitlab.com/acme/sub/gl-repo/-/issues/5', author: { username: 'dev' }, labels: ['backend'], description: 'Details' },
      ]), { status: 200 });
    };
    const glList = await listWorkspaceIssues(OWNER, { workspace_id: 'ws-gl' }, {
      workspaces, profiles: null, git, store, getCredentialProvider: () => credProvider, fetchImpl: glFetch,
    });
    assert.equal(glList.provider, 'gitlab');
    assert.match(glUrl, /projects\/acme%2Fsub%2Fgl-repo\/issues/);
    assert.equal(glToken, 'tok-secret-123');
    assert.equal(glList.issues[0].number, 5);

    // 3. SSRF guard blocks private/loopback/HTTP forge api_base
    const badProfiles = {
      assignedForExecution: () => ({ content: { forge: { hosts: { 'github.com': { api_base: 'https://127.0.0.1:8443' } } } } }),
    };
    await assert.rejects(
      () => listWorkspaceIssues(OWNER, { workspace_id: 'ws-gh' }, {
        workspaces, profiles: badProfiles, git, store, getCredentialProvider: () => null, fetchImpl: ghFetch,
      }),
      err => err?.code === 'forge-egress-denied',
    );

    // 4. Local-only workspace returns clean no-forge-remote state + preserves manual linked_issue
    linkWorkspaceIssue(store, 'ws-loc', { number: 99, title: 'Manual task' });
    const locRes = await listWorkspaceIssues(OWNER, { workspace_id: 'ws-loc' }, {
      workspaces, profiles: null, git, store, getCredentialProvider: () => null, fetchImpl: ghFetch,
    });
    assert.equal(locRes.remote_error, 'no-forge-remote');
    assert.equal(locRes.linked_issue?.number, 99);
  } finally {
    cleanup();
    rmSync(repoGh, { recursive: true, force: true });
    rmSync(repoGl, { recursive: true, force: true });
    rmSync(repoLocal, { recursive: true, force: true });
  }
});

test('v2.1 P0-2: issues.link -> pr.draft auto Closes #N, and issues.start_worktree end-to-end with handoff & setup hook', async () => {
  const repoDir = makeTempGitRepo('https://github.com/acme/demo-repo.git');
  const { store, cleanup } = makeTempStore();
  try {
    const sourceWs = {
      workspace_id: 'ws-src', host_id: 'h1', name: 'demo', kind: 'host',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      anchor_path: repoDir, remote_root: repoDir,
    };
    const wtDir = mkdtempSync(join(tmpdir(), 'as-v21-wt-'));
    gitExec(wtDir, ['init', '-b', 'fix/issue-77-login-timeout']);
    writeFileSync(join(wtDir, 'README.md'), '# Demo\n', 'utf8');
    gitExec(wtDir, ['add', 'README.md']);
    gitExec(wtDir, ['commit', '-m', 'chore: init']);
    gitExec(wtDir, ['remote', 'add', 'origin', 'https://github.com/acme/demo-repo.git']);

    // Configure an inherited run_on_worktree setup hook on sourceWs
    saveWorkspaceScript(store, 'ws-src', { id: 'setup', name: 'Setup deps', command: 'echo ready', run_on_worktree: true });

    const createdWs = {
      workspace_id: 'ws-wt-77', host_id: 'h1', name: 'demo-issue-77', kind: 'host',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      anchor_path: wtDir, remote_root: wtDir,
      worktree: { branch: 'fix/issue-77-login-timeout', parent_repo_root: repoDir, upstream_url: 'https://github.com/acme/demo-repo.git' },
    };

    const wsById = new Map([['ws-src', sourceWs]]);
    let createPayload = null;
    const workspaces = {
      get: (_p, id) => wsById.get(id),
      list: () => [...wsById.values()],
      create: async (_p, payload) => {
        createPayload = payload;
        wsById.set(createdWs.workspace_id, createdWs);
        return createdWs;
      },
    };
    const startedHooks = [];
    const fakeScriptRunner = {
      start: (_entry, opts) => { startedHooks.push(opts); return { run_id: `sr-${startedHooks.length}`, name: opts.name, state: 'running' }; },
    };
    const fakeRouter = {
      serving: () => ({ subprocess: { spawn: () => ({}) }, root: wtDir }),
    };

    assert.equal(buildIssueBranchName({ number: 77, title: 'Login timeout on retry!', labels: ['bug'] }), 'fix/issue-77-login-timeout-on-retry');
    assert.equal(buildIssueBranchName({ number: 8, title: 'Add Issues tab', labels: ['feature'] }), 'feat/issue-8-add-issues-tab');

    // Run via studio-ux-rpc dispatcher
    assert.ok(STUDIO_UX_RPC_METHODS.has('issues.list'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('issues.get'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('issues.link'));
    assert.ok(STUDIO_UX_RPC_METHODS.has('issues.start_worktree'));

    const res = await dispatchStudioUxRpc('issues.start_worktree', {
      workspace_id: 'ws-src',
      issue_number: 77,
      issue: {
        number: 77,
        title: 'Login timeout on retry',
        labels: ['bug'],
        url: 'https://github.com/acme/demo-repo/issues/77',
        repo: 'acme/demo-repo',
        body: 'Request hangs after 5 seconds.',
      },
    }, undefined, OWNER, { workspaces, store, router: fakeRouter, scriptRunner: fakeScriptRunner });

    assert.equal(createPayload.worktree.branch, 'fix/issue-77-login-timeout-on-retry');
    assert.equal(res.workspace.workspace_id, 'ws-wt-77');
    assert.equal(res.linked_issue.number, 77);
    assert.equal(res.setup_runs.length, 1);
    assert.equal(startedHooks.length, 1);
    assert.equal(startedHooks[0].trigger, 'worktree_setup');

    // Verify one-shot Issue handoff context is saved & consumed atomically
    const handoff = consumeWorkspaceHandoff(store, 'ws-wt-77');
    assert.match(handoff, /Issue #77: Login timeout on retry/);
    assert.match(handoff, /Request hangs after 5 seconds\./);
    assert.match(handoff, /Closes #77/);
    assert.equal(consumeWorkspaceHandoff(store, 'ws-wt-77'), null);

    // Verify pr.draft automatically includes `Closes #77` from linked issue
    const gitSvc = makeLocalGitService(wtDir);
    const draft = await draftPullRequest(gitSvc, { ws: createdWs, store });
    assert.match(draft.body, /Closes #77/);
    assert.equal(draft.linked_issue?.number, 77);

    // Verify unlink removes `Closes #77`
    const unlinked = handleLinkWorkspaceIssue(OWNER, { workspace_id: 'ws-wt-77', unlink: true }, { workspaces, store });
    assert.equal(unlinked.linked_issue, null);
    assert.equal(getWorkspaceLinkedIssue(store, 'ws-wt-77'), null);
    const draftAfterUnlink = await draftPullRequest(gitSvc, { ws: createdWs, store });
    assert.doesNotMatch(draftAfterUnlink.body, /Closes #77/);

    rmSync(wtDir, { recursive: true, force: true });
  } finally {
    cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('v2.1 UI copy parity and 5-asset ESM bundle integrity', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.en).sort(), Object.keys(INBOX_TEXT.zh).sort());
  const routes = new Map();
  installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => ({ ok: true }) });
  assert.equal(routes.size, 5);
  let wsBundle = '';
  routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET' }, { setHeader() {}, end(buf) { wsBundle = buf.toString('utf8'); } });
  for (const token of [
    'cdrAnnotateUnifiedLines',
    'cdrFormatReviewPrompt',
    'cdrFormatVerifierPrompt',
    'createCockpitIssuesDrawer',
    'cockpit-pr-subtab-issues',
    'verifier-send-to-agent',
    'diff-review-send',
  ]) {
    assert.ok(wsBundle.includes(token), `expected ${token} in workspaces-tab.mjs`);
  }
});
