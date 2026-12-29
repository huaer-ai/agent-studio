// Phase C · M7 Mobile Approval Service: WebPush PWA + IM Interactive Cards + Single-Use Nonce CAS (I17, F14).
import { createHash, randomBytes } from 'node:crypto';
import { id, now, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  ApprovalCallbackMode, MOBILE_PWA_PREFIX, NOTIFY_LIMITS,
  NotificationChannelKind, NotificationChannelState, PushSubscriptionState,
  formatChannelRow, formatSubRow, normalizeChannelInput, parseJsonSafe,
} from './constants.mjs';
import {
  buildMinimalPushPayload, generateVapidKeyPair, sendWebPush, validatePushEndpoint,
} from './webpush-crypto.mjs';
import {
  answerTelegramCallback, assessApprovalRisk, formatImCardPayload, sendImCard, sendImTextReply, verifyImCallbackRequest,
} from './im-adapters.mjs';
import { IM_COMMAND_LIMITS, claimDurableReplayKey, executeImCommand, parseImCommand, pruneDurableReplayKeys } from './im-commands.mjs';
import { deliverAssistantEvent } from './notify-assistant-push.mjs';

const hashNonce = raw => createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex');

export class NotifyService {
  #store; #coordinator; #credentials; #getCentralOrigin; #getDesktopClientCount; #fetchImpl; #endpointValidator; #commandHost; #logger;
  #vapid = null;
  #pendingTimers = new Map(); // approval_id -> Set<timer>
  #sentKeys = new Set(); // dedup `${targetId}:${approvalId}`
  #seenCmdIds = new Map(); // dedup `${channelId}:${messageId}` -> expiresAtMs
  #telegramOffset = new Map();
  #pruneTimer = null;
  #pollTimer = null;
  #pollInFlight = false;
  #pollFailStreak = 0;
  #telegramPollIntervalMs = 3000;
  #disposed = false;

  constructor({
    store, coordinator, credentials, getCentralOrigin = () => '', getDesktopClientCount = () => 0,
    fetchImpl = globalThis.fetch, endpointValidator = validatePushEndpoint, commandHost = null, logger = console,
    telegramPollIntervalMs = 3000,
  }) {
    this.#store = store; this.#coordinator = coordinator; this.#credentials = credentials;
    this.#getCentralOrigin = getCentralOrigin; this.#getDesktopClientCount = getDesktopClientCount;
    this.#fetchImpl = fetchImpl; this.#endpointValidator = endpointValidator; this.#commandHost = commandHost; this.#logger = logger;
    this.#telegramPollIntervalMs = Math.max(25, Number(telegramPollIntervalMs) || 3000);
  }

  #evictSentKeys() {
    while (this.#sentKeys.size > 2000) this.#sentKeys.delete(this.#sentKeys.values().next().value);
  }

  #scheduleTelegramPoll(delayMs = this.#telegramPollIntervalMs) {
    if (this.#disposed || this.#pollTimer) return;
    this.#pollTimer = setTimeout(() => { this.#pollTimer = null; void this.#tickTelegramPolling(); }, delayMs);
    this.#pollTimer.unref?.();
  }

