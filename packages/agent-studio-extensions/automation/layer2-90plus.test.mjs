// Integration & adversarial tests for Layer 2 >90% capabilities:
// - {{input.*}} + structured <workflow_artifacts> blackboard + subtractive allowed_tools/allowed_mcp
// - Declarative cross-stage review <-> revision loop (verify_ro & <review_verdict>)
// - Isolated parallel worktrees (provision / integrate / cherry_pick conflict / cleanup)
// - M6 Autopilot -> WorkflowEngine convergence (obeying K4 AutopilotRunState FSM)
// - Portable Playbook JSON Bundle export & import (dry-run, overwrite, zero-eval)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  PLAYBOOK_BUNDLE_FORMAT, PlaybookRegistry, ParallelIsolation, ParallelMergeStrategy,
  StageFailurePolicy, StageKind, validatePlaybookSpec,
} from '../../agent-studio-assistant/index.mjs';
import { WorkflowEngine, WorkflowStatus } from '../../agent-studio-assistant/index.mjs';
import { AutopilotService } from './autopilot-service.mjs';
import { AutopilotRunState, AutopilotTemplateKind, AutopilotTriggerKind } from './constants.mjs';
import { AssistantTriageService } from '../../agent-studio-assistant/index.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-l2-90-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('L2-90+: {{input.*}} + <workflow_artifacts> blackboard + subtractive allowed_mcp/allowed_tools', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  playbooks.register(p, {
    playbook_id: 'blackboard-pack',
    name: 'Plan -> Build Blackboard',
    roles: {
      planner: { backend: 'claude-code', read_only: true, allowed_tools: ['Read', 'Grep'], allowed_mcp: ['docs'] },
      coder: { backend: 'codex', read_only: false, allowed_tools: ['Read', 'Edit', 'Bash'] },
    },
    stages: [
      { id: 'plan', kind: StageKind.agent, role: 'planner', outputs: ['design_doc'], prompt_template: 'Goal: {{goal}} | Scope: {{input.scope}}' },
      { id: 'build', kind: StageKind.agent, role: 'coder', depends_on: ['plan'], prompt_template: 'Implement {{artifact.design_doc}} for {{input.target}}' },
    ],
    constraints: { allowed_backends: ['claude-code', 'codex'], max_budget_usd: 5 },
  });

  // Subtractive allowed_mcp check rejects Playbook requesting MCP server absent from Profile
  const rejectedEngine = new WorkflowEngine({
    store, playbooks,
    resolveContext: async () => ({ profileBackends: ['claude-code', 'codex'], profileMcpNames: ['github'] }),
    dispatchAgent: async () => ({ run_id: 'r-never' }),
    waitForRun: async () => ({ ok: true, summary: '' }),
  });
  t.after(() => rejectedEngine.dispose());
  await assert.rejects(
    () => rejectedEngine.startWorkflow(p, { op_id: 'op-mcp-deny', playbook_id: 'blackboard-pack', environment_id: 'ws-1', goal: 'Test' }),
    err => err?.code === 'playbook-privilege-escalation',
  );

  // Valid Profile MCP allows execution and wires inputs + blackboard artifacts + secret redaction
  const calls = [];
  const engine = new WorkflowEngine({
    store, playbooks,
    resolveContext: async () => ({ profileBackends: ['claude-code', 'codex'], profileMcpNames: ['docs', 'github'] }),
    dispatchAgent: async (_p, req) => {
      calls.push(req);
      return { run_id: `run-${calls.length}` };
    },
    waitForRun: async (_p, runId) => {
      if (runId === 'run-1') {
        return {
          ok: true,
          summary: 'Plan ready.\n<workflow_artifacts>{"design_doc":"Add cache layer (redacted ghp_123456789012345678901234567890)"}</workflow_artifacts>',
        };
      }
      return { ok: true, summary: 'Implemented cache layer' };
    },
  });
  t.after(() => engine.dispose());

  const { workflow } = await engine.startWorkflow(p, {
    op_id: 'op-bb-1',
    playbook_id: 'blackboard-pack',
    environment_id: 'ws-1',
    goal: 'Ship caching',
    inputs: { scope: 'auth-service', target: 'redis-v2' },
  });
  await engine.waitForSettled(workflow.workflow_run_id);
  const done = engine.getRun(p, workflow.workflow_run_id);
  assert.equal(done.status, WorkflowStatus.completed);
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /Scope: auth-service/);
  assert.deepEqual(calls[0].allowed_tools, ['Read', 'Grep']);
  assert.deepEqual(calls[0].allowed_mcp, ['docs']);
  assert.match(calls[1].prompt, /Add cache layer/);
  assert.match(calls[1].prompt, /for redis-v2/);
  assert.ok(!String(done.artifacts.design_doc).includes('ghp_123456789012345678901234567890'), 'secret must be redacted from blackboard artifact');
});

