// Shared constants and pure helpers for WorkspaceProvider (zero state transitions; all EnvironmentState writes stay in workspace-provider.mjs).
import { posix } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { HOST_IDENTITY_CHANGED, isIdentityUnverified } from './host-view.mjs';
import { sandboxProtection, existingSandboxGuard } from './sandbox-root.mjs';
import { parseStoredWorktreeMeta } from './workspace-worktree.mjs';
export { validateSandboxRoot } from './sandbox-root.mjs';

export const WORKSPACE_NAME = /^[^\u0000-\u001f]{1,100}$/;
export const REMOVE_PENDING_CODE = 'remove-result-unknown';
export const PERMANENT_RETRY_STOP = new Set(['host-identity-changed', 'container-destroyed-externally', 'container-stopped', 'daemon-offline', 'unsafe-sandbox-root', 'sandbox-guard-unavailable', 'ssh-auth-failed', 'ssh-host-key-failed', REMOVE_PENDING_CODE]);
export const AMBIGUOUS_DAEMON_ERRORS = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-unreachable']);
const DETERMINISTIC_REMOVE_CONFLICTS = new Set(['workspace-in-use', 'workspace-has-sessions', 'workspace-busy', 'conflict']);

export const folderName = name => {
  const safe = String(name).replace(/[\/\\\u0000-\u001f]/g, '_').trim();
  return safe === '' || /^\.+$/.test(safe) ? 'workspace' : safe;
};

