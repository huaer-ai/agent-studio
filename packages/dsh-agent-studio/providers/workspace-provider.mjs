// Workspaces / Environments (FR-06, Q2=B, Q3=B): a directory or sandbox on a registered host,
// shown by dsh through a private central anchor directory. Persistence is the `workspaces` table (schema >= 14).
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { localHostIdentity } from '../hosts/ssh-host.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, StudioError, now, requireThat } from '../store.mjs';
import { HOST_IDENTITY_CHANGED, clearPendingIdentityWorkspace, workspaceAwaitingIdentityConfirmation } from './host-view.mjs';
import {
  cleanupUnpromotedReconcile, disposeProviderWork, isCreatingRow, isPendingSandboxRow, listWorkspaceRows, notifyListeners, openAndVerifyEnvironment,
  planRemovedCreateCleanup, prepareReconcilePromotion, prepareRemoveRegistry, propagateHostGeneration, readOpenHost, runCreateFailureCleanup,
  runDrainRemovePending, runReconnectHost, runReconnectSuspendedOnHost, scheduleReconnect,
  selectPostReconcileRows, selectReconcileWork, verifyOpenBindingLive,
} from './workspace-guards.mjs';
import {
  AMBIGUOUS_DAEMON_ERRORS, PERMANENT_RETRY_STOP, REMOVE_PENDING_CODE,
  WORKSPACE_NAME, anchorHomeOf, buildRouterEntry, buildSandboxPayload, canonicalWorkspaceRoot, coalesceConnect, folderName, groupRowsByHost,
  connectedSandboxError, isMatchingReconcileContainer, listHostSandboxes,
  removeSandboxOnDaemon, requireWorkspaceSlot, validateWorkspaceCreate, viewWorkspace as view,
} from './workspace-helpers.mjs';
import {
  assertWorktreeCleanBeforeRemove, cleanupFailedCreateWorktree, parseWorktreeInput,
  provisionWorktreeOnDaemon, reconcileOrphanWorktrees, removeWorktreeOnDaemon,
} from './workspace-worktree.mjs';

export { WORKSPACE_NAME, folderName };

