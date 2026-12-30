// v2.2 Multi-Account Subscription Pool & Automatic 429 Cooldown / Failover for Claude Code, Codex & Antigravity.
// Full OAuth/session credentials live strictly in Central CredentialStore under `subCredRef(backend, slot_id)` (I1/I2/I10);
// SQLite `deployment` KV persists ONLY non-secret slot labels, active pointer, and cooldown timestamps.
import { StudioError, requireThat, text } from '../store.mjs';
import { sanitizeInstance } from './code-agents-auth.mjs';
import { SUB_AUTH_BACKENDS } from './subscription-auth-parse.mjs';

const POOL_KV_PREFIX = 'sub_pool:';
const DEFAULT_COOLDOWN_SEC = 15 * 60;
const MIN_COOLDOWN_SEC = 60;
const MAX_COOLDOWN_SEC = 24 * 3600;
const MAX_SLOTS_PER_BACKEND = 12;

export const RATE_LIMIT_RE = /(?:^|\b)(?:429|http\s*429|rate[_\s-]?limit|too many requests|quota exceeded|usage limit|credit balance|overloaded[_\s-]?error|resource[_\s-]?exhausted|capacity reached|limit reached)/i;

export function isRateLimitError(rawText) {
  return RATE_LIMIT_RE.test(String(rawText ?? ''));
}

function poolKey(backend) {
  return `${POOL_KV_PREFIX}${backend}`;
}

