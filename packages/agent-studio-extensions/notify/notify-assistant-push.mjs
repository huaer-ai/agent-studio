// Layer 1 Proactive WebPush & IM Delivery + Configurable Daily Morning Digest Scheduler (Q14, Q17, I17).
// Pure-Node module (N1): zero DSH dependency; strictly I17-redacted minimal payloads, never leaks secrets.
import { fields, id, now, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';
import { MOBILE_PWA_PREFIX, NotificationChannelKind, NotificationChannelState, PushSubscriptionState } from './constants.mjs';
import { formatAssistantImCardPayload, sanitizeImSummary, sendImCard, sendImTextReply } from './im-adapters.mjs';

const DIGEST_SCHEDULE_KV_PREFIX = 'studio_digest_schedule';
const DEFAULT_SCHEDULE = Object.freeze({
  enabled: false,
  hour_utc: 1,
  minute_utc: 0,
  send_when_clear: false,
  last_sent_day: null,
  updated_at: null,
});

function scheduleKvKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${DIGEST_SCHEDULE_KV_PREFIX}:${scope}`;
}

export function buildMinimalAssistantPushPayload(event = {}) {
  const type = ['urgent_triage', 'checkpoint_parked', 'morning_digest'].includes(event.type)
    ? event.type
    : 'morning_digest';
  const title = sanitizeImSummary(
    event.title || (type === 'urgent_triage' ? 'Urgent Triage' : type === 'checkpoint_parked' ? 'Checkpoint Parked' : 'Morning Digest'),
  ).slice(0, 120);
  const body = sanitizeImSummary(event.summary || event.headline || title).slice(0, 200);
  const tag = String(event.dedupe_key || event.triage_id || event.checkpoint_id || `as1-${type}`).slice(0, 120);
  return {
    type,
    title,
    body,
    tag,
    ...(event.triage_id ? { triage_id: String(event.triage_id) } : {}),
    ...(event.checkpoint_id ? { checkpoint_id: String(event.checkpoint_id) } : {}),
    path: `${MOBILE_PWA_PREFIX}/?tab=assistant`,
  };
}

export async function deliverAssistantEvent({
  store, principal, event, getCentralOrigin, formatChannelRow, resolveSecret,
  deliverWebPush, sentKeys, evictSentKeys, fetchImpl, logger,
}) {
  const dedupeKey = String(event?.dedupe_key ?? event?.triage_id ?? event?.checkpoint_id ?? id('as1'));
  const minimal = buildMinimalAssistantPushPayload({ ...event, dedupe_key: dedupeKey });
  const base = String(getCentralOrigin?.() ?? '').replace(/\/+$/, '');
  const pwaUrl = base ? `${base}${minimal.path}` : '';

  const subs = store.db
    .prepare('SELECT * FROM push_subscriptions WHERE principal_id=? AND state=?')
    .all(principal, PushSubscriptionState.active);
  const channels = store.db
    .prepare('SELECT * FROM notification_channels WHERE principal_id=? AND state=?')
    .all(principal, NotificationChannelState.enabled)
    .map(r => formatChannelRow(r, base));

  const tasks = [];
  for (const sub of subs) {
    const k = `as1:${sub.sub_id}:${dedupeKey}`;
    if (sentKeys.has(k)) continue;
    sentKeys.add(k);
    tasks.push(
      Promise.resolve()
        .then(async () => {
          const res = await deliverWebPush(sub, minimal);
          if (!res?.ok) sentKeys.delete(k);
          return res;
        })
        .catch(err => {
          sentKeys.delete(k);
          logger?.warn?.('assistant webpush failed for %s: %s', sub.sub_id, err?.message ?? err);
          return { ok: false };
        }),
    );
  }
  for (const ch of channels) {
    const k = `as1:${ch.channel_id}:${dedupeKey}`;
    if (sentKeys.has(k)) continue;
    sentKeys.add(k);
    tasks.push(
      Promise.resolve()
        .then(async () => {
          const [secret, signingSecret] = await Promise.all([
            resolveSecret(ch.secret_ref),
            resolveSecret(ch.signing_secret_ref),
          ]);
          const cardPayload = formatAssistantImCardPayload({
            channel: ch,
            // Pass un-truncated event text so per-channel secrets straddling the 120/200-char boundary are redacted BEFORE slicing (I17).
            event: { ...event, type: minimal.type },
            pwaUrl,
            secrets: [secret, signingSecret].filter(Boolean),
          });
          const res = await sendImCard({ channel: ch, secret: secret ?? '', cardPayload, fetchImpl });
          if (!res?.ok) sentKeys.delete(k);
          return res;
        })
        .catch(err => {
          sentKeys.delete(k);
          logger?.warn?.('assistant IM card failed for %s: %s', ch.channel_id, err?.message ?? err);
          return { ok: false };
        }),
    );
  }
  evictSentKeys?.();
  const results = await Promise.all(tasks);
  store.audit?.(principal, 'notify.assistant_event', dedupeKey.slice(0, 100), minimal.type, {
    delivered: results.filter(r => r?.ok).length,
    total: results.length,
  });
  return { delivered: results.filter(r => r?.ok).length, total: results.length };
}

export function readDigestSchedule(store, principal) {
  if (!store?.db) return { ...DEFAULT_SCHEDULE };
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(scheduleKvKey(principal));
    if (!row?.value) return { ...DEFAULT_SCHEDULE };
    const p = JSON.parse(row.value);
    return {
      enabled: p?.enabled === true,
      hour_utc: Number.isInteger(p?.hour_utc) && p.hour_utc >= 0 && p.hour_utc <= 23 ? p.hour_utc : DEFAULT_SCHEDULE.hour_utc,
      minute_utc: Number.isInteger(p?.minute_utc) && p.minute_utc >= 0 && p.minute_utc <= 59 ? p.minute_utc : DEFAULT_SCHEDULE.minute_utc,
      send_when_clear: p?.send_when_clear === true,
      last_sent_day: typeof p?.last_sent_day === 'string' ? p.last_sent_day : null,
      updated_at: typeof p?.updated_at === 'string' ? p.updated_at : null,
    };
  } catch (err) {
    console.warn('agent-studio: digest schedule read fallback:', err?.message ?? err);
    return { ...DEFAULT_SCHEDULE };
  }
}

export function saveDigestSchedule(store, principal, input = {}) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  fields(input, ['enabled', 'hour_utc', 'minute_utc', 'send_when_clear', 'last_sent_day']);
  const prev = readDigestSchedule(store, principal);
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled;
  const hourUtc = input.hour_utc !== undefined ? Number(input.hour_utc) : prev.hour_utc;
  const minuteUtc = input.minute_utc !== undefined ? Number(input.minute_utc) : prev.minute_utc;
  const sendWhenClear = input.send_when_clear !== undefined ? Boolean(input.send_when_clear) : prev.send_when_clear;
  requireThat(Number.isInteger(hourUtc) && hourUtc >= 0 && hourUtc <= 23, 'invalid-input', 'hour_utc must be 0..23');
  requireThat(Number.isInteger(minuteUtc) && minuteUtc >= 0 && minuteUtc <= 59, 'invalid-input', 'minute_utc must be 0..59');
  const next = {
    enabled,
    hour_utc: hourUtc,
    minute_utc: minuteUtc,
    send_when_clear: sendWhenClear,
    last_sent_day: input.last_sent_day !== undefined
      ? (input.last_sent_day === null ? null : String(input.last_sent_day).slice(0, 16))
      : prev.last_sent_day,
    updated_at: now(),
  };
  store.db.prepare(
    'INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(scheduleKvKey(principal), JSON.stringify(next));
  store.audit?.(principal, 'assistant.digest_schedule.set', 'schedule', enabled ? 'enabled' : 'disabled', {
    hour_utc: hourUtc, minute_utc: minuteUtc,
  });
  return next;
}

export function createDigestPushScheduler({
  store, principal, buildDigest, notifyAssistantEvent, nowMsFn = () => Date.now(), intervalMs = 60_000, logger = null,
} = {}) {
  let timer = null;
  let running = false;
  let stopped = false;

  async function tick() {
    if (stopped || running || !store?.db) return { skipped: 'inactive' };
    const cfg = readDigestSchedule(store, principal);
    if (!cfg.enabled) return { skipped: 'disabled' };
    const d = new Date(nowMsFn());
    const today = d.toISOString().slice(0, 10);
    if (cfg.last_sent_day === today) return { skipped: 'already_sent' };
    const curMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    const targetMin = cfg.hour_utc * 60 + cfg.minute_utc;
    if (curMin < targetMin) return { skipped: 'before_window' };

    running = true;
    try {
      const digest = await Promise.resolve(buildDigest(principal));
      const counts = digest?.counts ?? {};
      const hasItems = (counts.urgent ?? 0) + (counts.action ?? 0) + (counts.info ?? 0) + (counts.sleeping_checkpoints ?? 0) > 0;
      if (!hasItems && !cfg.send_when_clear) {
        saveDigestSchedule(store, principal, { last_sent_day: today });
        return { skipped: 'clear' };
      }
      const res = await notifyAssistantEvent(principal, {
        type: 'morning_digest',
        dedupe_key: `morning_digest:${today}`,
        title: `Morning Digest (${today})`,
        summary: digest?.headline || 'Studio Digest: all clear',
      });
      if ((res?.total ?? 0) === 0 || (res?.delivered ?? 0) > 0) {
        saveDigestSchedule(store, principal, { last_sent_day: today });
      }
      return { sent: (res?.total ?? 0) === 0 || (res?.delivered ?? 0) > 0, ...res };
    } catch (err) {
      logger?.warn?.('agent-studio: scheduled morning digest failed: %s', err?.message ?? err);
      return { sent: false, error: err?.message ?? String(err) };
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      stopped = false;
      if (timer) return;
      timer = setInterval(() => { void tick(); }, intervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}

const IM_REPLY_TRUNC_SUFFIX = '\n… (truncated; open Studio for full reply)';

/** I17 sanitization for outbound IM assistant replies: strip ANSI/unsafe, collapse raw diffs, redact secrets BEFORE slicing. */
export function sanitizeImAssistantReply(rawText, { secrets = [], maxChars = 1500 } = {}) {
  let s = stripUnsafeText(String(rawText ?? ''));
  // Collapse unified git diffs so sensitive source code hunks are never pushed to external IM channels (I17).
  s = s.replace(/(?:^|\n)diff --git [^\n]*[\s\S]*?(?=\n(?![ +-@\\]|diff --git|index |---|\+\+\+|new file|deleted file)|\s*$)/g, '\n[diff omitted — view in Studio]\n');
  s = s.replace(/(?:^|\n)@@ [^\n]+ @@\n(?:[ +-][^\n]*\n?){3,}/g, '\n[diff hunk omitted — view in Studio]\n');
  s = redactForgeSecrets(s, Array.isArray(secrets) ? secrets : []);
  s = s.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const limit = Math.max(120, Math.min(3500, Math.round(Number(maxChars) || 1500)));
  if (s.length <= limit) return s;
  const cut = s.slice(0, Math.max(40, limit - IM_REPLY_TRUNC_SUFFIX.length));
  const nl = cut.lastIndexOf('\n');
  const sp = cut.lastIndexOf(' ');
  const boundary = nl > cut.length * 0.65 ? nl : (sp > cut.length * 0.75 ? sp : cut.length);
  return `${cut.slice(0, boundary).trimEnd()}${IM_REPLY_TRUNC_SUFFIX}`;
}

/** Deliver an I17-sanitized two-way assistant text reply back to an enabled IM channel. */
export async function deliverChannelTextReply({
  store, principal, channelId, rawChannel, resolveSecret, text: rawText, chatId = '', maxChars = 1500, fetchImpl, logger,
}) {
  const ch = rawChannel(principal, channelId);
  if (!ch || ch.state !== NotificationChannelState.enabled) return { ok: false, skipped: 'channel-disabled' };
  if (ch.config?.reply_via_webhook === false) return { ok: false, skipped: 'reply-disabled' };
  const [secret, signingSecret] = await Promise.all([
    resolveSecret(ch.secret_ref),
    resolveSecret(ch.signing_secret_ref),
  ]);
  const hasTransport = ch.kind === NotificationChannelKind.telegram
    ? Boolean(secret)
    : Boolean(ch.config?.webhook_url);
  if (!hasTransport) return { ok: false, skipped: 'transport-unconfigured' };
  const safeText = sanitizeImAssistantReply(rawText, {
    secrets: [secret, signingSecret].filter(Boolean),
    maxChars,
  });
  if (!safeText) return { ok: false, skipped: 'empty-reply' };
  const res = await sendImTextReply({
    channel: ch,
    secret: secret ?? '',
    text: safeText,
    chatId: String(chatId || ch.config?.chat_id || ''),
    fetchImpl,
  });
  store?.audit?.(principal, 'notify.assistant_reply', ch.channel_id, res?.ok ? 'delivered' : 'failed', {
    kind: ch.kind,
    chars: safeText.length,
    ...(res?.status ? { status: res.status } : {}),
  });
  if (!res?.ok) logger?.warn?.('agent-studio: IM assistant reply delivery failed for %s: %s', ch.channel_id, res?.error ?? res?.status);
  return { ok: Boolean(res?.ok), chars: safeText.length, status: res?.status ?? null };
}
