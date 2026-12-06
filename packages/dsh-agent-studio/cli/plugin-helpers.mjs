// Pure coordinator environment resolver & resilient model catalog helpers used by plugin.mjs (zero dsh-core imports).
import { BACKEND_PROTOCOLS } from '../profiles/profile-service.mjs';

/**
 * Environment resolver for AgentRunCoordinator:
 * - New dispatches (`purpose === 'dispatch'`) enforce current runtime profile compatibility (`assignedForExecution`).
 * - Control/observation operations (`attach`, `input`, `approve`, `interrupt`, prior-run replay) check ONLY ownership,
 *   environment identity and daemon connectivity so active runs can always be observed or canceled (#4817254000).
 */
export function createCoordinatorEnvResolver({ workspaces, daemons, profiles }) {
  return async (principal, environment_id, opts) => {
    const ws = workspaces.get(principal, environment_id);
    const daemon = daemons.getClient(ws.host_id) ?? await daemons.ensureConnected(ws.host_id);
    const fresh = workspaces.get(principal, environment_id);
    const execProfile = opts?.purpose === 'dispatch' ? profiles.assignedForExecution(principal, fresh.host_id) : null;
    return {
      workspace: fresh,
      daemon,
      workdir: fresh.kind === 'sandbox' ? '/workspace' : fresh.remote_root,
      container_id: fresh.container_id ?? undefined,
      ...(execProfile ? { profileContent: execProfile.content } : {}),
    };
  };
}

/** Enumerate protocol-compatible models across profiles without letting one bad/legacy profile break the catalog (#4817254013). */
export function listCatalogModelsForBackend(profiles, principal, backend) {
  const allowed = BACKEND_PROTOCOLS[backend] ?? [];
  const items = [];
  for (const prof of profiles.list(principal)) {
    const providers = prof.content?.model_config?.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue;
    for (const [route, spec] of Object.entries(providers)) {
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
