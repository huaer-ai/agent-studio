#!/usr/bin/env bash
# Turnkey deployment of Agent Studio to a remote central dsh server via optional
# local SOCKS5/HTTP proxy and/or SSH jump host.
#
# Usage:
#   bash scripts/deploy/deploy-via-jump.sh --target ubuntu@central.example.com --port 3091
#   bash scripts/deploy/deploy-via-jump.sh --proxy 127.0.0.1:1080 --jump ubuntu@bastion.example.com --target ubuntu@central.example.com
set -euo pipefail

PROXY_ADDR="${PROXY_ADDR:-}"
USE_PROXY=0
if [ -n "$PROXY_ADDR" ]; then USE_PROXY=1; fi
JUMP_SPEC="${JUMP_SPEC:-}"
TARGET_SPEC="${TARGET_SPEC:-}"
REMOTE_DIR="${REMOTE_DIR:-\$HOME/agent-studio}"
DSH_PORT="${DSH_PORT:-3091}"
DSH_BIND="${DSH_BIND:-127.0.0.1}"
DSH_PROFILE_NAME="${DSH_PROFILE_NAME:-agent-studio}"
SSH_IDENTITY=""

usage() {
  cat <<'EOF'
Usage: bash scripts/deploy/deploy-via-jump.sh --target [user@]host[:port] [options]

Options:
  --target [user@]host[:port]   Target central dsh host (required; or set TARGET_SPEC)
  --jump [user@]host[:port]     Optional jump / bastion host (or set JUMP_SPEC; "" to disable)
  --proxy host:port             Optional local SOCKS5 / HTTP CONNECT proxy (or set PROXY_ADDR)
  --no-proxy                    Connect directly to jump/target without local proxy (default)
  --port PORT                   Central dsh web port on target (default: 3091)
  --bind ADDR                   Central dsh listen address on target (default: 127.0.0.1)
  --remote-dir DIR              Checkout directory on target (default: $HOME/agent-studio)
  --profile NAME                DSH profile name on target (default: agent-studio)
  -i, --identity FILE           Optional SSH private key path
  -h, --help                    Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET_SPEC="${2:?missing target}"; shift 2 ;;
    --jump) JUMP_SPEC="${2:-}"; shift 2 ;;
    --proxy) PROXY_ADDR="${2:?missing proxy}"; USE_PROXY=1; shift 2 ;;
    --no-proxy) USE_PROXY=0; shift ;;
    --port) DSH_PORT="${2:?missing port}"; shift 2 ;;
    --bind) DSH_BIND="${2:?missing bind}"; shift 2 ;;
    --remote-dir) REMOTE_DIR="${2:?missing remote dir}"; shift 2 ;;
    --profile) DSH_PROFILE_NAME="${2:?missing profile}"; shift 2 ;;
    -i|--identity) SSH_IDENTITY="${2:?missing identity file}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$TARGET_SPEC" ]; then
  echo "ERROR: --target (or TARGET_SPEC env var) is required." >&2
  usage >&2
  exit 2
fi
if [ "$DSH_BIND" = "0.0.0.0" ] || [ "$DSH_BIND" = "::" ]; then
  echo "WARNING: Binding central dsh directly to ${DSH_BIND}:${DSH_PORT} exposes plaintext HTTP; prefer --bind 127.0.0.1 behind HTTPS reverse proxy." >&2
fi

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"

parse_endpoint() {
  local spec="$1" user="" rest="$1" host="" port="22"
  if [[ "$spec" == *@* ]]; then
    user="${spec%%@*}"
    rest="${spec#*@}"
  fi
  if [[ "$rest" == *:* ]]; then
    host="${rest%%:*}"
    port="${rest##*:}"
  else
    host="$rest"
  fi
  printf '%s\n%s\n%s\n' "$user" "$host" "$port"
}

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/as-jump-deploy.XXXXXX")"
chmod 700 "$TMP_WORK"
cleanup() { rm -rf -- "$TMP_WORK"; }
trap cleanup EXIT

# Universal Python 3 SOCKS5 + HTTP CONNECT dialer (zero dependency on BSD vs GNU netcat flags).
DIALER="$TMP_WORK/proxy_dial.py"
cat >"$DIALER" <<'PY'
import os, select, socket, struct, sys

