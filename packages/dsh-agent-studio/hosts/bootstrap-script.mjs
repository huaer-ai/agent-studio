// One-liner zero-SSH bootstrap bash template & origin security guards (#38, #41, #71, #116).
import { createHash } from 'node:crypto';
import { HostArch, StudioError, requireThat } from '../store.mjs';
import { DAEMON_WS_PATH } from './daemon-hub.mjs';

export function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(h);
}

export function cleanOrigin(raw, { allowInsecure = false } = {}) {
  requireThat(typeof raw === 'string' && raw.length > 0 && raw.length <= 512, 'invalid-origin', 'origin must be an http(s) URL');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new StudioError('invalid-origin', 'origin must be a valid http(s) URL'); }
  requireThat(parsed.protocol === 'http:' || parsed.protocol === 'https:', 'invalid-origin', 'origin must use http or https');
  const insecure = parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
  if (insecure && !allowInsecure) {
    throw new StudioError('insecure-origin', `non-loopback http:// origin (${parsed.origin}) transmits host token and profile secrets in plaintext; serve behind https:// or explicitly pass allow_insecure: true`);
  }
  return { origin: parsed.origin, insecure };
}

export function wsUrlFromOrigin(origin) {
  const parsed = new URL(origin);
  const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${parsed.host}${DAEMON_WS_PATH}`;
}

// POSIX single-quote escaping so `$`, backticks, and escapes are never expanded by bash (N-d).
export const shellQuote = value => `'${String(value ?? '').replaceAll("'", "'\\''")}'`;

// Do not pipe an in-flight download to bash. A 200 alone cannot distinguish a
// complete script from a truncated chunked response or a proxy's login page.
export function renderBootstrapCommand(url, script, token) {
  const sha = createHash('sha256').update(script).digest('hex');
  const download = token
    ? `r=$(printf 'header = "Authorization: Bearer %s"\\n' ${shellQuote(token)} | curl -qs --max-time 30 -K - -w '%{http_code}' ${shellQuote(url)})`
    : `r=$(curl -qs --max-time 30 -w '%{http_code}' ${shellQuote(url)})`;
  return [
    '(fail() { echo "$1" >&2; exit 1; };',
    `${download} || fail 'Bootstrap download failed; check the central address, network and TLS.';`,
    `case "$r" in *200) ;; *401|*403) fail ${shellQuote(BOOTSTRAP_HINTS.unauthorized)} ;; *) fail 'Bootstrap download rejected; check the central address and regenerate the command.' ;; esac;`,
    's=${r%???}; hash=$(printf %s "$s" | sha256sum) &&',
    `[ "\${hash%% *}" = ${sha} ] || fail 'Incomplete or invalid bootstrap; check sha256sum and regenerate the command.';`,
    'printf %s "$s" | bash)',
  ].join(' ');
}

// Only these fixed hints may cross the bootstrap boundary. In particular, never
// print a raw response, a proxy error page, an exception path or a token (#116).
export const BOOTSTRAP_HINTS = Object.freeze({
  unauthorized: 'Bootstrap token invalid, expired or already used; regenerate the command in the Hosts panel.',
  'host-name-taken': 'Host name already taken; choose a different name in the Hosts panel and regenerate the command.',
  'invalid-host-name': 'Invalid host name; correct the name in the Hosts panel and regenerate the command.',
  'invalid-ssh-alias': 'Invalid SSH alias; correct or clear the alias and regenerate the command.',
  'invalid-tags': 'Invalid host tags; correct the tags and regenerate the command.',
  'profile-not-found': 'Profile unavailable; select an existing profile and regenerate the command.',
  'daemon-digest-mismatch': 'Daemon digest mismatch; verify the central daemon build and regenerate the command.',
  'daemon-binary-missing': 'Daemon binary missing; install the matching central daemon build and regenerate the command.',
  'unsupported-host-arch': 'Unsupported host architecture; use Linux amd64 or arm64 with a matching central build.',
  'invalid-host-identity': 'Invalid host identity; check hostname and sha256sum on this machine.',
  internal: 'Bootstrap failed; check central dsh logs and regenerate the command.',
});

export function renderBootstrapScript(entry, rawToken) {
  const shaAmd64 = entry.digests[HostArch.amd64] ?? '';
  const shaArm64 = entry.digests[HostArch.arm64] ?? '';
  const insecureFlag = entry.allow_insecure ? ' --allow-insecure' : '';
  const errorCases = Object.entries(BOOTSTRAP_HINTS).map(([code, hint]) =>
    `    agent-studio/${code}|${code}) fail ${shellQuote(`Registration failed (${code}): ${hint}`)} ;;`).join('\n');
  return `#!/usr/bin/env bash
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
ORIGIN=${shellQuote(entry.origin)}
TOKEN=${shellQuote(rawToken)}
HOST_NAME=${shellQuote(entry.name)}
SHA_AMD64=${shellQuote(shaAmd64)}
SHA_ARM64=${shellQuote(shaArm64)}

