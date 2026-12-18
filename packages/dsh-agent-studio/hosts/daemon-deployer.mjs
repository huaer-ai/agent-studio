// Cross-arch (linux/amd64 + linux/arm64) Go Host Daemon binary locator, SHA-256 verifier,
// persistent DaemonClient pool, and hot Profile syncer (Q10=A, N3, I10, Q1=C).
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { HostArch, HostState, ProfileState, StudioError, now, requireThat } from '../store.mjs';
import { normalizeContent } from '../profiles/schema.mjs';
import { parseToolsJson, recordIdentityMismatchOnce } from '../providers/host-view.mjs';
import { DaemonClient } from './daemon-client.mjs';

const BINARY_BY_ARCH = Object.freeze({
  [HostArch.amd64]: 'agent-studio-daemon-linux-amd64',
  [HostArch.arm64]: 'agent-studio-daemon-linux-arm64',
});

const UNAME_TO_ARCH = Object.freeze({
  x86_64: HostArch.amd64,
  amd64: HostArch.amd64,
  aarch64: HostArch.arm64,
  arm64: HostArch.arm64,
});

const SSH_HARDENED_ARGS = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no'];
const shQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
function shExpandHome(path) {
  const raw = String(path);
  if (raw === '$HOME' || raw === '~') return '"$HOME"';
  if (raw.startsWith('$HOME/')) return `"$HOME"/${shQuote(raw.slice(6))}`;
  if (raw.startsWith('~/')) return `"$HOME"/${shQuote(raw.slice(2))}`;
  return shQuote(raw);
}

function sshExec(alias, remoteCmd, { sshBin = 'ssh', timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(sshBin, [...SSH_HARDENED_ARGS, alias, remoteCmd], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new StudioError('ssh-daemon-command-failed', `${alias}: ${stderr?.trim() || err.message}`));
      else resolve(stdout.trim());
    });
  });
}