def dial_proxy(proxy_spec, target_host, target_port):
    phost, pport = proxy_spec.rsplit(":", 1)
    pport = int(pport)
    tport = int(target_port)
    # 1) Try SOCKS5 first (standard for ssh -D 1080 / Clash / Sing-box / v2ray local 1080)
    s = socket.create_connection((phost, pport), timeout=12)
    try:
        s.sendall(b"\x05\x01\x00")
        hdr = s.recv(2)
        if len(hdr) == 2 and hdr[0] == 5 and hdr[1] == 0:
            try:
                ip_bytes = socket.inet_aton(target_host)
                req = b"\x05\x01\x00\x01" + ip_bytes + struct.pack("!H", tport)
            except OSError:
                enc = target_host.encode("idna")
                req = b"\x05\x01\x00\x03" + bytes([len(enc)]) + enc + struct.pack("!H", tport)
            s.sendall(req)
            rep = s.recv(4)
            if len(rep) < 4 or rep[1] != 0:
                raise RuntimeError(f"SOCKS5 connect rejected: {rep!r}")
            atyp = rep[3]
            if atyp == 1:
                s.recv(6)
            elif atyp == 3:
                ln = s.recv(1)[0]
                s.recv(ln + 2)
            elif atyp == 4:
                s.recv(18)
            s.settimeout(None)
            return s
    except Exception:
        pass
    s.close()
    # 2) Fallback to HTTP CONNECT
    s = socket.create_connection((phost, pport), timeout=12)
    s.sendall(f"CONNECT {target_host}:{tport} HTTP/1.1\r\nHost: {target_host}:{tport}\r\n\r\n".encode())
    buf = b""
    while b"\r\n\r\n" not in buf and len(buf) < 8192:
        chunk = s.recv(1024)
        if not chunk:
            break
        buf += chunk
    first = buf.split(b"\r\n", 1)[0].decode("latin1", "replace")
    if " 200 " not in first:
        raise RuntimeError(f"Proxy CONNECT failed: {first}")
    s.settimeout(None)
    return s

sock = dial_proxy(sys.argv[1], sys.argv[2], sys.argv[3])
fd_in, fd_out, fd_sock = sys.stdin.fileno(), sys.stdout.fileno(), sock.fileno()
while True:
    r, _, _ = select.select([fd_in, fd_sock], [], [])
    if fd_in in r:
        data = os.read(fd_in, 32768)
        if not data:
            try: sock.shutdown(socket.SHUT_WR)
            except OSError: pass
            break
        sock.sendall(data)
    if fd_sock in r:
        data = sock.recv(32768)
        if not data:
            break
        os.write(fd_out, data)
PY

mapfile -t T_PARTS < <(parse_endpoint "$TARGET_SPEC")
T_USER="${T_PARTS[0]}"; T_HOST="${T_PARTS[1]}"; T_PORT="${T_PARTS[2]}"

SSH_CFG="$TMP_WORK/ssh_config"
{
  if [ -f "$HOME/.ssh/config" ]; then
    printf 'Include %s/.ssh/config\n\n' "$HOME"
  fi
  if [ -n "$JUMP_SPEC" ]; then
    mapfile -t J_PARTS < <(parse_endpoint "$JUMP_SPEC")
    J_USER="${J_PARTS[0]}"; J_HOST="${J_PARTS[1]}"; J_PORT="${J_PARTS[2]}"
    printf 'Host studio-deploy-jump\n  HostName %s\n  Port %s\n' "$J_HOST" "$J_PORT"
    [ -n "$J_USER" ] && printf '  User %s\n' "$J_USER"
    [ -n "$SSH_IDENTITY" ] && printf '  IdentityFile %s\n' "$SSH_IDENTITY"
    if [ "$USE_PROXY" -eq 1 ]; then
      printf '  ProxyCommand python3 "%s" "%s" "%%h" "%%p"\n' "$DIALER" "$PROXY_ADDR"
    fi
    printf '  StrictHostKeyChecking accept-new\n  ConnectTimeout 15\n\n'
  fi
  printf 'Host studio-deploy-target\n  HostName %s\n  Port %s\n' "$T_HOST" "$T_PORT"
  [ -n "$T_USER" ] && printf '  User %s\n' "$T_USER"
  [ -n "$SSH_IDENTITY" ] && printf '  IdentityFile %s\n' "$SSH_IDENTITY"
  if [ -n "$JUMP_SPEC" ]; then
    printf '  ProxyJump studio-deploy-jump\n'
  elif [ "$USE_PROXY" -eq 1 ]; then
    printf '  ProxyCommand python3 "%s" "%s" "%%h" "%%p"\n' "$DIALER" "$PROXY_ADDR"
  fi
  printf '  StrictHostKeyChecking accept-new\n  ConnectTimeout 15\n'
} >"$SSH_CFG"
chmod 600 "$SSH_CFG"

