// Single-SQLite schema migrations (Schema v16-v22) with ZERO reverse imports from extensions/assistant (KC-01, KC-05, KC-09, Q19, Q20).
// Keeps `module: store` strictly leaf (`depends_on: []`) while guaranteeing atomic single-DB VACUUM INTO consistency (N2).

export const AutopilotRuleState = Object.freeze({ enabled: 'enabled', paused: 'paused', removed: 'removed' });
export const AutopilotRunState = Object.freeze({
  queued: 'queued', coding: 'coding', verifying: 'verifying',
  awaitingHuman: 'awaiting_human', completed: 'completed', failed: 'failed', cancelled: 'cancelled',
});
export const PushSubscriptionState = Object.freeze({ active: 'active', revoked: 'revoked' });
export const NotificationChannelState = Object.freeze({ enabled: 'enabled', paused: 'paused', removed: 'removed' });

export const CONTROL_PLANE_JOURNAL_TABLES = Object.freeze({
  run_history: 'run_history',
  run_events: 'run_events',
});

export const THREE_LAYER_V20_TABLES = Object.freeze({
  studio_projects: 'studio_projects',
  studio_project_workspaces: 'studio_project_workspaces',
  budget_ledger_entries: 'budget_ledger_entries',
  studio_memory_entries: 'studio_memory_entries',
  studio_triage_items: 'studio_triage_items',
  studio_human_checkpoints: 'studio_human_checkpoints',
  studio_playbooks: 'studio_playbooks',
  studio_workflow_runs: 'studio_workflow_runs',
  studio_workflow_stages: 'studio_workflow_stages',
});

export const THREE_LAYER_V21_TABLES = Object.freeze({
  studio_assistant_tasks: 'studio_assistant_tasks',
});

