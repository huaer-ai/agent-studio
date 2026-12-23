// Central Single-Point Subscription OAuth Custody, Mutex Refresh & Multi-Host Short-Lived Projection Hub (v1.4/v1.5).
// Full credentials (including refresh_token) live ONLY inside Central's encrypted CredentialStore.
// SQLite stores ONLY non-secret metadata; worker hosts & sandboxes receive ONLY stripped short-lived access_tokens.
import { randomUUID } from 'node:crypto';
import { dirname, posix } from 'node:path';
import { HostState, StudioError, requireThat } from '../store.mjs';
import { credentialValue } from '../profiles/schema.mjs';
import { ambientMarkerPaths, authDirForHost, authMarkerPaths, resolveBareHostBackendEnv, sanitizeInstance } from './code-agents-auth.mjs';
import {
  SUB_AUTH_BACKENDS, extractBackendProxyHost, normalizeInstallationId, parseRawSubscriptionAuth,
  refreshClaudeOAuthToken, refreshCodexOAuthToken, subCredRef, subMetaKey, toWireProjection,
} from './subscription-auth-parse.mjs';
import { refreshAgyViaHostCli, refreshOAuthViaHostProxy } from './subscription-auth-exec.mjs';

export const PROACTIVE_RENEW_MARGIN_SEC = 12 * 60;
export const DISPATCH_RENEW_MARGIN_SEC = 10 * 60;
export const PROACTIVE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const ACTIVE_RENEW_WINDOW_SEC = 2 * 3600;
export const MANUAL_REFRESH_COOLDOWN_SEC = 30;

export class SubscriptionAuthHub {
  constructor({
    store, hosts, profiles, daemons, getCredentialProvider, logger,
    onTokensChanged = () => {}, fetchImpl = globalThis.fetch, nowSecFn = () => Math.floor(Date.now() / 1000),
    proactiveIntervalMs = PROACTIVE_CHECK_INTERVAL_MS,
    activeRenewWindowSec = ACTIVE_RENEW_WINDOW_SEC,
    manualRefreshCooldownSec = MANUAL_REFRESH_COOLDOWN_SEC,
  } = {}) {
    Object.assign(this, {
      store, hosts, profiles, daemons, getCredentialProvider, logger, onTokensChanged, fetchImpl,
      nowSec: nowSecFn, activeRenewWindowSec, manualRefreshCooldownSec,
      projections: new Map(), refreshInFlight: new Map(), lastRefreshAt: new Map(), lastUsedWriteAt: new Map(),
      activeSlotResolver: null, slotListResolver: null,
      hydrated: false, disposed: false, timer: null,
    });
    if (proactiveIntervalMs > 0) {
      this.timer = setInterval(() => { void this.proactiveRenewTick(); }, proactiveIntervalMs);
      this.timer.unref?.();
    }
  }

  dispose() { this.disposed = true; if (this.timer !== null) { clearInterval(this.timer); this.timer = null; } }
  setPoolResolvers({ activeSlotResolver = null, slotListResolver = null } = {}) {
    this.activeSlotResolver = activeSlotResolver;
    this.slotListResolver = slotListResolver;
  }
  getActiveInstance(backend) {
    const raw = typeof this.activeSlotResolver === 'function' ? this.activeSlotResolver(backend) : 'default';
    return raw ? sanitizeInstance(raw) : 'default';
  }
  #key(backend, instance = 'default') { return `${backend}:${sanitizeInstance(instance)}`; }

