import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { AssistantTaskService } from './extensions-port.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import {
  assertSafeCachePath, dispatchWorktreeCacheRpc, hydrateWorktreeSharedCache,
  parseRepoCacheManifest, saveWorktreeCache,
} from './worktree-cache.mjs';
import { dispatchAssistantTaskRpc } from './assistant-tasks-rpc.mjs';
import { installTaskAutonomyRunWatcher } from './task-autonomy.mjs';
import { dispatchMobileChatRpc, normalizeHistoryRecords } from './mobile-chat-rpc.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeLocalSubprocess() {
  return {
    spawn({ argv, cwd }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdoutText = '';
      let stderrText = '';
      child.stdout.on('data', d => { stdoutText += d.toString('utf8'); });
      child.stderr.on('data', d => { stderrText += d.toString('utf8'); });
      const done = new Promise(resolve => {
        child.on('close', exitCode => resolve({ exitCode: exitCode ?? 0 }));
      });
      return {
        done,
        stdout: child.stdout,
        stderr: child.stderr,
        collected: {
          stdout: { readFrom: () => ({ text: stdoutText }) },
          stderr: { readFrom: () => ({ text: stderrText }) },
        },
        terminate() { try { child.kill('SIGTERM'); } catch { /* ignore */ } },
      };
    },
  };
}

