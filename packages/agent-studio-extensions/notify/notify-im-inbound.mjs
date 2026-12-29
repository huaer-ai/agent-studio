// Inbound IM callback verification, M7.2 light command dispatch & Telegram long-polling flow (M7, I17, F14).
import { requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  ApprovalCallbackMode, NOTIFY_LIMITS, NotificationChannelKind, NotificationChannelState,
  formatChannelRow,
} from './constants.mjs';
import { answerTelegramCallback, sendImTextReply, verifyImCallbackRequest } from './im-adapters.mjs';
import { IM_COMMAND_LIMITS, executeImCommand, parseImCommand } from './im-commands.mjs';

export function readTelegramOffset(store, cache, channelId) {
  if (cache.has(channelId)) return cache.get(channelId);
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`tg_offset:${channelId}`);
    const n = Number(row?.value);
    if (Number.isInteger(n) && n >= 0) { cache.set(channelId, n); return n; }
  } catch (err) { void err; }
  return 0;
}

export function writeTelegramOffset(store, cache, channelId, nextOffset) {
  cache.set(channelId, nextOffset);
  try {
    store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(`tg_offset:${channelId}`, String(nextOffset));
  } catch (err) { void err; }
}

export async function handleImCommandFlow(deps, { channel, actorUserId, messageText, messageId = '', chatId = '', isBotMessage = false, signingSecret = '', nowMs = Date.now() }) {
  const { store, commandHost, fetchImpl, logger, resolveSecret, claimReplay } = deps;
  if (isBotMessage) return { status: 200, body: { ok: true, ignored: 'bot-message' } };
  if (channel.config?.commands_enabled !== true) {
    store.audit(channel.principal_id, 'im.command.denied', channel.channel_id, 'denied', { reason: 'commands-disabled', actor_user_id: actorUserId || 'empty' });
    return { status: 403, body: { ok: false, error: 'forbidden', reason: 'commands-disabled' } };
  }
  const parsed = parseImCommand(messageText);
  if (!parsed) return { status: 200, body: { ok: true, ignored: 'not-a-command' } };
  if (!actorUserId || !channel.allowed_user_ids.includes(actorUserId)) {
    store.audit(channel.principal_id, 'im.command.denied', channel.channel_id, 'denied', { reason: 'operator-not-allowed', actor_user_id: actorUserId || 'empty', command: parsed.command });
    return { status: 403, body: { ok: false, error: 'forbidden', reason: 'operator-not-allowed' } };
  }
  if (messageId && !claimReplay('cmd', channel.channel_id, messageId, IM_COMMAND_LIMITS.dedupTtlMs, nowMs)) {
    return { status: 200, body: { ok: true, deduplicated: true, command: parsed.command } };
  }
  const secret = await resolveSecret(channel.secret_ref);
  const res = await executeImCommand({
    parsed, channel, actorUserId, messageId, chatId, commandHost, secrets: [secret, signingSecret].filter(Boolean),
  });
  store.audit(channel.principal_id, `im.command.${res.command}`, res.run_id ?? channel.channel_id, res.auditOutcome, {
    channel_id: channel.channel_id, actor_user_id: actorUserId, message_id: messageId || null, ...(res.op_id ? { op_id: res.op_id } : {}),
  });
  if (res.reply && channel.config?.reply_via_webhook !== false && (channel.kind === NotificationChannelKind.telegram ? Boolean(secret) : Boolean(channel.config?.webhook_url))) {
    await sendImTextReply({ channel, secret: secret ?? '', text: res.reply, chatId, fetchImpl }).catch(err => {
      logger?.warn?.('im command reply delivery failed for %s: %s', channel.channel_id, err?.message ?? err);
    });
  }
  return {
    status: res.status,
    body: { ok: res.ok, command: res.command, reply: res.reply, ...(res.run_id ? { run_id: res.run_id } : {}), ...(res.op_id ? { op_id: res.op_id } : {}) },
  };
}

