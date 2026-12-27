// One-liner zero-SSH host onboarding (download and verify bootstrap.sh before running bash):
// issues short-lived single-use tokens, serves the matching static Go Host Daemon binary (amd64/arm64),
// registers the host back into dsh to mint a persistent per-host Bearer token, and starts the persistent
// Go Host Daemon connecting outbound via Reverse WebSocket (/agent-studio/daemon-ws) — zero SSH, zero Node.js!
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HostArch, StudioError, requireThat } from '../store.mjs';
import { HOST_NAME, HOST_TAG } from '../providers/host-view.mjs';
import { binaryDigest } from './daemon-deployer.mjs';
import { BOOTSTRAP_HINTS, cleanOrigin, renderBootstrapCommand, renderBootstrapScript, wsUrlFromOrigin } from './bootstrap-script.mjs';

const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_TOKENS = 32;
const MAX_CALLBACK_BYTES = 64 * 1024;
const SSH_ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/;
const PERSIST_MODES = new Set(['systemd-system', 'systemd-user-linger', 'systemd-user-no-linger', 'nohup']);
const BIN_BY_ARCH = Object.freeze({
  [HostArch.amd64]: 'agent-studio-daemon-linux-amd64',
  [HostArch.arm64]: 'agent-studio-daemon-linux-arm64',
});

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function normalizeTags(tags) {
  if (tags === undefined) return [];
  requireThat(Array.isArray(tags) && tags.length <= 20, 'invalid-tags');
  return [...new Set(tags.map(t => {
    requireThat(typeof t === 'string' && HOST_TAG.test(t), 'invalid-tags');
    return t;
  }))].sort();
}

function sanitizeRemoteHost(remoteAddress) {
  const raw = String(remoteAddress ?? '').trim().replace(/^::ffff:/i, '');
  if (!raw) return '';
  if (raw.includes(':')) {
    const clean = raw.replace(/[^a-fA-F0-9:.]/g, '');
    return clean ? clean.replace(/:/g, '-') : '';
  }
  return raw.replace(/[^a-zA-Z0-9._-]/g, '');
}

export class BootstrapService {
  constructor({ hosts, profiles, daemons, daemonHub, distDir, getOrigin, syncBoundHosts = async () => {} }) {
    Object.assign(this, { hosts, profiles, daemons, daemonHub, distDir, getOrigin, syncBoundHosts });
    this.tokens = new Map();
    this.registerChains = new Map();
  }