function assertBackend(backend) {
  requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported subscription pool backend: ${backend}`);
}

export class SubscriptionPoolService {
  constructor({ store, subAuthHub, nowSecFn = () => Math.floor(Date.now() / 1000), onPoolChanged = () => {} } = {}) {
    this.store = store;
    this.subAuthHub = subAuthHub;
    this.nowSec = nowSecFn;
    this.onPoolChanged = onPoolChanged;
    this.autoFailoverHandledRuns = new Set();
    this.runSlots = new Map(); // run_id -> { backend, slot_id }
  }

  recordRunSlot(runId, backend, slotId) {
    if (!runId || !SUB_AUTH_BACKENDS.includes(backend) || !slotId) return;
    this.runSlots.set(runId, { backend, slot_id: sanitizeInstance(slotId) });
    if (this.runSlots.size > 500) {
      const oldest = this.runSlots.keys().next().value;
      if (oldest) this.runSlots.delete(oldest);
    }
  }

  #readManifest(backend) {
    assertBackend(backend);
    const empty = { backend, active_slot: 'default', failover_count: 0, last_failover: null, slots: [] };
    if (!this.store?.db) return empty;
    try {
      const row = this.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(poolKey(backend));
      if (!row?.value) return empty;
      const parsed = JSON.parse(row.value);
      if (!parsed || typeof parsed !== 'object') return empty;
      const slots = Array.isArray(parsed.slots)
        ? parsed.slots.filter(s => s && typeof s.slot_id === 'string').map(s => ({
            slot_id: sanitizeInstance(s.slot_id),
            label: String(s.label ?? s.slot_id).slice(0, 64),
            cooldown_until: Number.isFinite(Number(s.cooldown_until)) ? Math.floor(Number(s.cooldown_until)) : 0,
            cooldown_reason: String(s.cooldown_reason ?? '').slice(0, 200),
            added_at: typeof s.added_at === 'string' ? s.added_at : new Date().toISOString(),
          }))
        : [];
      return {
        backend,
        active_slot: typeof parsed.active_slot === 'string' && parsed.active_slot ? sanitizeInstance(parsed.active_slot) : 'default',
        failover_count: Number.isFinite(Number(parsed.failover_count)) ? Math.max(0, Math.floor(Number(parsed.failover_count))) : 0,
        last_failover: parsed.last_failover && typeof parsed.last_failover === 'object' ? parsed.last_failover : null,
        slots,
      };
    } catch (err) {
      console.warn('agent-studio: sub-pool manifest parse fallback:', err?.message ?? err);
      return empty;
    }
  }

  #writeManifest(backend, manifest) {
    if (!this.store?.db) return;
    this.store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(poolKey(backend), JSON.stringify(manifest));
  }

  #effectiveSlots(backend, manifest) {
    const slots = manifest.slots.map(s => ({ ...s }));
    const hasDefault = slots.some(s => s.slot_id === 'default');
    if (!hasDefault && this.subAuthHub?.hasClusterAuth?.(backend, 'default')) {
      const meta = this.subAuthHub.getMeta(backend, 'default');
      slots.unshift({
        slot_id: 'default',
        label: meta?.email || 'Default',
        cooldown_until: 0,
        cooldown_reason: '',
        added_at: meta?.updated_at || new Date().toISOString(),
      });
    }
    return slots;
  }

  getActiveSlotId(backend) {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return 'default';
    const manifest = this.#readManifest(backend);
    const active = manifest.active_slot || 'default';
    if (this.subAuthHub?.hasClusterAuth?.(backend, active)) return active;
    const slots = this.#effectiveSlots(backend, manifest);
    const firstAuth = slots.find(s => this.subAuthHub?.hasClusterAuth?.(backend, s.slot_id));
    return firstAuth?.slot_id ?? 'default';
  }

  listSlotIds(backend) {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return ['default'];
    const manifest = this.#readManifest(backend);
    const ids = new Set(['default', manifest.active_slot, ...manifest.slots.map(s => s.slot_id)]);
    return [...ids].filter(Boolean);
  }

  describeBackend(backend) {
    assertBackend(backend);
    const now = this.nowSec();
    const manifest = this.#readManifest(backend);
    const activeSlot = this.getActiveSlotId(backend);
    const slots = this.#effectiveSlots(backend, manifest).map(s => {
      const meta = this.subAuthHub?.getMeta?.(backend, s.slot_id) ?? null;
      const hasAuth = Boolean(meta || this.subAuthHub?.hasClusterAuth?.(backend, s.slot_id));
      const cooldownRem = s.cooldown_until > now ? (s.cooldown_until - now) : 0;
      const expired = Boolean(meta?.expired && (!meta?.has_refresh || meta?.last_refresh_error));
      const status = !hasAuth ? 'empty'
        : cooldownRem > 0 ? 'cooldown'
        : expired ? 'expired'
        : s.slot_id === activeSlot ? 'active'
        : 'ready';
      return {
        slot_id: s.slot_id,
        label: s.label || meta?.email || s.slot_id,
        email: meta?.email ?? '',
        account_id: meta?.account_id ?? '',
        active: s.slot_id === activeSlot,
        has_auth: hasAuth,
        status,
        cooldown_until: cooldownRem > 0 ? s.cooldown_until : 0,
        cooldown_remaining_sec: cooldownRem,
        cooldown_reason: cooldownRem > 0 ? s.cooldown_reason : '',
        ttl_sec: meta?.ttl_sec ?? null,
        expired: Boolean(meta?.expired),
        has_refresh: Boolean(meta?.has_refresh),
        ...(meta?.last_refresh_error ? { last_refresh_error: meta.last_refresh_error } : {}),
        origin_proxy_hint: meta?.origin_proxy_hint ?? '',
        last_used_at: meta?.last_used_at ?? 0,
        added_at: s.added_at,
      };
    });
    return {
      backend,
      active_slot: activeSlot,
      total_slots: slots.length,
      ready_slots: slots.filter(s => s.status === 'active' || s.status === 'ready').length,
      cooldown_slots: slots.filter(s => s.status === 'cooldown').length,
      failover_count: manifest.failover_count,
      last_failover: manifest.last_failover,
      slots,
    };
  }

  listAll() {
    const out = {};
    for (const backend of SUB_AUTH_BACKENDS) out[backend] = this.describeBackend(backend);
    return out;
  }

  /** Save or snapshot a subscription account into a named pool slot (from host login or an existing slot). */
  async saveSlot(principal, input) {
    const backend = text(input.backend, 'backend', 32);
    assertBackend(backend);
    requireThat(Boolean(this.subAuthHub), 'sub-auth-hub-unavailable', 'central subscription auth hub is not mounted');
    const manifest = this.#readManifest(backend);
    const existingSlots = this.#effectiveSlots(backend, manifest);

    const rawLabel = input.label ? text(input.label, 'label', 64).trim() : '';
    let slotId = input.slot_id ? sanitizeInstance(input.slot_id) : '';
    if (!slotId) {
      const slug = rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
      slotId = slug && /^[a-z0-9]/.test(slug) ? sanitizeInstance(slug) : `acct-${existingSlots.length + 1}`;
      if (existingSlots.some(s => s.slot_id === slotId)) {
        slotId = sanitizeInstance(`${slotId.slice(0, 24)}-${existingSlots.length + 1}`);
      }
    }
    const alreadyExists = existingSlots.some(s => s.slot_id === slotId);
    requireThat(alreadyExists || existingSlots.length < MAX_SLOTS_PER_BACKEND, 'pool-limit-reached', `maximum ${MAX_SLOTS_PER_BACKEND} account slots per backend`);

    if (input.host_id) {
      await this.subAuthHub.adoptFromHost(principal, text(input.host_id, 'host_id'), backend, slotId, { deleteManagedHostCopy: false });
    } else if (input.raw_json) {
      await this.subAuthHub.storeFromRawJson(backend, slotId, input.raw_json, {
        originProxyHint: input.origin_proxy_hint ? text(input.origin_proxy_hint, 'origin_proxy_hint', 120) : '',
      });
    } else {
      const srcInst = input.source_instance ? sanitizeInstance(input.source_instance) : this.getActiveSlotId(backend);
      if (srcInst !== slotId) {
        await this.subAuthHub.copyInstanceRecord(backend, srcInst, slotId);
      } else {
        requireThat(this.subAuthHub.hasClusterAuth(backend, slotId), 'subscription-auth-missing', `no active ${backend} cluster credential to snapshot`);
      }
    }

    const meta = this.subAuthHub.getMeta(backend, slotId);
    const label = rawLabel || meta?.email || slotId;
    const nextSlots = existingSlots.filter(s => s.slot_id !== slotId);
    nextSlots.push({ slot_id: slotId, label, cooldown_until: 0, cooldown_reason: '', added_at: new Date().toISOString() });
    manifest.slots = nextSlots;
    if (input.activate === true || !this.subAuthHub.hasClusterAuth(backend, manifest.active_slot)) {
      manifest.active_slot = slotId;
    }
    this.#writeManifest(backend, manifest);
    this.store?.audit?.(principal, 'agent_auth.pool.save_slot', `${backend}:${slotId}`, 'done', { label, activated: manifest.active_slot === slotId });
    this.onPoolChanged(backend, manifest.active_slot);
    return { saved: true, slot_id: slotId, pool: this.describeBackend(backend) };
  }

  /** Activate a specific pool slot as the live cluster projection for `backend`. */
  async activateSlot(principal, input) {
    const backend = text(input.backend, 'backend', 32);
    assertBackend(backend);
    const slotId = sanitizeInstance(text(input.slot_id, 'slot_id', 32));
    requireThat(this.subAuthHub?.hasClusterAuth?.(backend, slotId), 'slot-not-found', `account slot "${slotId}" has no stored credentials for ${backend}`);
    const manifest = this.#readManifest(backend);
    const slots = this.#effectiveSlots(backend, manifest);
    const clearCooldown = input.clear_cooldown !== false;
    manifest.slots = slots.map(s => (s.slot_id === slotId && clearCooldown ? { ...s, cooldown_until: 0, cooldown_reason: '' } : s));
    manifest.active_slot = slotId;
    this.#writeManifest(backend, manifest);
    try { await this.subAuthHub.ensureFreshProjection(backend, slotId); }
    catch (err) { console.warn('agent-studio: pool activate refresh skipped:', err?.message ?? err); }
    this.store?.audit?.(principal, 'agent_auth.pool.activate', `${backend}:${slotId}`, 'done', { clear_cooldown: clearCooldown });
    this.onPoolChanged(backend, slotId);
    return { activated: true, slot_id: slotId, pool: this.describeBackend(backend) };
  }

  /** Mark a rate-limited slot in cooldown and automatically promote the healthiest non-cooled-down standby slot. */
  async failoverOnRateLimit(principal, input) {
    const backend = text(input.backend, 'backend', 32);
    assertBackend(backend);
    const manifest = this.#readManifest(backend);
    const slots = this.#effectiveSlots(backend, manifest);
    const now = this.nowSec();

    if (input.clear_cooldown === true) {
      const targetId = sanitizeInstance(text(input.slot_id ?? manifest.active_slot, 'slot_id', 32));
      manifest.slots = slots.map(s => (s.slot_id === targetId ? { ...s, cooldown_until: 0, cooldown_reason: '' } : s));
      this.#writeManifest(backend, manifest);
      this.store?.audit?.(principal, 'agent_auth.pool.clear_cooldown', `${backend}:${targetId}`, 'done', {});
      this.onPoolChanged(backend, manifest.active_slot);
      return { cleared: true, slot_id: targetId, pool: this.describeBackend(backend) };
    }

    const failedId = input.slot_id ? sanitizeInstance(input.slot_id) : this.getActiveSlotId(backend);
    const cooldownSec = Math.max(MIN_COOLDOWN_SEC, Math.min(MAX_COOLDOWN_SEC, Number(input.cooldown_sec ?? DEFAULT_COOLDOWN_SEC) || DEFAULT_COOLDOWN_SEC));
    const reason = String(input.reason ?? 'HTTP 429 rate limit').trim().slice(0, 200) || 'HTTP 429 rate limit';
    const cooldownUntil = now + cooldownSec;

    let foundFailed = false;
    manifest.slots = slots.map(s => {
      if (s.slot_id !== failedId) return s;
      foundFailed = true;
      return { ...s, cooldown_until: cooldownUntil, cooldown_reason: reason };
    });
    if (!foundFailed && this.subAuthHub?.hasClusterAuth?.(backend, failedId)) {
      manifest.slots.push({ slot_id: failedId, label: failedId, cooldown_until: cooldownUntil, cooldown_reason: reason, added_at: new Date().toISOString() });
    }

    const candidates = manifest.slots
      .filter(s => s.slot_id !== failedId && s.cooldown_until <= now && this.subAuthHub?.hasClusterAuth?.(backend, s.slot_id))
      .map(s => ({ slot: s, meta: this.subAuthHub?.getMeta?.(backend, s.slot_id) ?? null }))
      .filter(({ meta }) => !(meta?.expired && (!meta?.has_refresh || meta?.last_refresh_error)))
      .sort((a, b) => (a.meta?.last_used_at ?? 0) - (b.meta?.last_used_at ?? 0));

    const winner = candidates[0]?.slot ?? null;
    if (winner) {
      manifest.active_slot = winner.slot_id;
      manifest.failover_count += 1;
      manifest.last_failover = { from: failedId, to: winner.slot_id, reason, at: new Date().toISOString() };
      this.#writeManifest(backend, manifest);
      try { await this.subAuthHub.ensureFreshProjection(backend, winner.slot_id); }
      catch (err) { console.warn('agent-studio: pool failover refresh skipped:', err?.message ?? err); }
      this.store?.audit?.(principal, 'agent_auth.pool.failover', `${backend}:${failedId}->${winner.slot_id}`, 'done', { reason, cooldown_sec: cooldownSec });
      this.onPoolChanged(backend, winner.slot_id);
      return { failed_over: true, from_slot: failedId, to_slot: winner.slot_id, cooldown_until: cooldownUntil, pool: this.describeBackend(backend) };
    }

    this.#writeManifest(backend, manifest);
    this.store?.audit?.(principal, 'agent_auth.pool.failover', `${backend}:${failedId}`, 'no-standby', { reason, cooldown_sec: cooldownSec });
    return { failed_over: false, from_slot: failedId, to_slot: null, cooldown_until: cooldownUntil, reason: 'no-healthy-standby', pool: this.describeBackend(backend) };
  }

  /** Pre-dispatch check: if active slot is cooling down, expired, or empty and a healthy standby exists, promote it immediately. */
  async ensureHealthyActiveSlot(principal, backend) {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return null;
    const desc = this.describeBackend(backend);
    const active = desc.slots.find(s => s.slot_id === desc.active_slot);
    if (active && active.status !== 'cooldown' && active.status !== 'expired' && active.status !== 'empty') return desc.active_slot;
    const readyStandbys = desc.slots
      .filter(s => s.slot_id !== desc.active_slot && s.status === 'ready')
      .sort((a, b) => (this.subAuthHub?.getMeta?.(backend, a.slot_id)?.last_used_at ?? 0) - (this.subAuthHub?.getMeta?.(backend, b.slot_id)?.last_used_at ?? 0));
    const standby = readyStandbys[0];
    if (!standby) return desc.active_slot;
    await this.activateSlot(principal, { backend, slot_id: standby.slot_id, clear_cooldown: false });
    return standby.slot_id;
  }

  /** Remove and revoke a pool slot from CredentialStore; promotes another slot if the removed one was active. */
  async removeSlot(principal, input) {
    const backend = text(input.backend, 'backend', 32);
    assertBackend(backend);
    const slotId = sanitizeInstance(text(input.slot_id, 'slot_id', 32));
    const manifest = this.#readManifest(backend);
    const slots = this.#effectiveSlots(backend, manifest).filter(s => s.slot_id !== slotId);
    manifest.slots = slots;
    if (manifest.active_slot === slotId) {
      manifest.active_slot = slots[0]?.slot_id ?? 'default';
    }
    this.#writeManifest(backend, manifest);
    await this.subAuthHub?.revoke?.(backend, slotId);
    this.store?.audit?.(principal, 'agent_auth.pool.remove_slot', `${backend}:${slotId}`, 'done', { next_active: manifest.active_slot });
    this.onPoolChanged(backend, manifest.active_slot);
    return { removed: true, slot_id: slotId, pool: this.describeBackend(backend) };
  }

  /** Inspect a failed agent run event and trigger automatic 429 cooldown failover at most once per run_id (P0-12). */
  async handleFailedRunEvent(principal, { runId, backend, errorText, slotId = '' }) {
    if (!runId || !SUB_AUTH_BACKENDS.includes(backend) || !isRateLimitError(errorText)) return null;
    if (this.autoFailoverHandledRuns.has(runId)) return null;
    this.autoFailoverHandledRuns.add(runId);
    if (this.autoFailoverHandledRuns.size > 500) {
      const oldest = this.autoFailoverHandledRuns.values().next().value;
      if (oldest) this.autoFailoverHandledRuns.delete(oldest);
    }
    const recorded = this.runSlots.get(runId);
    this.runSlots.delete(runId);
    const boundSlot = slotId ? sanitizeInstance(slotId) : (recorded?.backend === backend ? recorded.slot_id : '');
    const desc = this.describeBackend(backend);
    if (desc.total_slots < 2) return null;
    // Prevent cascading cooldown of a newly-promoted healthy slot when concurrent in-flight runs from an old slot fail with 429.
    if (boundSlot && boundSlot !== desc.active_slot) {
      const target = desc.slots.find(s => s.slot_id === boundSlot);
      if (target && target.status === 'cooldown') return { failed_over: false, already_switched: true, from_slot: boundSlot, to_slot: desc.active_slot, pool: desc };
    }
    return this.failoverOnRateLimit(principal, {
      backend,
      ...(boundSlot ? { slot_id: boundSlot } : {}),
      reason: String(errorText).slice(0, 180),
    });
  }
}
