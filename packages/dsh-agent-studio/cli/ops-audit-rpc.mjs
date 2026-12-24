// v3.5 Control Plane Operations: Principal-Scoped Audit Log Query/Export & Managed SQLite Backup/Verify RPCs.
// Zero kernel edits (reads store.db audit_events & wraps battle-tested cli/state.mjs backupState/verifyBackup).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CURRENT_SCHEMA_VERSION, StudioError, fields, requireThat, text } from '../store.mjs';
import { backupState, verifyBackup } from './state.mjs';

export const OPS_AUDIT_RPC_METHODS = Object.freeze([
  'audit.list',
  'state.backup.list',
  'state.backup.run',
  'state.backup.verify',
  'state.backup.remove',
]);

const BACKUP_ID_RE = /^backup-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z(?:-[a-z0-9][a-z0-9-]{0,31})?$/;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_BACKUP_KEEP = 15;
const MAX_BACKUP_KEEP = 50;
const MAX_AUDIT_LIMIT = 500;
const SENSITIVE_KEY_RE = /(?:token|secret|password|api[_-]?key|authorization|cookie|private[_-]?key)/i;

function resolveStateDir(store) {
  requireThat(typeof store?.path === 'string' && store.path.length > 0, 'state-unavailable', 'store path is not initialized');
  return resolve(dirname(store.path));
}

function resolveBackupsDir(store) {
  return join(resolveStateDir(store), 'backups');
}

function redactDetails(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactDetails(v, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.length > 16 && !v.startsWith('AGENT_STUDIO_')) {
      out[k] = '[redacted]';
    } else {
      out[k] = redactDetails(v, depth + 1);
    }
  }
  return out;
}

function parseDetailsJson(raw) {
  try {
    return redactDetails(JSON.parse(raw || '{}'));
  } catch {
    return {};
  }
}

export function listAuditEvents(principal, input, { store }) {
  fields(input ?? {}, ['action', 'outcome', 'query', 'limit', 'before_created_at'], []);
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');

  const rawLimit = input?.limit === undefined ? 50 : Number(input.limit);
  requireThat(Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= MAX_AUDIT_LIMIT, 'invalid-input', `limit must be 1..${MAX_AUDIT_LIMIT}`);
  const action = input?.action !== undefined && String(input.action).trim() !== '' ? text(input.action, 'action', 120).trim() : null;
  const outcome = input?.outcome !== undefined && String(input.outcome).trim() !== '' ? text(input.outcome, 'outcome', 64).trim() : null;
  const query = input?.query !== undefined && String(input.query).trim() !== '' ? text(input.query, 'query', 160).trim() : null;
  const before = input?.before_created_at !== undefined && String(input.before_created_at).trim() !== ''
    ? text(input.before_created_at, 'before_created_at', 64).trim()
    : null;

  const where = ['principal_id = ?'];
  const params = [principal];
  if (action) {
    if (action.endsWith('.*')) {
      where.push('action LIKE ?');
      params.push(`${action.slice(0, -1)}%`);
    } else {
      where.push('action = ?');
      params.push(action);
    }
  }
  if (outcome) {
    where.push('outcome = ?');
    params.push(outcome);
  }
  if (query) {
    where.push('(action LIKE ? OR resource_id LIKE ? OR outcome LIKE ? OR details_json LIKE ?)');
    const pat = `%${query}%`;
    params.push(pat, pat, pat, pat);
  }
  if (before) {
    where.push('created_at < ?');
    params.push(before);
  }

  const sql = `
    SELECT event_id, action, resource_id, outcome, details_json, created_at
    FROM audit_events
    WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `;
  const rows = store.db.prepare(sql).all(...params, rawLimit + 1);
  const hasMore = rows.length > rawLimit;
  const slice = hasMore ? rows.slice(0, rawLimit) : rows;
  const events = slice.map(row => ({
    event_id: row.event_id,
    action: row.action,
    resource_id: row.resource_id,
    outcome: row.outcome,
    details: parseDetailsJson(row.details_json),
    created_at: row.created_at,
  }));

  const totalCount = store.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE principal_id = ?').get(principal)?.n ?? 0;
  const actions = store.db.prepare('SELECT DISTINCT action FROM audit_events WHERE principal_id = ? ORDER BY action ASC LIMIT 100')
    .all(principal).map(r => r.action);
  const outcomes = store.db.prepare('SELECT DISTINCT outcome FROM audit_events WHERE principal_id = ? ORDER BY outcome ASC LIMIT 50')
    .all(principal).map(r => r.outcome);

  return {
    events,
    has_more: hasMore,
    next_before_created_at: hasMore && events.length > 0 ? events[events.length - 1].created_at : null,
    total_count: totalCount,
    facets: { actions, outcomes },
  };
}