  #serializeHost(principal, name, fn) {
    const key = `${principal}\0${name}`;
    const prev = this.registerChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.registerChains.set(key, next);
    const cleanup = () => { if (this.registerChains.get(key) === next) this.registerChains.delete(key); };
    next.then(cleanup, cleanup);
    return next;
  }

  #prune() {
    const t = Date.now();
    for (const [k, entry] of this.tokens) {
      if (entry.expiresAt <= t) this.tokens.delete(k);
    }
  }

  #digests() {
    const out = {};
    for (const [arch, file] of Object.entries(BIN_BY_ARCH)) {
      const p = join(this.distDir, file);
      if (existsSync(p)) out[arch] = binaryDigest(p);
    }
    return out;
  }

  #findToken(raw) {
    this.#prune();
    if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) return undefined;
    for (const [key, entry] of this.tokens) {
      if (safeEqual(key, raw)) return { key, entry };
    }
    return undefined;
  }

  /** Revoke all unexpired bootstrap tokens issued for a host name (called on host.remove, #53/#62). */
  revokeForHost(name, principal) {
    for (const [key, entry] of this.tokens) {
      if (entry.name === name && (!principal || entry.principal === principal)) this.tokens.delete(key);
    }
  }

  #existingHostSummary(principal, name) {
    if (typeof this.hosts?.describeExistingByName === 'function') return this.hosts.describeExistingByName(principal, name);
    const snap = this.hosts?.captureBootstrapSnapshot?.(principal, name);
    if (!snap?.host) return null;
    return { host_id: snap.host.host_id, name: snap.host.name, identity: snap.host.identity ?? null, workspace_count: 0 };
  }

  #assertCanUseName(principal, name, replaceHost) {
    if (replaceHost === true) return;
    const existing = this.#existingHostSummary(principal, name);
    if (!existing) return;
    const idPrefix = existing.identity ? existing.identity.slice(0, 12) : 'none';
    throw new StudioError(
      'host-name-taken',
      `host "${name}" already exists (host_id=${existing.host_id}, identity=${idPrefix}, workspaces=${existing.workspace_count ?? 0}); pass replace_host: true to replace it`,
    );
  }

  issueToken(principal, { name, alias, tags = [], profile_id, origin, allow_insecure = false, replace_host = false } = {}) {
    requireThat(typeof name === 'string' && HOST_NAME.test(name), 'invalid-host-name');
    if (alias !== undefined && alias !== '') requireThat(typeof alias === 'string' && SSH_ALIAS.test(alias), 'invalid-ssh-alias');
    if (profile_id && this.profiles) {
      if (typeof this.profiles.getForExecution === 'function') this.profiles.getForExecution(principal, profile_id);
      else this.profiles.get(principal, profile_id);
    }
    const cleanTags = normalizeTags(tags);
    const digests = this.#digests();
    requireThat(Object.keys(digests).length > 0, 'daemon-binary-missing', 'no static Go Host Daemon binaries found in daemon/dist (run: make -C daemon verify-static)');
    const { origin: resolvedOrigin, insecure } = cleanOrigin(origin ?? this.getOrigin(), { allowInsecure: allow_insecure === true });
    // #173: refuse silent host-name takeover unless the caller explicitly confirmed replacing the existing host.
    this.#assertCanUseName(principal, name, replace_host === true);

    this.#prune();
    requireThat(this.tokens.size < MAX_ACTIVE_TOKENS, 'too-many-bootstrap-tokens', `maximum ${MAX_ACTIVE_TOKENS} active bootstrap tokens reached; wait for existing tokens to expire`);
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    // #137: correlate a registration without deriving the public receipt from the single-use token.
    const registration_id = randomUUID();
    this.tokens.set(token, {
      registration_id, principal, name, alias: alias || null, tags: cleanTags, profile_id: profile_id || null,
      origin: resolvedOrigin, allow_insecure: insecure && allow_insecure === true, replace_host: replace_host === true, digests, expiresAt,
    });
    const script_url = `${resolvedOrigin}/agent-studio/bootstrap.sh?token=${token}`;
    return {
      registration_id,
      token, expires_at: new Date(expiresAt).toISOString(), origin: resolvedOrigin, ws_url: wsUrlFromOrigin(resolvedOrigin),
      script_url, command: renderBootstrapCommand(script_url, this.renderScript(token)), available_arches: Object.keys(digests),
      ...(insecure ? { insecure_transport: true } : {}),
    };
  }

  renderScript(rawToken) {
    const hit = this.#findToken(rawToken);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid or expired');
    return renderBootstrapScript(hit.entry, rawToken);
  }

  binaryForToken(rawToken, arch) {
    const hit = this.#findToken(rawToken);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid or expired');
    const filename = BIN_BY_ARCH[arch];
    requireThat(filename !== undefined, 'unsupported-host-arch');
    const fullPath = join(this.distDir, filename);
    requireThat(existsSync(fullPath), 'daemon-binary-missing');
    return { fullPath, filename };
  }

  async completeCallback(payload, remoteAddress) {
    requireThat(payload !== null && typeof payload === 'object' && !Array.isArray(payload), 'invalid-input');
    const hit = this.#findToken(payload.token);
    requireThat(hit !== undefined, 'unauthorized', 'bootstrap token invalid, expired, or already used');
    const { entry } = hit;

    // Validate callback fields BEFORE consuming the single-use token (#62).
    const arch = payload.arch;
    const expectedSha = entry.digests[arch];
    requireThat(expectedSha !== undefined, 'unsupported-host-arch', `unsupported arch: ${String(arch)}`);
    requireThat(payload.daemon_sha256 === expectedSha, 'daemon-digest-mismatch', 'reported daemon sha256 does not match central release');
    requireThat(typeof payload.identity === 'string' && /^[a-f0-9]{64}$/.test(payload.identity), 'invalid-host-identity');
    const ws_url = wsUrlFromOrigin(entry.origin);

    const cleanRemoteIp = sanitizeRemoteHost(remoteAddress);
    const sshUser = typeof payload.ssh_user === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(payload.ssh_user) ? payload.ssh_user : '';
    const hostFallback = typeof payload.hostname === 'string' && SSH_ALIAS.test(payload.hostname) ? payload.hostname : entry.name;
    const rawFallback = cleanRemoteIp ? (sshUser ? `${sshUser}@${cleanRemoteIp}` : cleanRemoteIp) : hostFallback;
    const alias = entry.alias ?? (SSH_ALIAS.test(rawFallback) ? rawFallback : entry.name);

    const rawTools = payload.tools && typeof payload.tools === 'object' ? payload.tools : {};
    const absTool = key => (typeof rawTools[key] === 'string' && rawTools[key].startsWith('/') && !/[\0\r\n]/.test(rawTools[key])
      ? { [key]: rawTools[key].slice(0, 1024) } : {});
    const persistenceMode = typeof payload.persistence_mode === 'string' && PERSIST_MODES.has(payload.persistence_mode) ? payload.persistence_mode : undefined;
    const tools = {
      registration_id: entry.registration_id,
      ...absTool('rg'), ...absTool('git'), ...absTool('claude'), ...absTool('codex'), ...absTool('agy'), ...absTool('opencode'),
      ...(persistenceMode ? { persistence_mode: persistenceMode } : {}),
    };
    this.tokens.delete(hit.key);

    // Serialize same-(principal, name) callbacks & defer all durable commits until credentials + token staging succeed (#4817352390, #4817453269, #4817540788).
    return this.#serializeHost(entry.principal, entry.name, async () => {
      const validateProfile = () => {
        if (!entry.profile_id || !this.profiles) return;
        if (typeof this.profiles.getForExecution === 'function') this.profiles.getForExecution(entry.principal, entry.profile_id);
        else this.profiles.get(entry.principal, entry.profile_id);
      };
      validateProfile();
      const hasCustomAssign = Boolean(this.profiles && Object.hasOwn(this.profiles, 'assign'));
      const hasCustomIssue = Boolean(this.daemonHub && Object.hasOwn(this.daemonHub, 'issueHostToken'));
      const canAtomic = !hasCustomAssign && !hasCustomIssue
        && (!entry.profile_id || !this.profiles || (typeof this.profiles.prepareAssignment === 'function' && typeof this.profiles.writeAssignmentInTx === 'function'))
        && (!this.daemonHub || typeof this.daemonHub.stageHostToken === 'function');
      const regPayload = {
        name: entry.name, alias, tags: entry.tags, identity: payload.identity,
        hostname: typeof payload.hostname === 'string' ? payload.hostname.slice(0, 255) : null,
        platform: typeof payload.platform === 'string' ? payload.platform.slice(0, 128) : null,
        arch, daemon_sha256: expectedSha, docker_ready: payload.docker_ready === true, docker_rootless: payload.rootless === true,
        managed_config_dir: typeof payload.managed_config_dir === 'string' ? payload.managed_config_dir.slice(0, 1024) : null,
        node_path: typeof payload.node_path === 'string' && payload.node_path ? payload.node_path.slice(0, 1024) : null,
        node_version: typeof payload.node_version === 'string' && payload.node_version ? payload.node_version.slice(0, 64) : null,
        tools, deferSideEffects: true,
      };
      if (canAtomic) {
        if (entry.profile_id && this.profiles) await this.profiles.prepareAssignment(entry.principal, entry.profile_id);
        validateProfile();
        const prevSnapshot = this.hosts.captureBootstrapSnapshot?.(entry.principal, entry.name) ?? null;
        if (prevSnapshot && entry.replace_host !== true) this.#assertCanUseName(entry.principal, entry.name, false);
        const targetHostId = prevSnapshot?.host?.host_id ?? `host-${randomUUID()}`;
        const changed = Boolean(prevSnapshot && prevSnapshot.host.identity !== null && prevSnapshot.host.identity !== payload.identity);
        const nextGen = prevSnapshot ? prevSnapshot.host.generation + (changed ? 1 : 0) : 1;
        const staged = this.daemonHub ? this.daemonHub.stageHostToken(targetHostId) : null;
        let host;
        try {
          host = await this.hosts.registerBootstrapped(entry.principal, {
            ...regPayload, hostId: targetHostId, tokenHash: staged?.hash,
            onTransaction: entry.profile_id && this.profiles
              ? hid => { this.profiles.writeAssignmentInTx(entry.principal, hid, entry.profile_id); }
              : undefined,
          });
        } catch (err) { staged?.rollback(); throw err; }
        staged?.commit();
        if (changed) { try { await this.hosts.finalizeIdentityChange?.(host.host_id, nextGen); } catch (finErr) { console.warn('bootstrap identity finalize failed', finErr); } }
        if (entry.profile_id && this.profiles) {
          try { this.profiles.notifyAssignmentChange?.(prevSnapshot?.profile?.profile_id ?? null, entry.profile_id); } catch (catErr) { console.warn('bootstrap catalog notify failed', catErr); }
          await this.profiles.refresh(host.host_id);
          try { await this.profiles.onChange?.([host.host_id]); } catch (chErr) { console.warn('bootstrap profile onChange failed', chErr); }
        }
        return { ...host, host_token: staged?.token ?? null, ws_url, ...(persistenceMode ? { persistence_mode: persistenceMode } : {}) };
      }
      const prevSnapshot = this.hosts.captureBootstrapSnapshot?.(entry.principal, entry.name) ?? null;
      if (prevSnapshot && entry.replace_host !== true) this.#assertCanUseName(entry.principal, entry.name, false);
      const host = await this.hosts.registerBootstrapped(entry.principal, regPayload);
      const written = { tags_json: JSON.stringify(entry.tags), profile_id: entry.profile_id ?? undefined };
      const changed = Boolean(prevSnapshot && prevSnapshot.host.identity !== null && prevSnapshot.host.identity !== payload.identity);
      const nextGen = prevSnapshot ? prevSnapshot.host.generation + (changed ? 1 : 0) : 1;
      let host_token = null;
      try {
        if (entry.profile_id && this.profiles) await this.profiles.assign(entry.principal, host.host_id, entry.profile_id);
        host_token = this.daemonHub ? this.daemonHub.issueHostToken(host.host_id) : null;
      } catch (err) {
        try {
          if (typeof this.hosts.restoreBootstrapSnapshot === 'function') await this.hosts.restoreBootstrapSnapshot(entry.principal, host.host_id, prevSnapshot, written);
          else if (!prevSnapshot) await this.hosts.remove?.(entry.principal, host.host_id);
          if (!prevSnapshot) {
            this.daemons?.disconnectHost?.(host.host_id);
            this.daemonHub?.revokeHostToken?.(host.host_id);
            this.revokeForHost(entry.name, entry.principal);
          }
        } catch (rbErr) { console.warn('bootstrap rollback host restore failed', rbErr); }
        try {
          if (!prevSnapshot) this.profiles?.dropHost?.(host.host_id);
          else {
            await this.profiles?.refresh?.(host.host_id);
            if (entry.profile_id && prevSnapshot.profile?.profile_id !== entry.profile_id) {
              this.profiles?.notifyAssignmentChange?.(entry.profile_id, prevSnapshot.profile?.profile_id ?? null);
              await this.profiles?.onChange?.([host.host_id]);
            }
          }
        } catch (profErr) { console.warn('bootstrap rollback profile restore failed', profErr); }
        throw err;
      }
      if (changed) { try { await this.hosts.finalizeIdentityChange?.(host.host_id, nextGen); } catch (finErr) { console.warn('bootstrap identity finalize failed', finErr); } }
      return { ...host, host_token, ws_url, ...(persistenceMode ? { persistence_mode: persistenceMode } : {}) };
    });
  }
}