function sshUploadFile(alias, localPath, remoteTmp, remoteBin, { sshBin = 'ssh' } = {}) {
  return new Promise((resolve, reject) => {
    const dir = remoteBin.slice(0, remoteBin.lastIndexOf('/'));
    const cmd = `mkdir -p ${shQuote(dir)} && cat > ${shQuote(remoteTmp)} && chmod 0755 ${shQuote(remoteTmp)} && mv -f ${shQuote(remoteTmp)} ${shQuote(remoteBin)}`;
    const child = spawn(sshBin, [...SSH_HARDENED_ARGS, alias, cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stream = createReadStream(localPath);
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const onStdinError = err => {
      stream.destroy();
      if (err?.code !== 'EPIPE') reject(new StudioError('daemon-upload-failed', err.message));
    };
    child.stdin.on('error', onStdinError);
    stream.on('error', err => { child.kill('SIGTERM'); reject(new StudioError('daemon-upload-failed', err.message)); });
    child.on('error', err => { stream.destroy(); reject(new StudioError('daemon-upload-failed', err.message)); });
    child.on('exit', code => {
      stream.destroy();
      if (code === 0) resolve();
      else reject(new StudioError('daemon-upload-failed', `${alias}: upload exited ${code}: ${stderr.trim()}`));
    });
    stream.pipe(child.stdin);
  });
}

/**
 * Create a turnkey SSH transport connector that detects remote Linux arch (amd64/arm64),
 * uploads & SHA-256 verifies the matching static Go Host Daemon binary if needed, and
 * launches `agent-studio-daemon --state-dir ...` over an authenticated SSH stdio tunnel.
 */
export function createSshDaemonConnector({
  distDir,
  sshBin = 'ssh',
  remoteDir = '$HOME/.agent-studio/daemon',
  stateDir = '$HOME/.agent-studio/daemon-state',
} = {}) {
  const probeRemoteState = async alias => {
    const cmd = [
      `dir=${shExpandHome(remoteDir)}; st=${shExpandHome(stateDir)}`,
      'BIN="$dir/agent-studio-daemon"; SOCK="$st/daemon.sock"; PIDFILE="$st/daemon.pid"',
      'if [ -x "$BIN" ] && [ -S "$SOCK" ]; then',
      '  ERR=$("$BIN" connect-uds --socket "$SOCK" </dev/null 2>&1 >/dev/null)',
      '  if [ "$?" -eq 0 ]; then printf "ALIVE\\t%s\\t%s\\n" "$(cd "$dir" && pwd)/agent-studio-daemon" "$(cd "$st" && pwd)/daemon.sock"; exit 0; fi',
      '  if [ -e "$PIDFILE" ] && [ ! -r "$PIDFILE" ]; then printf "INDETERMINATE\\tpidfile-unreadable\\n"; exit 0; fi',
      '  PID=""; if [ -f "$PIDFILE" ]; then PID=$(tr -d \'[:space:]\' < "$PIDFILE" 2>/dev/null); case "$PID" in ""|*[!0-9]*) PID="" ;; esac; fi',
      '  if [ -n "$PID" ] && { [ -d "/proc/$PID" ] || ps -p "$PID" >/dev/null 2>&1; }; then printf "INDETERMINATE\\tpid-alive-socket-error\\n"; exit 0; fi',
      '  case "$ERR" in *"connection refused"*) printf "STOPPED\\tstale-socket\\n" ;; *) printf "INDETERMINATE\\tsocket-inaccessible\\n" ;; esac',
      '  exit 0',
      'fi',
      'if [ -e "$st" ] && { [ ! -d "$st" ] || [ ! -x "$st" ]; }; then printf "INDETERMINATE\\tstate-dir-inaccessible\\n"; exit 0; fi',
      'if [ -e "$dir" ] && { [ ! -d "$dir" ] || [ ! -x "$dir" ]; }; then printf "INDETERMINATE\\tbin-dir-inaccessible\\n"; exit 0; fi',
      'if [ -S "$SOCK" ]; then printf "INDETERMINATE\\tsocket-present-binary-unusable\\n"; exit 0; fi',
      'if [ -e "$PIDFILE" ] && [ ! -r "$PIDFILE" ]; then printf "INDETERMINATE\\tpidfile-unreadable\\n"; exit 0; fi',
      'PID=""; if [ -f "$PIDFILE" ]; then PID=$(tr -d \'[:space:]\' < "$PIDFILE" 2>/dev/null); case "$PID" in ""|*[!0-9]*) PID="" ;; esac; fi',
      'if [ -n "$PID" ] && { [ -d "/proc/$PID" ] || ps -p "$PID" >/dev/null 2>&1; }; then printf "INDETERMINATE\\tpid-alive-no-socket\\n"; exit 0; fi',
      'printf "STOPPED\\tnot-running\\n"',
    ].join('\n');
    const out = await sshExec(alias, cmd, { sshBin });
    const [status, field1, field2] = out.split('\t').map(s => s.trim());
    if (status === 'ALIVE' && field1 && field2) return { status: 'ALIVE', remoteBin: field1, remoteSock: field2 };
    if (status === 'STOPPED') return { status: 'STOPPED', reason: field1 || 'not-running' };
    return { status: 'INDETERMINATE', reason: field1 || out || 'unknown-probe-output' };
  };

  const spawnUdsClient = (alias, remoteBin, remoteSock, { attachedExisting = false, verifiedSha = null } = {}) => {
    const child = spawn(sshBin, [...SSH_HARDENED_ARGS, alias, `${shQuote(remoteBin)} connect-uds --socket ${shQuote(remoteSock)}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr?.resume();
    const client = DaemonClient.fromStdio(child);
    child.once('error', () => { if (!client.closed) client.close(); });
    client._attachedExisting = attachedExisting;
    client._verifiedDaemonSha = verifiedSha;
    const origClose = client.close.bind(client);
    client.close = () => {
      origClose();
      child.kill('SIGTERM');
    };
    return client;
  };

  return async function connectOverSsh(hostRow, preselectedArtifact, { probeOnly = false, allowUpgrade = false } = {}) {
    const alias = hostRow.alias;
    if (probeOnly || !allowUpgrade) {
      const probed = await probeRemoteState(alias);
      if (probed.status === 'ALIVE') {
        return spawnUdsClient(alias, probed.remoteBin, probed.remoteSock, { attachedExisting: true, verifiedSha: null });
      }
      if (probed.status === 'INDETERMINATE') {
        throw new StudioError('daemon-state-unknown', `cannot determine host daemon state on ${alias} (${probed.reason}); refusing to deploy or restart`);
      }
      if (probeOnly) {
        throw new StudioError('daemon-not-running', `existing host daemon is stopped on ${alias} (${probed.reason})`);
      }
    }
    let arch = hostRow.arch;
    if (!arch) {
      const uname = (await sshExec(alias, 'uname -m', { sshBin })).toLowerCase();
      arch = UNAME_TO_ARCH[uname];
      requireThat(arch !== undefined, 'unsupported-host-arch', `unsupported remote arch "${uname}" on ${alias}`);
    }
    const filename = BINARY_BY_ARCH[arch];
    const localPath = preselectedArtifact?.path ?? join(distDir, filename);
    const expectedSha = preselectedArtifact?.sha256 ?? binaryDigest(localPath);

    // Resolve remote $HOME safely on the target host and check existing binary digest.
    const resolvedDir = await sshExec(alias, `dir=${shExpandHome(remoteDir)}; mkdir -p "$dir" && cd "$dir" && pwd`, { sshBin });
    const resolvedState = await sshExec(alias, `dir=${shExpandHome(stateDir)}; mkdir -p "$dir" && cd "$dir" && pwd`, { sshBin });
    const remoteBin = `${resolvedDir}/agent-studio-daemon`;
    const remoteSock = `${resolvedState}/daemon.sock`;
    const currentSha = await sshExec(alias, `if [ -x ${shQuote(remoteBin)} ]; then sha256sum ${shQuote(remoteBin)} | awk '{print $1}'; fi`, { sshBin });
    let upgraded = false;
    if (currentSha !== expectedSha) {
      const randSuffix = randomBytes(6).toString('hex');
      await sshUploadFile(alias, localPath, `${remoteBin}.tmp.${process.pid}.${randSuffix}`, remoteBin, { sshBin });
      const verifiedSha = await sshExec(alias, `sha256sum ${shQuote(remoteBin)} | awk '{print $1}'`, { sshBin });
      requireThat(verifiedSha === expectedSha, 'daemon-digest-mismatch', `uploaded daemon sha256 mismatch on ${alias}`);
      upgraded = true;
    }

    // Ensure one persistent host-side Go Host Daemon is listening on daemon.sock serialized via mkdir lock (#72, I11).
    const ensureCmd = [
      `SOCK=${shQuote(remoteSock)}; BIN=${shQuote(remoteBin)}; STATE=${shQuote(resolvedState)}; PIDFILE=${shQuote(`${resolvedState}/daemon.pid`)}; LOCKDIR=${shQuote(`${resolvedState}/.start.lock`)}`,
      'i=0; while ! mkdir "$LOCKDIR" 2>/dev/null; do i=$((i+1)); [ "$i" -ge 100 ] && { echo "daemon-start-lock-timeout" >&2; exit 1; }; sleep 0.05; done',
      'trap \'rmdir "$LOCKDIR" 2>/dev/null || true\' EXIT',
      upgraded ? 'if [ -f "$PIDFILE" ]; then kill "$(cat "$PIDFILE")" >/dev/null 2>&1 || true; rm -f "$PIDFILE"; fi; rm -f "$SOCK"' : '',
      'if ! [ -S "$SOCK" ] || ! "$BIN" connect-uds --socket "$SOCK" </dev/null >/dev/null 2>&1; then',
      '  if [ -f "$PIDFILE" ]; then kill "$(cat "$PIDFILE")" >/dev/null 2>&1 || true; rm -f "$PIDFILE"; fi',
      '  rm -f "$SOCK"',
      '  nohup "$BIN" --state-dir "$STATE" --listen-uds "$SOCK" >"$STATE/daemon.log" 2>&1 </dev/null &',
      '  echo $! > "$PIDFILE"',
      '  for _ in $(seq 1 40); do [ -S "$SOCK" ] && break; sleep 0.05; done',
      'fi',
      '[ -S "$SOCK" ]',
    ].filter(Boolean).join('\n');
    await sshExec(alias, ensureCmd, { sshBin });

    return spawnUdsClient(alias, remoteBin, remoteSock, { attachedExisting: false, verifiedSha: expectedSha });
  };
}

/** Compute the hex SHA-256 digest of a local static Go Host Daemon binary. */
export function binaryDigest(filePath) {
  requireThat(existsSync(filePath), 'daemon-binary-missing', `static Go daemon binary not found: ${filePath}`);
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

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
  constructor({ store, profiles, distDir, connectFn, onIdentityMismatch = async () => {} }) {
    this.store = store;
    this.profiles = profiles;
    this.distDir = distDir;
    this.connectFn = connectFn;
    this.onIdentityMismatch = onIdentityMismatch;
    this.clients = new Map();
    this.connecting = new Map();
    this.probing = new Map();
    this.disconnectGen = new Map();
    this.syncChains = new Map();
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
    const client = this.clients.get(host_id);
    if (client) {
      client.close();
      this.clients.delete(host_id);
    }
  }

  /** Register an already-connected DaemonClient for a host (used in tests and UDS/SSH connectors). */
  registerClient(host_id, client) {
    this.clients.set(host_id, client);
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
    if (row.identity) {
      if (!liveId || liveId !== row.identity) {
        // K4 (B3/#53/#172): HostState is owned by host-provider.mjs; record mismatch once per episode and notify suspension.
        const { nextGen, repeated } = recordIdentityMismatchOnce(this.store, {
          host_id: row.host_id, principal_id: row.principal_id, expected: row.identity, found: liveId, transport: 'ssh-daemon', auditRepeated: true,
        });
        try { client.close(); } catch (closeErr) { void closeErr; }
        if (!repeated && nextGen !== null) {
          try { await this.onIdentityMismatch(row.host_id, nextGen); }
          catch (cbErr) { console.warn('daemon-deployer onIdentityMismatch error:', cbErr?.message ?? cbErr); }
        }
        throw new StudioError('host-identity-changed', `daemon identity mismatch for host ${row.host_id}`);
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
      const reportedSha = (typeof info?.daemon_sha256 === 'string' && /^[a-f0-9]{64}$/.test(info.daemon_sha256)) ? info.daemon_sha256 : null;
      this.store.transaction(() => {
        const fresh = this.store.db.prepare('SELECT state,identity,arch,daemon_sha256,tools_json FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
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
        this.store.db.prepare(
          `UPDATE hosts SET arch=?,daemon_sha256=?,docker_ready=?,managed_config_dir=?,tools_json=?,error_code=CASE WHEN error_code='host-identity-changed' THEN NULL ELSE error_code END,updated_at=? WHERE host_id=?`,
        ).run(
          detectedArch ?? null, resolvedSha, info.docker?.available ? 1 : 0, info.managed_config_dir ?? null,
          JSON.stringify(toolsObj), now(), host_id,
        );
      });
      this.clients.set(host_id, client);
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
        const res = await client.syncProfile({ profile_id: '', digest: 'empty', content: {}, resolved_secrets: {} });
        return { synced: true, ...res };
      }
      const resolved_secrets = await this.profiles.resolveAllSecrets(target.content);
      // Re-check SQLite after async credential resolution so an update/unbind that landed mid-resolve is pushed instead of stale state.
      const latest = this.#readHostSyncTarget(host_id);
      if (Boolean(latest.missing) !== Boolean(target.missing) || latest.unbound !== target.unbound
        || latest.profile_id !== target.profile_id || latest.digest !== target.digest) {
        continue;
      }
      const activeClient = this.getClient(host_id);
      if (!activeClient) return { synced: false, reason: 'daemon-not-connected' };
      const res = await activeClient.syncProfile({
        profile_id: target.profile_id,
        digest: target.digest,
        content: target.content,
        resolved_secrets,
      });
      return { synced: true, ...res };
    }
    return { synced: false, reason: 'sync-contention' };
  }

  dispose() {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}

export { DaemonClient };
