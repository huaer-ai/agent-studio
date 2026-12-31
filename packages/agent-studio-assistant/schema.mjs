// Business Layer 1 & Layer 2 domain enums, table symbols & limits (pure Node N1, zero DSH dependency).

export const MemoryScope = Object.freeze({
  global: 'global',
  project: 'project',
});

export const MemoryCategory = Object.freeze({
  preference: 'preference',
  decision: 'decision',
  fact: 'fact',
  contact: 'contact',
  workflowNote: 'workflow_note',
});

export const TriageSourceKind = Object.freeze({
  prEvent: 'pr_event',
  ciEvent: 'ci_event',
  webhook: 'webhook',
  runTerminal: 'run_terminal',
  autopilot: 'autopilot',
  workflow: 'workflow',
  manual: 'manual',
});

export const TriagePriority = Object.freeze({
  urgent: 'urgent',
  action: 'action',
  info: 'info',
  noise: 'noise',
});

export const TriageState = Object.freeze({
  open: 'open',
  dismissed: 'dismissed',
  promoted: 'promoted',
});

export const HumanCheckpointState = Object.freeze({
  sleepingAwaitingHuman: 'sleeping_awaiting_human',
  resumed: 'resumed',
  cancelled: 'cancelled',
  expired: 'expired',
});

export const TaskStatus = Object.freeze({
  todo: 'todo',
  inProgress: 'in_progress',
  waitingHuman: 'waiting_human',
  blocked: 'blocked',
  done: 'done',
  cancelled: 'cancelled',
});

export const TaskPriority = Object.freeze({
  high: 'high',
  normal: 'normal',
  low: 'low',
});

export const PLAYBOOK_SCHEMA_VERSION = 1;
export const DEFAULT_PLAYBOOK_ID = 'default-general';
export const PLAYBOOK_BUNDLE_FORMAT = 'agent-studio-playbook-bundle/v1';

export const StageKind = Object.freeze({
  agent: 'agent',
  parallel: 'parallel',
  verifyRo: 'verify_ro',
  humanGate: 'human_gate',
});

export const StageFailurePolicy = Object.freeze({
  fail: 'fail',
  parkHuman: 'park_human',
  retryStage: 'retry_stage',
});

export const ParallelIsolation = Object.freeze({
  shared: 'shared',
  worktree: 'worktree',
});

export const ParallelMergeStrategy = Object.freeze({
  none: 'none',
  diffSummary: 'diff_summary',
  cherryPick: 'cherry_pick',
});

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

export const ASSISTANT_LIMITS = Object.freeze({
  maxDigestSummaryChars: 240,
});

export const ASSISTANT_TABLES = Object.freeze({
  studio_memory_entries: 'studio_memory_entries',
  studio_triage_items: 'studio_triage_items',
  studio_human_checkpoints: 'studio_human_checkpoints',
  studio_assistant_tasks: 'studio_assistant_tasks',
  studio_playbooks: 'studio_playbooks',
  studio_workflow_runs: 'studio_workflow_runs',
  studio_workflow_stages: 'studio_workflow_stages',
});

export const studio_memory_entries = ASSISTANT_TABLES.studio_memory_entries;
export const studio_triage_items = ASSISTANT_TABLES.studio_triage_items;
export const studio_human_checkpoints = ASSISTANT_TABLES.studio_human_checkpoints;
export const studio_assistant_tasks = ASSISTANT_TABLES.studio_assistant_tasks;
export const studio_playbooks = ASSISTANT_TABLES.studio_playbooks;
export const studio_workflow_runs = ASSISTANT_TABLES.studio_workflow_runs;
export const studio_workflow_stages = ASSISTANT_TABLES.studio_workflow_stages;