export class WorkspaceProvider {
  constructor({ store, hosts, router, registry, anchorsRoot, dshHome = process.env.DSH_HOME, privateRoots = [], retry = { minMs: 1000, maxMs: 30000 }, watch, profiles, daemons, inUse, getCoordinator, onSuspend = () => {}, timers = { set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { store, hosts, router, registry, anchorsRoot, dshHome, privateRoots, retry, watch, profiles, daemons, inUse, getCoordinator, onSuspend, timers });
    this.state = new Map(); this.connecting = new Map(); this.attempts = new Map(); this.pending = new Map();
    this.creatingIds = new Set(); this.reconcilingIds = new Set(); this.removingIds = new Set();
    this.reconcileChain = Promise.resolve(); this.reconcilePending = new Set(); this.disposed = false;
    this.listeners = new Set(); this.unsubscribe = hosts.onEvent(event => this.onHostEvent(event));
  }

  onEvent(listener) { if (typeof listener !== 'function') return () => {}; this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  #emit(event) { notifyListeners(this.listeners, event); }

  #clearPending(workspace_id) {
    const timer = this.pending.get(workspace_id);
    if (timer !== undefined) { this.timers.clear(timer); this.pending.delete(workspace_id); }
  }
  #notifySuspend(anchor, code) { try { this.onSuspend?.(anchor, code); } catch (err) { console.warn('onSuspend error:', err?.message ?? err); } }
  #suspend(workspace_id, anchor, code) { this.router.suspendWorkspace(anchor, code); this.#notifySuspend(anchor, code); this.setConnection(workspace_id, ChannelState.suspended, code); }

  row(principal, workspace_id) {
    requireThat(!this.removingIds.has(workspace_id), 'workspace-removing', 'workspace removal is in progress');
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=? AND principal_id=?').get(workspace_id, principal);
    requireThat(row && row.state === EnvironmentState.ready, 'workspace-not-found');
    return row;
  }
  anyLiveRow(principal, workspace_id) {
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=? AND principal_id=?').get(workspace_id, principal);
    requireThat(row && row.state !== EnvironmentState.removed, 'workspace-not-found');
    return row;
  }
  get(principal, workspace_id) { return view(this.row(principal, workspace_id), this.state.get(workspace_id)); }
  /** Resolve one router-owned anchor, including failed workspaces but never a different owner or a tombstoned removal state. */
  byAnchor(principal, anchor) {
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE anchor_path=? AND principal_id=? AND state!=?').get(anchor, principal, EnvironmentState.removed);
    return row ? view(row, this.state.get(row.workspace_id)) : undefined;
  }
  list(principal, opts) { return listWorkspaceRows(this.store.db, principal, opts).map(row => view(row, this.state.get(row.workspace_id))); }
  setConnection(workspace_id, state, code) {
    const prev = this.state.get(workspace_id);
    const next = code === undefined ? { state } : { state, code };
    this.state.set(workspace_id, next);
    if (!prev || prev.state !== next.state || prev.code !== next.code) {
      this.#emit({ type: 'connection', workspace_id, state, ...(code !== undefined ? { code } : {}) });
    }
  }
  anchorHome(anchor) { return anchorHomeOf(this.anchorsRoot, anchor); }
  #isCreating(workspace_id) { return isCreatingRow(this.store.db, workspace_id); }

  #persistPendingCleanup(workspace_id, anchor, { containerId = null, dshId = null, allowFromRemoved = false } = {}) {
    const suffix = allowFromRemoved
      ? 'WHERE workspace_id=? AND EXISTS (SELECT 1 FROM hosts WHERE host_id=workspaces.host_id AND state!=?)'
      : 'WHERE workspace_id=? AND state!=? AND tombstone=0';
    const args = [EnvironmentState.unknown, REMOVE_PENDING_CODE, containerId, dshId, now(), workspace_id, allowFromRemoved ? HostState.removed : EnvironmentState.removed];
    let changes = 0;
    try { changes = this.store.db.prepare(`UPDATE workspaces SET state=?,error_code=?,tombstone=0,container_id=COALESCE(?,container_id),dsh_workspace_id=COALESCE(?,dsh_workspace_id),updated_at=? ${suffix}`).run(...args).changes; } catch { changes = 0; }
    if (changes === 1) { this.#suspend(workspace_id, anchor, REMOVE_PENDING_CODE); return true; }
    this.router.suspendWorkspace(anchor, 'workspace-removed'); this.#notifySuspend(anchor, 'workspace-removed'); this.state.delete(workspace_id);
    return false;
  }

  async create(principal, { host_id, root: inputRoot, name, kind = EnvironmentKind.host, image, worktree }) {
    const repoRoot = canonicalWorkspaceRoot(inputRoot);
    const worktreeSpec = parseWorktreeInput(worktree, kind, name);
    const centralIdentity = kind === EnvironmentKind.sandbox ? await localHostIdentity() : undefined;
    const validated = validateWorkspaceCreate({ principal, host_id, root: repoRoot, name, kind, image, hosts: this.hosts, profiles: this.profiles, dshHome: this.dshHome, privateRoots: this.privateRoots, centralIdentity });
    const { host, resolvedImage } = validated;
    const workspace_id = `ws-${randomUUID()}`;
    const anchor = join(this.anchorsRoot, workspace_id, folderName(name));
    const at = now();
    let root = repoRoot, worktreeMeta = null, worktreeCreated = false, daemonClient = null;
    this.creatingIds.add(workspace_id);
    try {
      if (worktreeSpec) {
        const prov = await provisionWorktreeOnDaemon({ daemons: this.daemons, profiles: this.profiles, host_id, workspace_id, repoRoot, worktreeSpec, validated });
        daemonClient = prov.daemonClient; root = prov.worktreeRoot; worktreeMeta = prov.worktreeMeta; worktreeCreated = true;
      }
      this.store.transaction(() => {
        requireWorkspaceSlot(this.store.db, { principal, host_id, root });
        this.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at,worktree_meta)
          VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?)`).run(workspace_id, principal, name, host_id, kind, root, anchor, host.generation ?? 1, EnvironmentState.creating, at, at, worktreeMeta ? JSON.stringify(worktreeMeta) : null);
        this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.creating, { host_id, kind, root, ...(worktreeMeta ? { worktree_branch: worktreeMeta.branch, worktree_mode: worktreeMeta.mode } : {}) });
      });
    } catch (preErr) {
      this.creatingIds.delete(workspace_id);
      if (worktreeCreated) await cleanupFailedCreateWorktree({ daemons: this.daemons, daemonClient, host_id, workspace_id, store: this.store, principal });
      throw preErr;
    }
    let containerId = null, dshId = null, creatingContainer = false;
    try {
      if (kind === EnvironmentKind.sandbox) {
        requireThat(Boolean(this.daemons), 'daemon-unavailable', 'Go Host Daemon is required to create Docker sandboxes');
        const registryAuth = this.profiles?.resolveRegistryAuth ? await this.profiles.resolveRegistryAuth(principal, host_id, resolvedImage) : undefined;
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        daemonClient = daemonClient ?? this.daemons.getClient(host_id) ?? await this.daemons.ensureConnected(host_id);
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        creatingContainer = true;
        const created = await daemonClient.createSandbox(buildSandboxPayload({ workspace_id, principal, name, root, registryAuth, ...validated }));
        creatingContainer = false;
        containerId = created.container_id;
        requireThat(this.store.db.prepare('UPDATE workspaces SET container_id=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0').run(containerId, now(), workspace_id, EnvironmentState.creating).changes === 1, 'workspace-removed');
      }
      requireThat(this.#isCreating(workspace_id), 'workspace-removed');
      await mkdir(anchor, { recursive: true, mode: 0o700 });
      this.router.suspendWorkspace(anchor, 'environment-connecting'); this.#notifySuspend(anchor, 'environment-connecting');
      await this.connect(workspace_id);
      requireThat(this.#isCreating(workspace_id), 'workspace-removed');
      dshId = (await this.registry.create(anchor, name)).id;
      this.store.transaction(() => {
        requireThat(this.store.db.prepare('UPDATE workspaces SET state=?,dsh_workspace_id=?,error_code=NULL,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0')
          .run(EnvironmentState.ready, dshId, now(), workspace_id, EnvironmentState.creating).changes === 1, 'workspace-removed');
        this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.ready, { host_id, kind, root, container_id: containerId, dsh_workspace_id: dshId });
      });
    } catch (error) {
      const code = error.code ?? 'workspace-create-failed';
      const ambiguous = creatingContainer && AMBIGUOUS_DAEMON_ERRORS.has(code);
      const { cur, regCleanupFailed, cleanupFailed } = await runCreateFailureCleanup({
        store: this.store, registry: this.registry, daemons: this.daemons, daemonClient, principal, host_id, workspace_id,
        anchorHome: this.anchorHome(anchor), dshId, containerId, ambiguous, closeWorkspace: () => this.close(workspace_id),
      });
      if (worktreeCreated && !ambiguous && !cleanupFailed) await cleanupFailedCreateWorktree({ daemons: this.daemons, daemonClient, host_id, workspace_id, store: this.store, principal });
      if (cur && (cur.state === EnvironmentState.removed || cur.tombstone === 1)) {
        const plan = planRemovedCreateCleanup({ cur, containerId, dshId, ambiguous, cleanupFailed, regCleanupFailed });
        const persisted = plan.shouldPersist && this.#persistPendingCleanup(workspace_id, anchor, plan.persistOpts);
        if (!persisted) {
          if (plan.shouldAuditOrphan) this.store.audit(principal, 'workspace.create_cleanup_orphaned', workspace_id, EnvironmentState.removed, { container_id: containerId, dsh_workspace_id: regCleanupFailed ? dshId : null, ambiguous, cleanup_failed: cleanupFailed, registry_cleanup_failed: regCleanupFailed });
          this.router.suspendWorkspace(anchor, 'workspace-removed'); this.#notifySuspend(anchor, 'workspace-removed'); this.state.delete(workspace_id);
        }
      } else if (cur && cur.error_code === REMOVE_PENDING_CODE) {
        if ((cleanupFailed && containerId) || ambiguous || regCleanupFailed) this.#persistPendingCleanup(workspace_id, anchor, { containerId, dshId: regCleanupFailed ? dshId : null });
        else { this.router.suspendWorkspace(anchor, REMOVE_PENDING_CODE); this.#notifySuspend(anchor, REMOVE_PENDING_CODE); }
      } else if (cur && cur.state !== EnvironmentState.ready) {
        if (cleanupFailed || regCleanupFailed) {
          this.#persistPendingCleanup(workspace_id, anchor, { containerId: cleanupFailed ? containerId : null, dshId: regCleanupFailed ? dshId : null });
          this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.unknown, { code: REMOVE_PENDING_CODE });
        } else {
          this.router.suspendWorkspace(anchor, code); this.#notifySuspend(anchor, code);
          const nextState = ambiguous ? EnvironmentState.unknown : EnvironmentState.failed;
          this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0').run(nextState, code, now(), workspace_id, EnvironmentState.creating);
          this.store.audit(principal, 'workspace.create', workspace_id, nextState, { code });
        }
      }
      throw error;
    } finally { this.creatingIds.delete(workspace_id); }
    return view(this.anyLiveRow(principal, workspace_id), this.state.get(workspace_id));
  }

  connect(workspace_id, opts = {}) { return coalesceConnect(this.connecting, workspace_id, opts, next => this.openAndBind(workspace_id, next)); }

  #markContainerDestroyed(row) {
    // Commit only the inspected generation and container, never a concurrent
    // removal or a second observation of the same destruction (I4 / #110).
    const nextGen = row.generation + 1;
    const upd = this.store.db.prepare(`UPDATE workspaces SET generation=?,error_code=?,updated_at=?
      WHERE workspace_id=? AND generation=? AND container_id=? AND state=? AND tombstone=0 AND error_code IS NOT ?`)
      .run(nextGen, 'container-destroyed-externally', now(), row.workspace_id, row.generation, row.container_id, row.state, 'container-destroyed-externally');
    if (upd.changes === 1) this.store.audit(row.principal_id, 'workspace.container_destroyed', row.workspace_id, 'suspended', { container_id: row.container_id, generation: nextGen });
    return upd.changes === 1;
  }

  async openAndBind(workspace_id, { startStopped = false, allowReplacedIdentity = false } = {}) {
    requireThat(!this.disposed, 'workspace-unavailable', 'workspace provider disposed');
    requireThat(!this.removingIds.has(workspace_id), 'workspace-removing', 'workspace removal is in progress');
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    requireThat(row && row.state !== EnvironmentState.removed && row.error_code !== REMOVE_PENDING_CODE, 'workspace-not-found');
    this.#clearPending(workspace_id);
    this.setConnection(workspace_id, ChannelState.connecting);
    this.router.suspendWorkspace(row.anchor_path, 'environment-connecting');
    let environment;
    try {
      // The channel map is empty after a restart. Never probe or rebind a
      // known-deleted sandbox, even on an explicit reconnect (E6).
      requireThat(row.error_code !== 'container-destroyed-externally', 'container-destroyed-externally', 'sandbox was deleted; remove the workspace and open a new sandbox');
      // #173: never auto-connect an existing workspace onto a host replaced with a different machine identity.
      const hostInit = readOpenHost(this.store.db, row.host_id);
      requireThat(allowReplacedIdentity || !workspaceAwaitingIdentityConfirmation(hostInit, workspace_id), HOST_IDENTITY_CHANGED, 'host was replaced by a different machine; verify and reconnect or remove this workspace explicitly');
      const { daemonClient, tracked } = await openAndVerifyEnvironment({
        hosts: this.hosts, daemons: this.daemons, profiles: this.profiles, provider: this, row, workspace_id, startStopped,
        onDestroyed: targetRow => this.#markContainerDestroyed(targetRow),
        onOpened: env => { environment = env; },
      });
      const ensureLive = () => verifyOpenBindingLive({
        db: this.store.db, row, hostInit, allowReplacedIdentity, removingIds: this.removingIds,
        disposed: this.disposed, tracked, environments: this.hosts.environments, environment,
      });
      const hostNow = ensureLive();
      const activeDaemon = environment.daemon ?? daemonClient ?? this.daemons?.getClient(row.host_id);
      this.router.bindWorkspace(row.anchor_path, buildRouterEntry({ environment, row, watch: this.watch, activeDaemon, profiles: this.profiles }));
      environment.search?.warm();
      // I11: if a Go Host Daemon client is bound to this environment, hook & reattach surviving runs with last_seq.
      if (activeDaemon) await (this.getCoordinator?.()?.reconcileEnvironment?.(workspace_id, activeDaemon) ?? activeDaemon.attachActiveRuns(workspace_id));
      const latestHost = ensureLive();
      if (allowReplacedIdentity) {
        if (hostNow && latestHost && latestHost.identity !== hostNow.identity) throw new StudioError(HOST_IDENTITY_CHANGED, 'host identity changed while connecting');
        clearPendingIdentityWorkspace(this.store.db, row.host_id, workspace_id, latestHost?.identity);
      }
      this.#clearPending(workspace_id);
      this.setConnection(workspace_id, ChannelState.connected);
      this.attempts.delete(workspace_id);
      environment.lost.then(error => this.onLost(workspace_id, environment, error)).catch(err => { void err; });
      return environment;
    } catch (error) {
      if (environment) { try { await environment.close(); } catch (closeError) { if (!this.disposed) this.store.audit(row.principal_id, 'workspace.close_cleanup', workspace_id, 'error', { message: closeError?.message ?? String(closeError) }); } }
      if (this.disposed) throw error;
      const replaced = this.hosts.environments?.has(`ws:${workspace_id}`) && this.hosts.environments.get(`ws:${workspace_id}`) !== environment;
      const cur = this.store.db.prepare('SELECT state,error_code FROM workspaces WHERE workspace_id=?').get(workspace_id);
      if (!replaced) {
        if (!cur || cur.state === EnvironmentState.removed) {
          this.#clearPending(row.workspace_id);
    this.router.suspendWorkspace(row.anchor_path, 'workspace-removed'); this.#notifySuspend(row.anchor_path, 'workspace-removed'); this.state.delete(workspace_id);
        } else {
          this.#suspend(workspace_id, row.anchor_path, cur.error_code === REMOVE_PENDING_CODE ? REMOVE_PENDING_CODE : (error.code ?? 'environment-unavailable'));
        }
      }
      throw error;
    }
  }

  onLost(workspace_id, environment, error) {
    if (this.disposed || this.removingIds.has(workspace_id)) return;
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    if (!row || row.state === EnvironmentState.removed || row.error_code === REMOVE_PENDING_CODE) return;
    const current = this.hosts.environments.get(`ws:${workspace_id}`);
    if (current !== undefined && current !== environment) return;
    const code = error.code ?? 'channel-disconnected';
    this.router.suspendWorkspace(row.anchor_path, code); this.#notifySuspend(row.anchor_path, code); this.setConnection(workspace_id, ChannelState.suspended, code);
    if (PERMANENT_RETRY_STOP.has(code)) this.#clearPending(workspace_id);
    else this.schedule(workspace_id);
  }

  schedule(workspace_id) { scheduleReconnect({ workspace_id, isDisposed: () => this.disposed, removingIds: this.removingIds, state: this.state, attempts: this.attempts, retry: this.retry, timers: this.timers, pending: this.pending, connectFn: id => this.connect(id) }); }
  onHostEvent(event) { if (event.type === 'generation') propagateHostGeneration({ db: this.store.db, host_id: event.host_id, generation: event.generation, nowFn: now, suspend: (id, anchor, code) => this.#suspend(id, anchor, code) }); }

  async reconnect(principal, workspace_id) {
    const row = this.row(principal, workspace_id);
    requireThat(row.state === EnvironmentState.ready, 'workspace-not-ready');
    const inflight = this.connecting.get(workspace_id)?.promise;
    if (inflight) await Promise.allSettled([inflight]);
    const live = () => requireThat(!this.disposed, 'workspace-unavailable', 'workspace provider disposed');
    live(); await this.close(workspace_id, { preserveProcesses: true });
    live(); await this.connect(workspace_id, { startStopped: true, allowReplacedIdentity: true });
    live(); this.store.audit(principal, 'workspace.reconnect', workspace_id, ChannelState.connected, {});
    return this.get(principal, workspace_id);
  }

  /** Rebind or reconnect ready environments on a host after Profile change without killing live PTY/exec processes (#70, Q1=C). */
  reconnectHost(host_id) {
    return runReconnectHost({ db: this.store.db, hosts: this.hosts, profiles: this.profiles, router: this.router, watch: this.watch, state: this.state, connecting: this.connecting, removingIds: this.removingIds, isDisposed: () => this.disposed, recheckSandbox: (row, rebind) => this.#recheckSandbox(row, rebind), close: (id, opts) => this.close(id, opts), connectFn: (id, opts) => this.connect(id, opts), schedule: id => this.schedule(id), host_id });
  }

  async #recheckSandbox(row, rebind) {
    const id = row.workspace_id, key = `ws:${id}`, environment = this.hosts.environments?.get(key), channel = this.state.get(id);
    const code = await connectedSandboxError({ daemons: this.daemons, provider: this, row, environment });
    if (this.disposed || this.removingIds.has(id) || this.state.get(id) !== channel || this.hosts.environments?.get(key) !== environment) return 0;
    const current = this.store.db.prepare('SELECT generation,container_id FROM workspaces WHERE workspace_id=? AND state=? AND tombstone=0').get(id, EnvironmentState.ready);
    if (!current || current.generation !== row.generation || current.container_id !== row.container_id) return 0;
    if (!code) { rebind?.(); return 0; }
    if (code === 'container-destroyed-externally' && !this.#markContainerDestroyed(row)) return 0;
    this.#suspend(id, row.anchor_path, code);
    await this.close(id, { preserveProcesses: true }); this.schedule(id);
    return code === 'container-stopped' || code === 'container-destroyed-externally' ? 1 : 0;
  }

  /** Reconnect suspended/disconnected ready workspaces when a host daemon comes online via Reverse WS (N-a; #37/#60/#173). */
  reconnectSuspendedOnHost(host_id) {
    return runReconnectSuspendedOnHost({ db: this.store.db, state: this.state, removingIds: this.removingIds, isDisposed: () => this.disposed, suspend: (id, anchor, code) => this.#suspend(id, anchor, code), connectFn: (id, opts) => this.connect(id, opts), schedule: id => this.schedule(id), host_id });
  }

  /** Startup or explicit reconcile (Q2=B, Q3=B, E12, K7 serialized). */
  async reconcile({ host_id: filterHostId } = {}) {
    const prev = this.reconcileChain;
    let release;
    this.reconcileChain = new Promise(resolve => { release = resolve; });
    await prev;
    try {
      if (this.disposed) return { workspaces: 0, tombstones: 0, reconciled: 0, settled: Promise.resolve([]) };
      const { tombstones, stuckHosts, removePending, pendingSandboxes } = selectReconcileWork(this.store.db, { filterHostId, creatingIds: this.creatingIds, removingIds: this.removingIds });
      for (const dead of tombstones) { this.router.suspendWorkspace(dead.anchor_path, 'workspace-removed'); this.#notifySuspend(dead.anchor_path, 'workspace-removed'); }
      // Fail-closed (C-P1-5): synchronously suspend every unconnected non-removed workspace BEFORE any async daemon/registry IO.
      const preRows = this.store.db.prepare('SELECT workspace_id,host_id,anchor_path,state,error_code FROM workspaces WHERE tombstone=0 AND state!=?').all(EnvironmentState.removed);
      for (const item of preRows) {
        if (filterHostId && item.host_id !== filterHostId) continue;
        if (this.creatingIds.has(item.workspace_id) || this.removingIds.has(item.workspace_id)) continue;
        if (this.state.get(item.workspace_id)?.state === ChannelState.connected) continue;
        const code = item.state === EnvironmentState.ready ? (item.error_code === 'container-destroyed-externally' ? 'container-destroyed-externally' : 'environment-connecting') : (item.error_code || 'workspace-unavailable');
        this.router.suspendWorkspace(item.anchor_path, code); this.#notifySuspend(item.anchor_path, code);
      }
      let reconciled = 0;
      for (const row of stuckHosts) {
        if (this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0').run(EnvironmentState.failed, 'host-create-interrupted', now(), row.workspace_id, EnvironmentState.creating).changes === 1) {
          this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.failed, { reason: 'host-create-interrupted' }); reconciled += 1;
        }
      }
      for (const row of removePending) {
        if (this.disposed) break; if (this.removingIds.has(row.workspace_id)) continue;
        this.#suspend(row.workspace_id, row.anchor_path, REMOVE_PENDING_CODE);
        if (row.kind === EnvironmentKind.host && !this.reconcilingIds.has(row.workspace_id)) {
          this.reconcilingIds.add(row.workspace_id);
          try { reconciled += await this.#drainRemovePending(row); } catch (err) { this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, 'error', { message: err?.message ?? String(err) }); } finally { this.reconcilingIds.delete(row.workspace_id); }
        }
      }
      if (!this.disposed && pendingSandboxes.length > 0 && this.daemons) {
        for (const [host_id, list] of groupRowsByHost(pendingSandboxes)) {
          if (this.disposed) break;
          const byEnv = await listHostSandboxes({ daemons: this.daemons, store: this.store, host_id, principal_id: list[0].principal_id, allowStart: list.some(r => r.error_code !== REMOVE_PENDING_CODE) });
          if (this.disposed || !byEnv) continue;
          for (const staleRow of list) {
            if (this.disposed) break;
            if (this.reconcilingIds.has(staleRow.workspace_id) || this.removingIds.has(staleRow.workspace_id) || this.creatingIds.has(staleRow.workspace_id)) continue;
            const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(staleRow.workspace_id);
            if (!isPendingSandboxRow(row)) continue;
            this.reconcilingIds.add(row.workspace_id);
            try { reconciled += await this.#reconcileSandboxRow(row, byEnv.get(row.workspace_id)); } catch (err) { this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, 'error', { message: err?.message ?? String(err) }); } finally { this.reconcilingIds.delete(row.workspace_id); }
          }
        }
      }
      if (!this.disposed && this.daemons) {
        reconciled += await reconcileOrphanWorktrees({ daemons: this.daemons, store: this.store, filterHostId, creatingIds: this.creatingIds, removingIds: this.removingIds });
      }
      if (this.disposed) return { workspaces: 0, tombstones: tombstones.length, reconciled, settled: Promise.resolve([]) };
      const { bad, ready: rows } = selectPostReconcileRows(this.store.db, filterHostId);
      for (const item of bad) { const bc = item.error_code || 'workspace-unavailable'; this.router.suspendWorkspace(item.anchor_path, bc); this.#notifySuspend(item.anchor_path, bc); }
      const settled = [], hostMeta = new Map();
      const hostOf = hid => { if (!hostMeta.has(hid)) hostMeta.set(hid, readOpenHost(this.store.db, hid)); return hostMeta.get(hid); };
      for (const row of rows) {
        const id = row.workspace_id, openKey = `ws:${id}`, cur = this.state.get(id);
        if (this.disposed || this.removingIds.has(id)) continue;
        if (workspaceAwaitingIdentityConfirmation(hostOf(row.host_id), id)) { this.#suspend(id, row.anchor_path, HOST_IDENTITY_CHANGED); continue; }
        if (cur?.state === ChannelState.connected && (!this.hosts.environments || this.hosts.environments.has(openKey))) {
          if (row.kind === EnvironmentKind.sandbox) reconciled += await this.#recheckSandbox(row);
          continue;
        }
        if (cur?.state === ChannelState.suspended && (cur.code === 'container-destroyed-externally' || cur.code === HOST_IDENTITY_CHANGED)) continue;
        if (this.connecting.has(id)) { settled.push(this.connecting.get(id).promise); continue; }
        this.#suspend(id, row.anchor_path, 'environment-connecting');
        const task = (this.hosts.environments?.has(openKey) ? this.close(id, { preserveProcesses: true }).then(() => (this.disposed ? undefined : this.connect(id))) : this.connect(id)).catch(err => { void err; this.schedule(id); });
        this.reconcilePending.add(task); task.finally(() => this.reconcilePending.delete(task)); settled.push(task);
      }
      return { workspaces: rows.length, tombstones: tombstones.length, reconciled, settled: Promise.allSettled(settled) };
    } finally { release(); }
  }

  #drainRemovePending(staleRow) { return runDrainRemovePending({ store: this.store, registry: this.registry, removingIds: this.removingIds, finalizeRemoved: (principal, row) => this.#finalizeRemoved(principal, row), staleRow }); }

  async #reconcileSandboxRow(row, match) {
    if (row.state === EnvironmentState.unknown && row.error_code === REMOVE_PENDING_CODE) return match ? 0 : this.#drainRemovePending(row);
    if (isMatchingReconcileContainer(row, match)) {
      const prep = await prepareReconcilePromotion({ store: this.store, registry: this.registry, anchorHome: this.anchorHome(row.anchor_path), row });
      if (!prep) return 0; const { dshId, createdDshId } = prep;
      let promoted = false;
      try {
        promoted = this.store.transaction(() => {
          const upd = this.store.db.prepare('UPDATE workspaces SET state=?,container_id=?,dsh_workspace_id=?,error_code=NULL,updated_at=? WHERE workspace_id=? AND tombstone=0 AND state IN (?,?,?) AND COALESCE(error_code,\'\')!=?').run(EnvironmentState.ready, match.container_id, dshId, now(), row.workspace_id, EnvironmentState.unknown, EnvironmentState.creating, EnvironmentState.failed, REMOVE_PENDING_CODE);
          if (upd.changes === 0) return false;
          this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.ready, { container_id: match.container_id });
          return true;
        });
      } catch (txError) { this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, 'error', { message: txError?.message ?? String(txError) }); }
      if (!promoted) {
        if (await cleanupUnpromotedReconcile({ store: this.store, registry: this.registry, anchorHome: this.anchorHome(row.anchor_path), row, createdDshId })) this.#persistPendingCleanup(row.workspace_id, row.anchor_path, { dshId: createdDshId });
        return 0;
      }
      return 1;
    }
    if (row.state === EnvironmentState.unknown || row.state === EnvironmentState.creating) {
      const reason = match?.running === false ? 'container-stopped' : 'container-missing';
      if (this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND tombstone=0 AND state IN (?,?) AND COALESCE(error_code,\'\')!=?').run(EnvironmentState.failed, reason, now(), row.workspace_id, EnvironmentState.unknown, EnvironmentState.creating, REMOVE_PENDING_CODE).changes === 1) {
        this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.failed, { reason }); return 1;
      }
    }
    return 0;
  }

  async close(workspace_id, opts) { const env = this.hosts.environments.get(`ws:${workspace_id}`); if (env) await env.close(opts); }

  async #finalizeRemoved(principal, row) {
    const at = now();
    this.store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL,updated_at=? WHERE workspace_id=?').run(EnvironmentState.removed, at, row.workspace_id);
    clearPendingIdentityWorkspace(this.store.db, row.host_id, row.workspace_id);
    this.#clearPending(row.workspace_id);
    this.router.suspendWorkspace(row.anchor_path, 'workspace-removed'); this.#notifySuspend(row.anchor_path, 'workspace-removed');
    await this.close(row.workspace_id);
    this.state.delete(row.workspace_id); this.attempts.delete(row.workspace_id);
    await rm(this.anchorHome(row.anchor_path), { recursive: true, force: true });
    this.store.audit(principal, 'workspace.remove', row.workspace_id, EnvironmentState.removed, { kind: row.kind, container_id: row.container_id ?? null });
    this.#emit({ type: 'removed', workspace_id: row.workspace_id, host_id: row.host_id });
  }

  /** Remove an environment and persist a cross-restart tombstone (Q2=B, Q3=B, E8, F4, F5, M2, #56). */
  async remove(principal, workspace_id, { retire_offline_host = false, force = false } = {}) {
    requireThat(!this.removingIds.has(workspace_id), 'workspace-remove-in-progress', 'workspace removal already in progress');
    this.removingIds.add(workspace_id);
    try {
      let row;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        row = this.anyLiveRow(principal, workspace_id);
        if (retire_offline_host !== true) await assertWorktreeCleanBeforeRemove({ daemons: this.daemons, row, force: force === true });
        const reg = await prepareRemoveRegistry({ store: this.store, inUse: this.inUse, registry: this.registry, principal, row, workspace_id, retireOfflineHost: retire_offline_host === true, nowFn: now });
        if (reg.pendingCleanup) { this.#persistPendingCleanup(workspace_id, row.anchor_path); await this.close(workspace_id); throw reg.error; }
        if (reg.refreshed) row = this.anyLiveRow(principal, workspace_id);
        const claim = this.store.db.prepare(
          `UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0 AND COALESCE(error_code,'')=? AND COALESCE(dsh_workspace_id,'')=? AND COALESCE(container_id,'')=? AND updated_at=?`,
        ).run(EnvironmentState.unknown, REMOVE_PENDING_CODE, now(), workspace_id, principal, row.state, row.error_code ?? '', row.dsh_workspace_id ?? '', row.container_id ?? '', row.updated_at);
        if (claim.changes === 1) break;
        if (attempt === 4) throw new StudioError('workspace-remove-conflict', 'workspace changed concurrently during remove; retry');
      }
      this.router.suspendWorkspace(row.anchor_path, REMOVE_PENDING_CODE); this.#notifySuspend(row.anchor_path, REMOVE_PENDING_CODE); this.setConnection(workspace_id, ChannelState.suspended, REMOVE_PENDING_CODE);
      await this.close(workspace_id);
      if (row.kind === EnvironmentKind.sandbox && retire_offline_host !== true) {
        let containerId = row.container_id;
        try { containerId = await removeSandboxOnDaemon({ daemons: this.daemons, store: this.store, row, workspace_id, nowFn: now }); } catch (cleanupError) {
          const code = cleanupError?.code || 'sandbox-remove-failed';
          await this.close(workspace_id);
          this.router.suspendWorkspace(row.anchor_path, REMOVE_PENDING_CODE); this.#notifySuspend(row.anchor_path, REMOVE_PENDING_CODE); this.setConnection(workspace_id, ChannelState.suspended, REMOVE_PENDING_CODE);
          this.store.audit(principal, 'workspace.remove', workspace_id, EnvironmentState.unknown, { container_id: containerId ?? null, code });
          throw new StudioError('environment-result-unknown', `sandbox removal unconfirmed (${code}); retry workspace.remove or reconcile once host reconnects`);
        }
        row.container_id = containerId;
      }
      if (row.worktree_meta && retire_offline_host !== true) {
        await removeWorktreeOnDaemon({ daemons: this.daemons, row, workspace_id, force: force === true, store: this.store, principal });
      }
      await this.#finalizeRemoved(principal, row);
    } finally { this.removingIds.delete(workspace_id); }
  }

  updateRebuiltSandbox(principal, workspace_id, { containerId = null, generation, errorCode = null } = {}) {
    if (generation !== undefined) {
      return this.store.db.prepare('UPDATE workspaces SET container_id=?,generation=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0')
        .run(containerId, generation, errorCode, now(), workspace_id, principal, EnvironmentState.ready);
    }
    return this.store.db.prepare('UPDATE workspaces SET container_id=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0')
      .run(containerId, errorCode, now(), workspace_id, principal, EnvironmentState.ready);
  }

  async dispose() { this.disposed = true; await disposeProviderWork({ unsubscribe: this.unsubscribe, pending: this.pending, timers: this.timers, reconcileChain: this.reconcileChain, reconcilePending: this.reconcilePending, connecting: this.connecting }); }
}