function readBackupSummary(backupsDir, backupId) {
  const dir = join(backupsDir, backupId);
  const manifestPath = join(dir, 'manifest.json');
  const dbPath = join(dir, 'bindings.sqlite');
  if (!existsSync(manifestPath)) return null;
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); }
  catch { return null; }
  let sizeBytes = 0;
  try { sizeBytes = statSync(dbPath).size; } catch { sizeBytes = 0; }
  return {
    backup_id: backupId,
    path: dir,
    created_at: manifest.created_at ?? '',
    plugin_version: manifest.plugin_version ?? '',
    schema_version: manifest.schema_version ?? 0,
    sha256_short: typeof manifest.sha256 === 'string' ? manifest.sha256.slice(0, 12) : '',
    size_bytes: sizeBytes,
    rows: manifest.rows ?? {},
    has_daemon_tokens: Boolean(manifest.daemon_tokens_sha256),
    incompatible_profiles: Array.isArray(manifest.incompatible_profiles) ? manifest.incompatible_profiles : [],
  };
}

function scanManagedBackups(backupsDir) {
  if (!existsSync(backupsDir)) return [];
  const entries = readdirSync(backupsDir).filter(name => BACKUP_ID_RE.test(name));
  const out = [];
  for (const name of entries) {
    const summary = readBackupSummary(backupsDir, name);
    if (summary) out.push(summary);
  }
  out.sort((a, b) => String(b.created_at || b.backup_id).localeCompare(String(a.created_at || a.backup_id)));
  return out;
}

function resolveManagedBackupTarget(store, rawId) {
  const backupId = text(rawId, 'backup_id', 96).trim();
  requireThat(BACKUP_ID_RE.test(backupId), 'invalid-backup-id', 'invalid managed backup identifier');
  const backupsDir = resolveBackupsDir(store);
  const target = resolve(backupsDir, backupId);
  requireThat(target.startsWith(`${resolve(backupsDir)}/`), 'invalid-backup-id', 'backup path escapes managed backups directory');
  requireThat(existsSync(target), 'backup-not-found', `backup "${backupId}" not found`);
  return { backupId, backupsDir, target };
}

export function listStateBackups(_principal, input, { store }) {
  fields(input ?? {}, [], []);
  const stateDir = resolveStateDir(store);
  const backupsDir = resolveBackupsDir(store);
  return {
    state_dir: stateDir,
    backups_dir: backupsDir,
    schema_version: CURRENT_SCHEMA_VERSION,
    backups: scanManagedBackups(backupsDir),
  };
}

