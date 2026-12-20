import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { applyPhaseBMigrations } from './store-migrations.mjs';

// Current-runtime gates share this value; numbered migration steps remain historical.
export const CURRENT_SCHEMA_VERSION = 19;

export const HostState = Object.freeze({
  registering: 'registering',
  ready: 'ready',
  failed: 'failed',
  removed: 'removed',
});

export const ProfileState = Object.freeze({
  ready: 'ready',
  removed: 'removed',
});

export const EnvironmentState = Object.freeze({
  creating: 'creating',
  ready: 'ready',
  failed: 'failed',
  unknown: 'unknown',
  removed: 'removed',
});

export const ChannelState = Object.freeze({
  disconnected: 'disconnected',
  connecting: 'connecting',
  connected: 'connected',
  suspended: 'suspended',
});

export const EnvironmentKind = Object.freeze({
  host: 'host',
  sandbox: 'sandbox',
});

export const HostArch = Object.freeze({
  amd64: 'linux/amd64',
  arm64: 'linux/arm64',
});

export const AgentBackend = Object.freeze({
  dsh: 'dsh',
  claudeCode: 'claude-code',
  codex: 'codex',
  agy: 'agy',
  opencode: 'opencode',
});

export const ForgeProvider = Object.freeze({ github: 'github', gitlab: 'gitlab' });

export const PrBindingState = Object.freeze({
  watching: 'watching',
  reacting: 'reacting',
  awaitingHuman: 'awaiting_human',
  readyToMerge: 'ready_to_merge',
  paused: 'paused',
  closed: 'closed',
});

export class StudioError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}
export function requireThat(condition, code, message) {
  if (!condition) throw new StudioError(code, message);
}
export function fields(input, allowed, required = []) {
  requireThat(input && typeof input === 'object' && !Array.isArray(input), 'invalid-input');
  for (const key of Object.keys(input)) requireThat(allowed.includes(key), 'unknown-field', String(key).slice(0, 100));
  for (const key of required) requireThat(Object.hasOwn(input, key), 'missing-field', key);
  return input;
}
export function text(value, name, max = 200) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value), 'invalid-input', name);
  return value.trim();
}
export const id = prefix => `${prefix}-${randomUUID()}`;
export const now = () => new Date().toISOString();

const BASE_SCHEMA = `
CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE deployment(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE audit_events(
  event_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, action TEXT NOT NULL,
  resource_id TEXT NOT NULL, outcome TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);
`;

const OP_MIGRATION_SQL = "SELECT key, value FROM deployment WHERE key LIKE 'agent\\_dispatch\\_op:%' ESCAPE '\\' OR key LIKE 'agent\\_control\\_op:%' ESCAPE '\\'";
const BINDING_MIGRATION_SQL = "SELECT key, value FROM deployment WHERE key LIKE 'agent\\_run\\_binding:%' ESCAPE '\\'";
const parseOpMigrationJson = (raw, key) => {
  let rec;
  try { rec = JSON.parse(raw); }
  catch (err) {
    // Never include raw record text or parser snippets in errors/logs so plaintext markers cannot leak.
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: malformed JSON (${err?.name ?? 'SyntaxError'})`);
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: expected JSON object`);
  }
  return rec;
};
const parseBindingMigrationJson = (raw, key) => {
  try { return JSON.parse(raw); }
  catch (err) { console.warn(`corrupt binding record skipped during migration: ${key} (${err?.name ?? 'Error'})`); return null; }
};
const VALID_HMAC_FP = /^hmac-sha256:[0-9a-f]{64}$/;
const classifyOpFingerprint = (rec, key) => {
  if (typeof rec.fp !== 'string' || !rec.fp) {
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: invalid fp field`);
  }
  if (VALID_HMAC_FP.test(rec.fp)) return 'hmac';
  if (rec.fp.startsWith('hmac-sha256:')) {
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: malformed hmac fp`);
  }
  let parsed;
  try { parsed = JSON.parse(rec.fp); }
  catch (err) {
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: unrecognized legacy fp (${err?.name ?? 'SyntaxError'})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StudioError('corrupt-op-record', `cannot inspect or migrate op record ${key}: unrecognized legacy fp shape`);
  }
  return 'legacy';
};
const extractDispatchOpId = (key, rec) => {
  if (typeof rec?.op_id === 'string' && rec.op_id) return rec.op_id;
  if (!key.startsWith('agent_dispatch_op:')) return null;
  const rest = key.slice('agent_dispatch_op:'.length);
  const sep = rest.indexOf(':');
  return sep > 0 && sep + 1 < rest.length ? rest.slice(sep + 1) : null;
};

