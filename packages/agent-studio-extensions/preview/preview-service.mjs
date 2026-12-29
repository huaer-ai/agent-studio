// Phase B · M5 Runtime-only (non-persistent) PreviewSession lease manager, quotas & Fail-Closed revocation (I14, F12).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ChannelState, EnvironmentKind, EnvironmentState, StudioError, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';

export const PreviewState = Object.freeze({
  opening: 'opening',
  active: 'active',
  closed: 'closed',
});

export const PreviewIsolationMode = Object.freeze({
  isolatedDomain: 'isolated_domain',
  cspSandbox: 'csp_sandbox',
});

export const PREVIEW_LIMITS = Object.freeze({
  minPort: 1024,
  maxPort: 65535,
  blockedBridgePort: 18080,
  maxPerEnv: 3,
  maxPerOwner: 10,
  maxStreamsPerPreview: 32,
  defaultIdleTtlMin: 30,
  minTtlMin: 5,
  maxHardLifetimeMin: 240,
  handoffTtlMs: 30_000,
  maxHeaderBytes: 32 * 1024,
  streamIdleMs: 5 * 60 * 1000,
});

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function randomPreviewId() {
  const bytes = randomBytes(16); // 128-bit cryptographic random lease ID (DNS-label safe)
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function validatePreviewPort(rawPort) {
  const port = Number(rawPort);
  requireThat(
    Number.isInteger(port) && port >= PREVIEW_LIMITS.minPort && port <= PREVIEW_LIMITS.maxPort,
    'preview-port-forbidden',
    `preview port must be an integer between ${PREVIEW_LIMITS.minPort} and ${PREVIEW_LIMITS.maxPort}`,
  );
  requireThat(
    port !== PREVIEW_LIMITS.blockedBridgePort,
    'preview-port-forbidden',
    `port ${PREVIEW_LIMITS.blockedBridgePort} is reserved for the sandbox egress bridge`,
  );
  return port;
}

const TWO_PART_TLD_RE = /^(?:co|com|org|net|gov|edu|ac)\.[a-z]{2}$/;

function registrableRoot(host) {
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return host;
  const tail2 = parts.slice(-2).join('.');
  if (parts.length >= 3 && TWO_PART_TLD_RE.test(tail2)) return parts.slice(-3).join('.');
  return tail2;
}

function assertIsolatedPreviewDomain(previewDomain, centralOrigin) {
  if (!previewDomain || previewDomain === 'localhost' || !centralOrigin) return;
  let centralHost = '';
  try { centralHost = new URL(String(centralOrigin)).hostname.toLowerCase().replace(/\.+$/, ''); }
  catch { return; }
  if (!centralHost || centralHost === 'localhost' || /^\d+(?:\.\d+){3}$/.test(centralHost) || centralHost.includes(':')) return;
  const sameOrNested = previewDomain === centralHost
    || previewDomain.endsWith(`.${centralHost}`)
    || centralHost.endsWith(`.${previewDomain}`);
  const sharedParent = registrableRoot(previewDomain) === registrableRoot(centralHost);
  if (sameOrNested || sharedParent) {
    throw new StudioError('invalid-input', `previewDomain (${previewDomain}) must be a separate registrable domain from central origin (${centralHost})`);
  }
}

function normalizeLocalPort(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function parseOriginPort(rawOrigin) {
  if (!rawOrigin) return null;
  try {
    const u = new URL(String(rawOrigin));
    return normalizeLocalPort(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch { return null; }
}

function normalizePreviewDomain(raw, centralOrigin = '') {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/^\*\.|^\.+|\.+$/g, '');
  if (!clean) return '';
  if (clean === 'localhost') return 'localhost';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean)) {
    throw new StudioError('invalid-input', `invalid previewDomain: ${raw}`);
  }
  assertIsolatedPreviewDomain(clean, centralOrigin);
  return clean;
}

export class PreviewService {
  constructor({
    store, workspaces, daemons, daemonHub, wsHub,
    previewDomain = '', localPort = null, getCentralOrigin = () => '', nowFn = () => Date.now(),
  }) {
    Object.assign(this, { store, workspaces, daemons, daemonHub, wsHub, getCentralOrigin, nowFn });
    this.previewDomain = normalizePreviewDomain(previewDomain, typeof getCentralOrigin === 'function' ? getCentralOrigin() : '');
    this.localPort = normalizeLocalPort(localPort);
    this.hmacSecret = randomBytes(32); // process-ephemeral; all preview cookies naturally die on central restart (K11)
    this.sessions = new Map();
    this.handoffs = new Map();
    this.listeners = new Set();
    this.reapTimer = setInterval(() => this.#reapExpired(), 30_000);
    this.reapTimer.unref?.();
    this.disposed = false;
  }

  get isolationMode() {
    return this.previewDomain ? PreviewIsolationMode.isolatedDomain : PreviewIsolationMode.cspSandbox;
  }

  get isLocalDomain() {
    return this.previewDomain === 'localhost';
  }

  setLocalPort(port) {
    this.localPort = normalizeLocalPort(port);
  }

  #isolatedOrigin(previewId, centralOrigin) {
    if (this.isLocalDomain) {
      const port = this.localPort ?? parseOriginPort(centralOrigin);
      return `http://${previewId}.localhost${port ? `:${port}` : ''}`;
    }
    return `https://${previewId}.${this.previewDomain}`;
  }

  onEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit(ev) {
    for (const fn of this.listeners) {
      try { fn(ev); } catch (err) { console.warn('preview listener error:', err?.message ?? err); }
    }
  }

  #signCookie(previewId) {
    return createHmac('sha256', this.hmacSecret).update(`as-preview-v1:${previewId}`).digest('base64url');
  }

  verifyCookie(previewId, token) {
    if (typeof previewId !== 'string' || typeof token !== 'string' || token.length < 16) return false;
    const expected = this.#signCookie(previewId);
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  #issueHandoff(previewId) {
    const code = randomBytes(24).toString('base64url');
    this.handoffs.set(code, { preview_id: previewId, expires_at: this.nowFn() + PREVIEW_LIMITS.handoffTtlMs });
    return code;
  }

  exchangeHandoffCode(previewId, code) {
    if (typeof code !== 'string' || !code) return null;
    const rec = this.handoffs.get(code);
    if (!rec) return null;
    this.handoffs.delete(code); // atomic single-use consumption
    if (rec.preview_id !== previewId || this.nowFn() > rec.expires_at) return null;
    const resolved = this.resolveForProxy(previewId);
    if (resolved.status !== 200) return null;
    return this.#signCookie(previewId);
  }

  #formatView(s, { handoffUrl } = {}) {
    return {
      preview_id: s.preview_id,
      environment_id: s.environment_id,
      workspace_id: s.environment_id,
      host_id: s.host_id,
      kind: s.kind,
      target_port: s.target_port,
      mode: s.mode,
      url: handoffUrl ?? s.url,
      base_url: s.url,
      state: s.state,
      active_streams: s.activeSockets.size,
      created_at: new Date(s.created_at).toISOString(),
      expires_at: new Date(s.expires_at).toISOString(),
      last_activity_at: new Date(s.last_activity_at).toISOString(),
      ...(s.error_code ? { error_code: s.error_code } : {}),
    };
  }

  /** Open a new runtime PreviewSession with strict port, quota, bridge & reverse-WS checks (openPreview). */
  async open(principal, { workspace_id, environment_id, port, ttl_minutes } = {}, { signal } = {}) {
    const envId = String(environment_id ?? workspace_id ?? '').trim();
    requireThat(Boolean(envId), 'missing-field', 'workspace_id');
    const targetPort = validatePreviewPort(port);

    const ttlMin = ttl_minutes === undefined ? PREVIEW_LIMITS.defaultIdleTtlMin : Number(ttl_minutes);
    requireThat(
      Number.isInteger(ttlMin) && ttlMin >= PREVIEW_LIMITS.minTtlMin && ttlMin <= PREVIEW_LIMITS.maxHardLifetimeMin,
      'invalid-input',
      `ttl_minutes must be an integer between ${PREVIEW_LIMITS.minTtlMin} and ${PREVIEW_LIMITS.maxHardLifetimeMin}`,
    );

    const ws = this.workspaces.get(principal, envId);
    requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected before opening a preview');

    this.#reapExpired();
    let ownerActive = 0, envActive = 0;
    for (const s of this.sessions.values()) {
      if (s.state === PreviewState.closed) continue;
      if (s.principal_id === principal) ownerActive += 1;
      if (s.environment_id === envId) envActive += 1;
    }
    requireThat(envActive < PREVIEW_LIMITS.maxPerEnv, 'preview-quota-exceeded', `at most ${PREVIEW_LIMITS.maxPerEnv} active previews per environment`);
    requireThat(ownerActive < PREVIEW_LIMITS.maxPerOwner, 'preview-quota-exceeded', `at most ${PREVIEW_LIMITS.maxPerOwner} active previews per owner`);

    const daemonOnline = this.daemonHub ? this.daemonHub.isOnline(ws.host_id) : Boolean(this.daemons?.getClient?.(ws.host_id));
    const client = this.daemons?.getClient?.(ws.host_id);
    requireThat(Boolean(daemonOnline && client && typeof client.previewChannelOpen === 'function'), 'preview-requires-reverse-ws', 'preview requires a connected Go Host Daemon over Reverse WebSocket');

    const previewId = randomPreviewId();
    const nowMs = this.nowFn();
    const mode = this.isolationMode;
    const centralOrigin = typeof this.getCentralOrigin === 'function' ? String(this.getCentralOrigin() || '') : '';
    if (mode === PreviewIsolationMode.isolatedDomain) assertIsolatedPreviewDomain(this.previewDomain, centralOrigin);
    const isoOrigin = mode === PreviewIsolationMode.isolatedDomain ? this.#isolatedOrigin(previewId, centralOrigin) : '';
    const baseUrl = mode === PreviewIsolationMode.isolatedDomain
      ? `${isoOrigin}/`
      : `${centralOrigin.replace(/\/+$/, '')}/__agent-studio-preview/${previewId}/`;

    const session = {
      preview_id: previewId,
      principal_id: principal,
      environment_id: envId,
      host_id: ws.host_id,
      kind: ws.kind === EnvironmentKind.host ? EnvironmentKind.host : EnvironmentKind.sandbox,
      target_port: targetPort,
      mode,
      url: baseUrl,
      state: PreviewState.opening,
      created_at: nowMs,
      last_activity_at: nowMs,
      idle_ttl_ms: ttlMin * 60 * 1000,
      hard_expires_at: nowMs + PREVIEW_LIMITS.maxHardLifetimeMin * 60 * 1000,
      expires_at: Math.min(nowMs + ttlMin * 60 * 1000, nowMs + PREVIEW_LIMITS.maxHardLifetimeMin * 60 * 1000),
      activeSockets: new Set(),
      error_code: null,
    };
    this.sessions.set(previewId, session);

    try {
      await this.wsHub.ensureHostChannel(ws.host_id, client, { signal });
      if (session.kind === EnvironmentKind.sandbox) {
        const status = await client.previewStatus({ signal });
        if (!status?.env_bridges?.[envId]) {
          throw new StudioError('preview-bridge-unsupported', 'sandbox container has no reverse preview.sock bridge (upgrade sandbox image)');
        }
      }
      if (session.state === PreviewState.closed) {
        throw new StudioError('environment-unavailable', 'workspace closed while opening preview');
      }
      session.state = PreviewState.active;
      session.last_activity_at = this.nowFn();
    } catch (err) {
      session.state = PreviewState.closed;
      session.error_code = err?.code ?? 'preview-unavailable';
      this.sessions.delete(previewId);
      throw err;
    }

    const handoffUrl = mode === PreviewIsolationMode.isolatedDomain
      ? `${isoOrigin}/__agent-studio-preview/auth?code=${this.#issueHandoff(previewId)}`
      : baseUrl;

    this.store?.audit?.(principal, 'preview.open', previewId, PreviewState.active, {
      environment_id: envId, host_id: ws.host_id, port: targetPort, mode,
    });
    const view = this.#formatView(session, { handoffUrl });
    this.#emit({ type: 'preview.opened', preview_id: previewId, environment_id: envId, preview: view });
    return view;
  }

  list(principal, { workspace_id, environment_id } = {}) {
    this.#reapExpired();
    const filterEnv = environment_id ?? workspace_id ?? null;
    const out = [];
    for (const s of this.sessions.values()) {
      if (s.state === PreviewState.closed || s.principal_id !== principal) continue;
      if (filterEnv && s.environment_id !== filterEnv) continue;
      out.push(this.#formatView(s));
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  extend(principal, { preview_id, ttl_minutes } = {}) {
    this.#reapExpired();
    const s = this.sessions.get(preview_id);
    requireThat(Boolean(s && s.principal_id === principal && s.state === PreviewState.active), 'preview-not-found');
    const ttlMin = ttl_minutes === undefined ? PREVIEW_LIMITS.defaultIdleTtlMin : Number(ttl_minutes);
    requireThat(
      Number.isInteger(ttlMin) && ttlMin >= PREVIEW_LIMITS.minTtlMin && ttlMin <= PREVIEW_LIMITS.maxHardLifetimeMin,
      'invalid-input',
      `ttl_minutes must be an integer between ${PREVIEW_LIMITS.minTtlMin} and ${PREVIEW_LIMITS.maxHardLifetimeMin}`,
    );
    const nowMs = this.nowFn();
    s.idle_ttl_ms = ttlMin * 60 * 1000;
    s.last_activity_at = nowMs;
    s.expires_at = Math.min(nowMs + s.idle_ttl_ms, s.hard_expires_at);
    this.store?.audit?.(principal, 'preview.extend', preview_id, PreviewState.active, { expires_at: new Date(s.expires_at).toISOString() });
    const view = this.#formatView(s);
    this.#emit({ type: 'preview.updated', preview_id, environment_id: s.environment_id, preview: view });
    return view;
  }

  /** Close one active PreviewSession and tear down every in-flight stream (closePreview). */
  close(principal, previewId, reason = 'closed-by-owner') {
    const s = this.sessions.get(previewId);
    requireThat(Boolean(s && s.principal_id === principal), 'preview-not-found');
    this.#closeSession(s, reason);
    this.store?.audit?.(principal, 'preview.close', previewId, PreviewState.closed, { reason });
    return { preview_id: previewId, state: PreviewState.closed };
  }

  /** Immediately revoke every preview for an environment on suspend or remove (I3, I4, I14 Fail-Closed). */
  revokeEnvironment(envId, reason = 'environment-suspended', { closeBridge = true } = {}) {
    let closed = 0;
    let hostId = null;
    for (const s of [...this.sessions.values()]) {
      if (s.environment_id === envId) {
        hostId = s.host_id;
        this.#closeSession(s, reason);
        closed += 1;
      }
    }
    if (closeBridge && closed > 0 && hostId) {
      const client = this.daemons?.getClient?.(hostId);
      if (client && typeof client.previewCloseEnv === 'function') {
        void client.previewCloseEnv(envId).catch(err => console.warn('previewCloseEnv skipped:', err?.message ?? err));
      }
    }
    return closed;
  }

  /** Immediately revoke every preview on a host when it disconnects or is removed. */
  revokeHost(hostId, reason = 'host-disconnected') {
    let closed = 0;
    for (const s of [...this.sessions.values()]) {
      if (s.host_id === hostId) {
        this.#closeSession(s, reason);
        closed += 1;
      }
    }
    this.wsHub?.disconnectHost?.(hostId);
    return closed;
  }

  /** Look up an active preview lease for the HTTP/WS reverse proxy, enforcing TTL and live channel state. */
  resolveForProxy(previewId) {
    this.#reapExpired();
    const s = this.sessions.get(previewId);
    if (!s || s.state !== PreviewState.active) return { status: 410, code: 'preview-closed' };
    try {
      const ws = this.workspaces.get(s.principal_id, s.environment_id);
      if (!ws || ws.state !== EnvironmentState.ready || ws.connection?.state !== ChannelState.connected) {
        this.#closeSession(s, 'environment-unavailable');
        return { status: 410, code: 'environment-unavailable' };
      }
    } catch (err) {
      void err;
      this.#closeSession(s, 'workspace-removed');
      return { status: 410, code: 'workspace-removed' };
    }
    const nowMs = this.nowFn();
    s.last_activity_at = nowMs;
    s.expires_at = Math.min(nowMs + s.idle_ttl_ms, s.hard_expires_at);
    return { status: 200, session: s };
  }

  /** Open one muxed stream to the preview target via /agent-studio/preview-ws while enforcing per-preview stream quota. */
  async openTargetStream(session, { signal } = {}) {
    if (session.state !== PreviewState.active) throw new StudioError('preview-closed', 'preview lease is closed');
    const pending = session.pendingStreams ?? 0;
    if (session.activeSockets.size + pending >= PREVIEW_LIMITS.maxStreamsPerPreview) {
      throw new StudioError('preview-quota-exceeded', 'too many concurrent preview streams');
    }
    session.pendingStreams = pending + 1;
    let stream;
    try {
      const meta = { env_id: session.environment_id, kind: session.kind, port: session.target_port };
      const reopenChannel = async () => {
        const client = this.daemons?.getClient?.(session.host_id);
        if (!client || typeof client.previewChannelOpen !== 'function') {
          throw new StudioError('preview-unavailable', 'host daemon offline');
        }
        return this.wsHub.ensureHostChannel(session.host_id, client, { signal });
      };
      let mux = this.wsHub.getSession(session.host_id);
      const reused = Boolean(mux);
      if (!mux) mux = await reopenChannel();
      try {
        stream = await mux.openStream(meta, { signal });
      } catch (err) {
        if (!reused || !mux.closed || session.state !== PreviewState.active || signal?.aborted) throw err;
        const fresh = await reopenChannel();
        stream = await fresh.openStream(meta, { signal });
      }
      // I14 fail-closed revocation check: if lease closed or caller aborted while opening, destroy immediately.
      if (session.state !== PreviewState.active || signal?.aborted) {
        try { stream.destroy(); } catch { /* ignore */ }
        throw new StudioError('preview-closed', 'preview lease closed while opening stream');
      }
      session.activeSockets.add(stream);
      const untrack = () => session.activeSockets.delete(stream);
      stream.once('close', untrack);
      stream.once('error', untrack);
      return stream;
    } finally {
      session.pendingStreams = Math.max(0, (session.pendingStreams ?? 1) - 1);
    }
  }

  #closeSession(s, reason) {
    if (s.state === PreviewState.closed) { this.sessions.delete(s.preview_id); return; }
    s.state = PreviewState.closed;
    s.error_code = reason;
    this.sessions.delete(s.preview_id);
    for (const sock of [...s.activeSockets]) {
      try { sock.destroy(); } catch (err) { void err; }
    }
    s.activeSockets.clear();
    if (s.upgradeSockets) {
      for (const sock of [...s.upgradeSockets]) {
        try { sock.destroy(); } catch (err) { void err; }
      }
      s.upgradeSockets.clear();
    }
    for (const [code, rec] of this.handoffs) {
      if (rec.preview_id === s.preview_id) this.handoffs.delete(code);
    }
    this.#emit({ type: 'preview.closed', preview_id: s.preview_id, environment_id: s.environment_id, reason });
  }

  #reapExpired() {
    const nowMs = this.nowFn();
    for (const [code, rec] of this.handoffs) {
      if (nowMs > rec.expires_at) this.handoffs.delete(code);
    }
    for (const s of [...this.sessions.values()]) {
      if (s.state !== PreviewState.active) continue;
      if (nowMs >= s.expires_at || nowMs >= s.hard_expires_at) {
        this.#closeSession(s, 'preview-expired');
      }
    }
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.reapTimer);
    for (const s of [...this.sessions.values()]) this.#closeSession(s, 'server-shutdown');
    this.handoffs.clear();
    this.wsHub?.dispose?.();
  }
}