echo "==> [1/4] Packaging Agent Studio release snapshot (HEAD + static Go daemon binaries)..."
BUNDLE_TAR="$TMP_WORK/agent-studio-bundle.tar.gz"
STAGE_DIR="$TMP_WORK/stage"
mkdir -p "$STAGE_DIR"
if command -v go >/dev/null 2>&1; then
  echo "  Pre-building static linux/amd64 & linux/arm64 Host Daemon binaries locally..."
  make -C daemon build-all >/dev/null
fi
git archive --format=tar HEAD | tar -xf - -C "$STAGE_DIR"
if [ -d daemon/dist ]; then
  mkdir -p "$STAGE_DIR/daemon/dist"
  cp -a daemon/dist/. "$STAGE_DIR/daemon/dist/"
fi
tar -czf "$BUNDLE_TAR" -C "$STAGE_DIR" .

echo "==> [2/4] Testing tunnel ($( [ "$USE_PROXY" -eq 1 ] && echo "proxy ${PROXY_ADDR} -> " || true )${JUMP_SPEC:+jump ${JUMP_SPEC} -> }${TARGET_SPEC})..."
ssh -F "$SSH_CFG" studio-deploy-target "echo '  Connected to:' \$(hostname) \$(uname -m)"

echo "==> [3/4] Uploading snapshot to ${TARGET_SPEC}:${REMOTE_DIR}..."
REMOTE_DIR_EXPR="$REMOTE_DIR"
if [ "$REMOTE_DIR" != '$HOME/agent-studio' ]; then
  REMOTE_DIR_EXPR="$(printf '%q' "$REMOTE_DIR")"
fi
ssh -F "$SSH_CFG" studio-deploy-target "mkdir -p ${REMOTE_DIR_EXPR}"
cat "$BUNDLE_TAR" | ssh -F "$SSH_CFG" studio-deploy-target "set -euo pipefail; cd ${REMOTE_DIR_EXPR}; STAGE=\$(mktemp -d .deploy-stage.XXXXXX); trap 'rm -rf \"\$STAGE\"' EXIT; tar -xzf - -C \"\$STAGE\"; for pkg in dsh-agent-studio agent-studio-extensions agent-studio-assistant; do if [ -d \"\$STAGE/packages/\$pkg\" ]; then mkdir -p packages; rm -rf \"packages/\${pkg}.prev\"; [ -e \"packages/\$pkg\" ] && mv \"packages/\$pkg\" \"packages/\${pkg}.prev\"; mv \"\$STAGE/packages/\$pkg\" \"packages/\$pkg\"; rm -rf \"packages/\${pkg}.prev\"; fi; done; rm -rf \"\$STAGE/packages\"; cp -a \"\$STAGE/.\" ."