export function viewWorkspace(row, state) {
  if (!row) return row;
  const worktree = parseStoredWorktreeMeta(row.worktree_meta);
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
    ...(worktree ? { worktree } : {}),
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

export const anchorHomeOf = (anchorsRoot, anchor) => {
  const rootNorm = posix.normalize(String(anchorsRoot ?? '')).replace(/\/+$/, '');
  const ancNorm = posix.normalize(String(anchor ?? '')).replace(/\/+$/, '');
  requireThat(rootNorm.startsWith('/') && ancNorm.startsWith(`${rootNorm}/`), 'invalid-anchor-path', 'anchor escapes anchorsRoot');
  const candidate = posix.dirname(ancNorm) === rootNorm ? ancNorm : posix.dirname(ancNorm);
  requireThat(candidate.startsWith(`${rootNorm}/`) && candidate !== rootNorm, 'invalid-anchor-path', 'anchor home escapes anchorsRoot');
  return candidate;
};

export function buildSandboxPayload({ workspace_id, principal, host, name, root, resolvedImage, sandboxSpec, registryAuth, protectedDshHome, protectedRoots }) {
  return {
    env_id: workspace_id,
    owner: principal,
    generation: host.generation ?? 1,
    name,
    workspace_root: root,
    ...(protectedDshHome ? { protected_dsh_home: protectedDshHome } : {}),
    ...(protectedRoots?.length ? { protected_roots: protectedRoots } : {}),
    image: resolvedImage,
    ...(sandboxSpec?.cpus !== undefined ? { cpus: sandboxSpec.cpus } : {}),
    ...(sandboxSpec?.memory_mb !== undefined ? { memory_mb: sandboxSpec.memory_mb } : {}),
    ...(sandboxSpec?.pids_limit !== undefined ? { pids_limit: sandboxSpec.pids_limit } : {}),
    ...(registryAuth ? { registry_auth: registryAuth } : {}),
  };
}

export function isMatchingReconcileContainer(row, match) {
  if (!match || !match.container_id) return false;
  if (match.running === false) return false;
  if (match.owner && match.owner !== row.principal_id) return false;
  if (typeof match.generation === 'number' && match.generation > 0 && match.generation !== (row.generation ?? 1)) return false;
  return true;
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

// I1: only canonicalize separators. Resolving .. lexically can pick the wrong directory across symlinks.
export function canonicalWorkspaceRoot(root) {
  requireThat(typeof root === 'string' && root.startsWith('/') && !/[\u0000-\u001f]/.test(root), 'invalid-environment-root', 'Enter an absolute path on the host, for example /srv/app.');
  return root.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
}

// I7 / I1 / #174: call inside the insert transaction. Recheck the host state & identity before reserving
// a path, including legacy roots with a trailing slash, without rewriting live routes.
export function requireWorkspaceSlot(db, { principal, host_id, root }) {
  const host = db.prepare('SELECT state,error_code FROM hosts WHERE host_id=? AND principal_id=?').get(host_id, principal);
  requireThat(host?.state === HostState.ready, 'host-not-ready');
  requireThat(!isIdentityUnverified(host), HOST_IDENTITY_CHANGED, 'host identity changed; verify and refresh or re-bootstrap the host before opening new workspaces');
  const taken = db.prepare(`SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=?
    AND rtrim(remote_root, '/')=rtrim(?, '/') AND state!=?`).get(principal, host_id, root, EnvironmentState.removed);
  requireThat(!taken, 'workspace-already-exists');
}

const MANAGED_WORKTREE_PATH = /(?:^|\/)\.agent-studio\/worktrees(?:\/|$)/;
export const isManagedWorktreePath = root => typeof root === 'string' && MANAGED_WORKTREE_PATH.test(root);

export function validateWorkspaceCreate({ principal, host_id, root, name, kind, image, hosts, profiles, dshHome, centralIdentity, privateRoots }) {
  requireThat(typeof name === 'string' && WORKSPACE_NAME.test(name), 'invalid-workspace-name');
  requireThat(posix.isAbsolute(root) && posix.normalize(root) === root, 'invalid-environment-root', 'Enter an absolute path without . or .. components.');
  requireThat(!isManagedWorktreePath(root), 'unsafe-sandbox-root', 'Managed worktree paths under .agent-studio/worktrees cannot be registered manually as regular workspaces.');
  requireThat(kind === EnvironmentKind.host || kind === EnvironmentKind.sandbox, 'invalid-environment-kind');
  const host = hosts.get(principal, host_id);
  requireThat(host.state === HostState.ready, 'host-not-ready');
  requireThat(!isIdentityUnverified(host), HOST_IDENTITY_CHANGED, 'host identity changed; verify and refresh or re-bootstrap the host before opening new workspaces');
  const execProfile = profiles?.assignedForExecution
    ? profiles.assignedForExecution(principal, host_id)
    : (() => { const pid = profiles?.assigned?.(host_id); return pid ? profiles.get(principal, pid) : null; })();
  let sandboxSpec;
  let resolvedImage;
  let protection;
  if (kind === EnvironmentKind.sandbox) {
    // Only a co-located daemon may learn the central path to resolve symlinks at mount time.
    protection = sandboxProtection(root, host, { centralIdentity, dshHome, privateRoots });
    requireThat(host.docker_ready === true, 'docker-unavailable');
    sandboxSpec = execProfile?.content?.sandbox_spec;
    requireThat(!sandboxSpec?.workspace_volume, 'unsupported-workspace-volume', 'sandbox_spec.workspace_volume is not supported yet; omit it so editor and sandbox share one filesystem');
    resolvedImage = typeof image === 'string' && image.trim()
      ? image.trim()
      : (typeof sandboxSpec?.image === 'string' && sandboxSpec.image.trim() ? sandboxSpec.image.trim() : '');
    // #75: never silently pull an unpublished mutable :latest default image; require an explicit image or profile sandbox_spec.image.
    requireThat(resolvedImage.length > 0, 'sandbox-image-required', 'explicit sandbox image is required (pass image or configure profile sandbox_spec.image)');
  }
  // A registered reverse host can still be ready after losing its channel. Reject before reserving the root.
  if (host.transport === 'daemon') requireThat(host.daemon_online, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
  return { host, sandboxSpec, resolvedImage, ...protection };
}

async function withExistingDaemon(daemons, hostId, fn) {
  let daemon = daemons.getClient?.(hostId);
  let ephemeral = false;
  if (!daemon) {
    if (typeof daemons.probeOccupancyClient === 'function') {
      const probed = await daemons.probeOccupancyClient(hostId);
      daemon = probed?.client;
      ephemeral = Boolean(probed?.ephemeral);
    } else if (typeof daemons.ensureConnected === 'function') {
      daemon = await daemons.ensureConnected(hostId);
    }
  }
  requireThat(Boolean(daemon), 'daemon-unavailable', `host daemon unavailable for ${hostId}`);
  try {
    return await fn(daemon);
  } finally {
    if (ephemeral && typeof daemon?.close === 'function') daemon.close();
  }
}

export async function listHostSandboxes({ daemons, store, host_id, principal_id, allowStart = false }) {
  try {
    const listed = allowStart
      ? await (daemons.getClient?.(host_id) ?? await daemons.ensureConnected(host_id)).listSandboxes()
      : await withExistingDaemon(daemons, host_id, daemon => daemon.listSandboxes());
    return new Map((listed.containers ?? []).map(c => [c.env_id, c]));
  } catch (reconcileError) {
    store.audit(principal_id, 'workspace.reconcile', host_id, 'unreachable', { message: reconcileError?.message ?? String(reconcileError) });
    return null;
  }
}

export async function connectedSandboxError({ daemons, row, provider, environment }) {
  try {
    const daemon = await ensureSandboxRunning({ daemons, row, provider });
    if (environment?.daemon && (environment.daemon !== daemon || daemon.closed || daemons.getClient(row.host_id) !== daemon)) {
      return 'channel-disconnected';
    }
  } catch (err) {
    return (typeof err?.code === 'string' && err.code) || 'docker-unavailable';
  }
}

/**
 * E6 / F3 / I4 / N-a: verify a sandbox container exists and is running before binding.
 * When startStopped=true (explicit reconnect or post-reboot Reverse WS reconnect), restarts a stopped
 * container in place via daemon sandbox.start while preserving container_id and generation.
 */
export async function ensureSandboxRunning({ daemons, row, provider, startStopped = false, onDestroyed }) {
  if (row.kind !== EnvironmentKind.sandbox) return undefined;
  requireThat(row.container_id && daemons, 'sandbox-guard-unavailable');
  const guard = await existingSandboxGuard(row, provider);
  const daemonClient = daemons.getClient?.(row.host_id) ?? await daemons.ensureConnected?.(row.host_id);
  requireThat(daemonClient, 'daemon-unavailable');
  requireThat(typeof daemonClient.inspectSandbox === 'function', 'sandbox-guard-unavailable');
  let insp = await daemonClient.inspectSandbox(row.container_id, { guard });
  requireThat(typeof insp?.exists === 'boolean' && typeof insp.running === 'boolean', 'sandbox-guard-unavailable');
  if (insp && insp.exists === false) {
    onDestroyed?.(row);
    throw new StudioError('container-destroyed-externally', `sandbox container ${row.container_id} no longer exists on host`);
  }
  if (insp && insp.exists === true && insp.running === false) {
    if (startStopped && typeof daemonClient.startSandbox === 'function') {
      insp = await daemonClient.startSandbox(row.container_id, { guard });
      requireThat(typeof insp?.exists === 'boolean' && typeof insp.running === 'boolean', 'sandbox-guard-unavailable');
      if (insp && insp.exists === false) {
        onDestroyed?.(row);
        throw new StudioError('container-destroyed-externally', `sandbox container ${row.container_id} no longer exists on host`);
      }
    }
    if (!insp || insp.running !== true) {
      throw new StudioError('container-stopped', `sandbox container ${row.container_id} is stopped on host`);
    }
  }
  return daemonClient;
}

export function coalesceConnect(connecting, id, opts, open) {
  const startStopped = opts?.startStopped === true;
  const allowReplacedIdentity = opts?.allowReplacedIdentity === true;
  const inflight = connecting.get(id);
  if (inflight) {
    if ((!startStopped || inflight.startStopped) && (!allowReplacedIdentity || inflight.allowReplacedIdentity)) {
      return inflight.promise;
    }
    const upgraded = {
      startStopped: inflight.startStopped || startStopped,
      allowReplacedIdentity: inflight.allowReplacedIdentity || allowReplacedIdentity,
    };
    return inflight.promise.catch(() => coalesceConnect(connecting, id, upgraded, open));
  }
  const entry = { startStopped, allowReplacedIdentity, promise: null };
  entry.promise = open({ startStopped, allowReplacedIdentity }).finally(() => {
    if (connecting.get(id) === entry) connecting.delete(id);
  });
  connecting.set(id, entry);
  return entry.promise;
}

export function buildRouterEntry({ environment, row, watch, activeDaemon, profiles }) {
  const isSandbox = row.kind === EnvironmentKind.sandbox;
  return {
    key: `${environment.key}#${environment.generation}`,
    generation: row.generation ?? environment.generation,
    root: isSandbox ? '/workspace' : row.remote_root,
    hostRoot: row.remote_root,
    isolation: environment.isolation ?? (isSandbox ? 'docker-sandbox' : 'none'),
    fs: environment.fs, subprocess: environment.subprocess, sandbox: environment.sandbox,
    search: environment.search, executables: environment.executables, watch,
    raw: environment.fs, node: environment.node, daemon: activeDaemon,
    // I10 / #36: Docker sandboxes NEVER receive resolved backends.<name>.credentials via docker exec -e.
    backendEnv: isSandbox
      ? (typeof profiles?.sandboxBackendEnv === 'function' ? name => profiles.sandboxBackendEnv(row.host_id, name) : undefined)
      : (profiles ? name => profiles.backendEnv(row.host_id, name) : undefined),
  };
}

export async function removeSandboxOnDaemon({ daemons, store, row, workspace_id, nowFn }) {
  let containerId = row.container_id;
  if (!daemons) throw Object.assign(new Error('Go Host Daemon is required to confirm sandbox removal'), { code: 'daemon-unavailable' });
  // F5/I11: connect ONLY to the existing daemon socket during removal (never deploy/upgrade/restart a shared host daemon).
  return withExistingDaemon(daemons, row.host_id, async daemon => {
    if (!containerId) {
      const listed = await daemon.listSandboxes();
      const match = (listed.containers ?? []).find(c => c.env_id === workspace_id);
      if (match?.container_id) {
        containerId = match.container_id;
        store.db.prepare('UPDATE workspaces SET container_id=?,updated_at=? WHERE workspace_id=?').run(containerId, nowFn(), workspace_id);
      }
    }
    if (containerId) await daemon.removeSandbox(containerId, true, { env_id: workspace_id });
    return containerId;
  });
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

function pathWithinAnchor(candidate, anchor) {
  if (typeof candidate !== 'string' || !candidate.startsWith('/') || typeof anchor !== 'string' || !anchor.startsWith('/')) return false;
  const c = posix.normalize(candidate).replace(/\/+$/, '') || '/';
  const a = posix.normalize(anchor).replace(/\/+$/, '') || '/';
  return c === a || c.startsWith(`${a}/`);
}

function hostHasDaemon(daemons, hostId, liveClient) {
  if (liveClient) return true;
  const db = daemons?.store?.db;
  if (!db) return true;
  const hostRow = db.prepare('SELECT daemon_sha256, managed_config_dir, tools_json FROM hosts WHERE host_id=?').get(hostId);
  if (!hostRow) return false;
  // Detect both new daemon_managed hosts AND upgraded pre-flag SQLite rows written by older DaemonDeployer (managed_config_dir / docker_rootless boolean).
  if (hostRow.daemon_sha256 || hostRow.managed_config_dir) return true;
  try {
    const tools = JSON.parse(hostRow.tools_json ?? '{}') ?? {};
    return Boolean(tools.reverse_ws || tools.daemon_managed || typeof tools.docker_rootless === 'boolean');
  } catch (err) {
    console.warn('hostHasDaemon tools_json parse warning:', err?.message ?? err);
    return true;
  }
}

/**
 * F5/I11 host-level active session & daemon AgentRun occupancy check (because @deepseek-ai/dsh-workspace's
 * deleteKnown removes known IDs without checking active sessions, and after a central restart the in-memory
 * coordinator Map starts empty while Go Host Daemon still supervises surviving AgentRuns).
 */
export function createWorkspaceInUseCheck({ sessions, agents, workingDirectory, workspaceRegistry, router, querySessionActivity, getCoordinator, daemons } = {}) {
  return async (principal, row, opts = {}) => {
    const retireOfflineHost = opts?.retireOfflineHost === true;
    const coord = getCoordinator?.();
    // F5: wait for any in-flight dispatchAgentRun that passed workspaces.get() before remove gated new dispatches to finish registering.
    if (coord && typeof coord.drainPendingDispatches === 'function') {
      await coord.drainPendingDispatches(row.workspace_id);
    }
    const checkLocalOccupancy = async () => {
      const anchor = row?.anchor_path;
      const candidateIds = new Set();
      const liveList = typeof sessions?.list === 'function' ? sessions.list() : [];
      for (const session of liveList) {
        const cwd = workingDirectory?.get?.(session) ?? session?.header?.cwd;
        if (pathWithinAnchor(cwd, anchor) && session?.id) candidateIds.add(session.id);
      }
      if (row?.dsh_workspace_id) {
        const entity = typeof workspaceRegistry?.get === 'function'
          ? workspaceRegistry.get(row.dsh_workspace_id)
          : (typeof workspaceRegistry?.list === 'function' ? workspaceRegistry.list().find(item => item?.id === row.dsh_workspace_id) : undefined);
        for (const sid of entity?.sessionIds ?? []) candidateIds.add(sid);
      }
      if (router?.sessions) {
        for (const [sid, entry] of router.sessions) {
          if (entry?.anchor && pathWithinAnchor(entry.anchor, anchor)) candidateIds.add(sid);
        }
      }
      for (const sid of candidateIds) {
        if (typeof querySessionActivity === 'function') {
          const activity = await querySessionActivity(sid);
          if (Array.isArray(activity) && activity.length > 0) {
            return { reason: 'active-dsh-session', session_id: sid, activity: activity.map(a => a?.kind ?? 'active') };
          }
        }
        if (agents?.get?.(sid)?.status === 'running') {
          return { reason: 'active-dsh-agent', session_id: sid };
        }
      }
      if (coord && typeof coord.list === 'function') {
        const activeRun = coord.list(principal, { environment_id: row.workspace_id }).find(r => r.state === RunState.running);
        if (activeRun) return { reason: 'active-agent-run', run_id: activeRun.run_id };
      }
      return null;
    };
    const localBefore = await checkLocalOccupancy();
    if (localBefore) return localBefore;
    // I11: query authoritative Go Host Daemon for surviving runs using read-only socket probe (never deploys/restarts daemon).
    // When explicitly retiring a permanently offline host (retire_offline_host: true, #56), local central occupancy was already checked above.
    const liveClient = daemons?.getClient?.(row.host_id);
    const needDaemonCheck = !retireOfflineHost && daemons && (
      row.state === EnvironmentState.ready
      || row.state === EnvironmentState.creating
      || (row.state === EnvironmentState.unknown && row.error_code !== REMOVE_PENDING_CODE)
      || (row.state === EnvironmentState.failed && Boolean(liveClient))
    );
    if (needDaemonCheck) {
      let daemon = daemons.getClient?.(row.host_id);
      let ephemeral = false;
      const daemonManaged = hostHasDaemon(daemons, row.host_id, daemon);
      const mustVerify = row.kind === EnvironmentKind.sandbox || (daemonManaged && row.state === EnvironmentState.ready) || Boolean(daemon);
      if (!daemon && mustVerify) {
        if (typeof daemons.probeOccupancyClient === 'function') {
          try {
            const probed = await daemons.probeOccupancyClient(row.host_id);
            daemon = probed?.client;
            ephemeral = Boolean(probed?.ephemeral);
          } catch (connErr) {
            throw new StudioError('workspace-occupancy-unknown', `cannot verify active runs on host ${row.host_id}: ${connErr?.message ?? String(connErr)}`);
          }
        } else if (typeof daemons.ensureConnected === 'function') {
          try {
            daemon = await daemons.ensureConnected(row.host_id);
          } catch (connErr) {
            throw new StudioError('workspace-occupancy-unknown', `cannot verify active runs on host ${row.host_id}: ${connErr?.message ?? String(connErr)}`);
          }
        }
      }
      try {
        if (daemon && typeof daemon.listAgents === 'function') {
          let listed;
          try {
            listed = await daemon.listAgents(row.workspace_id);
          } catch (listErr) {
            throw new StudioError('workspace-occupancy-unknown', `failed to query active runs on host ${row.host_id}: ${listErr?.message ?? String(listErr)}`);
          }
          const liveDaemonRun = (listed?.runs ?? []).find(r => r.state === RunState.running);
          if (liveDaemonRun) return { reason: 'active-daemon-run', run_id: liveDaemonRun.run_id };
        } else if (mustVerify) {
          throw new StudioError('workspace-occupancy-unknown', `host daemon unavailable to verify occupancy for ${row.workspace_id}`);
        }
      } finally {
        if (ephemeral && typeof daemon?.close === 'function') daemon.close();
      }
    }
    // Re-check local sessions & coordinator after async daemon RPC in case a session turn began while probing.
    if (coord && typeof coord.drainPendingDispatches === 'function') {
      await coord.drainPendingDispatches(row.workspace_id);
    }
    return checkLocalOccupancy();
  };
}
