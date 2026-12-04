// `host` environment provider (ADR-02, FR-02, FR-03): registered machines
// reached over SSH; persistence is the `hosts` table (schema >= 14).
import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EnvironmentState, HostArch, HostState, StudioError, now, requireThat } from '../store.mjs';
import { ResidentSearch } from '../router/search-worker.mjs';
import { executablesFromTools } from '../router/session-router.mjs';
import {
  SSH_ALIAS,
  browseDirectory,
  headroom,
  localHelperDigest,
  openSshEnvironment,
  provisionHelper,
  readHostIdentity,
  readHostResources,
} from '../hosts/ssh-host.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';

export const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const HOST_TAG = /^[a-z0-9][a-z0-9_.:-]{0,31}$/;
const MAX_TAGS = 32;

function normalizeTags(tags) {
  requireThat(Array.isArray(tags) && tags.length <= MAX_TAGS, 'invalid-host-tags');
  for (const tag of tags) requireThat(typeof tag === 'string' && HOST_TAG.test(tag), 'invalid-host-tag', `invalid tag: ${String(tag)}`);
  return [...new Set(tags)].sort();
}

function detectArch(platform) {
  const raw = String(platform ?? '').toLowerCase();
  if (!raw.includes('linux')) return null;
  if (raw.includes('x86_64') || raw.includes('amd64')) return HostArch.amd64;
  if (raw.includes('aarch64') || raw.includes('arm64')) return HostArch.arm64;
  return null;
}

// The schema's transport CHECK only admits 'ssh' (store.mjs is kernel-locked), so a Reverse-WebSocket host is flagged in tools_json.
export const isReverseWs = row => { try { return JSON.parse(row.tools_json ?? '{}').reverse_ws === true; } catch { return false; } };

