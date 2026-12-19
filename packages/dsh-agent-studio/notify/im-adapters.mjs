// Pluggable IM Interactive Approval Card Adapters (Feishu / Telegram / Slack / DingTalk) & High-Risk Guard (M7, I17, F14).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';
import { ApprovalCallbackMode, NOTIFY_LIMITS, NotificationChannelKind } from './constants.mjs';

const HIGH_RISK_CMD_PATTERNS = [
  /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/,
  /\bsudo\b/,
  /\bchmod\s+777\b/,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/,
  /\bgit\s+push\b[^\n]*--force(?:-with-lease)?\b/,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot)\b/,
  /(?:\.github\/workflows\/|\.gitlab-ci\.yml|kernel\.yaml|KERNEL\.md|\.ssh\/|\.env\b)/,
];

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
export function assessApprovalRisk({ command = '', toolName = '', previewTruncated = false, filePaths = [] } = {}) {
  const reasons = [];
  if (previewTruncated === true || String(command).length > NOTIFY_LIMITS.maxImSummaryChars) {
    reasons.push('preview-truncated');
  }
  const cmdText = String(command ?? '');
  for (const re of HIGH_RISK_CMD_PATTERNS) {
    if (re.test(cmdText)) { reasons.push('high-risk-command'); break; }
  }
  for (const p of Array.isArray(filePaths) ? filePaths : []) {
    if (/(?:\.github\/workflows\/|\.gitlab-ci\.yml|kernel\.yaml|KERNEL\.md|\.ssh\/|\.env\b)/.test(String(p))) {
      reasons.push('protected-path');
      break;
    }
  }
  if (String(toolName).toLowerCase().includes('delete') || String(toolName).toLowerCase().includes('destroy')) {
    reasons.push('destructive-tool');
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
  const allowInIm = interactive && !(risk.highRisk && channel.high_risk_require_pwa !== false);
  const riskNote = risk.highRisk && interactive && !allowInIm
    ? 'High-risk or truncated approval: open PWA to inspect full command before allowing (#162).'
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
    const actorUserId = String(payload?.user?.id ?? '').trim();
    const actionNonce = String(payload?.actions?.[0]?.value ?? '').trim();
    return { ok: true, actorUserId, actionNonce };
  }

  if (kind === NotificationChannelKind.feishu) {
    const tsRaw = headerOf(headers, 'x-lark-request-timestamp');
    const nonceHdr = headerOf(headers, 'x-lark-request-nonce');
    const sig = headerOf(headers, 'x-lark-signature');
    if (!/^\d{9,11}$/.test(tsRaw) || !sig) return { ok: false, status: 401, reason: 'missing-feishu-signature' };
    if (Math.abs(nowSec - Number(tsRaw)) > NOTIFY_LIMITS.callbackSkewSec) return { ok: false, status: 401, reason: 'timestamp-out-of-window' };
    const expected = createHash('sha256').update(`${tsRaw}${nonceHdr}${signingSecret}${bodyStr}`).digest('hex');
    if (!safeEqualStr(sig, expected)) return { ok: false, status: 401, reason: 'invalid-signature' };

    let payload;
    try { payload = JSON.parse(bodyStr); } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { ok: true, challenge: payload.challenge };
    }
    const actorUserId = String(payload?.operator?.open_id ?? payload?.open_id ?? '').trim();
    const actionNonce = String(payload?.action?.value?.action_nonce ?? '').trim();
    return { ok: true, actorUserId, actionNonce };
  }

  if (kind === NotificationChannelKind.telegram) {
    const tok = headerOf(headers, 'x-telegram-bot-api-secret-token');
    if (!tok || !safeEqualStr(tok, signingSecret)) return { ok: false, status: 401, reason: 'invalid-telegram-secret' };
    let payload;
    try { payload = JSON.parse(bodyStr); } catch { return { ok: false, status: 400, reason: 'invalid-json' }; }
    const cq = payload?.callback_query;
    const actorUserId = String(cq?.from?.id ?? '').trim();
    const data = String(cq?.data ?? '').trim();
    const actionNonce = data.startsWith('as:') ? data.slice(3) : '';
    return { ok: true, actorUserId, actionNonce, callbackQueryId: String(cq?.id ?? '') };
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
    return { ok: true, actorUserId, actionNonce };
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
  const headers = { 'content-type': 'application/json' };
  if (channel.kind === NotificationChannelKind.feishu && secret && channel.config?.use_bearer === true) {
    headers.authorization = `Bearer ${secret}`;
  } else if (channel.kind === NotificationChannelKind.slack && secret && channel.config?.use_bearer === true) {
    headers.authorization = `Bearer ${secret}`;
  }
  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(cardPayload),
    redirect: 'error',
  });
  return { status: res.status, ok: res.ok };
}
