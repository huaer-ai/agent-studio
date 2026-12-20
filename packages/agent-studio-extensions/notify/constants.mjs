// Phase C · M7 Mobile Approval (WebPush PWA & IM Interactive Cards) constants, enums & input normalizers (I17, F14).
import net from 'node:net';
import { StudioError, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { credentialRef } from '../../dsh-agent-studio/ext-sdk.mjs';

export const NotificationChannelKind = Object.freeze({
  feishu: 'feishu',
  slack: 'slack',
  telegram: 'telegram',
  dingtalk: 'dingtalk',
  webhookNotify: 'webhook_notify',
});

export const ApprovalCallbackMode = Object.freeze({
  pwaLinkOnly: 'pwa_link_only',
  interactiveCallback: 'interactive_callback',
});

export const PushSubscriptionState = Object.freeze({
  active: 'active',
  revoked: 'revoked',
});

export const NotificationChannelState = Object.freeze({
  enabled: 'enabled',
  paused: 'paused',
  removed: 'removed',
});

export const NOTIFY_LIMITS = Object.freeze({
  defaultPushDelaySec: 10,
  maxPushDelaySec: 120,
  defaultNonceTtlSec: 600,
  maxNonceTtlSec: 1800,
  nonceRetentionHours: 24,
  maxSubscriptionsPerOwner: 16,
  maxChannelsPerOwner: 12,
  maxPushPayloadBytes: 1024,
  maxImSummaryChars: 240,
  maxCallbackBodyBytes: 128 * 1024,
  callbackReadTimeoutMs: 10_000,
  callbackSkewSec: 300,
  maxDeliveryRetries: 2,
});

export const MOBILE_PWA_PREFIX = '/agent-studio-mobile';
export const IM_CALLBACK_PREFIX = '/agent-studio/im-callback';

const VALID_KINDS = new Set(Object.values(NotificationChannelKind));
const VALID_MODES = new Set(Object.values(ApprovalCallbackMode));

export function parseJsonSafe(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function formatChannelRow(row, centralOrigin = '') {
  if (!row) return null;
  const base = centralOrigin ? String(centralOrigin).replace(/\/+$/, '') : '';
  return {
    channel_id: row.channel_id,
    principal_id: row.principal_id,
    kind: row.kind,
    name: row.name,
    config: parseJsonSafe(row.config_json, {}),
    secret_ref: row.secret_ref ?? null,
    signing_secret_ref: row.signing_secret_ref ?? null,
    allowed_user_ids: parseJsonSafe(row.allowed_user_ids_json, []),
    callback_mode: row.callback_mode,
    ...(row.callback_mode === ApprovalCallbackMode.interactiveCallback ? { callback_url: `${base}${IM_CALLBACK_PREFIX}/${row.channel_id}` } : {}),
    high_risk_require_pwa: Boolean(row.high_risk_require_pwa),
    push_delay_sec: row.push_delay_sec ?? NOTIFY_LIMITS.defaultPushDelaySec,
    state: row.state,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function formatSubRow(row) {
  if (!row) return null;
  return {
    sub_id: row.sub_id,
    principal_id: row.principal_id,
    label: row.label,
    endpoint: row.endpoint,
    user_agent: row.user_agent ?? null,
    state: row.state,
    last_ok_at: row.last_ok_at ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function normalizeChannelInput(input, existing = null) {
  const kind = input.kind !== undefined ? text(input.kind, 'kind', 32) : existing?.kind;
  requireThat(VALID_KINDS.has(kind), 'invalid-input', 'kind');
  const name = input.name !== undefined ? text(input.name, 'name', 100) : existing?.name;
  requireThat(Boolean(name), 'missing-field', 'name');
  const config = input.config !== undefined ? input.config : (existing?.config ?? {});
  requireThat(config && typeof config === 'object' && !Array.isArray(config), 'invalid-input', 'config');
  if (config.webhook_url !== undefined && config.webhook_url !== '') {
    let u;
    try { u = new URL(String(config.webhook_url)); } catch { throw new StudioError('invalid-input', 'config.webhook_url'); }
    requireThat(u.protocol === 'https:', 'notify-endpoint-forbidden', 'IM webhook_url must use https://');
    requireThat(!u.username && !u.password, 'notify-endpoint-forbidden', 'IM webhook_url must not contain embedded credentials');
    requireThat(!u.port || u.port === '443', 'notify-endpoint-forbidden', 'IM webhook_url must use standard port 443');
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    requireThat(Boolean(host) && host !== 'localhost' && !host.endsWith('.local') && !host.endsWith('.internal'), 'notify-endpoint-forbidden', 'private/local IM webhook_url forbidden');
    if (net.isIP(host)) {
      const m = /^(\d+)\.(\d+)\./.exec(host);
      const priv4 = m && ([0, 10, 127].includes(+m[1]) || (+m[1] === 169 && +m[2] === 254) || (+m[1] === 172 && +m[2] >= 16 && +m[2] <= 31) || (+m[1] === 192 && +m[2] === 168) || (+m[1] === 100 && +m[2] >= 64 && +m[2] <= 127) || +m[1] >= 224);
      const priv6 = net.isIPv6(host) && (/^(::|::1|fc|fd|fe80:|ff)/i.test(host) || host.toLowerCase().startsWith('::ffff:'));
      requireThat(!priv4 && !priv6, 'notify-endpoint-forbidden', `forbidden private/loopback IP in IM webhook_url: ${host}`);
    }
  }
  if (kind === NotificationChannelKind.dingtalk && config.commands_enabled === true) {
    throw new StudioError('invalid-input', 'DingTalk webhooks do not sign request bodies; commands_enabled is forbidden on DingTalk');
  }
  const secretRef = input.secret_ref !== undefined ? (input.secret_ref ? credentialRef(input.secret_ref) : null) : (existing?.secret_ref ?? null);
  const signingRef = input.signing_secret_ref !== undefined ? (input.signing_secret_ref ? credentialRef(input.signing_secret_ref) : null) : (existing?.signing_secret_ref ?? null);
  const callbackMode = input.callback_mode !== undefined ? text(input.callback_mode, 'callback_mode', 32) : (existing?.callback_mode ?? ApprovalCallbackMode.pwaLinkOnly);
  requireThat(VALID_MODES.has(callbackMode), 'invalid-input', 'callback_mode');
  const rawUsers = input.allowed_user_ids !== undefined ? input.allowed_user_ids : (existing?.allowed_user_ids ?? []);
  requireThat(Array.isArray(rawUsers) && rawUsers.length <= 50, 'invalid-input', 'allowed_user_ids');
  const allowedUserIds = [...new Set(rawUsers.map(u => text(String(u), 'allowed_user_ids', 128)))];
  if (callbackMode === ApprovalCallbackMode.interactiveCallback) {
    requireThat(allowedUserIds.length > 0, 'invalid-input', 'allowed_user_ids must be non-empty for interactive_callback (I17)');
    if (kind !== NotificationChannelKind.telegram || config.telegram_polling !== true) {
      requireThat(Boolean(signingRef), 'missing-field', 'signing_secret_ref required for interactive_callback');
    }
  }
  const highRiskRequirePwa = input.high_risk_require_pwa !== undefined ? input.high_risk_require_pwa !== false : (existing?.high_risk_require_pwa ?? true);
  const pushDelaySec = input.push_delay_sec !== undefined ? Number(input.push_delay_sec) : (existing?.push_delay_sec ?? NOTIFY_LIMITS.defaultPushDelaySec);
  requireThat(Number.isInteger(pushDelaySec) && pushDelaySec >= 0 && pushDelaySec <= NOTIFY_LIMITS.maxPushDelaySec, 'invalid-input', 'push_delay_sec');
  return { kind, name, config, secret_ref: secretRef, signing_secret_ref: signingRef, allowed_user_ids: allowedUserIds, callback_mode: callbackMode, high_risk_require_pwa: highRiskRequirePwa, push_delay_sec: pushDelaySec };
}
