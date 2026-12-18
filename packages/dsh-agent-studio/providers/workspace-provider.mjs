// Workspaces / Environments (FR-06, Q2=B, Q3=B): a directory or sandbox on a registered host,
// shown by dsh through a private central anchor directory. Persistence is the `workspaces` table (schema >= 14).
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { localHostIdentity } from '../hosts/ssh-host.mjs';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, StudioError, now, requireThat } from '../store.mjs';
import { HOST_IDENTITY_CHANGED, clearPendingIdentityWorkspace, workspaceAwaitingIdentityConfirmation } from './host-view.mjs';
import {
  AMBIGUOUS_DAEMON_ERRORS, PERMANENT_RETRY_STOP, REMOVE_PENDING_CODE,
  WORKSPACE_NAME, anchorHomeOf, buildRouterEntry, buildSandboxPayload, canonicalWorkspaceRoot, coalesceConnect, ensureSandboxRunning, folderName, groupRowsByHost,
  connectedSandboxError, isDeterministicRemoveConflict, isMatchingReconcileContainer, listHostSandboxes,
  removeSandboxOnDaemon, requireWorkspaceSlot, runAuditedCleanup, validateWorkspaceCreate, viewWorkspace as view,
} from './workspace-helpers.mjs';

export { WORKSPACE_NAME, folderName };

export class WorkspaceProvider {
  constructor({ store, hosts, router, registry, anchorsRoot, dshHome = process.env.DSH_HOME, privateRoots = [], retry = { minMs: 1000, maxMs: 30000 }, watch, profiles, daemons, inUse, getCoordinator, onSuspend = () => {}, timers = { set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { store, hosts, router, registry, anchorsRoot, dshHome, privateRoots, retry, watch, profiles, daemons, inUse, getCoordinator, onSuspend, timers });
    this.state = new Map(); this.connecting = new Map(); this.attempts = new Map(); this.pending = new Set();
    this.creatingIds = new Set(); this.reconcilingIds = new Set(); this.removingIds = new Set();
    this.reconcileChain = Promise.resolve(); this.disposed = false;
    this.unsubscribe = hosts.onEvent(event => this.onHostEvent(event));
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
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE anchor_path=? AND principal_id=? AND state!=?')
      .get(anchor, principal, EnvironmentState.removed);
    return row ? view(row, this.state.get(row.workspace_id)) : undefined;
  }

  list(principal, { host_id, include_failed = false } = {}) {
    const rows = include_failed
      ? this.store.db.prepare('SELECT * FROM workspaces WHERE principal_id=? AND state!=? ORDER BY name').all(principal, EnvironmentState.removed)
      : this.store.db.prepare('SELECT * FROM workspaces WHERE principal_id=? AND state=? ORDER BY name').all(principal, EnvironmentState.ready);
    return rows.filter(row => host_id === undefined || row.host_id === host_id).map(row => view(row, this.state.get(row.workspace_id)));
  }

  setConnection(workspace_id, state, code) { this.state.set(workspace_id, code === undefined ? { state } : { state, code }); }
  anchorHome(anchor) { return anchorHomeOf(this.anchorsRoot, anchor); }

  #isCreating(workspace_id) {
    const cur = this.store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(workspace_id);
    return cur?.state === EnvironmentState.creating && cur.tombstone === 0;
  }

