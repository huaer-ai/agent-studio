// Layer 1 Proactive Multi-Goal Patrol backed by DSH 0.4 native `dsh-schedule` (Q14, Q16, I3).
// Reuses DSH's durable scheduler targeting strictly the verified Resident Personal Assistant session
// (`target: { kind: 'session', sessionId }`) — zero reinvented scheduler, zero raw untrusted injection.
import { fields, now, requireThat, text } from '../store.mjs';
import { assertResidentTargetSafeAsync, ensureResidentAssistantHome } from './assistant-home.mjs';

const PATROL_KV_PREFIX = 'studio_assistant_patrol';
const DEFAULT_INTERVAL_MIN = 15;
const MIN_INTERVAL_MIN = 5;
const MAX_INTERVAL_MIN = 1440;

export const PROACTIVE_PATROL_TITLE = 'Agent Studio 主动巡检 (Multi-Goal Patrol)';
export const PROACTIVE_PATROL_PROMPT = [
  '[Agent Studio Proactive Multi-Goal Patrol]',
  'Inspect all active goals, workspaces, workflows, stalled runs, and pending checkpoints in one pass:',
  '1. Call `studio_task_list`, `studio_triage_digest`, `studio_workflow_list`, `studio_checkpoint_list`, and `studio_agent_list` (do NOT restrict yourself to a single `goal`).',
  '2. Stay genuinely quiet when nothing needs attention: if there are 0 tasks needing follow-up, 0 urgent/action triage items, 0 stalled/failed runs, 0 newly completed stages, and 0 sleeping checkpoints, emit no status chatter (reply strictly with `NO_ACTION` or minimal empty acknowledgment) and stop immediately.',
  '3. Only when concrete progress, a blocker, a failure, or a human decision exists: update `studio_task_update` with fresh progress/next_step, report only what changed across active goals, and advance ONLY explicitly user-authorized queued goals via `studio_session_followup` or `studio_workflow_start` (never spawn unsolicited new sessions, never self-approve #162 prompts, never auto-merge PRs).',
].join('\n');

function patrolKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${PATROL_KV_PREFIX}:${scope}`;
}

function readSavedPatrol(store, principal) {
  if (!store?.db) return { schedule_id: null, enabled: false, interval_minutes: DEFAULT_INTERVAL_MIN, updated_at: null };
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(patrolKey(principal));
    const parsed = row?.value ? JSON.parse(row.value) : null;
    if (!parsed || typeof parsed !== 'object') {
      return { schedule_id: null, enabled: false, interval_minutes: DEFAULT_INTERVAL_MIN, updated_at: null };
    }
    const mins = Number(parsed.interval_minutes);
    return {
      schedule_id: typeof parsed.schedule_id === 'string' && parsed.schedule_id ? parsed.schedule_id : null,
      enabled: parsed.enabled === true,
      interval_minutes: Number.isFinite(mins) && mins >= MIN_INTERVAL_MIN && mins <= MAX_INTERVAL_MIN ? Math.round(mins) : DEFAULT_INTERVAL_MIN,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return { schedule_id: null, enabled: false, interval_minutes: DEFAULT_INTERVAL_MIN, updated_at: null };
  }
}

function writeSavedPatrol(store, principal, rec) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  store.db.prepare(
    'INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(patrolKey(principal), JSON.stringify(rec));
}

function getScheduleService(ctx) {
  try {
    return typeof ctx?.get === 'function' ? (ctx.get('schedule') ?? ctx.schedule ?? null) : (ctx?.schedule ?? null);
  } catch {
    return null;
  }
}

export async function readAssistantPatrolStatus(principal, { ctx, store } = {}) {
  const saved = readSavedPatrol(store, principal);
  const sched = getScheduleService(ctx);
  if (!sched || typeof sched.list !== 'function') {
    return { ...saved, available: false, next_run_at: null };
  }
  let entry = null;
  try {
    const listed = await sched.list({ limit: 100 });
    const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : []);
    if (saved.schedule_id) {
      entry = items.find(it => it?.id === saved.schedule_id) ?? null;
    }
    if (!entry) {
      entry = items.find(it => it?.title === PROACTIVE_PATROL_TITLE) ?? null;
    }
  } catch {
    return { ...saved, available: true, next_run_at: null };
  }
  if (!entry) {
    return {
      schedule_id: null,
      enabled: false,
      interval_minutes: saved.interval_minutes,
      updated_at: saved.updated_at,
      available: true,
      next_run_at: null,
    };
  }
  const active = entry.status === 'active';
  const secs = Number(entry.timing?.every_seconds ?? entry.record?.everySeconds ?? 0);
  const mins = secs >= MIN_INTERVAL_MIN * 60 ? Math.round(secs / 60) : saved.interval_minutes;
  return {
    schedule_id: entry.id,
    enabled: active,
    interval_minutes: mins,
    updated_at: entry.updatedAt ?? saved.updated_at,
    available: true,
    next_run_at: entry.nextRunAt ?? entry.nextOccurrenceAt ?? null,
    target_session_id: entry.target?.sessionId ?? null,
  };
}

export async function configureAssistantPatrol(principal, input, { ctx, store, workspaces, getSessionPersistence } = {}) {
  fields(input ?? {}, ['enabled', 'interval_minutes', 'session_id']);
  const saved = readSavedPatrol(store, principal);
  const enabled = input?.enabled !== undefined ? Boolean(input.enabled) : !saved.enabled;
  const rawMin = input?.interval_minutes !== undefined ? Number(input.interval_minutes) : saved.interval_minutes;
  requireThat(
    Number.isFinite(rawMin) && rawMin >= MIN_INTERVAL_MIN && rawMin <= MAX_INTERVAL_MIN,
    'invalid-patrol-interval',
    `interval_minutes must be between ${MIN_INTERVAL_MIN} and ${MAX_INTERVAL_MIN}`,
  );
  const intervalMinutes = Math.round(rawMin);
  const sched = getScheduleService(ctx);
  requireThat(Boolean(sched && typeof sched.create === 'function' && typeof sched.edit === 'function'), 'schedule-unavailable', 'dsh-schedule service is not mounted');

  let targetSessionId = input?.session_id !== undefined && input?.session_id !== null && input?.session_id !== ''
    ? text(input.session_id, 'session_id', 160)
    : null;
  if (!targetSessionId && enabled) {
    const home = await ensureResidentAssistantHome(principal, { ctx, workspaces, store, getSessionPersistence });
    targetSessionId = home.session_id ?? null;
  }
  if (targetSessionId) {
    const registry = typeof ctx?.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx?.workspaceRegistry;
    const archived = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
    requireThat(!archived.includes(targetSessionId), 'session-archived', `session "${targetSessionId}" is archived and cannot be used for patrol`);
    await assertResidentTargetSafeAsync(ctx, targetSessionId, { sessionPersistence: getSessionPersistence });
  }
  if (enabled) {
    requireThat(Boolean(targetSessionId), 'assistant-session-not-bound', 'Open Super Agent once before enabling proactive patrol so a verified resident session exists.');
  }

  const current = await readAssistantPatrolStatus(principal, { ctx, store });
  let scheduleId = current.schedule_id;
  let nextRunAt = null;

  if (scheduleId) {
    const patch = {
      active: enabled,
      timing: { kind: 'every', every_seconds: intervalMinutes * 60 },
      ...(targetSessionId ? { target: { kind: 'session', sessionId: targetSessionId } } : {}),
    };
    const edited = await sched.edit({ id: scheduleId, action: 'update', patch });
    if (edited?.code === 'schedule_not_found') {
      scheduleId = null;
    } else {
      nextRunAt = edited?.nextRunAt ?? edited?.nextOccurrenceAt ?? null;
    }
  }

  if (!scheduleId && enabled) {
    const created = await sched.create({
      title: PROACTIVE_PATROL_TITLE,
      prompt: PROACTIVE_PATROL_PROMPT,
      timing: { kind: 'every', every_seconds: intervalMinutes * 60 },
      target: { kind: 'session', sessionId: targetSessionId },
    });
    scheduleId = created?.id ?? null;
    nextRunAt = created?.nextRunAt ?? created?.nextOccurrenceAt ?? null;
  }

  const rec = { schedule_id: scheduleId, enabled: Boolean(enabled && scheduleId), interval_minutes: intervalMinutes, updated_at: now() };
  writeSavedPatrol(store, principal, rec);
  store.audit?.(principal, 'assistant.patrol.set', scheduleId ?? 'patrol', rec.enabled ? 'enabled' : 'disabled', {
    interval_minutes: intervalMinutes,
    ...(targetSessionId ? { target_session_id: targetSessionId } : {}),
  });
  return { ...rec, available: true, next_run_at: nextRunAt, target_session_id: targetSessionId };
}