function view(row) {
  if (!row) return row;
  return {
    host_id: row.host_id,
    name: row.name,
    transport: isReverseWs(row) ? 'daemon' : row.transport,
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
    managed_config_dir: row.managed_config_dir ?? null,
    helper: { version: row.helper_version, path: row.helper_path, sha256: row.helper_sha256 },
    node: { path: row.node_path, version: row.node_version },
    tools: JSON.parse(row.tools_json),
    error_code: row.error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class HostProvider {
  constructor({
    store,
    modules,
    provision = provisionHelper,
    open = openSshEnvironment,
    browse = browseDirectory,
    identity = readHostIdentity,
    resources = readHostResources,
    getDaemon = () => undefined,
    residentSearch = true,
    clock = () => new Date(),
  }) {
    this.resourcesImpl = resources;
    this.getDaemon = getDaemon;
    this.clock = clock;
    this.store = store;
    this.modules = modules;
    this.provision = provision;
    this.openImpl = open;
    this.browseImpl = browse;
    this.identityImpl = identity;
    this.residentSearch = residentSearch;
    this.environments = new Map();
    this.opening = new Map();
    this.listeners = new Set();
    this.digest = undefined;
  }

  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event) { for (const listener of this.listeners) { try { listener(event); } catch { /* listeners cannot break the provider */ } } }
  localDigest() { return this.digest ??= localHelperDigest(this.modules); }

  row(principal, host_id) {
    const row = this.store.db.prepare('SELECT * FROM hosts WHERE host_id=? AND principal_id=?').get(host_id, principal);
    requireThat(row && row.state !== HostState.removed, 'host-not-found');
    return row;
  }

  get(principal, host_id) {
    const host = view(this.row(principal, host_id));
    return { ...host, daemon_online: Boolean(this.getDaemon(host.host_id)) };
  }

  list(principal, { tags = [] } = {}) {
    const wanted = normalizeTags(tags);
    return this.store.db.prepare('SELECT * FROM hosts WHERE principal_id=? AND state!=? ORDER BY name').all(principal, HostState.removed)
      .map(view)
      .filter(host => wanted.every(tag => host.tags.includes(tag)))
      .map(host => ({
        ...host,
        daemon_online: Boolean(this.getDaemon(host.host_id)),
        open_environments: [...this.environments.values()].filter(env => env.host_id === host.host_id).length,
      }));
  }

  select(principal, { tags = [] } = {}) { return this.list(principal, { tags }).filter(host => host.state === HostState.ready); }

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
    const ready = [];
    for (const host of hosts) {
      if (host.state !== HostState.ready) {
        result.excluded.push({ host_id: host.host_id, name: host.name, reason: 'not-ready', detail: host.state });
      } else if (needDocker && !host.docker_ready) {
        result.excluded.push({ host_id: host.host_id, name: host.name, reason: 'docker-unavailable', detail: 'docker not ready' });
      } else {
        ready.push(host);
      }
    }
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
    for (const entry of probed) {
      if (entry.failure) {
        result.excluded.push({ host_id: entry.host.host_id, name: entry.host.name, reason: 'unreachable', detail: String(entry.failure.code ?? entry.failure.message ?? 'ssh failed').slice(0, 120) });
        continue;
      }
      const { score, unknown } = headroom(entry.resources);
      result.candidates.push({
        host_id: entry.host.host_id,
        name: entry.host.name,
        tags: entry.host.tags,
        score,
        unknown,
        workspaces: load.get(entry.host.host_id) ?? 0,
        resources: entry.resources,
      });
    }
    result.candidates.sort((a, b) => (a.unknown - b.unknown) || (b.score - a.score) || (a.workspaces - b.workspaces) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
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
        this.store.db.prepare(`UPDATE hosts SET state=?,identity=?,hostname=?,platform=?,arch=?,helper_version=?,helper_path=?,helper_sha256=?,
          node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
          .run(HostState.ready, facts.identity, facts.hostname, facts.platform, arch, facts.version, facts.helper, facts.sha256, facts.node, facts.nodeVersion, JSON.stringify(facts.tools), now(), host_id);
        this.store.audit(principal, 'host.register', host_id, HostState.ready, { helper_version: facts.version, identity: facts.identity, arch });
      });
    } catch (error) {
      this.store.db.prepare('UPDATE hosts SET state=?,error_code=?,updated_at=? WHERE host_id=?').run(HostState.failed, error.code ?? 'host-register-failed', now(), host_id);
      this.store.audit(principal, 'host.register', host_id, HostState.failed, { code: error.code ?? 'host-register-failed' });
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
    if (isReverseWs(row)) {
      const daemon = this.getDaemon(host_id);
      requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
      const info = await daemon.info();
      const arch = Object.values(HostArch).includes(info.arch) ? info.arch : row.arch;
      this.store.transaction(() => {
        this.store.db.prepare('UPDATE hosts SET state=?,arch=?,docker_ready=?,managed_config_dir=?,error_code=NULL,updated_at=? WHERE host_id=?')
          .run(HostState.ready, arch ?? null, info.docker?.available ? 1 : 0, info.managed_config_dir ?? row.managed_config_dir, now(), host_id);
        this.store.audit(principal, 'host.refresh', host_id, HostState.ready, { transport: 'daemon', arch, docker_ready: Boolean(info.docker?.available) });
      });
      return this.get(principal, host_id);
    }
    const pinned = executables ?? JSON.parse(row.tools_json).pinned ?? {};
    const facts = await this.verify(row.alias, { node: node ?? row.node_path ?? undefined, installRoot, npm, source, executables: pinned });
    const changed = row.identity !== null && row.identity !== facts.identity;
    const arch = detectArch(facts.platform);
    this.store.transaction(() => {
      this.store.db.prepare(`UPDATE hosts SET state=?,generation=generation+?,identity=?,hostname=?,platform=?,arch=?,helper_version=?,helper_path=?,
        helper_sha256=?,node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
        .run(HostState.ready, changed ? 1 : 0, facts.identity, facts.hostname, facts.platform, arch, facts.version, facts.helper, facts.sha256, facts.node, facts.nodeVersion, JSON.stringify(facts.tools), now(), host_id);
      this.store.audit(principal, 'host.refresh', host_id, changed ? 'identity-changed' : HostState.ready, { identity: facts.identity, arch });
    });
    if (changed) {
      await this.closeHost(host_id);
      this.emit({ type: 'generation', host_id, generation: row.generation + 1 });
    }
    return this.get(principal, host_id);
  }

  /**
   * Register or update a host initialized via one-liner bootstrap script (`curl ... | bash`)
   * with verified Go Host Daemon digest, arch, Docker capability, and machine identity.
   */
  async registerBootstrapped(principal, {
    name,
    alias,
    tags = [],
    identity,
    hostname,
    platform,
    arch,
    daemon_sha256,
    docker_ready = false,
    managed_config_dir = null,
    node_path = null,
    node_version = null,
    tools = {},
  }) {
    requireThat(typeof name === 'string' && HOST_NAME.test(name), 'invalid-host-name');
    requireThat(typeof alias === 'string' && SSH_ALIAS.test(alias), 'invalid-ssh-alias');
    requireThat(typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity), 'invalid-host-identity');
    const normalized = normalizeTags(tags);
    tools = { ...tools, reverse_ws: true };
    const existing = this.store.db.prepare('SELECT * FROM hosts WHERE principal_id=? AND name=? AND state!=?')
      .get(principal, name, HostState.removed);
    const at = now();
    let host_id;
    let changed = false;
    let nextGen = 1;
    this.store.transaction(() => {
      if (existing) {
        host_id = existing.host_id;
        changed = existing.identity !== null && existing.identity !== identity;
        nextGen = existing.generation + (changed ? 1 : 0);
        this.store.db.prepare(`UPDATE hosts SET alias=?,tags_json=?,state=?,generation=?,identity=?,hostname=?,platform=?,arch=?,
          daemon_sha256=?,docker_ready=?,managed_config_dir=?,node_path=?,node_version=?,tools_json=?,error_code=NULL,updated_at=? WHERE host_id=?`)
          .run(alias, JSON.stringify(normalized), HostState.ready, nextGen, identity, hostname ?? null, platform ?? null, arch ?? null,
            daemon_sha256 ?? null, docker_ready ? 1 : 0, managed_config_dir, node_path, node_version, JSON.stringify(tools), at, host_id);
        this.store.audit(principal, 'host.bootstrap', host_id, changed ? 'identity-changed' : HostState.ready, { name, alias, transport: 'daemon', arch, docker_ready: Boolean(docker_ready) });
      } else {
        host_id = `host-${randomUUID()}`;
        this.store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,hostname,platform,arch,
          daemon_sha256,docker_ready,managed_config_dir,node_path,node_version,tools_json,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(host_id, principal, name, 'ssh', alias, JSON.stringify(normalized), HostState.ready, 1, identity, hostname ?? null, platform ?? null, arch ?? null,
            daemon_sha256 ?? null, docker_ready ? 1 : 0, managed_config_dir, node_path, node_version, JSON.stringify(tools), at, at);
        this.store.audit(principal, 'host.bootstrap', host_id, HostState.ready, { name, alias, transport: 'daemon', arch, docker_ready: Boolean(docker_ready) });
      }
    });
    if (changed) {
      await this.closeHost(host_id);
      this.emit({ type: 'generation', host_id, generation: nextGen });
    }
    return this.get(principal, host_id);
  }

  setTags(principal, host_id, tags) {
    this.row(principal, host_id);
    const normalized = normalizeTags(tags);
    this.store.db.prepare('UPDATE hosts SET tags_json=?,updated_at=? WHERE host_id=?').run(JSON.stringify(normalized), now(), host_id);
    this.store.audit(principal, 'host.tags', host_id, 'updated', { tags: normalized });
    return this.get(principal, host_id);
  }

  /** Enforce I6 at the provider boundary: refuse removing any host that still has non-removed environments. */
  async remove(principal, host_id) {
    this.row(principal, host_id);
    const live = this.store.db.prepare('SELECT 1 FROM workspaces WHERE principal_id=? AND host_id=? AND state!=? LIMIT 1')
      .get(principal, host_id, EnvironmentState.removed);
    requireThat(!live, 'host-has-workspaces', 'remove or move its workspaces first');
    await this.closeHost(host_id);
    this.store.db.prepare('UPDATE hosts SET state=?,updated_at=? WHERE host_id=?').run(HostState.removed, now(), host_id);
    this.store.audit(principal, 'host.remove', host_id, HostState.removed, {});
  }

  async browse(principal, host_id, { path, hidden = false } = {}) {
    const row = this.row(principal, host_id);
    requireThat(row.state === HostState.ready, 'host-not-ready');
    this.store.audit(principal, 'host.browse', host_id, 'listed', { path: path ?? '~' });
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
      if (isReverseWs(row)) {
        requireThat(daemon !== undefined, 'daemon-offline', 'host daemon is not connected via Reverse WebSocket');
        const opened = openDaemonEnvironment({ daemon, host_id, root, key, generation: row.generation, container_id });
        const environment = {
          ...opened,
          node: undefined,
          executables: executablesFromTools(JSON.parse(row.tools_json)),
          close: async () => { this.environments.delete(key); await opened.close(); },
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
      if (row.identity !== null) {
        const live = await this.identityImpl(row.alias);
        if (live !== row.identity) {
          this.store.audit(principal, 'host.identity', host_id, 'mismatch', { expected: row.identity.slice(0, 12), found: String(live).slice(0, 12) });
          throw new StudioError('host-identity-changed', `the machine behind ${row.alias} is not the one that was registered; refresh the host to accept it`);
        }
      }
      const opened = await this.openImpl({
        alias: row.alias,
        workspace: root,
        modules: this.modules,
        helper: { helper: row.helper_path, sha256: row.helper_sha256, node: row.node_path },
      });
      const search = this.residentSearch && row.node_path
        ? new ResidentSearch({
            subprocess: opened.subprocess,
            node: row.node_path,
            cwd: root,
            onEvent: event => this.emit({ type: `search-${event.type}`, key, host_id, message: event.message }),
          })
        : undefined;
      const environment = {
        key,
        host_id,
        generation: row.generation,
        root,
        isolation: 'none',
        fs: opened.fs,
        subprocess: opened.subprocess,
        sandbox: opened.sandbox,
        search,
        node: row.node_path ?? undefined,
        executables: executablesFromTools(JSON.parse(row.tools_json)),
        connection: opened.connection,
        lost: opened.lost,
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
      key: `${environment.key}#${environment.generation}`,
      root: environment.root,
      anchor,
      env,
      fs: environment.fs,
      subprocess: environment.subprocess,
      sandbox: environment.sandbox,
      search: environment.search,
      executables: environment.executables,
    });
    environment.search?.warm();
    environment.lost.then(error => router.suspend(sessionId, error.code));
  }

  async closeHost(host_id) {
    for (const environment of [...this.environments.values()]) if (environment.host_id === host_id) await environment.close();
  }

  async dispose() {
    for (const environment of [...this.environments.values()]) await environment.close();
  }
}

export { StudioError };