const CALLBACK_READ_TIMEOUT_MS = 10_000;

function readJsonBody(req, limit = MAX_CALLBACK_BYTES, timeoutMs = CALLBACK_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false;
    const chunks = [];
    const finish = (fn, val) => { if (done) return; done = true; clearTimeout(timer); fn(val); };
    const timer = setTimeout(() => { req.destroy(); finish(reject, new StudioError('bad-request', 'request body read timeout')); }, timeoutMs);
    timer.unref?.();
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > limit) { req.destroy(); finish(reject, new StudioError('payload-too-large', `body exceeds ${limit} bytes`)); return; }
      chunks.push(chunk);
    });
    req.on('aborted', () => finish(reject, new StudioError('bad-request', 'request aborted')));
    req.on('error', err => finish(reject, new StudioError('bad-request', err.message)));
    req.on('end', () => {
      if (done) return;
      try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(reject, new StudioError('invalid-json', 'body must be valid JSON')); }
    });
  });
}

function respondError(res, err) {
  const code = err instanceof StudioError ? err.code : 'internal';
  res.statusCode = code === 'unauthorized' ? 401 : code === 'payload-too-large' ? 413 : 400;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  const message = Object.hasOwn(BOOTSTRAP_HINTS, code) ? BOOTSTRAP_HINTS[code] : BOOTSTRAP_HINTS.internal;
  res.end(JSON.stringify({ ok: false, error: { code: `agent-studio/${code}`, message } }));
}

