// Pluggable IM Interactive Approval Card Adapters (Feishu / Telegram / Slack / DingTalk) & High-Risk Guard (M7, I17, F14).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';
import { ApprovalCallbackMode, NOTIFY_LIMITS, NotificationChannelKind } from './constants.mjs';
import { pinnedHttpsPost, resolvePinnedPushEndpoint } from './webpush-crypto.mjs';

const HIGH_RISK_CMD_PATTERNS = [
  /\brm\s+[^\n]*(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)/i,
  /\bsudo\b/i,
  /\bchmod\s+[^\n]*(?:0?777\b|a\+rwx\b|[ug]?\+s\b)/i,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
  /\bgit\s+push\b/i,
  /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/i,
  /\bfind\b[^\n]*\s-delete\b/i,
  /\b(?:sh|bash|zsh|python3?|perl|ruby)\s+-c\b|\bnode\s+-e\b|\beval\b|\bbase64\s+-d\b/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|kubectl\s+delete|docker\s+(?:run|exec|rm)|systemctl|nc|ncat|socat)\b/i,
  /(?:\.github\/workflows\/|\.gitlab-ci\.yml|kernel\.yaml|KERNEL\.md|\.ssh\/|\.env\b|\/etc\/)/i,
  /(?:\$\(|`|>|\bprintenv\b|\benv\b)/,
];
const RISKY_TOOL_RE = /(?:bash|sh|exec|shell|command|terminal|run|write|edit|patch|delete|destroy|remove)/i;

function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? String(v[0] ?? '').trim() : String(v ?? '').trim();
  }
  return '';
}

function safeEqualStr(a, b) {
  const ha = createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hb = createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Evaluate whether an approval request is high-risk or has a truncated preview (#162, I17).
 * High-risk / truncated approvals MUST NOT expose an Allow button on IM cards (redirect to PWA for full review).
 */
export function assessApprovalRisk({ command = '', summary = '', toolName = '', previewTruncated = false, filePaths = [] } = {}) {
  const reasons = [];
  const cmdText = String(command ?? '');
  const sumText = String(summary ?? '');
  if (previewTruncated === true || cmdText.length > NOTIFY_LIMITS.maxImSummaryChars || sumText.length > NOTIFY_LIMITS.maxImSummaryChars) {
    reasons.push('preview-truncated');
  }
  const inspectText = `${cmdText}\n${sumText}`;
  for (const re of HIGH_RISK_CMD_PATTERNS) {
    if (re.test(inspectText)) { reasons.push('high-risk-command'); break; }
  }
  for (const p of Array.isArray(filePaths) ? filePaths : []) {
    if (/(?:\.github\/workflows\/|\.gitlab-ci\.yml|kernel\.yaml|KERNEL\.md|\.ssh\/|\.env\b|\/etc\/)/i.test(String(p))) {
      reasons.push('protected-path');
      break;
    }
  }
  const lowerTool = String(toolName ?? '').toLowerCase();
  if (lowerTool.includes('delete') || lowerTool.includes('destroy')) {
    reasons.push('destructive-tool');
  } else if (!cmdText.trim() && !sumText.trim() && RISKY_TOOL_RE.test(lowerTool)) {
    reasons.push('opaque-risky-tool');
  }
  return { highRisk: reasons.length > 0, reasons: [...new Set(reasons)] };
}

/** Sanitize and bound summary text for outbound IM cards (never leaks secrets or raw long diffs; I17). */
export function sanitizeImSummary(raw, secrets = []) {
  const cleaned = redactForgeSecrets(stripUnsafeText(String(raw ?? '')), secrets).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= NOTIFY_LIMITS.maxImSummaryChars) return cleaned;
  return `${cleaned.slice(0, NOTIFY_LIMITS.maxImSummaryChars - 1)}…`;
}

/**
 * Render a platform-native notification/approval card for Mode 7A (PWA deep-link only)
 * or Mode 7B (interactive callback with single-use Nonces & #162 high-risk PWA fallback).
 */
export function formatImCardPayload({ channel, event, pwaUrl, nonces = null, risk = { highRisk: false }, secrets = [] }) {
  const title = sanitizeImSummary(
    `Approval needed · ${event.workspace_name || event.environment_id || 'workspace'} (${event.host_name || 'host'})`,
    secrets,
  );
  const summary = sanitizeImSummary(
    event.summary || `${event.tool_name || 'tool'} requires owner approval`,
    secrets,
  );
  const interactive = channel.callback_mode === ApprovalCallbackMode.interactiveCallback && nonces;
  const allowInIm = interactive && Boolean(nonces?.allow) && !risk.highRisk;
  const riskNote = risk.highRisk && interactive && !allowInIm
    ? 'High-risk or truncated approval: open PWA to inspect full command before allowing.'
    : '';

  if (channel.kind === NotificationChannelKind.feishu) {
    const actions = [];
    if (allowInIm) {
      actions.push({ tag: 'button', text: { tag: 'plain_text', content: 'Allow' }, type: 'primary', value: { action_nonce: nonces.allow } });
    }
    if (interactive) {
      actions.push({ tag: 'button', text: { tag: 'plain_text', content: 'Deny' }, type: 'danger', value: { action_nonce: nonces.deny } });
    }
    if (pwaUrl) {
      actions.push({ tag: 'button', text: { tag: 'plain_text', content: allowInIm ? 'Open PWA' : 'Review in PWA' }, type: allowInIm ? 'default' : 'primary', url: pwaUrl });
    }
    return {
      msg_type: 'interactive',
      card: {
        header: { title: { tag: 'plain_text', content: title }, template: risk.highRisk ? 'red' : 'orange' },
        elements: [
          { tag: 'div', text: { tag: 'lark_md', content: `${summary}${riskNote ? `\n**${riskNote}**` : ''}` } },
          { tag: 'action', actions },
        ],
      },
    };
  }

  if (channel.kind === NotificationChannelKind.slack) {
    const elements = [];
    if (allowInIm) {
      elements.push({ type: 'button', text: { type: 'plain_text', text: 'Allow' }, style: 'primary', action_id: 'as_allow', value: nonces.allow });
    }
    if (interactive) {
      elements.push({ type: 'button', text: { type: 'plain_text', text: 'Deny' }, style: 'danger', action_id: 'as_deny', value: nonces.deny });
    }
    if (pwaUrl) {
      elements.push({ type: 'button', text: { type: 'plain_text', text: allowInIm ? 'Open PWA' : 'Review in PWA' }, url: pwaUrl });
    }
    return {
      text: `${title}: ${summary}`,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150) } },
        { type: 'section', text: { type: 'mrkdwn', text: `${summary}${riskNote ? `\n*${riskNote}*` : ''}` } },
        { type: 'actions', elements },
      ],
    };
  }

  if (channel.kind === NotificationChannelKind.telegram) {
    const row = [];
    if (allowInIm) row.push({ text: '✅ Allow', callback_data: `as:${nonces.allow}` });
    if (interactive) row.push({ text: '⛔ Deny', callback_data: `as:${nonces.deny}` });
    const keyboard = [];
    if (row.length > 0) keyboard.push(row);
    if (pwaUrl) keyboard.push([{ text: allowInIm ? 'Open PWA' : 'Review full command in PWA', url: pwaUrl }]);
    return {
      chat_id: channel.config?.chat_id ?? '',
      text: `${title}\n${summary}${riskNote ? `\n\n${riskNote}` : ''}`,
      reply_markup: { inline_keyboard: keyboard },
    };
  }

  if (channel.kind === NotificationChannelKind.dingtalk) {
    const btns = [];
    if (pwaUrl) btns.push({ title: 'Review & Approve in PWA', actionURL: pwaUrl });
    return {
      msgtype: 'actionCard',
      actionCard: {
        title,
        text: `### ${title}\n\n${summary}${riskNote ? `\n\n> ${riskNote}` : ''}`,
        btnOrientation: '0',
        btns,
      },
    };
  }

  // Generic outbound notification webhook
  return {
    type: 'agent_studio_approval',
    title,
    summary,
    high_risk: risk.highRisk,
    pwa_url: pwaUrl,
    run_id: event.run_id ?? null,
    approval_id: event.approval_id ?? null,
  };
}

