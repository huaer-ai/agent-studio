// Cross-arch (linux/amd64 + linux/arm64) Go Host Daemon binary locator, SHA-256 verifier,
// persistent DaemonClient pool, and hot Profile syncer (Q10=A, N3, I10, Q1=C).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HostArch, HostState, ProfileState, StudioError, now, requireThat } from '../store.mjs';
import { normalizeContent } from '../profiles/schema.mjs';
import { parseToolsJson, recordIdentityMismatchOnce } from '../providers/host-view.mjs';
import { DaemonClient } from './daemon-client.mjs';
import { BINARY_BY_ARCH, binaryDigest, createSshDaemonConnector } from './daemon-ssh-connector.mjs';

export { binaryDigest, createSshDaemonConnector };

/**
 * Manages Go Host Daemon static artifacts (linux/amd64 + linux/arm64), live per-host DaemonClient
 * connections, and immediate hot Profile synchronization to host Egress Gateway (Q1=C, I10).
 */
export class DaemonDeployer {
  /**
   * @param options.store      Agent Studio Store (schema >= 14)
   * @param options.profiles   ProfileService (provides profile content + in-memory credential resolution)
   * @param options.distDir    directory containing agent-studio-daemon-linux-{amd64,arm64}
   * @param options.connectFn  (hostRow, artifact) => Promise<DaemonClient>
   */
  constructor({ store, profiles, distDir, connectFn, onIdentityMismatch = async () => {}, augmentSyncPayload = null }) {
    this.store = store;
    this.profiles = profiles;
    this.distDir = distDir;
    this.connectFn = connectFn;
    this.onIdentityMismatch = onIdentityMismatch;
    this.augmentSyncPayload = augmentSyncPayload;
    this.clients = new Map();
    this.connecting = new Map();
    this.probing = new Map();
    this.disconnectGen = new Map();
    this.syncChains = new Map();
    this.clientListeners = new Set();
    this.reconciledHosts = new Set();
  }

  /** Mark a host as having completed post-connect workspace/run reconciliation (DistSys-P1-6, R5). */
  markHostReconciled(host_id, expectedClient = null) {
    const current = host_id ? this.getClient(host_id) : null;
    if (host_id && current && (!expectedClient || current === expectedClient)) this.reconciledHosts.add(host_id);
  }

  /** Clear post-connect reconciliation flag when a host disconnects or reconnects. */
  clearHostReconciled(host_id) {
    if (host_id) this.reconciledHosts.delete(host_id);
  }

  onClient(listener) {
    if (typeof listener !== 'function') return () => {};
    this.clientListeners.add(listener);
    return () => { this.clientListeners.delete(listener); };
  }

