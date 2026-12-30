// Business Layer 2 Detached Async Persistent Generic Orchestration Engine (Q15, Q16, Q17).
// - startWorkflow returns `workflow_run_id` immediately (detached from tool.execute lifecycle).
// - Crash-safe deterministic `op_id` reuse delegated to `workflow-stage-runner.mjs`.
// - Atomic CAS + AbortController on cancelWorkflow / resumeWorkflow / #driveRun (zero resurrection or orphan runs).
// - Enforces `depends_on`, `allowed_host_tags`, `effective_max_budget_usd`, and zero-process `sleeping_awaiting_human`.
import { fields, id, now, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { DEFAULT_PLAYBOOK_ID, StageFailurePolicy, StageKind, intersectPlaybookWithPolicy } from './playbook-registry.mjs';
import {
  StageStatus, TERMINAL_WORKFLOW_STATUSES, WorkflowStatus, applyWorkflowResumeCas,
  assertHostTagsAllowed, assertOpIdReplayConsistent, collectCancellableRunIds,
  computeEffectiveLivePolicy, ensureWorkflowTables, expireWorkflowOnCheckpoint,
  formatWorkflowRow, renderStageTemplate, safeJsonParse, sanitizeOutputText, validateWorkflowInputs,
} from './workflow-helpers.mjs';
import { executeWorkflowStage } from './workflow-stage-runner.mjs';
import { applyRevisionLoopback, extractStageArtifacts, mergeBlackboardArtifacts } from './workflow-blackboard.mjs';

export { StageStatus, WorkflowStatus };
const NON_RETRYABLE_STAGE_ERRORS = new Set([
  'budget-limit-exceeded', 'agent-dispatch-unavailable', 'verifier-unavailable', 'host-tag-forbidden',
  'playbook-host-tag-forbidden', 'playbook-privilege-escalation', 'parallel-isolation-unavailable', 'parallel-merge-conflict', 'cancelled',
]);

export class WorkflowEngine {
  #store; #playbooks; #dispatchAgent; #waitForRun; #inspectRun; #cancelRun;
  #runVerifier; #checkpoints; #budgetGuard; #resolveContext; #worktreePorts;
  #activeDrivers = new Map(); #listeners = new Set(); #ready = false; #disposed = false;

  onEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  #emit(ev) {
    for (const fn of [...this.#listeners]) {
      try { fn(ev); } catch (err) { console.warn('workflowEngine listener error:', err?.message ?? err); }
    }
  }

  constructor({
    store, playbooks, dispatchAgent, waitForRun, inspectRun = null, cancelRun = null,
    runVerifier = null, checkpoints = null, budgetGuard = null, resolveContext = null,
    provisionTaskWorkspace = null, integrateTaskWorkspaces = null, cleanupTaskWorkspace = null,
  } = {}) {
    this.#store = store; this.#playbooks = playbooks; this.#dispatchAgent = dispatchAgent;
    this.#waitForRun = waitForRun; this.#inspectRun = inspectRun; this.#cancelRun = cancelRun;
    this.#runVerifier = runVerifier; this.#checkpoints = checkpoints;
    this.#budgetGuard = budgetGuard; this.#resolveContext = resolveContext;
    this.#worktreePorts = { provisionTaskWorkspace, integrateTaskWorkspaces, cleanupTaskWorkspace };
    if (store?.db) this.#ensure();
  }

  #ensure() {
    if (this.#ready) return true;
    requireThat(Boolean(this.#store?.db && typeof this.#store.db.exec === 'function'), 'store-unavailable', 'SQLite store is not mounted');
    ensureWorkflowTables(this.#store);
    this.#ready = true;
    return true;
  }

  #stagesFor(workflowRunId) {
    return this.#store.db.prepare('SELECT * FROM studio_workflow_stages WHERE workflow_run_id=? ORDER BY stage_index ASC').all(workflowRunId);
  }

  #rawRun(principal, workflowRunId) {
    this.#ensure();
    const row = this.#store.db.prepare('SELECT * FROM studio_workflow_runs WHERE workflow_run_id=? AND principal_id=?')
      .get(text(workflowRunId, 'workflow_run_id', 128), principal);
    requireThat(Boolean(row), 'workflow-not-found', `workflow run ${workflowRunId} not found`);
    return row;
  }

  #isStillRunning(workflowRunId) {
    if (this.#disposed) return false;
    const r = this.#store.db.prepare('SELECT workflow_status FROM studio_workflow_runs WHERE workflow_run_id=?').get(workflowRunId);
    return r?.workflow_status === WorkflowStatus.running;
  }

  getRun(principal, workflowRunId) {
    const row = this.#rawRun(principal, workflowRunId);
    return formatWorkflowRow(row, this.#stagesFor(row.workflow_run_id));
  }

  listRuns(principal, { project_id = null, statusFilter = null, limit = 50 } = {}) {
    if (!this.#store?.db || typeof this.#store.db.exec !== 'function') return [];
    this.#ensure();
    const clauses = ['principal_id=?'];
    const params = [principal];
    if (project_id) { clauses.push('project_id=?'); params.push(project_id); }
    if (statusFilter && statusFilter !== 'all') { clauses.push('workflow_status=?'); params.push(statusFilter); }
    const safeLimit = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
    return this.#store.db
      .prepare(`SELECT * FROM studio_workflow_runs WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, safeLimit)
      .map(r => formatWorkflowRow(r, this.#stagesFor(r.workflow_run_id)));
  }

  async startWorkflow(principal, input = {}) {
    this.#ensure();
    fields(input, ['op_id', 'playbook_id', 'project_id', 'environment_id', 'goal', 'inputs'], ['goal']);
    const opId = input.op_id ? text(input.op_id, 'op_id', 160) : id('wfop');
    const existing = this.#store.db.prepare('SELECT * FROM studio_workflow_runs WHERE principal_id=? AND op_id=?').get(principal, opId);
    if (existing?.workflow_run_id) {
      assertOpIdReplayConsistent(existing, input);
      return { workflow: this.getRun(principal, existing.workflow_run_id), idempotent_replay: true };
    }

    const playbookId = input.playbook_id ? text(input.playbook_id, 'playbook_id', 64) : DEFAULT_PLAYBOOK_ID;
    const playbook = this.#playbooks.get(principal, playbookId);
    requireThat(typeof input.goal === 'string' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input.goal), 'invalid-input', 'goal must be a valid string');
    const goal = sanitizeOutputText(input.goal.trim(), 4000);
    requireThat(goal.length >= 1 && goal.length <= 4000, 'invalid-input', 'goal must be 1..4000 chars');
    const envId = input.environment_id ? text(input.environment_id, 'environment_id', 128) : null;
    if (playbook.stages.some(s => s.kind !== StageKind.humanGate)) {
      requireThat(Boolean(envId), 'invalid-input', `playbook "${playbookId}" requires environment_id`);
    }
    const inputsJson = validateWorkflowInputs(input.inputs);
    const resolvedCtx = (await this.#resolveContext?.(principal, { project_id: input.project_id ?? null, environment_id: envId })) ?? {};
    const project = resolvedCtx.project ?? null;
    const projectId = project?.project_id ?? (input.project_id ? text(input.project_id, 'project_id', 128) : null);
    const policy = intersectPlaybookWithPolicy(playbook, { project, profileBackends: resolvedCtx.profileBackends ?? null, profileMcpNames: resolvedCtx.profileMcpNames ?? null });
    assertHostTagsAllowed(policy.allowed_host_tags, resolvedCtx.hostTags);

    const startHold = this.#budgetGuard?.checkAndReserve?.({
      principal, project_id: projectId, environment_id: envId, source: 'workflow_start', ref_id: opId,
    });
    const wfId = id('wfr');
    const ts = now();
    try {
      const write = () => {
        this.#store.db.prepare(`
          INSERT INTO studio_workflow_runs(
            workflow_run_id, principal_id, op_id, project_id, environment_id, playbook_id,
            playbook_snapshot_json, policy_json, goal, inputs_json, artifacts_json,
            workflow_status, current_stage_id, started_at, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?)
        `).run(wfId, principal, opId, projectId, envId, playbook.playbook_id, JSON.stringify(playbook), JSON.stringify(policy), goal, inputsJson, '{}', playbook.stages[0].id, ts, ts, ts);
        const stStmt = this.#store.db.prepare(`
          INSERT INTO studio_workflow_stages(
            stage_exec_id, workflow_run_id, stage_id, stage_index, kind, stage_status, attempt, task_state_json, updated_at
          ) VALUES(?,?,?,?,?,'pending',0,'{}',?)
        `);
        playbook.stages.forEach((st, idx) => stStmt.run(id('wfs'), wfId, st.id, idx, st.kind, ts));
      };
      if (typeof this.#store.transaction === 'function') this.#store.transaction(write);
      else write();
      this.#store.audit?.(principal, 'workflow.start', wfId, WorkflowStatus.running, { playbook_id: playbook.playbook_id, project_id: projectId });
    } catch (err) {
      startHold?.release?.();
      if (/UNIQUE constraint failed/i.test(String(err?.message ?? ''))) {
        const raced = this.#store.db.prepare('SELECT * FROM studio_workflow_runs WHERE principal_id=? AND op_id=?').get(principal, opId);
        if (raced?.workflow_run_id) {
          assertOpIdReplayConsistent(raced, input);
          return { workflow: this.getRun(principal, raced.workflow_run_id), idempotent_replay: true };
        }
      }
      throw err;
    }
    this.#launchDriver(principal, wfId, startHold);
    return { workflow: this.getRun(principal, wfId), idempotent_replay: false };
  }

  reconcilePendingRuns(principal, { environment_id = null, envlessOnly = false } = {}) {
    if (this.#disposed || !this.#store?.db || typeof this.#store.db.exec !== 'function') return [];
    this.#ensure();
    const clauses = ['principal_id=?', "workflow_status IN ('queued','running')"];
    const params = [principal];
    if (environment_id) { clauses.push('environment_id=?'); params.push(environment_id); }
    else if (envlessOnly) { clauses.push('environment_id IS NULL'); }
    const rows = this.#store.db.prepare(`SELECT workflow_run_id FROM studio_workflow_runs WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`).all(...params);
    const resumed = [];
    for (const r of rows) {
      this.#launchDriver(principal, r.workflow_run_id, null);
      resumed.push(r.workflow_run_id);
    }
    return resumed;
  }

  async resumeWorkflow(principal, workflowRunId, { currentHeadSha = null, currentGitRef = null, allow_head_drift = false } = {}) {
    const row = this.#rawRun(principal, workflowRunId);
    requireThat(row.workflow_status === WorkflowStatus.sleepingAwaitingHuman, 'workflow-not-sleeping', `workflow ${row.workflow_run_id} is ${row.workflow_status}`);
    // L2-01: re-verify live Playbook x Project x Profile policy intersection BEFORE waking from overnight sleep.
    const playbook = safeJsonParse(row.playbook_snapshot_json, null);
    requireThat(Boolean(playbook && Array.isArray(playbook.stages)), 'corrupt-workflow-snapshot', `workflow ${row.workflow_run_id} has corrupt playbook snapshot`);
    let liveCtx = null;
    if (this.#resolveContext) {
      liveCtx = (await this.#resolveContext(principal, { project_id: row.project_id, environment_id: row.environment_id })) ?? {};
      computeEffectiveLivePolicy(playbook, safeJsonParse(row.policy_json, {}), liveCtx, intersectPlaybookWithPolicy);
    }
    const effectiveHeadSha = currentHeadSha ?? liveCtx?.headSha ?? null;
    const effectiveGitRef = currentGitRef ?? liveCtx?.gitRef ?? null;
    const expireWorkflow = (_cp, ts) => expireWorkflowOnCheckpoint(this.#store, principal, row.workflow_run_id, ts);
    const applyWorkflowCas = ts => applyWorkflowResumeCas(
      this.#store, principal, row.workflow_run_id, this.#stagesFor(row.workflow_run_id), ts, { humanGateKind: StageKind.humanGate },
    );
    let resumeHold = null;
    if (row.checkpoint_id && this.#checkpoints?.resume) {
      let casAppliedInTx = false;
      const res = await this.#checkpoints.resume(principal, row.checkpoint_id, {
        currentHeadSha: effectiveHeadSha, currentGitRef: effectiveGitRef, allow_head_drift, budgetGuard: this.#budgetGuard,
        beforeCommit: ts => { applyWorkflowCas(ts); casAppliedInTx = true; },
        onExpired: expireWorkflow, onResume: (_cp, ctx) => { ctx?.retainHold?.(); return null; },
      });
      resumeHold = res?.hold ?? null;
      if (!casAppliedInTx) {
        try { const ts = now(); typeof this.#store.transaction === 'function' ? this.#store.transaction(() => applyWorkflowCas(ts)) : applyWorkflowCas(ts); }
        catch (err) { resumeHold?.release?.(); throw err; }
      }
    } else {
      resumeHold = this.#budgetGuard?.checkAndReserve?.({ principal, project_id: row.project_id, environment_id: row.environment_id, source: 'workflow_resume', ref_id: row.workflow_run_id });
      try { const ts = now(); typeof this.#store.transaction === 'function' ? this.#store.transaction(() => applyWorkflowCas(ts)) : applyWorkflowCas(ts); }
      catch (err) { resumeHold?.release?.(); throw err; }
    }
    this.#store.audit?.(principal, 'workflow.resume', row.workflow_run_id, WorkflowStatus.running, { checkpoint_id: row.checkpoint_id });
    this.#emit({ type: 'workflow_resumed', workflow_run_id: row.workflow_run_id, project_id: row.project_id ?? null, environment_id: row.environment_id ?? null, checkpoint_id: row.checkpoint_id ?? null });
    this.#launchDriver(principal, row.workflow_run_id, resumeHold);
    return { workflow: this.getRun(principal, row.workflow_run_id) };
  }

  async cancelWorkflow(principal, workflowRunId) {
    const row = this.#rawRun(principal, workflowRunId);
    if (TERMINAL_WORKFLOW_STATUSES.has(row.workflow_status)) return { workflow: this.getRun(principal, row.workflow_run_id) };
    const ts = now();
    const stages = this.#stagesFor(row.workflow_run_id);
    this.#store.db.prepare(
      "UPDATE studio_workflow_runs SET workflow_status='cancelled', finished_at=?, updated_at=? WHERE workflow_run_id=? AND principal_id=? AND workflow_status NOT IN ('completed','failed','cancelled')",
    ).run(ts, ts, row.workflow_run_id, principal);
    this.#store.db.prepare(
      "UPDATE studio_workflow_stages SET stage_status='cancelled', finished_at=?, updated_at=? WHERE workflow_run_id=? AND stage_status IN ('pending','running','sleeping_awaiting_human')",
    ).run(ts, ts, row.workflow_run_id);
    this.#activeDrivers.get(row.workflow_run_id)?.controller?.abort();
    if (row.checkpoint_id && this.#checkpoints?.cancel) {
      try { this.#checkpoints.cancel(principal, row.checkpoint_id); }
      catch (err) { console.warn('agent-studio: workflow cancel checkpoint skipped:', err?.message ?? err); }
    }
    const toCancel = collectCancellableRunIds(stages);
    if (this.#cancelRun) {
      for (const rid of toCancel) {
        try { await this.#cancelRun(principal, rid); }
        catch (err) { console.warn('agent-studio: workflow cancel remote run skipped:', err?.message ?? err); }
      }
    }
    this.#store.audit?.(principal, 'workflow.cancel', row.workflow_run_id, WorkflowStatus.cancelled, {});
    this.#emit({ type: 'workflow_cancelled', workflow_run_id: row.workflow_run_id, project_id: row.project_id ?? null, environment_id: row.environment_id ?? null, checkpoint_id: row.checkpoint_id ?? null });
    return { workflow: this.getRun(principal, row.workflow_run_id) };
  }

  findRunByOpId(principal, opId) {
    if (!opId || !this.#store?.db || typeof this.#store.db.prepare !== 'function') return null;
    this.#ensure();
    const row = this.#store.db
      .prepare('SELECT * FROM studio_workflow_runs WHERE principal_id=? AND op_id=?')
      .get(principal, String(opId));
    return row ? formatWorkflowRow(row, this.#stagesFor(row.workflow_run_id)) : null;
  }

  async waitForSettled(workflowRunId) { const entry = this.#activeDrivers.get(workflowRunId); if (entry?.promise) await entry.promise; }
  dispose() { this.#disposed = true; for (const entry of this.#activeDrivers.values()) entry.controller.abort(); }

  #launchDriver(principal, workflowRunId, initialHold = null) {
    if (this.#disposed || this.#activeDrivers.has(workflowRunId)) {
      initialHold?.release?.();
      return;
    }
    const controller = new AbortController();
    const entry = { promise: null, controller };
    entry.promise = Promise.resolve()
      .then(() => this.#driveRun(principal, workflowRunId, controller.signal, initialHold, entry))
      .catch(err => { console.warn('agent-studio: workflow driver unexpected failure:', err?.message ?? err); })
      .finally(() => {
        initialHold?.release?.();
        if (this.#activeDrivers.get(workflowRunId) === entry) this.#activeDrivers.delete(workflowRunId);
      });
    this.#activeDrivers.set(workflowRunId, entry);
  }

  #failWorkflowCas(principal, workflowRunId, stageRow, { errorCode, error, summary, verdict }) {
    if (!this.#isStillRunning(workflowRunId)) return;
    const ts = now();
    const changes = this.#store.db.prepare(
      "UPDATE studio_workflow_runs SET workflow_status='failed', error_code=?, error_message=?, finished_at=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'",
    ).run(errorCode || 'workflow-stage-failed', sanitizeOutputText(error ?? 'stage failed', 500), ts, ts, workflowRunId).changes;
    if (changes !== 1) return;
    if (stageRow) {
      this.#store.db.prepare(
        "UPDATE studio_workflow_stages SET stage_status='failed', output_summary=?, verdict=?, error_message=?, finished_at=?, updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
      ).run(sanitizeOutputText(summary ?? ''), verdict ?? 'fail', sanitizeOutputText(error ?? 'stage failed', 500), ts, ts, stageRow.stage_exec_id);
    }
    this.#store.audit?.(principal, 'workflow.failed', workflowRunId, WorkflowStatus.failed, { stage_id: stageRow?.stage_id ?? null, error_code: errorCode || 'workflow-stage-failed' });
    const meta = this.#store.db.prepare('SELECT project_id, environment_id FROM studio_workflow_runs WHERE workflow_run_id=?').get(workflowRunId);
    this.#emit({ type: 'workflow_failed', workflow_run_id: workflowRunId, project_id: meta?.project_id ?? null, environment_id: meta?.environment_id ?? null, stage_id: stageRow?.stage_id ?? null, error_code: errorCode || 'workflow-stage-failed', error: sanitizeOutputText(error ?? 'stage failed', 300) });
  }

  #stageRunnerCtx() {
    return {
      store: this.#store, dispatchAgent: this.#dispatchAgent, waitForRun: this.#waitForRun,
      inspectRun: this.#inspectRun, cancelRun: this.#cancelRun, runVerifier: this.#runVerifier,
      budgetGuard: this.#budgetGuard, ...this.#worktreePorts,
      stagesFor: id => this.#stagesFor(id), isDisposed: () => this.#disposed, isStillRunning: id => this.#isStillRunning(id),
    };
  }

  async #driveRun(principal, workflowRunId, signal, initialHold, driverEntry = null) {
    let pendingInitialHold = initialHold;
    const releaseInitialHold = () => { if (pendingInitialHold) { pendingInitialHold.release?.(); pendingInitialHold = null; } };
    while (!this.#disposed && !signal.aborted) {
      const row = this.#store.db.prepare('SELECT * FROM studio_workflow_runs WHERE workflow_run_id=?').get(workflowRunId);
      if (!row || row.workflow_status !== WorkflowStatus.running) return;
      const playbook = safeJsonParse(row.playbook_snapshot_json, null);
      const storedPolicy = safeJsonParse(row.policy_json, {});
      const artifacts = safeJsonParse(row.artifacts_json, {});
      const stages = this.#stagesFor(workflowRunId);
      const nextStageRow = stages.find(s => s.stage_status === StageStatus.running || s.stage_status === StageStatus.pending);
      if (!nextStageRow) {
        const ts = now();
        const doneChanges = this.#store.db.prepare(
          "UPDATE studio_workflow_runs SET workflow_status='completed', current_stage_id=NULL, finished_at=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'",
        ).run(ts, ts, workflowRunId).changes;
        if (doneChanges === 1) {
          this.#store.audit?.(principal, 'workflow.complete', workflowRunId, WorkflowStatus.completed, {});
          this.#emit({ type: 'workflow_completed', workflow_run_id: workflowRunId, project_id: row.project_id ?? null, environment_id: row.environment_id ?? null });
        }
        return;
      }
      if (!playbook || !Array.isArray(playbook.stages)) {
        this.#failWorkflowCas(principal, workflowRunId, nextStageRow, { errorCode: 'corrupt-workflow-snapshot', error: 'workflow playbook snapshot is corrupt' });
        return;
      }

      const spec = playbook.stages.find(s => s.id === nextStageRow.stage_id);
      if (!spec) {
        this.#failWorkflowCas(principal, workflowRunId, nextStageRow, { errorCode: 'corrupt-workflow-snapshot', error: `stage "${nextStageRow.stage_id}" missing from playbook snapshot` });
        return;
      }
      const stagesById = Object.fromEntries(stages.map(s => [s.stage_id, s]));
      for (const depId of spec.depends_on ?? []) {
        if (stagesById[depId]?.stage_status !== StageStatus.completed) {
          this.#failWorkflowCas(principal, workflowRunId, nextStageRow, { errorCode: 'dependency-unsatisfied', error: `dependency stage "${depId}" is not completed` });
          return;
        }
      }

      let resolvedCtx = {};
      let policy = storedPolicy;
      try {
        resolvedCtx = (await this.#resolveContext?.(principal, { project_id: row.project_id, environment_id: row.environment_id })) ?? {};
        if (this.#disposed || signal.aborted || !this.#isStillRunning(workflowRunId)) return;
        policy = computeEffectiveLivePolicy(playbook, storedPolicy, resolvedCtx, intersectPlaybookWithPolicy);
      } catch (err) {
        this.#failWorkflowCas(principal, workflowRunId, nextStageRow, { errorCode: err.code || 'playbook-privilege-escalation', error: err.message });
        return;
      }
      const wfSpent = Number(artifacts._spent_usd || 0);
      if (policy.effective_max_budget_usd > 0 && wfSpent >= policy.effective_max_budget_usd) {
        this.#failWorkflowCas(principal, workflowRunId, nextStageRow, {
          errorCode: 'workflow-budget-exceeded',
          error: `workflow budget cap reached ($${wfSpent.toFixed(4)} / $${policy.effective_max_budget_usd.toFixed(2)})`,
        });
        return;
      }

      const inputs = safeJsonParse(row.inputs_json, {});
      const renderedPrompt = renderStageTemplate(spec.prompt_template, {
        goal: row.goal, projectName: resolvedCtx.project?.name ?? '', inputs, stagesById, artifacts,
      });
      this.#store.db.prepare("UPDATE studio_workflow_runs SET current_stage_id=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'")
        .run(spec.id, now(), workflowRunId);

      const outcome = await executeWorkflowStage(this.#stageRunnerCtx(), {
        principal, row, playbook, spec, stageRow: nextStageRow, renderedPrompt, resolvedCtx, inputs, artifacts, signal, releaseInitialHold,
      });
      if (this.#disposed || signal.aborted || !this.#isStillRunning(workflowRunId)) return;

      const stageArts = { ...(outcome.extraArtifacts ?? {}), ...(outcome.status === StageStatus.completed ? extractStageArtifacts(outcome.summary, spec.outputs) : {}) };
      const nextArts = mergeBlackboardArtifacts(artifacts, {
        ...stageArts,
        ...(outcome.costUsd > 0 ? { _spent_usd: Math.round((wfSpent + outcome.costUsd) * 1e6) / 1e6 } : {}),
      });
      if (outcome.costUsd > 0 || Object.keys(stageArts).length > 0) {
        this.#store.db.prepare("UPDATE studio_workflow_runs SET artifacts_json=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'")
          .run(JSON.stringify(nextArts), now(), workflowRunId);
      }
      if (outcome.status === StageStatus.sleepingAwaitingHuman) {
        await this.#parkForHuman(principal, row, nextStageRow, outcome.title, outcome.summary, renderedPrompt, resolvedCtx, driverEntry);
        return;
      }
      if (outcome.status === StageStatus.completed) {
        const ts = now();
        this.#store.db.prepare(
          "UPDATE studio_workflow_stages SET stage_status='completed', output_summary=?, verdict=?, error_message=NULL, finished_at=?, updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
        ).run(sanitizeOutputText(outcome.summary ?? ''), outcome.verdict ?? null, ts, ts, nextStageRow.stage_exec_id);
        this.#emit({ type: 'stage_completed', workflow_run_id: workflowRunId, stage_id: nextStageRow.stage_id });
        continue;
      }

      const usedRevs = Number(nextArts?._revisions?.[spec.id] || 0);
      if (spec.on_reject_stage && !NON_RETRYABLE_STAGE_ERRORS.has(outcome.errorCode) && usedRevs < (spec.max_revision_rounds ?? 0)) {
        const nextRound = usedRevs + 1;
        const looped = applyRevisionLoopback(this.#store, workflowRunId, {
          stages, targetStageId: spec.on_reject_stage, currentStageRow: nextStageRow, artifacts: nextArts,
          feedback: outcome.error || outcome.summary || `Stage "${spec.id}" rejected`, nextRound, maxRounds: spec.max_revision_rounds,
        });
        if (looped) {
          this.#store.audit?.(principal, 'workflow.revision_loop', workflowRunId, WorkflowStatus.running, { from_stage: spec.id, to_stage: spec.on_reject_stage, round: nextRound });
          this.#emit({ type: 'workflow_revision_loop', workflow_run_id: workflowRunId, from_stage: spec.id, to_stage: spec.on_reject_stage, round: nextRound, max_rounds: spec.max_revision_rounds });
          continue;
        }
      }

      const ts = now();
      const consumedAttempt = Math.max(1, Number(nextStageRow.attempt || 0));
      const canRetry = !NON_RETRYABLE_STAGE_ERRORS.has(outcome.errorCode)
        && spec.on_failure === StageFailurePolicy.retryStage
        && consumedAttempt <= spec.max_retries;
      if (canRetry) {
        this.#store.db.prepare(
          "UPDATE studio_workflow_stages SET stage_status='pending', attempt=MAX(attempt,?), remote_run_id=NULL, deterministic_op_id=NULL, task_state_json='{}', error_message=?, updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
        ).run(consumedAttempt, sanitizeOutputText(outcome.error ?? 'stage failed', 500), ts, nextStageRow.stage_exec_id);
        continue;
      }
      if (spec.on_failure === StageFailurePolicy.parkHuman) {
        this.#store.db.prepare(
          "UPDATE studio_workflow_stages SET output_summary=?, verdict=?, error_message=?, updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
        ).run(sanitizeOutputText(outcome.summary ?? ''), outcome.verdict ?? 'needs_human', sanitizeOutputText(outcome.error ?? '', 500), ts, nextStageRow.stage_exec_id);
        await this.#parkForHuman(principal, row, nextStageRow, `Stage "${spec.name}" needs review`, outcome.error || outcome.summary || 'Stage requires human decision', renderedPrompt, resolvedCtx, driverEntry);
        return;
      }
      this.#failWorkflowCas(principal, workflowRunId, nextStageRow, outcome);
      return;
    }
  }

  async #parkForHuman(principal, row, stageRow, title, summary, resumePrompt, resolvedCtx, driverEntry = null) {
    if (!this.#isStillRunning(row.workflow_run_id)) return;
    // L1-03: capture fresh post-stage (gitRef, headSha) at park time rather than stale pre-stage snapshot.
    const freshCtx = (await this.#resolveContext?.(principal, { project_id: row.project_id, environment_id: row.environment_id })) ?? resolvedCtx;
    if (!this.#isStillRunning(row.workflow_run_id)) return;
    const ts = now();
    let cpId = null;
    if (this.#checkpoints?.park) {
      const cp = this.#checkpoints.park(principal, {
        project_id: row.project_id, environment_id: row.environment_id,
        workflow_run_id: row.workflow_run_id, source_run_id: stageRow.remote_run_id ?? null,
        git_ref: freshCtx.gitRef ?? resolvedCtx.gitRef ?? null,
        expected_head_sha: freshCtx.headSha ?? resolvedCtx.headSha ?? null,
        title: title || `Workflow ${row.playbook_id}: ${stageRow.stage_id}`,
        summary: summary || 'Awaiting human review before advancing workflow',
        resume_prompt: resumePrompt,
      });
      cpId = cp?.checkpoint_id ?? null;
    }
    const changes = this.#store.db.prepare(
      "UPDATE studio_workflow_runs SET workflow_status='sleeping_awaiting_human', checkpoint_id=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'",
    ).run(cpId, ts, row.workflow_run_id).changes;
    if (changes !== 1) {
      if (cpId && this.#checkpoints?.cancel) this.#checkpoints.cancel(principal, cpId);
      return;
    }
    const gateSummary = sanitizeOutputText(summary || resumePrompt || 'Awaiting human review before advancing workflow', 2000);
    this.#store.db.prepare(
      "UPDATE studio_workflow_stages SET stage_status='sleeping_awaiting_human', output_summary=CASE WHEN output_summary IS NULL OR output_summary='' THEN ? ELSE output_summary END, started_at=COALESCE(started_at, ?), updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
    ).run(gateSummary, ts, ts, stageRow.stage_exec_id);
    // Release activeDrivers slot BEFORE emitting workflow_sleeping so an immediate resumeWorkflow() from a listener never stalls.
    if (driverEntry && this.#activeDrivers.get(row.workflow_run_id) === driverEntry) {
      this.#activeDrivers.delete(row.workflow_run_id);
    }
    this.#store.audit?.(principal, 'workflow.parked', row.workflow_run_id, WorkflowStatus.sleepingAwaitingHuman, { stage_id: stageRow.stage_id, checkpoint_id: cpId });
    this.#emit({ type: 'workflow_sleeping', workflow_run_id: row.workflow_run_id, project_id: row.project_id ?? null, environment_id: row.environment_id ?? null, stage_id: stageRow.stage_id, checkpoint_id: cpId, title: title || stageRow.stage_id });
  }
}
