// Layer 1 Personal Assistant Custom Schedules CRUD RPCs backed by DSH 0.4 native `dsh-schedule` (Q14, Q16, I3, I5).
// Strictly scoped to verified Resident Personal Assistant sessions; owner-only for mutations; zero plaintext secrets.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { containsPlaintextSecret, stripUnsafeText } from './extensions-port.mjs';
import { assertResidentTargetSafeAsync, ensureResidentAssistantHome } from './assistant-home.mjs';
import { PROACTIVE_PATROL_TITLE } from './assistant-patrol.mjs';

export const ASSISTANT_SCHEDULE_RPC_METHODS = Object.freeze([
  'assistant.schedule.list',
  'assistant.schedule.create',
  'assistant.schedule.update',
  'assistant.schedule.delete',
]);

const MIN_INTERVAL_MIN = 5;
const MAX_INTERVAL_MIN = 10_080; // 7 days
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const CRON_RE = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/;

function getScheduleService(ctx) {
  try {
    return typeof ctx?.get === 'function' ? (ctx.get('schedule') ?? ctx.schedule ?? null) : (ctx?.schedule ?? null);
  } catch (err) {
    void err;
    return null;
  }
}

function getArchivedSessionIds(ctx) {
  try {
    const reg = typeof ctx?.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx?.workspaceRegistry;
    return Array.isArray(reg?.archivedSessionIds) ? reg.archivedSessionIds : [];
  } catch (err) {
    void err;
    return [];
  }
}

function buildTiming(input) {
  const kind = input.kind ? text(input.kind, 'kind', 24) : (input.cron ? 'cron' : (input.time ? 'daily' : 'every'));
  if (kind === 'every') {
    const mins = Number(input.interval_minutes);
    requireThat(
      Number.isFinite(mins) && mins >= MIN_INTERVAL_MIN && mins <= MAX_INTERVAL_MIN,
      'invalid-schedule-timing',
      `interval_minutes must be between ${MIN_INTERVAL_MIN} and ${MAX_INTERVAL_MIN}`,
    );
    return { kind: 'every', every_seconds: Math.round(mins) * 60 };
  }
  if (kind === 'daily') {
    const rawTime = text(input.time, 'time', 16).trim();
    const m = TIME_RE.exec(rawTime);
    requireThat(Boolean(m), 'invalid-schedule-timing', 'daily time must be HH:mm or HH:mm:ss');
    const time = `${m[1]}:${m[2]}:${m[3] ?? '00'}`;
    const tz = input.time_zone ? text(input.time_zone, 'time_zone', 80).trim() : 'UTC';
    return { kind: 'daily', daily: { time, time_zone: tz || 'UTC' } };
  }
  if (kind === 'cron') {
    const expr = text(input.cron ?? input.expression, 'cron', 120).trim();
    requireThat(CRON_RE.test(expr), 'invalid-schedule-timing', 'cron must be a valid 5-field expression');
    const tz = input.time_zone ? text(input.time_zone, 'time_zone', 80).trim() : 'UTC';
    return { kind: 'cron', cron: { expression: expr, time_zone: tz || 'UTC' } };
  }
  throw new StudioError('invalid-schedule-timing', `unsupported schedule kind "${kind}" (use every, daily, or cron)`);
}

function cleanScheduleText(raw, field, maxLen, preserveNewlines = false) {
  requireThat(typeof raw === 'string' && raw.trim().length > 0, 'invalid-input', `${field} is required`);
  const cleaned = stripUnsafeText(raw, maxLen, { preserveNewlines }).trim();
  requireThat(cleaned.length > 0, 'invalid-input', `${field} must be non-empty`);
  requireThat(!containsPlaintextSecret(cleaned), 'schedule-secret-rejected', `${field} must not contain plaintext secrets or credentials (I1/Q16)`);
  return cleaned;
}