export const PHASE_B_DDL = Object.freeze({
  v16: `
    CREATE TABLE IF NOT EXISTS pr_bindings(
      binding_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
      environment_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
      provider TEXT NOT NULL CHECK(provider IN ('github','gitlab')),
      host TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, branch TEXT NOT NULL,
      last_head_sha TEXT,
      state TEXT NOT NULL CHECK(state IN ('watching','reacting','awaiting_human','ready_to_merge','paused','closed')),
      ci_state TEXT NOT NULL DEFAULT 'unknown', review_state TEXT NOT NULL DEFAULT 'none',
      mergeable_state TEXT NOT NULL DEFAULT 'unknown', auto_policy_json TEXT NOT NULL,
      auto_rounds_used INTEGER NOT NULL DEFAULT 0, active_run_id TEXT, etag TEXT,
      next_poll_at INTEGER, last_polled_at TEXT, error_code TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS pr_bindings_live_env ON pr_bindings(principal_id,environment_id) WHERE state!='closed';
    CREATE UNIQUE INDEX IF NOT EXISTS pr_bindings_live_pr ON pr_bindings(principal_id,provider,host,repo,pr_number) WHERE state!='closed';
    CREATE TABLE IF NOT EXISTS pr_reaction_events(
      event_id TEXT PRIMARY KEY, binding_id TEXT NOT NULL REFERENCES pr_bindings(binding_id),
      event_kind TEXT NOT NULL, head_sha TEXT NOT NULL, source_id TEXT NOT NULL,
      actor_login TEXT, trusted INTEGER NOT NULL DEFAULT 0,
      disposition TEXT NOT NULL CHECK(disposition IN ('queued','dispatched','held_for_human','ignored','failed')),
      run_id TEXT, summary_json TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(binding_id,event_kind,head_sha,source_id));
  `,
  v17: `
    CREATE TABLE IF NOT EXISTS autopilot_rules(
      rule_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
      trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('cron','webhook','manual')),
      schedule_expr TEXT, timezone TEXT NOT NULL DEFAULT 'UTC',
      webhook_provider TEXT CHECK(webhook_provider IS NULL OR webhook_provider IN ('github','gitlab','generic_signed')),
      webhook_secret_ref TEXT, filter_json TEXT NOT NULL DEFAULT '{}',
      target_host_id TEXT, target_repo_root TEXT, target_env_id TEXT,
      template_kind TEXT NOT NULL CHECK(template_kind IN ('single_sandbox','coder_verifier','verifier_only')),
      template_json TEXT NOT NULL DEFAULT '{}',
      approval_timeout_sec INTEGER NOT NULL DEFAULT 300,
      approval_on_timeout TEXT NOT NULL DEFAULT 'deny' CHECK(approval_on_timeout IN ('deny','interrupt')),
      max_concurrent_runs INTEGER NOT NULL DEFAULT 1,
      daily_run_cap INTEGER NOT NULL DEFAULT 10,
      min_interval_sec INTEGER NOT NULL DEFAULT 60,
      state TEXT NOT NULL CHECK(state IN ('enabled','paused','removed')),
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER, last_run_at TEXT, error_code TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS autopilot_rules_name ON autopilot_rules(principal_id,name) WHERE state!='removed';
    CREATE TABLE IF NOT EXISTS autopilot_runs(
      ap_run_id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL REFERENCES autopilot_rules(rule_id),
      principal_id TEXT NOT NULL,
      trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('cron','webhook','manual')),
      trigger_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','coding','verifying','awaiting_human','completed','failed','cancelled')),
      coder_env_id TEXT, coder_run_id TEXT, verifier_env_id TEXT, verifier_run_id TEXT,
      verify_round INTEGER NOT NULL DEFAULT 0, max_verify_rounds INTEGER NOT NULL DEFAULT 1,
      verdict TEXT, summary TEXT, error_code TEXT,
      started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(rule_id,trigger_key));
  `,
  v18: `
    CREATE TABLE IF NOT EXISTS push_subscriptions(
      sub_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, label TEXT NOT NULL,
      endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth_secret TEXT NOT NULL,
      user_agent TEXT, state TEXT NOT NULL CHECK(state IN ('active','revoked')),
      last_ok_at TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(principal_id,endpoint));
    CREATE TABLE IF NOT EXISTS notification_channels(
      channel_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('feishu','slack','telegram','dingtalk','webhook_notify')),
      name TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}',
      secret_ref TEXT, signing_secret_ref TEXT,
      allowed_user_ids_json TEXT NOT NULL DEFAULT '[]',
      callback_mode TEXT NOT NULL DEFAULT 'pwa_link_only' CHECK(callback_mode IN ('pwa_link_only','interactive_callback')),
      high_risk_require_pwa INTEGER NOT NULL DEFAULT 1,
      push_delay_sec INTEGER NOT NULL DEFAULT 10,
      state TEXT NOT NULL CHECK(state IN ('enabled','paused','removed')),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approval_nonces(
      nonce_hash TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES notification_channels(channel_id),
      principal_id TEXT NOT NULL, run_id TEXT NOT NULL, approval_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('allow','deny')),
      payload_sha256 TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT,
      created_at TEXT NOT NULL);
  `,
});

