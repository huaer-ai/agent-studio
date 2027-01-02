// Pure coordinator environment resolver & resilient model catalog helpers used by plugin.mjs (zero dsh-core imports).
import { posix } from 'node:path';
import { toAnchorPath } from '../router/agent-routing.mjs';
import { ChannelState, StudioError } from '../store.mjs';
import { BACKEND_PROTOCOLS, PROVIDER_ROUTE } from '../profiles/schema.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';

// dsh 0.3 moved the login URL to the token provider. Do not write an arbitrary
// plugin-provided URL to the private file the CLI will authenticate against.
export function studioLoginUrl(ctx, origin) {
  const entries = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries);
  for (const entry of entries) {
    if (entry?.label !== 'dsh web' || entry.open !== true || typeof entry.url !== 'string' || !URL.canParse(entry.url)) continue;
    const url = new URL(entry.url);
    if (url.origin === origin && url.pathname === '/' && !url.username && !url.password && url.searchParams.get('token')) return url.href;
  }
  throw new StudioError('login-unavailable', 'The dsh web token provider did not supply a same-origin login URL');
}

function workspaceFilePath(entry, path, cwd) {
  if (!cwd || typeof path !== 'string' || !path.startsWith('/')) return path;
  const anchor = toAnchorPath(entry, entry, cwd);
  if (path !== anchor && !path.startsWith(`${anchor}/`)) return path;
  const relative = posix.relative(anchor, path);
  return relative === '..' || relative.startsWith('../') ? path : posix.join(cwd, relative);
}

function workspaceFileFs(entry, defaultCwd = entry.root) {
  return new Proxy(entry.fs, {
    get(target, method) {
      const value = Reflect.get(target, method, target);
      if (typeof value !== 'function') return value;
      if (method !== 'resolve' && method !== 'lstat') return value.bind(target);
      return (path, options, ...rest) => value.call(target, workspaceFilePath(entry, path, options?.cwd ?? defaultCwd), options, ...rest);
    },
  });
}

// In 0.3/0.4 the live WorkspaceFileScope carries the *execution* path from
// sandboxPolicy (often just /workspace). That path is neither unique nor a
// central filesystem path. Recover the canonical cwd from the trusted live
// Session, not the request. Resolve on every call so suspend/remove take effect
// immediately. Cold scopes still carry a central cwd. All binding, confinement
// and availability decisions stay in SessionRouter.
export function workspaceFileScopes(sessions, router) {
  const views = new WeakMap();
  function viewFor(entry, cwd = entry?.root) {
    if (!entry?.anchor || entry.local) return entry;
    let byCwd = views.get(entry);
    if (!byCwd) { byCwd = new Map(); views.set(entry, byCwd); }
    const key = cwd ?? entry.root;
    if (!byCwd.has(key)) {
      if (byCwd.size >= 64) byCwd.delete(byCwd.keys().next().value);
      const fs = workspaceFileFs(entry, key);
      const anchor = toAnchorPath(entry, entry, key);
      byCwd.set(key, Object.freeze({ ...entry, anchor, root: key, fs }));
    }
    return byCwd.get(key);
  }
  function forCwd(cwd) {
    const hit = router.forCwd(cwd);
    return hit && { ...hit, entry: viewFor(hit.entry, hit.cwd) };
  }

  return {
    services(sessionId) {
      const bound = router.services(sessionId);
      if (bound !== undefined || typeof sessionId !== 'string') return viewFor(bound);
      const session = sessions.get(sessionId);
      if (!session?.header?.cwd) return undefined;
      const hit = forCwd(session.header.cwd);
      return hit?.entry;
    },
    forCwd,
  };
}

export async function storedSessionCwd(persistence, sessionId, { signal } = {}) {
  try {
    const stat = await persistence?.stat?.(sessionId, signal ? { signal } : undefined);
    return stat?.header?.cwd ?? stat?.cwd;
  } catch (err) {
    void err;
    return undefined;
  }
}

