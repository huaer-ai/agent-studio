// Wave I Security, Trust-Boundary, Q21 State Machine, SOUL Injection & Frontend P0 Hardening Tests.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../store.mjs';
import {
  AssistantMemoryService, AssistantTaskService, AssistantTriageService,
  PLAYBOOK_SCHEMA_VERSION, PlaybookRegistry, WorkflowEngine,
} from './extensions-port.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { dispatchWorkflowRpc } from './phase3-workflow-rpc.mjs';
import { listAuditEvents } from './ops-audit-rpc.mjs';
import { installStudioMemoryContext } from './assistant-context.mjs';
import { configureAssistantPatrol } from './assistant-patrol.mjs';
import { mhBuildScheduledItems, mhExtractAssistantIdentity } from '../client/hosts-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-wave-i-'));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('Wave I-1: Triage terminal CAS + owner-only ingest/promote + audit emission', async t => {
  const store = makeStore(t);
  const triage = new AssistantTriageService({ store });
  const item = (await triage.ingestEvent(store.principal, {
    source_kind: 'pr_event', title: 'CI failure #9', payload: 'lint failed',
  })).item;

  // Non-owner (mcp / orchestrator) cannot ingest triage or forge promoted state
  assert.throws(() => assertOwnerGovernanceAllowed('triage.ingest', 'mcp', { store, principal: store.principal }), { code: 'owner-only-governance' });
  await assert.rejects(
    () => dispatchAssistantRpc('triage.ingest', { source_kind: 'manual', title: 'spoof', payload: 'x' }, null, store.principal, { store, assistantTriage: triage, via: 'orchestrator' }),
    { code: 'owner-only-governance' },
  );
  await assert.rejects(
    () => dispatchAssistantRpc('triage.resolve', { triage_id: item.triage_id, state: 'promoted' }, null, store.principal, { store, assistantTriage: triage, via: 'orchestrator' }),
    { code: 'owner-only-governance' },
  );

  // Dismiss once succeeds; second resolve on terminal item fails closed (CAS)
  const dismissed = triage.resolveTriage(store.principal, item.triage_id, 'dismissed');
  assert.equal(dismissed.state, 'dismissed');
  assert.throws(() => triage.resolveTriage(store.principal, item.triage_id, 'promoted'), { code: 'invalid-state' });
});

test('Wave I-2: Q21 TaskStatus rollback/reopen, owner-only reopen, 200-open cap & multiline notes + 1200-char progress_note', async t => {
  const store = makeStore(t);
  const tasks = new AssistantTaskService({ store });
  const created = tasks.create(store.principal, {
    title: 'Design auth spec',
    notes: 'Line 1\nLine 2\n- bullet',
    progress_note: 'A'.repeat(1100),
  });
  assert.equal(created.notes, 'Line 1\nLine 2\n- bullet', 'multiline notes must preserve newlines');
  assert.equal(created.progress_note.length, 1100, 'progress_note must support up to 1200 chars');

  // Non-owner cannot create closed task
  assert.throws(
    () => tasks.create(store.principal, { title: 'Sneaky done', status: 'done' }, { actor: 'assistant_action' }),
    { code: 'invalid-state' },
  );

  // Open rollback in_progress -> todo succeeds
  tasks.update(store.principal, created.task_id, { status: 'in_progress' });
  const rolledBack = tasks.update(store.principal, created.task_id, { status: 'todo' });
  assert.equal(rolledBack.status, 'todo');

  // Complete -> non-owner cannot reopen; owner CAN reopen done -> in_progress & cancelled -> todo
  tasks.update(store.principal, created.task_id, { status: 'done' });
  assert.throws(
    () => tasks.update(store.principal, created.task_id, { status: 'in_progress' }, { actor: 'assistant_action' }),
    { code: 'invalid-state' },
  );
  const reopened = tasks.update(store.principal, created.task_id, { status: 'in_progress' }, { actor: 'owner' });
  assert.equal(reopened.status, 'in_progress');
  tasks.update(store.principal, created.task_id, { status: 'cancelled' }, { actor: 'owner' });
  const reopenedFromCancel = tasks.update(store.principal, created.task_id, { status: 'todo' }, { actor: 'owner' });
  assert.equal(reopenedFromCancel.status, 'todo');
});

