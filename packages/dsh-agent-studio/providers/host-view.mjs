// Pure host projection, validation & identity-boundary helpers shared by HostProvider, DaemonHub, DaemonDeployer and WorkspaceProvider.
import { EnvironmentState, HostArch, HostState, now, requireThat } from '../store.mjs';

export const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const HOST_TAG = /^[a-z0-9][a-z0-9_.:-]{0,31}$/;
export const HOST_IDENTITY_CHANGED = 'host-identity-changed';
const MAX_TAGS = 32;

export const isIdentityUnverified = host => host?.error_code === HOST_IDENTITY_CHANGED;

export function parseToolsJson(raw) {
  try {
    const parsed = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/** Read { [workspace_id]: priorHostIdentity } pending manual confirmation after host identity replacement (#173). */
export function readPendingIdentityWorkspaces(toolsJson) {
  const raw = parseToolsJson(toolsJson).pending_identity_workspaces;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, ident] of Object.entries(raw)) {
    if (typeof id === 'string' && typeof ident === 'string' && ident.length > 0) out[id] = ident;
  }
  return out;
}

/**
 * Compute updated pending_identity_workspaces when a host switches from prevIdentity to nextIdentity (#173).
 * Existing non-removed workspaces keep their earliest unverified identity (so A->B->C still remembers A).
 * If the host returns to a workspace's original identity (B->A), that workspace clears automatically.
 */