function assertWorkspaceVerifiedForDispatch(ws, environment_id) {
  if (ws.tombstone === true) throw new StudioError('workspace-removed', `environment ${environment_id} has been removed`);
  if (typeof ws.error_code === 'string' && ws.error_code) {
    throw new StudioError(ws.error_code, `environment ${environment_id} is unavailable (${ws.error_code})`);
  }
  const conn = ws.connection;
  if (conn && conn.state !== ChannelState.connected) {
    const code = (typeof conn.code === 'string' && conn.code) || (conn.state === ChannelState.suspended ? 'environment-suspended' : 'environment-not-connected');
    throw new StudioError(code, `environment ${environment_id} is ${conn.state} (${code}); reconnect before dispatching`);
  }
}

/**
 * Environment resolver for AgentRunCoordinator:
 * - New dispatches (`purpose === 'dispatch'`) verify workspace identity/connection state AND current runtime
 *   profile compatibility (`assignedForExecution`) before any startAgent RPC (#4817254000, #4817352380).
 * - Control/observation operations (`attach`, `input`, `approve`, `interrupt`, prior-run replay) check ownership,
 *   host identity (refusing `host-identity-changed`), and daemon connectivity without re-checking legacy profile
 *   compatibility so active runs can always be observed or canceled.
 */
export function createCoordinatorEnvResolver({ workspaces, daemons, profiles, dshModelSync = null }) {
  return async (principal, environment_id, opts) => {
    const forDispatch = opts?.purpose === 'dispatch';
    const ws = workspaces.get(principal, environment_id);
    if (forDispatch) assertWorkspaceVerifiedForDispatch(ws, environment_id);
    else if (ws.connection?.code === 'host-identity-changed' || ws.error_code === 'host-identity-changed') {
      throw new StudioError('host-identity-changed', `host identity changed for environment ${environment_id}; verify host before controlling runs`);
    }
    const daemon = daemons.getClient(ws.host_id) ?? await daemons.ensureConnected(ws.host_id);
    const fresh = workspaces.get(principal, environment_id);
    if (forDispatch) {
      assertWorkspaceVerifiedForDispatch(fresh, environment_id);
      if (ws.generation !== undefined && fresh.generation !== undefined && fresh.generation !== ws.generation) {
        throw new StudioError(fresh.connection?.code || fresh.error_code || 'host-identity-changed', `environment ${environment_id} generation changed during dispatch`);
      }
    } else if (fresh.connection?.code === 'host-identity-changed' || fresh.error_code === 'host-identity-changed') {
      throw new StudioError('host-identity-changed', `host identity changed for environment ${environment_id}; verify host before controlling runs`);
    }
    const execProfile = forDispatch ? profiles.assignedForExecution(principal, fresh.host_id) : null;
    const effectiveProfileContent = forDispatch ? mergeDshModelsIntoProfile(execProfile?.content, dshModelSync) : undefined;
    return {
      workspace: fresh, daemon, workdir: fresh.kind === 'sandbox' ? '/workspace' : fresh.remote_root,
      container_id: fresh.container_id ?? undefined,
      ...(effectiveProfileContent ? { profileContent: effectiveProfileContent } : {}),
    };
  };
}

