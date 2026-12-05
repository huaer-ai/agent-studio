// Shared constants and pure helpers for WorkspaceProvider (zero state transitions; all EnvironmentState writes stay in workspace-provider.mjs).
import { posix } from 'node:path';
import { ChannelState, EnvironmentKind } from '../store.mjs';

export const WORKSPACE_NAME = /^[^\u0000-\u001f]{1,100}$/;
export const DEFAULT_SANDBOX_IMAGE = 'ghcr.io/deepseek-ai/agent-studio-sandbox:latest';
export const REMOVE_PENDING_CODE = 'remove-result-unknown';
export const PERMANENT_RETRY_STOP = new Set(['host-identity-changed', 'container-destroyed-externally', 'ssh-auth-failed', 'ssh-host-key-failed', REMOVE_PENDING_CODE]);
export const AMBIGUOUS_DAEMON_ERRORS = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-unreachable']);
const DETERMINISTIC_REMOVE_CONFLICTS = new Set(['workspace-in-use', 'workspace-has-sessions', 'workspace-busy', 'conflict']);

export const folderName = name => {
  const safe = String(name).replace(/[\/\\\u0000-\u001f]/g, '_').trim();
  return safe === '' || /^\.+$/.test(safe) ? 'workspace' : safe;
};

export function viewWorkspace(row, state) {
  if (!row) return row;
  return {
    workspace_id: row.workspace_id,
    name: row.name,
    host_id: row.host_id,
    kind: row.kind ?? EnvironmentKind.host,
    remote_root: row.remote_root,
    container_id: row.container_id ?? null,
    anchor_path: row.anchor_path,
    dsh_workspace_id: row.dsh_workspace_id,
    generation: row.generation ?? 1,
    state: row.state,
    tombstone: row.tombstone === 1,
    error_code: row.error_code,
    connection: state ?? { state: ChannelState.disconnected },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * True when dsh registry definitively refused deletion without mutating state (F5, e.g. workspace-in-use / HTTP 409),
 * as opposed to an ambiguous timeout or persistence error whose outcome is unknown.
 */
export function isDeterministicRemoveConflict(error) {
  if (!error) return false;
  if (DETERMINISTIC_REMOVE_CONFLICTS.has(error.code)) return true;
  if (error.status === 409 || error.statusCode === 409) return true;
  return /\bworkspace[-_ ]in[-_ ]use\b/i.test(String(error.message ?? ''));
}

export const anchorHomeOf = (anchorsRoot, anchor) => (posix.dirname(anchor) === anchorsRoot ? anchor : posix.dirname(anchor));

export function buildSandboxPayload({ workspace_id, principal, host, name, root, resolvedImage, sandboxSpec, registryAuth }) {
  return {
    env_id: workspace_id,
    owner: principal,
    generation: host.generation ?? 1,
    name,
    workspace_root: root,
    image: resolvedImage,
    ...(sandboxSpec?.cpus !== undefined ? { cpus: sandboxSpec.cpus } : {}),
    ...(sandboxSpec?.memory_mb !== undefined ? { memory_mb: sandboxSpec.memory_mb } : {}),
    ...(sandboxSpec?.pids_limit !== undefined ? { pids_limit: sandboxSpec.pids_limit } : {}),
    ...(registryAuth ? { registry_auth: registryAuth } : {}),
  };
}

export function groupRowsByHost(rows) {
  const byHost = new Map();
  for (const row of rows) {
    const list = byHost.get(row.host_id) ?? [];
    list.push(row);
    byHost.set(row.host_id, list);
  }
  return byHost;
}

export function restoreWorkspaceRoute(router, anchorPath, prevRoute) {
  if (prevRoute && !prevRoute.unavailable) router.workspaces.set(prevRoute.anchor, prevRoute);
  else if (prevRoute?.unavailable) router.suspendWorkspace(anchorPath, prevRoute.unavailable);
  else router.unbindWorkspace(anchorPath);
}

export async function runAuditedCleanup(store, principal, action, resourceId, details, fn) {
  try {
    await fn();
    return true;
  } catch (err) {
    store.audit(principal, action, resourceId, 'error', { ...details, message: err?.message ?? String(err) });
    return false;
  }
}
