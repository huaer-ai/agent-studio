// Zero-dependency 5-field Cron parser & skip-misfire scheduler helpers (M6, I16).
import { StudioError, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { AUTOPILOT_LIMITS } from './constants.mjs';

const FIELD_RANGES = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dom', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dow', min: 0, max: 6 }, // 0 = Sun (7 also normalized to 0)
];

function parsePart(part, min, max, isDow) {
  const stepParts = part.split('/');
  requireThat(stepParts.length <= 2, 'invalid-input', `invalid cron segment: ${part}`);
  const rangeExpr = stepParts[0];
  let step = 1;
  if (stepParts.length === 2) {
    requireThat(/^\d+$/.test(stepParts[1]), 'invalid-input', `invalid cron step: ${part}`);
    step = Number(stepParts[1]);
    requireThat(step >= 1 && step <= max - min + 1, 'invalid-input', `cron step out of range: ${part}`);
  }
  let start = min;
  let end = max;
  if (rangeExpr !== '*') {
    const bounds = rangeExpr.split('-');
    requireThat(bounds.length === 1 || bounds.length === 2, 'invalid-input', `invalid cron range: ${part}`);
    requireThat(bounds.every(b => /^\d+$/.test(b)), 'invalid-input', `invalid cron number: ${part}`);
    start = Number(bounds[0]);
    end = bounds.length === 2 ? Number(bounds[1]) : (stepParts.length === 2 ? max : start);
    if (isDow) {
      if (start === 7) start = 0;
      if (end === 7) end = 0;
    }
    requireThat(start >= min && start <= max && end >= min && end <= max && start <= end, 'invalid-input', `cron value out of range: ${part}`);
  }
  const values = new Set();
  for (let v = start; v <= end; v += step) values.add(v);
  return values;
}

function parseField(raw, { name, min, max }) {
  const isDow = name === 'dow';
  const expr = String(raw ?? '').trim();
  requireThat(expr.length > 0 && expr.length <= 64, 'invalid-input', `invalid cron ${name}`);
  const out = new Set();
  for (const seg of expr.split(',')) {
    for (const v of parsePart(seg.trim(), min, max, isDow)) out.add(v);
  }
  requireThat(out.size > 0, 'invalid-input', `empty cron ${name}`);
  return out;
}

export function validateTimezone(tz = 'UTC') {
  const clean = String(tz || 'UTC').trim();
  requireThat(clean.length > 0 && clean.length <= 64 && !/[\u0000-\u001f]/.test(clean), 'invalid-input', 'timezone');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean }).format(0);
  } catch {
    throw new StudioError('invalid-input', `unsupported timezone: ${clean}`);
  }
  return clean;
}

const TZ_FORMATTERS = new Map();
const MAX_TZ_CACHE = 64;
const DOW_MAP = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

function formatterForZone(timeZone) {
  let fmt = TZ_FORMATTERS.get(timeZone);
  if (fmt) return fmt;
  fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  });
  if (TZ_FORMATTERS.size >= MAX_TZ_CACHE) {
    TZ_FORMATTERS.delete(TZ_FORMATTERS.keys().next().value);
  }
  TZ_FORMATTERS.set(timeZone, fmt);
  return fmt;
}

function zonedParts(date, timeZone) {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  const map = Object.fromEntries(formatterForZone(timeZone).formatToParts(date).map(p => [p.type, p.value]));
  return {
    minute: Number(map.minute),
    hour: Number(map.hour) % 24,
    dom: Number(map.day),
    month: Number(map.month),
    dow: DOW_MAP[map.weekday] ?? 0,
  };
}

function minIntervalMinutes(minutesSet, hoursSet, domSet, dowSet) {
  // Enforce >= 5 minute spacing between consecutive firings (prevents abusive * * * * * schedules).
  if (hoursSet.size === 1 && minutesSet.size === 1) return 60 * 24;
  if (minutesSet.size === 1) return 60;
  const sorted = [...minutesSet].sort((a, b) => a - b);
  let minGap = 60;
  for (let i = 1; i < sorted.length; i++) {
    minGap = Math.min(minGap, sorted[i] - sorted[i - 1]);
  }
  if (hoursSet.size > 1) {
    // Also check wrap-around gap between last minute of hour H and first minute of hour H+1.
    const sortedHours = [...hoursSet].sort((a, b) => a - b);
    const hasAdjacentHours = sortedHours.some((h, idx) => idx > 0 && h === sortedHours[idx - 1] + 1)
      || (sortedHours[0] === 0 && sortedHours.at(-1) === 23);
    if (hasAdjacentHours) {
      minGap = Math.min(minGap, (60 - sorted.at(-1)) + sorted[0]);
    }
  }
  void domSet;
  void dowSet;
  return minGap;
}