echo "==> [4/4] Updating Agent Studio DSH profile & restarting :${DSH_PORT} on ${TARGET_SPEC}..."
ssh -F "$SSH_CFG" studio-deploy-target "DSH_PORT=$(printf '%q' "$DSH_PORT") DSH_BIND=$(printf '%q' "$DSH_BIND") DSH_PROFILE_NAME=$(printf '%q' "$DSH_PROFILE_NAME") REMOTE_DIR_RAW=$(printf '%q' "$REMOTE_DIR") bash -s" <<'REMOTE_SH'
set -euo pipefail
# Prefer NVM Node v26/v24 (required by pinned dsh), local Go, and ~/.local/bin in non-interactive SSH PATH.
NVM_NODE_DIR="$(ls -1d "$HOME"/.nvm/versions/node/v26.*/bin "$HOME"/.nvm/versions/node/v24.*/bin "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V -r | head -n 1 || true)"
export PATH="${NVM_NODE_DIR:+${NVM_NODE_DIR}:}$HOME/.local/bin:$HOME/bin:/usr/local/go/bin:/usr/local/bin:$PATH"
if [ "$REMOTE_DIR_RAW" = '$HOME/agent-studio' ]; then
  APP_DIR="$HOME/agent-studio"
else
  APP_DIR="$REMOTE_DIR_RAW"
fi
cd "$APP_DIR"

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
STATE_DIR="$HOME/.agent-studio/state"

# 1) Build Go daemon binaries if Go is available on target and dist binaries are missing
if command -v go >/dev/null 2>&1; then
  make -C daemon build-all >/dev/null
fi
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) DAEMON_BIN="daemon/dist/agent-studio-daemon-linux-amd64" ;;
  aarch64|arm64) DAEMON_BIN="daemon/dist/agent-studio-daemon-linux-arm64" ;;
  *) echo "Unsupported arch: $ARCH_RAW" >&2; exit 2 ;;
esac
if [ -x "$DAEMON_BIN" ]; then
  install -d -m 0700 "$HOME/.agent-studio/daemon" "$STATE_DIR"
  install -m 0755 "$DAEMON_BIN" "$HOME/.agent-studio/daemon/agent-studio-daemon"
fi

# 2) Atomic VACUUM INTO hot backup of SQLite state DB (bindings.sqlite / studio.db) before stopping (N2)
for dbfile in "$STATE_DIR/bindings.sqlite" "$STATE_DIR/studio.db"; do
  if [ -f "$dbfile" ]; then
    bak="${dbfile}.bak.$(date +%Y%m%d-%H%M%S)"
    node --input-type=module -e '
      import { chmodSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      const [src, dst] = process.argv.slice(1);
      const db = new DatabaseSync(src);
      try {
        db.exec("PRAGMA busy_timeout=5000");
        db.prepare("VACUUM INTO ?").run(dst);
      } finally {
        db.close();
      }
      chmodSync(dst, 0o600);
    ' "$dbfile" "$bak"
    ls -1t "${dbfile}".bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f
  fi
done

# 3) Detect how :$DSH_PORT is managed (active process OR enabled systemd user unit)
SYSTEMD_SCOPE=""
SYSTEMD_UNIT=""
# Drain full stdin inside awk (no early `exit`) so `ss` never dies with SIGPIPE (141) under `set -euo pipefail` (R3).
EXISTING_PID="$(ss -tlnp 2>/dev/null | awk -v p=":${DSH_PORT}" '$4 ~ p"$" && !found { match($0, /pid=([0-9]+)/, m); if (m[1]) { found=m[1] } } END { if (found) print found }')"
if [ -z "$EXISTING_PID" ] && command -v lsof >/dev/null 2>&1; then
  EXISTING_PID="$(lsof -tiTCP:"${DSH_PORT}" -sTCP:LISTEN 2>/dev/null | awk 'NR==1 { first=$0 } END { if (first) print first }')"
fi

PATCH_FILE="$DSH_HOME/profiles/$DSH_PROFILE_NAME/cordis.patch.yml"
DOCS_DIR=""
CUSTOM_OVERLAY_JSON="[]"
if [ -f "$PATCH_FILE" ]; then
  DOCS_DIR="$(node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(process.argv[1], "utf8");
    const m = raw.match(/"documentsDirectory"\s*:\s*"([^"]+)"/);
    if (m) process.stdout.write(m[1]);
  ' "$PATCH_FILE" 2>/dev/null || true)"
  CUSTOM_OVERLAY_JSON="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { createRequire } from "node:module";
    const req = createRequire(process.argv[2]);
    const yaml = req("yaml");
    const items = yaml.parse(readFileSync(process.argv[1], "utf8"));
    const managed = new Set(["connection", "workspace-controller", "ui-cua", "cua-runtime"]);
    const dedup = new Map();
    if (Array.isArray(items)) {
      for (const it of items) {
        if (!it || typeof it !== "object" || ("insert" in it) || managed.has(it.id)) continue;
        const key = typeof it.id === "string" && it.id ? `id:${it.id}` : `json:${JSON.stringify(it)}`;
        dedup.set(key, it);
      }
    }
    process.stdout.write(JSON.stringify([...dedup.values()]));
  ' "$PATCH_FILE" "$DSH_HOME/profiles/$DSH_PROFILE_NAME/package.json" 2>/dev/null || echo '[]')"
