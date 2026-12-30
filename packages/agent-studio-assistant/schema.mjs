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
