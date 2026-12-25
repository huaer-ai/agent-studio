// Phase B (M4 PR Reactions & M5 Port Preview) Layer 2 orchestrator tool definitions.
export const PHASE_B_TOOL_SPECS = Object.freeze([
  {
    name: 'studio_pr_bind',
    description: 'Bind a ready workspace/worktree environment to a GitHub PR or self-hosted GitLab MR for bounded CI/review reactions (M4).',
    parameters: {
      required: ['environment_id'],
      properties: {
        environment_id: { type: 'string' }, pr_url: { type: 'string' }, pr_number: { type: 'integer', minimum: 1 },
        provider: { type: 'string', enum: ['github', 'gitlab'] }, host: { type: 'string' }, repo: { type: 'string' },
        branch: { type: 'string' }, policy: { type: 'object', additionalProperties: true },
      },
    },
    method: 'pr.bind',
  },
  {
    name: 'studio_pr_status',
    description: 'List active PR/MR reaction bindings (optionally filtered by environment_id) with CI/review/budget state.',
    parameters: { properties: { environment_id: { type: 'string' }, include_closed: { type: 'boolean' } } },
    method: 'pr.list',
  },
  {
    name: 'studio_pr_control',
    description: 'Control a PR reaction binding: pause, resume, reset_budget, trigger_fix (human-approved dispatch), sync_now, or unbind.',
    parameters: {
      required: ['binding_id', 'command'],
      properties: {
        binding_id: { type: 'string' },
        command: { type: 'string', enum: ['pause', 'resume', 'reset_budget', 'trigger_fix', 'sync_now', 'unbind'] },
        max_auto_rounds: { type: 'integer', minimum: 0, maximum: 10 },
      },
    },
    method: 'pr.control',
  },
  {
    name: 'studio_preview_open',
    description: 'Open an owner-authenticated zero-hole port preview tunnel (1024..65535, port 18080 blocked) to a connected sandbox or host workspace (M5).',
    parameters: {
      required: ['workspace_id', 'port'],
      properties: {
        workspace_id: { type: 'string' },
        port: { type: 'integer', minimum: 1024, maximum: 65535 },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 240 },
      },
    },
    method: 'preview.open',
  },
  {
    name: 'studio_preview_list',
    description: 'List active runtime port preview leases (optionally filtered by workspace_id).',
    parameters: { properties: { workspace_id: { type: 'string' } } },
    method: 'preview.list',
  },
  {
    name: 'studio_preview_close',
    description: 'Immediately close a port preview lease and tear down all active proxied streams.',
    parameters: { required: ['preview_id'], properties: { preview_id: { type: 'string' } } },
    method: 'preview.close',
  },
  {
    name: 'studio_autopilot_list',
    description: 'List configured Cron/Webhook/Manual Autopilot rules and their enabled/paused/circuit state (M6).',
    parameters: { properties: {} },
    method: 'autopilot.list',
  },
  {
    name: 'studio_autopilot_trigger',
    description: 'Manually trigger an Autopilot rule or release a held awaiting_human webhook run (M6).',
    parameters: {
      properties: {
        rule_id: { type: 'string' },
        ap_run_id: { type: 'string' },
        context: { type: 'string' },
      },
    },
    method: 'autopilot.trigger',
  },
  {
    name: 'studio_verifier_run',
    description: 'Run an independent physically read-only (:ro) Docker Verifier sandbox against a workspace and return a structured verdict (M6, I15).',
    parameters: {
      properties: {
        workspace_id: { type: 'string' },
        host_id: { type: 'string' },
        workspace_root: { type: 'string' },
        image: { type: 'string' },
        backend: { type: 'string', enum: ['dsh', 'claude-code', 'codex', 'agy', 'opencode'] },
        model: { type: 'string' },
        prompt: { type: 'string' },
        approval_timeout_sec: { type: 'integer', minimum: 30, maximum: 3600 },
        approval_on_timeout: { type: 'string', enum: ['deny', 'interrupt'] },
        retain_on_fail: { type: 'boolean' },
      },
    },
    method: 'verifier.run',
  },
  {
    name: 'studio_harness_list',
    description: 'List available M8 declarative ACP/CLI harnesses (built-in presets: grok-build, muse-code, cursor-cli, kimi-cli, pi-cli, plus Profile custom harnesses) and host installation status.',
    parameters: { properties: { host_id: { type: 'string' }, profile_id: { type: 'string' } } },
    method: 'harness.list',
  },
  {
    name: 'studio_agent_history',
    description: 'Query D6-B persisted AgentRun history from SQLite across restarts (set tree=true for nested parent->child Run trees).',
    parameters: {
      properties: {
        environment_id: { type: 'string' }, session_id: { type: 'string' }, parent_session_id: { type: 'string' },
        parent_run_id: { type: 'string' }, root_run_id: { type: 'string' },
        state: { type: 'string', enum: ['running', 'completed', 'interrupted', 'failed'] },
        include_read: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, tree: { type: 'boolean' },
      },
    },
    method: 'agent.history',
  },
  {
    name: 'studio_agent_replay',
    description: 'Replay persisted D6-B Run events from SQLite after a given seq even after daemon eviction or central restart.',
    parameters: {
      required: ['run_id'],
      properties: { run_id: { type: 'string' }, after_seq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 1000 } },
    },
    method: 'agent.replay',
  },
  {
    name: 'studio_agent_diff',
    description: 'Compute or load target-side per-turn Git diff summary (files, +additions/-deletions, dirty state) for a Run or Workspace.',
    parameters: { properties: { run_id: { type: 'string' }, workspace_id: { type: 'string' }, refresh: { type: 'boolean' } } },
    method: 'agent.diff',
  },
  {
    name: 'studio_agent_usage',
    description: 'Summarize per-run or fleet-wide token usage, USD cost, tool calls, and wall-clock duration grouped by host and backend.',
    parameters: {
      properties: {
        run_id: { type: 'string' }, environment_id: { type: 'string' }, host_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
    method: 'agent.usage',
  },
  {
    name: 'studio_worktree_batch_remove',
    description: 'Preview (dry_run=true) or safely batch-remove completed clean managed worktrees (never touches unmanaged dirs or active-run worktrees).',
    parameters: {
      properties: {
        workspace_ids: { type: 'array', items: { type: 'string' } },
        host_id: { type: 'string' },
        dry_run: { type: 'boolean' },
        force: { type: 'boolean' },
      },
    },
    method: 'workspace.worktree.batch_remove',
  },
  {
    name: 'studio_worktree_integrate',
    description: 'Preflight (dry_run=true, default) or atomically integrate patches from 1..16 parallel worktrees onto a target workspace with cross-worktree overlap detection, git apply --check, automatic undoable Git Checkpoint, and rollback-on-error.',
    parameters: {
      required: ['target_workspace_id', 'source_workspace_ids'],
      properties: {
        target_workspace_id: { type: 'string' },
        source_workspace_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
        dry_run: { type: 'boolean' },
        include_diffs: { type: 'boolean' },
        merge_strategy: { type: 'string', enum: ['3way', 'strict'] },
        file_selections: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
        allow_overlap: { type: 'boolean' },
        label: { type: 'string' },
      },
    },
    method: 'workspace.worktree.integrate',
  },
  {
    name: 'studio_agent_retry',
    description: 'Retry a failed or interrupted run on the same backend, or hand it off to another backend with an automatic redacted engineering handoff snapshot (original prompt, failure tail, and current git diff on disk).',
    parameters: {
      required: ['run_id'],
      properties: {
        run_id: { type: 'string' },
        backend: { type: 'string' },
        model: { type: 'string' },
        carry_context: { type: 'boolean' },
        extra_instruction: { type: 'string' },
      },
    },
    method: 'agent.retry',
  },
  {
    name: 'studio_super_agent_status',
    description: 'Inspect DSH Super Agent preset registration, active fleet concurrency, accumulated USD spend vs soft/hard caps, and #162 approval guardrails.',
    parameters: { properties: {} },
    method: 'super_agent.status',
  },
  {
    name: 'studio_super_agent_resume',
    description: 'Recover durable cross-restart fleet orchestration state in one call: running runs, pending human approvals, unread persisted terminal runs, derived worktrees, active PR bindings, and recommended next actions.',
    parameters: { properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    method: 'super_agent.resume',
  },
]);