  #notifyClient(host_id, client) {
    for (const listener of [...this.clientListeners]) {
      try { listener(host_id, client); } catch (err) { console.warn('daemon client listener error', err?.message ?? err); }
    }
  }

  /** Check whether a compiled static Go binary exists locally for the given HostArch (or any arch if omitted). */
  hasBinaryFor(arch) {
    if (!this.distDir) return false;
    if (arch) {
      const filename = BINARY_BY_ARCH[arch];
      return Boolean(filename && existsSync(join(this.distDir, filename)));
    }
    return Object.values(BINARY_BY_ARCH).some(filename => existsSync(join(this.distDir, filename)));
  }

  /** Select and hash the matching static Go binary for a host architecture (N3). */
  artifactForArch(arch) {
    const filename = BINARY_BY_ARCH[arch];
    requireThat(filename !== undefined, 'unsupported-host-arch', `unsupported host arch: ${String(arch)}; expected linux/amd64 or linux/arm64`);
    const path = join(this.distDir, filename);
    const sha256 = binaryDigest(path);
    return { arch, filename, path, sha256 };
  }

  /** Close and forget any cached DaemonClient for one host and invalidate in-flight connects (#72). */
  disconnectHost(host_id) {
    this.disconnectGen.set(host_id, (this.disconnectGen.get(host_id) ?? 0) + 1);
    this.connecting.delete(host_id);
    this.reconciledHosts.delete(host_id);
    const client = this.clients.get(host_id);
    if (client) {
      client.close();
      this.clients.delete(host_id);
    }
  }

  /** Register an already-connected DaemonClient for a host (fencing in-flight SSH connects and closing any prior client, #236). */
  registerClient(host_id, client) {
    this.disconnectGen.set(host_id, (this.disconnectGen.get(host_id) ?? 0) + 1);
    this.connecting.delete(host_id);
    this.reconciledHosts.delete(host_id);
    const prev = this.clients.get(host_id);
    if (prev && prev !== client) {
      this.clients.delete(host_id);
      try { prev.close(); } catch (closeErr) { void closeErr; }
    }
    this.clients.set(host_id, client);
    this.#notifyClient(host_id, client);
  }

  getClient(host_id) {
    const client = this.clients.get(host_id);
    if (client && !client.closed) return client;
    return undefined;
  }

  /** Ensure a host has an active verified Go Host Daemon connection (single-flight per host, #72, #53). */
  ensureConnected(host_id, { allowUpgrade = false } = {}) {
    const existing = this.getClient(host_id);
    if (existing) return Promise.resolve(existing);
    if (this.connecting.has(host_id)) return this.connecting.get(host_id);
    const genAtStart = this.disconnectGen.get(host_id) ?? 0;
    const work = this.#doEnsureConnected(host_id, { allowUpgrade, genAtStart }).finally(() => {
      if (this.connecting.get(host_id) === work) this.connecting.delete(host_id);
    });
    this.connecting.set(host_id, work);
    return work;
  }

  async #verifyDaemonIdentity(row, client, info) {
    const liveId = typeof info?.identity === 'string' && /^[a-f0-9]{64}$/.test(info.identity) ? info.identity : null;
    const liveRow = this.store.db.prepare('SELECT state,identity,generation,error_code FROM hosts WHERE host_id=? AND state!=?')
      .get(row.host_id, HostState.removed);
    requireThat(liveRow !== undefined, 'host-not-found');
    if (row.identity) {
      if (liveRow.identity !== row.identity) {
        if (liveId && liveRow.identity === liveId) {
          client._verifiedIdentity = liveId;
          return;
        }
        try { client.close(); } catch (closeErr) { void closeErr; }
        throw new StudioError('host-identity-changed', `daemon identity changed during handshake for host ${row.host_id}`);
      }
      if (!liveId || liveId !== liveRow.identity) {
        // K4 (B3/#53/#172): HostState is owned by host-provider.mjs; record mismatch once per episode and notify suspension.
        const res = recordIdentityMismatchOnce(this.store, {
          host_id: row.host_id, principal_id: row.principal_id, expected: liveRow.identity, found: liveId, transport: 'ssh-daemon', auditRepeated: true,
        });
        try { client.close(); } catch (closeErr) { void closeErr; }
        if (!res.stale && !res.repeated && res.nextGen !== null) {
          try { await this.onIdentityMismatch(row.host_id, res.nextGen); }
          catch (cbErr) { console.warn('daemon-deployer onIdentityMismatch error:', cbErr?.message ?? cbErr); }
        }
        throw new StudioError('host-identity-changed', `daemon identity mismatch for host ${row.host_id}`);
      }
      client._verifiedIdentity = liveId;
    } else if (liveRow.identity) {
      if (!liveId || liveId !== liveRow.identity) {
        try { client.close(); } catch (closeErr) { void closeErr; }
        throw new StudioError('host-identity-changed', `daemon identity changed during handshake for host ${row.host_id}`);
      }
      client._verifiedIdentity = liveId;
    } else if (liveId) {
      client._verifiedIdentity = liveId;
    }
  }

  async #doEnsureConnected(host_id, { allowUpgrade, genAtStart }) {
    const row = this.store.db.prepare('SELECT * FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
    requireThat(row !== undefined, 'host-not-found');
    requireThat(row.state === HostState.ready, 'host-not-ready', `host ${host_id} is in state ${row.state}`);
    requireThat(!parseToolsJson(row.tools_json).reverse_ws, 'daemon-offline', 'host daemon is not connected; it dials in over Reverse WebSocket and reconnects automatically');
    requireThat(typeof this.connectFn === 'function', 'daemon-connector-unavailable', 'no daemon transport connector configured');
    const artifact = (row.arch && this.hasBinaryFor(row.arch)) ? this.artifactForArch(row.arch) : undefined;
    const client = await this.connectFn(row, artifact, { allowUpgrade });
    try {
      if ((this.disconnectGen.get(host_id) ?? 0) !== genAtStart) {
        throw new StudioError('daemon-disconnected', 'host disconnected while establishing daemon connection');
      }
      const info = await client.info();
      if ((this.disconnectGen.get(host_id) ?? 0) !== genAtStart) {
        throw new StudioError('daemon-disconnected', 'host disconnected during daemon handshake');
      }
      await this.#verifyDaemonIdentity(row, client, info);
      // Finding 6 / #199: merge against fresh SQLite row inside a transaction so concurrent refresh/tag/token updates are never clobbered.
      const rawSha = info?.sha256 ?? info?.daemon_sha256;
      const reportedSha = (typeof rawSha === 'string' && /^[a-f0-9]{64}$/.test(rawSha)) ? rawSha : null;
      this.store.transaction(() => {
        const fresh = this.store.db.prepare('SELECT state,identity,generation,arch,daemon_sha256,tools_json FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
        requireThat(fresh !== undefined, 'host-not-found');
        requireThat(fresh.state === HostState.ready, 'host-not-ready', `host ${host_id} is in state ${fresh.state}`);
        if (fresh.identity && fresh.identity !== client._verifiedIdentity) {
          throw new StudioError('host-identity-changed', `daemon identity changed during handshake for host ${host_id}`);
        }
        const detectedArch = Object.values(HostArch).includes(info.arch) ? info.arch : fresh.arch;
        const toolsObj = parseToolsJson(fresh.tools_json);
        toolsObj.docker_rootless = Boolean(info.docker?.rootless);
        toolsObj.daemon_managed = true;
        const resolvedSha = typeof client._verifiedDaemonSha === 'string'
          ? client._verifiedDaemonSha
          : (reportedSha ?? fresh.daemon_sha256 ?? null);
        const clearMismatch = fresh.identity === client._verifiedIdentity && (fresh.generation === row.generation || fresh.identity !== row.identity);
        this.store.db.prepare(
          `UPDATE hosts SET arch=?,daemon_sha256=?,docker_ready=?,managed_config_dir=?,tools_json=?,error_code=CASE WHEN ?=1 AND error_code='host-identity-changed' THEN NULL ELSE error_code END,updated_at=? WHERE host_id=?`,
        ).run(
          detectedArch ?? null, resolvedSha, info.docker?.available ? 1 : 0, info.managed_config_dir ?? null,
          JSON.stringify(toolsObj), clearMismatch ? 1 : 0, now(), host_id,
        );
      });
      this.clients.set(host_id, client);
      this.#notifyClient(host_id, client);
      return client;
    } catch (err) {
      if (!client.closed) {
        try { client.close(); } catch (closeErr) { void closeErr; }
      }
      throw err;
    }
  }

  /**
   * Obtain a read-only DaemonClient to query surviving runs without deploying, upgrading, or restarting
   * any host daemon process (F5/I11). Verifies machine identity (I4, #199) before returning. Single-flight per host (#72).
   */
  probeOccupancyClient(host_id) {
    const existing = this.getClient(host_id);
    if (existing) return Promise.resolve({ client: existing, ephemeral: false });
    let entry = this.probing.get(host_id);
    if (!entry) {
      entry = { refs: 0, promise: null };
      entry.promise = (async () => {
        const row = this.store.db.prepare('SELECT * FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
        requireThat(row !== undefined, 'host-not-found');
        requireThat(!parseToolsJson(row.tools_json).reverse_ws, 'daemon-offline', 'host daemon is not connected; it dials in over Reverse WebSocket and reconnects automatically');
        requireThat(typeof this.connectFn === 'function', 'daemon-connector-unavailable', 'no daemon transport connector configured');
        const client = await this.connectFn(row, undefined, { probeOnly: true });
        try {
          if (row.identity) {
            requireThat(typeof client.info === 'function', 'host-identity-changed', `daemon client for host ${host_id} cannot verify identity`);
            const info = await client.info();
            await this.#verifyDaemonIdentity(row, client, info);
          }
          return client;
        } catch (err) {
          if (!client.closed) { try { client.close(); } catch (closeErr) { void closeErr; } }
          throw err;
        }
      })().finally(() => {
        if (this.probing.get(host_id) === entry) this.probing.delete(host_id);
      });
      this.probing.set(host_id, entry);
    }
    entry.refs += 1;
    return entry.promise.then(client => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.refs <= 0 && !client.closed) client.close();
      };
      const leased = new Proxy(client, {
        get(target, prop, recv) {
          if (prop === 'close') return release;
          const val = Reflect.get(target, prop, recv);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      return { client: leased, ephemeral: true };
    }, err => {
      entry.refs -= 1;
      throw err;
    });
  }

  /**
   * Push the host's currently bound single-version Profile + in-memory resolved credentials
   * to the Go Host Daemon (syncs non-secret managed_config_dir and hot-reloads Egress Gateway).
   * Serialized per host from DB read through remote commit so stale syncs or unbinds never overwrite newer ones (#4817352374).
   * Secrets are NEVER persisted to SQLite or host disk (I10, Q1=C).
   */
  syncHostProfile(host_id) {
    const prev = this.syncChains.get(host_id) ?? Promise.resolve();
    const run = () => this.#syncHostProfileSerialized(host_id);
    const next = prev.then(run, run);
    this.syncChains.set(host_id, next);
    const cleanup = () => { if (this.syncChains.get(host_id) === next) this.syncChains.delete(host_id); };
    next.then(cleanup, cleanup);
    return next;
  }

  #readHostSyncTarget(host_id) {
    const assignment = this.store.db.prepare('SELECT profile_id FROM host_profiles WHERE host_id=?').get(host_id);
    if (!assignment) return { unbound: true, profile_id: '', digest: 'empty', content: {} };
    const execProfile = this.profiles?.hostProfileForExecution
      ? this.profiles.hostProfileForExecution(host_id)
      : (() => {
        const row = this.store.db.prepare('SELECT * FROM environment_profiles WHERE profile_id=? AND state=?').get(assignment.profile_id, ProfileState.ready);
        if (!row) return null;
        try { return { profile_id: row.profile_id, name: row.name, digest: row.digest, content: normalizeContent(JSON.parse(row.content_json)) }; }
        catch (err) {
          const msg = `${row.name}: ${err?.message ?? String(err)}. Migrate this profile via profile.apply or profile.update before activating it on a host.`;
          throw err instanceof StudioError ? new StudioError(err.code, msg) : new StudioError('incompatible-profile', msg);
        }
      })();
    if (!execProfile) return { missing: true };
    return { unbound: false, ...execProfile };
  }

  async #syncHostProfileSerialized(host_id) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const hostRow = this.store.db.prepare('SELECT state,error_code FROM hosts WHERE host_id=?').get(host_id);
      if (!hostRow || hostRow.state !== HostState.ready || hostRow.error_code === 'host-identity-changed') {
        return { synced: false, reason: hostRow?.error_code || 'host-not-ready' };
      }
      const client = this.getClient(host_id);
      if (!client) return { synced: false, reason: 'daemon-not-connected' };
      const target = this.#readHostSyncTarget(host_id);
      if (target.missing) return { synced: false, reason: 'profile-not-found' };
      if (target.unbound) {
        let unboundPayload = { profile_id: '', digest: 'empty', content: {}, resolved_secrets: {} };
        if (typeof this.augmentSyncPayload === 'function') {
          unboundPayload = await this.augmentSyncPayload(host_id, unboundPayload);
        }
        const liveHostUnbound = this.store.db.prepare('SELECT state,error_code FROM hosts WHERE host_id=?').get(host_id);
        if (!liveHostUnbound || liveHostUnbound.state !== HostState.ready || liveHostUnbound.error_code === 'host-identity-changed') {
          return { synced: false, reason: liveHostUnbound?.error_code || 'host-not-ready' };
        }
        const latestUnbound = this.#readHostSyncTarget(host_id);
        if (!latestUnbound.unbound) continue;
        const activeClientUnbound = this.getClient(host_id);
        if (!activeClientUnbound) return { synced: false, reason: 'daemon-not-connected' };
        const res = await activeClientUnbound.syncProfile(unboundPayload);
        return { synced: true, ...res };
      }
      const resolved_secrets = await this.profiles.resolveAllSecrets(target.content);
      let syncPayload = {
        profile_id: target.profile_id,
        digest: target.digest,
        content: target.content,
        resolved_secrets,
      };
      if (typeof this.augmentSyncPayload === 'function') {
        syncPayload = await this.augmentSyncPayload(host_id, syncPayload);
      }
      // Re-check host readiness & identity after async secret resolution so secrets never reach an unready or replaced host.
      const liveHost = this.store.db.prepare('SELECT state,error_code FROM hosts WHERE host_id=?').get(host_id);
      if (!liveHost || liveHost.state !== HostState.ready || liveHost.error_code === 'host-identity-changed') {
        return { synced: false, reason: liveHost?.error_code || 'host-not-ready' };
      }
      // Re-check SQLite after async credential resolution so an update/unbind that landed mid-resolve is pushed instead of stale state.
      const latest = this.#readHostSyncTarget(host_id);
      if (Boolean(latest.missing) !== Boolean(target.missing) || latest.unbound !== target.unbound
        || latest.profile_id !== target.profile_id || latest.digest !== target.digest) {
        continue;
      }
      const activeClient = this.getClient(host_id);
      if (!activeClient) return { synced: false, reason: 'daemon-not-connected' };
      const res = await activeClient.syncProfile(syncPayload);
      return { synced: true, ...res };
    }
    return { synced: false, reason: 'sync-contention' };
  }

  dispose() {
    for (const host_id of new Set([...this.clients.keys(), ...this.connecting.keys()])) {
      this.disconnectGen.set(host_id, (this.disconnectGen.get(host_id) ?? 0) + 1);
    }
    this.connecting.clear();
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}

export { DaemonClient };
