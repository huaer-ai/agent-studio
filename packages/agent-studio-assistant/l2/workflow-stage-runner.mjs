// Stage execution drivers (`agent`, `parallel`, `verify_ro`) for Business Layer 2 WorkflowEngine (Q15, Q16, Q17).
// Extracted to keep workflow-engine.mjs modular and <= 450 lines (N2). Pure Node, zero DSH dependency (N1).
import { StudioError, now, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { StageKind } from './playbook-registry.mjs';
import {
  StageStatus, deterministicStageOpId, parseTaskState, renderStageTemplate, safeJsonParse,
} from './workflow-helpers.mjs';
import { buildRolePrompt, parseReviewVerdict } from './workflow-blackboard.mjs';
import { ensureTaskWorktree, finalizeParallelWorktrees } from './workflow-parallel-isolation.mjs';

export async function executeWorkflowStage(ctx, {
  principal, row, playbook, spec, stageRow, renderedPrompt, resolvedCtx, inputs, artifacts, signal, releaseInitialHold,
}) {
  if (spec.kind === StageKind.humanGate) {
    releaseInitialHold();
    return { status: StageStatus.sleepingAwaitingHuman, title: spec.name, summary: renderedPrompt, costUsd: 0 };
  }
  if (spec.kind === StageKind.verifyRo) {
    // Let runReadOnlyVerifier own its budget reservation (prevents nested-hold self-deadlock on small headroom!).
    releaseInitialHold();
    return executeVerifyStage(ctx, { principal, row, playbook, spec, stageRow, renderedPrompt, signal });
  }
  if (spec.kind === StageKind.parallel) {
    return executeParallelStage(ctx, { principal, row, playbook, spec, stageRow, resolvedCtx, inputs, artifacts, signal, releaseInitialHold });
  }
  return executeAgentStage(ctx, { principal, row, playbook, spec, stageRow, renderedPrompt, artifacts, signal, releaseInitialHold });
}

async function executeVerifyStage(ctx, { principal, row, playbook, spec, stageRow, renderedPrompt, signal }) {
  try {
    requireThat(typeof ctx.runVerifier === 'function', 'verifier-unavailable', 'read-only verifier port is not configured');
    const isRecovery = stageRow.stage_status === StageStatus.running && stageRow.attempt > 0 && stageRow.deterministic_op_id;
    const attempt = isRecovery ? Number(stageRow.attempt) : Number(stageRow.attempt || 0) + 1;
    const opId = isRecovery ? stageRow.deterministic_op_id : deterministicStageOpId(row.workflow_run_id, spec.id, attempt);
    if (!isRecovery) {
      ctx.store.db.prepare(
        "UPDATE studio_workflow_stages SET stage_status='running', attempt=?, deterministic_op_id=?, started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=? AND stage_status='pending'",
      ).run(attempt, opId, now(), now(), stageRow.stage_exec_id);
      stageRow.attempt = attempt;
    }
    const role = playbook.roles[spec.role];
    const prompt = buildRolePrompt(role, renderedPrompt, { declaredOutputs: spec.outputs ?? [] });
    const res = await ctx.runVerifier(principal, {
      workflow_run_id: row.workflow_run_id, environment_id: row.environment_id,
      backend: role.backend, model: role.model, prompt, op_id: opId, timeout_ms: spec.timeout_sec * 1000, signal,
    });
    const costUsd = Number(res?.cost_usd || 0);
    if (res?.verdict === 'pass') return { status: StageStatus.completed, summary: res.summary ?? 'Verifier passed', verdict: 'pass', costUsd };
    return { status: StageStatus.failed, summary: res?.summary ?? 'Verifier failed', verdict: res?.verdict ?? 'fail', error: res?.summary ?? 'Verifier did not pass', errorCode: 'verifier-rejected', costUsd };
  } catch (err) {
    return { status: StageStatus.failed, error: err?.message ?? String(err), errorCode: err instanceof StudioError ? err.code : 'workflow-stage-error', costUsd: 0 };
  }
}

async function executeAgentStage(ctx, { principal, row, playbook, spec, stageRow, renderedPrompt, artifacts, signal, releaseInitialHold }) {
  let hold = null;
  try {
    // Release parent workflow start/resume hold BEFORE reserving stage hold (prevents nested-hold self-deadlock on small headroom).
    releaseInitialHold();
    hold = ctx.budgetGuard?.checkAndReserve?.({
      principal, project_id: row.project_id, environment_id: row.environment_id, source: 'workflow_agent', ref_id: `${row.workflow_run_id}:${spec.id}`,
    });
    requireThat(typeof ctx.dispatchAgent === 'function' && typeof ctx.waitForRun === 'function', 'agent-dispatch-unavailable', 'agent dispatch port is not configured');

    const isRecovery = stageRow.stage_status === StageStatus.running && stageRow.attempt > 0;
    let runId = isRecovery ? stageRow.remote_run_id : null;
    let evictedMissing = false;
    if (runId && typeof ctx.inspectRun === 'function') {
      const inspected = await ctx.inspectRun(principal, runId);
      if (ctx.isDisposed() || signal.aborted) return { status: StageStatus.cancelled, costUsd: 0 };
      if (inspected?.done) {
        return settleAgentOutcome(spec, inspected.ok, inspected.summary ?? '', inspected.error ?? 'remote run failed', Number(inspected.costUsd || 0));
      }
      if (inspected?.missing) { runId = null; evictedMissing = true; }
    }

    if (!runId) {
      // Mid-dispatch crash (remote_run_id=NULL) replays the SAME attempt & op_id (zero duplicates).
      // Confirmed evicted daemon run (inspected.missing) bumps attempt so AgentRunCoordinator spawns a fresh replacement run.
      const reusePriorOp = isRecovery && !evictedMissing && Boolean(stageRow.deterministic_op_id);
      const attempt = reusePriorOp ? Number(stageRow.attempt) : Number(stageRow.attempt || 0) + 1;
      const opId = reusePriorOp ? stageRow.deterministic_op_id : deterministicStageOpId(row.workflow_run_id, spec.id, attempt);
      if (!reusePriorOp) {
        const ts = now();
        ctx.store.db.prepare(
          "UPDATE studio_workflow_stages SET stage_status='running', attempt=?, deterministic_op_id=?, remote_run_id=NULL, started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=? AND stage_status IN ('pending','running')",
        ).run(attempt, opId, ts, ts, stageRow.stage_exec_id);
        stageRow.attempt = attempt;
        stageRow.deterministic_op_id = opId;
      }
      const role = playbook.roles[spec.role];
      const fb = artifacts?._feedback?.[spec.id];
      const prompt = buildRolePrompt(role, renderedPrompt, {
        revisionFeedback: fb?.detail ?? null,
        revisionRound: fb?.round ?? 0,
        maxRevisionRounds: fb?.max_rounds ?? 0,
        declaredOutputs: spec.outputs ?? [],
      });
      const started = await ctx.dispatchAgent(principal, {
        op_id: opId, environment_id: row.environment_id, backend: role.backend, model: role.model, prompt,
        label: spec.id, workflow_run_id: row.workflow_run_id,
        ...(role.read_only === true ? { permission_mode: 'read_only' } : {}),
        ...(Array.isArray(role.allowed_tools) ? { allowed_tools: role.allowed_tools } : {}),
        ...(Array.isArray(role.allowed_mcp) ? { allowed_mcp: role.allowed_mcp } : {}),
        onRunRegistered: rid => {
          if (!ctx.isDisposed() && ctx.isStillRunning(row.workflow_run_id)) {
            stageRow.remote_run_id = rid;
            ctx.store.db.prepare("UPDATE studio_workflow_stages SET remote_run_id=?, updated_at=? WHERE stage_exec_id=? AND stage_status='running'").run(rid, now(), stageRow.stage_exec_id);
          }
        },
      });
      runId = started.run_id;
      if (ctx.isDisposed() || signal.aborted || !ctx.isStillRunning(row.workflow_run_id)) {
        if (runId && ctx.cancelRun) await ctx.cancelRun(principal, runId).catch(e => console.warn('workflow post-dispatch cancel skipped:', e?.message ?? e));
        return { status: StageStatus.cancelled, costUsd: 0 };
      }
      stageRow.remote_run_id = runId;
      ctx.store.db.prepare("UPDATE studio_workflow_stages SET remote_run_id=?, updated_at=? WHERE stage_exec_id=? AND stage_status='running'").run(runId, now(), stageRow.stage_exec_id);
    }

    const done = await ctx.waitForRun(principal, runId, { timeoutMs: spec.timeout_sec * 1000, signal });
    return settleAgentOutcome(spec, done?.ok === true, done?.summary ?? '', done?.error ?? 'agent stage failed', Number(done?.costUsd || 0));
  } catch (err) {
    return { status: StageStatus.failed, error: err?.message ?? String(err), errorCode: err instanceof StudioError ? err.code : 'workflow-stage-error', costUsd: 0 };
  } finally {
    releaseInitialHold();
    hold?.release?.();
  }
}

function settleAgentOutcome(spec, ok, summary, error, costUsd) {
  if (!ok) return { status: StageStatus.failed, summary, error, costUsd };
  const review = parseReviewVerdict(summary);
  if (review?.rejected && spec.on_reject_stage) {
    const detail = [review.summary, ...review.issues].filter(Boolean).join('\n') || summary || 'reviewer requested changes';
    return { status: StageStatus.failed, summary, verdict: review.verdict, error: detail, errorCode: 'review-rejected', costUsd };
  }
  return { status: StageStatus.completed, summary, verdict: review?.verdict ?? 'pass', costUsd };
}

async function executeParallelStage(ctx, { principal, row, playbook, spec, stageRow, resolvedCtx, inputs, artifacts: passedArtifacts, signal, releaseInitialHold }) {
  const taskHolds = [];
  const activeRunIds = new Set();
  try {
    requireThat(typeof ctx.dispatchAgent === 'function' && typeof ctx.waitForRun === 'function', 'agent-dispatch-unavailable', 'agent dispatch port is not configured');
    const isRecovery = stageRow.stage_status === StageStatus.running && stageRow.attempt > 0;
    const attempt = isRecovery ? Number(stageRow.attempt) : Number(stageRow.attempt || 0) + 1;
    const taskState = isRecovery ? parseTaskState(stageRow.task_state_json) : {};
    const saveTaskState = () => {
      if (ctx.isDisposed() || !ctx.isStillRunning(row.workflow_run_id)) return;
      ctx.store.db.prepare("UPDATE studio_workflow_stages SET task_state_json=?, updated_at=? WHERE stage_exec_id=? AND stage_status='running'")
        .run(JSON.stringify(taskState), now(), stageRow.stage_exec_id);
    };
    if (!isRecovery) {
      const ts = now();
      ctx.store.db.prepare(
        "UPDATE studio_workflow_stages SET stage_status='running', attempt=?, task_state_json='{}', started_at=COALESCE(started_at,?), updated_at=? WHERE stage_exec_id=? AND stage_status='pending'",
      ).run(attempt, ts, ts, stageRow.stage_exec_id);
      stageRow.attempt = attempt;
    }

    const pendingTasks = spec.tasks.filter(tk => taskState[tk.id]?.status !== StageStatus.completed);
    // Release parent workflow start/resume hold BEFORE reserving per-task holds (prevents nested-hold self-deadlock).
    releaseInitialHold();
    for (const tk of pendingTasks) {
      const h = ctx.budgetGuard?.checkAndReserve?.({
        principal, project_id: row.project_id, environment_id: row.environment_id, source: 'workflow_parallel', ref_id: `${row.workflow_run_id}:${spec.id}:${tk.id}`,
      });
      if (h) taskHolds.push(h);
    }

    const stagesById = Object.fromEntries(ctx.stagesFor(row.workflow_run_id).map(s => [s.stage_id, s]));
    const artifacts = passedArtifacts ?? safeJsonParse(row.artifacts_json, {});
    const stageFeedback = artifacts?._feedback?.[spec.id];
    let totalCost = 0;

    // L2-02: local AbortController cancels in-flight siblings immediately on first task failure.
    const stageAbort = new AbortController();
    const onParentAbort = () => stageAbort.abort();
    if (signal?.aborted) stageAbort.abort();
    else signal?.addEventListener?.('abort', onParentAbort, { once: true });
    const cancelSiblings = excludeRunId => {
      if (!stageAbort.signal.aborted) stageAbort.abort();
      if (!ctx.cancelRun) return;
      for (const rid of [...activeRunIds]) {
        if (rid && rid !== excludeRunId) {
          void ctx.cancelRun(principal, rid).catch(e => console.warn('workflow sibling cancel skipped:', e?.message ?? e));
        }
      }
    };

    try {
      const settled = await Promise.allSettled(spec.tasks.map(async tk => {
        if (taskState[tk.id]?.status === StageStatus.completed) {
          return { id: tk.id, ok: true, summary: taskState[tk.id].summary ?? '' };
        }
        const role = playbook.roles[tk.role];
        const target = await ensureTaskWorktree(ctx, { principal, row, spec, tk, role, attempt, taskState, saveTaskState });
        let recoveries = Number(taskState[tk.id]?.recoveries || 0);
        let opId = taskState[tk.id]?.op_id || deterministicStageOpId(row.workflow_run_id, spec.id, attempt, tk.id);
        let runId = taskState[tk.id]?.remote_run_id ?? null;
        if (runId && typeof ctx.inspectRun === 'function') {
          const insp = await ctx.inspectRun(principal, runId);
          if (insp?.done) {
            taskState[tk.id] = { ...(taskState[tk.id] ?? {}), op_id: opId, recoveries, remote_run_id: runId, status: insp.ok ? StageStatus.completed : StageStatus.failed, summary: insp.summary ?? '', error: insp.error ?? null };
            saveTaskState();
            totalCost += Number(insp.costUsd || 0);
            if (!insp.ok) cancelSiblings(runId);
            return { id: tk.id, ok: Boolean(insp.ok), summary: insp.summary ?? insp.error ?? '' };
          }
          if (insp?.missing) {
            runId = null;
            recoveries += 1;
            opId = deterministicStageOpId(row.workflow_run_id, spec.id, attempt, `${tk.id}:r${recoveries}`);
          }
        }
        if (!runId) {
          if (stageAbort.signal.aborted) return { id: tk.id, ok: false, summary: 'cancelled' };
          taskState[tk.id] = { ...(taskState[tk.id] ?? {}), op_id: opId, recoveries, remote_run_id: null, status: StageStatus.running, summary: '', error: null };
          saveTaskState();
          const body = renderStageTemplate(tk.prompt_template, { goal: row.goal, projectName: resolvedCtx.project?.name ?? '', inputs, stagesById, artifacts });
          const prompt = buildRolePrompt(role, body, {
            revisionFeedback: stageFeedback?.detail ?? null,
            revisionRound: stageFeedback?.round ?? 0,
            maxRevisionRounds: stageFeedback?.max_rounds ?? 0,
          });
          const started = await ctx.dispatchAgent(principal, {
            op_id: opId, environment_id: target.envId, backend: role.backend, model: role.model, prompt,
            label: `${spec.id}:${tk.id}`, workflow_run_id: row.workflow_run_id,
            ...(role.read_only === true ? { permission_mode: 'read_only' } : {}),
            ...(Array.isArray(role.allowed_tools) ? { allowed_tools: role.allowed_tools } : {}),
            ...(Array.isArray(role.allowed_mcp) ? { allowed_mcp: role.allowed_mcp } : {}),
            onRunRegistered: rid => {
              activeRunIds.add(rid);
              taskState[tk.id] = { ...(taskState[tk.id] ?? {}), op_id: opId, recoveries, remote_run_id: rid, status: StageStatus.running, summary: '', error: null };
              saveTaskState();
            },
          });
          runId = started.run_id;
          activeRunIds.add(runId);
          if (ctx.isDisposed() || stageAbort.signal.aborted || !ctx.isStillRunning(row.workflow_run_id)) {
            activeRunIds.delete(runId);
            if (runId && ctx.cancelRun) await ctx.cancelRun(principal, runId).catch(e => console.warn('workflow parallel post-dispatch cancel skipped:', e?.message ?? e));
            return { id: tk.id, ok: false, summary: 'cancelled' };
          }
          taskState[tk.id] = { ...(taskState[tk.id] ?? {}), op_id: opId, recoveries, remote_run_id: runId, status: StageStatus.running, summary: '', error: null };
          saveTaskState();
        } else {
          activeRunIds.add(runId);
        }
        const done = await ctx.waitForRun(principal, runId, { timeoutMs: spec.timeout_sec * 1000, signal: stageAbort.signal });
        activeRunIds.delete(runId);
        totalCost += Number(done?.costUsd || 0);
        const ok = done?.ok === true;
        taskState[tk.id] = { ...(taskState[tk.id] ?? {}), op_id: opId, recoveries, remote_run_id: runId, status: ok ? StageStatus.completed : StageStatus.failed, summary: done?.summary ?? '', error: done?.error ?? null };
        saveTaskState();
        if (!ok) cancelSiblings(runId);
        return { id: tk.id, ok, summary: done?.summary ?? done?.error ?? '' };
      }));

      const results = settled.map((s, idx) => s.status === 'fulfilled'
        ? s.value
        : { id: spec.tasks[idx].id, ok: false, summary: s.reason?.message ?? String(s.reason) });
      const failed = results.filter(r => !r.ok);
      if (failed.length > 0) cancelSiblings(null);
      const finalized = await finalizeParallelWorktrees(ctx, { principal, row, spec, taskState, saveTaskState, allSucceeded: failed.length === 0 });
      const taskSummary = results.map(r => `[${r.id}:${r.ok ? 'ok' : 'fail'}] ${r.summary}`).join('\n');
      const fullSummary = finalized.summaryNote ? `${taskSummary}\n${finalized.summaryNote}` : taskSummary;
      if (failed.length > 0) {
        return { status: StageStatus.failed, summary: fullSummary, verdict: 'fail', error: `${failed.length}/${results.length} parallel task(s) failed`, extraArtifacts: finalized.artifacts, costUsd: totalCost };
      }
      if (!finalized.ok) {
        return { status: StageStatus.failed, summary: fullSummary, verdict: 'conflict', error: finalized.error, errorCode: finalized.errorCode, extraArtifacts: finalized.artifacts, costUsd: totalCost };
      }
      return { status: StageStatus.completed, summary: fullSummary, verdict: 'pass', extraArtifacts: finalized.artifacts, costUsd: totalCost };
    } finally {
      signal?.removeEventListener?.('abort', onParentAbort);
    }
  } catch (err) {
    return { status: StageStatus.failed, error: err?.message ?? String(err), errorCode: err instanceof StudioError ? err.code : 'workflow-stage-error', costUsd: 0 };
  } finally {
    releaseInitialHold();
    for (const h of taskHolds) h?.release?.();
  }
}
