// Central Single-Point Subscription OAuth Custody, Mutex Refresh & Multi-Host Short-Lived Projection Hub (v1.4).
// Full credentials (including refresh_token) live ONLY inside Central's encrypted CredentialStore.
// SQLite stores ONLY non-secret metadata; worker hosts & sandboxes receive ONLY stripped short-lived access_tokens.
import { randomUUID } from 'node:crypto';
import { HostState, StudioError, requireThat } from '../store.mjs';
import { credentialValue } from '../profiles/schema.mjs';
import { ambientMarkerPaths, authDirForHost, authMarkerPaths, resolveBareHostBackendEnv, sanitizeInstance, shellQuote } from './code-agents-auth.mjs';
import {
  SUB_AUTH_BACKENDS, parseRawSubscriptionAuth, refreshClaudeOAuthToken, refreshCodexOAuthToken,
  subCredRef, subMetaKey, toWireProjection,
} from './subscription-auth-parse.mjs';

export const PROACTIVE_RENEW_MARGIN_SEC = 12 * 60;
export const DISPATCH_RENEW_MARGIN_SEC = 10 * 60;
export const PROACTIVE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export class SubscriptionAuthHub {
  constructor({
    store, hosts, profiles, daemons, getCredentialProvider, logger,
    onTokensChanged = () => {}, fetchImpl = globalThis.fetch, nowSecFn = () => Math.floor(Date.now() / 1000),
    proactiveIntervalMs = PROACTIVE_CHECK_INTERVAL_MS,
  } = {}) {
    this.store = store;
    this.hosts = hosts;
    this.profiles = profiles;
    this.daemons = daemons;
    this.getCredentialProvider = getCredentialProvider;
    this.logger = logger;
    this.onTokensChanged = onTokensChanged;
    this.fetchImpl = fetchImpl;
    this.nowSec = nowSecFn;
    this.projections = new Map();
    this.refreshInFlight = new Map();
    this.hydrated = false;
    this.disposed = false;
    this.timer = null;
    if (proactiveIntervalMs > 0) {
      this.timer = setInterval(() => { void this.proactiveRenewTick(); }, proactiveIntervalMs);
      this.timer.unref?.();
    }
  }

  dispose() {
    this.disposed = true;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  #key(backend, instance = 'default') { return `${backend}:${sanitizeInstance(instance)}`; }

  #readMeta(backend, instance = 'default') {
    if (!this.store?.db) return null;
    try {
      const row = this.store.db.prepare('SELECT value FROM deployment WHERE key=?').get(subMetaKey(backend, instance));
      if (!row?.value) return null;
      const parsed = JSON.parse(row.value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) { void err; return null; }
  }

  #writeMeta(backend, instance, meta) {
    if (!this.store?.db) return;
    // Strictly persist ONLY non-secret metadata — NEVER access_token or refresh_token!
    const safe = {
      backend,
      instance: sanitizeInstance(instance),
      email: String(meta.email ?? ''),
      account_id: String(meta.account_id ?? ''),
      auth_method: String(meta.auth_method ?? ''),
      expires_at: typeof meta.expires_at === 'number' && Number.isFinite(meta.expires_at) ? Math.floor(meta.expires_at) : 0,
      has_refresh: Boolean(meta.has_refresh),
      origin_host_id: String(meta.origin_host_id ?? ''),
      updated_at: meta.updated_at || new Date().toISOString(),
      ...(meta.last_refresh_error ? { last_refresh_error: String(meta.last_refresh_error).slice(0, 240) } : {}),
    };
    this.store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(subMetaKey(backend, instance), JSON.stringify(safe));
  }

  #deleteMeta(backend, instance) {
    if (!this.store?.db) return;
    this.store.db.prepare('DELETE FROM deployment WHERE key=?').run(subMetaKey(backend, instance));
  }

  getMeta(backend, instance = 'default') {
    if (!SUB_AUTH_BACKENDS.includes(backend)) return null;
    const meta = this.#readMeta(backend, instance);
    if (!meta) return null;
    const now = this.nowSec();
    const ttlSec = meta.expires_at > 0 ? Math.max(0, meta.expires_at - now) : null;
    return {
      ...meta,
      managed_by_cluster: true,
      ttl_sec: ttlSec,
      expired: meta.expires_at > 0 && meta.expires_at <= now + 30,
    };
  }

  hasClusterAuth(backend, instance = 'default') {
    return Boolean(this.getMeta(backend, instance) || this.projections.has(this.#key(backend, instance)));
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

  async storeFromRawJson(backend, instance = 'default', rawJson, { originHostId = '' } = {}) {
    const inst = sanitizeInstance(instance);
    const parsed = parseRawSubscriptionAuth(backend, rawJson);
    const rec = { ...parsed, origin_host_id: originHostId || '', updated_at: new Date().toISOString() };
    await this.#writeSecretRecord(backend, inst, rec);
    this.#writeMeta(backend, inst, {
      email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
      expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
      origin_host_id: originHostId || '', updated_at: rec.updated_at,
    });
    const proj = toWireProjection(rec);
    if (proj) this.projections.set(this.#key(backend, inst), proj);
    this.onTokensChanged(backend, inst);
    return this.getMeta(backend, inst);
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
    const meta = await this.storeFromRawJson(backend, inst, foundText, { originHostId: hostId });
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
    this.#deleteMeta(backend, inst);
    this.projections.delete(this.#key(backend, inst));
    this.onTokensChanged(backend, inst);
    return { revoked: true, backend, instance: inst };
  }

  async hydrateAll() {
    for (const backend of SUB_AUTH_BACKENDS) {
      const rec = await this.#readSecretRecord(backend, 'default');
      if (rec) {
        const proj = toWireProjection(rec);
        if (proj) this.projections.set(this.#key(backend, 'default'), proj);
        if (!this.#readMeta(backend, 'default')) {
          this.#writeMeta(backend, 'default', {
            email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
            expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
            origin_host_id: rec.origin_host_id ?? '', updated_at: rec.updated_at,
          });
        }
      }
    }
    this.hydrated = true;
  }

  async buildSyncSubscriptionTokens() {
    if (!this.hydrated) await this.hydrateAll();
    const out = {};
    for (const [k, proj] of this.projections) {
      if (!proj?.access_token) continue;
      const [backend, inst] = k.split(':');
      const wireKey = inst === 'default' ? backend : k;
      // Strip once more defensively to guarantee refresh_token can NEVER cross the wire!
      const clean = toWireProjection(proj);
      if (clean) out[wireKey] = clean;
    }
    return out;
  }

  ensureFreshProjection(backend, instance = 'default', { force = false, minTtlSec = DISPATCH_RENEW_MARGIN_SEC } = {}) {
    const inst = sanitizeInstance(instance);
    requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
    const key = this.#key(backend, inst);
    if (this.refreshInFlight.has(key)) return this.refreshInFlight.get(key);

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
      return this.#runSingleFlightRefresh(backend, inst, rec);
    })().finally(() => {
      if (this.refreshInFlight.get(key) === work) this.refreshInFlight.delete(key);
    });
    this.refreshInFlight.set(key, work);
    return work;
  }

  async #runSingleFlightRefresh(backend, inst, rec) {
    try {
      let updated;
      if (backend === 'agy') updated = await this.#refreshAgyViaHostCli(rec);
      else if (backend === 'codex') updated = await refreshCodexOAuthToken(rec, { fetchImpl: this.fetchImpl, nowSec: this.nowSec });
      else updated = await refreshClaudeOAuthToken(rec, { fetchImpl: this.fetchImpl, nowSec: this.nowSec });
      const merged = {
        ...rec,
        ...updated,
        refresh_token: updated.refresh_token || rec.refresh_token,
        updated_at: new Date().toISOString(),
      };
      await this.#writeSecretRecord(backend, inst, merged);
      this.#writeMeta(backend, inst, {
        email: merged.email, account_id: merged.account_id, auth_method: merged.auth_method,
        expires_at: merged.expires_at, has_refresh: Boolean(merged.refresh_token),
        origin_host_id: merged.origin_host_id ?? '', updated_at: merged.updated_at,
      });
      const proj = toWireProjection(merged);
      if (proj) this.projections.set(this.#key(backend, inst), proj);
      this.onTokensChanged(backend, inst);
      return proj;
    } catch (err) {
      const msg = err?.message ?? String(err);
      this.#writeMeta(backend, inst, {
        email: rec.email, account_id: rec.account_id, auth_method: rec.auth_method,
        expires_at: rec.expires_at, has_refresh: Boolean(rec.refresh_token),
        origin_host_id: rec.origin_host_id ?? '', updated_at: rec.updated_at,
        last_refresh_error: msg,
      });
      this.logger?.warn?.('agent-studio: subscription refresh failed for %s:%s: %s', backend, inst, msg);
      throw err instanceof StudioError ? err : new StudioError('subscription-refresh-failed', `${backend} token refresh failed: ${msg}`);
    }
  }

  #pickHostWithCli(preferredHostId, cliName) {
    const principal = this.store?.principal;
    const all = typeof this.hosts?.list === 'function' ? this.hosts.list(principal).filter(h => h.state === HostState.ready) : [];
    const ordered = preferredHostId
      ? [...all.filter(h => h.host_id === preferredHostId), ...all.filter(h => h.host_id !== preferredHostId)]
      : all;
    for (const h of ordered) {
      const cliPath = typeof h.tools?.[cliName] === 'string' ? h.tools[cliName].trim() : '';
      const client = this.daemons?.getClient?.(h.host_id);
      if (cliPath && client && !client.closed) return { host: h, client, cliPath };
    }
    return null;
  }

  /** Refresh Google Antigravity token via a 3s ephemeral `agy usage` exec on ONE online host.
   *  The encrypted refresh_token is piped strictly over stdin into a 0700 temp dir wiped on exit (NEVER in argv/env!). */
  async #refreshAgyViaHostCli(rec) {
    const target = this.#pickHostWithCli(rec.origin_host_id, 'agy');
    requireThat(Boolean(target), 'agy-refresh-host-unavailable', 'no online execution host with agy CLI is available to refresh Google OAuth token');
    const { host, client, cliPath } = target;
    let proxyEnv = {};
    try {
      const pid = this.profiles?.assigned?.(host.host_id);
      const prof = pid ? this.profiles?.get?.(this.store?.principal, pid) : null;
      proxyEnv = resolveBareHostBackendEnv(prof?.content, 'agy') ?? {};
    } catch (err) { void err; }

    // Seed an already-expired timestamp so `agy usage` unconditionally refreshes access_token via Google OAuth!
    const seedDoc = JSON.stringify({
      auth_method: rec.auth_method || 'oauth-personal',
      ...(rec.email ? { id_token_email: rec.email } : {}),
      token: {
        access_token: rec.access_token,
        token_type: rec.token_type || 'Bearer',
        expires_in: 1,
        expiry: '2020-01-01T00:00:00Z',
        refresh_token: rec.refresh_token,
      },
    });
    const execId = `sub-refresh-agy-${randomUUID().slice(0, 8)}`;
    const script = [
      'set -eu',
      'T=$(mktemp -d)',
      'chmod 700 "$T"',
      'trap \'rm -rf "$T"\' EXIT',
      'mkdir -p "$T/.gemini/antigravity-cli"',
      'umask 077',
      'cat > "$T/.gemini/antigravity-cli/antigravity-oauth-token"',
      `HOME="$T" ${shellQuote(cliPath)} usage >/dev/null 2>&1 || true`,
      'cat "$T/.gemini/antigravity-cli/antigravity-oauth-token"',
    ].join('; ');

    let stdout = '';
    let exitCode = -1;
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub?.();
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => done(new Error('agy refresh exec timed out')), 25000);
      timer.unref?.();
      const unsub = client.onNotification('exec.event', ev => {
        if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
        if (ev.kind === 'stdout') {
          const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
          stdout += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
        } else if (ev.kind === 'exit' || ev.kind === 'exited') {
          exitCode = ev.exit_code ?? ev.data?.exit_code ?? 0;
          done();
        }
      });
      const startParams = { id: execId, argv: ['/bin/sh', '-c', script], cwd: '/tmp', env: proxyEnv, stdin_pipe: true };
      const startCall = typeof client.execStart === 'function' ? client.execStart(startParams, { timeoutMs: 10000 }) : client.call('exec.start', startParams, { timeoutMs: 10000 });
      startCall.then(() => {
        const stdinPayload = { id: execId, data_b64: Buffer.from(seedDoc, 'utf8').toString('base64'), eof: true };
        return typeof client.execStdin === 'function' ? client.execStdin(stdinPayload) : client.call('exec.stdin', stdinPayload);
      }).catch(done);
    });
    requireThat(exitCode === 0 && stdout.trim().startsWith('{'), 'subscription-refresh-failed', `agy refresh helper exited with code ${exitCode}`);
    const refreshed = parseRawSubscriptionAuth('agy', stdout);
    requireThat(refreshed.expires_at > this.nowSec() + 60, 'subscription-refresh-failed', 'agy token did not advance expiry during refresh (check host proxy or re-authenticate)');
    return refreshed;
  }

  async proactiveRenewTick() {
    if (this.disposed) return;
    if (!this.hydrated) await this.hydrateAll().catch(err => { void err; });
    const now = this.nowSec();
    for (const backend of SUB_AUTH_BACKENDS) {
      const meta = this.#readMeta(backend, 'default');
      if (!meta || !meta.has_refresh || !meta.expires_at) continue;
      if (meta.expires_at - now <= PROACTIVE_RENEW_MARGIN_SEC) {
        try { await this.ensureFreshProjection(backend, 'default', { minTtlSec: PROACTIVE_RENEW_MARGIN_SEC }); }
        catch (err) { void err; }
      }
    }
  }
}