export const ASSISTANT_DDL = Object.freeze({
  memory: `
    CREATE TABLE IF NOT EXISTS studio_memory_entries(
      memory_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, project_id TEXT,
      scope TEXT NOT NULL CHECK(scope IN ('global','project')),
      category TEXT NOT NULL CHECK(category IN ('preference','decision','fact','contact','workflow_note')),
      mem_key TEXT NOT NULL, value_text TEXT NOT NULL, source_actor TEXT NOT NULL DEFAULT 'owner',
      confirmed INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS studio_memory_principal_scope ON studio_memory_entries(principal_id, scope, project_id);
    CREATE INDEX IF NOT EXISTS studio_memory_principal_key ON studio_memory_entries(principal_id, mem_key);
  `,
  triage: `
    CREATE TABLE IF NOT EXISTS studio_triage_items(
      triage_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, project_id TEXT, environment_id TEXT,
      source_kind TEXT NOT NULL, dedupe_key TEXT,
      priority TEXT NOT NULL CHECK(priority IN ('urgent','action','info','noise')),
      title TEXT NOT NULL, summary TEXT NOT NULL, suggested_action TEXT NOT NULL DEFAULT '',
      requires_human INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','dismissed','promoted')),
      triage_model TEXT, promoted_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT);
    CREATE INDEX IF NOT EXISTS studio_triage_principal_state ON studio_triage_items(principal_id, state, updated_at);
    CREATE INDEX IF NOT EXISTS studio_triage_dedupe ON studio_triage_items(principal_id, dedupe_key, updated_at);
  `,
  checkpoints: `
    CREATE TABLE IF NOT EXISTS studio_human_checkpoints(
      checkpoint_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, project_id TEXT, environment_id TEXT,
      workflow_run_id TEXT, source_run_id TEXT, git_ref TEXT, expected_head_sha TEXT, native_session_id TEXT,
      title TEXT NOT NULL, summary TEXT NOT NULL, resume_prompt TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'sleeping_awaiting_human'
        CHECK(state IN ('sleeping_awaiting_human','resumed','cancelled','expired')),
      expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT);
    CREATE INDEX IF NOT EXISTS studio_checkpoints_principal_state ON studio_human_checkpoints(principal_id, state, updated_at);
  `,
  tasks: `
    CREATE TABLE IF NOT EXISTS studio_assistant_tasks(
      task_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','in_progress','waiting_human','blocked','done','cancelled')),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('high','normal','low')),
      project_id TEXT, environment_id TEXT, session_id TEXT, workflow_run_id TEXT,
      run_id TEXT, pr_binding_id TEXT, next_step TEXT NOT NULL DEFAULT '',
      progress_note TEXT NOT NULL DEFAULT '', due_at TEXT, created_by TEXT NOT NULL DEFAULT 'owner',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT);
    CREATE INDEX IF NOT EXISTS studio_tasks_principal_status ON studio_assistant_tasks(principal_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS studio_tasks_principal_env ON studio_assistant_tasks(principal_id, environment_id);
  `,
  playbooks: `
    CREATE TABLE IF NOT EXISTS studio_playbooks(
      playbook_id TEXT NOT NULL, principal_id TEXT NOT NULL, name TEXT NOT NULL,
      spec_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(principal_id, playbook_id));
  `,
  workflows: `
    CREATE TABLE IF NOT EXISTS studio_workflow_runs(
      workflow_run_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, op_id TEXT NOT NULL,
      project_id TEXT, environment_id TEXT, playbook_id TEXT NOT NULL, playbook_snapshot_json TEXT NOT NULL,
      policy_json TEXT NOT NULL DEFAULT '{}', goal TEXT NOT NULL, inputs_json TEXT NOT NULL DEFAULT '{}',
      artifacts_json TEXT NOT NULL DEFAULT '{}',
      workflow_status TEXT NOT NULL DEFAULT 'queued'
        CHECK(workflow_status IN ('queued','running','sleeping_awaiting_human','completed','failed','cancelled')),
      current_stage_id TEXT, checkpoint_id TEXT, error_code TEXT, error_message TEXT,
      started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(principal_id, op_id));
    CREATE INDEX IF NOT EXISTS studio_wf_runs_principal_status ON studio_workflow_runs(principal_id, workflow_status, updated_at);
    CREATE TABLE IF NOT EXISTS studio_workflow_stages(
      stage_exec_id TEXT PRIMARY KEY,
      workflow_run_id TEXT NOT NULL REFERENCES studio_workflow_runs(workflow_run_id) ON DELETE CASCADE,
      stage_id TEXT NOT NULL, stage_index INTEGER NOT NULL, kind TEXT NOT NULL,
      stage_status TEXT NOT NULL DEFAULT 'pending'
        CHECK(stage_status IN ('pending','running','sleeping_awaiting_human','completed','failed','skipped','cancelled')),
      attempt INTEGER NOT NULL DEFAULT 0, deterministic_op_id TEXT, remote_run_id TEXT,
      task_state_json TEXT NOT NULL DEFAULT '{}', output_summary TEXT NOT NULL DEFAULT '',
      verdict TEXT, error_message TEXT, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL,
      UNIQUE(workflow_run_id, stage_id));
    CREATE INDEX IF NOT EXISTS studio_wf_stages_run_idx ON studio_workflow_stages(workflow_run_id, stage_index);
  `,
});
