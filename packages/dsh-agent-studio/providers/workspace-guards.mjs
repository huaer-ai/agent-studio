// Read-only lifecycle & identity guards and failure-cleanup helpers for WorkspaceProvider (zero state transitions; all EnvironmentState/ChannelState writes stay in workspace-provider.mjs).
import { mkdir, rm } from 'node:fs/promises';
import { EnvironmentKind, EnvironmentState, HostState, StudioError, requireThat } from '../store.mjs';
import { HOST_IDENTITY_CHANGED, workspaceAwaitingIdentityConfirmation } from './host-view.mjs';
import {
  PERMANENT_RETRY_STOP, REMOVE_PENDING_CODE, ensureSandboxRunning, isDeterministicRemoveConflict, runAuditedCleanup,
} from './workspace-helpers.mjs';

export function readOpenHost(db, host_id) {
  return db.prepare('SELECT state,error_code,identity,generation,tools_json FROM hosts WHERE host_id=?').get(host_id);
}

/** Verify workspace row, host readiness/identity/generation, and live channel binding have not changed mid-connect (I4, #173, #219). */
export function verifyOpenBindingLive({
  db, row, hostInit, allowReplacedIdentity, removingIds, disposed, tracked, environments, environment,
}) {
  if (disposed || removingIds.has(row.workspace_id)) throw new StudioError('workspace-not-found');
  const curRow = db.prepare('SELECT state,error_code,generation FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
  const hostNow = readOpenHost(db, row.host_id);
  if (!curRow || curRow.state === EnvironmentState.removed || curRow.error_code === REMOVE_PENDING_CODE) {
    throw new StudioError('workspace-not-found');
  }
  if (
    curRow.generation !== row.generation
    || hostNow?.error_code === HOST_IDENTITY_CHANGED
    || (!allowReplacedIdentity && workspaceAwaitingIdentityConfirmation(hostNow, row.workspace_id))
    || (hostInit && hostNow && (hostNow.identity !== hostInit.identity || hostNow.generation !== hostInit.generation))
  ) {
    throw new StudioError(HOST_IDENTITY_CHANGED, 'workspace generation or host identity changed while connecting');
  }
  if (hostNow && hostNow.state !== HostState.ready) throw new StudioError('host-not-ready');
  if (tracked && environments.get(`ws:${row.workspace_id}`) !== environment) {
    throw new StudioError('channel-disconnected', 'environment closed while connecting');
  }
  return hostNow;
}

/** Probe sandbox running state, open host environment, refresh host profile, and stat environment root directory. */
export async function openAndVerifyEnvironment({
  hosts, daemons, profiles, provider, row, workspace_id, startStopped, onDestroyed, onOpened,
}) {
  const daemonClient = await ensureSandboxRunning({ daemons, provider, row, startStopped, onDestroyed });
  const environment = await hosts.openEnvironment(row.principal_id, {
    host_id: row.host_id, root: row.remote_root, key: `ws:${workspace_id}`, container_id: row.container_id ?? undefined,
  });
  onOpened?.(environment);
  const tracked = hosts.environments?.get(`ws:${workspace_id}`) === environment;
  await profiles?.refresh(row.host_id);
  const target = await environment.fs.resolve('.', { cwd: row.kind === EnvironmentKind.sandbox ? '/workspace' : row.remote_root });
  const info = await environment.fs.stat(target);
  requireThat(info?.type === 'directory', 'environment-root-not-directory');
  return { daemonClient, environment, tracked };
}

/** Clean up partial resources after create() fails and re-read the fresh workspace row afterwards (#219). */
export async function runCreateFailureCleanup({
  store, registry, daemons, daemonClient, principal, host_id, workspace_id, anchorHome, dshId, containerId, ambiguous, closeWorkspace,
}) {
  const before = store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(workspace_id);
  const regCleanupFailed = Boolean(dshId && before?.dsh_workspace_id !== dshId)
    && !(await runAuditedCleanup(store, principal, 'workspace.registry_cleanup', workspace_id, { dsh_workspace_id: dshId }, () => registry.delete(dshId)));
  const cleanupClient = daemons?.getClient?.(host_id) ?? daemonClient;
  const cleanupFailed = Boolean(containerId && cleanupClient && !ambiguous && before?.state !== EnvironmentState.ready)
    && !(await runAuditedCleanup(store, principal, 'workspace.sandbox_cleanup', workspace_id, { container_id: containerId }, () => cleanupClient.removeSandbox(containerId, true)));
  if (before?.state !== EnvironmentState.ready) {
    await closeWorkspace();
    await rm(anchorHome, { recursive: true, force: true });
  }
  const cur = store.db.prepare('SELECT state,tombstone,error_code,container_id,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(workspace_id);
  return { cur, regCleanupFailed, cleanupFailed };
}

export function isCreatingRow(db, workspace_id) {
  const cur = db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(workspace_id);
  return cur?.state === EnvironmentState.creating && cur.tombstone === 0;
}

export function listWorkspaceRows(db, principal, { host_id, include_failed = false } = {}) {
  const rows = include_failed
    ? db.prepare('SELECT * FROM workspaces WHERE principal_id=? AND state!=? ORDER BY name').all(principal, EnvironmentState.removed)
    : db.prepare('SELECT * FROM workspaces WHERE principal_id=? AND state=? ORDER BY name').all(principal, EnvironmentState.ready);
  return rows.filter(row => host_id === undefined || row.host_id === host_id);
}

/** Decide whether a failed create() whose row is already removed/tombstoned must persist pending cleanup (I6/E8/#229). */
export function planRemovedCreateCleanup({ cur, containerId, dshId, ambiguous, cleanupFailed, regCleanupFailed }) {
  const unseenContainerFailed = Boolean(cleanupFailed && containerId && cur.container_id !== containerId);
  const shouldPersist = Boolean(ambiguous || unseenContainerFailed || (regCleanupFailed && dshId));
  return {
    shouldPersist,
    persistOpts: {
      containerId: (ambiguous || unseenContainerFailed) ? containerId : null,
      dshId: regCleanupFailed ? dshId : null,
      allowFromRemoved: true,
    },
    shouldAuditOrphan: Boolean((cleanupFailed && containerId) || ambiguous || regCleanupFailed),
  };
}

/** Check in-use occupancy and delete dsh registry entry before remove() claims DB state (F5, #56). */
export async function prepareRemoveRegistry({ store, inUse, registry, principal, row, workspace_id, retireOfflineHost, nowFn }) {
  const busy = inUse ? await inUse(principal, row, { retireOfflineHost }) : null;
  if (busy) {
    store.audit(principal, 'workspace.remove', workspace_id, 'conflict', { code: 'workspace-in-use', ...busy });
    throw new StudioError('workspace-in-use', `workspace ${row.name} is in use (${busy.reason})`);
  }
  if (!row.dsh_workspace_id) return { refreshed: false };
  try {
    await registry.delete(row.dsh_workspace_id);
    store.db.prepare('UPDATE workspaces SET dsh_workspace_id=NULL,updated_at=? WHERE workspace_id=?').run(nowFn(), workspace_id);
    return { refreshed: true };
  } catch (regErr) {
    if (isDeterministicRemoveConflict(regErr)) {
      store.audit(principal, 'workspace.remove', workspace_id, 'conflict', { code: regErr.code ?? 'workspace-in-use' });
      throw regErr;
    }
    return { pendingCleanup: true, error: regErr };
  }
}

/** Prepare anchor directory & dsh registry entry for a reconcile promotion, tolerating concurrent removal (#236). */
export async function prepareReconcilePromotion({ store, registry, anchorHome, row }) {
  const fresh = store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
  if (!fresh || fresh.state === EnvironmentState.removed || fresh.tombstone === 1 || fresh.error_code === REMOVE_PENDING_CODE || fresh.state === EnvironmentState.ready) {
    return null;
  }
  try {
    await mkdir(row.anchor_path, { recursive: true, mode: 0o700 });
    const createdDshId = fresh.dsh_workspace_id ? null : (await registry.create(row.anchor_path, row.name)).id;
    return { dshId: fresh.dsh_workspace_id ?? createdDshId, createdDshId };
  } catch (err) {
    const after = store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
    if (!after || after.state === EnvironmentState.removed || after.tombstone === 1) {
      await rm(anchorHome, { recursive: true, force: true }).catch(rmErr => { void rmErr; });
    } else {
      store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, 'error', { message: err?.message ?? String(err) });
    }
    return null;
  }
}

/** Clean up a dsh registry entry and anchor created during a reconcile promotion that lost a concurrent race. */
export async function cleanupUnpromotedReconcile({ store, registry, anchorHome, row, createdDshId }) {
  const after = store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
  let needPendingCleanup = false;
  if (createdDshId && after?.dsh_workspace_id !== createdDshId) {
    const ok = await runAuditedCleanup(store, row.principal_id, 'workspace.reconcile', row.workspace_id, { dsh_workspace_id: createdDshId }, () => registry.delete(createdDshId));
    if (!ok && after && after.state !== EnvironmentState.removed && after.tombstone === 0 && after.error_code === REMOVE_PENDING_CODE) {
      needPendingCleanup = true;
    }
  }
  if (!after || after.state === EnvironmentState.removed || after.tombstone === 1) {
    await rm(anchorHome, { recursive: true, force: true });
  }
  return needPendingCleanup;
}

export function isRemovePendingRow(row) {
  return Boolean(row && row.tombstone === 0 && row.state === EnvironmentState.unknown && row.error_code === REMOVE_PENDING_CODE);
}

export function isPendingSandboxRow(row) {
  return Boolean(
    row && row.tombstone === 0
    && (row.state === EnvironmentState.unknown || row.state === EnvironmentState.creating || row.state === EnvironmentState.failed),
  );
}

export function shouldSkipAutoReconnect(cur, identityVerified) {
  if (!cur?.code || cur.code === 'container-stopped') return false;
  if (identityVerified && cur.code === HOST_IDENTITY_CHANGED) return false;
  return PERMANENT_RETRY_STOP.has(cur.code);
}

export function selectReconcileWork(db, { filterHostId, creatingIds, removingIds }) {
  const matchHost = row => !filterHostId || row.host_id === filterHostId;
  const tombstones = db.prepare('SELECT anchor_path, host_id FROM workspaces WHERE tombstone=1 OR state=?').all(EnvironmentState.removed).filter(matchHost);
  const stuckHosts = db.prepare('SELECT * FROM workspaces WHERE kind=? AND state=?').all(EnvironmentKind.host, EnvironmentState.creating)
    .filter(r => matchHost(r) && !creatingIds.has(r.workspace_id));
  const removePending = db.prepare('SELECT * FROM workspaces WHERE state=? AND error_code=?').all(EnvironmentState.unknown, REMOVE_PENDING_CODE)
    .filter(r => matchHost(r) && !removingIds.has(r.workspace_id));
  const pendingSandboxes = db.prepare('SELECT * FROM workspaces WHERE kind=? AND state IN (?,?,?)')
    .all(EnvironmentKind.sandbox, EnvironmentState.unknown, EnvironmentState.creating, EnvironmentState.failed)
    .filter(r => matchHost(r) && !creatingIds.has(r.workspace_id) && !removingIds.has(r.workspace_id));
  return { tombstones, stuckHosts, removePending, pendingSandboxes };
}

export function selectPostReconcileRows(db, filterHostId) {
  const matchHost = row => !filterHostId || row.host_id === filterHostId;
  const bad = db.prepare('SELECT workspace_id,anchor_path,host_id,error_code FROM workspaces WHERE state IN (?,?)').all(EnvironmentState.failed, EnvironmentState.unknown).filter(matchHost);
  const ready = db.prepare('SELECT * FROM workspaces WHERE state=?').all(EnvironmentState.ready).filter(matchHost);
  return { bad, ready };
}
