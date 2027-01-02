import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { dispatchFleetBroadcastRpc } from './fleet-broadcast.mjs';
import { collectTaskRunsAndArtifacts } from './task-autonomy-helpers.mjs';
import { listAuditEvents } from './ops-audit-rpc.mjs';
import { dispatchGitAdvancedRpc } from './git-advanced-rpc.mjs';
import { submitPrReview } from './pr-review-submit.mjs';
import { cdsComputeWordDiff, cdsLangForPath, cdsPairUnifiedWordDiffs, cdsTokenizeLine } from '../client/cockpit-diff-syntax.mjs';
import { ksHandleGlobalKey } from '../client/keyboard-shortcuts.mjs';
import { gspComputeGraphLanes } from '../client/git-stash-panel.mjs';

const execFileP = promisify(execFile);

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-aa1-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  return { dir, store, cleanup: () => { try { store.close(); } catch (err) { console.warn('cleanup close:', err?.message ?? err); } rmSync(dir, { recursive: true, force: true }); } };
}

function makeLocalGitService(root) {
  return new GitService({
    root,
    run: async (argv, { cwd, env }) => {
      try {
        const { stdout, stderr } = await execFileP(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
        return { exitCode: 0, stdout, stderr, truncated: false };
      } catch (err) {
        return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message, truncated: false };
      }
    },
  });
}

test('AA1-0: fleet.broadcast.start fixes worktree isolation, multiline prompts, secret scrubbing, op_id conflict, backend guard & rollback', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const ws1 = { workspace_id: 'ws_1', name: 'A'.repeat(95), host_id: 'h_1', kind: 'host', state: 'ready', remote_root: '/srv/repo', connection: { state: 'connected' } };
    const createdArgs = [];
    const removedIds = [];
    let shouldFailDispatch = false;
    let seq = 0;

    const deps = {
      store,
      workspaces: {
        get: (_p, id) => {
          if (id === 'ws_1') return ws1;
          throw new Error(`unknown ${id}`);
        },
        create: async (_p, opts) => {
          createdArgs.push(opts);
          return { ...ws1, workspace_id: `ws_wt_${++seq}`, name: opts.name, anchor_path: '/tmp/wt' };
        },
        remove: async (_p, id) => { removedIds.push(id); },
      },
      hosts: { get: () => ({ host_id: 'h_1', name: 'prod-1' }) },
      coordinator: {
        dispatchAgentRun: async (_p, opts) => {
          if (shouldFailDispatch) throw new Error('boom Bearer supersecret12345');
          return { run_id: `run_${++seq}`, environment_id: opts.environment_id, state: 'running' };
        },
        list: () => [],
      },
    };

    // Reject unsupported backend 'dsh'
    await assert.rejects(
      () => dispatchFleetBroadcastRpc('fleet.broadcast.start', { prompt: 'hello', workspace_ids: ['ws_1'], backend: 'dsh' }, null, 'owner', deps),
      err => err.code === 'invalid-input',
    );

    // Multiline prompt + isolate_worktree + secret scrubbing + op_id
    const res = await dispatchFleetBroadcastRpc('fleet.broadcast.start', {
      op_id: 'op-aa1-1',
      prompt: 'Line 1: check config\nLine 2: ignore Bearer topsecretvalue999',
      workspace_ids: ['ws_1'],
      backend: 'codex',
      isolate_worktree: true,
    }, null, 'owner', deps);

    assert.equal(createdArgs.length, 1);
    assert.equal(createdArgs[0].root, '/srv/repo');
    assert.equal(createdArgs[0].worktree.parent_workspace_id, 'ws_1');
    assert.equal('source_workspace_id' in createdArgs[0].worktree, false);
    assert.ok(createdArgs[0].name.length <= 100);
    assert.ok(!res.prompt.includes('topsecretvalue999'), 'persisted broadcast prompt must scrub secrets');
    // Since coordinator.list() returns [] (evicted) and no journal, state must NOT stay stuck in 'running'
    assert.equal(res.targets[0].state, 'unknown');
    assert.equal(res.status, 'failed');

    // Same op_id with mismatched prompt throws idempotency-key-conflict
    await assert.rejects(
      () => dispatchFleetBroadcastRpc('fleet.broadcast.start', {
        op_id: 'op-aa1-1', prompt: 'different prompt', workspace_ids: ['ws_1'], backend: 'codex', isolate_worktree: true,
      }, null, 'owner', deps),
      err => err.code === 'idempotency-key-conflict',
    );

    // Dispatch failure rolls back newly created worktree and scrubs error message
    shouldFailDispatch = true;
    const failed = await dispatchFleetBroadcastRpc('fleet.broadcast.start', {
      prompt: 'second broadcast', workspace_ids: ['ws_1'], backend: 'claude-code', isolate_worktree: true,
    }, null, 'owner', deps);
    assert.equal(removedIds.length, 1);
    assert.equal(failed.status, 'failed');
    assert.ok(!failed.targets[0].error.includes('supersecret12345'));
  } finally {
    cleanup();
  }
});