test('L2-90+: declarative cross-stage revision loop (verify_ro fail -> implement -> pass, and max_revision_rounds park)', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  const triage = new AssistantTriageService({ store });

  // Invalid forward loop target is rejected at spec validation
  assert.throws(() => validatePlaybookSpec({
    playbook_id: 'bad-loop',
    name: 'Bad Loop',
    roles: { c: { backend: 'claude-code' } },
    stages: [{ id: 's1', kind: StageKind.agent, role: 'c', on_reject_stage: 's2', max_revision_rounds: 1 }],
  }), err => err?.code === 'playbook-invalid');

  playbooks.register(p, {
    playbook_id: 'rev-loop-pack',
    name: 'Coder <-> :ro Verifier Loop',
    roles: {
      coder: { backend: 'claude-code' },
      verifier: { backend: 'codex', read_only: true },
    },
    stages: [
      { id: 'implement', kind: StageKind.agent, role: 'coder', prompt_template: 'Build {{goal}}' },
      {
        id: 'verify', kind: StageKind.verifyRo, role: 'verifier', depends_on: ['implement'],
        prompt_template: 'Verify {{stage.implement.summary}}',
        on_reject_stage: 'implement', max_revision_rounds: 2, on_failure: StageFailurePolicy.parkHuman,
      },
    ],
    constraints: { allowed_backends: ['claude-code', 'codex'], require_ro_verifier: true },
  });

  const coderCalls = [];
  let verifyAttempt = 0;
  const events = [];
  const engine = new WorkflowEngine({
    store, playbooks,
    checkpoints: {
      park: (pr, o) => triage.parkCheckpoint(pr, o),
      resume: (pr, id, o) => triage.resumeCheckpoint(pr, id, o),
      cancel: (pr, id) => triage.cancelCheckpoint(pr, id),
    },
    dispatchAgent: async (_p, req) => { coderCalls.push(req); return { run_id: `c-${coderCalls.length}` }; },
    waitForRun: async () => ({ ok: true, summary: `coder-pass-${coderCalls.length}` }),
    runVerifier: async () => {
      verifyAttempt += 1;
      if (verifyAttempt === 1) return { verdict: 'fail', summary: 'Missing edge-case test for empty input' };
      return { verdict: 'pass', summary: 'All tests green' };
    },
  });
  t.after(() => engine.dispose());
  engine.onEvent(ev => events.push(ev));

  const { workflow } = await engine.startWorkflow(p, {
    op_id: 'op-loop-ok', playbook_id: 'rev-loop-pack', environment_id: 'ws-1', goal: 'Fix parser',
  });
  await engine.waitForSettled(workflow.workflow_run_id);
  const done = engine.getRun(p, workflow.workflow_run_id);
  assert.equal(done.status, WorkflowStatus.completed);
  assert.equal(coderCalls.length, 2);
  assert.notEqual(coderCalls[0].op_id, coderCalls[1].op_id, 'revision round must bump deterministic op_id');
  assert.match(coderCalls[1].prompt, /Revision Round 1\/2/);
  assert.match(coderCalls[1].prompt, /Missing edge-case test for empty input/);
  assert.ok(events.some(e => e.type === 'workflow_revision_loop' && e.round === 1));

  // Exhausting max_revision_rounds parks at human checkpoint cleanly
  const alwaysFail = new WorkflowEngine({
    store, playbooks,
    checkpoints: { park: (pr, o) => triage.parkCheckpoint(pr, o) },
    dispatchAgent: async (_p, req) => ({ run_id: `af-${req.op_id}` }),
    waitForRun: async () => ({ ok: true, summary: 'still broken' }),
    runVerifier: async () => ({ verdict: 'fail', summary: 'Still failing' }),
  });
  t.after(() => alwaysFail.dispose());
  const { workflow: parkedStart } = await alwaysFail.startWorkflow(p, {
    op_id: 'op-loop-park', playbook_id: 'rev-loop-pack', environment_id: 'ws-1', goal: 'Hard bug',
  });
  await alwaysFail.waitForSettled(parkedStart.workflow_run_id);
  const parked = alwaysFail.getRun(p, parkedStart.workflow_run_id);
  assert.equal(parked.status, WorkflowStatus.sleepingAwaitingHuman);
  assert.ok(parked.checkpoint_id);
  assert.equal(parked.artifacts._revisions.verify, 2);
});

