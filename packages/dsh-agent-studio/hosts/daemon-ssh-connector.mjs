// Turnkey SSH fallback connector for Go Host Daemon: cross-arch binary upload/SHA-256 verify,
// stale-safe .start.lock serialization, and graceful-wait PID replacement before UDS attach (#72, #219, I11).
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { HostArch, StudioError, requireThat } from '../store.mjs';
import { DaemonClient } from './daemon-client.mjs';

export const BINARY_BY_ARCH = Object.freeze({
  [HostArch.amd64]: 'agent-studio-daemon-linux-amd64',
  [HostArch.arm64]: 'agent-studio-daemon-linux-arm64',
});

const UNAME_TO_ARCH = Object.freeze({
  x86_64: HostArch.amd64,
  amd64: HostArch.amd64,
  aarch64: HostArch.arm64,
  arm64: HostArch.arm64,
});

const SSH_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/;
const SSH_HARDENED_ARGS = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
  '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
];
const requireAlias = alias => { requireThat(typeof alias === 'string' && SSH_ALIAS_RE.test(alias), 'invalid-ssh-alias'); return alias; };
const shQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

function shExpandHome(path) {
  const raw = String(path);
  if (raw === '$HOME' || raw === '~') return '"$HOME"';
  if (raw.startsWith('$HOME/')) return `"$HOME"/${shQuote(raw.slice(6))}`;
  if (raw.startsWith('~/')) return `"$HOME"/${shQuote(raw.slice(2))}`;
  return shQuote(raw);
}

/** Compute the hex SHA-256 digest of a local static Go Host Daemon binary. */
export function binaryDigest(filePath) {
  requireThat(existsSync(filePath), 'daemon-binary-missing', `static Go daemon binary not found: ${filePath}`);
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sshExec(alias, remoteCmd, { sshBin = 'ssh', timeoutMs = 30000 } = {}) {
  requireAlias(alias);
  return new Promise((resolve, reject) => {
    execFile(sshBin, [...SSH_HARDENED_ARGS, '--', alias, remoteCmd], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new StudioError('ssh-daemon-command-failed', `${alias}: ${stderr?.trim() || err.message}`));
      else resolve(stdout.trim());
    });
  });
}