export function runStateBackup(principal, input, { store, clock = () => new Date() }) {
  fields(input ?? {}, ['label', 'keep'], []);
  const stateDir = resolveStateDir(store);
  const backupsDir = resolveBackupsDir(store);
  let cleanLabel = '';
  if (input?.label !== undefined && String(input.label).trim() !== '') {
    cleanLabel = text(input.label, 'label', 32).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
    requireThat(LABEL_RE.test(cleanLabel), 'invalid-input', 'backup label must use lowercase letters, digits, or hyphens');
  }
  const keep = input?.keep === undefined ? DEFAULT_BACKUP_KEEP : Number(input.keep);
  requireThat(Number.isInteger(keep) && keep >= 3 && keep <= MAX_BACKUP_KEEP, 'invalid-input', `keep must be 3..${MAX_BACKUP_KEEP}`);

  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = clock().toISOString().replace(/[:.]/g, '-');
  const baseId = cleanLabel ? `backup-${stamp}-${cleanLabel}` : `backup-${stamp}`;
  let backupId = baseId;
  let outDir = join(backupsDir, backupId);
  for (let n = 1; existsSync(outDir) && n < 20; n += 1) {
    backupId = `${baseId}-${n}`;
    outDir = join(backupsDir, backupId);
  }
  requireThat(!existsSync(outDir), 'backup-target-not-empty', 'a backup with this timestamp already exists; retry in a moment');

  try {
    backupState({ state: stateDir, out: outDir, clock });
    const verification = verifyBackup(outDir);
    const summary = readBackupSummary(backupsDir, backupId);
    const all = scanManagedBackups(backupsDir);
    let pruned = 0;
    if (all.length > keep) {
      for (const old of all.slice(keep)) {
        if (old.backup_id === backupId) continue;
        const oldPath = resolve(backupsDir, old.backup_id);
        if (oldPath.startsWith(`${resolve(backupsDir)}/`)) {
          rmSync(oldPath, { recursive: true, force: true });
          pruned += 1;
        }
      }
    }
    store.audit(principal, 'state.backup.run', backupId, 'verified', {
      sha256_short: summary?.sha256_short ?? '',
      size_bytes: summary?.size_bytes ?? 0,
      rows: summary?.rows ?? {},
      pruned_count: pruned,
    });
    return {
      backup: summary,
      verified: true,
      workspaces_count: verification.workspaces?.length ?? 0,
      pruned_count: pruned,
      backups: scanManagedBackups(backupsDir),
    };
  } catch (err) {
    store.audit(principal, 'state.backup.run', backupId, 'failed', { code: err?.code ?? 'backup-failed' });
    throw new StudioError(err?.code ?? 'backup-failed', err?.message ?? String(err));
  }
}

export function verifyStateBackup(principal, input, { store }) {
  fields(input ?? {}, ['backup_id'], ['backup_id']);
  const { backupId, target } = resolveManagedBackupTarget(store, input.backup_id);
  try {
    const res = verifyBackup(target);
    store.audit(principal, 'state.backup.verify', backupId, 'ok', {
      schema_version: res.manifest?.schema_version ?? 0,
      rows: res.rows ?? {},
    });
    return {
      backup_id: backupId,
      ok: true,
      schema_version: res.manifest?.schema_version ?? 0,
      sha256_short: String(res.manifest?.sha256 ?? '').slice(0, 12),
      rows: res.rows ?? {},
      workspaces_count: res.workspaces?.length ?? 0,
      incompatible_profiles: res.incompatible_profiles ?? [],
    };
  } catch (err) {
    store.audit(principal, 'state.backup.verify', backupId, 'failed', { code: err?.code ?? 'backup-corrupt' });
    throw new StudioError(err?.code ?? 'backup-corrupt', err?.message ?? String(err));
  }
}

export function removeStateBackup(principal, input, { store }) {
  fields(input ?? {}, ['backup_id'], ['backup_id']);
  const { backupId, backupsDir, target } = resolveManagedBackupTarget(store, input.backup_id);
  rmSync(target, { recursive: true, force: true });
  store.audit(principal, 'state.backup.remove', backupId, 'removed', {});
  return {
    removed: true,
    backup_id: backupId,
    backups: scanManagedBackups(backupsDir),
  };
}

export async function dispatchOpsAuditRpc(method, input, principal, deps) {
  switch (method) {
    case 'audit.list': return listAuditEvents(principal, input, deps);
    case 'state.backup.list': return listStateBackups(principal, input, deps);
    case 'state.backup.run': return runStateBackup(principal, input, deps);
    case 'state.backup.verify': return verifyStateBackup(principal, input, deps);
    case 'state.backup.remove': return removeStateBackup(principal, input, deps);
    default: throw new StudioError('unknown-method');
  }
}
