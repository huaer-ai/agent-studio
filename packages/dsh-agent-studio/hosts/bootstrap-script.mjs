// One-liner zero-SSH bootstrap bash template & origin security guards (#38, #41, #71).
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

export function renderBootstrapScript(entry, rawToken) {
  const shaAmd64 = entry.digests[HostArch.amd64] ?? '';
  const shaArm64 = entry.digests[HostArch.arm64] ?? '';
  const insecureFlag = entry.allow_insecure ? ' --allow-insecure' : '';
  return `#!/usr/bin/env bash
set -euo pipefail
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
  curl -fsSL "$ORIGIN/agent-studio/bin/$BIN_NAME?token=$TOKEN" -o "$TMP_BIN"
  GOT_SHA="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
  if [ "$GOT_SHA" != "$EXPECTED_SHA" ]; then
    rm -f "$TMP_BIN"
    echo "SHA-256 mismatch: expected $EXPECTED_SHA got $GOT_SHA" >&2
    exit 1
  fi
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "$BIN_PATH"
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
elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  PERSIST_MODE="systemd-user-no-linger"
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$SSH_USER" >/dev/null 2>&1 || true
    if loginctl show-user "$SSH_USER" -p Linger 2>/dev/null | grep -qi 'Linger=yes'; then
      PERSIST_MODE="systemd-user-linger"
    fi
  fi
fi

jstr() { printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'; }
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
RESP="$(curl -fsSL -X POST "$ORIGIN/agent-studio/register-callback" -H 'content-type: application/json' -d "$PAYLOAD")"
jget() { printf '%s' "$RESP" | sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p"; }
HOST_ID="$(jget host_id)"
HOST_TOKEN="$(jget host_token)"
WS_URL="$(jget ws_url)"
[ -n "$HOST_ID" ] && [ -n "$HOST_TOKEN" ] && [ -n "$WS_URL" ] || { echo "Invalid registration response: $RESP" >&2; exit 1; }

(umask 077; printf '%s\\n' "$HOST_TOKEN" > "$TOKEN_FILE")
chmod 0600 "$TOKEN_FILE"

echo "==> Starting persistent Go Host Daemon (mode=$PERSIST_MODE, Reverse WS -> $WS_URL, UDS: $SOCK_PATH)"
if [ "$PERSIST_MODE" = "systemd-system" ]; then
  cat > /etc/systemd/system/agent-studio-daemon.service <<UNIT
[Unit]
Description=Agent Studio Host Daemon (Reverse WS)
After=network-online.target

[Service]
Environment="PATH=$PATH"
\${DOCKER_HOST:+Environment="DOCKER_HOST=$DOCKER_HOST"}
ExecStart="$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE"${insecureFlag}
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now agent-studio-daemon.service
  systemctl restart agent-studio-daemon.service
elif [ "$PERSIST_MODE" = "systemd-user-linger" ] || [ "$PERSIST_MODE" = "systemd-user-no-linger" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/agent-studio-daemon.service" <<UNIT
[Unit]
Description=Agent Studio Host Daemon (Reverse WS)
After=network-online.target

[Service]
Environment="PATH=$PATH"
\${DOCKER_HOST:+Environment="DOCKER_HOST=$DOCKER_HOST"}
ExecStart="$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE"${insecureFlag}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now agent-studio-daemon.service
  systemctl --user restart agent-studio-daemon.service
  if [ "$PERSIST_MODE" = "systemd-user-no-linger" ]; then
    echo "WARNING: systemd user lingering is NOT enabled for $SSH_USER; run 'sudo loginctl enable-linger $SSH_USER' or the daemon will stop when you log out or reboot (#71)." >&2
  fi
else
  echo "WARNING: systemd unavailable; daemon started with nohup and will NOT automatically survive host reboot or KillUserProcesses logout (#71)." >&2
  if [ -f "$STATE_DIR/daemon.pid" ]; then kill "$(cat "$STATE_DIR/daemon.pid")" >/dev/null 2>&1 || true; rm -f "$STATE_DIR/daemon.pid"; fi
  rm -f "$SOCK_PATH"
  nohup "$BIN_PATH" --state-dir "$STATE_DIR" --listen-uds "$SOCK_PATH" --connect-url "$WS_URL" --host-id "$HOST_ID" --token-file "$TOKEN_FILE"${insecureFlag} >"$STATE_DIR/daemon.log" 2>&1 </dev/null &
  echo $! > "$STATE_DIR/daemon.pid"
fi

for _ in $(seq 1 40); do [ -S "$SOCK_PATH" ] && break; sleep 0.1; done
[ -S "$SOCK_PATH" ] || { echo "Go Host Daemon socket did not appear at $SOCK_PATH" >&2; exit 1; }
echo "==> Done! Host $HOST_NAME ($HOST_ID) started (persistence=$PERSIST_MODE); dialing zero-SSH Reverse WebSocket -> $WS_URL"
`;
}
