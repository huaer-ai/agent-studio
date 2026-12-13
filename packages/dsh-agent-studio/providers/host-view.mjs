// Pure host projection & validation helpers shared by HostProvider.
import { HostArch, now, requireThat } from '../store.mjs';

export const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const HOST_TAG = /^[a-z0-9][a-z0-9_.:-]{0,31}$/;
const MAX_TAGS = 32;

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

/** Merge newly probed daemon CLI paths while keeping internal markers intact. */
export function mergeDaemonTools(existingJson, probed, dockerRootless = false) {
  let base = {};
  try { base = JSON.parse(existingJson ?? '{}') ?? {}; } catch (err) { console.warn('mergeDaemonTools parse error:', err?.message ?? err); base = {}; }
  const out = { ...base, reverse_ws: true, docker_rootless: dockerRootless === true };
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
  const { reverse_ws, docker_rootless, daemon_token_hash: _tokHash, persistence_mode, ...publicTools } = rawTools && typeof rawTools === 'object' ? rawTools : {};
  return {
    host_id: row.host_id,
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

/**
 * I4 / #84: record a refused machine identity on the host row like the daemon path does:
 * error_code='host-identity-changed' and one generation bump, until refresh accepts the new identity.
 * Returns the new generation when this call set the mark, or null when it already stood.
 */
export function markIdentityMismatch(store, host_id) {
  const marked = store.db.prepare(`UPDATE hosts SET generation=generation+1,error_code='host-identity-changed',updated_at=?
    WHERE host_id=? AND (error_code IS NULL OR error_code!='host-identity-changed')`).run(now(), host_id);
  return marked.changes === 1 ? store.db.prepare('SELECT generation FROM hosts WHERE host_id=?').get(host_id)?.generation ?? null : null;
}

/** I4 / #84: once the registered machine answers again, clear only host-identity-changed, never another error_code. */
export function clearIdentityMismatch(store, host_id) {
  store.db.prepare(`UPDATE hosts SET error_code=NULL,updated_at=? WHERE host_id=? AND error_code='host-identity-changed'`).run(now(), host_id);
}