export function mergePendingIdentityWorkspaces(existingToolsJson, workspaceIds, prevIdentity, nextIdentity) {
  const map = readPendingIdentityWorkspaces(existingToolsJson);
  for (const id of workspaceIds) {
    if (!Object.hasOwn(map, id) && prevIdentity) map[id] = prevIdentity;
  }
  for (const [id, orig] of Object.entries(map)) {
    if (orig === nextIdentity) delete map[id];
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

/** Compute updated pending_identity_workspaces for a host row inside an active SQLite transaction (#173). */
export function nextPendingIdentityWorkspaces(db, hostId, existingToolsJson, prevIdentity, nextIdentity) {
  const changed = prevIdentity !== null && prevIdentity !== undefined && prevIdentity !== nextIdentity;
  const wsIds = changed
    ? db.prepare('SELECT workspace_id FROM workspaces WHERE host_id=? AND state!=?').all(hostId, EnvironmentState.removed).map(r => r.workspace_id)
    : [];
  return mergePendingIdentityWorkspaces(existingToolsJson, wsIds, changed ? prevIdentity : null, nextIdentity);
}

/** Whether workspace_id is blocked from automatic reconnection onto a host whose identity was replaced (#173). */
export function workspaceAwaitingIdentityConfirmation(hostRow, workspaceId) {
  if (!hostRow) return false;
  const prior = readPendingIdentityWorkspaces(hostRow.tools_json)[workspaceId];
  return typeof prior === 'string' && prior !== hostRow.identity;
}

/** Remove one workspace_id from a host's pending_identity_workspaces marker (on explicit reconnect or removal). */
export function clearPendingIdentityWorkspace(db, hostId, workspaceId, expectedIdentity) {
  const row = db.prepare('SELECT identity, tools_json FROM hosts WHERE host_id=?').get(hostId);
  if (!row) return false;
  if (expectedIdentity !== undefined && row.identity !== expectedIdentity) return false;
  const tools = parseToolsJson(row.tools_json);
  if (!tools.pending_identity_workspaces || !Object.hasOwn(tools.pending_identity_workspaces, workspaceId)) return true;
  delete tools.pending_identity_workspaces[workspaceId];
  if (Object.keys(tools.pending_identity_workspaces).length === 0) delete tools.pending_identity_workspaces;
  db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(JSON.stringify(tools), hostId);
  return true;
}

/** Partition candidate hosts for rank() before live resource probing (pure read-only helper). */
export function partitionRankHosts(hosts, needDocker) {
  const ready = [];
  const excluded = [];
  for (const host of hosts) {
    if (host.state !== HostState.ready) {
      excluded.push({ host_id: host.host_id, name: host.name, reason: 'not-ready', detail: host.state });
    } else if (isIdentityUnverified(host)) {
      excluded.push({ host_id: host.host_id, name: host.name, reason: 'identity-changed', detail: host.error_code });
    } else if (needDocker && !host.docker_ready) {
      excluded.push({ host_id: host.host_id, name: host.name, reason: 'docker-unavailable', detail: 'docker not ready' });
    } else {
      ready.push(host);
    }
  }
  return { ready, excluded };
}

/** Score and sort probed host candidates for rank() (pure read-only helper). */
export function finalizeRankCandidates(probed, load, headroomFn, excluded) {
  const candidates = [];
  for (const entry of probed) {
    if (entry.failure) {
      excluded.push({ host_id: entry.host.host_id, name: entry.host.name, reason: 'unreachable', detail: String(entry.failure.code ?? entry.failure.message ?? 'ssh failed').slice(0, 120) });
      continue;
    }
    const { score, unknown } = headroomFn(entry.resources);
    candidates.push({
      host_id: entry.host.host_id, name: entry.host.name, tags: entry.host.tags,
      score, unknown, workspaces: load.get(entry.host.host_id) ?? 0, resources: entry.resources,
    });
  }
  candidates.sort((a, b) => (a.unknown - b.unknown) || (b.score - a.score) || (a.workspaces - b.workspaces) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return candidates;
}

/**
 * Record a host identity mismatch at most once per mismatch episode (#84, #172).
 * Never touches hosts.state (K4). Only the first transition into host-identity-changed increments generation.
 */
export function recordIdentityMismatchOnce(store, { host_id, principal_id, expected, found, transport, auditRepeated = true }) {
  const details = { expected: String(expected ?? '').slice(0, 12), found: String(found ?? '').slice(0, 12), ...(transport ? { transport } : {}) };
  return store.transaction(() => {
    const current = store.db.prepare('SELECT identity, generation, error_code FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
    if (!current || current.identity !== expected || (found && current.identity === found)) {
      return { nextGen: null, repeated: true, stale: true };
    }
    const repeated = current.error_code === HOST_IDENTITY_CHANGED;
    if (repeated) {
      if (auditRepeated) store.audit(principal_id, 'host.identity', host_id, 'mismatch', details);
      return { nextGen: current.generation ?? 1, repeated: true, stale: false };
    }
    const nextGen = (current.generation ?? 1) + 1;
    store.db.prepare('UPDATE hosts SET generation=?,error_code=?,updated_at=? WHERE host_id=?')
      .run(nextGen, HOST_IDENTITY_CHANGED, now(), host_id);
    store.audit(principal_id, 'host.identity', host_id, 'mismatch', details);
    return { nextGen, repeated: false, stale: false };
  });
}

export function normalizeTags(tags) {
  requireThat(Array.isArray(tags) && tags.length <= MAX_TAGS, 'invalid-host-tags');
  for (const tag of tags) requireThat(typeof tag === 'string' && HOST_TAG.test(tag), 'invalid-host-tag', `invalid tag: ${String(tag)}`);
  return [...new Set(tags)].sort();
}

export function detectArch(platform) {
  const raw = String(platform ?? '').toLowerCase();
  if (!raw.includes('linux')) return null;
  if (raw.includes('x86_64') || raw.includes('amd64')) return HostArch.amd64;
  if (raw.includes('aarch64') || raw.includes('arm64')) return HostArch.arm64;
  return null;
}

// The schema's transport CHECK only admits 'ssh' (store.mjs is kernel-locked), so a Reverse-WebSocket host is flagged in tools_json.
export function isReverseWs(row) {
  try { return JSON.parse(row.tools_json ?? '{}').reverse_ws === true; }
  catch { return false; }
}

const PRESERVED_SSH_TOOL_KEYS = Object.freeze([
  'daemon_managed', 'docker_rootless', 'daemon_token_hash', 'reverse_ws', 'persistence_mode', 'registration_id',
]);

/** Merge newly probed SSH helper tools while preserving internal daemon/bootstrap markers (#199). */
export function mergeSshTools(existingJson, probedTools, pendingWs) {
  const prev = parseToolsJson(existingJson);
  const next = { ...(probedTools && typeof probedTools === 'object' ? probedTools : {}) };
  for (const key of PRESERVED_SSH_TOOL_KEYS) {
    if (Object.hasOwn(prev, key)) next[key] = prev[key];
  }
  if (pendingWs) next.pending_identity_workspaces = pendingWs;
  else delete next.pending_identity_workspaces;
  return next;
}

/** Merge newly probed daemon CLI paths while keeping internal markers intact. */
export function mergeDaemonTools(existingJson, probed, dockerRootless = false) {
  let base = {};
  try { base = JSON.parse(existingJson ?? '{}') ?? {}; } catch (err) { console.warn('mergeDaemonTools parse error:', err?.message ?? err); base = {}; }
  const out = { ...base, reverse_ws: true, daemon_managed: true, docker_rootless: dockerRootless === true };
  if (probed && typeof probed === 'object') {
    for (const key of ['rg', 'git', 'claude', 'codex', 'agy', 'opencode']) {
      if (typeof probed[key] === 'string' && probed[key].startsWith('/')) {
        out[key] = probed[key].slice(0, 1024);
      }
    }
  }
  return out;
}

/** Project a DB host row into its public API view, stripping internal storage markers from `tools`. */
export function hostView(row) {
  if (!row) return row;
  const rawTools = JSON.parse(row.tools_json);
  const {
    reverse_ws, docker_rootless, daemon_token_hash: _tokHash, persistence_mode, registration_id,
    pending_identity_workspaces: _pendingIdentity, ...publicTools
  } = rawTools && typeof rawTools === 'object' ? rawTools : {};
  return {
    host_id: row.host_id,
    ...(reverse_ws === true && typeof registration_id === 'string' ? { registration_id } : {}),
    name: row.name,
    transport: reverse_ws === true ? 'daemon' : row.transport,
    alias: row.alias,
    tags: JSON.parse(row.tags_json),
    state: row.state,
    generation: row.generation,
    identity: row.identity,
    hostname: row.hostname,
    platform: row.platform,
    arch: row.arch ?? null,
    daemon_sha256: row.daemon_sha256 ?? null,
    docker_ready: row.docker_ready === 1,
    docker_rootless: docker_rootless === true,
    persistence_mode: typeof persistence_mode === 'string' ? persistence_mode : null,
    managed_config_dir: row.managed_config_dir ?? null,
    helper: { version: row.helper_version, path: row.helper_path, sha256: row.helper_sha256 },
    node: { path: row.node_path, version: row.node_version },
    tools: publicTools,
    error_code: row.error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
