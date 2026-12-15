// Shared constants and pure helpers for WorkspaceProvider (zero state transitions; all EnvironmentState writes stay in workspace-provider.mjs).
import { posix } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';

export const WORKSPACE_NAME = /^[^\u0000-\u001f]{1,100}$/;
export const REMOVE_PENDING_CODE = 'remove-result-unknown';
export const PERMANENT_RETRY_STOP = new Set(['host-identity-changed', 'container-destroyed-externally', 'container-stopped', 'ssh-auth-failed', 'ssh-host-key-failed', REMOVE_PENDING_CODE]);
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

export const anchorHomeOf = (anchorsRoot, anchor) => {
  const rootNorm = posix.normalize(String(anchorsRoot ?? '')).replace(/\/+$/, '');
  const ancNorm = posix.normalize(String(anchor ?? '')).replace(/\/+$/, '');
  requireThat(rootNorm.startsWith('/') && ancNorm.startsWith(`${rootNorm}/`), 'invalid-anchor-path', 'anchor escapes anchorsRoot');
  const candidate = posix.dirname(ancNorm) === rootNorm ? ancNorm : posix.dirname(ancNorm);
  requireThat(candidate.startsWith(`${rootNorm}/`) && candidate !== rootNorm, 'invalid-anchor-path', 'anchor home escapes anchorsRoot');
  return candidate;
};

