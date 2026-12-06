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
