import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Store, ChannelState, EnvironmentState } from '../store.mjs';
import { AssistantTaskService } from './extensions-port.mjs';
import {
  dispatchTaskAutonomyRpc, installTaskAutonomyRunWatcher, loadTaskCollab,
  reconcilePrEventForTask, reconcileTaskAutonomy, scrubCollabText,
} from './task-autonomy.mjs';
import {
  hydrateWorktreeSharedCache, loadEffectiveWorktreeCache, saveWorktreeCache, deleteWorktreeCache,
} from './worktree-cache.mjs';
import { listAuditEvents } from './ops-audit-rpc.mjs';
import { isReadOnlyRpc, MUTATING_RPC_TOPIC } from './audit-hygiene.mjs';
import { rcParseDiffByFile, rcBuildJudgePrompt } from '../client/cockpit-race-compare.mjs';
import { buildPaletteCommands } from '../client/command-palette.mjs';

function makeLocalSubprocess() {
  return {
    spawn({ argv, cwd }) {
      const proc = spawn(argv[0], argv.slice(1), { cwd });
      let out = '';
      proc.stdout.on('data', d => { out += d.toString('utf8'); });
      const done = new Promise(resolve => proc.on('close', code => resolve({ exitCode: code ?? 0 })));
      return { done, collected: { stdout: { readFrom: () => ({ text: out }) } } };
    },
  };
}