test('L2-90+: parallel stage isolation=worktree provisions isolated envs, integrates diffs, cleans up, and fails closed on conflict', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  playbooks.register(p, {
    playbook_id: 'parallel-iso-pack',
    name: 'Isolated Parallel Writers',
    roles: {
      fe: { backend: 'claude-code', read_only: false },
      be: { backend: 'codex', read_only: false },
      audit: { backend: 'codex', read_only: true },
    },
    stages: [
      {
        id: 'fanout', kind: StageKind.parallel,
        isolation: ParallelIsolation.worktree, merge_strategy: ParallelMergeStrategy.diffSummary,
        tasks: [
          { id: 'frontend', role: 'fe', prompt_template: 'FE {{goal}}' },
          { id: 'backend', role: 'be', prompt_template: 'BE {{goal}}' },
          { id: 'ro_check', role: 'audit', prompt_template: 'Check {{goal}}' },
        ],
      },
    ],
    constraints: { allowed_backends: ['claude-code', 'codex'] },
  });

  const provisioned = [];
  const dispatchedEnvs = new Map();
  const cleaned = [];
  const engine = new WorkflowEngine({
    store, playbooks,
    provisionTaskWorkspace: async (_p, req) => {
      const envId = `wt-${req.task_id}`;
      const branch = `wf/test/${req.task_id}`;
      provisioned.push(envId);
      return { environment_id: envId, branch };
    },
    integrateTaskWorkspaces: async (_p, req) => ({
      ok: true, conflicts: [],
      diff_summary: `Integrated ${req.task_workspaces.length} branches cleanly`,
    }),
    cleanupTaskWorkspace: async (_p, req) => { cleaned.push(req.environment_id); },
    dispatchAgent: async (_p, req) => {
      dispatchedEnvs.set(req.label, req.environment_id);
      return { run_id: `r-${req.label}` };
    },
    waitForRun: async () => ({ ok: true, summary: 'done' }),
  });
  t.after(() => engine.dispose());

  const { workflow } = await engine.startWorkflow(p, {
    op_id: 'op-par-1', playbook_id: 'parallel-iso-pack', environment_id: 'ws-base', goal: 'Build feature',
  });
  await engine.waitForSettled(workflow.workflow_run_id);
  const done = engine.getRun(p, workflow.workflow_run_id);
  assert.equal(done.status, WorkflowStatus.completed);
  assert.deepEqual(provisioned.sort(), ['wt-backend', 'wt-frontend']);
  assert.equal(dispatchedEnvs.get('fanout:frontend'), 'wt-frontend');
  assert.equal(dispatchedEnvs.get('fanout:backend'), 'wt-backend');
  assert.equal(dispatchedEnvs.get('fanout:ro_check'), 'ws-base', 'read_only task safely shares base workspace');
  assert.deepEqual(cleaned.sort(), ['wt-backend', 'wt-frontend']);
  assert.equal(done.artifacts.fanout_frontend_branch, 'wf/test/frontend');
  assert.match(done.artifacts.fanout_diff, /Integrated 2 branches/);

  // Conflict under cherry_pick retains worktrees and fails closed (or parks human)
  const conflictCleaned = [];
  const conflictEngine = new WorkflowEngine({
    store, playbooks,
    provisionTaskWorkspace: async (_p, req) => ({ environment_id: `cwt-${req.task_id}`, branch: `wf/c/${req.task_id}` }),
    integrateTaskWorkspaces: async () => ({ ok: false, conflicts: ['backend@abc1234'], diff_summary: 'conflict' }),
    cleanupTaskWorkspace: async (_p, req) => { conflictCleaned.push(req.environment_id); },
    dispatchAgent: async (_p, req) => ({ run_id: `cr-${req.label}` }),
    waitForRun: async () => ({ ok: true, summary: 'done' }),
  });
  t.after(() => conflictEngine.dispose());
  const { workflow: cWf } = await conflictEngine.startWorkflow(p, {
    op_id: 'op-par-conflict', playbook_id: 'parallel-iso-pack', environment_id: 'ws-base', goal: 'Conflicting edits',
  });
  await conflictEngine.waitForSettled(cWf.workflow_run_id);
  const cDone = conflictEngine.getRun(p, cWf.workflow_run_id);
  assert.equal(cDone.status, WorkflowStatus.failed);
  assert.equal(cDone.error_code, 'parallel-merge-conflict');
  assert.equal(conflictCleaned.length, 0, 'conflicting worktrees must be retained for manual resolution');
});

