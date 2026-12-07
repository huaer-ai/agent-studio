// Pure coordinator environment resolver & resilient model catalog helpers used by plugin.mjs (zero dsh-core imports).
import { ChannelState, StudioError } from '../store.mjs';
import { BACKEND_PROTOCOLS, PROVIDER_ROUTE } from '../profiles/schema.mjs';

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
export function createCoordinatorEnvResolver({ workspaces, daemons, profiles }) {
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
    return {
      workspace: fresh,
      daemon,
      workdir: fresh.kind === 'sandbox' ? '/workspace' : fresh.remote_root,
      container_id: fresh.container_id ?? undefined,
      ...(execProfile ? { profileContent: execProfile.content } : {}),
    };
  };
}

/** Enumerate protocol-compatible, routable models across profiles without letting bad/legacy profiles break the catalog (#4817254013, #4817352400). */
export function listCatalogModelsForBackend(profiles, principal, backend) {
  const allowed = BACKEND_PROTOCOLS[backend] ?? [];
  const items = [];
  for (const prof of profiles.list(principal)) {
    const providers = prof.content?.model_config?.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue;
    for (const [route, spec] of Object.entries(providers)) {
      if (!PROVIDER_ROUTE.test(route)) continue;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
      if (!allowed.includes(spec.api) || !Array.isArray(spec.models)) continue;
      for (const m of spec.models) {
        const id = typeof m === 'string' ? m.trim() : (m && typeof m === 'object' && typeof m.id === 'string' ? m.id.trim() : '');
        if (!id) continue;
        items.push({
          id: `${route}/${id}`,
          name: `${route}/${id}`,
          ...(m && typeof m === 'object' && Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
          ...(m && typeof m === 'object' && Array.isArray(m.reasoningEfforts) ? { reasoningEfforts: m.reasoningEfforts } : {}),
        });
      }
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

    if (hostExpectsDaemon({ store, host_id, daemons, requireDaemon })) {
      try {
        const res = await daemons.syncHostProfile(host_id);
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