echo "==> Agent Studio Zero-SSH Host Bootstrap (\${HOST_NAME})"
${entry.allow_insecure ? 'echo "WARNING: Using plaintext http:// / ws:// transport (--allow-insecure); host token and profile secrets are NOT encrypted in transit." >&2' : ''}
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="linux/amd64"; BIN_NAME="agent-studio-daemon-linux-amd64"; EXPECTED_SHA="$SHA_AMD64" ;;
  aarch64|arm64) ARCH="linux/arm64"; BIN_NAME="agent-studio-daemon-linux-arm64"; EXPECTED_SHA="$SHA_ARM64" ;;
  *) echo "Unsupported Linux arch: $RAW_ARCH" >&2; exit 1 ;;
esac
[ -n "$EXPECTED_SHA" ] || { echo "Central dsh has no static daemon binary for $ARCH" >&2; exit 1; }

DAEMON_DIR="$HOME/.agent-studio/daemon"
STATE_DIR="$HOME/.agent-studio/daemon-state"
BIN_PATH="$DAEMON_DIR/agent-studio-daemon"
SOCK_PATH="$STATE_DIR/daemon.sock"
TOKEN_FILE="$STATE_DIR/host.token"
mkdir -p "$DAEMON_DIR" "$STATE_DIR"
chmod 0700 "$DAEMON_DIR" "$STATE_DIR"

CUR_SHA=""
if [ -x "$BIN_PATH" ]; then CUR_SHA="$(sha256sum "$BIN_PATH" | awk '{print $1}')"; fi
if [ "$CUR_SHA" != "$EXPECTED_SHA" ]; then
  echo "==> Downloading static Go Host Daemon ($ARCH) from $ORIGIN"
  TMP_BIN="$BIN_PATH.tmp.$$"
  trap 'rm -f "$TMP_BIN"' EXIT
  HTTP="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -qs --max-time 120 -K - -w '%{http_code}' "$ORIGIN/agent-studio/bin/$BIN_NAME" -o "$TMP_BIN")" || fail 'Daemon download failed; check network, TLS and available disk space.'
  case "$HTTP" in
    200) ;;
    401|403) fail ${shellQuote(BOOTSTRAP_HINTS.unauthorized)} ;;
    *) fail ${shellQuote(BOOTSTRAP_HINTS['daemon-binary-missing'])} ;;
  esac
  GOT_SHA="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
  [ "$GOT_SHA" = "$EXPECTED_SHA" ] || fail 'Daemon SHA-256 mismatch; verify the central build and regenerate the command.'
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "$BIN_PATH"
  trap - EXIT
fi

HOST_SHORT="$(hostname -s 2>/dev/null || hostname)"
PLATFORM="$(uname -s) $(uname -m)"
MID=""
for f in /etc/machine-id /var/lib/dbus/machine-id; do
  if [ -r "$f" ]; then _v="$(tr -d ' \\t\\r\\n' < "$f" 2>/dev/null || true)"; if [ -n "$_v" ]; then MID="$_v"; break; fi; fi
done
IDENTITY="$(printf '%s\\n%s\\n' "\${MID:-$HOST_SHORT}" "$HOST_SHORT" | sha256sum | awk '{print $1}')"
DOCKER_READY="false"
ROOTLESS="false"
if command -v docker >/dev/null 2>&1 && DINFO="$(docker info --format '{{.ServerVersion}}|{{.SecurityOptions}}' 2>/dev/null)"; then
  DOCKER_READY="true"
  echo "$DINFO" | grep -qi rootless && ROOTLESS="true"
fi
NODE_PATH="$(command -v node 2>/dev/null || true)"
NODE_VER=""
[ -n "$NODE_PATH" ] && NODE_VER="$("$NODE_PATH" -v 2>/dev/null || true)"
RG_BIN="$(command -v rg 2>/dev/null || true)"
GIT_BIN="$(command -v git 2>/dev/null || true)"
CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"
CODEX_BIN="$(command -v codex 2>/dev/null || true)"
AGY_BIN="$(command -v agy 2>/dev/null || true)"
OPENCODE_BIN="$(command -v opencode 2>/dev/null || true)"
SSH_USER="$(id -un)"

PERSIST_MODE="nohup"
if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ] && [ -d /run/systemd/system ]; then
  PERSIST_MODE="systemd-system"
elif command -v systemctl >/dev/null 2>&1 && { systemctl --user is-system-running 2>/dev/null | grep -Eq '^(running|degraded)$' || systemctl --user status >/dev/null 2>&1; }; then
  PERSIST_MODE="systemd-user-no-linger"
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$SSH_USER" >/dev/null 2>&1 || true
    if loginctl show-user "$SSH_USER" -p Linger 2>/dev/null | grep -qi 'Linger=yes'; then
      PERSIST_MODE="systemd-user-linger"
    fi
  fi
