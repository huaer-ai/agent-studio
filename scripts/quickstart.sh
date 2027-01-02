#!/usr/bin/env bash
# Single-command local quickstart for Agent Studio (Wave V1).
# Checks prerequisites, installs pinned DSH + Studio plugin if needed, starts the central console,
# waits for /readyz, and prints clear onboarding next steps without ever printing tokens to stdout.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="127.0.0.1"
PORT="3081"
PROFILE="${DSH_PROFILE_NAME:-agent-studio}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
STATE_ROOT="${AGENT_STUDIO_ROOT:-$HOME/.agent-studio/state}"
INSTALL_ONLY=0
SKIP_INSTALL=0

usage() {
  cat <<'EOF'
Usage: bash scripts/quickstart.sh [options]

Options:
  --host <addr>       Listen address (default: 127.0.0.1)
  --port <port>       Listen port (default: 3081)
  --profile <name>    DSH profile name (default: agent-studio)
  --install-only      Install dependencies & daemon binaries without starting the console
  --skip-install      Launch immediately using an existing installation
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --install-only) INSTALL_ONLY=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Invalid port: $PORT" >&2
  exit 2
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd node
require_cmd npm
require_cmd git
require_cmd curl

NODE_VER="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_VER%%.*}"
if (( NODE_MAJOR < 24 || NODE_MAJOR == 25 )); then
  echo "Unsupported Node.js version: v${NODE_VER}. Please install Node.js ^24.22.3 or >=26.13.1." >&2
  exit 1
fi

DSH_BIN="$REPO_ROOT/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
if [[ "$SKIP_INSTALL" -eq 0 && ( ! -f "$DSH_BIN" || ! -d "$DSH_HOME_DIR/profiles/$PROFILE" ) ]]; then
  require_cmd go
  require_cmd make
  echo "[quickstart] First-time setup: installing pinned DSH, Studio plugin & multi-arch Go Host Daemon..."
  DSH_HOME="$DSH_HOME_DIR" DSH_PROFILE_NAME="$PROFILE" AGENT_STUDIO_ROOT="$STATE_ROOT" \
    bash "$REPO_ROOT/scripts/deploy/install-and-test.sh" --install-only
fi

if [[ "$INSTALL_ONLY" -eq 1 ]]; then
  echo "[quickstart] Install complete. Start anytime with:"
  echo "  bash scripts/quickstart.sh --host $HOST --port $PORT --profile $PROFILE"
  exit 0
fi

if [[ ! -f "$DSH_BIN" ]]; then
  echo "DSH binary not found at $DSH_BIN. Run without --skip-install first." >&2
  exit 1
fi

echo "[quickstart] Starting Agent Studio on http://${HOST}:${PORT} (profile: ${PROFILE})..."
DSH_HOME="$DSH_HOME_DIR" AGENT_STUDIO_ROOT="$STATE_ROOT" \
  node "$DSH_BIN" --profile "$PROFILE" --host "$HOST" --port "$PORT" --no-open &
SERVER_PID=$!

cleanup() {
  if kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup INT TERM

PROBE_HOST="$HOST"
if [[ "$PROBE_HOST" == "0.0.0.0" ]]; then
  PROBE_HOST="127.0.0.1"
elif [[ "$PROBE_HOST" == "::" ]]; then
  PROBE_HOST="[::1]"
elif [[ "$PROBE_HOST" == *:* && "$PROBE_HOST" != \[*\] ]]; then
  PROBE_HOST="[${PROBE_HOST}]"
fi

READY=0
for _ in $(seq 1 45); do
  if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    echo "[quickstart] Agent Studio exited prematurely." >&2
    exit 1
  fi
  if curl --noproxy '*' -fsS "http://${PROBE_HOST}:${PORT}/readyz" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 1
done

if [[ "$READY" -eq 1 ]]; then
  cat <<EOF

=====================================================================
  Agent Studio is READY at http://${HOST}:${PORT}
=====================================================================
  1. Open the full owner login URL stored privately in:
       ${STATE_ROOT}/login.url
     (Never paste login.url into chats, issues, or public logs.)
  2. Connect your first Linux host:
       Studio -> Hosts -> Register Host -> One-line Bash onboarding
  3. Pair the Native Android app (optional):
       Studio -> Profiles -> Mobile Pairing QR (or self-hosted APK OTA)
  4. CLI status check (in another terminal):
       export PATH="${DSH_HOME_DIR}/profiles/${PROFILE}/bin:\$PATH"
       export AGENT_STUDIO_ROOT="${STATE_ROOT}"
       agent-studio status

  Press Ctrl+C to stop cleanly.
=====================================================================
EOF
else
  echo "[quickstart] Timed out waiting for http://${HOST}:${PORT}/readyz (process still running, PID ${SERVER_PID})." >&2
fi

wait "$SERVER_PID"
