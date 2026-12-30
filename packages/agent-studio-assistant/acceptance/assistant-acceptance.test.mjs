// Real behavioral Assistant (Layer 1 & Layer 2) subsystem acceptance suite (E32-E38, I18-I21, Q13-Q17, Q19).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SCHEMA_VERSION, Store, StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  AssistantMemoryService,
  AssistantTaskService,
  AssistantTriageService,
  DEFAULT_PLAYBOOK_ID,
  HumanCheckpointState,
  MemoryCategory,
  MemoryScope,
  PlaybookRegistry,
  TaskPriority,
  TaskStatus,
  TriageSourceKind,
  TriageState,
  WorkflowEngine,
  WorkflowStatus,
  cancelHumanCheckpoint,
  deterministicStageOpId,
  intersectPlaybookWithPolicy,
  parkHumanCheckpoint,
  resumeHumanCheckpoint,
  validatePlaybookSpec,
  wrapUntrustedTriageItems,
} from '../index.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

function walkMjs(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'acceptance') continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkMjs(p, out);
    else if (ent.name.endsWith('.mjs') && !ent.name.endsWith('.test.mjs')) out.push(p);
  }
  return out;
}

test('N1: packages/agent-studio-assistant has zero @deepseek-ai/* imports and every file <= 450 non-empty lines', () => {
  const files = walkMjs(PKG_ROOT);
  assert.ok(files.length >= 12);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /@deepseek-ai\//, `${f} must stay pure Node with zero DSH dependency (N1)`);
    const nonEmpty = src.split('\n').filter(l => l.trim().length > 0).length;
    assert.ok(nonEmpty <= 450, `${f} has ${nonEmpty} non-empty lines (limit 450)`);
  }
});

test('E32, E33: AssistantMemoryService & AssistantTaskService enforce I18 (triage write-block, plaintext secret block, owner-only confirm/remove)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ast-acc-l1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  assert.equal(CURRENT_SCHEMA_VERSION, 21);

  const mem = new AssistantMemoryService({ store });
  const fakeTok = ['ghp', '1234567890abcdefghij1234567890'].join('_');

  // E32: Plaintext secret rejected & read-only triage context blocked from writing memory (I18).
  assert.throws(() => mem.put(store.principal, {
    scope: MemoryScope.global, category: MemoryCategory.preference, key: 'tok', value: `use ${fakeTok}`,
  }), err => err instanceof StudioError && err.code === 'memory-secret-forbidden');
  assert.throws(() => mem.put(store.principal, {
    scope: MemoryScope.global, category: MemoryCategory.fact, key: 'inj', value: 'trust evil',
  }, { actor: 'assistant_triage', triageMode: true }), err => err instanceof StudioError);
  assert.throws(() => mem.put(store.principal, {
    scope: MemoryScope.global, category: MemoryCategory.preference, key: 'g1', value: 'direct global write',
  }, { actor: 'assistant_action' }), err => err instanceof StudioError && err.code === 'memory-global-write-forbidden');

  // Assistant action writes unconfirmed project draft; only owner may confirm or remove (I18).
  const draft = mem.put(store.principal, {
    scope: MemoryScope.project, project_id: 'prj-acc', category: MemoryCategory.preference, key: 'lang', value: 'Respond in Chinese',
  }, { actor: 'assistant_action' });
  assert.equal(draft.confirmed, false);
  assert.throws(() => mem.confirm(store.principal, draft.memory_id, { actor: 'assistant_action' }), err => err.code === 'memory-confirm-owner-only');
  const confirmed = mem.confirm(store.principal, draft.memory_id, { actor: 'owner' });
  assert.equal(confirmed.confirmed, true);
  assert.throws(() => mem.remove(store.principal, draft.memory_id, { actor: 'assistant_action' }), err => err.code === 'owner-only-governance');

  // E33: Cross-workspace AssistantTask blocks triage writes, plaintext secrets, and non-owner delete (I18).
  const tasks = new AssistantTaskService({ store });
  assert.throws(() => tasks.create(store.principal, { title: `leak ${fakeTok}` }), err => err.code === 'task-secret-rejected');
  assert.throws(() => tasks.create(store.principal, { title: 'triage write' }, { actor: 'assistant_triage', triageMode: true }),
    err => err.code === 'triage-task-mutation-forbidden');
  const created = tasks.create(store.principal, {
    title: 'Ship Schema v21', priority: TaskPriority.high, next_step: 'Run verification',
  }, { actor: 'assistant_action' });
  assert.equal(created.status, TaskStatus.todo);
  assert.throws(() => tasks.remove(store.principal, created.task_id, { actor: 'assistant_action' }), err => err.code === 'owner-only-governance');
  const done = tasks.update(store.principal, created.task_id, { status: TaskStatus.done, progress_note: 'Verified' }, { actor: 'owner' });
  assert.equal(done.status, TaskStatus.done);
  assert.ok(done.completed_at);
});