fi

if [ -n "$EXISTING_PID" ]; then
  CGROUP="$(cat "/proc/$EXISTING_PID/cgroup" 2>/dev/null || true)"
  if [[ "$CGROUP" =~ /user\.slice/.*/([^/]+\.service)$ ]]; then
    SYSTEMD_SCOPE="user"; SYSTEMD_UNIT="${BASH_REMATCH[1]}"
  elif [[ "$CGROUP" =~ /system\.slice/([^/]+\.service)$ ]]; then
    SYSTEMD_SCOPE="system"; SYSTEMD_UNIT="${BASH_REMATCH[1]}"
  fi
  echo "  Stopping active DSH process on :${DSH_PORT} (pid=${EXISTING_PID}${SYSTEMD_UNIT:+, unit=${SYSTEMD_SCOPE}:${SYSTEMD_UNIT}})..."
  if [ "$SYSTEMD_SCOPE" = "user" ]; then
    systemctl --user stop "$SYSTEMD_UNIT"
  elif [ "$SYSTEMD_SCOPE" = "system" ]; then
    sudo -n systemctl stop "$SYSTEMD_UNIT" || kill "$EXISTING_PID"
  else
    kill "$EXISTING_PID" 2>/dev/null || true
  fi
  for _ in $(seq 1 40); do
    kill -0 "$EXISTING_PID" 2>/dev/null || break
    sleep 0.25
  done
  if kill -0 "$EXISTING_PID" 2>/dev/null; then
    echo "  Process pid=${EXISTING_PID} did not exit after 10s; escalating to SIGKILL..."
    kill -9 "$EXISTING_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$EXISTING_PID" 2>/dev/null || break
      sleep 0.25
    done
    if kill -0 "$EXISTING_PID" 2>/dev/null; then
      echo "ERROR: old DSH process pid=${EXISTING_PID} still alive on :${DSH_PORT}" >&2
      exit 1
    fi
  fi