/**
 * Render an I17-redacted, read-only Mode 7A IM notification card for Layer 1 Assistant events
 * (`urgent_triage`, `checkpoint_parked`, `morning_digest`). Never includes Allow buttons or raw secrets.
 */
export function formatAssistantImCardPayload({ channel, event, pwaUrl, secrets = [] }) {
  const kind = String(event?.type ?? 'morning_digest');
  const defaultTitle = kind === 'urgent_triage'
    ? 'Urgent triage alert'
    : kind === 'checkpoint_parked'
      ? 'Overnight checkpoint awaiting review'
      : 'Agent Studio Morning Digest';
  const title = sanitizeImSummary(event?.title || defaultTitle, secrets).slice(0, 120);
  const summary = sanitizeImSummary(event?.summary || event?.headline || defaultTitle, secrets).slice(0, 200);
  const template = kind === 'urgent_triage' ? 'red' : kind === 'checkpoint_parked' ? 'orange' : 'blue';
  const cta = kind === 'checkpoint_parked' ? 'Review Checkpoint in PWA' : 'Open Assistant in PWA';

  if (channel.kind === NotificationChannelKind.feishu) {
    const actions = pwaUrl ? [{ tag: 'button', text: { tag: 'plain_text', content: cta }, type: 'primary', url: pwaUrl }] : [];
    return {
      msg_type: 'interactive',
      card: {
        header: { title: { tag: 'plain_text', content: title }, template },
        elements: [
          { tag: 'div', text: { tag: 'lark_md', content: summary } },
          ...(actions.length ? [{ tag: 'action', actions }] : []),
        ],
      },
    };
  }
  if (channel.kind === NotificationChannelKind.slack) {
    return {
      text: `${title}: ${summary}`,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150) } },
        { type: 'section', text: { type: 'mrkdwn', text: summary } },
        ...(pwaUrl ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: cta }, url: pwaUrl }] }] : []),
      ],
    };
  }
  if (channel.kind === NotificationChannelKind.telegram) {
    return {
      chat_id: channel.config?.chat_id ?? '',
      text: `${title}\n${summary}`,
      ...(pwaUrl ? { reply_markup: { inline_keyboard: [[{ text: cta, url: pwaUrl }]] } } : {}),
    };
  }
  if (channel.kind === NotificationChannelKind.dingtalk) {
    return {
      msgtype: 'actionCard',
      actionCard: {
        title,
        text: `### ${title}\n\n${summary}`,
        btnOrientation: '0',
        btns: pwaUrl ? [{ title: cta, actionURL: pwaUrl }] : [],
      },
    };
  }
  return {
    type: `agent_studio_${kind}`,
    title,
    summary,
    pwa_url: pwaUrl,
    triage_id: event?.triage_id ?? null,
    checkpoint_id: event?.checkpoint_id ?? null,
  };
}