fi

jstr() {
  local v="\${1//\\\\/\\\\\\\\}"
  v="\${v//\\"/\\\\\\"}"
  v="\${v//\$'\\r'/}"
  v="\${v//\$'\\n'/}"
  v="\${v//\$'\\t'/ }"
  printf '%s' "$v"
}
PAYLOAD="$(cat <<JSON
{
  "token": "$(jstr "$TOKEN")",
  "identity": "$IDENTITY",
  "hostname": "$(jstr "$HOST_SHORT")",
  "platform": "$(jstr "$PLATFORM")",
  "arch": "$ARCH",
  "daemon_sha256": "$EXPECTED_SHA",
  "docker_ready": $DOCKER_READY,
  "rootless": $ROOTLESS,
  "persistence_mode": "$PERSIST_MODE",
  "managed_config_dir": "$(jstr "$STATE_DIR/managed")",
  "ssh_user": "$(jstr "$SSH_USER")",
  "node_path": "$(jstr "$NODE_PATH")",
  "node_version": "$(jstr "$NODE_VER")",
  "tools": {
    "rg": "$(jstr "$RG_BIN")",
    "git": "$(jstr "$GIT_BIN")",
    "claude": "$(jstr "$CLAUDE_BIN")",
    "codex": "$(jstr "$CODEX_BIN")",
    "agy": "$(jstr "$AGY_BIN")",
    "opencode": "$(jstr "$OPENCODE_BIN")"
  }
}
JSON
)"

echo "==> Registering host with central dsh ($ORIGIN)"
# Keep the token off the callback command line. Never follow a POST redirect.
REPLY="$(printf %s "$PAYLOAD" | curl -qs --max-time 60 -w '%{http_code}' "$ORIGIN/agent-studio/register-callback" -H 'content-type: application/json' --data-binary @-)" || fail 'Registration response lost; check the network and refresh Hosts before regenerating the command.'
HTTP="\${REPLY: -3}"
RESP="\${REPLY%???}"
jget() { printf '%s' "$RESP" | sed -n "s/.*\\"$1\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p"; }
case "$HTTP" in 401|403) fail ${shellQuote(BOOTSTRAP_HINTS.unauthorized)} ;; esac
if [[ "$HTTP" != 200 || "$RESP" != '{"ok":true,'*'}' ]]; then
  case "$(jget code)" in
${errorCases}
  esac
  [ "$HTTP" != 200 ] || fail 'Invalid registration response; check central dsh and refresh Hosts before retrying.'
  fail "Registration failed (HTTP $HTTP); check central dsh logs and regenerate the command."
fi
HOST_ID="$(jget host_id)"
HOST_TOKEN="$(jget host_token)"
WS_URL="$(jget ws_url)"
[[ "$HOST_ID" =~ ^[A-Za-z0-9_-]{1,128}$ && "$HOST_TOKEN" =~ ^[a-f0-9]{64}$ && "$WS_URL" == ${shellQuote(wsUrlFromOrigin(entry.origin))} ]] || fail 'Invalid registration response; check central dsh and refresh Hosts before retrying.'

(umask 077; printf '%s\\n' "$HOST_TOKEN" > "$TOKEN_FILE")
chmod 0600 "$TOKEN_FILE"

case "$PERSIST_MODE" in
  systemd-system) LOG_HINT='journalctl -u agent-studio-daemon.service' ;;
  systemd-user-*) LOG_HINT='journalctl --user -u agent-studio-daemon.service' ;;
  *) LOG_HINT="$STATE_DIR/daemon.log" ;;
esac
trap 'fail "Local daemon startup failed; check $LOG_HINT"' ERR
PIDFILE="$STATE_DIR/daemon.pid"
stop_old_daemon() {
  if [ ! -f "$PIDFILE" ]; then return 0; fi
  local old_pid="" comm="" w=0
  old_pid="$(tr -d '[:space:]' < "$PIDFILE" 2>/dev/null || true)"
  case "$old_pid" in
    ""|0*|*[!0-9]*) rm -f "$PIDFILE"; return 0 ;;
  esac
  if [ "$old_pid" -le 1 ] 2>/dev/null; then rm -f "$PIDFILE"; return 0; fi
  if kill -0 "$old_pid" 2>/dev/null; then
    if [ -r "/proc/$old_pid/cmdline" ]; then
      comm="$(tr '\\0' ' ' < "/proc/$old_pid/cmdline" 2>/dev/null || true)"
    elif command -v ps >/dev/null 2>&1; then
      comm="$(ps -p "$old_pid" -o args= 2>/dev/null || true)"
    fi
    case "$comm" in
      *agent-studio-daemon*|*"$BIN_PATH"*|*"$STATE_DIR"*)
        kill "$old_pid" >/dev/null 2>&1 || true
        while [ "$w" -lt 40 ] && kill -0 "$old_pid" 2>/dev/null; do
          w=$((w + 1))
          sleep 0.1
        done
        if kill -0 "$old_pid" 2>/dev/null; then
          kill -9 "$old_pid" >/dev/null 2>&1 || true
          w=0
          while [ "$w" -lt 10 ] && kill -0 "$old_pid" 2>/dev/null; do
            w=$((w + 1))
            sleep 0.1
          done
        fi
        ;;
    esac
  fi
  rm -f "$PIDFILE"
}
if [ -f "$PIDFILE" ]; then
  stop_old_daemon
  rm -f "$SOCK_PATH"