/** Enumerate protocol-compatible, routable models across profiles + DSH Single Source of Truth + subscription catalogs (#59). */
export function listCatalogModelsForBackend(profiles, principal, backend, { hostId, hostIds, dshModelSync = null, codeAgents = null } = {}) {
  let sourceProfiles = profiles.list(principal);
  if (hostId && typeof profiles.assigned === 'function') {
    const pid = profiles.assigned(hostId);
    sourceProfiles = pid ? sourceProfiles.filter(p => p.profile_id === pid) : [];
  } else if (Array.isArray(hostIds) && typeof profiles.assigned === 'function') {
    const boundIds = new Set(hostIds.map(id => profiles.assigned(id)).filter(Boolean));
    sourceProfiles = sourceProfiles.filter(p => boundIds.has(p.profile_id));
  }
  if (backend === 'harness:*') {
    const hids = new Set();
    for (const prof of sourceProfiles) for (const hid of Object.keys(prof.content?.harnesses ?? {})) hids.add(hid);
    if (hids.size === 0) return [];
    const baseModels = listCatalogModelsForBackend(profiles, principal, 'opencode', { hostId, hostIds, dshModelSync, codeAgents: null });
    return [...hids].flatMap(hid => [{ id: `${hid}::default`, name: `${hid} (Default)` }, ...baseModels.map(m => ({ ...m, id: `${hid}::${m.id}`, name: `${hid}: ${m.name || m.id}` }))]);
  }
  const allowed = BACKEND_PROTOCOLS[backend] ?? [];
  const items = [], seen = new Set();
  const push = item => { if (item?.id && !seen.has(item.id)) { seen.add(item.id); items.push(item); } };
  if (codeAgents?.hasAnySubscriptionAuth?.(backend)) {
    const subModels = (codeAgents.constructor?.SPECS ?? []).find(s => s.id === backend)?.subscription_models ?? [];
    for (const sm of subModels) push({ id: `subscription/${sm.id}`, name: `${sm.name || sm.id} (订阅)`, ...(sm.contextWindow ? { contextWindow: sm.contextWindow } : {}), reasoningEfforts: sm.reasoningEfforts });
  }
  for (const m of dshModelSync?.listSyncedModelsForBackend?.(backend) ?? []) {
    push({ id: m.id, name: m.name || m.id, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(m.reasoningEfforts?.length ? { reasoningEfforts: m.reasoningEfforts } : {}) });
  }

  for (const prof of sourceProfiles) {
    const providers = prof.content?.model_config?.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue;
    for (const [route, spec] of Object.entries(providers)) {
      if (!PROVIDER_ROUTE.test(route)) continue;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
      if (!allowed.includes(spec.api) || !Array.isArray(spec.models)) continue;
      for (const m of spec.models) {
        const id = typeof m === 'string' ? m.trim() : (m && typeof m === 'object' && typeof m.id === 'string' ? m.id.trim() : '');
        if (!id) continue;
        push({
          id: `${route}/${id}`,
          name: `${route}/${id}`,
          ...(m && typeof m === 'object' && Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
          ...(m && typeof m === 'object' && Array.isArray(m.reasoningEfforts) ? { reasoningEfforts: m.reasoningEfforts } : {}),
        });
      }
    }
  }
  if (backend === 'opencode' && codeAgents?.getOpencodeBuiltinModels) {
    const scopeIds = hostId ? [hostId] : hostIds;
    for (const bm of codeAgents.getOpencodeBuiltinModels(scopeIds, principal)) {
      push({ id: bm.id, name: `${bm.name || bm.id} (Free)`, ...(bm.contextWindow ? { contextWindow: bm.contextWindow } : {}), reasoningEfforts: bm.reasoningEfforts });
    }
  }
  return items;
}

const PENDING_SYNC_REASONS = new Set(['daemon-not-connected', 'sync-contention']);

export function emptyHostSyncReport() {
  return { central_saved: true, all_synced: true, synced: [], pending: [], failed: [], hosts: [] };
}

function hostExpectsDaemon({ store, host_id, daemons, requireDaemon }) {
  if (!daemons?.syncHostProfile) return false;
  if (requireDaemon || typeof daemons.getClient !== 'function') return true;
  if (daemons.getClient(host_id)) return true;
  if (!store?.db) return true;
  const row = store.db.prepare('SELECT daemon_sha256, tools_json FROM hosts WHERE host_id=?').get(host_id);
  if (!row) return true;
  if (row.daemon_sha256) return true;
  try { return JSON.parse(row.tools_json ?? '{}')?.reverse_ws === true; }
  catch (err) { void err; return false; }
}

/**
 * Propagate committed central profile/credential changes to bound hosts without rolling back
 * central state or other hosts, returning per-host synced/pending/failed status (#15).
 */
export function createHostProfileSyncer({ profiles, daemons, workspaces, store, logger } = {}) {
  async function syncOneHost(host_id, { reconnect, principal, requireDaemon = false }) {
    try {
      if (profiles?.refresh) await profiles.refresh(host_id);
    } catch (err) {
      return {
        host_id,
        status: 'failed',
        phase: 'refresh',
        code: typeof err?.code === 'string' ? err.code : 'profile-refresh-failed',
        message: err?.message ?? String(err),
        retryable: true,
        retry_method: 'daemon.sync_profile',
      };
    }

    let status = 'synced';
    let digest;
    let reason;
    let phase;
    let code;
    let message;
    let warnings;
    let failed_plugins;

    if (hostExpectsDaemon({ store, host_id, daemons, requireDaemon })) {
      try {
        const res = await daemons.syncHostProfile(host_id);
        if (Array.isArray(res?.warnings) && res.warnings.length > 0) warnings = res.warnings;
        const hardFailures = Array.isArray(res?.plugin_failures)
          ? res.plugin_failures.filter(f => f && !f.reused_cache)
          : [];
        if (res?.synced === false) {
          reason = typeof res.reason === 'string' && res.reason ? res.reason : 'daemon-sync-failed';
          if (PENDING_SYNC_REASONS.has(reason)) {
            status = 'pending';
          } else {
            status = 'failed';
            phase = 'daemon_sync';
            code = reason;
            message = typeof res.message === 'string' && res.message ? res.message : `host profile sync did not complete (${reason})`;
          }
        } else if (hardFailures.length > 0) {
          if (res?.digest) digest = res.digest;
          status = 'failed';
          phase = 'plugin_sync';
          code = 'plugin-fetch-failed';
          failed_plugins = hardFailures.map(f => f.name).filter(Boolean);
          message = hardFailures.map(f => `${f.name}: ${f.error || f.reason || 'fetch failed'}`).join('; ');
        } else if (res?.digest) {
          digest = res.digest;
        }
      } catch (err) {
        status = 'failed';
        phase = 'daemon_sync';
        code = typeof err?.code === 'string' ? err.code : 'daemon-sync-failed';
        message = err?.message ?? String(err);
      }
    }

    if (reconnect && status !== 'failed' && workspaces?.reconnectHost) {
      try {
        await workspaces.reconnectHost(host_id);
      } catch (err) {
        status = 'failed';
        phase = 'reconnect';
        code = typeof err?.code === 'string' ? err.code : 'workspace-reconnect-failed';
        message = err?.message ?? String(err);
      }
    }

    const entry = {
      host_id,
      status,
      ...(digest ? { digest } : {}),
      ...(reason ? { reason } : {}),
      ...(phase ? { phase } : {}),
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      ...(warnings ? { warnings } : {}),
      ...(failed_plugins ? { failed_plugins } : {}),
      ...(status !== 'synced' ? { retryable: true, retry_method: 'daemon.sync_profile' } : {}),
    };
    if (status !== 'synced') {
      logger?.warn?.('agent-studio: profile sync %s for host %s (%s)', status, host_id, code ?? reason ?? message ?? 'unknown');
      store?.audit?.(principal ?? store.principal, 'host.profile_sync', host_id, status, {
        ...(phase ? { phase } : {}),
        ...(reason ? { reason } : {}),
        ...(code ? { code } : {}),
      });
    }
    return entry;
  }

  return async function syncBoundHosts(hostIds, { reconnect = false, principal, requireDaemon = false } = {}) {
    const unique = [...new Set((hostIds ?? []).filter(id => typeof id === 'string' && id.length > 0))];
    if (unique.length === 0) return emptyHostSyncReport();
    const hosts = await Promise.all(unique.map(host_id => syncOneHost(host_id, { reconnect, principal, requireDaemon })));
    return {
      central_saved: true,
      all_synced: hosts.every(h => h.status === 'synced'),
      synced: hosts.filter(h => h.status === 'synced').map(h => h.host_id),
      pending: hosts.filter(h => h.status === 'pending').map(h => h.host_id),
      failed: hosts.filter(h => h.status === 'failed').map(h => h.host_id),
      hosts,
    };
  };
}

const ENDPOINT_SEGMENT = /^[A-Za-z0-9_$.-]+$/;
const DEFAULT_MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;

function parseRpcEndpoint(channel, rawUrl) {
  const raw = typeof rawUrl === 'string' ? rawUrl : '/';
  if (!raw.startsWith('/')) return undefined;
  const q = raw.indexOf('?');
  const pathname = q >= 0 ? raw.slice(0, q) : raw;
  if (!pathname.startsWith(`${channel}/`)) return undefined;
  const endpoint = pathname.slice(channel.length + 1);
  if (endpoint.split('/').some(seg => seg === '' || seg === '.' || seg === '..' || !ENDPOINT_SEGMENT.test(seg))) return undefined;
  return endpoint;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    req.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error('request body too large');
        err.statusCode = 413;
        finish(err);
        req.resume?.();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => finish(err));
    req.on('aborted', () => {
      const err = new Error('request aborted');
      err.aborted = true;
      finish(err);
    });
  });
}

