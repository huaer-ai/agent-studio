// Pure-Node Business Layer 2 tests (N1, Q15, Q16, Q17):
// Declarative zero-eval Playbook validation, subtractive-privilege intersection, detached async WorkflowEngine,
// deterministic op_id restart reconciliation, parallel stages, retry, cancel & zero-process human_gate checkpoints.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  DEFAULT_PLAYBOOK_ID, PlaybookRegistry, StageFailurePolicy, StageKind,
  intersectPlaybookWithPolicy, validatePlaybookSpec,
} from '../../agent-studio-assistant/index.mjs';
import { StageStatus, WorkflowEngine, WorkflowStatus } from '../../agent-studio-assistant/index.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-l2-ext-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  return { store, principal: store.principal };
}

describe('Phase 3.1: Declarative Zero-Eval PlaybookRegistry & Subtractive Privilege (Q15/Q16)', () => {
  it('ships immutable default-general, rejects eval/code keys & bad templates, and enforces subtractive privilege intersection', t => {
    const { store, principal } = makeStore(t);
    const registry = new PlaybookRegistry({ store });

    const def = registry.get(principal, DEFAULT_PLAYBOOK_ID);
    assert.equal(def.builtin, true);
    assert.equal(def.stages.length, 3);
    assert.throws(
      () => registry.remove(principal, DEFAULT_PLAYBOOK_ID),
      err => err instanceof StudioError && err.code === 'playbook-builtin-immutable',
    );

    // Zero-eval guard: rejects script / eval / handler / shell / egress_add / secrets anywhere in spec
    for (const badKey of ['eval', 'script', 'handler', 'shell', 'module', 'egress_add', 'secrets']) {
      assert.throws(
        () => validatePlaybookSpec({
          playbook_id: 'bad-pack', name: 'Bad', roles: { builder: { backend: 'codex' } },
          stages: [{ id: 's1', kind: 'agent', role: 'builder', [badKey]: 'rm -rf /' }],
        }),
        err => err instanceof StudioError && err.code === 'playbook-eval-forbidden',
        `must reject forbidden key ${badKey}`,
      );
    }

    // Rejects arbitrary template expression & forward stage reference
    assert.throws(
      () => validatePlaybookSpec({
        playbook_id: 'bad-tpl', name: 'Bad Tpl', roles: { builder: { backend: 'codex' } },
        stages: [{ id: 's1', kind: 'agent', role: 'builder', prompt_template: '{{process.exit(1)}}' }],
      }),
      err => err instanceof StudioError && err.code === 'playbook-invalid-template',
    );
    assert.throws(
      () => validatePlaybookSpec({
        playbook_id: 'bad-ref', name: 'Bad Ref', roles: { builder: { backend: 'codex' } },
        stages: [{ id: 's1', kind: 'agent', role: 'builder', prompt_template: '{{stage.s2.summary}}' }],
      }),
      err => err instanceof StudioError && err.code === 'playbook-invalid-template',
    );

    // Rejects central dsh backend & auto_push escalation
    assert.throws(
      () => validatePlaybookSpec({
        playbook_id: 'bad-dsh', name: 'Bad DSH', roles: { builder: { backend: 'dsh' } },
        stages: [{ id: 's1', kind: 'agent', role: 'builder' }],
      }),
      err => err instanceof StudioError && err.code === 'playbook-invalid-backend',
    );
    assert.throws(
      () => validatePlaybookSpec({
        playbook_id: 'bad-push', name: 'Bad Push', roles: { builder: { backend: 'codex' } },
        stages: [{ id: 's1', kind: 'agent', role: 'builder' }],
        constraints: { allow_auto_push: true },
      }),
      err => err instanceof StudioError && err.code === 'playbook-privilege-escalation',
    );

    // Register an external vertical Playbook pack purely as declarative data (zero code in Studio kernel)
    const saved = registry.register(principal, {
      playbook_id: 'game-level-pipeline',
      name: 'Game Level Pipeline',
      description: 'External declarative vertical pack',
      roles: {
        designer: { backend: 'claude-code', prompt_prefix: 'Draft level spec.' },
        coder: { backend: 'codex', prompt_prefix: 'Implement level logic.' },
      },
      stages: [
        { id: 'draft', kind: StageKind.agent, role: 'designer', prompt_template: 'Design {{goal}}' },
        { id: 'build', kind: StageKind.agent, role: 'coder', prompt_template: 'Build from {{stage.draft.summary}}', depends_on: ['draft'] },
      ],
      constraints: { max_budget_usd: 5, allowed_backends: ['claude-code', 'codex'], allowed_host_tags: ['gpu'] },
    });
    assert.equal(saved.playbook_id, 'game-level-pipeline');
    assert.equal(registry.list(principal).length, 2);

    // Subtractive-privilege intersection checks
    assert.throws(
      () => intersectPlaybookWithPolicy(saved, { project: { name: 'App', allowed_playbooks: ['default-general'] } }),
      err => err instanceof StudioError && err.code === 'playbook-not-allowed-for-project',
    );
    assert.throws(
      () => intersectPlaybookWithPolicy(saved, { profileBackends: ['codex'] }),
      err => err instanceof StudioError && err.code === 'playbook-privilege-escalation',
    );
    assert.throws(
      () => intersectPlaybookWithPolicy(saved, { project: { name: 'App', allowed_host_tags: ['cpu'] } }),
      err => err instanceof StudioError && err.code === 'playbook-privilege-escalation',
    );
    const eff = intersectPlaybookWithPolicy(saved, {
      project: { name: 'Game', allowed_playbooks: ['game-level-pipeline'], allowed_host_tags: ['gpu', 'arm64'], budget: { hard_daily_usd: 3 } },
      profileBackends: ['claude-code', 'codex', 'opencode'],
    });
    assert.equal(eff.effective_max_budget_usd, 3);
    assert.deepEqual(eff.allowed_host_tags, ['gpu']);
    assert.equal(eff.allow_auto_push, false);
  });
});