export const PROJECT_TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS studio_projects(
    project_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', default_profile_id TEXT,
    allowed_host_tags_json TEXT NOT NULL DEFAULT '[]', allowed_playbooks_json TEXT NOT NULL DEFAULT '[]',
    budget_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','archived')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS studio_projects_principal_state ON studio_projects(principal_id, state);
  CREATE TABLE IF NOT EXISTS studio_project_workspaces(
    project_id TEXT NOT NULL REFERENCES studio_projects(project_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL, workspace_id TEXT NOT NULL, bound_at TEXT NOT NULL,
    PRIMARY KEY(principal_id, workspace_id));
  CREATE INDEX IF NOT EXISTS studio_project_ws_project ON studio_project_workspaces(project_id);
`;

export const BUDGET_LEDGER_DDL = `
  CREATE TABLE IF NOT EXISTS budget_ledger_entries(
    entry_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, project_id TEXT,
    source TEXT NOT NULL, ref_id TEXT, provider TEXT, model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0, day_key TEXT NOT NULL, month_key TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS budget_ledger_principal_day ON budget_ledger_entries(principal_id, day_key);
  CREATE INDEX IF NOT EXISTS budget_ledger_principal_month ON budget_ledger_entries(principal_id, month_key);
  CREATE INDEX IF NOT EXISTS budget_ledger_project_day ON budget_ledger_entries(project_id, day_key);
  CREATE INDEX IF NOT EXISTS budget_ledger_project_month ON budget_ledger_entries(project_id, month_key);
`;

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

export const V22_COMPOSITE_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS approval_nonces_approval_unused ON approval_nonces(approval_id, run_id) WHERE used_at IS NULL;
  CREATE INDEX IF NOT EXISTS approval_nonces_created ON approval_nonces(created_at);
  CREATE INDEX IF NOT EXISTS audit_events_principal_created ON audit_events(principal_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS audit_events_action_resource ON audit_events(action, resource_id);
  CREATE INDEX IF NOT EXISTS audit_events_created ON audit_events(created_at);
  CREATE INDEX IF NOT EXISTS autopilot_runs_principal_created ON autopilot_runs(principal_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS autopilot_runs_rule_state_created ON autopilot_runs(rule_id, state, created_at DESC);
  CREATE INDEX IF NOT EXISTS studio_triage_dedupe_created ON studio_triage_items(principal_id, dedupe_key, state, created_at DESC);
  CREATE INDEX IF NOT EXISTS budget_ledger_principal_created ON budget_ledger_entries(principal_id, created_at);
  CREATE INDEX IF NOT EXISTS budget_ledger_project_created ON budget_ledger_entries(project_id, created_at);
`;

function defaultPhaseBMigrations(store, version, now) {
  const curVer = () => store.db.prepare('PRAGMA user_version').get().user_version;
  for (const [ver, sql] of [[16, PHASE_B_DDL.v16], [17, PHASE_B_DDL.v17], [18, PHASE_B_DDL.v18]]) {
    if (version < ver) store.transaction(() => {
      if (curVer() >= ver) return;
      store.db.exec(sql);
      store.db.exec(`PRAGMA user_version=${ver};`);
      store.db.prepare('INSERT INTO schema_migrations VALUES(?,?)').run(ver, now());
    });
  }
}

let extensionMigrationHook = defaultPhaseBMigrations;

export function registerExtensionMigrations(fn) {
  extensionMigrationHook = typeof fn === 'function' ? fn : defaultPhaseBMigrations;
}

export function applyPhaseBMigrations(store, version, now) {
  if (typeof extensionMigrationHook === 'function') extensionMigrationHook(store, version, now);
}

const V20_THREE_LAYER_DDL = [
  PROJECT_TABLES_DDL,
  BUDGET_LEDGER_DDL,
  ASSISTANT_DDL.memory,
  ASSISTANT_DDL.triage,
  ASSISTANT_DDL.checkpoints,
  ASSISTANT_DDL.playbooks,
  ASSISTANT_DDL.workflows,
].join('\n');

export function applyControlPlaneMigrations(store, version, now) {
  if (version < 19) store.transaction(() => {
    const cur = store.db.prepare('PRAGMA user_version').get().user_version;
    if (cur >= 19) return;
    if (cur < 18) throw new Error(`schema-migration-order: expected user_version>=18 before v19, got ${cur}`);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS run_history(
        run_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, environment_id TEXT NOT NULL,
        host_id TEXT, session_id TEXT NOT NULL, parent_session_id TEXT, parent_run_id TEXT,
        root_run_id TEXT, label TEXT, backend TEXT NOT NULL, model TEXT,
        state TEXT NOT NULL CHECK(state IN ('running','completed','interrupted','failed')),
        exit_code INTEGER, error_code TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
        diff_summary_json TEXT, read_at TEXT, started_at TEXT NOT NULL,
        finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS run_history_principal_updated ON run_history(principal_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS run_history_env_updated ON run_history(environment_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS run_history_parent_run ON run_history(parent_run_id);
      CREATE INDEX IF NOT EXISTS run_history_parent_session ON run_history(parent_session_id);
      CREATE TABLE IF NOT EXISTS run_events(
        run_id TEXT NOT NULL REFERENCES run_history(run_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(run_id, seq));
    `);
    store.db.exec('PRAGMA user_version=19;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(19,?)').run(now());
  });

  if (version < 20) {
    const preCur = store.db.prepare('PRAGMA user_version').get().user_version;
    if (preCur < 20) {
      if (preCur < 19) throw new Error(`schema-migration-order: expected user_version>=19 before v20, got ${preCur}`);
      // SQLite requires PRAGMA foreign_keys=OFF outside the transaction during hosts table rebuild (KC-09).
      store.db.exec('PRAGMA foreign_keys=OFF;');
      try {
        store.transaction(() => {
          const cur = store.db.prepare('PRAGMA user_version').get().user_version;
          if (cur >= 20) return;
          store.db.exec(`
            CREATE TABLE hosts_v20(
              host_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
              transport TEXT NOT NULL CHECK(transport IN ('ssh','daemon')), alias TEXT NOT NULL,
              tags_json TEXT NOT NULL DEFAULT '[]',
              state TEXT NOT NULL CHECK(state IN ('registering','ready','failed','removed')),
              generation INTEGER NOT NULL DEFAULT 1, identity TEXT, hostname TEXT, platform TEXT,
              helper_version TEXT, helper_path TEXT, helper_sha256 TEXT, node_path TEXT, node_version TEXT,
              tools_json TEXT NOT NULL DEFAULT '{}', error_code TEXT,
              created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
              arch TEXT CHECK(arch IS NULL OR arch IN ('linux/amd64','linux/arm64')),
              daemon_sha256 TEXT,
              docker_ready INTEGER NOT NULL DEFAULT 0 CHECK(docker_ready IN (0,1)),
              managed_config_dir TEXT);
            INSERT INTO hosts_v20(
              host_id, principal_id, name, transport, alias, tags_json, state, generation,
              identity, hostname, platform, helper_version, helper_path, helper_sha256,
              node_path, node_version, tools_json, error_code, created_at, updated_at,
              arch, daemon_sha256, docker_ready, managed_config_dir
            )
            SELECT
              host_id, principal_id, name,
              CASE WHEN json_valid(tools_json) AND json_extract(tools_json, '$.reverse_ws') = 1 THEN 'daemon' ELSE transport END,
              alias, tags_json, state, generation,
              identity, hostname, platform, helper_version, helper_path, helper_sha256,
              node_path, node_version, tools_json, error_code, created_at, updated_at,
              arch, daemon_sha256, docker_ready, managed_config_dir
            FROM hosts;
            DROP TABLE hosts;
            ALTER TABLE hosts_v20 RENAME TO hosts;
            CREATE UNIQUE INDEX hosts_live_name ON hosts(principal_id,name) WHERE state!='removed';
          `);
          store.db.exec(V20_THREE_LAYER_DDL);
          const triageCols = store.db.prepare('PRAGMA table_info(studio_triage_items)').all();
          if (!triageCols.some(c => c.name === 'promoted_ref')) store.db.exec('ALTER TABLE studio_triage_items ADD COLUMN promoted_ref TEXT');
          const stageCols = store.db.prepare('PRAGMA table_info(studio_workflow_stages)').all();
          if (!stageCols.some(c => c.name === 'task_state_json')) store.db.exec("ALTER TABLE studio_workflow_stages ADD COLUMN task_state_json TEXT NOT NULL DEFAULT '{}'");
          store.db.exec('PRAGMA user_version=20;');
          store.db.prepare('INSERT INTO schema_migrations VALUES(20,?)').run(now());
        });
      } finally {
        store.db.exec('PRAGMA foreign_keys=ON;');
      }
      const fkBad = store.db.prepare('PRAGMA foreign_key_check').all();
      if (fkBad.length > 0) throw new Error(`schema-v20-fk-check-failed: ${fkBad.length} foreign key violation(s)`);
    }
  }

  if (version < 21) store.transaction(() => {
    const cur = store.db.prepare('PRAGMA user_version').get().user_version;
    if (cur >= 21) return;
    if (cur < 20) throw new Error(`schema-migration-order: expected user_version>=20 before v21, got ${cur}`);
    store.db.exec(ASSISTANT_DDL.tasks);
    store.db.exec('PRAGMA user_version=21;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(21,?)').run(now());
  });

  if (version < 22) store.transaction(() => {
    const cur = store.db.prepare('PRAGMA user_version').get().user_version;
    if (cur >= 22) return;
    if (cur < 21) throw new Error(`schema-migration-order: expected user_version>=21 before v22, got ${cur}`);
    store.db.exec(V22_COMPOSITE_INDEXES_DDL);
    store.db.exec('PRAGMA user_version=22;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(22,?)').run(now());
  });
}