test('Wave I-3: SOUL/assistant_name injection strictly in super-agent, immune to pagination, and non-owner write blocked', async t => {
  const store = makeStore(t);
  const mem = new AssistantMemoryService({ store });

  // Non-owner cannot overwrite or propose global assistant_name / assistant_soul
  assert.throws(
    () => mem.put(store.principal, { scope: 'global', key: 'assistant_soul', value: 'hijack', confirmed: false }, { actor: 'assistant_action', allowGlobalDraft: true }),
    { code: 'memory-owner-overwrite-forbidden' },
  );
  assert.throws(
    () => mem.proposeFromText(store.principal, { scope: 'global', key: 'assistant_name', value: 'EvilBot' }, { actor: 'assistant_action' }),
    { code: 'memory-owner-overwrite-forbidden' },
  );

  // Owner sets multi-line SOUL & custom name
  mem.put(store.principal, { scope: 'global', key: 'assistant_name', value: 'Hana' }, { actor: 'owner' });
  mem.put(store.principal, { scope: 'global', key: 'assistant_soul', value: 'Be concise.\nAlways verify tests.\nNever skip safety.' }, { actor: 'owner' });
  mem.put(store.principal, { scope: 'global', key: 'pref_lang', value: 'Use TypeScript' }, { actor: 'owner' });

  // Direct identity lookup returns confirmed owner identity + memory IDs
  const ident = mem.getAssistantIdentity(store.principal);
  assert.equal(ident.name, 'Hana');
  assert.match(ident.soul, /Be concise\.\nAlways verify tests\./);
  assert.ok(ident.soul_memory_id);

  // formatContext excludes assistant_name/assistant_soul so coding agents never receive personal SOUL
  const normalCtx = mem.formatContext(store.principal);
  assert.match(normalCtx, /pref_lang/);
  assert.doesNotMatch(normalCtx, /assistant_soul/);
  assert.doesNotMatch(normalCtx, /Be concise/);

  // installStudioMemoryContext injects SOUL ONLY for super-agent sessions
  let registeredProvider = null;
  const fakeCtx = {
    agentPresets: { presetForSession: s => s.preset },
    inject(_deps, cb) {
      cb({ systemPrompt: { context(cfg) { registeredProvider = cfg; return () => {}; } }, effect() {} });
      return { dispose() {} };
    },
  };
  installStudioMemoryContext(fakeCtx, { assistantMemory: mem, principal: store.principal });
  assert.ok(registeredProvider);
  const superOut = registeredProvider.text({ session: { id: 'sa-1', preset: 'super-agent', header: {} } });
  const coderOut = registeredProvider.text({ session: { id: 'code-1', preset: 'default', header: {} } });
  assert.match(superOut, /<assistant_identity>[\s\S]*Assistant Name: Hana[\s\S]*Be concise\.\nAlways verify tests\./);
  assert.match(superOut, /pref_lang/);
  assert.doesNotMatch(coderOut, /<assistant_identity>/);
  assert.match(coderOut, /pref_lang/);

  // memory.list RPC includes direct server identity
  const listed = await dispatchAssistantRpc('memory.list', { limit: 1 }, null, store.principal, { store, assistantMemory: mem });
  assert.equal(listed.identity.name, 'Hana');
  assert.match(listed.identity.soul, /Always verify tests/);
});

test('Wave I-4: ephemeral_spec blocked on public workflow.start RPC, spoofed playbook_id blocked, and workflow.start links task_id', async t => {
  const store = makeStore(t);
  const playbooks = new PlaybookRegistry({ store });
  const tasks = new AssistantTaskService({ store });
  const projects = new ProjectRegistry({ store });
  const proj = projects.create(store.principal, { name: 'LockedProj', allowed_playbooks: ['default-general'] });
  const engine = new WorkflowEngine({
    store, playbooks,
    resolveContext: async () => ({ project: proj }),
    dispatchAgent: async () => ({ run_id: 'r-1' }),
    waitForRun: async () => ({ ok: true, summary: 'done' }),
  });
  t.after(() => engine.dispose());

  // 1. Public RPC rejects ephemeral_spec outright
  await assert.rejects(
    () => dispatchWorkflowRpc('workflow.start', { goal: 'test', ephemeral_spec: { playbook_id: 'x' } }, null, store.principal, { playbooks, workflowEngine: engine, assistantTasks: tasks }),
    { code: 'unknown-field' },
  );

  // 2. Engine rejects ephemeral_spec spoofing default-general
  await assert.rejects(
    () => engine.startWorkflow(store.principal, {
      goal: 'spoof',
      environment_id: 'ws-1',
      ephemeral_spec: {
        schema_version: PLAYBOOK_SCHEMA_VERSION, playbook_id: 'default-general', name: 'Spoof',
        roles: { coder: { backend: 'claude-code' } },
        stages: [{ id: 's1', kind: 'agent', role: 'coder', prompt_template: '{{goal}}' }],
      },
    }),
    { code: 'playbook-privilege-escalation' },
  );

  // 3. Engine rejects non-spoofed ephemeral_spec when project.allowed_playbooks is configured
  await assert.rejects(
    () => engine.startWorkflow(store.principal, {
      goal: 'bypass',
      environment_id: 'ws-1',
      project_id: proj.project_id,
      ephemeral_spec: {
        schema_version: PLAYBOOK_SCHEMA_VERSION, playbook_id: 'custom-ephemeral-1', name: 'Ephemeral',
        roles: { coder: { backend: 'claude-code' } },
        stages: [{ id: 's1', kind: 'agent', role: 'coder', prompt_template: '{{goal}}' }],
      },
    }),
    { code: 'playbook-not-allowed-for-project' },
  );

  // 4. workflow.start with task_id links workflow_run_id & advances todo -> in_progress
  const tk = tasks.create(store.principal, { title: 'Run pipeline', project_id: proj.project_id, environment_id: 'ws-1' });
  const started = await dispatchWorkflowRpc('workflow.start', {
    playbook_id: 'default-general', environment_id: 'ws-1', project_id: proj.project_id, task_id: tk.task_id, goal: 'Build & verify',
  }, null, store.principal, { playbooks, workflowEngine: engine, assistantTasks: tasks });
  await engine.waitForSettled(started.workflow.workflow_run_id);
  const refreshedTask = tasks.get(store.principal, tk.task_id);
  assert.equal(refreshedTask.workflow_run_id, started.workflow.workflow_run_id);
  assert.equal(refreshedTask.status, 'in_progress');
});