  #readMeta(backend, instance = 'default') {
    if (!this.store?.db) return null;
    try {
      const row = this.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(subMetaKey(backend, instance));
      const parsed = row?.value ? JSON.parse(row.value) : null;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) { void err; return null; }
  }

  #writeMeta(backend, instance, meta) {
    if (!this.store?.db) return;
    // Strictly persist ONLY non-secret metadata — NEVER access_token or refresh_token!
    const cleanInstallId = normalizeInstallationId(meta.installation_id);
    const numOrZero = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    const safe = {
      backend, instance: sanitizeInstance(instance),
      email: String(meta.email ?? ''), account_id: String(meta.account_id ?? ''), auth_method: String(meta.auth_method ?? ''),
      expires_at: numOrZero(meta.expires_at), has_refresh: Boolean(meta.has_refresh),
      origin_host_id: String(meta.origin_host_id ?? ''), origin_proxy_hint: String(meta.origin_proxy_hint ?? ''),
      ...(cleanInstallId ? { installation_id: cleanInstallId } : {}),
      last_used_at: numOrZero(meta.last_used_at), last_refresh_at: numOrZero(meta.last_refresh_at),
      updated_at: meta.updated_at || new Date().toISOString(),
      ...(meta.last_refresh_error ? { last_refresh_error: String(meta.last_refresh_error).slice(0, 240) } : {}),
    };
    this.store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(subMetaKey(backend, instance), JSON.stringify(safe));
  }

  #deleteMeta(backend, instance) {
    if (this.store?.db) this.store.db.prepare('DELETE FROM deployment WHERE key=?').run(subMetaKey(backend, instance));
  }

  #resolveHostProxy(hostId, backend) {
    if (!hostId || !this.profiles) return { proxyEnv: {}, proxyHost: '' };
    try {
      const pid = this.profiles.assigned?.(hostId);
      const prof = pid ? this.profiles.get?.(this.store?.principal, pid) : null;
      return { proxyEnv: resolveBareHostBackendEnv(prof?.content, backend) ?? {}, proxyHost: extractBackendProxyHost(prof?.content, backend) };
    } catch (err) { void err; return { proxyEnv: {}, proxyHost: '' }; }
  }

  getMeta(backend, instance = undefined) {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return null;
    const inst = instance === undefined ? this.getActiveInstance(backend) : sanitizeInstance(instance);
    const meta = this.#readMeta(backend, inst);
    if (!meta) return null;
    const now = this.nowSec();
    const ttlSec = meta.expires_at > 0 ? Math.max(0, meta.expires_at - now) : null;
    const lastUsed = meta.last_used_at || (Date.parse(meta.updated_at || '') / 1000 || 0);
    return {
      ...meta,
      managed_by_cluster: true,
      ttl_sec: ttlSec,
      expired: meta.expires_at > 0 && meta.expires_at <= now + 30,
      active_window: this.activeRenewWindowSec <= 0 || (lastUsed > 0 && now - lastUsed <= this.activeRenewWindowSec),
    };
  }

  hasClusterAuth(backend, instance = undefined) {
    const inst = instance === undefined ? this.getActiveInstance(backend) : sanitizeInstance(instance);
    return Boolean(this.getMeta(backend, inst) || this.projections.has(this.#key(backend, inst)));
  }

  markUsed(backend, instance = undefined) {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return;
    const inst = instance === undefined ? this.getActiveInstance(backend) : sanitizeInstance(instance);
    const key = this.#key(backend, inst);
    const now = this.nowSec();
    const prevWrite = this.lastUsedWriteAt.get(key) ?? 0;
    if (now - prevWrite < 60) return;
    const meta = this.#readMeta(backend, inst);
    if (!meta) return;
    this.lastUsedWriteAt.set(key, now);
    this.#writeMeta(backend, inst, { ...meta, last_used_at: now });
  }

  async #readSecretRecord(backend, instance = 'default') {
    const creds = this.getCredentialProvider?.();
    if (!creds || typeof creds.resolve !== 'function') return null;
    try {
      const hit = await creds.resolve(subCredRef(backend, instance));
      const raw = typeof hit === 'string' ? hit : hit?.value;
      if (typeof raw !== 'string' || !raw.trim()) return null;
      return JSON.parse(raw);
    } catch (err) { void err; return null; }
  }

  async #writeSecretRecord(backend, instance, rec) {
    const creds = this.getCredentialProvider?.();
    requireThat(Boolean(creds && typeof creds.set === 'function'), 'credentials-unavailable', 'central dsh credential store is not mounted');
    await creds.set(subCredRef(backend, instance), credentialValue(JSON.stringify(rec)));
  }

  async storeFromRawJson(backend, instance = 'default', rawJson, { originHostId = '', installationId = '', originProxyHint = '' } = {}) {
    const inst = sanitizeInstance(instance);
    const parsed = parseRawSubscriptionAuth(backend, rawJson);
    const prevMeta = this.#readMeta(backend, inst);
    const resolvedInstallId = backend === 'agy'
      ? (normalizeInstallationId(installationId) || normalizeInstallationId(prevMeta?.installation_id) || randomUUID())
      : '';
    const proxyHint = originProxyHint || (originHostId ? this.#resolveHostProxy(originHostId, backend).proxyHost : (prevMeta?.origin_proxy_hint ?? ''));
    const now = this.nowSec();
    const rec = {
      ...parsed,
      origin_host_id: originHostId || prevMeta?.origin_host_id || '',
      origin_proxy_hint: proxyHint,
      ...(resolvedInstallId ? { installation_id: resolvedInstallId } : {}),
      updated_at: new Date().toISOString(),
    };
    await this.#writeSecretRecord(backend, inst, rec);
    this.#writeMeta(backend, inst, {
      email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
      expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
      origin_host_id: rec.origin_host_id, origin_proxy_hint: proxyHint,
      ...(resolvedInstallId ? { installation_id: resolvedInstallId } : {}),
      last_used_at: now, last_refresh_at: prevMeta?.last_refresh_at ?? 0,
      updated_at: rec.updated_at,
    });
    this.lastUsedWriteAt.set(this.#key(backend, inst), now);
    const proj = toWireProjection(rec);
    if (proj) this.projections.set(this.#key(backend, inst), proj);
    this.onTokensChanged(backend, inst);
    return this.getMeta(backend, inst);
  }

  /** Copy one CredentialStore subscription slot into another slot without exposing tokens outside CredentialStore. */
  async copyInstanceRecord(backend, fromInstance, toInstance) {
    const fromInst = sanitizeInstance(fromInstance);
    const toInst = sanitizeInstance(toInstance);
    requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
    const rec = await this.#readSecretRecord(backend, fromInst);
    requireThat(Boolean(rec), 'subscription-auth-missing', `no ${backend} credential found in slot "${fromInst}"`);
    const prevMeta = this.#readMeta(backend, fromInst);
    await this.#writeSecretRecord(backend, toInst, { ...rec, updated_at: new Date().toISOString() });
    this.#writeMeta(backend, toInst, {
      ...(prevMeta ?? {}),
      email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
      expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
      origin_host_id: rec.origin_host_id ?? prevMeta?.origin_host_id ?? '',
      origin_proxy_hint: rec.origin_proxy_hint ?? prevMeta?.origin_proxy_hint ?? '',
      ...(rec.installation_id ? { installation_id: rec.installation_id } : {}),
      updated_at: new Date().toISOString(),
    });
    const proj = toWireProjection(rec);
    if (proj) this.projections.set(this.#key(backend, toInst), proj);
    return this.getMeta(backend, toInst);
  }

  async #readHostTextFile(client, path) {
    try {
      if (typeof client.fsReadText === 'function') {
        const res = await client.fsReadText({ targetKey: path, displayPath: path }, { timeoutMs: 8000 });
        if (typeof res?.text === 'string' && res.text.trim()) return res.text;
        if (typeof res?.content === 'string' && res.content.trim()) return res.content;
      } else if (typeof client.call === 'function') {
        const res = await client.call('fs.readText', { target: { targetKey: path, displayPath: path } }, { timeoutMs: 8000 });
        if (typeof res?.text === 'string' && res.text.trim()) return res.text;
      }
    } catch (err) { void err; }
    return null;
  }

  #resolveHostHome(host) {
    const m = String(host?.managed_config_dir ?? '').match(/^(\/home\/[^/]+|\/root)\//);
    return m ? m[1] : '';
  }

  async adoptFromHost(principal, hostId, backend, instance = 'default', { deleteManagedHostCopy = false } = {}) {
    const inst = sanitizeInstance(instance);
    requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
    const host = this.hosts.get(principal, hostId);
    const client = this.daemons?.getClient?.(hostId);
    requireThat(Boolean(client && !client.closed), 'daemon-offline', `host ${host.name} daemon is offline`);

    let authDir = '';
    try { authDir = authDirForHost(host, backend, inst); } catch (err) { void err; }
    const candidates = [];
    if (authDir) {
      for (const p of authMarkerPaths(authDir, backend)) candidates.push({ path: p, managed: true });
      if (backend === 'agy') candidates.push({ path: `${authDir}/.gemini/antigravity-cli/antigravity-oauth-token`, managed: true });
    }
    const home = this.#resolveHostHome(host);
    if (home) {
      for (const p of ambientMarkerPaths(home, backend)) candidates.push({ path: p, managed: false });
    }

    let foundText = null;
    let foundEntry = null;
    for (const c of candidates) {
      const txt = await this.#readHostTextFile(client, c.path);
      if (txt) { foundText = txt; foundEntry = c; break; }
    }
    requireThat(Boolean(foundText), 'subscription-auth-missing', `no ${backend} subscription credentials found on host ${host.name}`);

    let installationId = '';
    if (backend === 'agy' && foundEntry?.path) {
      const sibling = posix.join(dirname(foundEntry.path), 'installation_id');
      const rawId = await this.#readHostTextFile(client, sibling);
      installationId = normalizeInstallationId(rawId);
    }
    const originProxyHint = this.#resolveHostProxy(hostId, backend).proxyHost;
    const meta = await this.storeFromRawJson(backend, inst, foundText, { originHostId: hostId, installationId, originProxyHint });
    if (deleteManagedHostCopy && foundEntry?.managed && authDir) {
      // Remove host-side copy containing refresh_token once safely stored in Central CredentialStore.
      try {
        if (typeof client.fsRemove === 'function') await client.fsRemove(authDir, true, { timeoutMs: 8000 });
      } catch (err) { void err; }
    }
    return { adopted: true, backend, instance: inst, source_kind: foundEntry.managed ? 'managed' : 'ambient', meta };
  }

  async revoke(backend, instance = 'default') {
    const inst = sanitizeInstance(instance);
    requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
    const creds = this.getCredentialProvider?.();
    const ref = subCredRef(backend, inst);
    if (creds) {
      try {
        if (typeof creds.unset === 'function') await creds.unset(ref);
        else if (typeof creds.delete === 'function') await creds.delete(ref);
      } catch (err) { void err; }
    }
    const key = this.#key(backend, inst);
    this.#deleteMeta(backend, inst);
    this.projections.delete(key);
    this.lastRefreshAt.delete(key);
    this.lastUsedWriteAt.delete(key);
    this.onTokensChanged(backend, inst);
    return { revoked: true, backend, instance: inst };
  }

  async hydrateAll() {
    for (const backend of SUB_AUTH_BACKENDS) {
      const slotIds = typeof this.slotListResolver === 'function' ? this.slotListResolver(backend) : ['default'];
      for (const inst of new Set(['default', ...(slotIds ?? [])])) {
        const rec = await this.#readSecretRecord(backend, inst);
        if (!rec) continue;
        const proj = toWireProjection(rec);
        if (proj) this.projections.set(this.#key(backend, inst), proj);
        if (!this.#readMeta(backend, inst)) {
          this.#writeMeta(backend, inst, {
            email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
            expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
            origin_host_id: rec.origin_host_id ?? '', origin_proxy_hint: rec.origin_proxy_hint ?? '',
            installation_id: rec.installation_id ?? '', updated_at: rec.updated_at,
          });
        }
      }
    }
    this.hydrated = true;
  }

  async buildSyncSubscriptionTokens() {
    if (!this.hydrated) await this.hydrateAll();
    const out = {};
    for (const backend of SUB_AUTH_BACKENDS) {
      const activeInst = this.getActiveInstance(backend);
      const proj = this.projections.get(this.#key(backend, activeInst)) ?? this.projections.get(this.#key(backend, 'default'));
      if (!proj?.access_token) continue;
      const clean = toWireProjection(proj);
      if (clean) out[backend] = clean;
    }
    return out;
  }

  ensureFreshProjection(backend, instance = undefined, {
    force = false, minTtlSec = DISPATCH_RENEW_MARGIN_SEC, fromProactive = false, bypassCooldown = false,
  } = {}) {
    const inst = instance === undefined ? this.getActiveInstance(backend) : sanitizeInstance(instance);
    requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
    const key = this.#key(backend, inst);
    if (!fromProactive) this.markUsed(backend, inst);
    if (this.refreshInFlight.has(key)) return this.refreshInFlight.get(key);

    if (force && !bypassCooldown && this.manualRefreshCooldownSec > 0) {
      const now = this.nowSec();
      const lastRef = Math.max(this.lastRefreshAt.get(key) ?? 0, this.#readMeta(backend, inst)?.last_refresh_at ?? 0);
      if (lastRef > 0 && now - lastRef < this.manualRefreshCooldownSec) {
        const waitSec = this.manualRefreshCooldownSec - (now - lastRef);
        return Promise.reject(new StudioError('refresh-cooldown', `${backend} token was just refreshed; wait ${waitSec}s before refreshing again`));
      }
    }

    // Register single-flight Promise SYNCHRONOUSLY before any await so concurrent callers share one refresh!
    const work = (async () => {
      const rec = await this.#readSecretRecord(backend, inst);
      if (!rec) return null;
      const now = this.nowSec();
      const needsRefresh = force || (rec.expires_at > 0 && rec.expires_at - now <= minTtlSec);
      if (!needsRefresh) {
        const proj = toWireProjection(rec);
        if (proj) this.projections.set(key, proj);
        return proj;
      }
      if (!rec.refresh_token) {
        if (rec.expires_at > 0 && rec.expires_at <= now + 30) {
          throw new StudioError('subscription-token-expired', `${backend} subscription token expired and has no refresh_token; please sign in again`);
        }
        return toWireProjection(rec);
      }
      return this.#runSingleFlightRefresh(backend, inst, rec, { fromProactive });
    })().finally(() => {
      if (this.refreshInFlight.get(key) === work) this.refreshInFlight.delete(key);
    });
    this.refreshInFlight.set(key, work);
    return work;
  }

  #pickHostForRefresh(backend, preferredHostId, originProxyHint, { requireCli = false, requireProxy = false } = {}) {
    const principal = this.store?.principal;
    const all = typeof this.hosts?.list === 'function' ? this.hosts.list(principal).filter(h => h.state === HostState.ready) : [];
    const candidates = [];
    for (const h of all) {
      const client = this.daemons?.getClient?.(h.host_id);
      if (!client || client.closed) continue;
      const cliName = backend === 'claude-code' ? 'claude' : backend;
      const cliPath = typeof h.tools?.[cliName] === 'string' ? h.tools[cliName].trim() : '';
      if (requireCli && !cliPath) continue;
      const { proxyEnv, proxyHost } = this.#resolveHostProxy(h.host_id, backend);
      if (requireProxy && !proxyHost) continue;
      const rank = (preferredHostId && h.host_id === preferredHostId) ? 0
        : (originProxyHint && proxyHost === originProxyHint) ? 1 : 2;
      candidates.push({ host: h, client, cliPath, proxyEnv, proxyHost, rank });
    }
    candidates.sort((a, b) => a.rank - b.rank);
    return candidates[0] ?? null;
  }

  async #runSingleFlightRefresh(backend, inst, rec, { fromProactive = false } = {}) {
    const prevMeta = this.#readMeta(backend, inst);
    const originProxyHint = rec.origin_proxy_hint || prevMeta?.origin_proxy_hint || '';
    const installId = backend === 'agy'
      ? (normalizeInstallationId(rec.installation_id) || normalizeInstallationId(prevMeta?.installation_id) || randomUUID())
      : '';
    try {
      let updated;
      let usedProxyHost = originProxyHint;
      if (backend === 'agy') {
        const target = this.#pickHostForRefresh('agy', rec.origin_host_id, originProxyHint, { requireCli: true });
        requireThat(Boolean(target), 'agy-refresh-host-unavailable', 'no online execution host with agy CLI is available to refresh Google OAuth token');
        usedProxyHost = target.proxyHost || usedProxyHost;
        updated = await refreshAgyViaHostCli({
          client: target.client, cliPath: target.cliPath, proxyEnv: target.proxyEnv,
          rec, installationId: installId, nowSec: this.nowSec,
        });
      } else {
        const directFn = backend === 'codex' ? refreshCodexOAuthToken : refreshClaudeOAuthToken;
        try {
          updated = await directFn(rec, { fetchImpl: this.fetchImpl, nowSec: this.nowSec });
        } catch (directErr) {
          const proxyHost = this.#pickHostForRefresh(backend, rec.origin_host_id, originProxyHint, { requireProxy: true });
          if (!proxyHost) throw directErr;
          usedProxyHost = proxyHost.proxyHost || usedProxyHost;
          updated = await refreshOAuthViaHostProxy({
            backend, client: proxyHost.client, proxyEnv: proxyHost.proxyEnv, rec, nowSec: this.nowSec,
          });
        }
      }
      const now = this.nowSec();
      const merged = {
        ...rec,
        ...updated,
        refresh_token: updated.refresh_token || rec.refresh_token,
        origin_proxy_hint: usedProxyHost,
        ...(installId ? { installation_id: installId } : {}),
        updated_at: new Date().toISOString(),
      };
      await this.#writeSecretRecord(backend, inst, merged);
      const prevLastUsed = prevMeta?.last_used_at || Math.floor(Date.parse(prevMeta?.updated_at || '') / 1000 || 0);
      const lastUsed = fromProactive ? prevLastUsed : now;
      this.#writeMeta(backend, inst, {
        email: merged.email, account_id: merged.account_id, auth_method: merged.auth_method,
        expires_at: merged.expires_at, has_refresh: Boolean(merged.refresh_token),
        origin_host_id: merged.origin_host_id ?? '', origin_proxy_hint: usedProxyHost,
        ...(installId ? { installation_id: installId } : {}),
        last_used_at: lastUsed, last_refresh_at: now, updated_at: merged.updated_at,
      });
      const key = this.#key(backend, inst);
      this.lastRefreshAt.set(key, now);
      const proj = toWireProjection(merged);
      if (proj) this.projections.set(key, proj);
      this.onTokensChanged(backend, inst);
      return proj;
    } catch (err) {
      const msg = err?.message ?? String(err);
      this.#writeMeta(backend, inst, {
        email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
        expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
        origin_host_id: rec.origin_host_id ?? '', origin_proxy_hint: originProxyHint,
        ...(installId ? { installation_id: installId } : {}),
        last_used_at: prevMeta?.last_used_at ?? 0, last_refresh_at: prevMeta?.last_refresh_at ?? 0,
        updated_at: rec.updated_at, last_refresh_error: msg,
      });
      this.logger?.warn?.('agent-studio: subscription refresh failed for %s:%s: %s', backend, inst, msg);
      throw err instanceof StudioError ? err : new StudioError('subscription-refresh-failed', `${backend} token refresh failed: ${msg}`);
    }
  }

  async proactiveRenewTick() {
    if (this.disposed) return;
    if (!this.hydrated) await this.hydrateAll().catch(err => { void err; });
    const now = this.nowSec();
    for (const backend of SUB_AUTH_BACKENDS) {
      const meta = this.#readMeta(backend, 'default');
      if (!meta || !meta.has_refresh || !meta.expires_at) continue;
      // Active-window guard: never churn OAuth tokens 24x7 when idle; on-demand dispatch refreshes seamlessly!
      const lastUsed = meta.last_used_at || (Date.parse(meta.updated_at || '') / 1000 || 0);
      if (this.activeRenewWindowSec > 0 && (!lastUsed || now - lastUsed > this.activeRenewWindowSec)) continue;
      if (meta.expires_at - now <= PROACTIVE_RENEW_MARGIN_SEC) {
        try { await this.ensureFreshProjection(backend, 'default', { minTtlSec: PROACTIVE_RENEW_MARGIN_SEC, fromProactive: true }); }
        catch (err) { void err; }
      }
    }
  }
}