export function sshUploadFile(alias, localPath, remoteTmp, options = {}) {
  requireAlias(alias);
  const { sshBin = 'ssh', timeoutMs = 60_000 } = typeof options === 'number' ? { timeoutMs: options } : options;
  return new Promise((resolve, reject) => {
    const slash = remoteTmp.lastIndexOf('/');
    const dir = slash > 0 ? remoteTmp.slice(0, slash) : (slash === 0 ? '/' : '.');
    const cmd = `TMP=${shQuote(remoteTmp)}; trap 'rm -f "$TMP"; exit 1' HUP INT TERM; mkdir -p ${shQuote(dir)} && { cat > "$TMP" || { rm -f "$TMP"; exit 1; }; }`;
    const child = spawn(sshBin, [...SSH_HARDENED_ARGS, '--', alias, cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stream = createReadStream(localPath);
    let stderr = '';
    let settled = false;
    let timer;
    const finish = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      if (err) reject(err);
      else resolve();
    };
    timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch (killErr) { void killErr; }
      finish(new StudioError('ssh-upload-timeout', `${alias}: daemon upload timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.resume();
    child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk; });
    child.stdin.on('error', err => {
      stream.destroy();
      if (err?.code !== 'EPIPE') finish(new StudioError('daemon-upload-failed', err.message));
    });
    stream.on('error', err => {
      try { child.kill('SIGTERM'); } catch (killErr) { void killErr; }
      finish(new StudioError('daemon-upload-failed', err.message));
    });
    child.on('error', err => finish(new StudioError('daemon-upload-failed', err.message)));
    child.on('close', (code, signal) => {
      if (code === 0) finish(null);
      else finish(new StudioError('daemon-upload-failed', `${alias}: upload closed with ${code ?? signal}: ${stderr.trim()}`));
    });
    stream.pipe(child.stdin);
  });
}

/** Build POSIX sh command to acquire stale-reclaiming .start.lock, wait for old daemon exit, and start/verify UDS daemon. */
export function buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState, upgraded = false }) {
  return [
    `SOCK=${shQuote(remoteSock)}; BIN=${shQuote(remoteBin)}; STATE=${shQuote(resolvedState)}; PIDFILE=${shQuote(`${resolvedState}/daemon.pid`)}; LOCKDIR=${shQuote(`${resolvedState}/.start.lock`)}`,
    'LOCK_HELD=0; RECLAIM_HELD=0',
    'release_lock() {',
    '  if [ "$RECLAIM_HELD" -eq 1 ]; then RECLAIM_HELD=0; rm -rf "$LOCKDIR.reclaim" 2>/dev/null || true; fi',
    '  if [ "$LOCK_HELD" -eq 1 ]; then',
    '    LOCK_HELD=0; HOLDER=""',
    '    if [ -f "$LOCKDIR/pid" ]; then read -r HOLDER _ < "$LOCKDIR/pid" 2>/dev/null || true; fi',
    '    if [ "$HOLDER" = "$$" ]; then rm -rf "$LOCKDIR" 2>/dev/null || true; fi',
    '  fi',
    '}',
    'trap \'release_lock\' EXIT',
    'trap \'release_lock; exit 129\' HUP',
    'trap \'release_lock; exit 130\' INT',
    'trap \'release_lock; exit 143\' TERM',
    'stop_old_daemon() {',
    '  [ -f "$PIDFILE" ] || return 0',
    '  OLD_PID=$(tr -d \'[:space:]\' < "$PIDFILE" 2>/dev/null || true)',
    '  case "$OLD_PID" in ""|0*|*[!0-9]*) rm -f "$PIDFILE"; return 0 ;; esac',
    '  if [ "$OLD_PID" -le 1 ] 2>/dev/null; then rm -f "$PIDFILE"; return 0; fi',
    '  if kill -0 "$OLD_PID" 2>/dev/null; then',
    '    COMM=""',
    '    if [ -r "/proc/$OLD_PID/cmdline" ]; then COMM=$(tr \'\\0\' \' \' < "/proc/$OLD_PID/cmdline" 2>/dev/null || true)',
    '    elif command -v ps >/dev/null 2>&1; then COMM=$(ps -p "$OLD_PID" -o args= 2>/dev/null || true); fi',
    '    case "$COMM" in',
    '      *agent-studio-daemon*|*"$BIN"*|*"$STATE"*)',
    '        kill "$OLD_PID" >/dev/null 2>&1 || true',
    '        _w=0; while [ "$_w" -lt 40 ] && kill -0 "$OLD_PID" 2>/dev/null; do _w=$((_w + 1)); sleep 0.1; done',
    '        if kill -0 "$OLD_PID" 2>/dev/null; then',
    '          kill -9 "$OLD_PID" >/dev/null 2>&1 || true',
    '          _w=0; while [ "$_w" -lt 10 ] && kill -0 "$OLD_PID" 2>/dev/null; do _w=$((_w + 1)); sleep 0.1; done',
    '        fi ;;',
    '    esac',
    '  fi',
    '  rm -f "$PIDFILE"',
    '}',
    'lock_is_stale() {',
    '  NOW_TS=$(date +%s 2>/dev/null || echo 0); case "$NOW_TS" in ""|*[!0-9]*) NOW_TS=0 ;; esac',
    '  if [ -f "$LOCKDIR/pid" ]; then',
    '    LPID=""; LTS=0; read -r LPID LTS _ < "$LOCKDIR/pid" 2>/dev/null || true',
    '    case "$LTS" in ""|*[!0-9]*) LTS=0 ;; esac',
    '    case "$LPID" in',
    '      ""|0*|*[!0-9]*) [ "$i" -ge 2 ] && return 0 ;;',
    '      *) if ! kill -0 "$LPID" 2>/dev/null && [ ! -d "/proc/$LPID" ]; then return 0',
    '         elif [ "$NOW_TS" -gt 0 ] && [ "$LTS" -gt 0 ] && [ $((NOW_TS - LTS)) -ge 35 ]; then return 0; fi ;;',
    '    esac',
    '  elif [ -d "$LOCKDIR" ]; then',
    '    DM=$(stat -c %Y "$LOCKDIR" 2>/dev/null || echo 0); case "$DM" in ""|*[!0-9]*) DM=0 ;; esac',
    '    if [ "$NOW_TS" -gt 0 ] && [ "$DM" -gt 0 ]; then',
    '      [ $((NOW_TS - DM)) -ge 2 ] && return 0',
    '    elif [ "$NO_PID" -ge 20 ]; then return 0; fi',
    '  fi',
    '  return 1',
    '}',
    'i=0; NO_PID=0',
    'while ! mkdir "$LOCKDIR" 2>/dev/null; do',
    '  if [ -f "$LOCKDIR/pid" ]; then NO_PID=0; elif [ -d "$LOCKDIR" ]; then NO_PID=$((NO_PID + 1)); fi',
    '  HAD_PID=0; [ -f "$LOCKDIR/pid" ] && HAD_PID=1',
    '  if lock_is_stale; then',
    '    if mkdir "$LOCKDIR.reclaim" 2>/dev/null; then',
    '      RECLAIM_HELD=1; RECLAIMED=0',
    '      if { [ "$HAD_PID" -eq 0 ] || [ -f "$LOCKDIR/pid" ]; } && lock_is_stale && mv "$LOCKDIR" "$LOCKDIR.stale.$$" 2>/dev/null; then',
    '        rm -rf "$LOCKDIR.stale.$$" 2>/dev/null || true',
    '        RECLAIMED=1',
    '      fi',
    '      RECLAIM_HELD=0; rmdir "$LOCKDIR.reclaim" 2>/dev/null || true',
    '      if [ "$RECLAIMED" -eq 1 ]; then',
    '        NO_PID=0; i=$((i+1)); [ "$i" -ge 100 ] && { echo "daemon-start-lock-timeout" >&2; exit 1; }',
    '        continue',
    '      fi',
    '    else',
    '      NOW_TS=$(date +%s 2>/dev/null || echo 0); case "$NOW_TS" in ""|*[!0-9]*) NOW_TS=0 ;; esac',
    '      RM_TS=$(stat -c %Y "$LOCKDIR.reclaim" 2>/dev/null || echo 0); case "$RM_TS" in ""|*[!0-9]*) RM_TS=0 ;; esac',
    '      if [ "$NOW_TS" -gt 0 ] && [ "$RM_TS" -gt 0 ] && [ $((NOW_TS - RM_TS)) -gt 5 ]; then',
    '        rm -rf "$LOCKDIR.reclaim" 2>/dev/null || true',
    '      fi',
    '    fi',
    '  fi',
    '  i=$((i+1)); [ "$i" -ge 100 ] && { echo "daemon-start-lock-timeout" >&2; exit 1; }',
    '  sleep 0.05',
    'done',
    'printf \'%s %s\\n\' "$$" "$(date +%s 2>/dev/null || echo 0)" > "$LOCKDIR/pid.$$" 2>/dev/null && mv -f "$LOCKDIR/pid.$$" "$LOCKDIR/pid" 2>/dev/null || true',
    'LOCK_HELD=1',
    upgraded ? 'stop_old_daemon; rm -f "$SOCK"' : '',
    'if ! [ -S "$SOCK" ] || ! "$BIN" connect-uds --socket "$SOCK" </dev/null >/dev/null 2>&1; then',
    '  stop_old_daemon',
    '  rm -f "$SOCK"',
    '  nohup "$BIN" --state-dir "$STATE" --listen-uds "$SOCK" >"$STATE/daemon.log" 2>&1 </dev/null &',
    '  echo $! > "$PIDFILE"',
    '  for _ in $(seq 1 40); do [ -S "$SOCK" ] && break; sleep 0.05; done',
    'fi',
    '[ -S "$SOCK" ]',
  ].filter(Boolean).join('\n');
}

/** Build POSIX sh probe command to classify remote daemon state (ALIVE / STOPPED / INDETERMINATE), rejecting recycled unrelated PIDs (#230). */
export function buildProbeRemoteStateCmd({ remoteDir, stateDir }) {
  return [
    `dir=${shExpandHome(remoteDir)}; st=${shExpandHome(stateDir)}`,
    'BIN="$dir/agent-studio-daemon"; SOCK="$st/daemon.sock"; PIDFILE="$st/daemon.pid"',
    'pid_is_live_daemon() {',
    '  [ -n "$1" ] || return 1',
    '  if ! [ -d "/proc/$1" ] && ! ps -p "$1" >/dev/null 2>&1; then return 1; fi',
    '  if [ -r "/proc/$1/cmdline" ]; then',
    '    COMM=$(tr \'\\0\' \' \' < "/proc/$1/cmdline" 2>/dev/null || true)',
    '    case "$COMM" in',
    '      ""|*agent-studio-daemon*|*"$BIN"*|*"$st"*) return 0 ;;',
    '      *) return 1 ;;',
    '    esac',
    '  fi',
    '  return 0',
    '}',
    'if [ -x "$BIN" ] && [ -S "$SOCK" ]; then',
    '  ERR=$("$BIN" connect-uds --socket "$SOCK" </dev/null 2>&1 >/dev/null)',
    '  if [ "$?" -eq 0 ]; then printf "ALIVE\\t%s\\t%s\\n" "$(cd "$dir" && pwd)/agent-studio-daemon" "$(cd "$st" && pwd)/daemon.sock"; exit 0; fi',
    '  if [ -e "$PIDFILE" ] && [ ! -r "$PIDFILE" ]; then printf "INDETERMINATE\\tpidfile-unreadable\\n"; exit 0; fi',
    '  PID=""; if [ -f "$PIDFILE" ]; then PID=$(tr -d \'[:space:]\' < "$PIDFILE" 2>/dev/null); case "$PID" in ""|0*|*[!0-9]*) PID="" ;; esac; fi',
    '  if pid_is_live_daemon "$PID"; then printf "INDETERMINATE\\tpid-alive-socket-error\\n"; exit 0; fi',
    '  case "$ERR" in *"connection refused"*) printf "STOPPED\\tstale-socket\\n" ;; *) printf "INDETERMINATE\\tsocket-inaccessible\\n" ;; esac',
    '  exit 0',
    'fi',
    'if [ -e "$st" ] && { [ ! -d "$st" ] || [ ! -x "$st" ]; }; then printf "INDETERMINATE\\tstate-dir-inaccessible\\n"; exit 0; fi',
    'if [ -e "$dir" ] && { [ ! -d "$dir" ] || [ ! -x "$dir" ]; }; then printf "INDETERMINATE\\tbin-dir-inaccessible\\n"; exit 0; fi',
    'if [ -S "$SOCK" ]; then printf "INDETERMINATE\\tsocket-present-binary-unusable\\n"; exit 0; fi',
    'if [ -e "$PIDFILE" ] && [ ! -r "$PIDFILE" ]; then printf "INDETERMINATE\\tpidfile-unreadable\\n"; exit 0; fi',
    'PID=""; if [ -f "$PIDFILE" ]; then PID=$(tr -d \'[:space:]\' < "$PIDFILE" 2>/dev/null); case "$PID" in ""|0*|*[!0-9]*) PID="" ;; esac; fi',
    'if pid_is_live_daemon "$PID"; then printf "INDETERMINATE\\tpid-alive-no-socket\\n"; exit 0; fi',
    'printf "STOPPED\\tnot-running\\n"',
  ].join('\n');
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
  uploadTimeoutMs = 60_000,
} = {}) {
  const probeRemoteState = async alias => {
    const cmd = buildProbeRemoteStateCmd({ remoteDir, stateDir });
    const out = await sshExec(alias, cmd, { sshBin });
    const [status, field1, field2] = out.split('\t').map(s => s.trim());
    if (status === 'ALIVE' && field1 && field2) return { status: 'ALIVE', remoteBin: field1, remoteSock: field2 };
    if (status === 'STOPPED') return { status: 'STOPPED', reason: field1 || 'not-running' };
    return { status: 'INDETERMINATE', reason: field1 || out || 'unknown-probe-output' };
  };

  const spawnUdsClient = (alias, remoteBin, remoteSock, { attachedExisting = false, verifiedSha = null } = {}) => {
    requireAlias(alias);
    const child = spawn(sshBin, [...SSH_HARDENED_ARGS, '--', alias, `${shQuote(remoteBin)} connect-uds --socket ${shQuote(remoteSock)}`], {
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

    const resolvedDir = await sshExec(alias, `dir=${shExpandHome(remoteDir)}; mkdir -p "$dir" && chmod 0700 "$dir" && cd "$dir" && pwd`, { sshBin });
    const resolvedState = await sshExec(alias, `dir=${shExpandHome(stateDir)}; mkdir -p "$dir" && chmod 0700 "$dir" && cd "$dir" && pwd`, { sshBin });
    const remoteBin = `${resolvedDir}/agent-studio-daemon`;
    const remoteSock = `${resolvedState}/daemon.sock`;
    const currentSha = await sshExec(alias, `if [ -x ${shQuote(remoteBin)} ]; then sha256sum ${shQuote(remoteBin)} | awk '{print $1}'; fi`, { sshBin });
    let upgraded = false;
    if (currentSha !== expectedSha) {
      const randSuffix = randomBytes(6).toString('hex');
      const remoteTmp = `${remoteBin}.tmp.${process.pid}.${randSuffix}`;
      try {
        await sshUploadFile(alias, localPath, remoteTmp, { sshBin, timeoutMs: uploadTimeoutMs });
        const verifiedSha = await sshExec(alias, `sha256sum ${shQuote(remoteTmp)} | awk '{print $1}'`, { sshBin });
        requireThat(verifiedSha === expectedSha, 'daemon-digest-mismatch', `uploaded daemon sha256 mismatch on ${alias}`);
        await sshExec(alias, `chmod 0755 ${shQuote(remoteTmp)} && mv -f ${shQuote(remoteTmp)} ${shQuote(remoteBin)}`, { sshBin });
      } catch (err) {
        if (err?.code !== 'ssh-upload-timeout') {
          await sshExec(alias, `rm -f ${shQuote(remoteTmp)}`, { sshBin, timeoutMs: 5000 }).catch(rmErr => { void rmErr; });
        }
        throw err;
      }
      upgraded = true;
    }

    await sshExec(alias, buildEnsureDaemonCmd({ remoteSock, remoteBin, resolvedState, upgraded }), { sshBin });
    return spawnUdsClient(alias, remoteBin, remoteSock, { attachedExisting: false, verifiedSha: expectedSha });
  };
}