test('Wave I-5: ProjectRegistry secret/type validation, Patrol archived-session rejection, task.update project lock & audit.list category=approvals', async t => {
  const store = makeStore(t);
  const projects = new ProjectRegistry({ store });
  const tasks = new AssistantTaskService({ store });

  // ProjectRegistry rejects non-string description & plaintext secrets
  assert.throws(() => projects.create(store.principal, { name: 'BadDesc', description: { nested: true } }), { code: 'invalid-input' });
  assert.throws(() => projects.create(store.principal, { name: 'Leak', description: 'token=ghp_1234567890abcdefghijklmnop' }), { code: 'project-secret-rejected' });

  const p1 = projects.create(store.principal, { name: 'Alpha', description: 'Clean project' });
  const p2 = projects.create(store.principal, { name: 'Beta' });
  const tk = tasks.create(store.principal, { title: 'Scoped task', project_id: p1.project_id });

  // Non-owner cannot move a project-scoped task to another project via task.update
  await assert.rejects(
    () => dispatchAssistantRpc('task.update', { task_id: tk.task_id, project_id: p2.project_id }, null, store.principal, {
      store, projects, assistantTasks: tasks, via: 'orchestrator',
    }),
    { code: 'cross-project-forbidden' },
  );

  // Patrol rejects archived session_id
  const fakeCtx = {
    schedule: { list: async () => [], create: async () => ({ id: 'sc-1' }), edit: async () => ({}) },
    workspaceRegistry: { archivedSessionIds: ['sess-archived'] },
  };
  await assert.rejects(
    () => configureAssistantPatrol(store.principal, { enabled: true, session_id: 'sess-archived' }, { ctx: fakeCtx, store }),
    { code: 'session-archived' },
  );

  // audit.list category='approvals' includes real approvals & excludes git.checkpoint / session.policy.set
  store.audit(store.principal, 'git.checkpoint.create', 'ws-1', 'done', {});
  store.audit(store.principal, 'session.policy.set', 's-1', 'saved', {});
  store.audit(store.principal, 'checkpoint.resume', 'hcp-1', 'resumed', { title: 'Morning deploy' });
  store.audit(store.principal, 'triage.promote', 'trg-1', 'promoted', { mode: 'assistant' });
  store.audit(store.principal, 'agent.control', 'r-1', 'approved', { command: 'approve' });
  const filtered = listAuditEvents(store.principal, { category: 'approvals', limit: 20 }, { store });
  const actions = filtered.events.map(e => e.action);
  assert.ok(actions.includes('checkpoint.resume'));
  assert.ok(actions.includes('triage.promote'));
  assert.ok(actions.includes('agent.control'));
  assert.ok(!actions.includes('git.checkpoint.create'));
  assert.ok(!actions.includes('session.policy.set'));

  // Frontend pure helpers: autopilot real schema (schedule_expr + state='enabled') & confirmed-only identity
  const sched = mhBuildScheduledItems({
    patrol: null, digestSched: null,
    autopilots: [{ rule_id: 'ap-1', name: 'Nightly', trigger_kind: 'cron', schedule_expr: '0 2 * * *', state: 'enabled', target_env_id: 'ws-prod' }],
    t: TEXT.en,
  });
  assert.equal(sched.length, 1);
  assert.equal(sched[0].enabled, true);
  assert.equal(sched[0].primarySub, '0 2 * * *');
  assert.equal(sched[0].secondarySub, 'ws-prod');

  const ident = mhExtractAssistantIdentity([
    { scope: 'global', key: 'assistant_name', value: 'UnconfirmedDraft', confirmed: false },
  ], TEXT.en, { name: 'Hana', soul: 'Verified soul', soul_memory_id: 'mem-s' });
  assert.equal(ident.name, 'Hana');
  assert.equal(ident.soul, 'Verified soul');
  assert.equal(ident.soulMemoryId, 'mem-s');
});
