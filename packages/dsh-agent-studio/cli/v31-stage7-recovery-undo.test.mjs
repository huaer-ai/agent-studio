import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import {
  attachCheckpointRunId,
  createWorkspaceCheckpoint,
  diffWorkspaceCheckpoint,
  findCheckpointForRun,
  restoreWorkspaceCheckpoint,
} from '../git/checkpoint-ops.mjs';
import { extractConciseStderrError } from './dsh-llm-bridge-format.mjs';
import { collectSessionRuns } from './cockpit-session-runs.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { RunJournal } from './run-journal.mjs';
import { handleSessionPolicySet } from './studio-ux-cockpit-rpc.mjs';
import { riBuildTimeline, riRenderTimelineItems } from '../client/cockpit-run-inspector.mjs';

const execFileAsync = promisify(execFile);

function makeTempGitRepo() {
  const dir = execFileSync('mktemp', ['-d', path.join(os.tmpdir(), 'as-stage7-XXXXXX')]).toString().trim();
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  return { dir, git };
}

function localGitRunner() {
  return async (argv, { cwd, env } = {}) => {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd, env, maxBuffer: 4 * 1024 * 1024 });
      return { exitCode: 0, stdout, stderr, truncated: false };
    } catch (err) {
      return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message, truncated: false };
    }
  };
}

test('Stage 7: extractConciseStderrError preserves multi-line eligibility text and verification URL', () => {
  const stderr = [
    '\x1b[31mError:\x1b[0m Eligibility check failed: Your current account is not eligible for Antigravity.',
    'Verify your account to continue:',
    'https://accounts.google.com/signin/v2/challenge?flow=verify&hl=en',
  ].join('\n');
  const out = extractConciseStderrError(stderr);
  assert.match(out, /Eligibility check failed/);
  assert.match(out, /https:\/\/accounts\.google\.com\/signin\/v2\/challenge\?flow=verify&hl=en/);
  assert.ok(!out.includes('\x1b['), 'ANSI escape sequences must be stripped');
});

test('Stage 7: checkpoint captures untracked files, diffs changes, links run_id, and cleans post-checkpoint untracked files on restore', async () => {
  const { dir, git } = makeTempGitRepo();
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'as-stage7-db-'));
  const store = new Store(path.join(dbDir, 'studio.db'));
  try {
    await fs.writeFile(path.join(dir, 'app.txt'), 'line 1\n');
    await fs.writeFile(path.join(dir, 'preexisting_untracked.txt'), 'keep me\n');
    git('add', 'app.txt');
    git('commit', '-m', 'init');

    const gitService = new GitService({ run: localGitRunner(), root: dir });
    const cp = await createWorkspaceCheckpoint(gitService, store, 'ws-1', { label: 'Before turn (opencode)', auto: true });
    assert.deepEqual(cp.untracked_files, ['preexisting_untracked.txt']);
    assert.equal(attachCheckpointRunId(store, 'ws-1', cp.id, 'run-42'), true);
    assert.equal(findCheckpointForRun(store, 'ws-1', 'run-42')?.id, cp.id);

    await fs.writeFile(path.join(dir, 'app.txt'), 'line 1\nagent edit\n');
    await fs.writeFile(path.join(dir, 'agent_new_file.txt'), 'created by agent\n');

    const diffRes = await diffWorkspaceCheckpoint(gitService, store, 'ws-1', { checkpoint_id: cp.id });
    assert.match(diffRes.diff_text, /\+agent edit/);
    assert.deepEqual(diffRes.added_untracked, ['agent_new_file.txt']);

    const restored = await restoreWorkspaceCheckpoint(gitService, store, 'ws-1', { checkpoint_id: cp.id, confirm: true });
    assert.deepEqual(restored.removed_untracked, ['agent_new_file.txt']);
    assert.equal(await fs.readFile(path.join(dir, 'app.txt'), 'utf8'), 'line 1\n');
    assert.equal(await fs.readFile(path.join(dir, 'preexisting_untracked.txt'), 'utf8'), 'keep me\n');
    await assert.rejects(fs.access(path.join(dir, 'agent_new_file.txt')), 'post-checkpoint untracked file must be removed');
    assert.ok(restored.backup_checkpoint?.id, 'safety backup checkpoint must be auto-saved');
  } finally {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dbDir, { recursive: true, force: true });
  }
});

test('Stage 7: collectSessionRuns extracts last_event_at, error_kind, clean error_url, and checkpoint_id', async () => {
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'as-stage7-runs-'));
  const store = new Store(path.join(dbDir, 'studio.db'));
  try {
    const journal = new RunJournal({ store });
    const lineage = new RunLineageStore({ store });
    const runId = 'run-agy-fail-1';
    journal.upsertRun('owner', {
      run_id: runId, session_id: 'sess-1', environment_id: 'ws-1',
      backend: 'agy', model: 'gemini-3-pro', state: 'running',
      created_at: '2026-12-24T00:00:00.000Z',
    });
    journal.appendEvent(runId, {
      seq: 1, kind: 'stderr', timestamp: '2026-12-24T00:00:05.000Z',
      data: { text: 'Eligibility check failed. Verify your account at https://accounts.google.com/verify?a=1.' },
    });
    journal.appendEvent(runId, {
      seq: 2, kind: 'exited', timestamp: '2026-12-24T00:00:06.000Z',
      data: { state: 'failed', exit_code: 1 },
    });
    store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
      'ws_checkpoints:ws-1',
      JSON.stringify([{ id: 'cp_test_1234', workspace_id: 'ws-1', run_id: runId, label: 'Auto' }]),
    );

    const collected = collectSessionRuns('owner', 'sess-1', null, lineage, { store, workspaceId: 'ws-1' });
    assert.equal(collected.activeRun, null);
    assert.equal(collected.latestRun?.run_id, runId);
    assert.equal(collected.latestRun?.state, 'failed');
    assert.equal(collected.latestRun?.error_kind, 'auth');
    assert.equal(collected.latestRun?.error_url, 'https://accounts.google.com/verify?a=1');
    assert.equal(collected.latestRun?.last_event_at, '2026-12-24T00:00:06.000Z');
    assert.equal(collected.latestRun?.checkpoint_id, 'cp_test_1234');
  } finally {
    store.close();
    await fs.rm(dbDir, { recursive: true, force: true });
  }
});

