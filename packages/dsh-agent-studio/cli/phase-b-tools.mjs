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
]);