export function buildSandboxPayload({ workspace_id, principal, host, name, root, resolvedImage, sandboxSpec, registryAuth, protectedDshHome }) {
  return {
    env_id: workspace_id,
    owner: principal,
    generation: host.generation ?? 1,
    name,
    workspace_root: root,
    ...(protectedDshHome ? { protected_dsh_home: protectedDshHome } : {}),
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

const SANDBOX_EXACT_FORBIDDEN = new Set(['/', '/home', '/Users', '/tmp']);
const SANDBOX_SYSTEM_SUBTREES = Object.freeze([
  '/etc', '/usr', '/var', '/root', '/bin', '/sbin',
  '/lib', '/lib32', '/lib64', '/libx32', '/boot', '/dev', '/proc', '/sys', '/run',
]);
const sameOrWithinPosix = (child, parent) => (parent === '/' ? child === '/' : child === parent || child.startsWith(`${parent}/`));

const HOME_SENSITIVE_DIRS = new Set([
  '.ssh', '.gnupg', '.config', '.local', '.docker', '.kube', '.aws', '.azure',
  '.claude', '.codex', '.dsh', '.agents', '.gemini', '.antigravity', '.opencode',
]);

export function validateSandboxRoot(root, host, dshHome = process.env.DSH_HOME) {
  const clean = posix.normalize(root).replace(/\/+$/, '') || '/';
  const homes = new Set();
  const protectedDirs = new Set();
  if (typeof host?.managed_config_dir === 'string' && host.managed_config_dir.startsWith('/')) {
    const managedDir = posix.normalize(host.managed_config_dir).replace(/\/+$/, '') || '/';
    if (managedDir !== '/') protectedDirs.add(managedDir);
    if (posix.basename(managedDir) === 'managed') {
      const stateDir = posix.dirname(managedDir);
      if (stateDir !== '/') {
        protectedDirs.add(stateDir);
        protectedDirs.add(posix.join(stateDir, 'egress'));
      }
      if (posix.basename(stateDir) === '.agent-studio-daemon') {
        const home = posix.dirname(stateDir);
        if (home !== '/') homes.add(home);
      }
      if (posix.basename(posix.dirname(stateDir)) === '.agent-studio') {
        const studioBase = posix.dirname(stateDir);
        if (studioBase !== '/') {
          protectedDirs.add(studioBase);
          protectedDirs.add(posix.join(studioBase, 'daemon'));
          const home = posix.dirname(studioBase);
          if (home !== '/') homes.add(home);
        }
      }
    }
  }
  const reject = reason => { throw new StudioError('unsafe-sandbox-root', `unsafe sandbox workspace root ${root}: ${reason}`); };
  if (SANDBOX_EXACT_FORBIDDEN.has(clean) || /^\/(?:home|Users)\/[^/]+$/.test(clean) || homes.has(clean)) {
    reject('cannot mount root, /tmp, or user home directory');
  }
  for (const sysDir of SANDBOX_SYSTEM_SUBTREES) {
    if (sameOrWithinPosix(clean, sysDir)) reject(`cannot mount system directory ${sysDir}`);
  }
  // Per-user credential and start-up folders (e.g. ~/.ssh, systemd user units in ~/.config) are never sandbox roots.
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 3 && ['home', 'Users'].includes(parts[0])) homes.add(`/${parts[0]}/${parts[1]}`);
  for (const home of homes) {
    if (!clean.startsWith(`${home}/`)) continue;
    const dir = clean.slice(home.length + 1).split('/', 1)[0];
    if (HOME_SENSITIVE_DIRS.has(dir)) reject(`overlaps a home credential or configuration directory ~/${dir}`);
  }
  if (dshHome?.startsWith('/')) {
    const dir = posix.normalize(dshHome).replace(/\/+$/, '') || '/';
    if (dir === '/' || sameOrWithinPosix(clean, dir) || sameOrWithinPosix(dir, clean)) reject('overlaps the dsh home directory');
  }
  if (clean.split('/').some(seg => seg === '.agent-studio' || seg === '.agent-studio-daemon')) {
    reject('cannot mount agent-studio daemon directory');
  }
  for (const dir of protectedDirs) {
    if (dir !== '/' && (sameOrWithinPosix(clean, dir) || sameOrWithinPosix(dir, clean))) {
      reject(`overlaps daemon directory ${dir}`);
    }
  }
}

// I1: only canonicalize separators. Resolving .. lexically can pick the wrong directory across symlinks.
export function canonicalWorkspaceRoot(root) {
  requireThat(typeof root === 'string' && root.startsWith('/') && !/[\u0000-\u001f]/.test(root), 'invalid-environment-root', 'Enter an absolute path on the host, for example /srv/app.');
  return root.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
}

// I7 / I1: call inside the insert transaction. Recheck the host before reserving
// a path, including legacy roots with a trailing slash, without rewriting live routes.
export function requireWorkspaceSlot(db, { principal, host_id, root }) {
  const host = db.prepare('SELECT state FROM hosts WHERE host_id=? AND principal_id=?').get(host_id, principal);
  requireThat(host?.state === HostState.ready, 'host-not-ready');
  const taken = db.prepare(`SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=?
    AND rtrim(remote_root, '/')=rtrim(?, '/') AND state!=?`).get(principal, host_id, root, EnvironmentState.removed);
  requireThat(!taken, 'workspace-already-exists');
}

export function validateWorkspaceCreate({ principal, host_id, root, name, kind, image, hosts, profiles, dshHome, centralIdentity }) {
  requireThat(typeof name === 'string' && WORKSPACE_NAME.test(name), 'invalid-workspace-name');
  requireThat(posix.isAbsolute(root) && posix.normalize(root) === root, 'invalid-environment-root', 'Enter an absolute path without . or .. components.');
  requireThat(kind === EnvironmentKind.host || kind === EnvironmentKind.sandbox, 'invalid-environment-kind');
  const host = hosts.get(principal, host_id);
  requireThat(host.state === HostState.ready, 'host-not-ready');
  const execProfile = profiles?.assignedForExecution
    ? profiles.assignedForExecution(principal, host_id)
    : (() => { const pid = profiles?.assigned?.(host_id); return pid ? profiles.get(principal, pid) : null; })();
  let sandboxSpec;
  let resolvedImage;
  let protectedDshHome;
  if (kind === EnvironmentKind.sandbox) {
    // Only a co-located daemon may learn the central path to resolve symlinks at mount time.
    const knownRemote = centralIdentity && host.identity && host.identity !== centralIdentity;
    validateSandboxRoot(root, host, knownRemote ? null : dshHome);
    if (centralIdentity && host.identity === centralIdentity) protectedDshHome = dshHome;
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
  return { host, sandboxSpec, resolvedImage, protectedDshHome };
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

export async function inspectConnectedSandbox({ daemons, row }) {
  try {
    const daemon = daemons.getClient?.(row.host_id) ?? await daemons.ensureConnected?.(row.host_id);
    if (!daemon) return { ok: false, code: 'daemon-unavailable' };
    if (typeof daemon.inspectSandbox !== 'function') return { ok: true, info: null };
    return { ok: true, info: await daemon.inspectSandbox(row.container_id) };
  } catch (err) {
    return { ok: false, code: (typeof err?.code === 'string' && err.code) || 'docker-unavailable' };
  }
}

/**
 * E6 / F3 / I4 / N-a: verify a sandbox container exists and is running before binding.
 * When startStopped=true (explicit reconnect or post-reboot Reverse WS reconnect), restarts a stopped
 * container in place via daemon sandbox.start while preserving container_id and generation.
 */
export async function ensureSandboxRunning({ daemons, row, startStopped = false, onDestroyed }) {
  if (row.kind !== EnvironmentKind.sandbox || !row.container_id || !daemons) return undefined;
  const daemonClient = daemons.getClient(row.host_id) ?? await daemons.ensureConnected(row.host_id);
  let insp = await daemonClient.inspectSandbox(row.container_id);
  if (insp && insp.exists === false) {
    onDestroyed?.(row);
    throw new StudioError('container-destroyed-externally', `sandbox container ${row.container_id} no longer exists on host`);
  }
  if (insp && insp.exists === true && insp.running === false) {
    if (startStopped && typeof daemonClient.startSandbox === 'function') {
      insp = await daemonClient.startSandbox(row.container_id);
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

export function buildRouterEntry({ environment, row, watch, activeDaemon, profiles }) {
  const isSandbox = row.kind === EnvironmentKind.sandbox;
  return {
    key: `${environment.key}#${environment.generation}`,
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
    if (containerId) await daemon.removeSandbox(containerId, true);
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
