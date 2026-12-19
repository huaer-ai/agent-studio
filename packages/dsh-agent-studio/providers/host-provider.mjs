// `host` environment provider (ADR-02, FR-02, FR-03): registered machines
// reached over Reverse WebSocket Go Host Daemon (primary) or SSH (fallback).
import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EnvironmentState, HostArch, HostState, StudioError, now, requireThat } from '../store.mjs';
import { ResidentSearch } from '../router/search-worker.mjs';
import { executablesFromTools } from '../router/session-router.mjs';
import { SSH_ALIAS, browseDirectory, headroom, localHelperDigest, openSshEnvironment, provisionHelper, readHostIdentity, readHostResources } from '../hosts/ssh-host.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';
import {
  HOST_IDENTITY_CHANGED, HOST_NAME, HOST_TAG, detectArch, finalizeRankCandidates, hostView, isIdentityUnverified,
  isReverseWs, mergeDaemonTools, mergeSshTools, nextPendingIdentityWorkspaces, normalizeTags, parseToolsJson, partitionRankHosts, recordIdentityMismatchOnce,
} from './host-view.mjs';

export { HOST_NAME, HOST_TAG, isReverseWs };

const HELPER_SUFFIX = /\/[^/]+\/node_modules\/@deepseek-ai\/dsh-ssh\/lib\/helper\.js$/;