function formatScheduleLabel(entry) {
  const rec = entry?.record ?? entry?.timing ?? {};
  const kind = rec.kind ?? entry?.timing?.kind ?? 'every';
  if (kind === 'every') {
    const secs = Number(rec.everySeconds ?? entry?.timing?.every_seconds ?? 0);
    if (secs >= 3600 && secs % 3600 === 0) return `Every ${secs / 3600}h`;
    if (secs >= 60) return `Every ${Math.round(secs / 60)}m`;
    return 'Recurring';
  }
  if (kind === 'daily') {
    const tm = String(rec.time ?? entry?.timing?.daily?.time ?? '').slice(0, 5);
    const tz = rec.timeZone ?? entry?.timing?.daily?.time_zone ?? 'UTC';
    return tm ? `Daily · ${tm} ${tz}` : 'Daily';
  }
  if (kind === 'cron') {
    return rec.expression ?? entry?.timing?.cron?.expression ?? 'Cron';
  }
  if (kind === 'weekly') {
    const tm = String(rec.time ?? entry?.timing?.weekly?.time ?? '').slice(0, 5);
    return tm ? `Weekly · ${tm}` : 'Weekly';
  }
  return kind;
}

function normalizeEntry(entry) {
  const rec = entry?.record ?? {};
  const timing = entry?.timing ?? {};
  const kind = rec.kind ?? timing.kind ?? 'every';
  return {
    schedule_id: entry.id,
    title: entry.title ?? rec.title ?? entry.id,
    prompt: entry.prompt ?? rec.prompt ?? '',
    kind,
    active: entry.status === 'active',
    status: entry.status ?? 'inactive',
    schedule_label: formatScheduleLabel(entry),
    every_seconds: rec.everySeconds ?? timing.every_seconds ?? null,
    time: rec.time ? String(rec.time).slice(0, 5) : (timing.daily?.time ? String(timing.daily.time).slice(0, 5) : null),
    time_zone: rec.timeZone ?? timing.daily?.time_zone ?? timing.cron?.time_zone ?? null,
    expression: rec.expression ?? timing.cron?.expression ?? null,
    next_run_at: entry.nextRunAt ?? entry.nextOccurrenceAt ?? rec.scheduledAt ?? null,
    updated_at: entry.updatedAt ?? null,
    target_session_id: entry.target?.sessionId ?? null,
  };
}