test('L2-90+: M6 Autopilot converges onto Layer 2 WorkflowEngine while obeying K4 AutopilotRunState FSM', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });
  const triage = new AssistantTriageService({ store });

  playbooks.register(p, {
    playbook_id: 'ap-gated-pack',
    name: 'Autopilot Playbook With Gate',
    roles: { builder: { backend: 'claude-code' } },
    stages: [
      { id: 'build', kind: StageKind.agent, role: 'builder', prompt_template: '{{goal}}' },
      { id: 'gate', kind: StageKind.humanGate, depends_on: ['build'], prompt_template: 'Approve {{goal}}' },
    ],
    constraints: { allowed_backends: ['claude-code'] },
  });

  const engine = new WorkflowEngine({
    store, playbooks,
    checkpoints: { park: (pr, o) => triage.parkCheckpoint(pr, o) },
    dispatchAgent: async (_p, req) => ({ run_id: `apwf-${req.op_id}` }),
    waitForRun: async () => ({ ok: true, summary: 'built patch' }),
  });
  t.after(() => engine.dispose());

  const autopilot = new AutopilotService({
    store,
    hosts: { get: () => ({ host_id: 'h1', state: 'ready' }) },
    workspaces: { get: () => ({ workspace_id: 'ws-1', host_id: 'h1', state: 'ready', remote_root: '/repo' }) },
    profiles: {}, daemons: {}, coordinator: {}, credentials: {},
    workflowEngine: engine,
  });
  t.after(() => autopilot.stop());

  const rule = autopilot.createRule(p, {
    name: 'playbook-rule',
    trigger_kind: AutopilotTriggerKind.manual,
    target_env_id: 'ws-1',
    template_kind: AutopilotTemplateKind.coderVerifier,
    template: { prompt: 'Nightly fix', playbook_id: 'ap-gated-pack', workflow_inputs: { branch: 'main' } },
  });
  const triggered = await autopilot.triggerManual(p, { rule_id: rule.rule_id });
  // Wait for async executeRun to settle
  for (let i = 0; i < 40; i++) {
    const cur = autopilot.listRuns(p, { rule_id: rule.rule_id })[0];
    if (cur.state === AutopilotRunState.awaitingHuman) break;
    await new Promise(r => setTimeout(r, 20));
  }
  const finalRun = autopilot.listRuns(p, { rule_id: rule.rule_id })[0];
  assert.equal(finalRun.state, AutopilotRunState.awaitingHuman);
  assert.equal(finalRun.verdict, 'needs_human');
  assert.match(finalRun.summary, /playbook:ap-gated-pack/);
  assert.match(finalRun.summary, /checkpoint:/);
});

test('L2-90+: Playbook bundle export & import (dry-run, skip/overwrite, zero-eval)', t => {
  const store = makeStore(t);
  const p = store.principal;
  const reg = new PlaybookRegistry({ store });
  reg.register(p, {
    playbook_id: 'game-asset-pipe',
    name: 'Game Asset Pipeline',
    roles: { artist: { backend: 'claude-code' } },
    stages: [{ id: 'gen', kind: StageKind.agent, role: 'artist', outputs: ['manifest'], prompt_template: '{{goal}}' }],
    constraints: { allowed_backends: ['claude-code'] },
  });

  const bundle = reg.exportBundle(p);
  assert.equal(bundle.format, PLAYBOOK_BUNDLE_FORMAT);
  assert.equal(bundle.playbooks.length, 1);
  assert.equal(bundle.playbooks[0].playbook_id, 'game-asset-pipe');

  // Dry-run on existing returns action='skip' when overwrite=false
  const preview = reg.importBundle(p, bundle, { dry_run: true, overwrite: false });
  assert.equal(preview.dry_run, true);
  assert.equal(preview.items[0].action, 'skip');

  // Import into fresh store creates cleanly
  const store2 = makeStore(t);
  const reg2 = new PlaybookRegistry({ store: store2 });
  const res = reg2.importBundle(store2.principal, bundle, { overwrite: false });
  assert.equal(res.count, 1);
  assert.equal(reg2.get(store2.principal, 'game-asset-pipe').stages[0].outputs[0], 'manifest');

  // Zero-eval guard blocks executable key inside bundle
  assert.throws(
    () => reg2.importBundle(store2.principal, { playbooks: [{ ...bundle.playbooks[0], playbook_id: 'evil', script: 'rm -rf /' }] }),
    err => err?.code === 'playbook-eval-forbidden',
  );
});
