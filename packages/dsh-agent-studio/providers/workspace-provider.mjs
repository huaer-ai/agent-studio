// Workspaces / Environments (FR-06, Q2=B, Q3=B): a directory or sandbox on a registered host,
// shown by dsh through a private central anchor directory. Persistence is the `workspaces` table (schema >= 14).
import { mkdir, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, StudioError, now, requireThat } from '../store.mjs';
import {
  AMBIGUOUS_DAEMON_ERRORS, DEFAULT_SANDBOX_IMAGE, PERMANENT_RETRY_STOP, REMOVE_PENDING_CODE,
  WORKSPACE_NAME, anchorHomeOf, buildSandboxPayload, folderName, groupRowsByHost,
  isDeterministicRemoveConflict, restoreWorkspaceRoute, runAuditedCleanup, viewWorkspace as view,
} from './workspace-helpers.mjs';

export { WORKSPACE_NAME, folderName };

export class WorkspaceProvider {
  constructor({ store, hosts, router, registry, anchorsRoot, retry = { minMs: 1000, maxMs: 30000 }, watch, profiles, daemons, timers = { set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { store, hosts, router, registry, anchorsRoot, retry, watch, profiles, daemons, timers });
    this.state = new Map(); this.connecting = new Map(); this.attempts = new Map(); this.pending = new Set();
    this.creatingIds = new Set();
    this.disposed = false;
    this.unsubscribe = hosts.onEvent(event => this.onHostEvent(event));
  }

  row(principal, workspace_id) {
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

  async create(principal, { host_id, root, name, kind = EnvironmentKind.host, image }) {
    requireThat(typeof name === 'string' && WORKSPACE_NAME.test(name), 'invalid-workspace-name');
    requireThat(typeof root === 'string' && root.startsWith('/') && posix.normalize(root) === root, 'invalid-environment-root');
    requireThat(kind === EnvironmentKind.host || kind === EnvironmentKind.sandbox, 'invalid-environment-kind');
    const host = this.hosts.get(principal, host_id);
    requireThat(host.state === HostState.ready, 'host-not-ready');
    let sandboxSpec;
    if (kind === EnvironmentKind.sandbox) {
      requireThat(host.docker_ready === true, 'docker-unavailable');
      const pid = this.profiles?.assigned(host_id);
      sandboxSpec = pid ? this.profiles.get(principal, pid).content?.sandbox_spec : undefined;
      requireThat(!sandboxSpec?.workspace_volume, 'unsupported-workspace-volume', 'sandbox_spec.workspace_volume is not supported yet; omit it so editor and sandbox share one filesystem');
    }
    const workspace_id = `ws-${randomUUID()}`;
    const anchor = join(this.anchorsRoot, workspace_id, folderName(name));
    const at = now();
    this.store.transaction(() => {
      const taken = this.store.db.prepare('SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=? AND remote_root=? AND state!=?').get(principal, host_id, root, EnvironmentState.removed);
      requireThat(!taken, 'workspace-already-exists');
      this.store.db.prepare(`INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`).run(workspace_id, principal, name, host_id, kind, root, anchor, host.generation ?? 1, EnvironmentState.creating, at, at);
      this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.creating, { host_id, kind, root });
    });
    let containerId = null, dshId = null, daemonClient = null, creatingContainer = false;
    this.creatingIds.add(workspace_id);
    try {
      if (kind === EnvironmentKind.sandbox) {
        requireThat(Boolean(this.daemons), 'daemon-unavailable', 'Go Host Daemon is required to create Docker sandboxes');
        const resolvedImage = image ?? sandboxSpec?.image ?? DEFAULT_SANDBOX_IMAGE;
        const registryAuth = this.profiles?.resolveRegistryAuth
          ? await this.profiles.resolveRegistryAuth(principal, host_id, resolvedImage)
          : undefined;
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        creatingContainer = true;
        daemonClient = this.daemons.getClient(host_id) ?? await this.daemons.ensureConnected(host_id);
        requireThat(this.#isCreating(workspace_id), 'workspace-removed');
        const created = await daemonClient.createSandbox(
          buildSandboxPayload({ workspace_id, principal, host, name, root, resolvedImage, sandboxSpec, registryAuth }),
        );
        creatingContainer = false;
        containerId = created.container_id;
        const cidWrite = this.store.db.prepare('UPDATE workspaces SET container_id=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0')
          .run(containerId, now(), workspace_id, EnvironmentState.creating);
        requireThat(cidWrite.changes === 1, 'workspace-removed');
      }
      requireThat(this.#isCreating(workspace_id), 'workspace-removed');
      await mkdir(anchor, { recursive: true, mode: 0o700 });
      this.router.suspendWorkspace(anchor, 'environment-connecting');
      await this.connect(workspace_id);
      requireThat(this.#isCreating(workspace_id), 'workspace-removed');
      const dsh = await this.registry.create(anchor, name);
      dshId = dsh.id;
      const readyWrite = this.store.db.prepare('UPDATE workspaces SET state=?,dsh_workspace_id=?,error_code=NULL,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0')
        .run(EnvironmentState.ready, dshId, now(), workspace_id, EnvironmentState.creating);
      requireThat(readyWrite.changes === 1, 'workspace-removed');
      this.store.audit(principal, 'workspace.create', workspace_id, EnvironmentState.ready, { host_id, kind, root, container_id: containerId, dsh_workspace_id: dshId });
    } catch (error) {
      const code = error.code ?? 'workspace-create-failed';
      const ambiguous = creatingContainer && AMBIGUOUS_DAEMON_ERRORS.has(code);
      if (dshId) await runAuditedCleanup(this.store, principal, 'workspace.registry_cleanup', workspace_id, { dsh_workspace_id: dshId }, () => this.registry.delete(dshId));
      const cleanupFailed = Boolean(containerId && daemonClient && !ambiguous) && !(await runAuditedCleanup(
        this.store, principal, 'workspace.sandbox_cleanup', workspace_id, { container_id: containerId }, () => daemonClient.removeSandbox(containerId, true),
      ));
      await this.close(workspace_id);
      await rm(this.anchorHome(anchor), { recursive: true, force: true });
      const cur = this.store.db.prepare('SELECT state,tombstone,error_code FROM workspaces WHERE workspace_id=?').get(workspace_id);
      if (cur && (cur.state === EnvironmentState.removed || cur.tombstone === 1 || cur.error_code === REMOVE_PENDING_CODE)) {
        if ((cleanupFailed && containerId) || ambiguous) {
          this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,tombstone=0,container_id=COALESCE(?,container_id),updated_at=? WHERE workspace_id=?')
            .run(EnvironmentState.unknown, REMOVE_PENDING_CODE, containerId, now(), workspace_id);
          this.router.suspendWorkspace(anchor, REMOVE_PENDING_CODE);
        } else {
          this.router.suspendWorkspace(anchor, cur.state === EnvironmentState.removed ? 'workspace-removed' : REMOVE_PENDING_CODE);
        }
      } else {
        if (cleanupFailed) this.router.suspendWorkspace(anchor, REMOVE_PENDING_CODE);
        else this.router.unbindWorkspace(anchor);
        const nextState = (ambiguous || cleanupFailed) ? EnvironmentState.unknown : EnvironmentState.failed;
        const nextCode = cleanupFailed ? REMOVE_PENDING_CODE : code;
        this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0')
          .run(nextState, nextCode, now(), workspace_id, EnvironmentState.creating);
        this.store.audit(principal, 'workspace.create', workspace_id, nextState, { code: nextCode });
      }
      throw error;
    } finally {
      this.creatingIds.delete(workspace_id);
    }
    return this.get(principal, workspace_id);
  }

  connect(workspace_id) {
    if (!this.connecting.has(workspace_id)) {
      const work = this.openAndBind(workspace_id).finally(() => this.connecting.delete(workspace_id));
      this.connecting.set(workspace_id, work);
    }
    return this.connecting.get(workspace_id);
  }

  async openAndBind(workspace_id) {
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    requireThat(row && row.state !== EnvironmentState.removed && row.error_code !== REMOVE_PENDING_CODE, 'workspace-not-found');
    this.setConnection(workspace_id, ChannelState.connecting);
    this.router.suspendWorkspace(row.anchor_path, 'environment-connecting');
    let environment;
    try {
      // E6 / F3 / I4: verify Docker sandbox container still exists before binding; increment generation & fail closed if removed externally.
      let daemonClient;
      if (row.kind === EnvironmentKind.sandbox && row.container_id && this.daemons) {
        daemonClient = this.daemons.getClient(row.host_id) ?? await this.daemons.ensureConnected(row.host_id);
        const insp = await daemonClient.inspectSandbox(row.container_id);
        if (!insp?.exists) {
          const nextGen = (row.generation ?? 1) + 1;
          this.store.db.prepare('UPDATE workspaces SET generation=?,error_code=?,updated_at=? WHERE workspace_id=?')
            .run(nextGen, 'container-destroyed-externally', now(), workspace_id);
          this.store.audit(row.principal_id, 'workspace.container_destroyed', workspace_id, 'suspended', { container_id: row.container_id, generation: nextGen });
          throw new StudioError('container-destroyed-externally', `sandbox container ${row.container_id} no longer exists on host`);
        }
      }
      environment = await this.hosts.openEnvironment(row.principal_id, {
        host_id: row.host_id,
        root: row.remote_root,
        key: `ws:${workspace_id}`,
        container_id: row.container_id ?? undefined,
      });
      await this.profiles?.refresh(row.host_id);
      const target = await environment.fs.resolve('.', { cwd: row.remote_root });
      const info = await environment.fs.stat(target);
      requireThat(info?.type === 'directory', 'environment-root-not-directory');
      const curRow = this.store.db.prepare('SELECT state,error_code FROM workspaces WHERE workspace_id=?').get(workspace_id);
      if (this.disposed || !curRow || curRow.state === EnvironmentState.removed || curRow.error_code === REMOVE_PENDING_CODE) {
        throw new StudioError('workspace-not-found');
      }
      const activeDaemon = environment.daemon ?? daemonClient ?? this.daemons?.getClient(row.host_id);
      this.router.bindWorkspace(row.anchor_path, {
        key: `${environment.key}#${environment.generation}`, root: row.remote_root,
        isolation: environment.isolation ?? (row.kind === EnvironmentKind.sandbox ? 'docker-sandbox' : 'none'),
        fs: environment.fs, subprocess: environment.subprocess, sandbox: environment.sandbox,
        search: environment.search, executables: environment.executables, watch: this.watch,
        raw: environment.fs, node: environment.node, daemon: activeDaemon,
        backendEnv: this.profiles ? name => this.profiles.backendEnv(row.host_id, name) : undefined,
      });
      environment.search?.warm();
      // I11: if a Go Host Daemon client is bound to this environment, seamlessly reattach surviving runs with last_seq.
      if (activeDaemon) await activeDaemon.attachActiveRuns(workspace_id);
      this.setConnection(workspace_id, ChannelState.connected);
      this.attempts.delete(workspace_id);
      environment.lost.then(error => this.onLost(workspace_id, environment, error));
      return environment;
    } catch (error) {
      if (environment) {
        try { await environment.close(); } catch (closeError) {
          this.store.audit(row.principal_id, 'workspace.close_cleanup', workspace_id, 'error', { message: closeError?.message ?? String(closeError) });
        }
      }
      const code = error.code ?? 'environment-unavailable';
      this.router.suspendWorkspace(row.anchor_path, code);
      this.setConnection(workspace_id, ChannelState.suspended, code);
      throw error;
    }
  }

  onLost(workspace_id, environment, error) {
    const row = this.store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspace_id);
    if (!row || row.state === EnvironmentState.removed || row.error_code === REMOVE_PENDING_CODE || this.disposed) return;
    const current = this.hosts.environments.get(`ws:${workspace_id}`);
    if (current !== undefined && current !== environment) return;
    const code = error.code ?? 'channel-disconnected';
    this.router.suspendWorkspace(row.anchor_path, code);
    this.setConnection(workspace_id, ChannelState.suspended, code);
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
      this.store.db.prepare('UPDATE workspaces SET generation=?,updated_at=? WHERE workspace_id=?').run(event.generation, now(), row.workspace_id);
      this.router.suspendWorkspace(row.anchor_path, 'host-identity-changed');
      this.setConnection(row.workspace_id, ChannelState.suspended, 'host-identity-changed');
    }
  }

  async reconnect(principal, workspace_id) {
    const row = this.row(principal, workspace_id);
    requireThat(row.state === EnvironmentState.ready, 'workspace-not-ready');
    await this.close(workspace_id);
    await this.connect(workspace_id);
    this.store.audit(principal, 'workspace.reconnect', workspace_id, ChannelState.connected, {});
    return this.get(principal, workspace_id);
  }

  /** Reconnect all ready environments on a host (Q1=C: immediate sync & reconnect on Profile change). */
  async reconnectHost(host_id) {
    const rows = this.store.db.prepare('SELECT workspace_id FROM workspaces WHERE host_id=? AND state=?').all(host_id, EnvironmentState.ready);
    await Promise.allSettled(rows.map(async row => {
      await this.close(row.workspace_id);
      await this.connect(row.workspace_id).catch(() => this.schedule(row.workspace_id));
    }));
  }

  /** Immediately reconnect any suspended/disconnected ready workspaces when a host daemon comes online via Reverse WS. */
  async reconnectSuspendedOnHost(host_id) {
    const rows = this.store.db.prepare('SELECT workspace_id FROM workspaces WHERE host_id=? AND state=?').all(host_id, EnvironmentState.ready);
    await Promise.allSettled(rows.map(async row => {
      const cur = this.state.get(row.workspace_id);
      if (cur?.state === ChannelState.connected || (cur?.code && PERMANENT_RETRY_STOP.has(cur.code))) return;
      await this.connect(row.workspace_id).catch(() => this.schedule(row.workspace_id));
    }));
  }

  /** Startup or explicit reconcile (Q2=B, Q3=B, E12): restore persistent tombstones, converge unknown/failed sandboxes by container labels, and reconnect ready workspaces. */
  async reconcile({ host_id: filterHostId } = {}) {
    // Restore cross-restart persistent removal tombstones so stale sessions fail closed after restart (Q2=B, I3).
    const tombstones = this.store.db.prepare('SELECT anchor_path FROM workspaces WHERE tombstone=1 OR state=?').all(EnvironmentState.removed);
    for (const dead of tombstones) {
      this.router.suspendWorkspace(dead.anchor_path, 'workspace-removed');
    }
    let reconciled = 0;
    const stuckHosts = this.store.db.prepare('SELECT * FROM workspaces WHERE kind=? AND state=?')
      .all(EnvironmentKind.host, EnvironmentState.creating)
      .filter(r => (!filterHostId || r.host_id === filterHostId) && !this.creatingIds.has(r.workspace_id));
    for (const row of stuckHosts) {
      const upd = this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND tombstone=0')
        .run(EnvironmentState.failed, 'host-create-interrupted', now(), row.workspace_id, EnvironmentState.creating);
      if (upd.changes === 1) {
        this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.failed, { reason: 'host-create-interrupted' });
        reconciled += 1;
      }
    }
    for (const row of this.store.db.prepare('SELECT * FROM workspaces WHERE state=? AND error_code=?').all(EnvironmentState.unknown, REMOVE_PENDING_CODE)) {
      if (filterHostId && row.host_id !== filterHostId) continue;
      this.router.suspendWorkspace(row.anchor_path, REMOVE_PENDING_CODE);
      this.setConnection(row.workspace_id, ChannelState.suspended, REMOVE_PENDING_CODE);
    }
    const pendingSandboxes = this.store.db.prepare(
      'SELECT * FROM workspaces WHERE kind=? AND state IN (?,?,?)',
    ).all(EnvironmentKind.sandbox, EnvironmentState.unknown, EnvironmentState.creating, EnvironmentState.failed)
      .filter(r => (!filterHostId || r.host_id === filterHostId) && !this.creatingIds.has(r.workspace_id));
    if (pendingSandboxes.length > 0 && this.daemons) {
      for (const [host_id, list] of groupRowsByHost(pendingSandboxes)) {
        let daemon = this.daemons.getClient(host_id);
        let listed;
        try {
          daemon = daemon ?? await this.daemons.ensureConnected(host_id);
          listed = await daemon.listSandboxes();
        } catch (reconcileError) {
          this.store.audit(list[0].principal_id, 'workspace.reconcile', host_id, 'unreachable', { message: reconcileError?.message ?? String(reconcileError) });
          continue;
        }
        const byEnv = new Map((listed.containers ?? []).map(c => [c.env_id, c]));
        for (const row of list) {
          const match = byEnv.get(row.workspace_id);
          const removePending = row.state === EnvironmentState.unknown && row.error_code === REMOVE_PENDING_CODE;
          if (removePending) {
            if (!match) {
              if (row.dsh_workspace_id) {
                const ok = await runAuditedCleanup(this.store, row.principal_id, 'workspace.reconcile', row.workspace_id, {}, () => this.registry.delete(row.dsh_workspace_id));
                if (!ok) continue;
                this.store.db.prepare('UPDATE workspaces SET dsh_workspace_id=NULL,updated_at=? WHERE workspace_id=?').run(now(), row.workspace_id);
              }
              await this.#finalizeRemoved(row.principal_id, row);
              reconciled += 1;
            }
          } else if (match) {
            const fresh = this.store.db.prepare('SELECT state,tombstone,error_code,dsh_workspace_id FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
            if (!fresh || fresh.state === EnvironmentState.removed || fresh.tombstone === 1 || fresh.error_code === REMOVE_PENDING_CODE) continue;
            await mkdir(row.anchor_path, { recursive: true, mode: 0o700 });
            const createdDshId = fresh.dsh_workspace_id ? null : (await this.registry.create(row.anchor_path, row.name)).id;
            const dshId = fresh.dsh_workspace_id ?? createdDshId;
            const upd = this.store.db.prepare(
              'UPDATE workspaces SET state=?,container_id=?,dsh_workspace_id=?,error_code=NULL,updated_at=? WHERE workspace_id=? AND tombstone=0 AND state IN (?,?,?) AND COALESCE(error_code,\'\')!=?',
            ).run(EnvironmentState.ready, match.container_id, dshId, now(), row.workspace_id, EnvironmentState.unknown, EnvironmentState.creating, EnvironmentState.failed, REMOVE_PENDING_CODE);
            if (upd.changes === 0) {
              if (createdDshId) await runAuditedCleanup(this.store, row.principal_id, 'workspace.reconcile', row.workspace_id, {}, () => this.registry.delete(createdDshId));
              const after = this.store.db.prepare('SELECT state,tombstone FROM workspaces WHERE workspace_id=?').get(row.workspace_id);
              if (!after || after.state === EnvironmentState.removed || after.tombstone === 1) await rm(this.anchorHome(row.anchor_path), { recursive: true, force: true });
              continue;
            }
            this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.ready, { container_id: match.container_id });
            reconciled += 1;
          } else if (row.state === EnvironmentState.unknown || row.state === EnvironmentState.creating) {
            const upd = this.store.db.prepare(
              'UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND tombstone=0 AND state IN (?,?) AND COALESCE(error_code,\'\')!=?',
            ).run(EnvironmentState.failed, 'container-missing', now(), row.workspace_id, EnvironmentState.unknown, EnvironmentState.creating, REMOVE_PENDING_CODE);
            if (upd.changes === 1) {
              this.store.audit(row.principal_id, 'workspace.reconcile', row.workspace_id, EnvironmentState.failed, { reason: 'container-missing' });
              reconciled += 1;
            }
          }
        }
      }
    }
    const rows = this.store.db.prepare('SELECT * FROM workspaces WHERE state=?').all(EnvironmentState.ready)
      .filter(r => !filterHostId || r.host_id === filterHostId);
    for (const row of rows) {
      this.router.suspendWorkspace(row.anchor_path, 'environment-connecting');
      this.setConnection(row.workspace_id, ChannelState.suspended, 'environment-connecting');
    }
    const settled = rows.map(row => this.connect(row.workspace_id).catch(() => this.schedule(row.workspace_id)));
    return { workspaces: rows.length, tombstones: tombstones.length, reconciled, settled: Promise.allSettled(settled) };
  }

  async close(workspace_id) {
    const environment = this.hosts.environments.get(`ws:${workspace_id}`);
    if (environment) await environment.close();
  }

  async #finalizeRemoved(principal, row) {
    this.store.db.prepare('UPDATE workspaces SET state=?,tombstone=1,error_code=NULL,updated_at=? WHERE workspace_id=?')
      .run(EnvironmentState.removed, now(), row.workspace_id);
    this.router.suspendWorkspace(row.anchor_path, 'workspace-removed');
    await this.close(row.workspace_id);
    this.state.delete(row.workspace_id);
    this.attempts.delete(row.workspace_id);
    await rm(this.anchorHome(row.anchor_path), { recursive: true, force: true });
    this.store.audit(principal, 'workspace.remove', row.workspace_id, EnvironmentState.removed, { kind: row.kind, container_id: row.container_id ?? null });
  }