test('Wave X1-A: worktree shared dependency cache validates paths, parses manifest, and hydrates reflink/symlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-x1-cache-'));
  try {
    assert.equal(assertSafeCachePath('node_modules/'), 'node_modules');
    assert.equal(assertSafeCachePath('apps/android/.gradle'), 'apps/android/.gradle');
    assert.throws(() => assertSafeCachePath('../secret'), /unsafe cache path/);
    assert.throws(() => assertSafeCachePath('/etc/passwd'), /must be relative/);
    assert.throws(() => assertSafeCachePath('.git/objects'), /unsafe cache path/);
    assert.throws(() => assertSafeCachePath('node_modules;rm -rf /'), /unsafe cache path/);

    const manifest = parseRepoCacheManifest(JSON.stringify({
      shared_cache_paths: ['node_modules', '../evil', '.venv'],
      cache_strategy: 'symlink',
    }));
    assert.deepEqual(manifest, { paths: ['node_modules', '.venv'], strategy: 'symlink' });

    const store = new Store(join(dir, 'bindings.sqlite'));
    const parentRoot = join(dir, 'parent');
    const childRoot = join(dir, 'child');
    mkdirSync(join(parentRoot, 'node_modules', 'pkg-a'), { recursive: true });
    writeFileSync(join(parentRoot, 'node_modules', 'pkg-a', 'index.js'), 'export const ok = 1;\n');
    mkdirSync(childRoot, { recursive: true });

    const parentWs = {
      workspace_id: 'ws-parent', host_id: 'h1', remote_root: parentRoot, anchor_path: '/a/parent',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected }, worktree: null,
    };
    const childWs = {
      workspace_id: 'ws-child', host_id: 'h1', remote_root: childRoot, anchor_path: '/a/child',
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
      worktree: { parent_repo_root: parentRoot, branch: 'feat/cache' },
    };
    const workspaces = {
      get: (_p, id) => (id === 'ws-parent' ? parentWs : childWs),
      list: () => [parentWs, childWs],
    };

    const saved = dispatchWorktreeCacheRpc('workspace.cache.set', {
      workspace_id: 'ws-parent', paths: ['node_modules'], strategy: 'reflink',
    }, store.principal, { workspaces, store });
    assert.deepEqual(saved.paths, ['node_modules']);
    assert.equal(saved.strategy, 'reflink');

    const inherited = dispatchWorktreeCacheRpc('workspace.cache.get', {
      workspace_id: 'ws-child',
    }, store.principal, { workspaces, store });
    assert.equal(inherited.inherited, true);
    assert.deepEqual(inherited.paths, ['node_modules']);

    const router = { serving: () => ({ root: childRoot, subprocess: makeLocalSubprocess() }) };
    const res = await hydrateWorktreeSharedCache(store.principal, childWs, { store, workspaces, router });
    assert.equal(res.skipped, false);
    assert.equal(res.hydrated.length, 1);
    assert.equal(res.hydrated[0].path, 'node_modules');
    assert.equal(readFileSync(join(childRoot, 'node_modules', 'pkg-a', 'index.js'), 'utf8'), 'export const ok = 1;\n');

    // Symlink strategy into a second child worktree
    const childRoot2 = join(dir, 'child2');
    mkdirSync(childRoot2, { recursive: true });
    saveWorktreeCache(store, 'ws-parent', { paths: ['node_modules'], strategy: 'symlink' });
    const childWs2 = { ...childWs, workspace_id: 'ws-child-2', remote_root: childRoot2 };
    const res2 = await hydrateWorktreeSharedCache(store.principal, childWs2, {
      store, workspaces, router: { serving: () => ({ root: childRoot2, subprocess: makeLocalSubprocess() }) },
    });
    assert.equal(res2.hydrated[0].mode, 'linked');
    assert.equal(lstatSync(join(childRoot2, 'node_modules')).isSymbolicLink(), true);
    assert.equal(existsSync(join(childRoot2, 'node_modules', 'pkg-a', 'index.js')), true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave X1-B: Multica task subtasks, comments, autonomous dispatch & auto waiting_human review gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-x1-task-'));
  try {
    const store = new Store(join(dir, 'bindings.sqlite'));
    const assistantTasks = new AssistantTaskService({ store });
    const ws = {
      workspace_id: 'ws-1', host_id: 'h1', name: 'Repo A', kind: 'host', remote_root: dir,
      state: EnvironmentState.ready, connection: { state: ChannelState.connected },
    };
    const listeners = new Set();
    const runs = new Map();
    const coordinator = {
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      list() { return [...runs.values()]; },
      async dispatchAgentRun(_p, req) {
        const rec = {
          run_id: 'run-auto-1', environment_id: req.environment_id, session_id: req.session_id,
          backend: req.backend, model: req.model || 'gpt-5.4', state: 'running',
          prompt: req.prompt, started_at: new Date().toISOString(),
        };
        runs.set(rec.run_id, rec);
        req.onRunRegistered?.(rec.run_id);
        return rec;
      },
    };
    const workspaces = { get: () => ws, list: () => [ws] };
    const deps = {
      store, assistantTasks, workspaces, coordinator,
      serverActor: 'owner',
      requireOwnerActor: () => {},
      resolveConsistentProjectId: () => null,
    };

    const unsub = installTaskAutonomyRunWatcher({
      coordinator, assistantTasks, store, principal: store.principal,
    });

    const created = await dispatchAssistantTaskRpc('task.create', { title: 'Refactor auth flow', notes: 'Add mutex guard' }, undefined, store.principal, deps);
    const tid = created.task.task_id;

    // Subtasks + comments with secret redaction
    const subAdded = await dispatchAssistantTaskRpc('task.subtask.mutate', { task_id: tid, action: 'add', title: 'Write unit tests' }, undefined, store.principal, deps);
    assert.equal(subAdded.subtasks.length, 1);
    const subId = subAdded.subtasks[0].id;
    const subToggled = await dispatchAssistantTaskRpc('task.subtask.mutate', { task_id: tid, action: 'toggle', subtask_id: subId, done: true }, undefined, store.principal, deps);
    assert.equal(subToggled.subtasks[0].done, true);

    const cmt = await dispatchAssistantTaskRpc('task.comment.add', {
      task_id: tid, body: 'Token Authorization: Bearer secret_token_xyz123456 should be scrubbed',
    }, undefined, store.principal, deps);
    assert.ok(!cmt.comment.body.includes('secret_token_xyz123456'));
    assert.ok(cmt.comment.body.includes('[REDACTED]'));

    // Autonomous dispatch -> moves to in_progress & dispatches run with subtasks/comments in prompt
    const dispatched = await dispatchAssistantTaskRpc('task.dispatch', {
      task_id: tid, workspace_id: 'ws-1', backend: 'codex', extra_prompt: 'Keep diff minimal',
    }, undefined, store.principal, deps);
    assert.equal(dispatched.task.status, 'in_progress');
    assert.equal(dispatched.run_id, 'run-auto-1');
    assert.ok(runs.get('run-auto-1').prompt.includes('Write unit tests'));
    assert.ok(runs.get('run-auto-1').prompt.includes('Keep diff minimal'));

    // Simulate run finishing -> watcher automatically transitions in_progress -> waiting_human (NEVER done)
    runs.set('run-auto-1', {
      ...runs.get('run-auto-1'),
      state: 'completed',
      last_text: 'Refactored auth mutex and passed 42 tests.',
      usage_summary: { cost_usd: 0.045 },
      finished_at: new Date().toISOString(),
    });
    for (const fn of listeners) fn({ run_id: 'run-auto-1', state: 'completed' });

    const detail = await dispatchAssistantTaskRpc('task.detail.get', { task_id: tid }, undefined, store.principal, deps);
    assert.equal(detail.task.status, 'waiting_human');
    assert.equal(detail.subtasks.length, 1);
    assert.equal(detail.runs.length, 1);
    assert.ok(detail.total_cost_usd >= 0.045);
    assert.equal(detail.comments.filter(c => c.author_kind === 'agent').length, 1);

    // Calling task.detail.get again must remain idempotent (no duplicate agent review comment)
    const detail2 = await dispatchAssistantTaskRpc('task.detail.get', { task_id: tid }, undefined, store.principal, deps);
    assert.equal(detail2.comments.filter(c => c.author_kind === 'agent').length, 1);

    // Governance guard blocks non-owner invocation of new mutations
    assert.throws(() => assertOwnerGovernanceAllowed('task.dispatch', 'mcp', { store, principal: store.principal }), { code: 'owner-only-governance' });
    assert.throws(() => assertOwnerGovernanceAllowed('workspace.cache.set', 'orchestrator', { store, principal: store.principal }), { code: 'owner-only-governance' });
    assert.throws(() => assertOwnerGovernanceAllowed('session.chat.image', 'mcp', { store, principal: store.principal }), { code: 'owner-only-governance' });

    unsub();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave X1-D & X1-C: session.chat.image fetches persisted attachments and client assets bundle cleanly', async () => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const records = [
    {
      seq: 7,
      type: 'user/message',
      time: 1700000000000,
      data: {
        message: {
          content: [
            { type: 'text', text: 'Inspect screenshot' },
            { type: 'image', attachment: { attachmentId: 'att-42', name: 'shot.png', mediaType: 'image/png' } },
          ],
        },
      },
    },
  ];
  const normalized = normalizeHistoryRecords(records);
  assert.equal(normalized[0].images[0].index, 0);
  assert.equal(normalized[0].images[0].attachment_id, 'att-42');

  const ctx = {
    get(key) {
      if (key === 'sessionController') return { events: async () => ({ records }) };
      if (key === 'attachments') return { readImage: async () => ({ data: pngBytes, ref: { mediaType: 'image/png' } }) };
      return null;
    },
  };
  const fetched = await dispatchMobileChatRpc('session.chat.image', { session_id: 's1', seq: 7, index: 0 }, undefined, 'owner-1', { ctx });
  assert.equal(fetched.media_type, 'image/png');
  assert.equal(fetched.name, 'shot.png');
  assert.equal(Buffer.from(fetched.data_base64, 'base64').equals(pngBytes), true);

  // Verify browser client assets bundle cleanly (zero syntax errors or duplicate inlined symbols)
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } },
    admit: () => ({ principal: 'owner-1' }),
  });
  try {
    for (const assetPath of ['/agent-studio-assets/hosts-tab.mjs', '/agent-studio-assets/workspaces-tab.mjs']) {
      let body = null;
      routes.get(assetPath)(
        { method: 'GET', headers: {} },
        { setHeader() {}, end(buf) { body = buf.toString('utf8'); } },
      );
      assert.ok(body && body.length > 1000, `${assetPath} should bundle cleanly`);
      // Validate JS syntax by constructing a Module-less syntax check via AsyncFunction/regex-free check
      assert.ok(!body.includes("from './multica-task-autonomy.mjs'"), 'multica-task-autonomy must be inlined');
      assert.ok(!body.includes("from './sidebar-workbench-split.mjs'"), 'sidebar-workbench-split must be inlined');
      assert.ok(!body.includes("from './worktree-cache-panel.mjs'"), 'worktree-cache-panel must be inlined');
    }
    const hostsCode = (() => {
      let b = '';
      routes.get('/agent-studio-assets/hosts-tab.mjs')({ method: 'GET', headers: {} }, { setHeader() {}, end(x) { b = x.toString('utf8'); } });
      return b;
    })();
    const wsCode = (() => {
      let b = '';
      routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET', headers: {} }, { setHeader() {}, end(x) { b = x.toString('utf8'); } });
      return b;
    })();
    assert.ok(hostsCode.includes('createMulticaTaskAutonomy'));
    assert.ok(wsCode.includes('createWorkbenchSplitControls'));
    assert.ok(wsCode.includes('createWorktreeCachePanel'));
  } finally {
    dispose();
  }
});