/** Parse and validate a 5-field Cron expression with >= 5m frequency floor. */
export function parseCron(expression, timezone = 'UTC') {
  const tz = validateTimezone(timezone);
  const raw = String(expression ?? '').trim();
  const fields = raw.split(/\s+/);
  requireThat(fields.length === 5, 'invalid-input', 'cron expression must have 5 fields (min hour dom month dow)');
  const [minutes, hours, doms, months, dows] = fields.map((f, i) => parseField(f, FIELD_RANGES[i]));
  const domWild = fields[2] === '*';
  const dowWild = fields[4] === '*';
  const minGap = minIntervalMinutes(minutes, hours, doms, dows);
  requireThat(
    minGap >= AUTOPILOT_LIMITS.minCronMinutes,
    'invalid-input',
    `cron interval must be at least ${AUTOPILOT_LIMITS.minCronMinutes} minutes (got ${minGap}m)`,
  );

  function dayMatches(p) {
    if (domWild && dowWild) return true;
    if (domWild) return dows.has(p.dow);
    if (dowWild) return doms.has(p.dom);
    return doms.has(p.dom) || dows.has(p.dow);
  }

  function matches(date) {
    const p = zonedParts(date, tz);
    return months.has(p.month) && hours.has(p.hour) && minutes.has(p.minute) && dayMatches(p);
  }

  /** Compute the first matching UTC timestamp strictly after `fromMs` (DST-safe fast-skip up to 366 days). */
  function nextAfter(fromMs = Date.now()) {
    const startMinMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
    const endMs = startMinMs + 366 * 24 * 60 * 60_000;
    let curMs = startMinMs;
    while (curMs < endMs) {
      const p = zonedParts(new Date(curMs), tz);
      if (!months.has(p.month) || !dayMatches(p)) {
        // Leave a 2h safety margin before local midnight so DST transitions never skip a valid firing.
        const skipMins = p.hour < 22 ? Math.max(60, (22 - p.hour) * 60 - p.minute) : Math.max(1, 60 - p.minute);
        curMs += skipMins * 60_000;
        continue;
      }
      if (!hours.has(p.hour)) {
        curMs += Math.max(1, Math.min(30, 60 - p.minute)) * 60_000;
        continue;
      }
      if (minutes.has(p.minute)) return curMs;
      curMs += 60_000;
    }
    throw new StudioError('invalid-input', 'cron expression has no firing within 366 days');
  }

  return { expr: raw, timezone: tz, minGapMinutes: minGap, matches, nextAfter };
}

/** Format a deterministic Cron idempotency trigger_key (`cron:YYYY-MM-DDTHH:MMZ`). */
export function cronTriggerKey(ms) {
  return `cron:${new Date(Math.floor(ms / 60_000) * 60_000).toISOString().slice(0, 16)}Z`;
}

/**
 * Compute restart/misfire disposition: if stored `nextRunAtMs` is strictly behind `nowMs - graceMs`,
 * skip all missed ticks and advance directly to the next future tick (never replay a backlog storm).
 */
export function evaluateCronTick({ scheduleExpr, timezone, nextRunAtMs, nowMs = Date.now(), graceMs = 90_000 }) {
  const cron = parseCron(scheduleExpr, timezone);
  if (!Number.isFinite(nextRunAtMs) || nextRunAtMs <= 0) {
    return { action: 'schedule', nextRunAtMs: cron.nextAfter(nowMs), misfired: false };
  }
  if (nextRunAtMs > nowMs) {
    return { action: 'wait', nextRunAtMs, misfired: false };
  }
  if (nowMs - nextRunAtMs > graceMs) {
    return { action: 'skip_misfire', missedAtMs: nextRunAtMs, nextRunAtMs: cron.nextAfter(nowMs), misfired: true };
  }
  return {
    action: 'fire',
    scheduledAtMs: nextRunAtMs,
    triggerKey: cronTriggerKey(nextRunAtMs),
    nextRunAtMs: cron.nextAfter(nowMs),
    misfired: false,
  };
}