test('AA1-0: collectTaskRunsAndArtifacts reads workflow stage remote_run_id and ops-audit redacts Basic/AKIA + paginates ties', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const out = collectTaskRunsAndArtifacts('owner', { task_id: 't1', workflow_run_id: 'wfr_1' }, {
      workflowEngine: {
        getRun: () => ({
          stages: [{ stage_id: 'verify', remote_run_id: 'run_ver_1', tasks: { sub1: { remote_run_id: 'run_sub_2' } } }],
          artifacts: {},
        }),
      },
      coordinator: {
        list: () => [
          { run_id: 'run_ver_1', backend: 'codex', state: 'completed' },
          { run_id: 'run_sub_2', backend: 'claude-code', state: 'running' },
        ],
      },
    });
    assert.deepEqual(out.runs.map(r => r.run_id).sort(), ['run_sub_2', 'run_ver_1']);

    // Same-millisecond audit pagination + extended secret redaction
    const ts = '2027-01-02T12:00:00.000Z';
    store.db.prepare('INSERT INTO audit_events(event_id,principal_id,action,resource_id,outcome,details_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('ev_3', 'owner', 'test.op', 'r3', 'ok', JSON.stringify({ note: 'Basic dXNlcjpwYXNzMTIz and AKIAIOSFODNN7EXAMPLE' }), ts);
    store.db.prepare('INSERT INTO audit_events(event_id,principal_id,action,resource_id,outcome,details_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('ev_2', 'owner', 'test.op', 'r2', 'ok', '{}', ts);
    store.db.prepare('INSERT INTO audit_events(event_id,principal_id,action,resource_id,outcome,details_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('ev_1', 'owner', 'test.op', 'r1', 'ok', '{}', ts);

    const p1 = listAuditEvents('owner', { limit: 1 }, { store });
    assert.equal(p1.events[0].event_id, 'ev_3');
    assert.ok(!p1.events[0].details.note.includes('dXNlcjpwYXNzMTIz'));
    assert.ok(!p1.events[0].details.note.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.equal(p1.next_before_event_id, 'ev_3');

    const p2 = listAuditEvents('owner', { limit: 2, before_created_at: p1.next_before_created_at, before_event_id: p1.next_before_event_id }, { store });
    assert.deepEqual(p2.events.map(e => e.event_id), ['ev_2', 'ev_1']);
  } finally {
    cleanup();
  }
});

test('AA1-A/D: git-advanced-rpc runs real git graph, stash push/list/pop/drop, cherry-pick, revert, branch.delete & file.search', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'as-aa1-git-'));
  const { store, cleanup } = makeTempStore();
  try {
    const runGit = (...args) => execFileP('git', args, { cwd: repoDir });
    await runGit('init', '-q', '-b', 'main');
    await runGit('config', 'user.name', 'Test User');
    await runGit('config', 'user.email', 'test@example.com');
    writeFileSync(join(repoDir, 'app.js'), 'export function greet() { return "hello"; }\n');
    await runGit('add', '.');
    await runGit('commit', '-qm', 'initial commit');

    // Create feature branch with commit to cherry-pick later
    await runGit('checkout', '-qb', 'feat/demo');
    writeFileSync(join(repoDir, 'secret.txt'), 'note: Bearer supersecrettoken999\nneedle_match = 42\n');
    await runGit('add', '.');
    await runGit('commit', '-qm', 'add feature file');
    const featHash = (await runGit('rev-parse', 'HEAD')).stdout.trim();
    await runGit('checkout', '-q', 'main');

    const gitSvc = makeLocalGitService(repoDir);
    const deps = {
      store,
      workspaces: { get: () => ({ workspace_id: 'ws_g1', anchor_path: repoDir, state: 'ready', connection: { state: 'connected' } }) },
      git: { for: () => gitSvc },
    };

    // 1. git.graph returns both branches & topo entries
    const graph = await dispatchGitAdvancedRpc('git.graph', { workspace_id: 'ws_g1', count: 20 }, null, 'owner', deps);
    assert.equal(graph.isRepo, true);
    assert.ok(graph.entries.length >= 2);
    const lanes = gspComputeGraphLanes(graph.entries);
    assert.equal(lanes.length, graph.entries.length);

    // 2. git.stash push -> list -> pop
    writeFileSync(join(repoDir, 'app.js'), 'export function greet() { return "stashed"; }\n');
    const pushed = await dispatchGitAdvancedRpc('git.stash.push', { workspace_id: 'ws_g1', message: 'wip tweak' }, null, 'owner', deps);
    assert.equal(pushed.stashes.length, 1);
    assert.equal(pushed.stashes[0].ref, 'stash@{0}');
    const popped = await dispatchGitAdvancedRpc('git.stash.pop', { workspace_id: 'ws_g1', ref: 'stash@{0}' }, null, 'owner', deps);
    assert.equal(popped.stashes.length, 0);
    await runGit('checkout', '--', 'app.js');

    // 3. git.cherry_pick + git.revert
    await dispatchGitAdvancedRpc('git.cherry_pick', { workspace_id: 'ws_g1', hash: featHash }, null, 'owner', deps);
    const search = await dispatchGitAdvancedRpc('file.search', { workspace_id: 'ws_g1', query: 'Bearer', mode: 'both' }, null, 'owner', deps);
    assert.ok(search.matches.length >= 1);
    assert.ok(!search.matches[0].text.includes('supersecrettoken999'), 'file.search must scrub secrets');

    const pickedHead = (await runGit('rev-parse', 'HEAD')).stdout.trim();
    await dispatchGitAdvancedRpc('git.revert', { workspace_id: 'ws_g1', hash: pickedHead }, null, 'owner', deps);

    // 4. git.branch.delete refuses current branch and deletes merged/force branch
    await assert.rejects(
      () => dispatchGitAdvancedRpc('git.branch.delete', { workspace_id: 'ws_g1', branch: 'main' }, null, 'owner', deps),
      err => err.code === 'invalid-state',
    );
    const del = await dispatchGitAdvancedRpc('git.branch.delete', { workspace_id: 'ws_g1', branch: 'feat/demo', force: true, confirm: true }, null, 'owner', deps);
    assert.equal(del.deleted, true);
  } finally {
    cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AA1-B: submitPrReview pins expected_head_sha on APPROVE and posts inline range comments to GitHub REST', async () => {
  const posted = [];
  const fakeFetch = async (url, opts) => {
    posted.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 901, html_url: 'https://github.com/acme/repo/pull/7#pullrequestreview-901' }) };
  };
  const deps = {
    prReactions: { get: () => ({ binding_id: 'pb_1', provider: 'github', host: 'github.com', repo: 'acme/repo', pr_number: 7, last_head_sha: 'abcdef1234567890' }) },
    getCredentialProvider: () => ({ resolve: async () => 'ghp_testtoken1234567890' }),
    fetchImpl: fakeFetch,
  };

  await assert.rejects(
    () => submitPrReview('owner', { binding_id: 'pb_1', event: 'APPROVE' }, deps),
    err => err.code === 'expected-head-sha-required',
  );
  await assert.rejects(
    () => submitPrReview('owner', { binding_id: 'pb_1', event: 'APPROVE', expected_head_sha: 'deadbeef' }, deps),
    err => err.code === 'head-sha-mismatch',
  );

  const res = await submitPrReview('owner', {
    binding_id: 'pb_1',
    event: 'REQUEST_CHANGES',
    expected_head_sha: 'abcdef1234567890',
    body: 'Please address two items.',
    comments: [
      { path: 'src/a.mjs', line: 10, end_line: 14, side: 'new', body: 'Handle null case' },
      { path: 'README.md', body: 'Update docs' },
    ],
  }, deps);

  assert.equal(res.review_id, '901');
  assert.equal(res.comments_count, 2);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.comments[0].start_line, 10);
  assert.equal(posted[0].body.comments[0].line, 14);
  assert.ok(posted[0].body.body.includes('README.md'));
});

