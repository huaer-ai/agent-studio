// SQLite schema, safe template interpolation, policy guards & row formatters for Business Layer 2 WorkflowEngine (Q15, Q17).
// Pure Node, zero DSH dependency (N1).
import { StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import { containsForgeSecret, redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';

const MAX_WORKFLOW_INPUTS_BYTES = 16_384;

export const WorkflowStatus = Object.freeze({
  queued: 'queued',
  running: 'running',
  sleepingAwaitingHuman: 'sleeping_awaiting_human',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
});

export const StageStatus = Object.freeze({
  pending: 'pending',
  running: 'running',
  sleepingAwaitingHuman: 'sleeping_awaiting_human',
  completed: 'completed',
  failed: 'failed',
  skipped: 'skipped',
  cancelled: 'cancelled',
});

export const TERMINAL_WORKFLOW_STATUSES = new Set([
  WorkflowStatus.completed,
  WorkflowStatus.failed,
  WorkflowStatus.cancelled,
]);

export function ensureWorkflowTables(store) {
  if (!store?.db || typeof store.db.exec !== 'function') return false;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS studio_workflow_runs(
      workflow_run_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      project_id TEXT,
      environment_id TEXT,
      playbook_id TEXT NOT NULL,
      playbook_snapshot_json TEXT NOT NULL,
      policy_json TEXT NOT NULL DEFAULT '{}',
      goal TEXT NOT NULL,
      inputs_json TEXT NOT NULL DEFAULT '{}',
      artifacts_json TEXT NOT NULL DEFAULT '{}',
      workflow_status TEXT NOT NULL DEFAULT 'queued'
        CHECK(workflow_status IN ('queued','running','sleeping_awaiting_human','completed','failed','cancelled')),
      current_stage_id TEXT,
      checkpoint_id TEXT,
      error_code TEXT,
      error_message TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(principal_id, op_id)
    );
    CREATE INDEX IF NOT EXISTS studio_wf_runs_principal_status ON studio_workflow_runs(principal_id, workflow_status, updated_at);

    CREATE TABLE IF NOT EXISTS studio_workflow_stages(
      stage_exec_id TEXT PRIMARY KEY,
      workflow_run_id TEXT NOT NULL REFERENCES studio_workflow_runs(workflow_run_id) ON DELETE CASCADE,
      stage_id TEXT NOT NULL,
      stage_index INTEGER NOT NULL,
      kind TEXT NOT NULL,
      stage_status TEXT NOT NULL DEFAULT 'pending'
        CHECK(stage_status IN ('pending','running','sleeping_awaiting_human','completed','failed','skipped','cancelled')),
      attempt INTEGER NOT NULL DEFAULT 0,
      deterministic_op_id TEXT,
      remote_run_id TEXT,
      task_state_json TEXT NOT NULL DEFAULT '{}',
      output_summary TEXT NOT NULL DEFAULT '',
      verdict TEXT,
      error_message TEXT,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(workflow_run_id, stage_id)
    );
    CREATE INDEX IF NOT EXISTS studio_wf_stages_run_idx ON studio_workflow_stages(workflow_run_id, stage_index);
  `);
  // Idempotent column check for existing dev SQLite DBs created before task_state_json was added.
  const cols = store.db.prepare('PRAGMA table_info(studio_workflow_stages)').all();
  if (!cols.some(c => c.name === 'task_state_json')) {
    store.db.exec("ALTER TABLE studio_workflow_stages ADD COLUMN task_state_json TEXT NOT NULL DEFAULT '{}'");
  }
  return true;
}

export function deterministicStageOpId(workflowRunId, stageId, attempt, subTaskId = null) {
  return subTaskId
    ? `wf:${workflowRunId}:${stageId}:${subTaskId}:a${attempt}`
    : `wf:${workflowRunId}:${stageId}:a${attempt}`;
}

export function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); }
  catch (err) { console.warn('agent-studio: workflow JSON parse fallback:', err?.message ?? err); return fallback; }
}

export function parseTaskState(raw) {
  const parsed = safeJsonParse(raw, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

export function sanitizeOutputText(raw, maxLen = 2400) {
  const clean = redactForgeSecrets(stripUnsafeText(raw)).trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}… [truncated]` : clean;
}

/** Fail-closed enforcement of effective `allowed_host_tags` against target execution host tags (Q15/Q16). */
export function assertHostTagsAllowed(policyHostTags, hostTags) {
  if (!Array.isArray(policyHostTags) || policyHostTags.length === 0) return;
  const actual = new Set((Array.isArray(hostTags) ? hostTags : []).map(t => String(t ?? '').trim().toLowerCase()).filter(Boolean));
  const ok = policyHostTags.some(t => actual.has(String(t ?? '').trim().toLowerCase()));
  if (!ok) {
    throw new StudioError(
      'playbook-host-tag-forbidden',
      `target host tags [${[...actual].join(', ')}] do not match allowed_host_tags [${policyHostTags.join(', ')}]`,
    );
  }
}

/** Validate and serialize workflow `inputs` with size cap and plaintext-secret rejection (L2-03). */
export function validateWorkflowInputs(raw) {
  if (raw === undefined || raw === null) return '{}';
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StudioError('invalid-input', 'inputs must be a plain object');
  }
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WORKFLOW_INPUTS_BYTES) {
    throw new StudioError('invalid-input', `inputs exceeds ${MAX_WORKFLOW_INPUTS_BYTES}-byte limit`);
  }
  if (containsForgeSecret(serialized)) {
    throw new StudioError('workflow-secret-forbidden', 'plaintext tokens or private keys cannot be passed in workflow inputs (I1/Q16)');
  }
  return serialized;
}