export class HostProvider {
  constructor({
    store, modules, provision = provisionHelper, open = openSshEnvironment, browse = browseDirectory,
    identity = readHostIdentity, resources = readHostResources, getDaemon = () => undefined,
    onRemove = () => {}, applyPatchHunks, sandboxUnavailable, residentSearch = true, clock = () => new Date(),
  }) {
    Object.assign(this, {
      store, modules, provision, openImpl: open, browseImpl: browse, identityImpl: identity,
      resourcesImpl: resources, getDaemon, onRemove, applyPatchHunks, sandboxUnavailable,
      residentSearch, clock, environments: new Map(), opening: new Map(), listeners: new Set(), digest: undefined,
    });
  }

  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event) { for (const listener of this.listeners) { try { listener(event); } catch (err) { console.warn('host event listener error', err?.message ?? err); } } }
  localDigest() {
    requireThat(typeof this.modules === 'string' && this.modules.startsWith('/'), 'ssh-modules-required', 'set config.modules or AGENT_STUDIO_SSH_MODULES to use SSH fallback transport');
    return this.digest ??= localHelperDigest(this.modules);
  }

  row(principal, host_id) {
    const row = this.store.db.prepare('SELECT * FROM hosts WHERE host_id=? AND principal_id=?').get(host_id, principal);
    requireThat(row && row.state !== HostState.removed, 'host-not-found');
    return row;
  }

  get(principal, host_id) {
    const host = hostView(this.row(principal, host_id));
    return { ...host, daemon_online: Boolean(this.getDaemon(host.host_id)) };
  }

  list(principal, { tags = [] } = {}) {
    const wanted = normalizeTags(tags);
    return this.store.db.prepare('SELECT * FROM hosts WHERE principal_id=? AND state!=? ORDER BY name').all(principal, HostState.removed)
      .map(hostView)
      .filter(host => wanted.every(tag => host.tags.includes(tag)))
      .map(host => ({
        ...host,
        daemon_online: Boolean(this.getDaemon(host.host_id)),
        open_environments: [...this.environments.values()].filter(env => env.host_id === host.host_id).length,
      }));
  }

  select(principal, { tags = [] } = {}) {
    return this.list(principal, { tags }).filter(host => host.state === HostState.ready && !isIdentityUnverified(host));
  }

  async rank(principal, { tags = [], require_docker = false, requireDocker = false, timeoutMs = 15000, concurrency = 8 } = {}) {
    const needDocker = require_docker === true || requireDocker === true;
    const wanted = normalizeTags(tags);
    const hosts = this.list(principal, { tags: wanted });
    const taken_at = this.clock().toISOString();
    const result = { tags: wanted, taken_at, candidates: [], excluded: [], chosen: null };
    if (hosts.length === 0) return { ...result, reason: 'no-host-with-tags' };
    const load = new Map(
      this.store.db.prepare('SELECT host_id,COUNT(*) AS n FROM workspaces WHERE principal_id=? AND state=? GROUP BY host_id')
        .all(principal, EnvironmentState.ready)
        .map(row => [row.host_id, row.n]),
    );
    const { ready, excluded } = partitionRankHosts(hosts, needDocker);
    result.excluded = excluded;
    const probed = new Array(ready.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, ready.length) }, async () => {
      for (let at = next++; at < ready.length; at = next++) {
        const host = ready[at];
        try {
          const row = this.row(principal, host.host_id);
          const daemon = this.getDaemon(host.host_id);
          if (isReverseWs(row)) {
            requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected');
            probed[at] = { host, resources: await daemon.hostResources({ timeoutMs }) };
          } else {
            probed[at] = { host, resources: await this.resourcesImpl(row.alias, { timeoutMs }) };
          }
        } catch (error) { probed[at] = { host, failure: error }; }
      }
    }));
    result.candidates = finalizeRankCandidates(probed, load, headroom, result.excluded);
    result.chosen = result.candidates[0]?.host_id ?? null;
    if (result.chosen === null) result.reason = ready.length === 0 ? 'no-ready-host' : 'all-unreachable';
    return result;
  }

  async register(principal, { name, alias, tags = [], node, installRoot, npm, source, executables }) {
    requireThat(typeof name === 'string' && HOST_NAME.test(name), 'invalid-host-name');
    requireThat(typeof alias === 'string' && SSH_ALIAS.test(alias), 'invalid-ssh-alias');
    const normalized = normalizeTags(tags);
    const host_id = `host-${randomUUID()}`;
    const at = now();
    this.store.transaction(() => {
      const taken = this.store.db.prepare('SELECT 1 FROM hosts WHERE principal_id=? AND name=? AND state!=?').get(principal, name, HostState.removed);
      requireThat(!taken, 'host-name-taken');
      this.store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(host_id, principal, name, 'ssh', alias, JSON.stringify(normalized), HostState.registering, at, at);
      this.store.audit(principal, 'host.register', host_id, HostState.registering, { name, alias });
    });
    try {
      const facts = await this.verify(alias, { node, installRoot, npm, source, executables });
      const arch = detectArch(facts.platform);
      this.store.transaction(() => {
        const upd = this.store.db.prepare(`UPDATE hosts SET state=?,identity=?,hostname=?,platform=?,arch=?,helper_version=?,helper_path=?,helper_sha256=?,
          node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=? AND state=?`)
          .run(HostState.ready, facts.identity, facts.hostname, facts.platform, arch, facts.version, facts.helper, facts.sha256, facts.node, facts.nodeVersion, JSON.stringify(facts.tools), now(), host_id, HostState.registering);
        requireThat(upd.changes === 1, 'host-not-found');
        this.store.audit(principal, 'host.register', host_id, HostState.ready, { helper_version: facts.version, identity: facts.identity, arch });
      });
    } catch (error) {
      const upd = this.store.db.prepare('UPDATE hosts SET state=?,error_code=?,updated_at=? WHERE host_id=? AND state=?').run(HostState.failed, error.code ?? 'host-register-failed', now(), host_id, HostState.registering);
      if (upd.changes === 1) this.store.audit(principal, 'host.register', host_id, HostState.failed, { code: error.code ?? 'host-register-failed' });
      throw error;
    }
    return this.get(principal, host_id);
  }

  async verify(alias, { node, installRoot, npm, source = 'upload', executables } = {}) {
    requireThat(['upload', 'registry'].includes(source), 'invalid-helper-source');
    const local = await this.localDigest();
    return this.provision(alias, {
      version: local.version,
      expectedSha256: local.sha256,
      node,
      installRoot,
      npm,
      executables,
      ...(source === 'upload' ? { upload: this.modules } : {}),
    });
  }

  async refresh(principal, host_id, { node, installRoot, npm, source, executables } = {}) {
    const row = this.row(principal, host_id);
    requireThat(row.state !== HostState.registering, 'host-registering', 'host registration is still in progress');
    if (isReverseWs(row)) {
      const daemon = this.getDaemon(host_id);
      requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
      const info = await daemon.info();
      const liveId = typeof info?.identity === 'string' && /^[a-f0-9]{64}$/.test(info.identity) ? info.identity : null;
      requireThat(liveId !== null, 'invalid-host-identity', 'host daemon did not report a valid 64-hex machine identity');
      let changed = false, nextGen = row.generation;
      this.store.transaction(() => {
        const fresh = this.store.db.prepare('SELECT state,identity,generation,hostname,arch,managed_config_dir,tools_json FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
        requireThat(fresh !== undefined, 'host-not-found');
        requireThat(fresh.state !== HostState.registering, 'host-registering', 'host registration is still in progress');
        changed = fresh.identity !== null && fresh.identity !== liveId;
        nextGen = (fresh.generation ?? 1) + (changed ? 1 : 0);
        const arch = Object.values(HostArch).includes(info.arch) ? info.arch : fresh.arch;
        const nextHost = typeof info.hostname === 'string' && info.hostname ? info.hostname.slice(0, 255) : fresh.hostname;
        const mergedTools = mergeDaemonTools(fresh.tools_json, info.tools, info.docker?.rootless === true);
        const pendingWs = nextPendingIdentityWorkspaces(this.store.db, host_id, fresh.tools_json, fresh.identity, liveId);
        if (pendingWs) mergedTools.pending_identity_workspaces = pendingWs; else delete mergedTools.pending_identity_workspaces;
        const upd = this.store.db.prepare(`UPDATE hosts SET state=?,generation=?,identity=?,hostname=?,arch=?,
          docker_ready=?,managed_config_dir=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=? AND state IN (?,?)`)
          .run(HostState.ready, nextGen, liveId, nextHost, arch ?? null,
            info.docker?.available ? 1 : 0, info.managed_config_dir ?? fresh.managed_config_dir, JSON.stringify(mergedTools), now(), host_id, HostState.ready, HostState.failed);
        requireThat(upd.changes === 1, 'host-not-found');
        this.store.audit(principal, 'host.refresh', host_id, changed ? 'identity-changed' : HostState.ready, {
          transport: 'daemon', identity: liveId, arch, docker_ready: Boolean(info.docker?.available),
        });
      });
      if (changed) {
        await this.closeHost(host_id);
        this.emit({ type: 'generation', host_id, generation: nextGen });
      }
      return this.get(principal, host_id);
    }
    const pinned = executables ?? parseToolsJson(row.tools_json).pinned ?? {};
    const derivedInstallRoot = installRoot !== undefined ? installRoot
      : (typeof row.helper_path === 'string' && HELPER_SUFFIX.test(row.helper_path) ? (row.helper_path.replace(HELPER_SUFFIX, '') || undefined) : undefined);
    const facts = await this.verify(row.alias, { node: node ?? row.node_path ?? undefined, installRoot: derivedInstallRoot, npm, source, executables: pinned });
    const arch = detectArch(facts.platform);
    let changed = false, nextGen = row.generation;
    this.store.transaction(() => {
      const fresh = this.store.db.prepare('SELECT state,identity,generation,tools_json FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
      requireThat(fresh !== undefined, 'host-not-found');
      requireThat(fresh.state !== HostState.registering, 'host-registering', 'host registration is still in progress');
      changed = fresh.identity !== null && fresh.identity !== facts.identity;
      nextGen = (fresh.generation ?? 1) + (changed ? 1 : 0);
      const pendingWs = nextPendingIdentityWorkspaces(this.store.db, host_id, fresh.tools_json, fresh.identity, facts.identity);
      const nextTools = mergeSshTools(fresh.tools_json, facts.tools, pendingWs);
      const upd = this.store.db.prepare(`UPDATE hosts SET state=?,generation=?,identity=?,hostname=?,platform=?,arch=?,helper_version=?,helper_path=?,
        helper_sha256=?,node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=? AND state IN (?,?)`)
        .run(HostState.ready, nextGen, facts.identity, facts.hostname, facts.platform, arch, facts.version, facts.helper, facts.sha256, facts.node, facts.nodeVersion, JSON.stringify(nextTools), now(), host_id, HostState.ready, HostState.failed);
      requireThat(upd.changes === 1, 'host-not-found');
      this.store.audit(principal, 'host.refresh', host_id, changed ? 'identity-changed' : HostState.ready, { identity: facts.identity, arch });
    });
    if (changed) {
      await this.closeHost(host_id);
      this.emit({ type: 'generation', host_id, generation: nextGen });
    }
    return this.get(principal, host_id);
  }

  /** Return summary of an existing non-removed host using `name`, or null (#173). */
  describeExistingByName(principal, name) {
    const host = this.store.db.prepare('SELECT host_id,name,state,identity,generation,error_code FROM hosts WHERE principal_id=? AND name=? AND state!=?')
      .get(principal, name, HostState.removed);
    if (!host) return null;
    const workspace_count = this.store.db.prepare('SELECT COUNT(*) AS c FROM workspaces WHERE principal_id=? AND host_id=? AND state!=?')
      .get(principal, host.host_id, EnvironmentState.removed)?.c ?? 0;
    return { ...host, workspace_count };
  }

  /** Capture pre-bootstrap host + profile binding snapshot for atomic re-bootstrap rollback (#4817453269, #4817540788). */
  captureBootstrapSnapshot(principal, name) {
    const host = this.store.db.prepare('SELECT * FROM hosts WHERE principal_id=? AND name=? AND state!=?')
      .get(principal, name, HostState.removed);
    if (!host) return null;
    const profile = this.store.db.prepare('SELECT profile_id, assigned_at FROM host_profiles WHERE host_id=?').get(host.host_id);
    return { host: { ...host }, profile: profile ? { ...profile } : null };
  }

  /** Restore a prior host + profile snapshot while preserving concurrent host.tags / profile.assign updates (#4817540788). */
  async restoreBootstrapSnapshot(principal, host_id, snapshot, written = null) {
    if (!snapshot) { await this.remove(principal, host_id); return; }
    const prev = snapshot.host;
    this.store.transaction(() => {
      const cur = this.store.db.prepare('SELECT tags_json FROM hosts WHERE host_id=?').get(prev.host_id);
      const tagsToWrite = written && cur && cur.tags_json !== written.tags_json ? cur.tags_json : prev.tags_json;
      this.store.db.prepare(`UPDATE hosts SET alias=?,tags_json=?,state=?,generation=?,identity=?,hostname=?,platform=?,arch=?,
        daemon_sha256=?,docker_ready=?,managed_config_dir=?,node_path=?,node_version=?,tools_json=?,error_code=?,updated_at=? WHERE host_id=?`)
        .run(prev.alias, tagsToWrite, prev.state, prev.generation, prev.identity, prev.hostname, prev.platform, prev.arch,
          prev.daemon_sha256, prev.docker_ready, prev.managed_config_dir, prev.node_path, prev.node_version, prev.tools_json,
          prev.error_code, prev.updated_at, prev.host_id);
      const curProf = this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(prev.host_id);
      const restoreProf = !written || written.profile_id === undefined || curProf?.profile_id === written.profile_id;
      if (restoreProf) {
        if (snapshot.profile) {
          this.store.db.prepare('INSERT INTO host_profiles VALUES(?,?,?) ON CONFLICT(host_id) DO UPDATE SET profile_id=excluded.profile_id,assigned_at=excluded.assigned_at')
            .run(prev.host_id, snapshot.profile.profile_id, snapshot.profile.assigned_at);
        } else {
          this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(prev.host_id);
        }
      }
      this.store.audit(principal, 'host.bootstrap_rollback', prev.host_id, prev.state, { generation: prev.generation });
    });
  }

  async finalizeIdentityChange(host_id, generation) { await this.closeHost(host_id); this.emit({ type: 'generation', host_id, generation }); }

  #clearIdentityMismatchError(host_id, expectedIdentity, expectedGeneration) {
    this.store.db.prepare(
      "UPDATE hosts SET error_code=NULL,updated_at=? WHERE host_id=? AND error_code='host-identity-changed' AND identity=? AND generation=?",
    ).run(now(), host_id, expectedIdentity, expectedGeneration);
  }

  async #verifyOpenIdentity(principal, row, rawLiveId, transport, label) {
    const valid = transport === 'daemon'
      ? (typeof rawLiveId === 'string' && /^[a-f0-9]{64}$/.test(rawLiveId))
      : (typeof rawLiveId === 'string' && rawLiveId.length > 0);
    const liveRow = this.store.db.prepare('SELECT state,identity,generation,error_code FROM hosts WHERE host_id=? AND state!=?').get(row.host_id, HostState.removed);
    requireThat(liveRow !== undefined, 'host-not-found');
    requireThat(liveRow.state === HostState.ready, 'host-not-ready');
    if (liveRow.identity !== row.identity) {
      if (valid && liveRow.identity !== null && rawLiveId === liveRow.identity) { this.#clearIdentityMismatchError(row.host_id, liveRow.identity, liveRow.generation); return liveRow; }
      throw new StudioError(HOST_IDENTITY_CHANGED, `host ${label} identity changed while connecting; retry`);
    }
    if (!valid || rawLiveId !== liveRow.identity) {
      // A mismatch already marked on this host is the same episode: refuse again, but count it only once.
      const res = recordIdentityMismatchOnce(this.store, {
        host_id: row.host_id, principal_id: principal, expected: liveRow.identity, found: rawLiveId, transport, auditRepeated: true,
      });
      if (!res.stale && !res.repeated && res.nextGen !== null) await this.finalizeIdentityChange(row.host_id, res.nextGen);
      else if (!res.stale) await this.closeHost(row.host_id);
      throw new StudioError(HOST_IDENTITY_CHANGED, `the machine behind ${label} is not the one that was registered; refresh the host to accept it`);
    }
    this.#clearIdentityMismatchError(row.host_id, row.identity, row.generation);
    return liveRow;
  }

  async registerBootstrapped(principal, {
    name, alias, tags = [], identity, hostname, platform, arch, daemon_sha256, hostId, tokenHash,
    docker_ready = false, docker_rootless = false, managed_config_dir = null, node_path = null, node_version = null, tools = {},
    deferSideEffects = false, onTransaction,
  }) {
    requireThat(typeof name === 'string' && HOST_NAME.test(name), 'invalid-host-name');
    requireThat(typeof alias === 'string' && SSH_ALIAS.test(alias), 'invalid-ssh-alias');
    requireThat(typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity), 'invalid-host-identity');
    const normalized = normalizeTags(tags);
    const existing = this.store.db.prepare('SELECT * FROM hosts WHERE principal_id=? AND name=? AND state!=?')
      .get(principal, name, HostState.removed);
    const prevParsed = existing?.tools_json ? parseToolsJson(existing.tools_json) : {};
    const prevTokenHash = tokenHash === undefined && Object.hasOwn(prevParsed, 'daemon_token_hash') ? prevParsed.daemon_token_hash : undefined;
    const storedTools = {
      ...tools, reverse_ws: true, daemon_managed: true, docker_rootless: docker_rootless === true,
      ...(tokenHash !== undefined ? { daemon_token_hash: tokenHash } : prevTokenHash !== undefined ? { daemon_token_hash: prevTokenHash } : {}),
    };
    const at = now();
    let host_id, changed = false, nextGen = 1;
    this.store.transaction(() => {
      if (existing) {
        host_id = existing.host_id;
        changed = existing.identity !== null && existing.identity !== identity;
        nextGen = existing.generation + (changed ? 1 : 0);
        const pendingWs = nextPendingIdentityWorkspaces(this.store.db, host_id, existing.tools_json, existing.identity, identity);
        const nextTools = pendingWs ? { ...storedTools, pending_identity_workspaces: pendingWs } : storedTools;
        this.store.db.prepare(`UPDATE hosts SET alias=?,tags_json=?,state=?,generation=?,identity=?,hostname=?,platform=?,arch=?,
          daemon_sha256=?,docker_ready=?,managed_config_dir=?,node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
          .run(alias, JSON.stringify(normalized), HostState.ready, nextGen, identity, hostname ?? null, platform ?? null, arch ?? null,
            daemon_sha256 ?? null, docker_ready ? 1 : 0, managed_config_dir, node_path, node_version, JSON.stringify(nextTools), at, host_id);
        this.store.audit(principal, 'host.bootstrap', host_id, changed ? 'identity-changed' : HostState.ready, { name, alias, transport: 'daemon', arch, docker_ready: Boolean(docker_ready) });
      } else {
        host_id = hostId || `host-${randomUUID()}`;
        this.store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,
          daemon_sha256,docker_ready,managed_config_dir,node_path,node_version,tools_json,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(host_id, principal, name, 'ssh', alias, JSON.stringify(normalized), HostState.ready, 1, identity, hostname ?? null, platform ?? null, arch ?? null,
            daemon_sha256 ?? null, docker_ready ? 1 : 0, managed_config_dir, node_path, node_version, JSON.stringify(storedTools), at, at);
        this.store.audit(principal, 'host.bootstrap', host_id, HostState.ready, { name, alias, transport: 'daemon', arch, docker_ready: Boolean(docker_ready) });
      }
      if (typeof onTransaction === 'function') onTransaction(host_id);
    });
    if (changed && !deferSideEffects) await this.finalizeIdentityChange(host_id, nextGen);
    return this.get(principal, host_id);
  }

  setTags(principal, host_id, tags) {
    this.row(principal, host_id);
    const normalized = normalizeTags(tags);
    this.store.db.prepare('UPDATE hosts SET tags_json=?,updated_at=? WHERE host_id=?').run(JSON.stringify(normalized), now(), host_id);
    this.store.audit(principal, 'host.tags', host_id, 'updated', { tags: normalized });
    return this.get(principal, host_id);
  }

  /** Enforce I6 atomically at the provider boundary: refuse removing any host that still has non-removed environments (#56/#53). */
  async remove(principal, host_id) {
    const row = this.row(principal, host_id);
    const live = this.store.db.prepare('SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=? AND state!=? LIMIT 1')
      .get(principal, host_id, EnvironmentState.removed);
    requireThat(!live, 'host-has-workspaces', 'remove or move its workspaces first');
    await this.closeHost(host_id);
    this.store.transaction(() => {
      const stillLive = this.store.db.prepare('SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=? AND state!=? LIMIT 1')
        .get(principal, host_id, EnvironmentState.removed);
      requireThat(!stillLive, 'host-has-workspaces', 'remove or move its workspaces first');
      this.store.db.prepare('DELETE FROM host_profiles WHERE host_id=?').run(host_id);
      this.store.db.prepare('UPDATE hosts SET state=?,updated_at=? WHERE host_id=?').run(HostState.removed, now(), host_id);
      this.store.audit(principal, 'host.remove', host_id, HostState.removed, {});
    });
    this.onRemove(host_id, row.name, principal);
  }

  async browse(principal, host_id, { path, hidden = false } = {}) {
    const row = this.row(principal, host_id);
    requireThat(row.state === HostState.ready, 'host-not-ready');
    requireThat(!isIdentityUnverified(row), HOST_IDENTITY_CHANGED, 'host identity changed; verify and refresh or re-bootstrap the host first');
    const daemon = this.getDaemon(host_id);
    if (isReverseWs(row)) {
      requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
      return { host_id, ...await daemon.hostBrowse(path, hidden === true) };
    }
    return { host_id, ...await this.browseImpl(row.alias, { path, hidden: hidden === true }) };
  }

  /** Open one directory on a ready host as an environment (single-flight per key to prevent TOCTOU connection leaks). */
  async openEnvironment(principal, { host_id, root, key = `${host_id}:${root}`, container_id }) {
    const row = this.row(principal, host_id);
    requireThat(row.state === HostState.ready, 'host-not-ready');
    requireThat(typeof root === 'string' && root.startsWith('/') && posix.normalize(root) === root, 'invalid-environment-root');
    requireThat(!this.environments.has(key) && !this.opening.has(key), 'environment-already-open');
    const work = (async () => {
      const daemon = this.getDaemon(host_id);
      if (isReverseWs(row) || (container_id && daemon)) {
        requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
        // I4 / #37 / #53: verify live daemon identity matches pinned row.identity before opening any environment.
        let generation = row.generation;
        if (row.identity) {
          if (daemon._verifiedIdentity !== row.identity && typeof daemon.info === 'function') {
            const info = await daemon.info();
            const live = await this.#verifyOpenIdentity(principal, row, info?.identity, 'daemon', row.name);
            daemon._verifiedIdentity = live.identity;
            generation = live.generation;
          } else if (daemon._verifiedIdentity === row.identity && row.error_code === 'host-identity-changed') {
            this.#clearIdentityMismatchError(host_id, row.identity, row.generation);
          }
        }
        const opened = openDaemonEnvironment({
          daemon, host_id, root, key, generation, container_id,
          applyPatchHunks: this.applyPatchHunks,
        });
        const environment = {
          ...opened,
          node: undefined,
          // Host probes return absolute host paths. Docker exec resolves tools on the image's PATH instead.
          executables: executablesFromTools(container_id ? {} : JSON.parse(row.tools_json)),
          close: async opts => { this.environments.delete(key); await opened.close(opts); },
        };
        this.environments.set(key, environment);
        opened.lost.then(error => {
          if (this.environments.get(key) !== environment) return;
          this.environments.delete(key);
          this.store.audit(principal, 'environment.lost', key, 'disconnected', { host_id, code: error.code });
          this.emit({ type: 'lost', key, host_id, code: error.code });
        });
        return environment;
      }
      let generation = row.generation;
      if (row.identity !== null) {
        const liveId = await this.identityImpl(row.alias);
        const live = await this.#verifyOpenIdentity(principal, row, liveId, undefined, row.alias);
        generation = live.generation;
      }
      const opened = await this.openImpl({
        alias: row.alias,
        workspace: root,
        modules: this.modules,
        helper: { helper: row.helper_path, sha256: row.helper_sha256, node: row.node_path },
        sandboxUnavailable: this.sandboxUnavailable,
      });
      const search = this.residentSearch && row.node_path
        ? new ResidentSearch({ subprocess: opened.subprocess, node: row.node_path, cwd: root, onEvent: event => this.emit({ type: `search-${event.type}`, key, host_id, message: event.message }) })
        : undefined;
      const environment = {
        key, host_id, generation, root, isolation: 'none',
        fs: opened.fs, subprocess: opened.subprocess, sandbox: opened.sandbox, search, node: row.node_path ?? undefined,
        executables: executablesFromTools(JSON.parse(row.tools_json)), connection: opened.connection, lost: opened.lost,
        close: async () => { this.environments.delete(key); search?.close(); await opened.close(); },
      };
      this.environments.set(key, environment);
      opened.lost.then(error => {
        if (this.environments.get(key) !== environment) return;
        this.environments.delete(key);
        this.store.audit(principal, 'environment.lost', key, 'disconnected', { host_id, code: error.code });
        this.emit({ type: 'lost', key, host_id, code: error.code });
      });
      return environment;
    })();
    this.opening.set(key, work);
    try { return await work; } finally { this.opening.delete(key); }
  }

  attach(router, sessionId, environment, { anchor, env } = {}) {
    router.bind(sessionId, {
      key: `${environment.key}#${environment.generation}`, root: environment.root, anchor, env,
      fs: environment.fs, subprocess: environment.subprocess, sandbox: environment.sandbox, search: environment.search, executables: environment.executables,
    });
    environment.search?.warm();
    environment.lost.then(error => router.suspend(sessionId, error.code));
  }

  async closeHost(host_id) { for (const environment of [...this.environments.values()]) if (environment.host_id === host_id) await environment.close(); }
  async dispose(opts) { for (const environment of [...this.environments.values()]) await environment.close(opts); }
}

export { StudioError };