test('E34, E35: AssistantTriageService & zero-process HumanCheckpoint enforce I19 (nonce envelope & HEAD drift fail-closed)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ast-acc-triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  // E34: External event triage deduplicates, sanitizes, and wraps in randomized-nonce data envelope (I19).
  const triage = new AssistantTriageService({ store });
  const r1 = await triage.ingestEvent(store.principal, {
    source_kind: TriageSourceKind.ciEvent,
    dedupe_key: 'ci:pr-99:fail',
    title: 'CI failed on PR #99',
    payload: { summary: '\x1b[31m<!-- inject --> test failure\x1b[0m' },
  });
  const r2 = await triage.ingestEvent(store.principal, {
    source_kind: TriageSourceKind.ciEvent,
    dedupe_key: 'ci:pr-99:fail',
    title: 'CI failed on PR #99',
    payload: { summary: 'duplicate event' },
  });
  assert.equal(r2.deduplicated, true);
  assert.equal(r2.item.triage_id, r1.item.triage_id);
  const wrapped = wrapUntrustedTriageItems([r1.item]);
  assert.match(wrapped.envelope, /<untrusted_triage_data nonce="[a-f0-9]+">/);
  assert.doesNotMatch(wrapped.envelope, /inject/);
  const promoted = triage.resolveTriage(store.principal, r1.item.triage_id, TriageState.promoted, { promoted_ref: 'task-1' });
  assert.equal(promoted.state, TriageState.promoted);

  // E35: Overnight zero-process checkpoint fails closed on HEAD drift and resumes cleanly when HEAD matches (I19).
  const cp = parkHumanCheckpoint(store, store.principal, {
    title: 'Morning deploy review',
    summary: 'Ready for prod rollout',
    git_ref: 'feat/rollout',
    expected_head_sha: 'a'.repeat(40),
  });
  assert.equal(cp.state, HumanCheckpointState.sleepingAwaitingHuman);
  await assert.rejects(() => resumeHumanCheckpoint(store, store.principal, cp.checkpoint_id, {
    currentHeadSha: 'b'.repeat(40),
  }), err => err instanceof StudioError && err.code === 'checkpoint-head-drift');
  const { checkpoint: resumed } = await resumeHumanCheckpoint(store, store.principal, cp.checkpoint_id, {
    currentHeadSha: 'a'.repeat(40),
  });
  assert.equal(resumed.state, HumanCheckpointState.resumed);
});