  #persistPendingCleanup(workspace_id, anchor, { containerId = null, dshId = null } = {}) {
    this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,tombstone=0,container_id=COALESCE(?,container_id),dsh_workspace_id=COALESCE(?,dsh_workspace_id),updated_at=? WHERE workspace_id=?')
      .run(EnvironmentState.unknown, REMOVE_PENDING_CODE, containerId, dshId, now(), workspace_id);
    this.#suspend(workspace_id, anchor, REMOVE_PENDING_CODE);
  }

  async create(principal, { host_id, root: inputRoot, name, kind = EnvironmentKind.host, image }) {
    const root = canonicalWorkspaceRoot(inputRoot);
    const centralIdentity = kind === EnvironmentKind.sandbox ? await localHostIdentity() : undefined;
    const validated = validateWorkspaceCreate({ principal, host_id, root, name, kind, image, hosts: this.hosts, profiles: this.profiles, dshHome: this.dshHome, privateRoots: this.privateRoots, centralIdentity });
    const { host, resolvedImage } = validated;
    const workspace_id = `ws-${randomUUID()}`;
    const anchor = join(this.anchorsRoot, workspace_id, folderName(name));
    const at = now();
    this.store.transaction(() => {
      requireWorkspaceSlot(this.store.db, { principal, host_id, root });
      this.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run(workspace_id, principal, name, host_id, kind, root, anchor, host.generation ?? 1, EnvironmentState.creating, at, at);
      this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.creating, { host_id, kind, root });
    });
    let containerId = null, dshId = null, daemonClient = null, creatingContainer = false;
    this.creatingIds.add(workspace_id);
    try {
      if (kind === EnvironmentKind.sandbox) {
        requireThat(Boolean(this.daemons), 'daemon-unavailable', 'Go Host Daemon is required to create Docker sandboxes');
        const registryAuth = this.profiles?.resolveRegistryAuth ? await this.profiles.resolveRegistryAuth(principal, host_id, resolvedImage) : undefined;
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        creatingContainer = true;
        daemonClient = this.daemons.getClient(host_id) ?? await this.daemons.ensureConnected(host_id);
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        const created = await daemonClient.createSandbox(buildSandboxPayload({ workspace_id, principal, name, root, registryAuth, ...validated }));
        creatingContainer = false;
        containerId = created.container_id;
        requireThat(this.store.db.prepare('UPDATE workspaces SET container_id=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0').run(containerId, now(), workspace_id, EnvironmentState.creating).changes === 1, 'workspace-removed');
      }
      requireThat(this.#isCreating(workspace_id), 'workspace-removed');
      await mkdir(anchor, { recursive: true, mode: 0o700 });
      this.router.suspendWorkspace(anchor, 'environment-connecting');
      this.#notifySuspend(anchor, 'environment-connecting');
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
      const cur = this.store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(workspace_id);
      const regCleanupFailed = Boolean(dshId && cur?.dsh_workspace_id !== dshId) && !(await runAuditedCleanup(this.store, principal, 'workspace.registry_cleanup', workspace_id, { dsh_workspace_id: dshId }, () => this.registry.delete(dshId)));
      const cleanupFailed = Boolean(containerId && daemonClient && !ambiguous && cur?.state !== EnvironmentState.ready) && !(await runAuditedCleanup(this.store, principal, 'workspace.sandbox_cleanup', workspace_id, { container_id: containerId }, () => daemonClient.removeSandbox(containerId, true)));
      if (cur?.state !== EnvironmentState.ready) { await this.close(workspace_id); await rm(this.anchorHome(anchor), { recursive: true, force: true }); }
      if (cur && (cur.state === EnvironmentState.removed || cur.tombstone === 1 || cur.error_code === REMOVE_PENDING_CODE)) {
        if ((cleanupFailed && containerId) || ambiguous || regCleanupFailed) this.#persistPendingCleanup(workspace_id, anchor, { containerId, dshId: regCleanupFailed ? dshId : null });
        else { const sc = cur.state === EnvironmentState.removed ? 'workspace-removed' : REMOVE_PENDING_CODE; this.router.suspendWorkspace(anchor, sc); this.#notifySuspend(anchor, sc); }
      } else if (cur?.state !== EnvironmentState.ready) {
        if (cleanupFailed || regCleanupFailed) {
          this.#persistPendingCleanup(workspace_id, anchor, { containerId: cleanupFailed ? containerId : null, dshId: regCleanupFailed ? dshId : null });
          this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.unknown, { code: REMOVE_PENDING_CODE });
        } else {
          this.router.suspendWorkspace(anchor, code);
          this.#notifySuspend(anchor, code);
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
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    requireThat(row && row.state !== EnvironmentState.removed && row.error_code !== REMOVE_PENDING_CODE, 'workspace-not-found');
    this.setConnection(workspace_id, ChannelState.connecting);
    this.router.suspendWorkspace(row.anchor_path, 'environment-connecting');
    let environment;
    try {
      // The channel map is empty after a restart. Never probe or rebind a
      // known-deleted sandbox, even on an explicit reconnect (E6).
      requireThat(row.error_code !== 'container-destroyed-externally', 'container-destroyed-externally', 'sandbox was deleted; remove the workspace and open a new sandbox');
      // #173: never auto-connect an existing workspace onto a host replaced with a different machine identity.
      const hostInit = this.store.db.prepare('SELECT state,error_code,identity,tools_json FROM hosts WHERE host_id=?').get(row.host_id);
      requireThat(allowReplacedIdentity || !workspaceAwaitingIdentityConfirmation(hostInit, workspace_id), HOST_IDENTITY_CHANGED, 'host was replaced by a different machine; verify and reconnect or remove this workspace explicitly');
      const daemonClient = await ensureSandboxRunning({
        daemons: this.daemons, provider: this, row, startStopped,
        onDestroyed: targetRow => this.#markContainerDestroyed(targetRow),
      });
      environment = await this.hosts.openEnvironment(row.principal_id, {
        host_id: row.host_id, root: row.remote_root, key: `ws:${workspace_id}`, container_id: row.container_id ?? undefined,
      });
      const tracked = this.hosts.environments?.get(`ws:${workspace_id}`) === environment;
      await this.profiles?.refresh(row.host_id);
      const target = await environment.fs.resolve('.', { cwd: row.kind === EnvironmentKind.sandbox ? '/workspace' : row.remote_root });
      const info = await environment.fs.stat(target);
      requireThat(info?.type === 'directory', 'environment-root-not-directory');
      const curRow = this.store.db.prepare('SELECT state,error_code,generation FROM workspaces WHERE workspace_id=?').get(workspace_id);
      const hostNow = this.store.db.prepare('SELECT state,error_code FROM hosts WHERE host_id=?').get(row.host_id);
      if (this.disposed || !curRow || curRow.state === EnvironmentState.removed || curRow.error_code === REMOVE_PENDING_CODE) throw new StudioError('workspace-not-found');
      if (hostNow?.error_code === HOST_IDENTITY_CHANGED || curRow.generation !== row.generation) throw new StudioError(HOST_IDENTITY_CHANGED, 'workspace generation or host identity changed while connecting');
      if (hostNow && hostNow.state !== HostState.ready) throw new StudioError('host-not-ready');
      const ensureLive = () => { if (this.disposed || (tracked && this.hosts.environments.get(`ws:${workspace_id}`) !== environment)) throw new StudioError('channel-disconnected', 'environment closed while connecting'); };
      ensureLive();
      const activeDaemon = environment.daemon ?? daemonClient ?? this.daemons?.getClient(row.host_id);
      this.router.bindWorkspace(row.anchor_path, buildRouterEntry({ environment, row, watch: this.watch, activeDaemon, profiles: this.profiles }));
      environment.search?.warm();
      // I11: if a Go Host Daemon client is bound to this environment, hook & reattach surviving runs with last_seq.
      if (activeDaemon) await (this.getCoordinator?.()?.reconcileEnvironment?.(workspace_id, activeDaemon) ?? activeDaemon.attachActiveRuns(workspace_id));
      ensureLive();
      clearPendingIdentityWorkspace(this.store.db, row.host_id, workspace_id);
      this.setConnection(workspace_id, ChannelState.connected);
      this.attempts.delete(workspace_id);
      environment.lost.then(error => this.onLost(workspace_id, environment, error));
      return environment;
    } catch (error) {
      if (environment) { try { await environment.close(); } catch (closeError) { this.store.audit(row.principal_id, 'workspace.close_cleanup', workspace_id, 'error', { message: closeError?.message ?? String(closeError) }); } }
      const replaced = this.hosts.environments?.has(`ws:${workspace_id}`) && this.hosts.environments.get(`ws:${workspace_id}`) !== environment;
      const cur = this.store.db.prepare('SELECT state,error_code FROM workspaces WHERE workspace_id=?').get(workspace_id);
      if (!replaced && cur && cur.state !== EnvironmentState.removed && cur.error_code !== REMOVE_PENDING_CODE) this.#suspend(workspace_id, row.anchor_path, error.code ?? 'environment-unavailable');
      throw error;
    }
  }

  onLost(workspace_id, environment, error) {
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    if (!row || row.state === EnvironmentState.removed || row.error_code === REMOVE_PENDING_CODE || this.disposed) return;
    const current = this.hosts.environments.get(`ws:${workspace_id}`);
    if (current !== undefined && current !== environment) return;
    const code = error.code ?? 'channel-disconnected';
    this.router.suspendWorkspace(row.anchor_path, code); this.#notifySuspend(row.anchor_path, code); this.setConnection(workspace_id, ChannelState.suspended, code);
    if (!PERMANENT_RETRY_STOP.has(code)) this.schedule(workspace_id);
  }

  schedule(workspace_id) {
    if (this.disposed) return;
    const currentNow = this.state.get(workspace_id);
    if (currentNow && PERMANENT_RETRY_STOP.has(currentNow.code)) return;
    const attempt = (this.attempts.get(workspace_id) ?? 0) + 1;
    this.attempts.set(workspace_id, attempt);
    const delay = Math.min(this.retry.maxMs, this.retry.minMs * 2 ** (attempt - 1));
    const timer = this.timers.set(() => {
      this.pending.delete(timer);
      const current = this.state.get(workspace_id);
      if (this.disposed || current?.state !== ChannelState.suspended || PERMANENT_RETRY_STOP.has(current.code)) return;
      this.connect(workspace_id).catch(() => this.schedule(workspace_id));
    }, delay);
    timer.unref?.();
    this.pending.add(timer);
  }

  onHostEvent(event) {
    if (event.type !== 'generation') return;
    for (const row of this.store.db.prepare('SELECT * FROM workspaces WHERE host_id=? AND state=?').all(event.host_id, EnvironmentState.ready)) {
      const nextGen = Math.max(row.generation ?? 1, event.generation ?? 1) + 1;
      this.store.db.prepare('UPDATE workspaces SET generation=?,updated_at=? WHERE workspace_id=?').run(nextGen, now(), row.workspace_id);
      this.#suspend(row.workspace_id, row.anchor_path, HOST_IDENTITY_CHANGED);
    }
  }

  async reconnect(principal, workspace_id) {
    const row = this.row(principal, workspace_id);
    requireThat(row.state === EnvironmentState.ready, 'workspace-not-ready');
    const inflight = this.connecting.get(workspace_id)?.promise;
    if (inflight) await Promise.allSettled([inflight]);
    await this.close(workspace_id, { preserveProcesses: true });
    await this.connect(workspace_id, { startStopped: true, allowReplacedIdentity: true });
    this.store.audit(principal, 'workspace.reconnect', workspace_id, ChannelState.connected, {});
    return this.get(principal, workspace_id);
  }

  /** Rebind or reconnect ready environments on a host after Profile change without killing live PTY/exec processes (#70, Q1=C). */
  async reconnectHost(host_id) {
    const hostRow = this.store.db.prepare('SELECT state,error_code,identity,tools_json FROM hosts WHERE host_id=?').get(host_id);
    const rows = this.store.db.prepare('SELECT * FROM workspaces WHERE host_id=? AND state=?').all(host_id, EnvironmentState.ready);
    await this.profiles?.refresh(host_id);
    await Promise.allSettled(rows.map(async row => {
      const env = this.hosts.environments?.get(`ws:${row.workspace_id}`);
      const cur = this.state.get(row.workspace_id);
      if (cur?.code === HOST_IDENTITY_CHANGED || workspaceAwaitingIdentityConfirmation(hostRow, row.workspace_id)) return;
      if (env && cur?.state === ChannelState.connected && env.daemon && !env.daemon.closed) {
        const rebind = () => this.router.bindWorkspace(row.anchor_path, buildRouterEntry({ environment: env, row, watch: this.watch, activeDaemon: env.daemon, profiles: this.profiles }));
        return row.kind === EnvironmentKind.sandbox ? this.#recheckSandbox(row, rebind) : rebind();
      }
      const inflight = this.connecting.get(row.workspace_id)?.promise;
      if (inflight) await Promise.allSettled([inflight]);
      await this.close(row.workspace_id, { preserveProcesses: true });
      await this.connect(row.workspace_id).catch(() => this.schedule(row.workspace_id));
    }));
  }

  async #recheckSandbox(row, rebind) {
    const id = row.workspace_id, key = `ws:${id}`;
    const environment = this.hosts.environments?.get(key), channel = this.state.get(id);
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

  /** Reconnect suspended/disconnected ready workspaces when a host daemon comes online via Reverse WS (N-a; #37/#60: auto-recovers host-identity-changed ONLY when original identity returns; #173: keeps workspaces on replaced hosts suspended). */
  async reconnectSuspendedOnHost(host_id) {
    const hostRow = this.store.db.prepare('SELECT state,error_code,identity,tools_json FROM hosts WHERE host_id=?').get(host_id);
    const identityVerified = hostRow?.state === HostState.ready && hostRow.error_code !== HOST_IDENTITY_CHANGED;
    const rows = this.store.db.prepare('SELECT workspace_id,anchor_path FROM workspaces WHERE host_id=? AND state=?').all(host_id, EnvironmentState.ready);
    await Promise.allSettled(rows.map(async row => {
      if (workspaceAwaitingIdentityConfirmation(hostRow, row.workspace_id)) { this.#suspend(row.workspace_id, row.anchor_path, HOST_IDENTITY_CHANGED); return; }
      const cur = this.state.get(row.workspace_id);
      if (cur?.state === ChannelState.connected) return;
      const recoverableIdentity = identityVerified && cur?.code === HOST_IDENTITY_CHANGED;
      if (cur?.code && cur.code !== 'container-stopped' && !recoverableIdentity && PERMANENT_RETRY_STOP.has(cur.code)) return;
      await this.connect(row.workspace_id, { startStopped: true }).catch(() => this.schedule(row.workspace_id));
    }));
  }

  /** Startup or explicit reconcile (Q2=B, Q3=B, E12, K7 serialized). */
  async reconcile({ host_id: filterHostId } = {}) {
    const prev = this.reconcileChain;
    let release;
    this.reconcileChain = new Promise(resolve => { release = resolve; });
    await prev;
    try {
      const tombstones = this.store.db.prepare('SELECT anchor_path, host_id FROM workspaces WHERE tombstone=1 OR state=?').all(EnvironmentState.removed).filter(r => !filterHostId || r.host_id === filterHostId);
      for (const dead of tombstones) { this.router.suspendWorkspace(dead.anchor_path, 'workspace-removed'); this.#notifySuspend(dead.anchor_path, 'workspace-removed'); }
      let reconciled = 0;
      const stuckHosts = this.store.db.prepare('SELECT * FROM workspaces WHERE kind=? AND state=?').all(EnvironmentKind.host, EnvironmentState.creating).filter(r => (!filterHostId || r.host_id === filterHostId) && !this.creatingIds.has(r.workspace_id));
      for (const row of stuckHosts) {
        if (this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0').run(EnvironmentState.failed, 'host-create-interrupted', now(), row.workspace_id, EnvironmentState.creating).changes === 1) {
          this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.failed, { reason: 'host-create-interrupted' }); reconciled += 1;
        }
      }
      for (const row of this.store.db.prepare('SELECT * FROM workspaces WHERE state=? AND error_code=?').all(EnvironmentState.unknown, REMOVE_PENDING_CODE)) {
        if ((filterHostId && row.host_id !== filterHostId) || this.removingIds.has(row.workspace_id)) continue;
        this.#suspend(row.workspace_id, row.anchor_path, REMOVE_PENDING_CODE);
        if (row.kind === EnvironmentKind.host && !this.reconcilingIds.has(row.workspace_id)) {
          this.reconcilingIds.add(row.workspace_id);
          try { reconciled += await this.#drainRemovePending(row); } finally { this.reconcilingIds.delete(row.workspace_id); }
        }
      }
      const pendingSandboxes = this.store.db.prepare('SELECT * FROM workspaces WHERE kind=? AND state IN (?,?,?)').all(EnvironmentKind.sandbox, EnvironmentState.unknown, EnvironmentState.creating, EnvironmentState.failed).filter(r => (!filterHostId || r.host_id === filterHostId) && !this.creatingIds.has(r.workspace_id) && !this.removingIds.has(r.workspace_id));
      if (pendingSandboxes.length > 0 && this.daemons) {
        for (const [host_id, list] of groupRowsByHost(pendingSandboxes)) {
          const byEnv = await listHostSandboxes({ daemons: this.daemons, store: this.store, host_id, principal_id: list[0].principal_id, allowStart: list.some(r => r.error_code !== REMOVE_PENDING_CODE) });
          if (!byEnv) continue;
          for (const row of list) {
            if (this.reconcilingIds.has(row.workspace_id)) continue;
            this.reconcilingIds.add(row.workspace_id);
            try { reconciled += await this.#reconcileSandboxRow(row, byEnv.get(row.workspace_id)); } finally { this.reconcilingIds.delete(row.workspace_id); }
          }
        }
      }
      for (const bad of this.store.db.prepare('SELECT workspace_id,anchor_path,host_id,error_code FROM workspaces WHERE state IN (?,?)').all(EnvironmentState.failed, EnvironmentState.unknown)) {
        if (filterHostId && bad.host_id !== filterHostId) continue;
        const bc = bad.error_code || 'workspace-unavailable';
        this.router.suspendWorkspace(bad.anchor_path, bc); this.#notifySuspend(bad.anchor_path, bc);
      }
      const rows = this.store.db.prepare('SELECT * FROM workspaces WHERE state=?').all(EnvironmentState.ready).filter(r => !filterHostId || r.host_id === filterHostId);
      const settled = [], hostMeta = new Map();
      const hostOf = hid => { if (!hostMeta.has(hid)) hostMeta.set(hid, this.store.db.prepare('SELECT state,error_code,identity,tools_json FROM hosts WHERE host_id=?').get(hid)); return hostMeta.get(hid); };
      for (const row of rows) {
        const id = row.workspace_id, openKey = `ws:${id}`, cur = this.state.get(id);
        if (workspaceAwaitingIdentityConfirmation(hostOf(row.host_id), id)) { this.#suspend(id, row.anchor_path, HOST_IDENTITY_CHANGED); continue; }
        if (cur?.state === ChannelState.connected && (!this.hosts.environments || this.hosts.environments.has(openKey))) {
          if (row.kind === EnvironmentKind.sandbox) reconciled += await this.#recheckSandbox(row);
          continue;
        }
        if (cur?.state === ChannelState.suspended && (cur.code === 'container-destroyed-externally' || cur.code === HOST_IDENTITY_CHANGED)) continue;
        if (this.connecting.has(id)) { settled.push(this.connecting.get(id).promise); continue; }
        this.#suspend(id, row.anchor_path, 'environment-connecting');
        settled.push(this.hosts.environments?.has(openKey) ? this.close(id, { preserveProcesses: true }).then(() => this.connect(id)).catch(() => this.schedule(id)) : this.connect(id).catch(() => this.schedule(id)));
      }
      return { workspaces: rows.length, tombstones: tombstones.length, reconciled, settled: Promise.allSettled(settled) };
    } finally { release(); }
  }

  async #drainRemovePending(row) {
    if (row.dsh_workspace_id) {
      const ok = await runAuditedCleanup(this.store, row.principal_id, 'workspace.reconcile', row.workspace_id, { dsh_workspace_id: row.dsh_workspace_id }, () => this.registry.delete(row.dsh_workspace_id));
      if (!ok) return 0;
      this.store.db.prepare('UPDATE workspaces SET dsh_workspace_id=NULL,updated_at=? WHERE workspace_id=?').run(now(), row.workspace_id);
    }
    await this.#finalizeRemoved(row.principal_id, row);
    return 1;
  }

  async #reconcileSandboxRow(row, match) {
    if (row.state === EnvironmentState.unknown && row.error_code === REMOVE_PENDING_CODE) return match ? 0 : this.#drainRemovePending(row);
    if (isMatchingReconcileContainer(row, match)) {
      const fresh = this.store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
      if (!fresh || fresh.state === EnvironmentState.removed || fresh.tombstone === 1 || fresh.error_code === REMOVE_PENDING_CODE || fresh.state === EnvironmentState.ready) return 0;
      await mkdir(row.anchor_path, { recursive: true, mode: 0o700 });
      const createdDshId = fresh.dsh_workspace_id ? null : (await this.registry.create(row.anchor_path, row.name)).id;
      const dshId = fresh.dsh_workspace_id ?? createdDshId;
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
        const after = this.store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
        if (createdDshId && after?.dsh_workspace_id !== createdDshId) {
          const ok = await runAuditedCleanup(this.store, row.principal_id, 'workspace.reconcile', row.workspace_id, { dsh_workspace_id: createdDshId }, () => this.registry.delete(createdDshId));
          if (!ok && (!after || after.state === EnvironmentState.removed || after.tombstone === 1 || after.error_code === REMOVE_PENDING_CODE)) this.#persistPendingCleanup(row.workspace_id, row.anchor_path, { dshId: createdDshId });
        }
        if (!after || after.state === EnvironmentState.removed || after.tombstone === 1) await rm(this.anchorHome(row.anchor_path), { recursive: true, force: true });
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
    this.store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL,updated_at=? WHERE workspace_id=?').run(EnvironmentState.removed, now(), row.workspace_id);
    clearPendingIdentityWorkspace(this.store.db, row.host_id, row.workspace_id);
    this.router.suspendWorkspace(row.anchor_path, 'workspace-removed'); this.#notifySuspend(row.anchor_path, 'workspace-removed');
    await this.close(row.workspace_id);
    this.state.delete(row.workspace_id); this.attempts.delete(row.workspace_id);
    await rm(this.anchorHome(row.anchor_path), { recursive: true, force: true });
    this.store.audit(principal, 'workspace.remove', row.workspace_id, EnvironmentState.removed, { kind: row.kind, container_id: row.container_id ?? null });
  }

  /** Remove an environment and persist a cross-restart tombstone (Q2=B, Q3=B, E8, F4, F5, #56). */
  async remove(principal, workspace_id, { retire_offline_host = false } = {}) {
    requireThat(!this.removingIds.has(workspace_id), 'workspace-remove-in-progress', 'workspace removal already in progress');
    this.removingIds.add(workspace_id);
    try {
      let row;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        row = this.anyLiveRow(principal, workspace_id);
        const busy = this.inUse ? await this.inUse(principal, row, { retireOfflineHost: retire_offline_host === true }) : null;
        if (busy) {
          this.store.audit(principal, 'workspace.remove', workspace_id, 'conflict', { code: 'workspace-in-use', ...busy });
          throw new StudioError('workspace-in-use', `workspace ${row.name} is in use (${busy.reason})`);
        }
        // F5 / #56: confirm registry.delete before transitioning DB to unknown so deterministic 409 leaves state untouched.
        if (row.dsh_workspace_id) {
          try {
            await this.registry.delete(row.dsh_workspace_id);
            this.store.db.prepare('UPDATE workspaces SET dsh_workspace_id=NULL,updated_at=? WHERE workspace_id=?').run(now(), workspace_id);
            row = this.anyLiveRow(principal, workspace_id);
          } catch (regErr) {
            if (isDeterministicRemoveConflict(regErr)) {
              this.store.audit(principal, 'workspace.remove', workspace_id, 'conflict', { code: regErr.code ?? 'workspace-in-use' });
            } else {
              this.#persistPendingCleanup(workspace_id, row.anchor_path);
            }
            throw regErr;
          }
        }
        const claim = this.store.db.prepare(
          `UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0 AND COALESCE(error_code,'')=? AND COALESCE(dsh_workspace_id,'')=? AND COALESCE(container_id,'')=? AND updated_at=?`,
        ).run(EnvironmentState.unknown, REMOVE_PENDING_CODE, now(), workspace_id, principal, row.state, row.error_code ?? '', row.dsh_workspace_id ?? '', row.container_id ?? '', row.updated_at);
        if (claim.changes === 1) break;
        if (attempt === 4) throw new StudioError('workspace-remove-conflict', 'workspace changed concurrently during remove; retry');
      }
      this.router.suspendWorkspace(row.anchor_path, REMOVE_PENDING_CODE); this.#notifySuspend(row.anchor_path, REMOVE_PENDING_CODE); this.setConnection(workspace_id, ChannelState.suspended, REMOVE_PENDING_CODE);
      if (row.kind === EnvironmentKind.sandbox && retire_offline_host !== true) {
        let containerId = row.container_id;
        try {
          containerId = await removeSandboxOnDaemon({ daemons: this.daemons, store: this.store, row, workspace_id, nowFn: now });
        } catch (cleanupError) {
          const code = cleanupError?.code || 'sandbox-remove-failed';
          await this.close(workspace_id);
          this.store.audit(principal, 'workspace.remove', workspace_id, EnvironmentState.unknown, { container_id: containerId ?? null, code });
          throw new StudioError('environment-result-unknown', `sandbox removal unconfirmed (${code}); retry workspace.remove or reconcile once host reconnects`);
        }
        row.container_id = containerId;
      }
      await this.#finalizeRemoved(principal, row);
    } finally { this.removingIds.delete(workspace_id); }
  }

  async dispose() {
    this.disposed = true;
    this.unsubscribe();
    for (const timer of this.pending) this.timers.clear(timer);
    await Promise.allSettled([...this.connecting.values()].map(e => e?.promise ?? e));
  }
}