describe('Phase 3.2: Detached Async WorkflowEngine, Restart Reconciliation & Overnight Gate (Q15/Q17)', () => {
  it('runs default-general end-to-end with idempotent op_id, :ro verify, zero-process human_gate & TOCTOU resume', async t => {
    const { store, principal } = makeStore(t);
    const playbooks = new PlaybookRegistry({ store });
    const parkedCheckpoints = new Map();
    const dispatched = [];
    const verified = [];

    const engine = new WorkflowEngine({
      store,
      playbooks,
      resolveContext: async () => ({ gitRef: 'feat/p3', headSha: '1111111111111111111111111111111111111111', project: { project_id: 'prj_1', name: 'Core' } }),
      dispatchAgent: async (_p, opts) => {
        dispatched.push(opts);
        return { run_id: `run-${dispatched.length}` };
      },
      waitForRun: async (_p, runId) => ({ ok: true, summary: `Completed ${runId}` }),
      runVerifier: async (_p, opts) => {
        verified.push(opts);
        return { verdict: 'pass', summary: 'All 12 tests green' };
      },
      checkpoints: {
        park: (_p, opts) => {
          const cp = { checkpoint_id: `hcp-${parkedCheckpoints.size + 1}`, ...opts };
          parkedCheckpoints.set(cp.checkpoint_id, cp);
          return cp;
        },
        resume: (_p, id, opts) => {
          const cp = parkedCheckpoints.get(id);
          if (cp?.expected_head_sha && opts?.currentHeadSha && cp.expected_head_sha !== opts.currentHeadSha) {
            throw new StudioError('checkpoint-head-drift', 'head moved');
          }
          return { checkpoint: cp };
        },
        cancel: (_p, id) => { parkedCheckpoints.delete(id); },
      },
    });
    t.after(() => engine.dispose());

    const started = await engine.startWorkflow(principal, {
      op_id: 'wf-op-1',
      playbook_id: DEFAULT_PLAYBOOK_ID,
      environment_id: 'ws-1',
      goal: 'Add rate limiter middleware',
    });
    assert.equal(started.idempotent_replay, false);
    assert.ok(started.workflow.workflow_run_id);

    // Duplicate start with same op_id returns existing workflow without spawning duplicate runs
    const replay = await engine.startWorkflow(principal, { op_id: 'wf-op-1', goal: 'Add rate limiter middleware' });
    assert.equal(replay.idempotent_replay, true);
    assert.equal(replay.workflow.workflow_run_id, started.workflow.workflow_run_id);

    await engine.waitForSettled(started.workflow.workflow_run_id);
    const sleeping = engine.getRun(principal, started.workflow.workflow_run_id);
    assert.equal(sleeping.status, WorkflowStatus.sleepingAwaitingHuman);
    assert.ok(sleeping.checkpoint_id, 'human_gate must park a real zero-process HumanCheckpoint');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].op_id, `wf:${sleeping.workflow_run_id}:implement:a1`);
    assert.equal(verified.length, 1);
    assert.match(verified[0].prompt, /Completed run-1/);

    // Morning TOCTOU guard blocks resume if HEAD moved
    await assert.rejects(
      () => engine.resumeWorkflow(principal, sleeping.workflow_run_id, { currentHeadSha: '2222222222222222222222222222222222222222' }),
      err => err instanceof StudioError && err.code === 'checkpoint-head-drift',
    );

    // Matching HEAD resumes and finishes workflow cleanly
    await engine.resumeWorkflow(principal, sleeping.workflow_run_id, { currentHeadSha: '1111111111111111111111111111111111111111' });
    await engine.waitForSettled(sleeping.workflow_run_id);
    const done = engine.getRun(principal, sleeping.workflow_run_id);
    assert.equal(done.status, WorkflowStatus.completed);
    assert.equal(done.stages.every(s => s.status === StageStatus.completed), true);
  });

  it('reconciles persisted running workflows across restart without duplicating active remote runs, plus supports parallel & retry', async t => {
    const { store, principal } = makeStore(t);
    const playbooks = new PlaybookRegistry({ store });
    playbooks.register(principal, {
      playbook_id: 'restart-parallel-pack',
      name: 'Restart + Parallel Pack',
      roles: {
        coder: { backend: 'claude-code' },
        reviewer: { backend: 'codex' },
      },
      stages: [
        { id: 'step1', kind: StageKind.agent, role: 'coder', prompt_template: 'Step 1: {{goal}}' },
        {
          id: 'fanout', kind: StageKind.parallel, depends_on: ['step1'],
          tasks: [
            { id: 't1', role: 'coder', prompt_template: 'Sub A using {{stage.step1.summary}}' },
            { id: 't2', role: 'reviewer', prompt_template: 'Sub B using {{stage.step1.summary}}' },
          ],
        },
        { id: 'flaky', kind: StageKind.agent, role: 'reviewer', prompt_template: 'Final check', on_failure: StageFailurePolicy.retryStage, max_retries: 1 },
      ],
    });

    // Engine 1 starts step1, persists remote_run_id, then "crashes" (disposes while waitForRun is still hanging)
    let dispatchesE1 = 0;
    const engine1 = new WorkflowEngine({
      store, playbooks,
      dispatchAgent: async () => { dispatchesE1 += 1; return { run_id: 'run-persisted-1' }; },
      waitForRun: () => new Promise(() => {}), // hangs to simulate process crash mid-stage
    });
    const { workflow } = await engine1.startWorkflow(principal, { op_id: 'op-crash', playbook_id: 'restart-parallel-pack', environment_id: 'ws-1', goal: 'Ship feature' });
    for (let i = 0; i < 30; i++) {
      if (engine1.getRun(principal, workflow.workflow_run_id).stages[0].remote_run_id) break;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(dispatchesE1, 1);
    engine1.dispose();

    // Engine 2 boots on the same SQLite DB: inspectRun reports 'run-persisted-1' finished -> ZERO duplicate step1 dispatch!
    const dispatchesE2 = [];
    let flakyAttempt = 0;
    const engine2 = new WorkflowEngine({
      store, playbooks,
      inspectRun: async (_p, runId) => (runId === 'run-persisted-1' ? { done: true, ok: true, summary: 'Step 1 recovered' } : { missing: true }),
      dispatchAgent: async (_p, opts) => {
        dispatchesE2.push(opts);
        return { run_id: `run-e2-${dispatchesE2.length}` };
      },
      waitForRun: async (_p, runId) => {
        if (runId === 'run-e2-3') {
          flakyAttempt += 1;
          return { ok: false, error: 'transient failure' };
        }
        return { ok: true, summary: `ok:${runId}` };
      },
    });
    t.after(() => engine2.dispose());

    const reconciled = engine2.reconcilePendingRuns(principal);
    assert.deepEqual(reconciled, [workflow.workflow_run_id]);
    await engine2.waitForSettled(workflow.workflow_run_id);

    const finalWf = engine2.getRun(principal, workflow.workflow_run_id);
    assert.equal(finalWf.status, WorkflowStatus.completed);
    assert.equal(flakyAttempt, 1, 'flaky stage should fail once and succeed on deterministic retry a2');
    // Engine 2 dispatched: fanout:t1, fanout:t2, flaky:a1, flaky:a2 -> NEVER re-dispatched step1!
    assert.equal(dispatchesE2.length, 4);
    assert.equal(dispatchesE2.some(d => d.op_id.includes(':step1:')), false, 'step1 must NOT be re-dispatched after restart');
    assert.ok(dispatchesE2.some(d => d.op_id.endsWith(':flaky:a2')), 'retry must use deterministic attempt a2 op_id');
  });
});