  /** Remove a ready, creating, failed or unknown environment and persist a cross-restart tombstone (Q2=B, Q3=B, E8, F4, F5). */
  async remove(principal, workspace_id) {
    const row = this.anyLiveRow(principal, workspace_id);
    const prevState = row.state;
    const prevErrorCode = row.error_code ?? null;
    const prevConn = this.state.get(workspace_id);
    const prevRoute = this.router.workspaces.get(row.anchor_path);
    // E8/F4: persist deletion intent and suspend routing BEFORE unregistering or destroying the container.
    this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=?')
      .run(EnvironmentState.unknown, REMOVE_PENDING_CODE, now(), workspace_id);
    this.router.suspendWorkspace(row.anchor_path, REMOVE_PENDING_CODE);
    this.setConnection(workspace_id, ChannelState.suspended, REMOVE_PENDING_CODE);
    if (row.dsh_workspace_id) {
      try {
        await this.registry.delete(row.dsh_workspace_id);
        this.store.db.prepare('UPDATE workspaces SET dsh_workspace_id=NULL,updated_at=? WHERE workspace_id=?')
          .run(now(), workspace_id);
      } catch (regErr) {
        if (isDeterministicRemoveConflict(regErr)) {
          // F5: deterministic conflict (e.g. workspace-in-use) left registration intact -> revert pending deletion & restore live routing.
          this.store.db.prepare('UPDATE workspaces SET state=?,error_code=?,updated_at=? WHERE workspace_id=? AND state=? AND error_code=?')
            .run(prevState, prevErrorCode, now(), workspace_id, EnvironmentState.unknown, REMOVE_PENDING_CODE);
          restoreWorkspaceRoute(this.router, row.anchor_path, prevRoute);
          if (prevConn === undefined) this.state.delete(workspace_id);
          else this.state.set(workspace_id, prevConn);
          this.store.audit(principal, 'workspace.remove', workspace_id, 'conflict', { code: regErr.code ?? 'workspace-in-use' });
        }
        throw regErr;
      }
    }
    if (row.kind === EnvironmentKind.sandbox) {
      let containerId = row.container_id;
      try {
        requireThat(Boolean(this.daemons), 'daemon-unavailable', 'Go Host Daemon is required to confirm sandbox removal');
        const daemon = this.daemons.getClient(row.host_id) ?? await this.daemons.ensureConnected(row.host_id);
        // E12: unknown sandboxes with missing container_id (lost create response) must be discovered by env_id label before tombstoning.
        if (!containerId) {
          const listed = await daemon.listSandboxes();
          const match = (listed.containers ?? []).find(c => c.env_id === workspace_id);
          if (match?.container_id) {
            containerId = match.container_id;
            this.store.db.prepare('UPDATE workspaces SET container_id=?,updated_at=? WHERE workspace_id=?').run(containerId, now(), workspace_id);
          }
        }
        if (containerId) await daemon.removeSandbox(containerId, true);
      } catch (cleanupError) {
        const code = cleanupError?.code || 'sandbox-remove-failed';
        await this.close(workspace_id);
        this.store.audit(principal, 'workspace.remove', workspace_id, EnvironmentState.unknown, { container_id: containerId ?? null, code });
        throw new StudioError('environment-result-unknown', `sandbox removal unconfirmed (${code}); retry workspace.remove or reconcile once host reconnects`);
      }
      row.container_id = containerId;
    }
    await this.#finalizeRemoved(principal, row);
  }

  async dispose() {
    this.disposed = true;
    this.unsubscribe();
    for (const timer of this.pending) this.timers.clear(timer);
    await Promise.allSettled([...this.connecting.values()]);
  }
}