function extractBootstrapToken(req) {
  const auth = String(req?.headers?.authorization ?? '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return new URL(req.url ?? '/', 'http://localhost').searchParams.get('token');
}

export function installBootstrapRoutes({ webServer, bootstrap }) {
  // Machine requests cannot carry a browser session. Each handler verifies its own bootstrap token.
  const disposers = [];
  disposers.push(webServer.register({
    kind: 'exact', auth: 'anonymous', path: '/agent-studio/bootstrap.sh',
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
      try {
        const script = bootstrap.renderScript(extractBootstrapToken(req));
        res.statusCode = 200; res.setHeader('content-type', 'text/x-shellscript; charset=utf-8'); res.setHeader('cache-control', 'no-store');
        res.end(req.method === 'HEAD' ? undefined : script);
      } catch (err) { respondError(res, err); }
    },
  }));
  for (const [arch, file] of Object.entries(BIN_BY_ARCH)) {
    disposers.push(webServer.register({
      kind: 'exact', auth: 'anonymous', path: `/agent-studio/bin/${file}`,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
        try {
          const { fullPath } = bootstrap.binaryForToken(extractBootstrapToken(req), arch);
          const stat = statSync(fullPath);
          res.statusCode = 200; res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-length', String(stat.size)); res.setHeader('cache-control', 'no-store');
          if (req.method === 'HEAD') { res.end(); return; }
          const stream = createReadStream(fullPath);
          stream.on('error', err => { if (!res.headersSent) respondError(res, err); else res.destroy(err); });
          res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
          stream.pipe(res);
        } catch (err) { respondError(res, err); }
      },
    }));
  }
  disposers.push(webServer.register({
    kind: 'exact', auth: 'anonymous', path: '/agent-studio/register-callback',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.statusCode = 405; res.end('method not allowed'); return; }
      try {
        const result = await bootstrap.completeCallback(await readJsonBody(req), req.socket?.remoteAddress);
        res.statusCode = 200; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', 'no-store');
        res.end(JSON.stringify({
          ok: true, host_id: result.host_id, name: result.name, state: result.state, transport: result.transport,
          arch: result.arch, docker_ready: result.docker_ready, host_token: result.host_token, ws_url: result.ws_url,
          ...(result.persistence_mode ? { persistence_mode: result.persistence_mode } : {}),
        }));
      } catch (err) { respondError(res, err); }
    },
  }));
  return () => { for (const dispose of disposers) dispose(); };
}
