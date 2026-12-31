// Isolated per-task worktree lifecycle & integration helpers for Layer 2 `parallel` stages (Q15, I1/I7).
// Pure Node, zero DSH dependency (N1). Delegates host/worktree ops strictly via injected control_plane ports.
import { StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import { ParallelIsolation, ParallelMergeStrategy } from './playbook-bundle.mjs';

/**
 * Determine whether a parallel task should provision its own isolated worktree environment.
 * Read-only tasks can safely share the base workspace unless isolation is explicitly requested for all;
 * writable tasks under `isolation: 'worktree'` ALWAYS get an isolated worktree to prevent file clobbering.
 */
export function needsIsolatedTaskWorktree(spec, role) {
  if (spec?.isolation !== ParallelIsolation.worktree) return false;
  return role?.read_only !== true;
}

/**
 * Provision (or crash-recover) a dedicated worktree environment for one parallel task.
 * Persists `task_env_id` and `branch` into `taskState[tk.id]` before agent dispatch so restarts reuse it.
 */
export async function ensureTaskWorktree(ctx, { principal, row, spec, tk, role, attempt, taskState, saveTaskState }) {
  if (!needsIsolatedTaskWorktree(spec, role)) {
    return { envId: row.environment_id, branch: null, isolated: false };
  }
  const existingEnv = taskState[tk.id]?.task_env_id;
  if (existingEnv) {
    return { envId: existingEnv, branch: taskState[tk.id]?.branch ?? null, isolated: true };
  }
  if (typeof ctx.provisionTaskWorkspace !== 'function') {
    throw new StudioError(
      'parallel-isolation-unavailable',
      `parallel stage "${spec.id}" requires isolation="worktree" but provisionTaskWorkspace port is not configured`,
    );
  }
  const created = await ctx.provisionTaskWorkspace(principal, {
    workflow_run_id: row.workflow_run_id,
    stage_id: spec.id,
    task_id: tk.id,
    attempt,
    base_environment_id: row.environment_id,
  });
  const envId = created?.environment_id ?? created?.workspace_id;
  if (!envId) {
    throw new StudioError('parallel-isolation-failed', `provisionTaskWorkspace returned no environment_id for task "${tk.id}"`);
  }
  const branch = created?.branch ?? null;
  taskState[tk.id] = {
    ...(taskState[tk.id] ?? {}),
    task_env_id: envId,
    branch,
  };
  saveTaskState();
  return { envId, branch, isolated: true };
}

/**
 * Integrate completed isolated parallel worktrees according to `spec.merge_strategy`:
 * - `none`: retain branches/metadata only
 * - `diff_summary`: collect git diff summaries & branches into blackboard artifacts
 * - `cherry_pick`: cleanly integrate commits onto base workspace; fail closed with conflict details on conflict
 */
export async function finalizeParallelWorktrees(ctx, { principal, row, spec, taskState, saveTaskState = null, allSucceeded }) {
  if (spec?.isolation !== ParallelIsolation.worktree) return { ok: true, artifacts: {}, summaryNote: '' };
  if (taskState.__finalized && typeof taskState.__finalized === 'object') {
    return taskState.__finalized;
  }
  const isolatedEntries = [];
  for (const tk of spec.tasks ?? []) {
    const st = taskState[tk.id];
    if (st?.task_env_id) {
      isolatedEntries.push({
        task_id: tk.id,
        environment_id: st.task_env_id,
        branch: st.branch ?? null,
        status: st.status ?? 'unknown',
      });
    }
  }
  if (isolatedEntries.length === 0) return { ok: true, artifacts: {}, summaryNote: '' };

  const strategy = spec.merge_strategy ?? ParallelMergeStrategy.diffSummary;
  let integration = { ok: true, diff_summary: '', conflicts: [], branches: [] };
  let keepWorkspaces = strategy === ParallelMergeStrategy.none;

  try {
    if (allSucceeded && typeof ctx.integrateTaskWorkspaces === 'function') {
      integration = await ctx.integrateTaskWorkspaces(principal, {
        workflow_run_id: row.workflow_run_id,
        stage_id: spec.id,
        base_environment_id: row.environment_id,
        merge_strategy: strategy,
        task_workspaces: isolatedEntries,
      }) ?? integration;
      if (integration.ok === false) keepWorkspaces = true;
    }
  } finally {
    // Clean up ephemeral isolated worktrees unless retained for manual conflict inspection or `merge_strategy: 'none'`.
    if (!keepWorkspaces && typeof ctx.cleanupTaskWorkspace === 'function') {
      for (const ent of isolatedEntries) {
        await ctx.cleanupTaskWorkspace(principal, {
          workflow_run_id: row.workflow_run_id,
          stage_id: spec.id,
          task_id: ent.task_id,
          environment_id: ent.environment_id,
        }).catch(err => console.warn('workflow parallel worktree cleanup skipped:', err?.message ?? err));
        if (taskState[ent.task_id]) delete taskState[ent.task_id].task_env_id;
      }
    }
  }

  const artifacts = {};
  for (const ent of isolatedEntries) {
    if (ent.branch) artifacts[`${spec.id}_${ent.task_id}_branch`] = ent.branch;
  }
  if (integration.diff_summary) artifacts[`${spec.id}_diff`] = integration.diff_summary;

  if (integration.ok === false) {
    const conflicts = Array.isArray(integration.conflicts) && integration.conflicts.length > 0
      ? ` Conflicts: ${integration.conflicts.join(', ')}`
      : '';
    return {
      ok: false,
      errorCode: 'parallel-merge-conflict',
      error: `parallel stage "${spec.id}" integration failed (${strategy}).${conflicts}`,
      artifacts,
      summaryNote: `[integration:conflict]${conflicts}`,
    };
  }
  const branchNote = isolatedEntries.map(e => `${e.task_id}@${e.branch || e.environment_id}`).join(', ');
  const summaryNote = integration.diff_summary
    ? `[worktree-integration:${strategy}] (${branchNote})\n${integration.diff_summary}`
    : `[worktree-isolation:${strategy}] (${branchNote})`;
  const result = { ok: true, artifacts, summaryNote };
  if (allSucceeded) {
    taskState.__finalized = result;
    saveTaskState?.();
  }
  return result;
}
