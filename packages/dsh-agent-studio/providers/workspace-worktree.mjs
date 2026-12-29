// M2 managed worktree lifecycle helpers for WorkspaceProvider (zero EnvironmentState writes; K3 providers-layer safe).
import { randomUUID } from 'node:crypto';
import { EnvironmentKind, EnvironmentState, StudioError, requireThat } from '../store.mjs';

const WORKTREE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const WORKTREE_BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@^-]{0,199}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function slugifyTaskName(name) {
  const clean = String(name ?? 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return clean || 'task';
}

/** Validate and normalize optional `worktree` option passed to WorkspaceProvider.create(). */
export function parseWorktreeInput(raw, kind, name) {
  if (raw === undefined || raw === null || raw === false) return null;
  const expectedMode = kind === EnvironmentKind.sandbox ? 'sandbox-clone' : 'host-worktree';
  if (raw === true) {
    return {
      mode: expectedMode,
      branch: `task/${slugifyTaskName(name)}-${randomUUID().slice(0, 8)}`,
      base_ref: undefined,
    };
  }
  requireThat(typeof raw === 'object' && !Array.isArray(raw), 'invalid-input', 'worktree must be a boolean or object');
  for (const key of Object.keys(raw)) {
    requireThat(['branch', 'base_ref', 'mode', 'parent_workspace_id'].includes(key), 'unknown-field', `worktree.${key}`);
  }
  const mode = raw.mode === undefined ? expectedMode : String(raw.mode).trim();
  requireThat(mode === expectedMode, 'invalid-input', `worktree mode for kind=${kind} must be ${expectedMode}`);

  let branch;
  if (raw.branch === undefined || raw.branch === '') {
    branch = `task/${slugifyTaskName(name)}-${randomUUID().slice(0, 8)}`;
  } else {
    requireThat(typeof raw.branch === 'string', 'invalid-input', 'worktree.branch must be a string');
    branch = raw.branch.trim();
    requireThat(
      branch !== 'HEAD' && WORKTREE_BRANCH_RE.test(branch) && !branch.startsWith('-') && !branch.includes('..') && !branch.includes('@{') && !CONTROL_RE.test(branch),
      'invalid-git-ref',
      `invalid worktree branch: ${branch.slice(0, 80)}`,
    );
  }

  let base_ref;
  if (raw.base_ref !== undefined && raw.base_ref !== '') {
    requireThat(typeof raw.base_ref === 'string', 'invalid-input', 'worktree.base_ref must be a string');
    base_ref = raw.base_ref.trim();
    requireThat(
      WORKTREE_BASE_RE.test(base_ref) && !base_ref.startsWith('-') && !base_ref.includes('..') && !base_ref.includes('@{') && !CONTROL_RE.test(base_ref),
      'invalid-git-ref',
      `invalid worktree base_ref: ${base_ref.slice(0, 80)}`,
    );
  }
  let parent_workspace_id;
  if (raw.parent_workspace_id !== undefined && raw.parent_workspace_id !== null && raw.parent_workspace_id !== '') {
    requireThat(typeof raw.parent_workspace_id === 'string' && raw.parent_workspace_id.trim().length <= 128 && !CONTROL_RE.test(raw.parent_workspace_id), 'invalid-input', 'worktree.parent_workspace_id');
    parent_workspace_id = raw.parent_workspace_id.trim();
  }
  return { mode, branch, ...(base_ref ? { base_ref } : {}), ...(parent_workspace_id ? { parent_workspace_id } : {}) };
}

/** Parse persisted workspaces.worktree_meta JSON safely. */
export function parseStoredWorktreeMeta(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Provision a daemon-managed worktree copy under ~/.agent-studio/worktrees/<workspace_id>. */
export async function provisionWorktreeOnDaemon({ daemons, profiles, host_id, workspace_id, repoRoot, worktreeSpec, validated }) {
  requireThat(Boolean(daemons), 'daemon-unavailable', 'Go Host Daemon is required for managed worktrees');
  const daemonClient = daemons.getClient(host_id) ?? await daemons.ensureConnected(host_id);
  requireThat(Boolean(daemonClient && typeof daemonClient.createWorktree === 'function'), 'daemon-unavailable', 'host daemon does not support worktree RPC');

  const allowedGitHosts = typeof profiles?.gitHosts === 'function' ? profiles.gitHosts(host_id) : [];
  const enforceAllowed = worktreeSpec.mode === 'sandbox-clone' && allowedGitHosts.length > 0;
  const created = await daemonClient.createWorktree({
    env_id: workspace_id,
    repo_root: repoRoot,
    branch: worktreeSpec.branch,
    ...(worktreeSpec.base_ref ? { base_ref: worktreeSpec.base_ref } : {}),
    mode: worktreeSpec.mode,
    ...(allowedGitHosts.length > 0 ? { allowed_git_hosts: allowedGitHosts } : {}),
    ...(enforceAllowed ? { enforce_allowed_hosts: true } : {}),
    ...(validated?.protectedDshHome ? { protected_dsh_home: validated.protectedDshHome } : {}),
    ...(validated?.protectedRoots?.length ? { protected_roots: validated.protectedRoots } : {}),
  });
  const worktreeMeta = {
    mode: created.mode ?? worktreeSpec.mode,
    parent_repo_root: created.parent_repo_root ?? repoRoot,
    ...(worktreeSpec.parent_workspace_id ? { parent_workspace_id: worktreeSpec.parent_workspace_id } : {}),
    base_ref: created.base_ref ?? worktreeSpec.base_ref ?? 'HEAD',
    ...(created.base_commit ? { base_commit: created.base_commit } : {}),
    branch: created.branch ?? worktreeSpec.branch,
    has_upstream: created.has_upstream === true,
    ...(created.upstream_url ? { upstream_url: created.upstream_url } : {}),
  };
  return { daemonClient, worktreeRoot: created.path, worktreeMeta };
}

/**
 * Pre-removal dirty/unpushed guard for managed worktrees when force !== true (M2 §3.5 / E8):
 * runs BEFORE destroying the container or removing dsh registry.
 * Go Host Daemon enforces execution-location separation (runs inside container while running).
 */
export async function assertWorktreeCleanBeforeRemove({ daemons, row, force = false }) {
  if (force === true) return;
  const meta = parseStoredWorktreeMeta(row?.worktree_meta);
  if (!meta) return;
  if (!daemons) return;
  const daemon = daemons.getClient?.(row.host_id) ?? (typeof daemons.ensureConnected === 'function' ? await daemons.ensureConnected(row.host_id) : null);
  requireThat(Boolean(daemon && typeof daemon.worktreeStatus === 'function'), 'daemon-unavailable', `host daemon unavailable to verify worktree status on ${row.host_id}; pass force=true or reconnect host`);
  let st;
  try {
    st = await daemon.worktreeStatus(row.workspace_id);
  } catch (err) {
    if (err?.code === 'worktree-not-found') return;
    throw err;
  }
  if (st?.tampered || st?.dirty || (typeof st?.ahead === 'number' && st.ahead > 0)) {
    const err = new StudioError(
      'worktree-dirty-or-unpushed',
      `Worktree has uncommitted changes or unpushed commits (dirty=${Boolean(st.dirty)}, ahead=${st.ahead ?? 0}, tampered=${Boolean(st.tampered)}). Settle or pass force=true to discard.`,
    );
    err.worktree_status = st;
    throw err;
  }
}

/** Remove daemon-managed worktree directory AFTER sandbox container has been removed (or on host-worktree removal). */
export async function removeWorktreeOnDaemon({ daemons, row, workspace_id, force = false, store, principal }) {
  const meta = parseStoredWorktreeMeta(row?.worktree_meta);
  if (!meta || !daemons) return;
  try {
    const daemon = daemons.getClient?.(row.host_id) ?? (typeof daemons.ensureConnected === 'function' ? await daemons.ensureConnected(row.host_id) : null);
    requireThat(Boolean(daemon && typeof daemon.removeWorktree === 'function'), 'daemon-unavailable', `host daemon unavailable for worktree cleanup on ${row.host_id}`);
    await daemon.removeWorktree(workspace_id, force === true);
  } catch (wtErr) {
    const code = wtErr?.code || 'worktree-remove-failed';
    store?.audit?.(principal, 'workspace.remove', workspace_id, EnvironmentState.unknown, { code, worktree: true });
    if (code === 'worktree-dirty-or-unpushed' || code === 'sandbox-still-running') throw wtErr;
    throw new StudioError('environment-result-unknown', `worktree removal unconfirmed (${code}); retry workspace.remove or reconcile once host reconnects`);
  }
}

/** Best-effort rollback cleanup of a freshly provisioned worktree when workspace.create fails midway. */
export async function cleanupFailedCreateWorktree({ daemons, daemonClient, host_id, workspace_id, store, principal }) {
  try {
    const client = daemonClient ?? daemons?.getClient?.(host_id);
    if (client && typeof client.removeWorktree === 'function') {
      await client.removeWorktree(workspace_id, true);
      return true;
    }
    return false;
  } catch (err) {
    store?.audit?.(principal, 'workspace.create_worktree_cleanup_failed', workspace_id, 'error', { message: err?.message ?? String(err) });
    return false;
  }
}

/**
 * Reclaim orphan worktree directories under ~/.agent-studio/worktrees during reconcile (M2 F4):
 * - Untracked orphan dirs not belonging to any live workspace -> force remove (zero git).
 * - Tracked daemon records whose central workspace row is removed/tombstoned or absent -> force remove if container stopped.
 */
export async function reconcileOrphanWorktrees({ daemons, store, filterHostId, creatingIds, removingIds }) {
  if (!daemons || !store?.db) return 0;
  const liveRows = store.db.prepare('SELECT workspace_id, host_id, state, tombstone FROM workspaces').all();
  const liveIds = new Set(liveRows.filter(r => r.state !== EnvironmentState.removed && r.tombstone !== 1).map(r => r.workspace_id));
  const clients = daemons.clients instanceof Map ? [...daemons.clients.entries()] : [];
  let cleaned = 0;
  for (const [hostId, client] of clients) {
    if (filterHostId && hostId !== filterHostId) continue;
    if (!client || client.closed || typeof client.listWorktrees !== 'function' || typeof client.removeWorktree !== 'function') continue;
    let listed;
    try { listed = await client.listWorktrees(); }
    catch { continue; }
    const candidates = [
      ...(listed?.orphans ?? []).map(o => ({ env_id: o.env_id, orphan: true })),
      ...(listed?.records ?? []).filter(r => !liveIds.has(r.env_id)).map(r => ({ env_id: r.env_id, orphan: false })),
    ];
    for (const item of candidates) {
      if (!item.env_id || creatingIds?.has(item.env_id) || removingIds?.has(item.env_id) || liveIds.has(item.env_id)) continue;
      try {
        const res = await client.removeWorktree(item.env_id, true);
        if (res?.removed) {
          cleaned += 1;
          store.audit(store.principal, 'workspace.reconcile_worktree_orphan', item.env_id, 'removed', { host_id: hostId, was_orphan: item.orphan });
        }
      } catch (err) {
        if (err?.code !== 'sandbox-still-running') {
          store.audit(store.principal, 'workspace.reconcile_worktree_orphan', item.env_id, 'error', { host_id: hostId, code: err?.code ?? 'error', message: err?.message ?? String(err) });
        }
      }
    }
  }
  return cleaned;
}