test('Stage 7: RunLineageStore extracts Codex item, ACP raw, and file-edit approval details with detail_text', () => {
  const lineage = new RunLineageStore({});
  lineage.trackRun('run-ap-1', 'owner', 'ws-1');
  lineage.recordEvent('run-ap-1', {
    seq: 1,
    kind: 'approval_request',
    data: {
      approval_id: 'ap-edit-1',
      tool_name: 'Edit',
      file_path: 'src/app.ts',
      old_string: 'const x = 1;',
      new_string: 'const x = 2;',
    },
  });
  const dec1 = lineage.decorateRun({ run_id: 'run-ap-1', pending_approval_id: 'ap-edit-1' });
  assert.equal(dec1.pending_approval?.has_details, true);
  assert.match(dec1.pending_approval?.summary, /src\/app\.ts/);
  assert.match(dec1.pending_approval?.detail_text, /- const x = 1;/);
  assert.match(dec1.pending_approval?.detail_text, /\+ const x = 2;/);

  lineage.trackRun('run-ap-2', 'owner', 'ws-1');
  lineage.recordEvent('run-ap-2', {
    seq: 1,
    kind: 'approval_request',
    data: {
      approval_id: 'ap-codex-1',
      item: { type: 'command_execution', command: 'npm test -- --grep stage7' },
    },
  });
  const dec2 = lineage.decorateRun({ run_id: 'run-ap-2', pending_approval_id: 'ap-codex-1' });
  assert.equal(dec2.pending_approval?.has_details, true);
  assert.equal(dec2.pending_approval?.tool_name, 'command_execution');
  assert.match(dec2.pending_approval?.summary, /npm test/);

  lineage.trackRun('run-ap-3', 'owner', 'ws-1');
  lineage.recordEvent('run-ap-3', {
    seq: 1,
    kind: 'approval_request',
    data: {
      approval_id: 'ap-acp-1',
      raw: { toolCall: { title: 'bash', rawInput: { command: 'ls -la /workspace' } } },
    },
  });
  const dec3 = lineage.decorateRun({ run_id: 'run-ap-3', pending_approval_id: 'ap-acp-1' });
  assert.equal(dec3.pending_approval?.has_details, true);
  assert.match(dec3.pending_approval?.summary, /ls -la/);
});

test('Stage 7: handleSessionPolicySet blocks mid-run switch to DSH Native unless stop_active: true', async () => {
  const sessionDefaults = new Map([['sess-live', { backend: 'opencode', model: 'm1' }]]);
  const controls = [];
  let running = true;
  const workspaces = {
    resolveSession: () => ({ id: 'ws-1', host_id: 'h-1', kind: 'host' }),
    forSession: () => ({ id: 'ws-1', host_id: 'h-1', kind: 'host' }),
  };
  const hosts = { get: () => ({ id: 'h-1', profile_id: null }) };
  const profiles = { get: () => null };
  const coordinator = {
    activeForSession: () => (running ? { run_id: 'run-live-1', backend: 'opencode', state: 'running' } : null),
    controlAgentRun: async (_p, args) => { controls.push(args); running = false; return { ok: true }; },
  };
  const ctx = { store: { audit: () => {} }, workspaces, hosts, profiles, sessionDefaults, coordinator, daemonClient: null, dshModelSync: null };

  const blocked = await handleSessionPolicySet('owner', {
    session_id: 'sess-live', backend: 'dsh', dsh_provider: 'deepseek-api', model: 'deepseek-chat',
  }, ctx);
  assert.equal(blocked.model_switch?.mode, 'fork_required');
  assert.equal(blocked.model_switch?.active_run_id, 'run-live-1');
  assert.equal(blocked.policy?.backend, 'opencode');
  assert.equal(sessionDefaults.get('sess-live').backend, 'opencode');

  const stopped = await handleSessionPolicySet('owner', {
    session_id: 'sess-live', backend: 'dsh', dsh_provider: 'deepseek-api', model: 'deepseek-chat', stop_active: true,
  }, ctx);
  assert.equal(stopped.model_switch?.mode, 'configured');
  assert.equal(stopped.policy?.backend, 'dsh');
  assert.equal(controls.length, 1);
  assert.equal(controls[0].run_id, 'run-live-1');
  assert.equal(controls[0].command, 'interrupt');
  assert.equal(sessionDefaults.get('sess-live').backend, 'dsh');
});

test('Stage 7: Run Inspector linkifies https:// URLs in error events without trailing punctuation', () => {
  const timeline = riBuildTimeline([
    { seq: 1, kind: 'stderr', data: { text: 'Verify at https://accounts.google.com/check?x=1.' } },
  ]);
  const h = (tag, props, ...children) => ({ tag, props: props ?? {}, children });
  const nodes = riRenderTimelineItems(h, { timeline, run: { run_id: 'r1' } });
  assert.equal(nodes.length, 1);
  const flat = JSON.stringify(nodes[0]);
  assert.match(flat, /"tag":"a"/);
  assert.match(flat, /"href":"https:\/\/accounts\.google\.com\/check\?x=1"/);
  assert.match(flat, /"target":"_blank"/);
});
