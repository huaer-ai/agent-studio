// Control-plane additive SQLite migrations (Schema v19 run_history/run_events) + injectable extension migration hook (A-P1-2).
import {
  AutopilotRuleState,
  AutopilotRunState,
  PushSubscriptionState,
  NotificationChannelState,
  applyPhaseBMigrations as defaultExtensionMigrations,
} from '../agent-studio-extensions/schema.mjs';

export { AutopilotRuleState, AutopilotRunState, PushSubscriptionState, NotificationChannelState };

let extensionMigrationHook = defaultExtensionMigrations;

export function registerExtensionMigrations(fn) {
  extensionMigrationHook = typeof fn === 'function' ? fn : defaultExtensionMigrations;
}

export function applyPhaseBMigrations(store, version, now) {
  if (typeof extensionMigrationHook === 'function') extensionMigrationHook(store, version, now);
}

export const CONTROL_PLANE_JOURNAL_TABLES = Object.freeze({
  run_history: 'run_history',
  run_events: 'run_events',
});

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
}