test('AA1-B/C: desktop syntax highlighter, intra-line word diff & global keyboard shortcuts', () => {
  assert.equal(cdsLangForPath('src/App.tsx'), 'js');
  assert.equal(cdsLangForPath('main.rs'), 'rs');
  const tokens = cdsTokenizeLine('const total = compute(42); // sum', 'js');
  assert.ok(tokens.some(t => t.kind === 'kw' && t.text === 'const'));
  assert.ok(tokens.some(t => t.kind === 'fn' && t.text === 'compute'));
  assert.ok(tokens.some(t => t.kind === 'num' && t.text === '42'));
  assert.ok(tokens.some(t => t.kind === 'cmt'));

  const wd = cdsComputeWordDiff('const retryLimit = 3;', 'const retryLimit = 5;');
  assert.ok(wd.oldSegs.some(s => s.changed && s.text === '3'));
  assert.ok(wd.newSegs.some(s => s.changed && s.text === '5'));

  const paired = cdsPairUnifiedWordDiffs([
    { idx: 0, kind: 'del', snippet: 'const x = 1;' },
    { idx: 1, kind: 'add', snippet: 'const x = 2;' },
  ]);
  assert.equal(paired.size, 2);

  const calls = [];
  const handlers = {
    openWorkbenchSection: s => calls.push(`wb:${s}`),
    openInbox: () => calls.push('inbox'),
    openTab: (tab, intent) => calls.push(`tab:${tab}:${intent?.view ?? ''}`),
  };
  let help = false;
  const mkEv = overrides => ({ defaultPrevented: false, preventDefault() {}, stopPropagation() {}, target: { tagName: 'DIV' }, ...overrides });
  assert.equal(ksHandleGlobalKey(mkEv({ metaKey: true, key: 'j' }), handlers, {}), true);
  assert.equal(ksHandleGlobalKey(mkEv({ ctrlKey: true, shiftKey: true, key: 'D' }), handlers, {}), true);
  assert.equal(ksHandleGlobalKey(mkEv({ altKey: true, key: '2' }), handlers, {}), true);
  assert.equal(ksHandleGlobalKey(mkEv({ key: '?' }), handlers, { setHelpOpen: fn => { help = fn(help); } }), true);
  assert.equal(help, true);
  // Ignore '?' inside input fields
  assert.equal(ksHandleGlobalKey(mkEv({ key: '?', target: { tagName: 'INPUT' } }), handlers, { setHelpOpen: () => { help = false; } }), false);
  assert.deepEqual(calls, ['wb:terminal', 'wb:diff', 'tab:workspaces:']);
});
