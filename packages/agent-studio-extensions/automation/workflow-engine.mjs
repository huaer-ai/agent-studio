// Business Layer 2 Detached Async Persistent Generic Orchestration Engine (Q15, Q16, Q17).
// - startWorkflow returns `workflow_run_id` immediately (detached from tool.execute lifecycle).
// - Deterministic stage `op_id` + SQLite stage ledger allow crash/restart reconciliation without duplicate runs.
// - human_gate & on_failure='park_human' release ALL live processes via zero-process `sleeping_awaiting_human` checkpoints.
// - Pure Node, zero DSH dependency (N1); all runtime capabilities injected via thin control_plane ports.
import { StudioError, fields, id, now, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  DEFAULT_PLAYBOOK_ID, StageFailurePolicy, StageKind, intersectPlaybookWithPolicy,
} from './playbook-registry.mjs';
import {
  StageStatus, TERMINAL_WORKFLOW_STATUSES, WorkflowStatus, deterministicStageOpId,
  ensureWorkflowTables, formatWorkflowRow, renderStageTemplate, safeJsonParse, sanitizeOutputText,
} from './workflow-helpers.mjs';

export { StageStatus, WorkflowStatus };

export class WorkflowEngine {
  #store;
  #playbooks;
  #dispatchAgent;
  #waitForRun;
  #inspectRun;
  #cancelRun;
  #runVerifier;
  #checkpoints;
  #budgetGuard;
  #resolveContext;
  #activeDrivers = new Map();
  #ready = false;
  #disposed = false;

  constructor({
    store,
    playbooks,
    dispatchAgent,
    waitForRun,
    inspectRun = null,
    cancelRun = null,
    runVerifier = null,
    checkpoints = null,
    budgetGuard = null,
    resolveContext = null,
  } = {}) {
    this.#store = store;
    this.#playbooks = playbooks;
    this.#dispatchAgent = dispatchAgent;
    this.#waitForRun = waitForRun;
    this.#inspectRun = inspectRun;
    this.#cancelRun = cancelRun;
    this.#runVerifier = runVerifier;
    this.#checkpoints = checkpoints;
    this.#budgetGuard = budgetGuard;
    this.#resolveContext = resolveContext;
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
    return this.#store.db
      .prepare('SELECT * FROM studio_workflow_stages WHERE workflow_run_id=? ORDER BY stage_index ASC')
      .all(workflowRunId);
  }

