// Extension system SQLite Schema 16-18 additive migrations & domain state enums (zero imports from control_plane).

export const ForgeProvider = Object.freeze({ github: 'github', gitlab: 'gitlab' });

export const PrBindingState = Object.freeze({
  watching: 'watching',
  reacting: 'reacting',
  awaitingHuman: 'awaiting_human',
  readyToMerge: 'ready_to_merge',
  paused: 'paused',
  closed: 'closed',
});

export const AutopilotRuleState = Object.freeze({
  enabled: 'enabled',
  paused: 'paused',
  removed: 'removed',
});

export const AutopilotRunState = Object.freeze({
  queued: 'queued',
  coding: 'coding',
  verifying: 'verifying',
  awaitingHuman: 'awaiting_human',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
});

export const PushSubscriptionState = Object.freeze({
  active: 'active',
  revoked: 'revoked',
});

export const NotificationChannelState = Object.freeze({
  enabled: 'enabled',
  paused: 'paused',
  removed: 'removed',
});

export const EXTENSION_TABLES = Object.freeze({
  pr_bindings: 'pr_bindings',
  autopilot_rules: 'autopilot_rules',
  autopilot_runs: 'autopilot_runs',
  push_subscriptions: 'push_subscriptions',
  notification_channels: 'notification_channels',
  approval_nonces: 'approval_nonces',
  studio_memory_entries: 'studio_memory_entries',
  studio_triage_items: 'studio_triage_items',
  studio_human_checkpoints: 'studio_human_checkpoints',
  studio_playbooks: 'studio_playbooks',
  studio_workflow_runs: 'studio_workflow_runs',
  studio_workflow_stages: 'studio_workflow_stages',
});

export const autopilot_rules = EXTENSION_TABLES.autopilot_rules;
export const autopilot_runs = EXTENSION_TABLES.autopilot_runs;
export const push_subscriptions = EXTENSION_TABLES.push_subscriptions;
export const notification_channels = EXTENSION_TABLES.notification_channels;

export function applyPhaseBMigrations(store, version, now) {
  const curVer = () => store.db.prepare('PRAGMA user_version').get().user_version;
  if (version < 16) store.transaction(() => {
    if (curVer() >= 16) return;
    store.db.exec(`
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
    `);
    store.db.exec('PRAGMA user_version=16;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(16,?)').run(now());
  });

  if (version < 17) store.transaction(() => {
    if (curVer() >= 17) return;
    store.db.exec(`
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
    `);
    store.db.exec('PRAGMA user_version=17;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(17,?)').run(now());
  });

  if (version < 18) store.transaction(() => {
    if (curVer() >= 18) return;
    store.db.exec(`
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
    `);
    store.db.exec('PRAGMA user_version=18;');
    store.db.prepare('INSERT INTO schema_migrations VALUES(18,?)').run(now());
  });
}
