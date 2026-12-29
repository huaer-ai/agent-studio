// SQLite schema, safe template interpolation, policy guards & row formatters for Business Layer 2 WorkflowEngine (Q15, Q17).
// Pure Node, zero DSH dependency (N1).
import { StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';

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

/** Pure data-only placeholder substitution (zero eval, Object.hasOwn guarded, redacted blackboard values). */
export function renderStageTemplate(template, { goal = '', projectName = '', stagesById = {}, artifacts = {} } = {}) {
  return String(template ?? '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr) => {
    const key = String(expr).trim();
    if (key === 'goal') return sanitizeOutputText(goal, 4000);
    if (key === 'project_name') return sanitizeOutputText(projectName || 'default', 120);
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
