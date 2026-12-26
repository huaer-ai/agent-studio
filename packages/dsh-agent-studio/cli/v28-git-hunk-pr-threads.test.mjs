// Regression & E2E tests for v2.8 P1-2: Git Hunk Stage/Unstage/Revert, Commit History Diff & PR Review Threads.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../git/git-service.mjs';
import { parseUnifiedHunks, buildSingleHunkPatch } from '../git/hunk-ops.mjs';
import { listPrReviewThreads, replyToPrReviewThread, setPrReviewThreadResolved } from './pr-threads.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { cdrAnnotateUnifiedLines } from '../client/cockpit-diff-review.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeLocalGitEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v28-git-'));
  const g = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  g(['init', '-b', 'main']);
  g(['config', 'user.email', 'test@agent-studio.local']);
  g(['config', 'user.name', 'Agent Studio']);
  const baseLines = Array.from({ length: 24 }, (_, i) => `line-${i + 1}`);
  writeFileSync(join(dir, 'app.txt'), `${baseLines.join('\n')}\n`);
  g(['add', 'app.txt']);
  g(['commit', '-m', 'chore: initial baseline']);

  const run = (argv, opts = {}) => new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd ?? dir, env: { ...process.env, ...(opts.env ?? {}) } });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('close', code => resolve({ exitCode: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), truncated: false }));
  });
  const subprocess = {
    spawn({ argv, cwd, env, stdio }) {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: cwd ?? dir,
        env: { ...process.env, ...(env ?? {}) },
        stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      const out = [], err = [];
      child.stdout.on('data', d => out.push(d));
      child.stderr.on('data', d => err.push(d));
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done: new Promise(resolve => child.on('close', code => resolve({ exitCode: code ?? -1 }))),
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8') }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8') }) },
        },
      };
    },
  };
  const gitSvc = new GitService({ run, root: dir });
  return { dir, g, gitSvc, subprocess, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('v2.8 Git hunk stage, unstage, and confirmed revert on real multi-hunk repo', async () => {
  for (const m of ['git.hunk.apply', 'git.commits', 'git.commit.show', 'pr.threads', 'pr.thread.reply', 'pr.thread.resolve']) {
    assert.equal(isStudioUxRpc(m), true, `expected ${m} registered`);
  }
  const env = makeLocalGitEnv();
  try {
    // Modify line 2 (hunk 0) and line 22 (hunk 1) so Git produces 2 distinct hunks.
    const edited = readFileSync(join(env.dir, 'app.txt'), 'utf8')
      .replace('line-2\n', 'line-2-HUNK0\n')
      .replace('line-22\n', 'line-22-HUNK1\n');
    writeFileSync(join(env.dir, 'app.txt'), edited);

    const rawDiff = env.g(['diff', '--', 'app.txt']);
    const parsed = parseUnifiedHunks(rawDiff);
    assert.equal(parsed.hunks.length, 2);
    assert.ok(buildSingleHunkPatch(rawDiff, 0).includes('line-2-HUNK0'));
    assert.ok(!buildSingleHunkPatch(rawDiff, 0).includes('line-22-HUNK1'));

    const deps = {
      workspaces: { get: () => ({ workspace_id: 'ws-1', anchor_path: env.dir }) },
      router: { serving: () => ({ subprocess: env.subprocess, root: env.dir }) },
      git: { for: () => env.gitSvc },
    };

    // 1) Stage ONLY hunk 0 -> staged diff has HUNK0 only; unstaged diff has HUNK1 only!
    const stg = await dispatchStudioUxRpc('git.hunk.apply', { workspace_id: 'ws-1', path: 'app.txt', hunk_index: 0, action: 'stage' }, undefined, 'owner', deps);
    assert.equal(stg.applied, true);
    const cached1 = env.g(['diff', '--cached', '--', 'app.txt']);
    const unstaged1 = env.g(['diff', '--', 'app.txt']);
    assert.ok(cached1.includes('line-2-HUNK0') && !cached1.includes('line-22-HUNK1'));
    assert.ok(unstaged1.includes('line-22-HUNK1') && !unstaged1.includes('line-2-HUNK0'));

    // 2) Revert remaining unstaged hunk (now hunk 0 in unstaged diff) requires confirm: true!
    await assert.rejects(() => dispatchStudioUxRpc('git.hunk.apply', { workspace_id: 'ws-1', path: 'app.txt', hunk_index: 0, action: 'revert' }, undefined, 'owner', deps), { code: 'confirm-required' });
    await dispatchStudioUxRpc('git.hunk.apply', { workspace_id: 'ws-1', path: 'app.txt', hunk_index: 0, action: 'revert', confirm: true }, undefined, 'owner', deps);
    assert.equal(env.g(['diff', '--', 'app.txt']).trim(), '');
    assert.ok(readFileSync(join(env.dir, 'app.txt'), 'utf8').includes('line-2-HUNK0'));
    assert.ok(readFileSync(join(env.dir, 'app.txt'), 'utf8').includes('line-22\n'));

    // 3) Unstage hunk 0 back to unstaged cleanly.
    await dispatchStudioUxRpc('git.hunk.apply', { workspace_id: 'ws-1', path: 'app.txt', hunk_index: 0, action: 'unstage' }, undefined, 'owner', deps);
    assert.equal(env.g(['diff', '--cached', '--', 'app.txt']).trim(), '');
    assert.ok(env.g(['diff', '--', 'app.txt']).includes('line-2-HUNK0'));

    // 4) Commit & verify git.commits + git.commit.show
    env.g(['add', 'app.txt']);
    env.g(['commit', '-m', 'feat: update hunk 0']);
    const logRes = await dispatchStudioUxRpc('git.commits', { workspace_id: 'ws-1', limit: 10 }, undefined, 'owner', deps);
    assert.equal(logRes.commits.length, 2);
    assert.equal(logRes.commits[0].subject, 'feat: update hunk 0');
    assert.equal(logRes.commits[0].files_changed, 1);

    const showRes = await dispatchStudioUxRpc('git.commit.show', { workspace_id: 'ws-1', hash: logRes.commits[0].hash }, undefined, 'owner', deps);
    assert.equal(showRes.subject, 'feat: update hunk 0');
    assert.equal(showRes.files[0].path, 'app.txt');
    assert.ok(showRes.diff.includes('+line-2-HUNK0'));
    await assert.rejects(() => dispatchStudioUxRpc('git.commit.show', { workspace_id: 'ws-1', hash: 'not-a-sha!' }, undefined, 'owner', deps), { code: 'invalid-input' });
  } finally {
    env.cleanup();
  }
});

test('v2.8 PR Review Threads read, reply, resolve/reopen across GitHub GraphQL & GitLab REST + SSRF & host-scoping guard', async () => {
  const ghBinding = { binding_id: 'b-gh', environment_id: 'ws-gh', provider: 'github', host: 'github.com', repo: 'acme/app', pr_number: 42 };
  const glBinding = { binding_id: 'b-gl', environment_id: 'ws-gl', provider: 'gitlab', host: 'gitlab.example.com', repo: 'grp/sub/app', pr_number: 7 };
  const ssrfBinding = { binding_id: 'b-bad', environment_id: 'ws-gh', provider: 'github', host: '127.0.0.1', repo: 'acme/app', pr_number: 1 };
  const evilBinding = { binding_id: 'b-evil', environment_id: 'ws-gh', provider: 'github', host: 'attacker.example', repo: 'evil/repo', pr_number: 9 };
  const prReactions = {
    get: (_p, id) => (id === 'b-gh' ? ghBinding : id === 'b-gl' ? glBinding : id === 'b-evil' ? evilBinding : ssrfBinding),
  };
  const workspaces = {
    get: (_p, id) => (id === 'ws-gl' ? { workspace_id: 'ws-gl', host_id: 'h-gl' } : { workspace_id: 'ws-gh', host_id: 'h-gh' }),
  };
  const profiles = {
    assignedForExecution: (_p, hostId) => (hostId === 'h-gl'
      ? { content: { forge: { hosts: { 'gitlab.example.com': { token_ref: 'AGENT_STUDIO_GITLAB_CORP' } } } } }
      : null),
  };
  const creds = {
    resolve: async ref => (ref === 'AGENT_STUDIO_GIT_TOKEN'
      ? { value: 'tok-secret-123' }
      : ref === 'AGENT_STUDIO_GITLAB_CORP'
        ? { value: 'gl-corp-tok-999' }
        : null),
  };

  // Missing token -> graceful needs_token
  const noTok = await listPrReviewThreads('owner', { binding_id: 'b-gh' }, { prReactions, workspaces, profiles, getCredentialProvider: () => null });
  assert.equal(noTok.needs_token, true);
  assert.deepEqual(noTok.threads, []);

  // Unallowlisted attacker host MUST NEVER receive central AGENT_STUDIO_GIT_TOKEN (I10 P0-1)
  const evilRes = await listPrReviewThreads('owner', { binding_id: 'b-evil' }, {
    prReactions, workspaces, profiles, getCredentialProvider: () => creds,
    fetchImpl: () => { throw new Error('must never fetch unallowlisted host with central token'); },
  });
  assert.equal(evilRes.needs_token, true);

  // SSRF loopback blocked before fetch
  await assert.rejects(() => listPrReviewThreads('owner', { binding_id: 'b-bad' }, {
    prReactions, workspaces, profiles, getCredentialProvider: () => creds, fetchImpl: () => { throw new Error('must not fetch'); },
  }), { code: 'ssrf-blocked' });

  // GitHub GraphQL list -> reply -> resolve
  const ghCalls = [];
  const ghFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    ghCalls.push({ url, query: body.query, variables: body.variables });
    if (body.query.includes('reviewThreads')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    { id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'src/a.js', line: 12, comments: { nodes: [{ id: 'C1', author: { login: 'alice' }, body: 'Fix null check', createdAt: '2026-12-24T00:00:00Z', url: 'https://github.com/acme/app/pull/42#1' }] } },
                    { id: 'PRRT_2', isResolved: true, isOutdated: false, path: 'src/b.js', line: 5, comments: { nodes: [{ id: 'C2', author: { login: 'bob' }, body: 'LGTM', createdAt: '2026-12-24T00:00:00Z', url: '' }] } },
                  ],
                },
              },
            },
          },
        }),
      };
    }
    if (body.query.includes('addPullRequestReviewThreadReply')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: 'C3', author: { login: 'me' }, body: body.variables.body, createdAt: '2026-12-24T01:00:00Z' } } } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { resolveReviewThread: { thread: { id: body.variables.threadId, isResolved: true } } } }) };
  };
  const ghList = await listPrReviewThreads('owner', { binding_id: 'b-gh', include_resolved: false }, { prReactions, getCredentialProvider: () => creds, fetchImpl: ghFetch });
  assert.equal(ghList.total_count, 2);
  assert.equal(ghList.unresolved_count, 1);
  assert.equal(ghList.threads.length, 1);
  assert.equal(ghList.threads[0].id, 'PRRT_1');

  const rep = await replyToPrReviewThread('owner', { binding_id: 'b-gh', thread_id: 'PRRT_1', body: 'Fixed in latest commit' }, { prReactions, getCredentialProvider: () => creds, fetchImpl: ghFetch });
  assert.equal(rep.comment.body, 'Fixed in latest commit');
  const resv = await setPrReviewThreadResolved('owner', { binding_id: 'b-gh', thread_id: 'PRRT_1', resolved: true }, { prReactions, getCredentialProvider: () => creds, fetchImpl: ghFetch });
  assert.equal(resv.resolved, true);
  assert.equal(ghCalls.length, 3);

  // GitLab REST list -> reply -> resolve
  const glFetch = async (url, init) => {
    assert.ok(url.includes('grp%2Fsub%2Fapp'));
    if (init.method === 'GET') {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify([
          { id: 'disc-1', notes: [{ id: 10, system: false, resolvable: true, resolved: false, author: { username: 'carol' }, body: 'Check edge case', position: { new_path: 'lib/x.go', new_line: 33 } }] },
        ]),
      };
    }
    if (init.method === 'POST') return { ok: true, status: 201, text: async () => JSON.stringify({ id: 11, author: { username: 'me' }, body: 'Done' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'disc-1', resolved: true }) };
  };
  const glList = await listPrReviewThreads('owner', { binding_id: 'b-gl' }, { prReactions, workspaces, profiles, getCredentialProvider: () => creds, fetchImpl: glFetch });
  assert.equal(glList.threads[0].path, 'lib/x.go');
  assert.equal(glList.threads[0].line, 33);
  await replyToPrReviewThread('owner', { binding_id: 'b-gl', thread_id: 'disc-1', body: 'Done' }, { prReactions, workspaces, profiles, getCredentialProvider: () => creds, fetchImpl: glFetch });
  await setPrReviewThreadResolved('owner', { binding_id: 'b-gl', thread_id: 'disc-1', resolved: true }, { prReactions, workspaces, profiles, getCredentialProvider: () => creds, fetchImpl: glFetch });
});

test('v2.8 hunk indexing, EN/ZH copy symmetry & ESM asset compilation', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.zh).sort(), Object.keys(INBOX_TEXT.en).sort());
  const annotated = cdrAnnotateUnifiedLines(['@@ -1,2 +1,2 @@', '-a', '+b', '@@ -10,2 +10,2 @@', '-c', '+d']);
  assert.equal(annotated[0].hunkIndex, 0);
  assert.equal(annotated[3].hunkIndex, 1);

  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path); } },
    admit: () => ({ ok: true }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'as-v28-esm-'));
  try {
    let js = '';
    routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET' }, {
      setHeader() {},
      end(chunk) { js = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    });
    assert.ok(js.includes('cghRenderHunkControls'), 'Hunk controls bundled');
    assert.ok(js.includes('createCommitHistorySection'), 'Commit History bundled');
    assert.ok(js.includes('createPrThreadsPanel'), 'PR Threads panel bundled');
    const out = join(dir, 'workspaces-tab.mjs');
    writeFileSync(out, js, 'utf8');
    execFileSync(process.execPath, ['--check', out]);
  } finally {
    dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
