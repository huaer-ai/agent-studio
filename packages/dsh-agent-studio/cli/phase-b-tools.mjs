// Phase B (M4 PR Reactions & M5 Port Preview) Layer 2 orchestrator tool definitions.
export const PHASE_B_TOOL_SPECS = Object.freeze([
  {
    name: 'studio_pr_bind',
    description: 'Bind a ready workspace/worktree environment to a GitHub PR or self-hosted GitLab MR for bounded CI/review reactions (M4; pass optional task_id to link it to a Goal Board task).',
    parameters: {
      required: ['environment_id'],
      properties: {
        environment_id: { type: 'string' }, task_id: { type: 'string' }, pr_url: { type: 'string' }, pr_number: { type: 'integer', minimum: 1 },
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
        backend: { type: 'string', enum: ['claude-code', 'codex', 'agy', 'opencode'] },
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
  {
    name: 'studio_project_list',
    description: 'List active Studio Projects with workspace bindings, allowed host tags, allowed playbooks, and USD budget caps.',
    parameters: { properties: { include_archived: { type: 'boolean' } } },
    method: 'project.list',
  },
  {
    name: 'studio_budget_status',
    description: 'Inspect unified full-stack BudgetLedger spend (remote runs + central LLM + auxiliary triage + :ro Verifier) globally or for a project/workspace.',
    parameters: { properties: { project_id: { type: 'string' }, workspace_id: { type: 'string' } } },
    method: 'budget.ledger.status',
  },
  {
    name: 'studio_memory_list',
    description: 'List long-term personal or project memory entries (preferences, decisions, facts, workflow notes; never secrets).',
    parameters: { properties: { project_id: { type: 'string' }, scope: { type: 'string', enum: ['global', 'project'] }, category: { type: 'string', enum: ['preference', 'decision', 'fact', 'contact', 'workflow_note'] }, query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    method: 'memory.list',
  },
  {
    name: 'studio_memory_put',
    description: 'Save or update a non-secret preference, decision, or workflow note in long-term memory (blocked in read-only triage contexts).',
    parameters: { required: ['key', 'value'], properties: { scope: { type: 'string', enum: ['global', 'project'] }, project_id: { type: 'string' }, category: { type: 'string', enum: ['preference', 'decision', 'fact', 'contact', 'workflow_note'] }, key: { type: 'string' }, value: { type: 'string' } } },
    method: 'memory.put',
  },
  {
    name: 'studio_memory_propose',
    description: 'Propose non-secret user preferences, decisions, or workflow notes as unconfirmed memory drafts for owner review (Q16). Pass structured { key, value, category } directly for reliable capture, or pass raw { text } for deterministic extraction.',
    parameters: {
      properties: {
        text: { type: 'string' },
        category: { type: 'string', enum: ['preference', 'decision', 'fact', 'contact', 'workflow_note'] },
        key: { type: 'string' },
        value: { type: 'string' },
        scope: { type: 'string', enum: ['global', 'project'] },
        project_id: { type: 'string' },
        max_drafts: { type: 'integer', minimum: 1, maximum: 12 },
      },
    },
    method: 'memory.propose',
  },
  {
    name: 'studio_memory_archive',
    description: 'Archive an outdated long-term memory entry.',
    parameters: { required: ['memory_id'], properties: { memory_id: { type: 'string' } } },
    method: 'memory.archive',
  },
  {
    name: 'studio_triage_list',
    description: 'List read-only triaged external events (PR/CI/Webhook/Run summaries) stored outside main assistant chat context.',
    parameters: { properties: { project_id: { type: 'string' }, state: { type: 'string', enum: ['open', 'dismissed', 'promoted', 'all'] }, priority: { type: 'string', enum: ['urgent', 'action', 'info', 'noise'] }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    method: 'triage.list',
  },
  {
    name: 'studio_triage_digest',
    description: 'Build an I17-redacted attention & morning digest compressing open triage items, sleeping overnight checkpoints, and today USD spend.',
    parameters: { properties: { project_id: { type: 'string' }, max_items: { type: 'integer', minimum: 1, maximum: 25 } } },
    method: 'triage.digest',
  },
  {
    name: 'studio_triage_resolve',
    description: 'Mark a triaged external event item as dismissed or promoted.',
    parameters: { required: ['triage_id'], properties: { triage_id: { type: 'string' }, state: { type: 'string', enum: ['dismissed', 'promoted'] } } },
    method: 'triage.resolve',
  },
  {
    name: 'studio_checkpoint_park',
    description: 'Park a zero-process overnight human checkpoint (sleeping_awaiting_human) with git_ref & expected_head_sha, releasing live processes and concurrency slots.',
    parameters: { required: ['title', 'summary'], properties: { project_id: { type: 'string' }, environment_id: { type: 'string' }, source_run_id: { type: 'string' }, git_ref: { type: 'string' }, expected_head_sha: { type: 'string' }, native_session_id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, resume_prompt: { type: 'string' }, ttl_hours: { type: 'number', minimum: 1, maximum: 168 } } },
    method: 'checkpoint.park',
  },
  {
    name: 'studio_checkpoint_list',
    description: 'List zero-process overnight human checkpoints awaiting review.',
    parameters: { properties: { project_id: { type: 'string' }, state: { type: 'string', enum: ['sleeping_awaiting_human', 'resumed', 'cancelled', 'expired', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    method: 'checkpoint.list',
  },
  {
    name: 'studio_session_followup',
    description: 'Queue a non-interrupting follow-up message to a managed Studio workspace session via agent.followup() (never steer; never central host I3).',
    parameters: { required: ['target_session_id', 'message'], properties: { target_session_id: { type: 'string' }, project_id: { type: 'string' }, message: { type: 'string' } } },
    method: 'session.followup',
    map: (args, exec) => {
      const callerSid = exec?.agent?.session?.id ?? exec?.agent?.id ?? null;
      return { ...args, ...(callerSid ? { caller_session_id: callerSid } : {}) };
    },
  },
  {
    name: 'studio_session_create',
    description: 'Create a new interactive DSH session inside a connected managed Studio workspace (never central host I3), optionally naming it, selecting a model/effort, queueing an initial_prompt via agent.followup(), and linking it to a tracked task_id.',
    parameters: {
      required: ['environment_id'],
      properties: {
        environment_id: { type: 'string' },
        title: { type: 'string' },
        initial_prompt: { type: 'string' },
        backend: { type: 'string' },
        dsh_provider: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string' },
        project_id: { type: 'string' },
        task_id: { type: 'string' },
      },
    },
    method: 'session.create_managed',
    map: (args, exec) => {
      const callerSid = exec?.agent?.session?.id ?? exec?.agent?.id ?? null;
      return { ...args, ...(callerSid ? { caller_session_id: callerSid } : {}) };
    },
  },
  {
    name: 'studio_task_create',
    description: 'Create a persistent cross-workspace personal goal/task on the Resident Assistant Goal Board (supports multiple concurrent goals linked to workspaces, sessions, workflows, or PRs; zero secrets).',
    parameters: {
      required: ['title'],
      properties: {
        title: { type: 'string' },
        notes: { type: 'string' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'waiting_human', 'blocked', 'done', 'cancelled'] },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        project_id: { type: 'string' },
        environment_id: { type: 'string' },
        session_id: { type: 'string' },
        workflow_run_id: { type: 'string' },
        run_id: { type: 'string' },
        pr_binding_id: { type: 'string' },
        next_step: { type: 'string' },
        progress_note: { type: 'string' },
        due_at: { type: 'string' },
      },
    },
    method: 'task.create',
  },
  {
    name: 'studio_task_list',
    description: 'List tracked cross-workspace personal goals/tasks enriched with live workspace connection, active run, workflow, and PR status.',
    parameters: {
      properties: {
        status: { type: 'string', enum: ['todo', 'in_progress', 'waiting_human', 'blocked', 'done', 'cancelled', 'all'] },
        project_id: { type: 'string' },
        environment_id: { type: 'string' },
        include_closed: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    method: 'task.list',
  },
  {
    name: 'studio_task_update',
    description: 'Update status, progress_note, next_step, priority, or linked session/workflow/run on a tracked cross-workspace goal/task.',
    parameters: {
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        notes: { type: 'string' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'waiting_human', 'blocked', 'done', 'cancelled'] },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        project_id: { type: 'string' },
        environment_id: { type: 'string' },
        session_id: { type: 'string' },
        workflow_run_id: { type: 'string' },
        run_id: { type: 'string' },
        pr_binding_id: { type: 'string' },
        next_step: { type: 'string' },
        progress_note: { type: 'string' },
        due_at: { type: 'string' },
      },
    },
    method: 'task.update',
  },
  {
    name: 'studio_playbook_list',
    description: 'List declarative zero-eval Layer 2 Playbook packs (including out-of-the-box default-general).',
    parameters: { properties: {} },
    method: 'playbook.list',
  },
  {
    name: 'studio_playbook_get',
    description: 'Inspect one declarative Playbook pack (roles, stages, constraints).',
    parameters: { required: ['playbook_id'], properties: { playbook_id: { type: 'string' } } },
    method: 'playbook.get',
  },
  {
    name: 'studio_workflow_start',
    description: 'Launch a detached async persistent Layer 2 WorkflowRun from a declarative Playbook; returns workflow_run_id immediately and survives restarts (pass optional task_id to link it to a Goal Board task).',
    parameters: { required: ['goal'], properties: { op_id: { type: 'string' }, playbook_id: { type: 'string' }, project_id: { type: 'string' }, environment_id: { type: 'string' }, task_id: { type: 'string' }, goal: { type: 'string' }, inputs: { type: 'object', additionalProperties: true } } },
    method: 'workflow.start',
  },
  {
    name: 'studio_workflow_list',
    description: 'List detached Layer 2 WorkflowRuns (running, sleeping_awaiting_human, completed, failed, cancelled).',
    parameters: { properties: { project_id: { type: 'string' }, status: { type: 'string', enum: ['queued', 'running', 'sleeping_awaiting_human', 'completed', 'failed', 'cancelled', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    method: 'workflow.list',
  },
  {
    name: 'studio_workflow_get',
    description: 'Inspect a detached Layer 2 WorkflowRun including all stage executions, deterministic op_ids, verdicts, and sleeping checkpoint_id.',
    parameters: { required: ['workflow_run_id'], properties: { workflow_run_id: { type: 'string' } } },
    method: 'workflow.get',
  },
  {
    name: 'studio_workflow_cancel',
    description: 'Cancel a running or sleeping Layer 2 WorkflowRun and abort active child runs.',
    parameters: { required: ['workflow_run_id'], properties: { workflow_run_id: { type: 'string' } } },
    method: 'workflow.cancel',
  },
]);