else
  # Even if already stopped, discover matching systemd user unit for --port $DSH_PORT
  for unit_file in "$HOME"/.config/systemd/user/*.service; do
    [ -f "$unit_file" ] || continue
    if grep -q -- "--port[= ]${DSH_PORT}" "$unit_file" && grep -q -- "--profile[= ]${DSH_PROFILE_NAME}" "$unit_file"; then
      SYSTEMD_SCOPE="user"
      SYSTEMD_UNIT="$(basename "$unit_file")"
      break
    fi
  done
fi

# 4) Install locked SDK/deps & refresh DSH profile studio/ + agent-studio-extensions/ + agent-studio-assistant/
echo "  Installing updated Agent Studio v1.0 profile into $DSH_HOME/profiles/$DSH_PROFILE_NAME (node $(node -v))..."
if [ -n "$DOCS_DIR" ]; then
  AGENT_STUDIO_DOCUMENTS_DIR="$DOCS_DIR" DSH_HOME="$DSH_HOME" DSH_PROFILE_NAME="$DSH_PROFILE_NAME" \
    bash scripts/deploy/install-and-test.sh --install-only
else
  DSH_HOME="$DSH_HOME" DSH_PROFILE_NAME="$DSH_PROFILE_NAME" \
    bash scripts/deploy/install-and-test.sh --install-only
fi
if [ "$CUSTOM_OVERLAY_JSON" != "[]" ] && [ -f "$PATCH_FILE" ]; then
  node --input-type=module -e '
    import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
    import { createRequire } from "node:module";
    const req = createRequire(process.argv[3]);
    const yaml = req("yaml");
    const base = yaml.parse(readFileSync(process.argv[1], "utf8"));
    const extras = JSON.parse(process.argv[2]);
    if (Array.isArray(base) && Array.isArray(extras) && extras.length > 0) {
      const keyOf = it => (it && typeof it === "object" && typeof it.id === "string" && it.id) ? `id:${it.id}` : `json:${JSON.stringify(it)}`;
      const seen = new Set(base.map(keyOf));
      const uniqueExtras = [];
      for (const it of extras) {
        if (!it || typeof it !== "object") continue;
        const key = keyOf(it);
        if (seen.has(key)) continue;
        seen.add(key);
        uniqueExtras.push(it);
      }
      if (uniqueExtras.length > 0) {
        const tmp = `${process.argv[1]}.tmp.${process.pid}`;
        writeFileSync(tmp, JSON.stringify([...base, ...uniqueExtras], null, 2) + "\n", { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, process.argv[1]);
      }
    }
  ' "$PATCH_FILE" "$CUSTOM_OVERLAY_JSON" "$DSH_HOME/profiles/$DSH_PROFILE_NAME/package.json"
  echo "  Preserved custom user overlays in $PATCH_FILE."
fi

# 5) Restart DSH on :$DSH_PORT (and refresh local reverse daemon if running as a user unit)
rm -f "$STATE_DIR/ready.json"
SDK_BIN="$APP_DIR/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
LOG_FILE="$HOME/.agent-studio/dsh-${DSH_PORT}.log"
if [ "$SYSTEMD_SCOPE" = "user" ] && [ -n "$SYSTEMD_UNIT" ]; then
  echo "  Starting user systemd unit $SYSTEMD_UNIT..."
  systemctl --user start "$SYSTEMD_UNIT"
elif [ "$SYSTEMD_SCOPE" = "system" ] && [ -n "$SYSTEMD_UNIT" ]; then
  sudo -n systemctl start "$SYSTEMD_UNIT"
else
  nohup env DSH_HOME="$DSH_HOME" DSH_TELEMETRY_DISABLED=1 \
    node "$SDK_BIN" --profile "$DSH_PROFILE_NAME" --host "$DSH_BIND" --port "$DSH_PORT" --no-open \
    >>"$LOG_FILE" 2>&1 </dev/null &
  echo "  Started DSH pid=$! (log: $LOG_FILE)"
fi

if systemctl --user is-active --quiet agent-studio-daemon.service 2>/dev/null; then
  echo "  Restarting agent-studio-daemon.service with updated binary..."
  systemctl --user restart agent-studio-daemon.service
fi

for _ in $(seq 1 120); do
  if [ -f "$STATE_DIR/ready.json" ]; then
    echo "  Ready: $(cat "$STATE_DIR/ready.json")"
    if [ -f "$STATE_DIR/login.url" ]; then
      chmod 600 "$STATE_DIR/login.url" 2>/dev/null || true
      echo "  Login URL saved (0600, redacted): $STATE_DIR/login.url"
    fi
    exit 0
  fi
  sleep 0.25
done
echo "WARNING: ready.json did not appear within 30s; checking journal/log:" >&2
if [ "$SYSTEMD_SCOPE" = "user" ] && [ -n "$SYSTEMD_UNIT" ]; then
  journalctl --user -u "$SYSTEMD_UNIT" -n 30 --no-pager >&2 || true
else
  tail -n 40 "$LOG_FILE" 2>/dev/null >&2 || true
fi
exit 1
REMOTE_SH

if [ "$DSH_BIND" = "127.0.0.1" ] || [ "$DSH_BIND" = "::1" ]; then
  echo "==> Done! Central dsh bound to loopback ${DSH_BIND}:${DSH_PORT} on ${TARGET_SPEC}."
  echo "    Forward locally via SSH tunnel or open via your HTTPS reverse proxy."
else
  echo "==> Done! Open http://${T_HOST}:${DSH_PORT} (or your HTTPS reverse proxy) and hard-refresh (Cmd+Shift+R / Ctrl+F5)."
fi