/** Reject idempotent `op_id` reuse when explicitly supplied parameters conflict with the original run (L2-03). */
export function assertOpIdReplayConsistent(existingRow, input = {}) {
  if (!existingRow) return;
  if (input.playbook_id !== undefined && String(input.playbook_id).trim() && String(input.playbook_id).trim() !== existingRow.playbook_id) {
    throw new StudioError('op-id-conflict', `op_id "${existingRow.op_id}" already bound to playbook "${existingRow.playbook_id}"`);
  }
  if (input.environment_id !== undefined && String(input.environment_id || '').trim() && String(input.environment_id).trim() !== (existingRow.environment_id ?? '')) {
    throw new StudioError('op-id-conflict', `op_id "${existingRow.op_id}" already bound to environment "${existingRow.environment_id}"`);
  }
  if (input.project_id !== undefined && String(input.project_id || '').trim() && String(input.project_id).trim() !== (existingRow.project_id ?? '')) {
    throw new StudioError('op-id-conflict', `op_id "${existingRow.op_id}" already bound to project "${existingRow.project_id}"`);
  }
  if (typeof input.goal === 'string' && input.goal.trim()) {
    const normalizedGoal = sanitizeOutputText(input.goal.trim(), 4000);
    if (normalizedGoal !== existingRow.goal) {
      throw new StudioError('op-id-conflict', `op_id "${existingRow.op_id}" already bound to a different goal`);
    }
  }
}

/** Recompute real-time Playbook x Project x Profile intersection (subtractive-only) before dispatch or resume (L2-01). */
export function computeEffectiveLivePolicy(playbook, storedPolicy, resolvedCtx, intersectFn) {
  const live = intersectFn(playbook, {
    project: resolvedCtx?.project ?? null,
    profileBackends: resolvedCtx?.profileBackends ?? null,
    profileMcpNames: resolvedCtx?.profileMcpNames ?? null,
  });
  const storedTags = Array.isArray(storedPolicy?.allowed_host_tags) ? storedPolicy.allowed_host_tags : [];
  const liveTags = Array.isArray(live.allowed_host_tags) ? live.allowed_host_tags : [];
  let effectiveTags = liveTags;
  if (storedTags.length > 0 && liveTags.length > 0) {
    const liveLower = new Set(liveTags.map(t => String(t).toLowerCase()));
    effectiveTags = storedTags.filter(t => liveLower.has(String(t).toLowerCase()));
    if (effectiveTags.length === 0) {
      throw new StudioError('playbook-privilege-escalation', 'tightened host tags have no overlap with workflow policy');
    }
  } else if (storedTags.length > 0) {
    effectiveTags = storedTags;
  }
  const storedCap = Number(storedPolicy?.effective_max_budget_usd || 0);
  const liveCap = Number(live.effective_max_budget_usd || 0);
  const effectiveCap = (storedCap > 0 && liveCap > 0) ? Math.min(storedCap, liveCap) : (liveCap || storedCap);
  assertHostTagsAllowed(effectiveTags, resolvedCtx?.hostTags);
  return { ...live, allowed_host_tags: effectiveTags, effective_max_budget_usd: effectiveCap };
}

export function expireWorkflowOnCheckpoint(store, principal, workflowRunId, ts) {
  store.db.prepare(
    "UPDATE studio_workflow_runs SET workflow_status='failed', error_code='checkpoint-expired', error_message='overnight checkpoint expired', finished_at=?, updated_at=? WHERE workflow_run_id=? AND principal_id=? AND workflow_status=?",
  ).run(ts, ts, workflowRunId, principal, WorkflowStatus.sleepingAwaitingHuman);
  store.db.prepare(
    "UPDATE studio_workflow_stages SET stage_status='failed', error_message='overnight checkpoint expired', finished_at=?, updated_at=? WHERE workflow_run_id=? AND stage_status=?",
  ).run(ts, ts, workflowRunId, StageStatus.sleepingAwaitingHuman);
}

