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
  'state.backup.schedule.get',
  'state.backup.schedule.set',
]);

const BACKUP_ID_RE = /^backup-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z(?:-[a-z0-9][a-z0-9-]{0,35})?$/;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_BACKUP_KEEP = 15;
const MAX_BACKUP_KEEP = 50;
const MAX_AUDIT_LIMIT = 500;
const SENSITIVE_KEY_RE = /(?:token|secret|password|api[_-]?key|authorization|cookie|private[_-]?key)/i;
const SENSITIVE_VALUE_RE = /(?:(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|https?:\/\/[^/\s:@]+:[^/\s@]+@|\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|private[_-]?key)\s*[:=]\s*[^\s'";,]{6,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$))/gi;
const BACKUP_SCHEDULE_KEY = 'studio_backup_schedule';
const ALLOWED_INTERVAL_HOURS = new Set([6, 12, 24, 168]);
const SCHEDULER_TICK_MS = 15 * 60 * 1000;
const SCHEDULER_BOOT_DELAY_MS = 10_000;

function resolveStateDir(store) {
  requireThat(typeof store?.path === 'string' && store.path.length > 0, 'state-unavailable', 'store path is not initialized');
  return resolve(dirname(store.path));
}

function resolveBackupsDir(store) {
  return join(resolveStateDir(store), 'backups');
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function redactStringValue(str) {
  if (typeof str !== 'string' || !str) return str;
  return str.replace(SENSITIVE_VALUE_RE, '[redacted]');
}

function redactDetails(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringValue(value);
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactDetails(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.length > 0 && !v.startsWith('AGENT_STUDIO_')) {
      out[k] = '[redacted]';
    } else {
      out[k] = redactDetails(v, depth + 1);
    }
  }
  return out;
}

function parseDetailsJson(raw) {
  try { return redactDetails(JSON.parse(raw || '{}')); } catch { return {}; }
}

const APPROVAL_CATEGORY_SQL = "(action IN ('im.callback.approved','im.callback.denied','im.callback.failed','autopilot.release','checkpoint.park','checkpoint.resume','checkpoint.cancel','workflow.resume','triage.promote') OR (action = 'agent.control' AND (outcome IN ('approve','approved','denied') OR details_json LIKE '%\"approval_id\"%' OR details_json LIKE '%\"command\":\"approve\"%')))";

export function listAuditEvents(principal, input, { store }) {
  fields(input ?? {}, ['action', 'outcome', 'query', 'category', 'limit', 'before_created_at', 'before_event_id'], []);
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');

  const rawLimit = input?.limit === undefined ? 50 : Number(input.limit);
  requireThat(Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= MAX_AUDIT_LIMIT, 'invalid-input', `limit must be 1..${MAX_AUDIT_LIMIT}`);
  const action = input?.action !== undefined && String(input.action).trim() !== '' ? text(input.action, 'action', 120).trim() : null;
  const outcome = input?.outcome !== undefined && String(input.outcome).trim() !== '' ? text(input.outcome, 'outcome', 64).trim() : null;
  const category = input?.category !== undefined && String(input.category).trim() !== '' ? text(input.category, 'category', 32).trim() : null;
  requireThat(!category || category === 'approvals', 'invalid-input', 'category must be "approvals"');
  const query = input?.query !== undefined && String(input.query).trim() !== '' ? text(input.query, 'query', 160).trim() : null;
  const before = input?.before_created_at !== undefined && String(input.before_created_at).trim() !== ''
    ? text(input.before_created_at, 'before_created_at', 64).trim()
    : null;
  const beforeEventId = input?.before_event_id !== undefined && String(input.before_event_id).trim() !== ''
    ? text(input.before_event_id, 'before_event_id', 96).trim()
    : null;

  const where = ['principal_id = ?'];
  const params = [principal];
  if (category === 'approvals') where.push(APPROVAL_CATEGORY_SQL);
  if (action) {
    if (action.endsWith('.*')) { where.push("action LIKE ? ESCAPE '\\'"); params.push(`${escapeLike(action.slice(0, -1))}%`); }
    else { where.push('action = ?'); params.push(action); }
  }
  if (outcome) { where.push('outcome = ?'); params.push(outcome); }
  if (before && beforeEventId) {
    where.push('(created_at < ? OR (created_at = ? AND event_id < ?))');
    params.push(before, before, beforeEventId);
  } else if (before) {
    where.push('created_at < ?');
    params.push(before);
  }

  const sql = `SELECT event_id, action, resource_id, outcome, details_json, created_at FROM audit_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC, event_id DESC LIMIT ?`;
  const toEvent = row => ({
    event_id: row.event_id, action: row.action, resource_id: row.resource_id, outcome: row.outcome,
    details: parseDetailsJson(row.details_json), created_at: row.created_at,
  });
  let events, hasMore, nextBeforeCreatedAt = null, nextBeforeEventId = null;
  if (!query) {
    const rows = store.db.prepare(sql).all(...params, rawLimit + 1);
    hasMore = rows.length > rawLimit;
    events = (hasMore ? rows.slice(0, rawLimit) : rows).map(toEvent);
    if (hasMore && events.length > 0) {
      nextBeforeCreatedAt = events[events.length - 1].created_at;
      nextBeforeEventId = events[events.length - 1].event_id;
    }
  } else {
    // Filter post-redaction so `query` cannot act as a SQL oracle for redacted secret substrings.
    const needle = query.toLowerCase();
    const fetchLimit = Math.min(5000, Math.max(rawLimit * 10, 500));
    const rows = store.db.prepare(sql).all(...params, fetchLimit);
    const matched = [];
    for (const row of rows) {
      const ev = toEvent(row);
      const hay = `${ev.action}\n${ev.resource_id ?? ''}\n${ev.outcome}\n${JSON.stringify(ev.details)}`.toLowerCase();
      if (hay.includes(needle)) {
        matched.push(ev);
        if (matched.length > rawLimit) break;
      }
    }
    const overflowMatches = matched.length > rawLimit;
    const windowExhausted = !overflowMatches && rows.length === fetchLimit;
    hasMore = overflowMatches || windowExhausted;
    events = overflowMatches ? matched.slice(0, rawLimit) : matched;
    const cursorRow = overflowMatches ? events[events.length - 1] : (windowExhausted ? rows[rows.length - 1] : null);
    nextBeforeCreatedAt = cursorRow?.created_at ?? null;
    nextBeforeEventId = cursorRow?.event_id ?? null;
  }

  const totalCount = store.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE principal_id = ?').get(principal)?.n ?? 0;
  const actions = store.db.prepare('SELECT DISTINCT action FROM audit_events WHERE principal_id = ? ORDER BY action ASC LIMIT 100')
    .all(principal).map(r => r.action);
  const outcomes = store.db.prepare('SELECT DISTINCT outcome FROM audit_events WHERE principal_id = ? ORDER BY outcome ASC LIMIT 50')
    .all(principal).map(r => r.outcome);

  return {
    events,
    has_more: hasMore,
    next_before_created_at: nextBeforeCreatedAt,
    next_before_event_id: nextBeforeEventId,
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

function computeNextRunAt(enabled, intervalHours, baseMs) {
  if (!enabled) return null;
  const hrs = ALLOWED_INTERVAL_HOURS.has(intervalHours) ? intervalHours : 24;
  return new Date(baseMs + hrs * 3_600_000).toISOString();
}

export function readBackupSchedule(store) {
  const defaults = {
    enabled: false, interval_hours: 24, keep: DEFAULT_BACKUP_KEEP,
    last_run_at: null, next_run_at: null, last_backup_id: null, last_status: null, last_error: null, updated_at: null,
  };
  if (!store?.db) return defaults;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(BACKUP_SCHEDULE_KEY);
    if (!row?.value) return defaults;
    const p = JSON.parse(row.value);
    const interval = ALLOWED_INTERVAL_HOURS.has(Number(p?.interval_hours)) ? Number(p.interval_hours) : 24;
    const keep = Number.isInteger(Number(p?.keep)) && Number(p.keep) >= 3 && Number(p.keep) <= MAX_BACKUP_KEEP ? Number(p.keep) : DEFAULT_BACKUP_KEEP;
    return {
      enabled: p?.enabled === true,
      interval_hours: interval,
      keep,
      last_run_at: typeof p?.last_run_at === 'string' ? p.last_run_at : null,
      next_run_at: typeof p?.next_run_at === 'string' ? p.next_run_at : null,
      last_backup_id: typeof p?.last_backup_id === 'string' ? p.last_backup_id : null,
      last_status: typeof p?.last_status === 'string' ? p.last_status : null,
      last_error: typeof p?.last_error === 'string' ? p.last_error : null,
      updated_at: typeof p?.updated_at === 'string' ? p.updated_at : null,
    };
  } catch {
    return defaults;
  }
}

function writeBackupSchedule(store, next) {
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(BACKUP_SCHEDULE_KEY, JSON.stringify(next));
}

export function getBackupSchedule(_principal, input, { store }) {
  fields(input ?? {}, [], []);
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  return { schedule: readBackupSchedule(store) };
}

export function setBackupSchedule(principal, input, { store, clock = () => new Date() }) {
  fields(input ?? {}, ['enabled', 'interval_hours', 'keep'], []);
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  const prev = readBackupSchedule(store);
  const enabled = input?.enabled !== undefined ? Boolean(input.enabled) : prev.enabled;
  const interval_hours = input?.interval_hours !== undefined ? Number(input.interval_hours) : prev.interval_hours;
  const keep = input?.keep !== undefined ? Number(input.keep) : prev.keep;
  requireThat(ALLOWED_INTERVAL_HOURS.has(interval_hours), 'invalid-input', 'interval_hours must be 6, 12, 24, or 168');
  requireThat(Number.isInteger(keep) && keep >= 3 && keep <= MAX_BACKUP_KEEP, 'invalid-input', `keep must be 3..${MAX_BACKUP_KEEP}`);
  const nowDate = clock();
  const baseMs = prev.last_run_at && Number.isFinite(Date.parse(prev.last_run_at)) ? Date.parse(prev.last_run_at) : nowDate.getTime();
  const next = {
    ...prev,
    enabled,
    interval_hours,
    keep,
    next_run_at: enabled ? computeNextRunAt(true, interval_hours, Math.max(baseMs, nowDate.getTime() - interval_hours * 3_600_000)) : null,
    updated_at: nowDate.toISOString(),
  };
  writeBackupSchedule(store, next);
  store.audit(principal, 'state.backup.schedule.set', 'global', enabled ? 'enabled' : 'disabled', { interval_hours, keep });
  return { schedule: next };
}

export function runScheduledBackupIfDue({ store, clock = () => new Date(), logger = null } = {}) {
  if (!store?.db || !store?.path) return { ran: false, reason: 'store-unavailable' };
  const sched = readBackupSchedule(store);
  if (!sched.enabled) return { ran: false, reason: 'disabled' };
  const nowMs = clock().getTime();
  const dueMs = sched.next_run_at ? Date.parse(sched.next_run_at) : 0;
  if (Number.isFinite(dueMs) && dueMs > nowMs) return { ran: false, reason: 'not-due', next_run_at: sched.next_run_at };
  const principal = store.principal ?? 'owner';
  const nowIso = new Date(nowMs).toISOString();
  try {
    const res = runStateBackup(principal, { label: 'auto', keep: sched.keep }, { store, clock: () => new Date(nowMs) });
    const next = {
      ...sched,
      last_run_at: nowIso,
      next_run_at: computeNextRunAt(true, sched.interval_hours, nowMs),
      last_backup_id: res.backup?.backup_id ?? null,
      last_status: 'verified',
      last_error: null,
      updated_at: nowIso,
    };
    writeBackupSchedule(store, next);
    return { ran: true, backup: res.backup, schedule: next };
  } catch (err) {
    const msg = String(err?.message ?? err?.code ?? 'backup-failed').slice(0, 240);
    const retryMs = Math.min(sched.interval_hours, 1) * 3_600_000;
    const next = {
      ...sched,
      last_run_at: nowIso,
      next_run_at: new Date(nowMs + retryMs).toISOString(),
      last_status: 'failed',
      last_error: msg,
      updated_at: nowIso,
    };
    try { writeBackupSchedule(store, next); } catch (wErr) { void wErr; }
    logger?.warn?.('agent-studio: scheduled SQLite backup failed: %s', msg);
    return { ran: true, error: msg, schedule: next };
  }
}

export function startBackupScheduler({ store, logger = null, tickMs = SCHEDULER_TICK_MS, bootDelayMs = SCHEDULER_BOOT_DELAY_MS } = {}) {
  if (!store?.db) return () => {};
  let disposed = false;
  let running = false;
  const tick = () => {
    if (disposed || running) return;
    running = true;
    try { runScheduledBackupIfDue({ store, logger }); }
    catch (err) { logger?.warn?.('agent-studio: backup scheduler tick error: %s', err?.message ?? String(err)); }
    finally { running = false; }
  };
  const bootTimer = setTimeout(tick, bootDelayMs);
  bootTimer.unref?.();
  const intervalTimer = setInterval(tick, tickMs);
  intervalTimer.unref?.();
  return () => {
    disposed = true;
    clearTimeout(bootTimer);
    clearInterval(intervalTimer);
  };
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
    schedule: readBackupSchedule(store),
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
    case 'state.backup.schedule.get': return getBackupSchedule(principal, input, deps);
    case 'state.backup.schedule.set': return setBackupSchedule(principal, input, deps);
    default: throw new StudioError('unknown-method');
  }
}