export async function handleImCallbackFlow(deps, { channelId, headers, rawBody, nowMs = Date.now() }) {
  const { store, getCentralOrigin, fetchImpl, logger, resolveSecret, auditDeniedThrottled, claimReplay, getTelegramOffset, setTelegramOffset, consumeNonceAndApprove } = deps;
  const row = store.db.prepare('SELECT * FROM notification_channels WHERE channel_id=? AND state=? AND callback_mode=?').get(
    channelId, NotificationChannelState.enabled, ApprovalCallbackMode.interactiveCallback,
  );
  if (!row) {
    auditDeniedThrottled(store.principal, String(channelId).slice(0, 80), { reason: 'channel-unavailable' }, nowMs);
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  const channel = formatChannelRow(row, getCentralOrigin());
  if (channel.kind === NotificationChannelKind.dingtalk) {
    auditDeniedThrottled(channel.principal_id, channel.channel_id, { reason: 'dingtalk-callback-forbidden' }, nowMs);
    return { status: 403, body: { ok: false, error: 'forbidden', reason: 'dingtalk-callback-forbidden' } };
  }
  const signingSecret = await resolveSecret(channel.signing_secret_ref);
  const verified = verifyImCallbackRequest({ kind: channel.kind, signingSecret, headers, rawBody, nowMs });
  if (!verified.ok) {
    auditDeniedThrottled(channel.principal_id, channel.channel_id, { reason: verified.reason }, nowMs);
    return { status: verified.status ?? 401, body: { ok: false, error: 'unauthorized', reason: verified.reason } };
  }
  if (verified.challenge) return { status: 200, body: { challenge: verified.challenge } };
  if (!verified.actionNonce && (verified.messageText || verified.isBotMessage)) {
    if (channel.kind === NotificationChannelKind.telegram && verified.updateId !== undefined) {
      const isAuthorized = Boolean(verified.actorUserId) && channel.allowed_user_ids.includes(verified.actorUserId);
      const minNext = getTelegramOffset(channel.channel_id);
      if (verified.updateId < minNext || !claimReplay('tg_upd', channel.channel_id, String(verified.updateId), IM_COMMAND_LIMITS.dedupTtlMs, nowMs)) {
        return { status: 200, body: { ok: true, deduplicated: true } };
      }
      // Only advance Telegram offset for allowlisted operators so unauthorized traffic cannot skip valid commands (EXT-REL-12).
      if (isAuthorized) setTelegramOffset(channel.channel_id, verified.updateId + 1);
    }
    if (!verified.messageId && verified.replayNonce && !claimReplay('feishu_nonce', channel.channel_id, verified.replayNonce, NOTIFY_LIMITS.callbackSkewSec * 2 * 1000, nowMs)) {
      auditDeniedThrottled(channel.principal_id, channel.channel_id, { reason: 'replay-nonce-reused' }, nowMs);
      return { status: 401, body: { ok: false, error: 'unauthorized', reason: 'replay-nonce-reused' } };
    }
    return handleImCommandFlow(deps, {
      channel, actorUserId: verified.actorUserId, messageText: verified.messageText,
      messageId: verified.messageId, chatId: verified.chatId, isBotMessage: verified.isBotMessage, signingSecret, nowMs,
    });
  }
  const res = await consumeNonceAndApprove({ channel, actorUserId: verified.actorUserId, actionNonce: verified.actionNonce });
  if (channel.kind === NotificationChannelKind.telegram && verified.callbackQueryId) {
    await answerTelegramCallback({ secret: await resolveSecret(channel.secret_ref), callbackQueryId: verified.callbackQueryId, res, fetchImpl, logger });
  }
  return res;
}

export async function pollTelegramUpdatesFlow(deps, { principal, channelId, rawChannel, nowMs = Date.now() }) {
  const { getCentralOrigin, fetchImpl, logger, resolveSecret, getTelegramOffset, setTelegramOffset, consumeNonceAndApprove } = deps;
  const ch = formatChannelRow(rawChannel(principal, channelId), getCentralOrigin());
  requireThat(ch.state === NotificationChannelState.enabled, 'invalid-state', 'notification channel is not enabled');
  requireThat(ch.kind === NotificationChannelKind.telegram && ch.config?.telegram_polling === true, 'invalid-input', 'telegram_polling is not enabled on this channel');
  const secret = await resolveSecret(ch.secret_ref);
  requireThat(Boolean(secret), 'credential-not-configured', 'telegram bot token not configured');
  const offset = getTelegramOffset(channelId);
  const res = await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(secret)}/getUpdates?timeout=0&offset=${offset}`, { method: 'GET', redirect: 'error' });
  if (!res.ok) return { processed: 0, status: res.status };
  const data = await res.json();
  const updates = Array.isArray(data?.result) ? data.result : [];
  let processed = 0;
  const nowSec = Math.floor(nowMs / 1000);
  for (const upd of updates) {
    if (Number.isInteger(upd.update_id) && upd.update_id >= offset) setTelegramOffset(channelId, upd.update_id + 1);
    const cq = upd?.callback_query;
    if (cq && typeof cq.data === 'string' && cq.data.startsWith('as:') && ch.callback_mode === ApprovalCallbackMode.interactiveCallback) {
      const outcome = await consumeNonceAndApprove({ channel: ch, actorUserId: String(cq.from?.id ?? ''), actionNonce: cq.data.slice(3) });
      if (cq.id) await answerTelegramCallback({ secret, callbackQueryId: cq.id, res: outcome, fetchImpl, logger });
      processed += 1;
    } else if (upd?.message?.text && ch.config?.commands_enabled === true) {
      if (upd.message.date !== undefined && Number.isFinite(Number(upd.message.date)) && Math.abs(nowSec - Number(upd.message.date)) > NOTIFY_LIMITS.callbackSkewSec) {
        continue;
      }
      await handleImCommandFlow(deps, {
        channel: ch, actorUserId: String(upd.message.from?.id ?? ''), messageText: upd.message.text,
        messageId: String(upd.message.message_id ?? upd.update_id ?? ''), chatId: String(upd.message.chat?.id ?? ''), isBotMessage: upd.message.from?.is_bot === true, nowMs,
      });
      processed += 1;
    }
  }
  return { processed };
}