/**
 * Shared atomic transactional upgrade migration (used by Store, AgentRunCoordinator, and offline backupState snapshots):
 * 1) Rewrites all legacy plaintext JSON fp values across dispatch/control ops to keyed HMAC-SHA256 digests.
 * 2) Backfills missing op_id onto legacy agent_run_binding records for O(1) reconcile status lookup.
 * Separates JSON parse errors (skipped) from SQLite write errors (propagated & rolled back atomically).
 */
export function migrateLegacyOpFingerprintsDb(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment'").get()) return 0;
  const preOps = db.prepare(OP_MIGRATION_SQL).all();
  if (preOps.length === 0) return 0;
  let needFp = false;
  const preRunToOp = new Map();
  for (const row of preOps) {
    const rec = parseOpMigrationJson(row.value, row.key);
    if (classifyOpFingerprint(rec, row.key) === 'legacy') needFp = true;
    if (row.key.startsWith('agent_dispatch_op:') && typeof rec.run_id === 'string' && rec.run_id) {
      const opId = extractDispatchOpId(row.key, rec);
      if (opId) preRunToOp.set(rec.run_id, opId);
    }
  }
  let needBind = false;
  if (!needFp && preRunToOp.size > 0) {
    for (const row of db.prepare(BINDING_MIGRATION_SQL).all()) {
      const rec = parseBindingMigrationJson(row.value, row.key);
      if (rec && (!rec.op_id || typeof rec.op_id !== 'string') && preRunToOp.has(rec.run_id)) { needBind = true; break; }
    }
  }
  if (!needFp && !needBind) return 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const opRows = db.prepare(OP_MIGRATION_SQL).all();
    const fpTargets = [];
    const runToOp = new Map();
    for (const row of opRows) {
      const rec = parseOpMigrationJson(row.value, row.key);
      if (classifyOpFingerprint(rec, row.key) === 'legacy') fpTargets.push({ key: row.key, rec });
      if (row.key.startsWith('agent_dispatch_op:') && typeof rec.run_id === 'string' && rec.run_id) {
        const opId = extractDispatchOpId(row.key, rec);
        if (opId) runToOp.set(rec.run_id, opId);
      }
    }
    const update = db.prepare('UPDATE deployment SET value=? WHERE key=?');
    let migrated = 0;
    if (fpTargets.length > 0) {
      let hmacKey = db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_fp_hmac_key')?.value;
      if (!hmacKey) {
        db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run('agent_fp_hmac_key', randomBytes(32).toString('hex'));
        hmacKey = db.prepare('SELECT value FROM deployment WHERE key=?').get('agent_fp_hmac_key')?.value;
      }
      for (const { key, rec } of fpTargets) {
        rec.fp = `hmac-sha256:${createHmac('sha256', hmacKey).update(rec.fp).digest('hex')}`;
        update.run(JSON.stringify(rec), key);
        migrated += 1;
      }
    }
    if (runToOp.size > 0) {
      for (const row of db.prepare(BINDING_MIGRATION_SQL).all()) {
        const rec = parseBindingMigrationJson(row.value, row.key);
        if (!rec || (typeof rec.op_id === 'string' && rec.op_id)) continue;
        const opId = runToOp.get(rec.run_id);
        if (!opId) continue;
        rec.op_id = opId;
        update.run(JSON.stringify(rec), row.key);
        migrated += 1;
      }
    }
    db.exec('COMMIT');
    return migrated;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class Store {
  constructor(root) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    this.path = join(root, 'bindings.sqlite');
    this.db = new DatabaseSync(this.path);
    try {
      this.#init();
    } catch (error) {
      try { this.db.close(); } catch (closeErr) { void closeErr; }
      throw error;
    }
  }

  #init() {
    chmodSync(this.path, 0o600);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    requireThat(version <= CURRENT_SCHEMA_VERSION, 'newer-database');

    if (version === 0) this.transaction(() => {
      this.db.exec(BASE_SCHEMA);
      const at = now();
      const record = this.db.prepare('INSERT INTO schema_migrations VALUES(?,?)');
      // Versions 1-10 belonged to retired v0.4 preview tables (Q5=C); keep contiguous history.
      for (let step = 1; step <= 10; step += 1) record.run(step, at);
      this.db.exec('PRAGMA user_version=10');
    });

    if (version < 11) this.transaction(() => {
      // Host inventory (FR-02): registered machines, their verified daemon/helper and stable identity.
      this.db.exec(`CREATE TABLE hosts(
          host_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          transport TEXT NOT NULL CHECK(transport IN ('ssh')), alias TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          state TEXT NOT NULL CHECK(state IN ('registering','ready','failed','removed')),
          generation INTEGER NOT NULL DEFAULT 1, identity TEXT, hostname TEXT, platform TEXT,
          helper_version TEXT, helper_path TEXT, helper_sha256 TEXT, node_path TEXT, node_version TEXT,
          tools_json TEXT NOT NULL DEFAULT '{}', error_code TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE UNIQUE INDEX hosts_live_name ON hosts(principal_id,name) WHERE state!='removed';
        PRAGMA user_version=11;`);
      this.db.prepare('INSERT INTO schema_migrations VALUES(11,?)').run(now());
    });

    if (version < 12) this.transaction(() => {
      // Workspaces / environments: remote directory or sandbox bound to a central empty anchor.
      this.db.exec(`CREATE TABLE workspaces(
          workspace_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          host_id TEXT NOT NULL REFERENCES hosts, remote_root TEXT NOT NULL,
          anchor_path TEXT NOT NULL UNIQUE, dsh_workspace_id TEXT,
          state TEXT NOT NULL CHECK(state IN ('creating','ready','failed','removed')),
          error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE UNIQUE INDEX workspaces_live ON workspaces(principal_id,host_id,remote_root) WHERE state!='removed';
        PRAGMA user_version=12;`);
      this.db.prepare('INSERT INTO schema_migrations VALUES(12,?)').run(now());
    });

    if (version < 13) this.transaction(() => {
      this.db.exec(`CREATE TABLE environment_profiles(
          profile_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
          state TEXT NOT NULL CHECK(state IN ('ready','removed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE UNIQUE INDEX environment_profiles_name ON environment_profiles(principal_id,name) WHERE state='ready';
        CREATE TABLE environment_profile_versions(
          profile_id TEXT NOT NULL REFERENCES environment_profiles, version INTEGER NOT NULL CHECK(version>0),
          content_json TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(profile_id,version));
        CREATE TABLE host_profiles(
          host_id TEXT PRIMARY KEY REFERENCES hosts, profile_id TEXT NOT NULL REFERENCES environment_profiles, assigned_at TEXT NOT NULL);
        PRAGMA user_version=13;`);
      this.db.prepare('INSERT INTO schema_migrations VALUES(13,?)').run(now());
    });

    if (version < 14) this.transaction(() => {
      // Kernel v2 migration (Q2=B, Q3=B, Q5=C, Q9=A, Q10=A, Q11=B):
      // 1) Extend hosts with arch (linux/amd64|linux/arm64), Go daemon digest, docker_ready and managed_config_dir.
      const hostCols = new Set(this.db.prepare('PRAGMA table_info(hosts)').all().map(col => col.name));
      if (!hostCols.has('arch')) this.db.exec("ALTER TABLE hosts ADD COLUMN arch TEXT CHECK(arch IS NULL OR arch IN ('linux/amd64','linux/arm64'))");
      if (!hostCols.has('daemon_sha256')) this.db.exec('ALTER TABLE hosts ADD COLUMN daemon_sha256 TEXT');
      if (!hostCols.has('docker_ready')) this.db.exec('ALTER TABLE hosts ADD COLUMN docker_ready INTEGER NOT NULL DEFAULT 0 CHECK(docker_ready IN (0,1))');
      if (!hostCols.has('managed_config_dir')) this.db.exec('ALTER TABLE hosts ADD COLUMN managed_config_dir TEXT');

      // 2) Extend workspaces into unified environments (host|sandbox, container_id, generation, persistent tombstone, unknown state).
      this.db.exec(`
        CREATE TABLE workspaces_v14(
          workspace_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          host_id TEXT NOT NULL REFERENCES hosts,
          kind TEXT NOT NULL DEFAULT 'host' CHECK(kind IN ('host','sandbox')),
          remote_root TEXT NOT NULL, container_id TEXT,
          anchor_path TEXT NOT NULL UNIQUE, dsh_workspace_id TEXT,
          generation INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL CHECK(state IN ('creating','ready','failed','unknown','removed')),
          tombstone INTEGER NOT NULL DEFAULT 0 CHECK(tombstone IN (0,1)),
          error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO workspaces_v14(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,dsh_workspace_id,generation,state,tombstone,error_code,created_at,updated_at)
          SELECT workspace_id,principal_id,name,host_id,'host',remote_root,NULL,anchor_path,dsh_workspace_id,1,state,
            CASE WHEN state='removed' THEN 1 ELSE 0 END,error_code,created_at,updated_at
          FROM workspaces;
        DROP TABLE workspaces;
        ALTER TABLE workspaces_v14 RENAME TO workspaces;
        CREATE UNIQUE INDEX workspaces_live ON workspaces(principal_id,host_id,remote_root) WHERE state!='removed';
      `);

      // 3) Collapse multi-version environment_profile_versions into single-version environment_profiles (Q9=A).
      const hasVersions = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='environment_profile_versions'").get();
      const existingProfiles = hasVersions
        ? this.db.prepare(`
            SELECT p.profile_id, p.principal_id, p.name,
              COALESCE(v.content_json, '{"backends":{}}') AS content_json,
              COALESCE(v.digest, '') AS digest,
              p.state, p.created_at, p.updated_at
            FROM environment_profiles p
            LEFT JOIN environment_profile_versions v
              ON v.profile_id = p.profile_id AND v.version = p.version
          `).all()
        : this.db.prepare(`
            SELECT profile_id, principal_id, name, '{"backends":{}}' AS content_json, '' AS digest, state, created_at, updated_at
            FROM environment_profiles
          `).all();
      const existingAssignments = this.db.prepare('SELECT host_id, profile_id, assigned_at FROM host_profiles').all();

      this.db.exec(`
        DROP TABLE host_profiles;
        DROP TABLE IF EXISTS environment_profile_versions;
        DROP TABLE environment_profiles;
        CREATE TABLE environment_profiles(
          profile_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
          content_json TEXT NOT NULL, digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('ready','removed')),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE UNIQUE INDEX environment_profiles_name ON environment_profiles(principal_id,name) WHERE state='ready';
        CREATE TABLE host_profiles(
          host_id TEXT PRIMARY KEY REFERENCES hosts,
          profile_id TEXT NOT NULL REFERENCES environment_profiles,
          assigned_at TEXT NOT NULL);
      `);
      const insertProfile = this.db.prepare('INSERT INTO environment_profiles VALUES(?,?,?,?,?,?,?,?)');
      for (const row of existingProfiles) {
        insertProfile.run(row.profile_id, row.principal_id, row.name, row.content_json, row.digest, row.state, row.created_at, row.updated_at);
      }
      const insertAssignment = this.db.prepare('INSERT INTO host_profiles VALUES(?,?,?)');
      for (const row of existingAssignments) {
        insertAssignment.run(row.host_id, row.profile_id, row.assigned_at);
      }

      this.db.exec('PRAGMA user_version=14;');
      this.db.prepare('INSERT INTO schema_migrations VALUES(14,?)').run(now());
    });

    if (version < 15) this.transaction(() => {
      // Phase A M2: persist optional managed worktree metadata JSON on workspaces.
      const cols = new Set(this.db.prepare('PRAGMA table_info(workspaces)').all().map(col => col.name));
      if (!cols.has('worktree_meta')) this.db.exec('ALTER TABLE workspaces ADD COLUMN worktree_meta TEXT');
      this.db.exec('PRAGMA user_version=15;');
      this.db.prepare('INSERT INTO schema_migrations VALUES(15,?)').run(now());
    });

    if (version < 16) this.transaction(() => {
      // Phase B M4: persist PR/MR reaction bindings & bounded deduplication event log (I12, I13, K11).
      this.db.exec(`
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
      this.db.exec('PRAGMA user_version=16;');
      this.db.prepare('INSERT INTO schema_migrations VALUES(16,?)').run(now());
    });

    applyPhaseBMigrations(this, version, now);

    this.db.prepare('INSERT OR IGNORE INTO deployment VALUES(?,?)').run('principal_id', id('owner'));
    this.principal = this.db.prepare('SELECT value FROM deployment WHERE key=?').get('principal_id').value;
    migrateLegacyOpFingerprintsDb(this.db);
  }

  close() { this.db.close(); }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  audit(principal, action, resource, outcome, details = {}) {
    this.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?,?,?)').run(
      id('audit'), principal, action, resource, outcome, JSON.stringify(details), now(),
    );
  }

  pruneAudit(days = 30) {
    this.db.prepare('DELETE FROM audit_events WHERE created_at < ?').run(
      new Date(Date.now() - days * 86400000).toISOString(),
    );
  }

  prunePrEvents(days = 30, maxPerClosed = 200) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    this.db.prepare(`DELETE FROM pr_reaction_events WHERE binding_id IN (SELECT binding_id FROM pr_bindings WHERE state='closed') AND created_at < ?`).run(cutoff);
    const closed = this.db.prepare("SELECT binding_id FROM pr_bindings WHERE state='closed'").all();
    const trim = this.db.prepare('DELETE FROM pr_reaction_events WHERE binding_id=? AND event_id NOT IN (SELECT event_id FROM pr_reaction_events WHERE binding_id=? ORDER BY created_at DESC LIMIT ?)');
    for (const row of closed) trim.run(row.binding_id, row.binding_id, maxPerClosed);
  }
}