  async #tickTelegramPolling() {
    if (this.#disposed || this.#pollInFlight) return;
    this.#pollInFlight = true;
    let hadError = false, activeCount = 0;
    try {
      const rows = this.#store.db.prepare('SELECT principal_id, channel_id, config_json FROM notification_channels WHERE kind=? AND state=?').all(NotificationChannelKind.telegram, NotificationChannelState.enabled);
      for (const row of rows) {
        if (this.#disposed || parseJsonSafe(row.config_json, {})?.telegram_polling !== true) continue;
        activeCount += 1;
        try { await this.pollTelegramUpdatesOnce(row.principal_id, row.channel_id); }
        catch (err) { hadError = true; if (!this.#disposed) this.#logger?.warn?.('telegram polling failed for %s: %s', row.channel_id, err?.message ?? err); }
      }
    } catch (err) { hadError = true; if (!this.#disposed) this.#logger?.warn?.('telegram polling scan failed: %s', err?.message ?? err); }
    finally {
      this.#pollInFlight = false;
      this.#pollFailStreak = hadError ? Math.min(this.#pollFailStreak + 1, 5) : 0;
      const nextDelay = hadError ? Math.min(30_000, this.#telegramPollIntervalMs * (2 ** this.#pollFailStreak)) : (activeCount > 0 ? this.#telegramPollIntervalMs : Math.max(this.#telegramPollIntervalMs, 5000));
      if (!this.#disposed) this.#scheduleTelegramPoll(nextDelay);
    }
  }

  start() {
    if (this.#disposed || this.#pruneTimer) return;
    const runPrune = () => {
      if (this.#disposed) return;
      try { this.pruneExpiredNonces(); } catch (err) { this.#logger?.warn?.('notify pruneExpiredNonces failed: %s', err?.message ?? err); }
      this.#evictSentKeys();
    };
    runPrune();
    this.#pruneTimer = setInterval(runPrune, 3_600_000);
    this.#pruneTimer.unref?.();
    this.#scheduleTelegramPoll(this.#telegramPollIntervalMs);
  }

  dispose() {
    this.#disposed = true;
    if (this.#pruneTimer) { clearInterval(this.#pruneTimer); this.#pruneTimer = null; }
    if (this.#pollTimer) { clearTimeout(this.#pollTimer); this.#pollTimer = null; }
    for (const timers of this.#pendingTimers.values()) for (const t of timers) clearTimeout(t);
    this.#pendingTimers.clear();
  }

  #ensureVapid() {
    if (this.#vapid) return this.#vapid;
    const row = this.#store.db.prepare('SELECT value FROM deployment WHERE key=?').get('notify_vapid_keys');
    if (row?.value) {
      const parsed = parseJsonSafe(row.value, null);
      if (parsed?.publicKeyBase64Url && parsed?.privateKeyJwk) { this.#vapid = parsed; return this.#vapid; }
    }
    const generated = generateVapidKeyPair();
    this.#store.db.prepare('INSERT OR REPLACE INTO deployment VALUES(?,?)').run('notify_vapid_keys', JSON.stringify(generated));
    this.#vapid = generated;
    return this.#vapid;
  }

  getVapidPublicKey() {
    const { publicKeyBase64Url } = this.#ensureVapid();
    const base = String(this.#getCentralOrigin() ?? '').replace(/\/+$/, '');
    return { public_key: publicKeyBase64Url, pwa_url: `${base}${MOBILE_PWA_PREFIX}/` };
  }

  // ---- WebPush Subscriptions (I17, F14)
  async subscribePush(principal, { endpoint, p256dh, auth_secret, label = 'Mobile Device', user_agent = '' }) {
    const cleanEndpoint = await this.#endpointValidator(endpoint);
    const cleanP256 = text(p256dh, 'p256dh', 256), cleanAuth = text(auth_secret, 'auth_secret', 128), cleanLabel = text(label, 'label', 100);
    const count = this.#store.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id=? AND state=?').get(principal, PushSubscriptionState.active).n;
    const existing = this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE principal_id=? AND endpoint=?').get(principal, cleanEndpoint);
    if (!existing || existing.state !== PushSubscriptionState.active) {
      requireThat(count < NOTIFY_LIMITS.maxSubscriptionsPerOwner, 'notify-quota-exceeded', 'maximum active push subscriptions reached');
    }
    const ts = now(), subId = existing?.sub_id ?? id('psub'), ua = String(user_agent ?? '').slice(0, 200);
    if (existing) {
      this.#store.db.prepare('UPDATE push_subscriptions SET label=?, p256dh=?, auth_secret=?, user_agent=?, state=?, last_error=NULL, updated_at=? WHERE sub_id=?')
        .run(cleanLabel, cleanP256, cleanAuth, ua, PushSubscriptionState.active, ts, subId);
    } else {
      this.#store.db.prepare('INSERT INTO push_subscriptions(sub_id,principal_id,label,endpoint,p256dh,auth_secret,user_agent,state,last_ok_at,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?,?)')
        .run(subId, principal, cleanLabel, cleanEndpoint, cleanP256, cleanAuth, ua, PushSubscriptionState.active, ts, ts);
    }
    this.#store.audit(principal, 'notify.push.subscribe', subId, PushSubscriptionState.active, { label: cleanLabel });
    return formatSubRow(this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE sub_id=?').get(subId));
  }

  unsubscribePush(principal, subId) {
    const row = this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE sub_id=? AND principal_id=?').get(subId, principal);
    requireThat(Boolean(row), 'not-found', `push subscription ${subId} not found`);
    this.#store.db.prepare('UPDATE push_subscriptions SET state=?, updated_at=? WHERE sub_id=?').run(PushSubscriptionState.revoked, now(), subId);
    this.#store.audit(principal, 'notify.push.unsubscribe', subId, PushSubscriptionState.revoked, {});
    return { sub_id: subId, revoked: true };
  }

  listPushSubscriptions(principal) {
    return this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE principal_id=? AND state=? ORDER BY created_at DESC').all(principal, PushSubscriptionState.active).map(formatSubRow);
  }

  async testPush(principal, subId) {
    const row = this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE sub_id=? AND principal_id=? AND state=?').get(subId, principal, PushSubscriptionState.active);
    requireThat(Boolean(row), 'not-found', `active push subscription ${subId} not found`);
    return this.#deliverWebPush(row, buildMinimalPushPayload({ type: 'test_notification', workspace_name: 'Agent Studio', host_name: 'central', tool_name: 'test' }));
  }

  async #deliverWebPush(subRow, minimalPayload) {
    if (this.#disposed) return { ok: false, status: 0 };
    const vapid = this.#ensureVapid();
    const res = await sendWebPush({ subscription: subRow, payload: minimalPayload, vapid, fetchImpl: this.#fetchImpl });
    if (this.#disposed) return res;
    const ts = now();
    try {
      if (res.gone) {
        this.#store.db.prepare('UPDATE push_subscriptions SET state=?, last_error=?, updated_at=? WHERE sub_id=?').run(PushSubscriptionState.revoked, `HTTP ${res.status}`, ts, subRow.sub_id);
        this.#store.audit(subRow.principal_id, 'notify.push.revoked', subRow.sub_id, PushSubscriptionState.revoked, { status: res.status });
      } else if (res.ok) {
        this.#store.db.prepare('UPDATE push_subscriptions SET last_ok_at=?, last_error=NULL, updated_at=? WHERE sub_id=?').run(ts, ts, subRow.sub_id);
      } else {
        this.#store.db.prepare('UPDATE push_subscriptions SET last_error=?, updated_at=? WHERE sub_id=?').run(`HTTP ${res.status}`, ts, subRow.sub_id);
      }
    } catch (err) {
      if (!this.#disposed) this.#logger?.warn?.('webpush status update failed: %s', err?.message ?? err);
    }
    return res;
  }

  // ---- IM Notification Channels (manageNotificationChannel)
  #rawChannel(principal, channelId) {
    const row = this.#store.db.prepare('SELECT * FROM notification_channels WHERE channel_id=? AND principal_id=? AND state!=?').get(channelId, principal, NotificationChannelState.removed);
    requireThat(Boolean(row), 'notify-channel-not-found', `notification channel ${channelId} not found`);
    return row;
  }

  createChannel(principal, input) {
    const spec = normalizeChannelInput(input);
    const count = this.#store.db.prepare('SELECT COUNT(*) AS n FROM notification_channels WHERE principal_id=? AND state!=?').get(principal, NotificationChannelState.removed).n;
    requireThat(count < NOTIFY_LIMITS.maxChannelsPerOwner, 'notify-quota-exceeded', 'maximum notification channels reached');
    const channelId = id('nch'), ts = now(), initialState = input.paused === true ? NotificationChannelState.paused : NotificationChannelState.enabled;
    this.#store.db.prepare('INSERT INTO notification_channels(channel_id,principal_id,kind,name,config_json,secret_ref,signing_secret_ref,allowed_user_ids_json,callback_mode,high_risk_require_pwa,push_delay_sec,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(channelId, principal, spec.kind, spec.name, JSON.stringify(spec.config), spec.secret_ref, spec.signing_secret_ref, JSON.stringify(spec.allowed_user_ids), spec.callback_mode, spec.high_risk_require_pwa ? 1 : 0, spec.push_delay_sec, initialState, ts, ts);
    this.#store.audit(principal, 'notify.channel.create', channelId, initialState, { kind: spec.kind, callback_mode: spec.callback_mode });
    return formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin());
  }

  updateChannel(principal, channelId, patch) {
    const prev = formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin());
    const spec = normalizeChannelInput(patch, prev);
    this.#store.db.prepare('UPDATE notification_channels SET kind=?, name=?, config_json=?, secret_ref=?, signing_secret_ref=?, allowed_user_ids_json=?, callback_mode=?, high_risk_require_pwa=?, push_delay_sec=?, updated_at=? WHERE channel_id=? AND principal_id=? AND state!=?')
      .run(spec.kind, spec.name, JSON.stringify(spec.config), spec.secret_ref, spec.signing_secret_ref, JSON.stringify(spec.allowed_user_ids), spec.callback_mode, spec.high_risk_require_pwa ? 1 : 0, spec.push_delay_sec, now(), channelId, principal, NotificationChannelState.removed);
    this.#store.audit(principal, 'notify.channel.update', channelId, prev.state, {});
    return formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin());
  }

  listChannels(principal) { const o = this.#getCentralOrigin(); return this.#store.db.prepare('SELECT * FROM notification_channels WHERE principal_id=? AND state!=? ORDER BY created_at DESC').all(principal, NotificationChannelState.removed).map(r => formatChannelRow(r, o)); }
  pauseChannel(principal, channelId) { this.#rawChannel(principal, channelId); this.#store.db.prepare('UPDATE notification_channels SET state=?, updated_at=? WHERE channel_id=?').run(NotificationChannelState.paused, now(), channelId); this.#store.audit(principal, 'notify.channel.pause', channelId, NotificationChannelState.paused, {}); return formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin()); }
  resumeChannel(principal, channelId) { this.#rawChannel(principal, channelId); this.#store.db.prepare('UPDATE notification_channels SET state=?, updated_at=? WHERE channel_id=?').run(NotificationChannelState.enabled, now(), channelId); this.#store.audit(principal, 'notify.channel.resume', channelId, NotificationChannelState.enabled, {}); return formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin()); }
  removeChannel(principal, channelId) { this.#rawChannel(principal, channelId); this.#store.db.prepare('UPDATE notification_channels SET state=?, updated_at=? WHERE channel_id=?').run(NotificationChannelState.removed, now(), channelId); this.#store.audit(principal, 'notify.channel.remove', channelId, NotificationChannelState.removed, {}); return { channel_id: channelId, removed: true }; }

  async #resolveSecret(ref) {
    if (!ref) return null;
    const provider = typeof this.#credentials === 'function' ? this.#credentials() : this.#credentials;
    if (!provider) return null;
    try { const r = await provider.resolve(ref); return typeof r === 'string' ? r : (typeof r?.value === 'string' ? r.value : null); }
    catch { return null; }
  }

  #mintApprovalNonces({ channelId, principal, runId, approvalId, payloadSha256, allowEnabled = true, ttlSec = NOTIFY_LIMITS.defaultNonceTtlSec }) {
    const allow = allowEnabled ? randomBytes(16).toString('hex') : null, deny = randomBytes(16).toString('hex'), ts = now();
    const expiresAt = new Date(Date.now() + Math.min(ttlSec, NOTIFY_LIMITS.maxNonceTtlSec) * 1000).toISOString();
    const stmt = this.#store.db.prepare('INSERT INTO approval_nonces(nonce_hash,channel_id,principal_id,run_id,approval_id,decision,payload_sha256,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,?)');
    this.#store.transaction(() => {
      if (allow) stmt.run(hashNonce(allow), channelId, principal, runId, approvalId, 'allow', payloadSha256, expiresAt, ts);
      stmt.run(hashNonce(deny), channelId, principal, runId, approvalId, 'deny', payloadSha256, expiresAt, ts);
    });
    return { allow, deny, expiresAt };
  }

  /** Cancel any pending grace-window push timers when an approval is resolved on desktop (M7-D4). */
  cancelPendingApproval(approvalId) {
    const key = String(approvalId ?? '');
    const timers = this.#pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this.#pendingTimers.delete(key);
  }

  /** Dispatch mobile WebPush + IM notifications with dedup, #162 risk check, and desktop grace delay (M7-D4, I17). */
  async notifyApproval(principal, event, { bypassDelay = false } = {}) {
    if (this.#disposed) return { webpush: 0, im: 0 };
    const approvalId = String(event.approval_id ?? id('ev'));
    const minimal = buildMinimalPushPayload({ ...event, approval_id: approvalId });
    const base = String(this.#getCentralOrigin() ?? '').replace(/\/+$/, '');
    const pwaUrl = base ? `${base}${minimal.path}` : '';
    const risk = assessApprovalRisk({ command: event.command, toolName: event.tool_name, previewTruncated: event.preview_truncated, filePaths: event.file_paths });
    const payloadSha256 = createHash('sha256').update(String(event.command ?? event.summary ?? '')).digest('hex');

    const subs = this.#store.db.prepare('SELECT * FROM push_subscriptions WHERE principal_id=? AND state=?').all(principal, PushSubscriptionState.active);
    const channels = this.#store.db.prepare('SELECT * FROM notification_channels WHERE principal_id=? AND state=?').all(principal, NotificationChannelState.enabled).map(r => formatChannelRow(r, base));
    const desktopActive = !bypassDelay && this.#getDesktopClientCount() > 0;

    const schedule = (delaySec, fn) => {
      if (!desktopActive || delaySec <= 0) {
        return Promise.resolve().then(fn).catch(err => { this.#logger?.warn?.('notify delivery failed: %s', err?.message ?? err); return { ok: false }; });
      }
      return new Promise(resolve => {
        const timer = setTimeout(async () => {
          const set = this.#pendingTimers.get(approvalId);
          if (set) { set.delete(timer); if (set.size === 0) this.#pendingTimers.delete(approvalId); }
          if (this.#disposed) { resolve({ ok: false, skipped: 'disposed' }); return; }
          try { resolve(await fn()); }
          catch (err) { if (!this.#disposed) this.#logger?.warn?.('delayed notify delivery failed: %s', err?.message ?? err); resolve({ ok: false }); }
        }, delaySec * 1000);
        timer.unref?.();
        if (!this.#pendingTimers.has(approvalId)) this.#pendingTimers.set(approvalId, new Set());
        this.#pendingTimers.get(approvalId).add(timer);
      });
    };

    const promises = [];
    for (const sub of subs) {
      const dedupKey = `${sub.sub_id}:${approvalId}`;
      if (this.#sentKeys.has(dedupKey)) continue;
      this.#sentKeys.add(dedupKey);
      promises.push(schedule(NOTIFY_LIMITS.defaultPushDelaySec, () => this.#deliverWebPush(sub, minimal).catch(err => {
        this.#logger?.warn?.('webpush delivery failed for %s: %s', sub.sub_id, err?.message ?? err);
        return { ok: false };
      })));
    }
    for (const ch of channels) {
      const dedupKey = `${ch.channel_id}:${approvalId}`;
      if (this.#sentKeys.has(dedupKey)) continue;
      this.#sentKeys.add(dedupKey);
      promises.push(schedule(ch.push_delay_sec, async () => {
        if (this.#disposed) return { ok: false, skipped: 'disposed' };
        const secret = await this.#resolveSecret(ch.secret_ref);
        if (this.#disposed) return { ok: false, skipped: 'disposed' };
        const allowEnabled = !(risk.highRisk && ch.high_risk_require_pwa !== false);
        const nonces = (ch.callback_mode === ApprovalCallbackMode.interactiveCallback && event.run_id && event.approval_id)
          ? this.#mintApprovalNonces({ channelId: ch.channel_id, principal, runId: event.run_id, approvalId: event.approval_id, payloadSha256, allowEnabled })
          : null;
        const cardPayload = formatImCardPayload({ channel: ch, event, pwaUrl, nonces, risk, secrets: secret ? [secret] : [] });
        return sendImCard({ channel: ch, secret: secret ?? '', cardPayload, fetchImpl: this.#fetchImpl }).catch(err => {
          this.#logger?.warn?.('im card delivery failed for %s: %s', ch.channel_id, err?.message ?? err);
          return { ok: false };
        });
      }));
    }
    this.#evictSentKeys();
    if (desktopActive && !bypassDelay) return { scheduled: promises.length };
    const results = await Promise.all(promises);
    return { delivered: results.filter(r => r?.ok).length, total: results.length };
  }

  /** Dispatch an I17-redacted Layer 1 Assistant notification (urgent triage, overnight checkpoint, morning digest). */
  async notifyAssistantEvent(principal, event) {
    if (this.#disposed) return { delivered: 0, total: 0 };
    return deliverAssistantEvent({
      store: this.#store, principal, event, getCentralOrigin: this.#getCentralOrigin, formatChannelRow,
      resolveSecret: ref => this.#resolveSecret(ref), deliverWebPush: (sub, payload) => this.#deliverWebPush(sub, payload),
      sentKeys: this.#sentKeys, evictSentKeys: () => this.#evictSentKeys(), fetchImpl: this.#fetchImpl, logger: this.#logger,
    });
  }

  /** Test an IM notification channel by sending a harmless Mode 7A test card. */
  async testChannel(principal, channelId) {
    const ch = formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin());
    const secret = await this.#resolveSecret(ch.secret_ref);
    const base = String(this.#getCentralOrigin() ?? '').replace(/\/+$/, '');
    const cardPayload = formatImCardPayload({
      channel: { ...ch, callback_mode: ApprovalCallbackMode.pwaLinkOnly },
      event: { workspace_name: 'Agent Studio', host_name: 'central', tool_name: 'test', summary: 'Mobile approval channel test notification.' },
      pwaUrl: base ? `${base}${MOBILE_PWA_PREFIX}/` : '',
      secrets: secret ? [secret] : [],
    });
    return sendImCard({ channel: ch, secret: secret ?? '', cardPayload, fetchImpl: this.#fetchImpl });
  }

  /** Atomically consume a single-use approval nonce and delegate to coordinator.controlAgentRun (I11, I17, F14). */
  async #consumeNonceAndApprove({ channel, actorUserId, actionNonce }) {
    if (!actorUserId || !channel.allowed_user_ids.includes(actorUserId)) {
      this.#store.audit(channel.principal_id, 'im.callback.denied', channel.channel_id, 'denied', { reason: 'operator-not-allowed', actor_user_id: actorUserId || 'empty' });
      return { status: 403, body: { ok: false, error: 'forbidden', reason: 'operator-not-allowed' } };
    }
    const nHash = hashNonce(actionNonce);
    const consumed = this.#store.transaction(() => {
      const ts = now();
      const row = this.#store.db.prepare('SELECT * FROM approval_nonces WHERE nonce_hash=? AND channel_id=?').get(nHash, channel.channel_id);
      if (!row || row.used_at !== null || row.expires_at <= ts) return null;
      const res = this.#store.db.prepare('UPDATE approval_nonces SET used_at=? WHERE nonce_hash=? AND channel_id=? AND used_at IS NULL AND expires_at > ?').run(ts, nHash, channel.channel_id, ts);
      if ((res?.changes ?? 0) !== 1) return null;
      // Invalidate sibling unused buttons for the same (run_id, approval_id) atomically!
      this.#store.db.prepare('UPDATE approval_nonces SET used_at=? WHERE run_id=? AND approval_id=? AND used_at IS NULL').run(ts, row.run_id, row.approval_id);
      return row;
    });
    if (!consumed) {
      this.#store.audit(channel.principal_id, 'im.callback.denied', channel.channel_id, 'rejected', { reason: 'nonce-expired-or-replayed', actor_user_id: actorUserId });
      return { status: 410, body: { ok: false, error: 'nonce-expired-or-replayed' } };
    }
    const opId = `im:${nHash.slice(0, 16)}`;
    let ctrlRes;
    try {
      ctrlRes = await this.#coordinator.controlAgentRun(channel.principal_id, {
        op_id: opId, run_id: consumed.run_id, command: 'approve',
        approval_id: consumed.approval_id, decision: consumed.decision, reason: `mobile-im:${channel.kind}:${actorUserId}`,
      });
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'approval-dispatch-failed';
      const status = (code === 'run-not-found' || code === 'approval-not-found') ? 410
        : ((code === 'invalid-state' || code === 'run-not-running' || code === 'environment-unavailable' || code === 'daemon-offline') ? 409 : 502);
      this.cancelPendingApproval(consumed.approval_id);
      this.#store.audit(channel.principal_id, 'im.callback.failed', consumed.run_id, code, { channel_id: channel.channel_id, approval_id: consumed.approval_id, actor_user_id: actorUserId });
      return { status, body: { ok: false, error: code, message: String(err?.message ?? code).slice(0, 200) } };
    }
    this.cancelPendingApproval(consumed.approval_id);
    this.#store.audit(channel.principal_id, 'im.callback.approved', consumed.run_id, consumed.decision, {
      channel_id: channel.channel_id, approval_id: consumed.approval_id, actor_user_id: actorUserId, op_id: opId,
    });
    return { status: 200, body: { ok: true, decision: consumed.decision, approval_id: consumed.approval_id, applied: ctrlRes?.applied !== false } };
  }

  #claimReplay(scope, channelId, rawKey, ttlMs, nowMs) {
    return claimDurableReplayKey({ store: this.#store, cache: this.#seenCmdIds, scope, channelId, rawKey, ttlMs, nowMs, logger: this.#logger });
  }

  async #handleImCommand({ channel, actorUserId, messageText, messageId = '', chatId = '', isBotMessage = false, signingSecret = '', nowMs = Date.now() }) {
    if (isBotMessage) return { status: 200, body: { ok: true, ignored: 'bot-message' } };
    if (channel.config?.commands_enabled !== true) {
      this.#store.audit(channel.principal_id, 'im.command.denied', channel.channel_id, 'denied', { reason: 'commands-disabled', actor_user_id: actorUserId || 'empty' });
      return { status: 403, body: { ok: false, error: 'forbidden', reason: 'commands-disabled' } };
    }
    const parsed = parseImCommand(messageText);
    if (!parsed) return { status: 200, body: { ok: true, ignored: 'not-a-command' } };
    if (!actorUserId || !channel.allowed_user_ids.includes(actorUserId)) {
      this.#store.audit(channel.principal_id, 'im.command.denied', channel.channel_id, 'denied', { reason: 'operator-not-allowed', actor_user_id: actorUserId || 'empty', command: parsed.command });
      return { status: 403, body: { ok: false, error: 'forbidden', reason: 'operator-not-allowed' } };
    }
    if (messageId && !this.#claimReplay('cmd', channel.channel_id, messageId, IM_COMMAND_LIMITS.dedupTtlMs, nowMs)) {
      return { status: 200, body: { ok: true, deduplicated: true, command: parsed.command } };
    }
    const secret = await this.#resolveSecret(channel.secret_ref);
    const res = await executeImCommand({
      parsed, channel, actorUserId, messageId, chatId, commandHost: this.#commandHost, secrets: [secret, signingSecret].filter(Boolean),
    });
    this.#store.audit(channel.principal_id, `im.command.${res.command}`, res.run_id ?? channel.channel_id, res.auditOutcome, {
      channel_id: channel.channel_id, actor_user_id: actorUserId, message_id: messageId || null, ...(res.op_id ? { op_id: res.op_id } : {}),
    });
    if (res.reply && channel.config?.reply_via_webhook !== false && (channel.kind === NotificationChannelKind.telegram ? Boolean(secret) : Boolean(channel.config?.webhook_url))) {
      await sendImTextReply({ channel, secret: secret ?? '', text: res.reply, chatId, fetchImpl: this.#fetchImpl }).catch(err => {
        this.#logger?.warn?.('im command reply delivery failed for %s: %s', channel.channel_id, err?.message ?? err);
      });
    }
    return {
      status: res.status,
      body: { ok: res.ok, command: res.command, reply: res.reply, ...(res.run_id ? { run_id: res.run_id } : {}), ...(res.op_id ? { op_id: res.op_id } : {}) },
    };
  }

  /** Handle Mode 7B signed IM interactive callback & M7.2 commands (`POST /agent-studio/im-callback/:channel_id`; I17, F14). */
  async handleImCallback({ channelId, headers, rawBody, nowMs = Date.now() }) {
    const row = this.#store.db.prepare('SELECT * FROM notification_channels WHERE channel_id=? AND state=? AND callback_mode=?').get(
      channelId, NotificationChannelState.enabled, ApprovalCallbackMode.interactiveCallback,
    );
    if (!row) {
      this.#store.audit(this.#store.principal, 'im.callback.denied', String(channelId).slice(0, 80), 'denied', { reason: 'channel-unavailable' });
      return { status: 401, body: { ok: false, error: 'unauthorized' } };
    }
    const channel = formatChannelRow(row, this.#getCentralOrigin());
    const signingSecret = await this.#resolveSecret(channel.signing_secret_ref);
    const verified = verifyImCallbackRequest({ kind: channel.kind, signingSecret, headers, rawBody, nowMs });
    if (!verified.ok) {
      this.#store.audit(channel.principal_id, 'im.callback.denied', channel.channel_id, 'denied', { reason: verified.reason });
      return { status: verified.status ?? 401, body: { ok: false, error: 'unauthorized', reason: verified.reason } };
    }
    if (verified.challenge) return { status: 200, body: { challenge: verified.challenge } };
    if (!verified.actionNonce && (verified.messageText || verified.isBotMessage)) {
      if (channel.kind === NotificationChannelKind.telegram && verified.updateId !== undefined) {
        const minNext = this.#telegramOffset.get(channel.channel_id) ?? 0;
        if (verified.updateId < minNext || !this.#claimReplay('tg_upd', channel.channel_id, String(verified.updateId), IM_COMMAND_LIMITS.dedupTtlMs, nowMs)) {
          return { status: 200, body: { ok: true, deduplicated: true } };
        }
        this.#telegramOffset.set(channel.channel_id, verified.updateId + 1);
      }
      if (!verified.messageId && verified.replayNonce && !this.#claimReplay('feishu_nonce', channel.channel_id, verified.replayNonce, NOTIFY_LIMITS.callbackSkewSec * 2 * 1000, nowMs)) {
        this.#store.audit(channel.principal_id, 'im.callback.denied', channel.channel_id, 'denied', { reason: 'replay-nonce-reused' });
        return { status: 401, body: { ok: false, error: 'unauthorized', reason: 'replay-nonce-reused' } };
      }
      return this.#handleImCommand({ channel, actorUserId: verified.actorUserId, messageText: verified.messageText, messageId: verified.messageId, chatId: verified.chatId, isBotMessage: verified.isBotMessage, signingSecret, nowMs });
    }
    const res = await this.#consumeNonceAndApprove({ channel, actorUserId: verified.actorUserId, actionNonce: verified.actionNonce });
    if (channel.kind === NotificationChannelKind.telegram && verified.callbackQueryId) {
      await answerTelegramCallback({ secret: await this.#resolveSecret(channel.secret_ref), callbackQueryId: verified.callbackQueryId, res, fetchImpl: this.#fetchImpl, logger: this.#logger });
    }
    return res;
  }

  /** Optional NAT-friendly outbound Telegram Long-Polling (`getUpdates`) handler (M7-D3, M7.2). */
  async pollTelegramUpdatesOnce(principal, channelId) {
    const ch = formatChannelRow(this.#rawChannel(principal, channelId), this.#getCentralOrigin());
    requireThat(ch.state === NotificationChannelState.enabled, 'invalid-state', 'notification channel is not enabled');
    requireThat(ch.kind === NotificationChannelKind.telegram && ch.config?.telegram_polling === true, 'invalid-input', 'telegram_polling is not enabled on this channel');
    const secret = await this.#resolveSecret(ch.secret_ref);
    requireThat(Boolean(secret), 'credential-not-configured', 'telegram bot token not configured');
    const offset = this.#telegramOffset.get(channelId) ?? 0;
    const res = await this.#fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(secret)}/getUpdates?timeout=0&offset=${offset}`, { method: 'GET', redirect: 'error' });
    if (!res.ok) return { processed: 0, status: res.status };
    const data = await res.json();
    const updates = Array.isArray(data?.result) ? data.result : [];
    let processed = 0;
    for (const upd of updates) {
      if (Number.isInteger(upd.update_id) && upd.update_id >= offset) this.#telegramOffset.set(channelId, upd.update_id + 1);
      const cq = upd?.callback_query;
      if (cq && typeof cq.data === 'string' && cq.data.startsWith('as:') && ch.callback_mode === ApprovalCallbackMode.interactiveCallback) {
        const outcome = await this.#consumeNonceAndApprove({ channel: ch, actorUserId: String(cq.from?.id ?? ''), actionNonce: cq.data.slice(3) });
        if (cq.id) await answerTelegramCallback({ secret, callbackQueryId: cq.id, res: outcome, fetchImpl: this.#fetchImpl, logger: this.#logger });
        processed += 1;
      } else if (upd?.message?.text && ch.config?.commands_enabled === true) {
        await this.#handleImCommand({
          channel: ch, actorUserId: String(upd.message.from?.id ?? ''), messageText: upd.message.text,
          messageId: String(upd.message.message_id ?? upd.update_id ?? ''), chatId: String(upd.message.chat?.id ?? ''), isBotMessage: upd.message.from?.is_bot === true,
        });
        processed += 1;
      }
    }
    return { processed };
  }

  pruneExpiredNonces(hours = NOTIFY_LIMITS.nonceRetentionHours, nowMs = Date.now()) {
    const retentionHours = Number.isFinite(hours) && hours > 0 ? hours : NOTIFY_LIMITS.nonceRetentionHours;
    const cutoff = new Date(nowMs - retentionHours * 3_600_000).toISOString();
    const deleted = this.#store.db.prepare('DELETE FROM approval_nonces WHERE created_at < ?').run(cutoff).changes;
    pruneDurableReplayKeys(this.#store, nowMs, this.#logger);
    return deleted;
  }
}