/**
 * Cryptographically verify an inbound Mode 7B IM interactive callback BEFORE acting (I17, F14).
 * Extracts normalized { ok, challenge?, actorUserId, actionNonce, callbackQueryId? }.
 */
export function verifyImCallbackRequest({ kind, signingSecret, headers, rawBody, nowMs = Date.now() }) {
  if (typeof signingSecret !== 'string' || signingSecret.length < 6) {
    return { ok: false, status: 401, reason: 'signing-secret-missing' };
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const bodyStr = bodyBuf.toString('utf8');
  const nowSec = Math.floor(nowMs / 1000);

  if (kind === NotificationChannelKind.slack) {
    const tsRaw = headerOf(headers, 'x-slack-request-timestamp');
    const sig = headerOf(headers, 'x-slack-signature');
    if (!/^\d{9,11}$/.test(tsRaw) || !sig.startsWith('v0=')) return { ok: false, status: 401, reason: 'missing-slack-signature' };
    if (Math.abs(nowSec - Number(tsRaw)) > NOTIFY_LIMITS.callbackSkewSec) return { ok: false, status: 401, reason: 'timestamp-out-of-window' };
    const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${tsRaw}:${bodyStr}`).digest('hex')}`;
    if (!safeEqualStr(sig, expected)) return { ok: false, status: 401, reason: 'invalid-signature' };

    let payload;
    try {
      const ct = headerOf(headers, 'content-type').toLowerCase();
      payload = ct.includes('application/x-www-form-urlencoded')
        ? JSON.parse(new URLSearchParams(bodyStr).get('payload') ?? '{}')
        : JSON.parse(bodyStr);
    } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { ok: true, challenge: payload.challenge };
    }
    const actionNonce = String(payload?.actions?.[0]?.value ?? '').trim();
    if (actionNonce) {
      return { ok: true, actorUserId: String(payload?.user?.id ?? '').trim(), actionNonce };
    }
    if (payload?.type === 'event_callback' && payload?.event) {
      const ev = payload.event;
      const isBotMessage = Boolean(ev.bot_id || ev.subtype === 'bot_message');
      const actorUserId = String(ev.user ?? '').trim();
      const messageText = typeof ev.text === 'string' ? ev.text : '';
      const messageId = String(payload.event_id ?? ev.client_msg_id ?? ev.ts ?? '').trim();
      const chatId = String(ev.channel ?? '').trim();
      return { ok: true, actorUserId, actionNonce: '', messageText, messageId, chatId, isBotMessage };
    }
    return { ok: true, actorUserId: String(payload?.user?.id ?? '').trim(), actionNonce: '' };
  }

  if (kind === NotificationChannelKind.feishu) {
    const tsRaw = headerOf(headers, 'x-lark-request-timestamp');
    const nonceHdr = headerOf(headers, 'x-lark-request-nonce');
    const sig = headerOf(headers, 'x-lark-signature');
    if (!/^\d{9,11}$/.test(tsRaw) || !nonceHdr || !sig) return { ok: false, status: 401, reason: 'missing-feishu-signature' };
    if (Math.abs(nowSec - Number(tsRaw)) > NOTIFY_LIMITS.callbackSkewSec) return { ok: false, status: 401, reason: 'timestamp-out-of-window' };
    const expected = createHash('sha256').update(`${tsRaw}${nonceHdr}${signingSecret}${bodyStr}`).digest('hex');
    if (!safeEqualStr(sig, expected)) return { ok: false, status: 401, reason: 'invalid-signature' };

    let payload;
    try { payload = JSON.parse(bodyStr); } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { ok: true, challenge: payload.challenge };
    }
    const actionNonce = String(payload?.action?.value?.action_nonce ?? '').trim();
    if (actionNonce) {
      return { ok: true, actorUserId: String(payload?.operator?.open_id ?? payload?.open_id ?? '').trim(), actionNonce, replayNonce: nonceHdr };
    }
    const evMsg = payload?.event?.message;
    if (evMsg) {
      let messageText = '';
      if (typeof evMsg.content === 'string') {
        try {
          const parsedContent = JSON.parse(evMsg.content);
          messageText = typeof parsedContent?.text === 'string' ? parsedContent.text : evMsg.content;
        } catch { messageText = evMsg.content; }
      }
      const sender = payload?.event?.sender;
      const isBotMessage = sender?.sender_type === 'app' || sender?.sender_type === 'bot';
      const actorUserId = String(sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? payload?.operator?.open_id ?? '').trim();
      const messageId = String(payload?.header?.event_id ?? evMsg.message_id ?? '').trim();
      const chatId = String(evMsg.chat_id ?? '').trim();
      return { ok: true, actorUserId, actionNonce: '', messageText, messageId, chatId, isBotMessage, replayNonce: nonceHdr };
    }
    return { ok: true, actorUserId: String(payload?.operator?.open_id ?? payload?.open_id ?? '').trim(), actionNonce: '', replayNonce: nonceHdr };
  }

  if (kind === NotificationChannelKind.telegram) {
    const tok = headerOf(headers, 'x-telegram-bot-api-secret-token');
    if (!tok || !safeEqualStr(tok, signingSecret)) return { ok: false, status: 401, reason: 'invalid-telegram-secret' };
    let payload;
    try { payload = JSON.parse(bodyStr); } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    const cq = payload?.callback_query;
    if (cq) {
      const actorUserId = String(cq?.from?.id ?? '').trim();
      const data = String(cq?.data ?? '').trim();
      const actionNonce = data.startsWith('as:') ? data.slice(3) : '';
      return {
        ok: true, actorUserId, actionNonce, callbackQueryId: String(cq?.id ?? ''),
        ...(Number.isInteger(payload?.update_id) ? { updateId: payload.update_id } : {}),
      };
    }
    const msg = payload?.message;
    if (msg && typeof msg.text === 'string') {
      if (msg.date !== undefined && Number.isFinite(Number(msg.date))) {
        if (Math.abs(nowSec - Number(msg.date)) > NOTIFY_LIMITS.callbackSkewSec) {
          return { ok: false, status: 401, reason: 'timestamp-out-of-window' };
        }
      }
      return {
        ok: true,
        actorUserId: String(msg.from?.id ?? '').trim(),
        actionNonce: '',
        messageText: msg.text,
        messageId: String(msg.message_id ?? payload?.update_id ?? '').trim(),
        chatId: String(msg.chat?.id ?? '').trim(),
        isBotMessage: msg.from?.is_bot === true,
        ...(Number.isInteger(payload?.update_id) ? { updateId: payload.update_id } : {}),
      };
    }
    return { ok: true, actorUserId: '', actionNonce: '' };
  }

  if (kind === NotificationChannelKind.dingtalk) {
    const tsRaw = headerOf(headers, 'timestamp');
    const sig = headerOf(headers, 'sign');
    if (!/^\d{10,13}$/.test(tsRaw) || !sig) return { ok: false, status: 401, reason: 'missing-dingtalk-signature' };
    const tsSec = tsRaw.length > 10 ? Math.floor(Number(tsRaw) / 1000) : Number(tsRaw);
    if (Math.abs(nowSec - tsSec) > NOTIFY_LIMITS.callbackSkewSec) return { ok: false, status: 401, reason: 'timestamp-out-of-window' };
    const expected = createHmac('sha256', signingSecret).update(`${tsRaw}\n${signingSecret}`).digest('base64');
    if (!safeEqualStr(sig, expected)) return { ok: false, status: 401, reason: 'invalid-signature' };
    let payload;
    try { payload = JSON.parse(bodyStr); } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    const actorUserId = String(payload?.senderStaffId ?? payload?.userId ?? '').trim();
    const actionNonce = String(payload?.action_nonce ?? payload?.value?.action_nonce ?? '').trim();
    if (actionNonce) return { ok: true, actorUserId, actionNonce };
    const messageText = typeof payload?.text?.content === 'string' ? payload.text.content : '';
    const messageId = String(payload?.msgId ?? '').trim();
    const chatId = String(payload?.conversationId ?? '').trim();
    return { ok: true, actorUserId, actionNonce: '', messageText, messageId, chatId, isBotMessage: false };
  }

  return { ok: false, status: 400, reason: 'unsupported-callback-channel' };
}