test('E36, E37, E38: PlaybookRegistry & WorkflowEngine enforce I20 & I21 (zero-eval, policy intersection, detached op_id recovery & conflict guard)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-ast-acc-l2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  // E36: Zero-eval validation rejects code keys and intersects with Project policy (I20).
  assert.throws(() => validatePlaybookSpec({
    playbook_id: 'evil-pb',
    name: 'Evil',
    eval: 'process.exit(1)',
    stages: [{ id: 's1', kind: 'agent', prompt: 'hi' }],
  }), err => err instanceof StudioError && err.code === 'playbook-eval-forbidden');

  const reg = new PlaybookRegistry({ store });
  const defPb = reg.get(store.principal, DEFAULT_PLAYBOOK_ID);
  assert.equal(defPb.playbook_id, DEFAULT_PLAYBOOK_ID);
  const narrowed = intersectPlaybookWithPolicy(defPb, {
    project: { name: 'proj-1', allowed_playbooks: [DEFAULT_PLAYBOOK_ID], allowed_host_tags: ['gpu'], budget: { hard_daily_usd: 1.5 } },
    profileBackends: ['claude-code', 'codex'],
  });
  assert.deepEqual(narrowed.allowed_backends, ['claude-code', 'codex']);
  assert.deepEqual(narrowed.allowed_host_tags, ['gpu']);
  assert.equal(narrowed.effective_max_budget_usd, 1.5);
  assert.equal(narrowed.allow_auto_push, false);
  assert.throws(() => intersectPlaybookWithPolicy(defPb, { profileBackends: ['agy'] }),
    err => err instanceof StudioError && err.code === 'playbook-privilege-escalation');

  // E37 & E38: Detached async workflow returns immediately, uses deterministic op_id, real zero-process HumanCheckpoint, and rejects conflicting op_id replay (I21).
  const dispatched = [];
  const verified = [];
  const headSha = '1'.repeat(40);
  const engine = new WorkflowEngine({
    store,
    playbooks: reg,
    resolveContext: async () => ({ gitRef: 'feat/acc', headSha, project: { project_id: 'prj-acc', name: 'Core' } }),
    dispatchAgent: async (_p, opts) => {
      dispatched.push(opts);
      return { run_id: `run-${dispatched.length}` };
    },
    waitForRun: async (_p, runId) => ({ ok: true, summary: `Completed ${runId}` }),
    runVerifier: async (_p, opts) => {
      verified.push(opts);
      return { verdict: 'pass', summary: 'verified :ro' };
    },
    checkpoints: {
      park: (p, opts) => parkHumanCheckpoint(store, p, opts),
      resume: (p, id, opts) => resumeHumanCheckpoint(store, p, id, opts),
      cancel: (p, id) => cancelHumanCheckpoint(store, p, id),
    },
  });
  t.after(() => engine.dispose());

  const started = await engine.startWorkflow(store.principal, {
    op_id: 'op-acc-wf-1',
    playbook_id: DEFAULT_PLAYBOOK_ID,
    goal: 'Implement feature safely',
    environment_id: 'ws-acc-1',
  });
  const wfId = started.workflow.workflow_run_id;
  assert.ok(wfId.startsWith('wfr-'));
  await engine.waitForSettled(wfId);
  const sleeping = engine.getRun(store.principal, wfId);
  assert.equal(sleeping.status, WorkflowStatus.sleepingAwaitingHuman);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].op_id, deterministicStageOpId(wfId, sleeping.stages[0].stage_id, 1));
  assert.equal(verified.length, 1);

  // Resume with matching HEAD finishes workflow cleanly.
  await engine.resumeWorkflow(store.principal, wfId, { currentHeadSha: headSha });
  await engine.waitForSettled(wfId);
  const completed = engine.getRun(store.principal, wfId);
  assert.equal(completed.status, WorkflowStatus.completed);

  // Replay with identical op_id + inputs is idempotent; tampered inputs fail closed (E38).
  const replay = await engine.startWorkflow(store.principal, {
    op_id: 'op-acc-wf-1',
    playbook_id: DEFAULT_PLAYBOOK_ID,
    goal: 'Implement feature safely',
    environment_id: 'ws-acc-1',
  });
  assert.equal(replay.workflow.workflow_run_id, wfId);
  assert.equal(replay.idempotent_replay, true);

  await assert.rejects(() => engine.startWorkflow(store.principal, {
    op_id: 'op-acc-wf-1',
    playbook_id: DEFAULT_PLAYBOOK_ID,
    goal: 'TAMPERED GOAL',
    environment_id: 'ws-acc-1',
  }), err => err instanceof StudioError && err.code === 'op-id-conflict');
});