async function isResidentSchedule(entry, { ctx, getSessionPersistence }) {
  if (!entry || entry.title === PROACTIVE_PATROL_TITLE) return false;
  if (entry.target?.kind !== 'session' || !entry.target?.sessionId) return false;
  try {
    await assertResidentTargetSafeAsync(ctx, entry.target.sessionId, { sessionPersistence: getSessionPersistence });
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

export async function dispatchAssistantScheduleRpc(method, input, principal, {
  ctx, store, workspaces, getSessionPersistence, requireOwnerActor,
} = {}) {
  const sched = getScheduleService(ctx);
  switch (method) {
    case 'assistant.schedule.list': {
      fields(input ?? {}, []);
      if (!sched || typeof sched.list !== 'function') return { available: false, schedules: [] };
      const listed = await sched.list({ limit: 100 });
      const rawItems = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : []);
      const out = [];
      for (const entry of rawItems) {
        if (await isResidentSchedule(entry, { ctx, getSessionPersistence })) {
          out.push(normalizeEntry(entry));
        }
      }
      return { available: true, schedules: out };
    }
    case 'assistant.schedule.create': {
      requireOwnerActor('assistant.schedule.create');
      fields(input ?? {}, ['title', 'prompt', 'kind', 'interval_minutes', 'time', 'cron', 'expression', 'time_zone', 'session_id'], ['title', 'prompt']);
      requireThat(Boolean(sched && typeof sched.create === 'function'), 'schedule-unavailable', 'dsh-schedule service is not mounted');
      const title = cleanScheduleText(input.title, 'title', 120, false);
      requireThat(title !== PROACTIVE_PATROL_TITLE, 'invalid-input', 'title is reserved for proactive patrol');
      const prompt = cleanScheduleText(input.prompt, 'prompt', 4000, true);
      const timing = buildTiming(input);

      let targetSessionId = input.session_id ? text(input.session_id, 'session_id', 160) : null;
      if (!targetSessionId) {
        const home = await ensureResidentAssistantHome(principal, { ctx, workspaces, store, getSessionPersistence });
        targetSessionId = home.session_id ?? null;
      }
      requireThat(Boolean(targetSessionId), 'assistant-session-not-bound', 'Open Personal Assistant once before creating a schedule.');
      requireThat(!getArchivedSessionIds(ctx).includes(targetSessionId), 'session-archived', `session "${targetSessionId}" is archived`);
      await assertResidentTargetSafeAsync(ctx, targetSessionId, { sessionPersistence: getSessionPersistence });

      const created = await sched.create({
        title,
        prompt,
        timing,
        target: { kind: 'session', sessionId: targetSessionId },
      });
      store?.audit?.(principal, 'assistant.schedule.create', created?.id ?? 'schedule', 'created', { title, kind: timing.kind, target_session_id: targetSessionId });
      return { schedule: normalizeEntry(created) };
    }
    case 'assistant.schedule.update': {
      requireOwnerActor('assistant.schedule.update');
      fields(input ?? {}, ['schedule_id', 'active', 'enabled', 'title', 'prompt', 'kind', 'interval_minutes', 'time', 'cron', 'expression', 'time_zone'], ['schedule_id']);
      requireThat(Boolean(sched && typeof sched.edit === 'function'), 'schedule-unavailable', 'dsh-schedule service is not mounted');
      const id = text(input.schedule_id, 'schedule_id', 160);
      const existing = typeof sched.view === 'function' ? await sched.view({ id }) : null;
      requireThat(Boolean(existing && existing.code !== 'schedule_not_found'), 'schedule-not-found', `schedule "${id}" not found`);
      requireThat(await isResidentSchedule(existing, { ctx, getSessionPersistence }), 'schedule-scope-forbidden', 'only Personal Assistant schedules can be updated here');

      const patch = {};
      if (input.active !== undefined || input.enabled !== undefined) {
        patch.active = input.active !== undefined ? Boolean(input.active) : Boolean(input.enabled);
      }
      if (input.title !== undefined) {
        const nextTitle = cleanScheduleText(input.title, 'title', 120, false);
        requireThat(nextTitle !== PROACTIVE_PATROL_TITLE, 'invalid-input', 'title is reserved for proactive patrol');
        patch.title = nextTitle;
      }
      if (input.prompt !== undefined) {
        patch.prompt = cleanScheduleText(input.prompt, 'prompt', 4000, true);
      }
      if (input.kind !== undefined || input.interval_minutes !== undefined || input.time !== undefined || input.cron !== undefined || input.expression !== undefined) {
        patch.timing = buildTiming(input);
      }
      requireThat(Object.keys(patch).length > 0, 'invalid-input', 'at least one field must be provided to update schedule');
      const edited = await sched.edit({ id, action: 'update', patch });
      requireThat(Boolean(edited && edited.code !== 'schedule_not_found'), 'schedule-not-found', `schedule "${id}" not found`);
      store?.audit?.(principal, 'assistant.schedule.update', id, patch.active === false ? 'paused' : 'updated', { fields: Object.keys(patch) });
      return { schedule: normalizeEntry(edited) };
    }
    case 'assistant.schedule.delete': {
      requireOwnerActor('assistant.schedule.delete');
      fields(input ?? {}, ['schedule_id'], ['schedule_id']);
      requireThat(Boolean(sched && typeof sched.edit === 'function'), 'schedule-unavailable', 'dsh-schedule service is not mounted');
      const id = text(input.schedule_id, 'schedule_id', 160);
      const existing = typeof sched.view === 'function' ? await sched.view({ id }) : null;
      requireThat(Boolean(existing && existing.code !== 'schedule_not_found'), 'schedule-not-found', `schedule "${id}" not found`);
      requireThat(await isResidentSchedule(existing, { ctx, getSessionPersistence }), 'schedule-scope-forbidden', 'only Personal Assistant schedules can be deleted here');
      const res = await sched.edit({ id, action: 'delete' });
      requireThat(res?.code !== 'schedule_not_found', 'schedule-not-found', `schedule "${id}" not found`);
      store?.audit?.(principal, 'assistant.schedule.delete', id, 'deleted', { title: existing.title });
      return { schedule_id: id, deleted: true };
    }
    default:
      throw new StudioError('unknown-method', `unknown assistant schedule method: ${method}`);
  }
}