fi
sd_esc() {
  local v="\${1//\\\\/\\\\\\\\}"
  v="\${v//\\"/\\\\\\"}"
  v="\${v//%/%%}"
  v="\${v//\$'\\r'/}"
  v="\${v//\$'\\n'/}"
  printf '%s' "$v"
}
SD_PATH="$(sd_esc "$PATH")"
SD_HOME="$(sd_esc "$HOME")"
SD_DOCKER_HOST="$(sd_esc "\${DOCKER_HOST:-}")"
SD_BIN_PATH="$(sd_esc "$BIN_PATH")"
SD_STATE_DIR="$(sd_esc "$STATE_DIR")"
SD_SOCK_PATH="$(sd_esc "$SOCK_PATH")"
SD_TOKEN_FILE="$(sd_esc "$TOKEN_FILE")"
echo "==> Starting persistent Go Host Daemon (mode=$PERSIST_MODE, Reverse WS -> $WS_URL, UDS: $SOCK_PATH)"
if [ "$PERSIST_MODE" = "systemd-system" ]; then
  cat > /etc/systemd/system/agent-studio-daemon.service <<UNIT
[Unit]
Description=Agent Studio Host Daemon (Reverse WS)
After=network-online.target

[Service]
KillMode=process
Environment="HOME=$SD_HOME"
Environment="PATH=$SD_PATH"
\${SD_DOCKER_HOST:+Environment="DOCKER_HOST=$SD_DOCKER_HOST"}
ExecStart="$SD_BIN_PATH" --state-dir "$SD_STATE_DIR" --listen-uds "$SD_SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$SD_TOKEN_FILE"${insecureFlag}
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable agent-studio-daemon.service
  systemctl restart agent-studio-daemon.service
elif [ "$PERSIST_MODE" = "systemd-user-linger" ] || [ "$PERSIST_MODE" = "systemd-user-no-linger" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/agent-studio-daemon.service" <<UNIT
[Unit]
Description=Agent Studio Host Daemon (Reverse WS)
After=network-online.target

[Service]
KillMode=process
Environment="HOME=$SD_HOME"
Environment="PATH=$SD_PATH"
\${SD_DOCKER_HOST:+Environment="DOCKER_HOST=$SD_DOCKER_HOST"}
ExecStart="$SD_BIN_PATH" --state-dir "$SD_STATE_DIR" --listen-uds "$SD_SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$SD_TOKEN_FILE"${insecureFlag}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable agent-studio-daemon.service
  systemctl --user restart agent-studio-daemon.service
  if [ "$PERSIST_MODE" = "systemd-user-no-linger" ]; then
    echo "WARNING: systemd user lingering is NOT enabled for $SSH_USER; run 'sudo loginctl enable-linger $SSH_USER' or the daemon will stop when you log out or reboot (#71)." >&2
  fi
else
  echo "WARNING: systemd unavailable; daemon started with nohup and will NOT automatically survive host reboot or KillUserProcesses logout (#71)." >&2
  stop_old_daemon
  rm -f "$SOCK_PATH"
  nohup "$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE"${insecureFlag} >"$STATE_DIR/daemon.log" 2>&1 </dev/null &
  echo $! > "$PIDFILE"
fi

for _ in {1..40}; do [ -S "$SOCK_PATH" ] && break; sleep 0.1; done
[ -S "$SOCK_PATH" ] || fail "Local daemon socket did not appear; check $LOG_HINT"
"$BIN_PATH" connect-uds --socket "$SOCK_PATH" </dev/null >/dev/null 2>&1 || fail "Local daemon socket is not responding; check $LOG_HINT"
trap - ERR
# A live UDS confirms local startup only. The authenticated Hosts panel has the hub's verdict.
echo "==> Local daemon started for $HOST_NAME; zero-SSH Reverse WebSocket connection NOT confirmed."
echo "Refresh Hosts in central dsh to verify the connection. If offline, check WebSocket access to $WS_URL and logs: $LOG_HINT"
`;
}