  #rawRun(principal, workflowRunId) {
    this.#ensure();
    const row = this.#store.db
      .prepare('SELECT * FROM studio_workflow_runs WHERE workflow_run_id=? AND principal_id=?')
      .get(text(workflowRunId, 'workflow_run_id', 128), principal);
    requireThat(Boolean(row), 'workflow-not-found', `workflow run ${workflowRunId} not found`);
    return row;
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
    const rows = this.#store.db
      .prepare(`SELECT * FROM studio_workflow_runs WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, safeLimit);
    return rows.map(r => formatWorkflowRow(r, this.#stagesFor(r.workflow_run_id)));
  }

  /**
   * Detached async workflow launch (Q15):
   * - Idempotent by `(principal, op_id)`.
   * - Validates declarative Playbook + subtractive-privilege intersection + preflight BudgetLedger.
   * - Persists run + stages and returns `workflow_run_id` IMMEDIATELY while `#driveRun` advances asynchronously.
   */
  async startWorkflow(principal, input = {}) {
    this.#ensure();
    fields(input, ['op_id', 'playbook_id', 'project_id', 'environment_id', 'goal', 'inputs'], ['goal']);
    const opId = input.op_id ? text(input.op_id, 'op_id', 160) : id('wfop');
    const existing = this.#store.db
      .prepare('SELECT workflow_run_id FROM studio_workflow_runs WHERE principal_id=? AND op_id=?')
      .get(principal, opId);
    if (existing?.workflow_run_id) {
      return { workflow: this.getRun(principal, existing.workflow_run_id), idempotent_replay: true };
    }

    const playbookId = input.playbook_id ? text(input.playbook_id, 'playbook_id', 64) : DEFAULT_PLAYBOOK_ID;
    const playbook = this.#playbooks.get(principal, playbookId);
    const goal = sanitizeOutputText(text(input.goal, 'goal', 4000), 4000);
    const envId = input.environment_id ? text(input.environment_id, 'environment_id', 128) : null;
    const resolvedCtx = (await this.#resolveContext?.(principal, { project_id: input.project_id ?? null, environment_id: envId })) ?? {};
    const project = resolvedCtx.project ?? null;
    const projectId = project?.project_id ?? (input.project_id ? text(input.project_id, 'project_id', 128) : null);
    const policy = intersectPlaybookWithPolicy(playbook, { project, profileBackends: resolvedCtx.profileBackends ?? null });

    // Preflight budget gate before creating workflow row
    const hold = this.#budgetGuard?.checkAndReserve?.({
      project_id: projectId, environment_id: envId, source: 'workflow_start', ref_id: opId,
    });
    hold?.release?.();

    const wfId = id('wfr');
    const ts = now();
    const inputsJson = JSON.stringify(input.inputs && typeof input.inputs === 'object' ? input.inputs : {});
    const write = () => {
      this.#store.db.prepare(`
        INSERT INTO studio_workflow_runs(
          workflow_run_id, principal_id, op_id, project_id, environment_id, playbook_id,
          playbook_snapshot_json, policy_json, goal, inputs_json, artifacts_json,
          workflow_status, current_stage_id, started_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?)
      `).run(
        wfId, principal, opId, projectId, envId, playbook.playbook_id,
        JSON.stringify(playbook), JSON.stringify(policy), goal, inputsJson, '{}',
        playbook.stages[0].id, ts, ts, ts,
      );
      const stStmt = this.#store.db.prepare(`
        INSERT INTO studio_workflow_stages(
          stage_exec_id, workflow_run_id, stage_id, stage_index, kind, stage_status, attempt, updated_at
        ) VALUES(?,?,?,?,?,'pending',0,?)
      `);
      playbook.stages.forEach((st, idx) => {
        stStmt.run(id('wfs'), wfId, st.id, idx, st.kind, ts);
      });
    };
    if (typeof this.#store.transaction === 'function') this.#store.transaction(write);
    else write();
    this.#store.audit?.(principal, 'workflow.start', wfId, WorkflowStatus.running, { playbook_id: playbook.playbook_id, project_id: projectId });

    this.#launchDriver(principal, wfId);
    return { workflow: this.getRun(principal, wfId), idempotent_replay: false };
  }

  /** Reconcile persisted `queued`/`running` workflows after restart without duplicating active remote runs (Q15). */
  reconcilePendingRuns(principal) {
    if (this.#disposed || !this.#store?.db || typeof this.#store.db.exec !== 'function') return [];
    this.#ensure();
    const rows = this.#store.db.prepare(
      "SELECT workflow_run_id FROM studio_workflow_runs WHERE principal_id=? AND workflow_status IN ('queued','running') ORDER BY created_at ASC",
    ).all(principal);
    const resumed = [];
    for (const r of rows) {
      this.#launchDriver(principal, r.workflow_run_id);
      resumed.push(r.workflow_run_id);
    }
    return resumed;
  }

  /** Owner-only morning resume of a `sleeping_awaiting_human` workflow (verifies TOCTOU head SHA + BudgetLedger, Q17). */
  async resumeWorkflow(principal, workflowRunId, { currentHeadSha = null, allow_head_drift = false } = {}) {
    const row = this.#rawRun(principal, workflowRunId);
    requireThat(row.workflow_status === WorkflowStatus.sleepingAwaitingHuman, 'workflow-not-sleeping', `workflow ${row.workflow_run_id} is ${row.workflow_status}`);
    if (row.checkpoint_id && this.#checkpoints?.resume) {
      await this.#checkpoints.resume(principal, row.checkpoint_id, {
        currentHeadSha, allow_head_drift, budgetGuard: this.#budgetGuard,
      });
    } else {
      const hold = this.#budgetGuard?.checkAndReserve?.({
        project_id: row.project_id, environment_id: row.environment_id, source: 'workflow_resume', ref_id: row.workflow_run_id,
      });
      hold?.release?.();
    }
    const ts = now();
    const sleepingStage = this.#stagesFor(row.workflow_run_id).find(s => s.stage_status === StageStatus.sleepingAwaitingHuman);
    if (sleepingStage) {
      const nextStatus = sleepingStage.kind === StageKind.humanGate ? StageStatus.completed : StageStatus.pending;
      this.#store.db.prepare(
        'UPDATE studio_workflow_stages SET stage_status=?, verdict=?, finished_at=?, updated_at=? WHERE stage_exec_id=?',
      ).run(nextStatus, sleepingStage.kind === StageKind.humanGate ? 'approved' : sleepingStage.verdict, nextStatus === StageStatus.completed ? ts : null, ts, sleepingStage.stage_exec_id);
    }
    this.#store.db.prepare(
      'UPDATE studio_workflow_runs SET workflow_status=?, checkpoint_id=NULL, updated_at=? WHERE workflow_run_id=? AND principal_id=?',
    ).run(WorkflowStatus.running, ts, row.workflow_run_id, principal);
    this.#store.audit?.(principal, 'workflow.resume', row.workflow_run_id, WorkflowStatus.running, { checkpoint_id: row.checkpoint_id });
    this.#launchDriver(principal, row.workflow_run_id);
    return { workflow: this.getRun(principal, row.workflow_run_id) };
  }

  async cancelWorkflow(principal, workflowRunId) {
    const row = this.#rawRun(principal, workflowRunId);
    if (TERMINAL_WORKFLOW_STATUSES.has(row.workflow_status)) return { workflow: this.getRun(principal, row.workflow_run_id) };
    const ts = now();
    const stages = this.#stagesFor(row.workflow_run_id);
    this.#store.db.prepare(
      'UPDATE studio_workflow_runs SET workflow_status=?, finished_at=?, updated_at=? WHERE workflow_run_id=? AND principal_id=?',
    ).run(WorkflowStatus.cancelled, ts, ts, row.workflow_run_id, principal);
    this.#store.db.prepare(
      "UPDATE studio_workflow_stages SET stage_status='cancelled', finished_at=?, updated_at=? WHERE workflow_run_id=? AND stage_status IN ('pending','running','sleeping_awaiting_human')",
    ).run(ts, ts, row.workflow_run_id);

    for (const st of stages) {
      if (st.stage_status === StageStatus.running && st.remote_run_id && this.#cancelRun) {
        try { await this.#cancelRun(principal, st.remote_run_id); }
        catch (err) { console.warn('agent-studio: workflow cancel remote run skipped:', err?.message ?? err); }
      }
    }
    if (row.checkpoint_id && this.#checkpoints?.cancel) {
      try { this.#checkpoints.cancel(principal, row.checkpoint_id); }
      catch (err) { console.warn('agent-studio: workflow cancel checkpoint skipped:', err?.message ?? err); }
    }
    this.#store.audit?.(principal, 'workflow.cancel', row.workflow_run_id, WorkflowStatus.cancelled, {});
    return { workflow: this.getRun(principal, row.workflow_run_id) };
  }

  /** Wait until a background workflow driver settles (useful for tests & explicit awaits). */
  async waitForSettled(workflowRunId) {
    const p = this.#activeDrivers.get(workflowRunId);
    if (p) await p;
  }

  dispose() {
    this.#disposed = true;
  }

  #launchDriver(principal, workflowRunId) {
    if (this.#disposed || this.#activeDrivers.has(workflowRunId)) return;
    const p = Promise.resolve().then(() => this.#driveRun(principal, workflowRunId))
      .catch(err => {
        console.warn('agent-studio: workflow driver unexpected failure:', err?.message ?? err);
      })
      .finally(() => {
        this.#activeDrivers.delete(workflowRunId);
      });
    this.#activeDrivers.set(workflowRunId, p);
  }

  async #driveRun(principal, workflowRunId) {
    while (!this.#disposed) {
      const row = this.#store.db.prepare('SELECT * FROM studio_workflow_runs WHERE workflow_run_id=?').get(workflowRunId);
      if (!row || TERMINAL_WORKFLOW_STATUSES.has(row.workflow_status) || row.workflow_status === WorkflowStatus.sleepingAwaitingHuman) return;
      const playbook = safeJsonParse(row.playbook_snapshot_json, null);
      const stages = this.#stagesFor(workflowRunId);
      const nextStageRow = stages.find(s => s.stage_status === StageStatus.running || s.stage_status === StageStatus.pending);
      if (!nextStageRow) {
        const ts = now();
        this.#store.db.prepare(
          'UPDATE studio_workflow_runs SET workflow_status=?, current_stage_id=NULL, finished_at=?, updated_at=? WHERE workflow_run_id=? AND workflow_status=?',
        ).run(WorkflowStatus.completed, ts, ts, workflowRunId, WorkflowStatus.running);
        this.#store.audit?.(principal, 'workflow.complete', workflowRunId, WorkflowStatus.completed, {});
        return;
      }
      const spec = playbook.stages.find(s => s.id === nextStageRow.stage_id);
      const stagesById = Object.fromEntries(stages.map(s => [s.stage_id, s]));
      const artifacts = safeJsonParse(row.artifacts_json, {});
      const resolvedCtx = (await this.#resolveContext?.(principal, { project_id: row.project_id, environment_id: row.environment_id })) ?? {};
      const renderedPrompt = renderStageTemplate(spec.prompt_template, {
        goal: row.goal, projectName: resolvedCtx.project?.name ?? '', stagesById, artifacts,
      });

      this.#store.db.prepare('UPDATE studio_workflow_runs SET current_stage_id=?, updated_at=? WHERE workflow_run_id=?')
        .run(spec.id, now(), workflowRunId);

      const outcome = await this.#executeStage(principal, row, playbook, spec, nextStageRow, renderedPrompt, resolvedCtx);
      if (this.#disposed) return;
      const latest = this.#store.db.prepare('SELECT workflow_status FROM studio_workflow_runs WHERE workflow_run_id=?').get(workflowRunId);
      if (!latest || TERMINAL_WORKFLOW_STATUSES.has(latest.workflow_status)) return;

      if (outcome.status === StageStatus.sleepingAwaitingHuman) {
        await this.#parkForHuman(principal, row, nextStageRow, outcome.title, outcome.summary, renderedPrompt, resolvedCtx);
        return; // Zero live processes overnight (Q17)!
      }
      if (outcome.status === StageStatus.completed) {
        const ts = now();
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET stage_status=?, output_summary=?, verdict=?, error_message=NULL, finished_at=?, updated_at=? WHERE stage_exec_id=?',
        ).run(StageStatus.completed, sanitizeOutputText(outcome.summary ?? ''), outcome.verdict ?? null, ts, ts, nextStageRow.stage_exec_id);
        continue;
      }

      // Stage failed: apply retry_stage / park_human / fail policy
      const ts = now();
      const attempt = Number(nextStageRow.attempt || 1);
      if (spec.on_failure === StageFailurePolicy.retryStage && attempt <= spec.max_retries) {
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET stage_status=?, remote_run_id=NULL, error_message=?, updated_at=? WHERE stage_exec_id=?',
        ).run(StageStatus.pending, sanitizeOutputText(outcome.error ?? 'stage failed', 500), ts, nextStageRow.stage_exec_id);
        continue;
      }
      if (spec.on_failure === StageFailurePolicy.parkHuman) {
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET output_summary=?, verdict=?, error_message=?, updated_at=? WHERE stage_exec_id=?',
        ).run(sanitizeOutputText(outcome.summary ?? ''), outcome.verdict ?? 'needs_human', sanitizeOutputText(outcome.error ?? '', 500), ts, nextStageRow.stage_exec_id);
        await this.#parkForHuman(principal, row, nextStageRow, `Stage "${spec.name}" needs review`, outcome.error || outcome.summary || 'Stage requires human decision', renderedPrompt, resolvedCtx);
        return;
      }
      this.#store.db.prepare(
        'UPDATE studio_workflow_stages SET stage_status=?, output_summary=?, verdict=?, error_message=?, finished_at=?, updated_at=? WHERE stage_exec_id=?',
      ).run(StageStatus.failed, sanitizeOutputText(outcome.summary ?? ''), outcome.verdict ?? 'fail', sanitizeOutputText(outcome.error ?? 'stage failed', 500), ts, ts, nextStageRow.stage_exec_id);
      this.#store.db.prepare(
        'UPDATE studio_workflow_runs SET workflow_status=?, error_code=?, error_message=?, finished_at=?, updated_at=? WHERE workflow_run_id=?',
      ).run(WorkflowStatus.failed, outcome.errorCode || 'workflow-stage-failed', sanitizeOutputText(outcome.error ?? 'stage failed', 500), ts, ts, workflowRunId);
      this.#store.audit?.(principal, 'workflow.failed', workflowRunId, WorkflowStatus.failed, { stage_id: spec.id, error_code: outcome.errorCode || 'workflow-stage-failed' });
      return;
    }
  }

  async #parkForHuman(principal, row, stageRow, title, summary, resumePrompt, resolvedCtx) {
    const ts = now();
    let cpId = null;
    if (this.#checkpoints?.park) {
      const cp = this.#checkpoints.park(principal, {
        project_id: row.project_id,
        environment_id: row.environment_id,
        workflow_run_id: row.workflow_run_id,
        source_run_id: stageRow.remote_run_id ?? null,
        git_ref: resolvedCtx.gitRef ?? null,
        expected_head_sha: resolvedCtx.headSha ?? null,
        title: title || `Workflow ${row.playbook_id}: ${stageRow.stage_id}`,
        summary: summary || 'Awaiting human review before advancing workflow',
        resume_prompt: resumePrompt,
      });
      cpId = cp?.checkpoint_id ?? null;
    }
    this.#store.db.prepare(
      'UPDATE studio_workflow_stages SET stage_status=?, updated_at=? WHERE stage_exec_id=?',
    ).run(StageStatus.sleepingAwaitingHuman, ts, stageRow.stage_exec_id);
    this.#store.db.prepare(
      'UPDATE studio_workflow_runs SET workflow_status=?, checkpoint_id=?, updated_at=? WHERE workflow_run_id=?',
    ).run(WorkflowStatus.sleepingAwaitingHuman, cpId, ts, row.workflow_run_id);
    this.#store.audit?.(principal, 'workflow.parked', row.workflow_run_id, WorkflowStatus.sleepingAwaitingHuman, { stage_id: stageRow.stage_id, checkpoint_id: cpId });
  }

  async #executeStage(principal, row, playbook, spec, stageRow, renderedPrompt, resolvedCtx) {
    if (spec.kind === StageKind.humanGate) {
      return { status: StageStatus.sleepingAwaitingHuman, title: spec.name, summary: renderedPrompt };
    }

    const hold = this.#budgetGuard?.checkAndReserve?.({
      project_id: row.project_id, environment_id: row.environment_id,
      source: `workflow_${spec.kind}`, ref_id: `${row.workflow_run_id}:${spec.id}`,
    });
    try {
      if (spec.kind === StageKind.verifyRo) {
        requireThat(typeof this.#runVerifier === 'function', 'verifier-unavailable', 'read-only verifier port is not configured');
        const attempt = Number(stageRow.attempt || 0) + 1;
        const opId = deterministicStageOpId(row.workflow_run_id, spec.id, attempt);
        const role = playbook.roles[spec.role];
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET stage_status=?, attempt=?, deterministic_op_id=?, started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=?',
        ).run(StageStatus.running, attempt, opId, now(), now(), stageRow.stage_exec_id);
        stageRow.attempt = attempt;
        const prompt = role.prompt_prefix ? `${role.prompt_prefix}\n\n${renderedPrompt}` : renderedPrompt;
        const res = await this.#runVerifier(principal, {
          workflow_run_id: row.workflow_run_id, environment_id: row.environment_id,
          backend: role.backend, model: role.model, prompt, op_id: opId, timeout_ms: spec.timeout_sec * 1000,
        });
        if (res?.verdict === 'pass') return { status: StageStatus.completed, summary: res.summary ?? 'Verifier passed', verdict: 'pass' };
        return { status: StageStatus.failed, summary: res?.summary ?? 'Verifier failed', verdict: res?.verdict ?? 'fail', error: res?.summary ?? 'Verifier did not pass', errorCode: 'verifier-rejected' };
      }

      if (spec.kind === StageKind.parallel) {
        requireThat(typeof this.#dispatchAgent === 'function' && typeof this.#waitForRun === 'function', 'agent-dispatch-unavailable', 'agent dispatch port is not configured');
        const attempt = Number(stageRow.attempt || 0) + 1;
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET stage_status=?, attempt=?, started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=?',
        ).run(StageStatus.running, attempt, now(), now(), stageRow.stage_exec_id);
        stageRow.attempt = attempt;
        const results = await Promise.all(spec.tasks.map(async tk => {
          const role = playbook.roles[tk.role];
          const opId = deterministicStageOpId(row.workflow_run_id, spec.id, attempt, tk.id);
          const stagesById = Object.fromEntries(this.#stagesFor(row.workflow_run_id).map(s => [s.stage_id, s]));
          const body = renderStageTemplate(tk.prompt_template, { goal: row.goal, projectName: resolvedCtx.project?.name ?? '', stagesById, artifacts: safeJsonParse(row.artifacts_json, {}) });
          const prompt = role.prompt_prefix ? `${role.prompt_prefix}\n\n${body}` : body;
          const started = await this.#dispatchAgent(principal, {
            op_id: opId, environment_id: row.environment_id, backend: role.backend, model: role.model, prompt,
            label: `${spec.id}:${tk.id}`, workflow_run_id: row.workflow_run_id,
          });
          const done = await this.#waitForRun(principal, started.run_id, { timeoutMs: spec.timeout_sec * 1000 });
          return { id: tk.id, ok: done?.ok === true, summary: done?.summary ?? done?.error ?? '' };
        }));
        const failed = results.filter(r => !r.ok);
        const summary = results.map(r => `[${r.id}:${r.ok ? 'ok' : 'fail'}] ${r.summary}`).join('\n');
        return failed.length === 0
          ? { status: StageStatus.completed, summary, verdict: 'pass' }
          : { status: StageStatus.failed, summary, verdict: 'fail', error: `${failed.length}/${results.length} parallel task(s) failed` };
      }

      // Default `agent` stage with restart-safe reattachment by existing `remote_run_id`
      requireThat(typeof this.#dispatchAgent === 'function' && typeof this.#waitForRun === 'function', 'agent-dispatch-unavailable', 'agent dispatch port is not configured');
      let runId = stageRow.stage_status === StageStatus.running ? stageRow.remote_run_id : null;
      if (runId && typeof this.#inspectRun === 'function') {
        const inspected = await this.#inspectRun(principal, runId);
        if (inspected?.done) {
          return inspected.ok
            ? { status: StageStatus.completed, summary: inspected.summary ?? '', verdict: 'pass' }
            : { status: StageStatus.failed, summary: inspected.summary ?? '', error: inspected.error ?? 'remote run failed' };
        }
        if (inspected?.missing) runId = null;
      }
      if (!runId) {
        const attempt = Number(stageRow.attempt || 0) + 1;
        const opId = deterministicStageOpId(row.workflow_run_id, spec.id, attempt);
        const role = playbook.roles[spec.role];
        const prompt = role.prompt_prefix ? `${role.prompt_prefix}\n\n${renderedPrompt}` : renderedPrompt;
        const ts = now();
        this.#store.db.prepare(
          'UPDATE studio_workflow_stages SET stage_status=?, attempt=?, deterministic_op_id=?, started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=?',
        ).run(StageStatus.running, attempt, opId, ts, ts, stageRow.stage_exec_id);
        stageRow.attempt = attempt;
        const started = await this.#dispatchAgent(principal, {
          op_id: opId, environment_id: row.environment_id, backend: role.backend, model: role.model, prompt,
          label: spec.id, workflow_run_id: row.workflow_run_id,
        });
        runId = started.run_id;
        stageRow.remote_run_id = runId;
        this.#store.db.prepare('UPDATE studio_workflow_stages SET remote_run_id=?, updated_at=? WHERE stage_exec_id=?')
          .run(runId, now(), stageRow.stage_exec_id);
      }
      const done = await this.#waitForRun(principal, runId, { timeoutMs: spec.timeout_sec * 1000 });
      return done?.ok
        ? { status: StageStatus.completed, summary: done.summary ?? '', verdict: 'pass' }
        : { status: StageStatus.failed, summary: done?.summary ?? '', error: done?.error ?? 'agent stage failed' };
    } catch (err) {
      return {
        status: StageStatus.failed,
        error: err?.message ?? String(err),
        errorCode: err instanceof StudioError ? err.code : 'workflow-stage-error',
      };
    } finally {
      hold?.release?.();
    }
  }
}