/** Dispatch a formatted IM card over HTTPS (never logs or echoes secret tokens). */
export async function sendImCard({ channel, secret, cardPayload, fetchImpl = globalThis.fetch }) {
  if (channel.kind === NotificationChannelKind.telegram) {
    const url = `https://api.telegram.org/bot${encodeURIComponent(secret)}/sendMessage`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cardPayload),
      redirect: 'error',
    });
    return { status: res.status, ok: res.ok };
  }
  const webhookUrl = String(channel.config?.webhook_url ?? '').trim();
  if (!webhookUrl) return { status: 0, ok: false, error: 'missing-webhook-url' };
  const { url: safeWebhookUrl, pinnedIp, family } = await resolvePinnedPushEndpoint(webhookUrl, { skipDnsForTest: fetchImpl !== globalThis.fetch });
  const headers = { 'content-type': 'application/json' };
  if (channel.kind === NotificationChannelKind.feishu && secret && channel.config?.use_bearer === true) {
    headers.authorization = `Bearer ${secret}`;
  } else if (channel.kind === NotificationChannelKind.slack && secret && channel.config?.use_bearer === true) {
    headers.authorization = `Bearer ${secret}`;
  }
  const bodyStr = JSON.stringify(cardPayload);
  if (fetchImpl === globalThis.fetch && pinnedIp) {
    return pinnedHttpsPost({ url: safeWebhookUrl, pinnedIp, family, headers, body: bodyStr });
  }
  const res = await fetchImpl(safeWebhookUrl, {
    method: 'POST',
    headers,
    body: bodyStr,
    redirect: 'error',
  });
  return { status: res.status, ok: res.ok };
}