test('Wave Y1 P0 fixes: subscribeAll watcher, single-object hub.publish, PR->Task sync & full secret scrubbing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wy1-autonomy-'));
  const store = new Store(dir);
  try {
    const tasks = new AssistantTaskService({ store });
    const principal = store.principal;
    const t = tasks.create(principal, { title: 'Implement OAuth refresh', status: 'in_progress', run_id: 'run-live-1', pr_binding_id: 'prb-42' }, { actor: 'owner' });

    // Real AgentRunCoordinator uses subscribeAll(listener(ev, view))
    let subFn = null;
    const coordinator = {
      subscribeAll: fn => { subFn = fn; return () => { subFn = null; }; },
      list: () => [{ run_id: 'run-live-1', session_id: 's-1', backend: 'codex', model: 'gpt-5', state: 'completed' }],
    };
    const runLineage = {
      decorateRun: r => ({ ...r, usage_summary: { cost_usd: 0.42 } }),
      decorateRuns: list => list.map(r => ({ ...r, usage_summary: { cost_usd: 0.42 } })),
      journal: {
        getRun: () => ({ run_id: 'run-live-1', session_id: 's-1', backend: 'codex', model: 'gpt-5', state: 'completed', usage_summary: { cost_usd: 0.42 } }),
        listHistory: () => [{ run_id: 'run-live-1', session_id: 's-1', backend: 'codex', model: 'gpt-5', state: 'completed', usage_summary: { cost_usd: 0.42 } }],
        readEvents: () => ({ events: [{ kind: 'assistant', data: { text: 'Finished OAuth using JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdef1234567890' } }] }),
      },
    };
    const published = [];
    const hub = { publish: payload => published.push(payload) };

    const unsub = installTaskAutonomyRunWatcher({ coordinator, assistantTasks: tasks, store, runLineage, principal, getHub: () => hub });
    assert.equal(typeof subFn, 'function', 'watcher must attach via coordinator.subscribeAll');

    subFn({ kind: 'exited', run_id: 'run-live-1', seq: 9 }, { run_id: 'run-live-1', state: 'completed' });
    const after = tasks.get(principal, t.task_id);
    assert.equal(after.status, 'waiting_human');
    assert.equal(published.length, 1);
    assert.equal(published[0].topic, 'assistant');
    assert.equal(published[0].action, 'task.review_ready');
    assert.equal(published[0].resource_id, t.task_id);

    const collab = loadTaskCollab(store, principal, t.task_id);
    assert.equal(collab.comments.length, 1);
    assert.match(collab.comments[0].body, /\$0\.420/, 'completion comment must include decorated cost');
    assert.doesNotMatch(collab.comments[0].body, /eyJhbGci/, 'JWT must be scrubbed');
    assert.match(collab.comments[0].body, /\[REDACTED\]/);

    // PR CI failure closed-loop sync posts deduplicated system comment + emits assistant SSE tick
    tasks.update(principal, t.task_id, { status: 'in_progress' }, { actor: 'owner' });
    const touched1 = reconcilePrEventForTask(principal, {
      type: 'ci_failed', binding_id: 'prb-42',
      binding: { binding_id: 'prb-42', pr_number: 445, ci_state: 'failed', head_sha: 'abc1234567', failed_checks: ['node-unit'] },
    }, { store, assistantTasks: tasks, getHub: () => hub });
    assert.equal(touched1, 1);
    assert.equal(tasks.get(principal, t.task_id).status, 'waiting_human');
    // Same head_sha & event category is deduplicated
    const touched2 = reconcilePrEventForTask(principal, {
      type: 'ci_failed', binding_id: 'prb-42',
      binding: { binding_id: 'prb-42', pr_number: 445, ci_state: 'failed', head_sha: 'abc1234567', failed_checks: ['node-unit'] },
    }, { store, assistantTasks: tasks, getHub: () => hub });
    assert.equal(touched2, 0);

    // Extra secret patterns scrubbed
    const scrubbed = scrubCollabText('AKIAIOSFODNN7EXAMPLE github_pat_1234567890abcdef123456 password=supersecretval');
    assert.doesNotMatch(scrubbed, /AKIAIOSFODNN7EXAMPLE|github_pat_|supersecretval/);

    // Reject dispatch on cancelled task BEFORE calling coordinator.dispatchAgentRun
    const cancelled = tasks.create(principal, { title: 'Cancelled work', status: 'todo' }, { actor: 'owner' });
    tasks.update(principal, cancelled.task_id, { status: 'cancelled' }, { actor: 'owner' });
    let dispatched = false;
    await assert.rejects(
      () => dispatchTaskAutonomyRpc('task.dispatch', { task_id: cancelled.task_id, workspace_id: 'ws-1', backend: 'codex' }, undefined, principal, {
        store, assistantTasks: tasks,
        workspaces: { get: () => ({ workspace_id: 'ws-1', name: 'w', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }) },
        coordinator: { dispatchAgentRun: async () => { dispatched = true; return { run_id: 'bad' }; }, list: () => [] },
        requireOwnerActor: () => {},
        resolveConsistentProjectId: () => null,
        enrichTasksWithLiveState: (_, l) => l,
      }),
      { code: 'invalid-state' },
    );
    assert.equal(dispatched, false, 'cancelled task must be rejected before invoking coordinator.dispatchAgentRun');
    unsub();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave Y1 P0 fixes: Approval History includes agent.control outcome=approve & audit-hygiene routes Wave X1 RPCs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wy1-audit-'));
  const store = new Store(dir);
  try {
    store.audit(store.principal, 'agent.control', 'run-abc', 'approve', { environment_id: 'ws-1', approval_id: 'ap-1', decision: 'allow' });
    const page = listAuditEvents(store.principal, { category: 'approvals', limit: 20 }, { store });
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].action, 'agent.control');
    assert.equal(page.events[0].outcome, 'approve');

    assert.equal(isReadOnlyRpc('session.chat.image'), true);
    assert.equal(MUTATING_RPC_TOPIC.get('task.dispatch'), 'assistant');
    assert.equal(MUTATING_RPC_TOPIC.get('task.comment.add'), 'assistant');
    assert.equal(MUTATING_RPC_TOPIC.get('task.subtask.mutate'), 'assistant');
    assert.equal(MUTATING_RPC_TOPIC.get('workspace.cache.set'), 'workspace');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave Y1 P0 fixes: worktree cache blocks dst symlink escape, honors explicit empty override & hydrates sandbox on host daemon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-wy1-cache-'));
  const store = new Store(dir);
  try {
    const parentRoot = join(dir, 'parent');
    const childRoot = join(dir, 'child');
    const outsideDir = join(dir, 'outside-secret');
    mkdirSync(join(parentRoot, 'apps', 'dep'), { recursive: true });
    writeFileSync(join(parentRoot, 'apps', 'dep', 'ok.txt'), 'safe');
    mkdirSync(childRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    // Malicious symlink inside child repo pointing outside childRoot!
    symlinkSync(outsideDir, join(childRoot, 'apps'));

    saveWorktreeCache(store, 'ws-p', { paths: ['apps/dep'], strategy: 'reflink' });
    const childWs = {
      workspace_id: 'ws-c', anchor_path: '/a/c', remote_root: childRoot, kind: 'host',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      worktree: { branch: 'feat/esc', parent_repo_root: parentRoot },
    };
    const workspaces = {
      list: () => [
        { workspace_id: 'ws-p', host_id: 'h1', remote_root: parentRoot, worktree: null },
        childWs,
      ],
    };
    const router = { serving: () => ({ root: childRoot, subprocess: makeLocalSubprocess() }) };

    const res = await hydrateWorktreeSharedCache(store.principal, childWs, { store, workspaces, router });
    assert.equal(res.hydrated.length, 0, 'symlinked destination parent dir must be blocked');
    assert.equal(existsSync(join(outsideDir, 'dep')), false, 'must NEVER copy files outside childRoot via symlink');

    // Explicit empty override on child disables parent inheritance
    saveWorktreeCache(store, 'ws-c', { paths: [], strategy: 'reflink' });
    const eff = loadEffectiveWorktreeCache(store, childWs, { workspaces, principal: store.principal });
    assert.deepEqual(eff.paths, []);
    assert.equal(eff.explicit, true);
    assert.equal(eff.inherited, false);
    deleteWorktreeCache(store, 'ws-c');

    // Sandbox hydration executes on host daemon with forced `reflink` strategy (not inside container)
    let capturedArgv = null;
    const daemonClient = {
      closed: false,
      onNotification: (evName, cb) => {
        setTimeout(() => {
          cb({ id: capturedArgv?.id, kind: 'stdout', data: { text: 'COPIED:apps/dep\n' } });
          cb({ id: capturedArgv?.id, kind: 'exit', exit_code: 0 });
        }, 5);
        return () => {};
      },
      execStart: async params => { capturedArgv = params; return { ok: true }; },
    };
    const sbChild = { ...childWs, workspace_id: 'ws-sb', host_id: 'h1', kind: 'sandbox' };
    saveWorktreeCache(store, 'ws-sb', { paths: ['apps/dep'], strategy: 'symlink' });
    const sbRes = await hydrateWorktreeSharedCache(store.principal, sbChild, {
      store, workspaces, router, daemons: { getClient: () => daemonClient },
    });
    assert.equal(sbRes.strategy, 'reflink', 'sandbox must force reflink instead of dangling host symlinks');
    assert.equal(sbRes.hydrated.length, 1);
    assert.equal(capturedArgv.container_id, undefined, 'sandbox cache hydration must run on host daemon');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave Y1 Desktop features: RaceCompareArena diff parser & CommandPalette tasks/projects/playbooks indexing', () => {
  const sampleDiff = [
    'diff --git a/src/a.js b/src/a.js',
    '@@ -1,2 +1,3 @@',
    '-old',
    '+new1',
    '+new2',
    'diff --git a/src/b.js b/src/b.js',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  ].join('\n');
  const parsed = rcParseDiffByFile(sampleDiff);
  assert.deepEqual([...parsed.keys()], ['src/a.js', 'src/b.js']);
  assert.equal(parsed.get('src/a.js').adds, 2);
  assert.equal(parsed.get('src/a.js').dels, 1);

  const prompt = rcBuildJudgePrompt({ prompt: 'Fix auth' }, [
    { label: 'Codex', backend: 'codex', state: 'completed', diff_summary: { additions: 5, deletions: 2, total_files: 1 }, usage_summary: { cost_usd: 0.05 }, verifier: { verdict: 'pass' } },
  ], true);
  assert.match(prompt, /verdict=pass/);

  const opened = [];
  const items = buildPaletteCommands({
    isZh: true,
    data: {
      tasks: [{ task_id: 'tk-1', title: 'Upgrade auth', status: 'waiting_human', assignee_label: 'codex' }],
      projects: [{ project_id: 'p-1', name: 'Core', state: 'active', workspace_ids: ['ws-1'] }],
      playbooks: [{ playbook_id: 'pb-1', name: 'Release Flow', description: 'Build & verify' }],
    },
    handlers: {
      openTask: tk => opened.push(['task', tk.task_id]),
      openProject: pr => opened.push(['proj', pr.project_id]),
      openPlaybook: pb => opened.push(['pb', pb.playbook_id]),
    },
  });
  items.find(x => x.id === 'task:tk-1').run();
  items.find(x => x.id === 'proj:p-1').run();
  items.find(x => x.id === 'pb:pb-1').run();
  assert.deepEqual(opened, [['task', 'tk-1'], ['proj', 'p-1'], ['pb', 'pb-1']]);
});