function sendJson(res, payload) {
  if (res.writableEnded) return;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

/**
 * Mount the authenticated owner RPC channel via `ctx.connection.rpc.handle`.
 * Falls back to `ctx.webServer` gated by `ctx.connection.admit` if the active
 * `dsh` profile's `connection` entry omits `webServer` from its `inject` list.
 */
export function mountOwnerRpc(ctx, channel, handler, { maxBodyBytes = DEFAULT_MAX_RPC_BODY_BYTES } = {}) {
  try {
    return ctx.connection.rpc.handle(channel, handler);
  } catch (err) {
    if (typeof err?.message !== 'string' || !err.message.includes('cannot get property "webServer" without inject')) {
      throw err;
    }
    ctx.logger?.info?.('agent-studio: mounting %s directly on webServer (connection entry lacks webServer inject)', channel);
    return ctx.webServer.register({
      kind: 'prefix',
      path: channel,
      handler: async (req, res) => {
        const fetchSite = String(req.headers?.['sec-fetch-site'] ?? '').trim().toLowerCase();
        if (fetchSite === 'cross-site' || fetchSite === 'same-site') { res.writeHead(403); res.end('forbidden'); return; }
        const admission = ctx.connection.admit(req);
        if (admission?.peer?.principal?.kind !== 'owner' || 'rejection' in admission) {
          const status = typeof admission?.rejection === 'number' ? admission.rejection : 403;
          res.writeHead(status);
          res.end(status === 401 ? 'unauthorized' : 'forbidden');
          return;
        }
        const endpoint = parseRpcEndpoint(channel, req.url);
        if (req.method !== 'POST' || endpoint === undefined) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          res.writeHead(415);
          res.end('content type must be application/json');
          return;
        }
        let raw;
        try {
          raw = await readJsonBody(req, maxBodyBytes);
        } catch (readErr) {
          if (readErr?.aborted || res.writableEnded) return;
          const status = readErr?.statusCode === 413 ? 413 : 400;
          res.writeHead(status);
          res.end(status === 413 ? 'request body too large' : 'failed to read body');
          return;
        }
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          res.writeHead(400);
          res.end('body is not JSON');
          return;
        }
        if (body === null || typeof body !== 'object' || body.type !== 'client-request'
          || typeof body.rpcId !== 'string' || body.rpcId.length === 0 || typeof body.method !== 'string') {
          sendJson(res, {
            type: 'server-response',
            rpcId: typeof body?.rpcId === 'string' && body.rpcId.length > 0 ? body.rpcId : 'invalid-request',
            result: { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } } },
          });
          return;
        }
        if (body.method !== endpoint) {
          sendJson(res, {
            type: 'server-response',
            rpcId: body.rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/bad-request',
                message: `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
                details: { issues: [] },
              },
            },
          });
          return;
        }
        const abort = new AbortController();
        res.on('close', () => { if (!res.writableEnded) abort.abort(); });
        try {
          const result = await handler(endpoint, body.payload, abort.signal, admission.peer);
          sendJson(res, { type: 'server-response', rpcId: body.rpcId, result });
        } catch (handlerErr) {
          ctx.logger?.error?.('agent-studio RPC fallback error: %s', handlerErr?.message ?? handlerErr);
          if (!res.writableEnded) { res.writeHead(500); res.end('internal server error'); }
        }
      },
    });
  }
}