/** Send a plain sanitized text reply for M7.2 bidirectional IM commands. */
export async function sendImTextReply({ channel, secret, text, chatId = '', fetchImpl = globalThis.fetch }) {
  const safeText = String(text ?? '').trim();
  if (!safeText) return { status: 0, ok: false, error: 'empty-reply' };
  let payload;
  if (channel.kind === NotificationChannelKind.telegram) {
    const targetChat = chatId || String(channel.config?.chat_id ?? '').trim();
    if (!targetChat || !secret) return { status: 0, ok: false, error: 'missing-telegram-target' };
    payload = { chat_id: targetChat, text: safeText };
  } else if (channel.kind === NotificationChannelKind.feishu) {
    payload = { msg_type: 'text', content: { text: safeText } };
  } else if (channel.kind === NotificationChannelKind.slack) {
    payload = { text: safeText, ...(chatId ? { channel: chatId } : {}) };
  } else if (channel.kind === NotificationChannelKind.dingtalk) {
    payload = { msgtype: 'text', text: { content: safeText } };
  } else {
    payload = { type: 'agent_studio_command_reply', text: safeText };
  }
  return sendImCard({ channel, secret: secret ?? '', cardPayload: payload, fetchImpl });
}

/** Acknowledge a Telegram inline-keyboard callback_query so the client spinner clears immediately. */
export async function answerTelegramCallback({ secret, callbackQueryId, res, fetchImpl = globalThis.fetch, logger = console }) {
  if (!secret || !callbackQueryId) return;
  const msg = res?.body?.ok ? `Recorded: ${res.body.decision}` : (res?.body?.error || 'Request rejected');
  await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(secret)}/answerCallbackQuery`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callback_query_id: String(callbackQueryId), text: String(msg).slice(0, 180) }),
    redirect: 'error',
  }).catch(err => { logger?.warn?.('telegram answerCallbackQuery failed: %s', err?.message ?? err); });
}