export function applyWorkflowResumeCas(store, principal, workflowRunId, stages, ts, { humanGateKind = 'human_gate' } = {}) {
  const changes = store.db.prepare(
    'UPDATE studio_workflow_runs SET workflow_status=?, checkpoint_id=NULL, updated_at=? WHERE workflow_run_id=? AND principal_id=? AND workflow_status=?',
  ).run(WorkflowStatus.running, ts, workflowRunId, principal, WorkflowStatus.sleepingAwaitingHuman).changes;
  if (changes !== 1) {
    throw new StudioError('workflow-not-sleeping', `workflow ${workflowRunId} was already resumed or cancelled`);
  }
  const sleepingStage = stages.find(s => s.stage_status === StageStatus.sleepingAwaitingHuman);
  if (!sleepingStage) return;
  if (sleepingStage.kind === humanGateKind) {
    store.db.prepare(
      'UPDATE studio_workflow_stages SET stage_status=?, verdict=?, finished_at=?, updated_at=? WHERE stage_exec_id=?',
    ).run(StageStatus.completed, 'approved', ts, ts, sleepingStage.stage_exec_id);
  } else {
    store.db.prepare(
      "UPDATE studio_workflow_stages SET stage_status='pending', remote_run_id=NULL, deterministic_op_id=NULL, task_state_json='{}', verdict=NULL, error_message=NULL, finished_at=NULL, updated_at=? WHERE stage_exec_id=?",
    ).run(ts, sleepingStage.stage_exec_id);
  }
}

export function collectCancellableRunIds(stages) {
  const toCancel = new Set();
  for (const st of stages) {
    if (st.stage_status === StageStatus.running && st.remote_run_id) toCancel.add(st.remote_run_id);
    const tasks = parseTaskState(st.task_state_json);
    for (const t of Object.values(tasks)) {
      if (t?.remote_run_id && t.status !== StageStatus.completed) toCancel.add(t.remote_run_id);
    }
  }
  return toCancel;
}

/** Pure data-only placeholder substitution (zero eval, Object.hasOwn guarded, redacted blackboard values). */
export function renderStageTemplate(template, { goal = '', projectName = '', inputs = {}, stagesById = {}, artifacts = {} } = {}) {
  return String(template ?? '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr) => {
    const key = String(expr).trim();
    if (key === 'goal') return sanitizeOutputText(goal, 4000);
    if (key === 'project_name') return sanitizeOutputText(projectName || 'default', 120);
    if (key.startsWith('input.')) {
      const inKey = key.slice('input.'.length);
      if (!inputs || typeof inputs !== 'object' || !Object.hasOwn(inputs, inKey)) return '';
      const val = inputs[inKey];
      return val === undefined ? '' : sanitizeOutputText(typeof val === 'string' ? val : JSON.stringify(val), 2000);
    }
    if (key.startsWith('stage.')) {
      const parts = key.split('.');
      if (parts.length !== 3 || !Object.hasOwn(stagesById, parts[1])) return '';
      const st = stagesById[parts[1]];
      if (!st) return '';
      if (parts[2] === 'verdict') return sanitizeOutputText(st.verdict ?? '', 64);
      return sanitizeOutputText(st.output_summary ?? '', 2000);
    }
    if (key.startsWith('artifact.')) {
      const artKey = key.slice('artifact.'.length);
      if (!Object.hasOwn(artifacts, artKey)) return '';
      const val = artifacts[artKey];
      return val === undefined ? '' : sanitizeOutputText(typeof val === 'string' ? val : JSON.stringify(val), 2000);
    }
    return '';
  });
}

export function formatStageRow(row) {
  if (!row) return null;
  const tasks = parseTaskState(row.task_state_json);
  return {
    stage_exec_id: row.stage_exec_id,
    workflow_run_id: row.workflow_run_id,
    stage_id: row.stage_id,
    stage_index: row.stage_index,
    kind: row.kind,
    status: row.stage_status,
    attempt: row.attempt,
    deterministic_op_id: row.deterministic_op_id ?? null,
    remote_run_id: row.remote_run_id ?? null,
    ...(Object.keys(tasks).length > 0 ? { tasks } : {}),
    output_summary: row.output_summary ?? '',
    verdict: row.verdict ?? null,
    error_message: row.error_message ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    updated_at: row.updated_at,
  };
}

export function formatWorkflowRow(row, stageRows = []) {
  if (!row) return null;
  return {
    workflow_run_id: row.workflow_run_id,
    principal_id: row.principal_id,
    op_id: row.op_id,
    project_id: row.project_id ?? null,
    environment_id: row.environment_id ?? null,
    playbook_id: row.playbook_id,
    goal: row.goal,
    inputs: safeJsonParse(row.inputs_json, {}),
    artifacts: safeJsonParse(row.artifacts_json, {}),
    policy: safeJsonParse(row.policy_json, {}),
    status: row.workflow_status,
    current_stage_id: row.current_stage_id ?? null,
    checkpoint_id: row.checkpoint_id ?? null,
    error_code: row.error_code ?? null,
    error_message: row.error_message ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    stages: stageRows.map(formatStageRow),
  };
}
