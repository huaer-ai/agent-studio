#!/usr/bin/env bash
# Agent Studio v0.5+ turnkey installer, pure dsh plugin integrator, and real-host / Docker sandbox E2E test runner.
#
# Install the central Web profile without running tests or starting services:
#   bash scripts/deploy/install-and-test.sh --install-only
# Developer verification (local or on a dedicated SSH target):
#   bash scripts/deploy/install-and-test.sh --local --install-dsh-profile
#   bash scripts/deploy/install-and-test.sh --remote user@host.example.com --install-dsh-profile
set -euo pipefail

MODE="local"
REMOTE_TARGET=""
REMOTE_DIR='$HOME/agent-studio'
SSH_ALIAS=""
INSTALL_DSH_PROFILE=0
INSTALL_ONLY=0
SKIP_DOCKER=0
SKIP_CI=0
SANDBOX_IMAGE="${SANDBOX_IMAGE:-agent-studio-sandbox:local}"
DSH_PROFILE_NAME="${DSH_PROFILE_NAME:-agent-studio}"

usage() {
  cat <<'EOF'
Usage: scripts/deploy/install-and-test.sh [options]

Modes:
  --install-only              Install the local Web profile and CLI; no tests, Docker, SSH or service startup
  --local                     Run installation, builds, and verification on this machine (default)
  --remote [user@]host        Sync repo via git archive over SSH and run full deploy+test on target host

Options:
  --remote-dir DIR            Target directory on remote host (default: $HOME/agent-studio)
  --install-dsh-profile       Also install the profile during verification; print pinned launch and CLI commands
  --ssh-alias ALIAS           Run scripts/real-host-check.mjs against this OpenSSH alias
  --image IMAGE               Docker sandbox image tag to build/verify (default: agent-studio-sandbox:local)
  --skip-docker               Skip Docker sandbox image build and real --network none container checks
  --skip-ci                   Skip full scripts/ci/run-offline.sh (still runs Go build + sandbox + real-host checks)
  -h, --help                  Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local"; shift ;;
    --remote) MODE="remote"; REMOTE_TARGET="${2:?missing remote target}"; shift 2 ;;
    --remote-dir) REMOTE_DIR="${2:?missing remote dir}"; shift 2 ;;
    --ssh-alias) SSH_ALIAS="${2:?missing ssh alias}"; shift 2 ;;
    --image) SANDBOX_IMAGE="${2:?missing image}"; shift 2 ;;
    --install-only) INSTALL_ONLY=1; INSTALL_DSH_PROFILE=1; shift ;;
    --install-dsh-profile) INSTALL_DSH_PROFILE=1; shift ;;
    --skip-docker) SKIP_DOCKER=1; shift ;;
    --skip-ci) SKIP_CI=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"

# ---- Mode B: push clean git snapshot over SSH and invoke --local remotely ----
if [ "$MODE" = "remote" ]; then
  if [ "$INSTALL_ONLY" -eq 1 ]; then
    echo 'ERROR: --install-only is local; run it on the central machine without --remote.' >&2
    exit 2
  fi
  if [ -z "$REMOTE_TARGET" ] || [[ "$REMOTE_TARGET" == -* ]] || [[ "$REMOTE_TARGET" =~ [[:space:]] ]]; then
    echo "ERROR: invalid --remote target: ${REMOTE_TARGET}" >&2
    exit 2
  fi
  echo "==> Pushing clean git snapshot of $(git rev-parse --short HEAD) to ${REMOTE_TARGET}:${REMOTE_DIR}"
  REMOTE_DIR_Q="$(printf '%q' "$REMOTE_DIR")"
  if [ "$REMOTE_DIR" = '$HOME/agent-studio' ]; then
    REMOTE_DIR_EXPR='"$HOME/agent-studio"'
  else
    REMOTE_DIR_EXPR="$REMOTE_DIR_Q"
  fi
  ssh -o BatchMode=yes -- "$REMOTE_TARGET" "mkdir -p -- ${REMOTE_DIR_EXPR}"
  git archive --format=tar HEAD | ssh -o BatchMode=yes -- "$REMOTE_TARGET" "cd -- ${REMOTE_DIR_EXPR} && rm -rf packages/dsh-agent-studio packages/agent-studio-extensions packages/agent-studio-assistant daemon/internal daemon/cmd daemon/proto scripts && tar -xf -"

  remote_flags="--local --image $(printf '%q' "$SANDBOX_IMAGE")"
  [ "$INSTALL_DSH_PROFILE" -eq 1 ] && remote_flags+=" --install-dsh-profile"
  [ "$SKIP_DOCKER" -eq 1 ] && remote_flags+=" --skip-docker"
  [ "$SKIP_CI" -eq 1 ] && remote_flags+=" --skip-ci"
  [ -n "$SSH_ALIAS" ] && remote_flags+=" --ssh-alias $(printf '%q' "$SSH_ALIAS")"

  echo "==> Running remote deployment & verification on ${REMOTE_TARGET}"
  exec ssh -t -- "$REMOTE_TARGET" "cd -- ${REMOTE_DIR_EXPR} && bash scripts/deploy/install-and-test.sh ${remote_flags}"
fi

# Both modes install from this checkout; never update a shared dependency cache.
if [ -L .deps ]; then
  echo 'ERROR: .deps is a symlink. Install from a dedicated checkout with its own .deps directory.' >&2
  exit 2
fi
if [ "$INSTALL_ONLY" -eq 0 ]; then
  export PATH="${HOME}/.local/go/bin:${HOME}/.npm-global/bin:${HOME}/.local/bin:${PATH}"
fi
[ "$(uname -s)" = Linux ] || { echo 'ERROR: Linux required' >&2; exit 2; }
# Check before building or installing anything, including the host daemon.
node packages/dsh-agent-studio/cli/check-node.cjs

if [ "$INSTALL_ONLY" -eq 1 ]; then
  # The plugin serves these two binaries to execution hosts. The central machine
  # does not need an installed daemon, a Docker engine or an SSH fixture; accept prebuilt dist binaries when `go` is absent (R3).
  for tool in npm sha256sum; do
    command -v "$tool" >/dev/null || { echo "ERROR: missing $tool; install it before running --install-only" >&2; exit 2; }
  done
  if command -v go >/dev/null 2>&1 && command -v make >/dev/null 2>&1; then
    echo '==> Building Host Daemon downloads for linux/amd64 and linux/arm64'
    make -C daemon build-all
  elif [ -x daemon/dist/agent-studio-daemon-linux-amd64 ] && [ -x daemon/dist/agent-studio-daemon-linux-arm64 ]; then
    echo '==> Using prebuilt Host Daemon downloads in daemon/dist/ (go/make absent on target)'
  else
    echo 'ERROR: missing go/make and prebuilt daemon/dist binaries; install Go or provide daemon/dist/ before running --install-only' >&2
    exit 2
  fi
else
  echo "========================================================================"
  echo " Agent Studio v0.5+ Full Deploy & Verification ($(hostname))"
  echo "========================================================================"

  echo "== [1/6] Preflight environment check"
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    x86_64|amd64) HOST_ARCH="linux/amd64"; DAEMON_FILE="agent-studio-daemon-linux-amd64" ;;
    aarch64|arm64) HOST_ARCH="linux/arm64"; DAEMON_FILE="agent-studio-daemon-linux-arm64" ;;
    *) echo "ERROR: unsupported Linux arch: $ARCH_RAW (supported: x86_64/amd64, aarch64/arm64)" >&2; exit 2 ;;
  esac
  echo "  Arch:   $HOST_ARCH"
  echo "  Node:   $(node --version)"
  echo "  Python: $(python3 --version 2>&1)"
  echo "  Git:    $(git --version)"
  if command -v go >/dev/null 2>&1; then
    echo "  Go:     $(go version)"
  else
    echo "  Go:     not installed (will require prebuilt daemon/dist/${DAEMON_FILE})"
  fi
  for cli in claude codex agy opencode; do
    if command -v "$cli" >/dev/null 2>&1; then
      echo "  CLI:    $cli => $(command -v "$cli")"
    else
      echo "  CLI:    $cli => (not installed)"
    fi
  done

  DOCKER_OK=0
  if [ "$SKIP_DOCKER" -eq 0 ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    DOCKER_OK=1
    echo "  Docker: $(docker info --format '{{.ServerVersion}} ({{.SecurityOptions}})' 2>/dev/null)"
  else
    echo "  Docker: unavailable or skipped (--skip-docker=${SKIP_DOCKER})"
  fi

  echo "== [2/6] Build & install static Go Host Daemon (${DAEMON_FILE})"
  if command -v go >/dev/null 2>&1; then
    make -C daemon test
    make -C daemon verify-static
  fi
  [ -x "daemon/dist/${DAEMON_FILE}" ] || { echo "ERROR: missing daemon/dist/${DAEMON_FILE}; install Go 1.24+ and re-run" >&2; exit 2; }
  install -d -m 0700 "${HOME}/.agent-studio/daemon" "${HOME}/.agent-studio/state"
  install -m 0755 "daemon/dist/${DAEMON_FILE}" "${HOME}/.agent-studio/daemon/agent-studio-daemon"
  LOCAL_SHA="$(sha256sum "daemon/dist/${DAEMON_FILE}" | awk '{print $1}')"
  INSTALLED_SHA="$(sha256sum "${HOME}/.agent-studio/daemon/agent-studio-daemon" | awk '{print $1}')"
  [ "$LOCAL_SHA" = "$INSTALLED_SHA" ] || { echo "ERROR: daemon binary SHA-256 verification failed" >&2; exit 2; }
  echo "  Installed: ${HOME}/.agent-studio/daemon/agent-studio-daemon (sha256=${INSTALLED_SHA})"
fi

echo '==> Installing locked SDK and dependencies'
if [ -n "${AGENT_STUDIO_SDK:-}" ]; then
  # setup-deps links plugin dependencies to this directory; relative links break.
  AGENT_STUDIO_SDK="$(realpath -e -- "$AGENT_STUDIO_SDK")"
fi
DSH_HOME="${DSH_HOME:-$HOME/.dsh}" DSH_PROFILE_NAME="$DSH_PROFILE_NAME" \
  AGENT_STUDIO_CHECK_PROFILE="$INSTALL_DSH_PROFILE" bash scripts/ci/setup-deps.sh
AGENT_STUDIO_SDK="$(realpath -e -- "${AGENT_STUDIO_SDK:-$REPO/.deps/lib/node_modules/@deepseek-ai/dsh}")"
export AGENT_STUDIO_SDK

if [ "$INSTALL_DSH_PROFILE" -eq 1 ]; then
  DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
  DSH_HOME="$DSH_HOME" DSH_PROFILE_NAME="$DSH_PROFILE_NAME" node packages/dsh-agent-studio/cli/install-profile.mjs
  if [ -z "${AGENT_STUDIO_DOCUMENTS_DIR:-}" ]; then
    documents=$(xdg-user-dir DOCUMENTS 2>/dev/null || true)
    if [[ "$documents" != /* || "$documents" == "$HOME" ]]; then
      echo 'No XDG Documents folder: dsh may warn on first launch. Choose a folder in the UI or set AGENT_STUDIO_DOCUMENTS_DIR to an absolute local path when installing.' >&2
    fi
  fi
  printf 'Launch command: DSH_HOME=%q node %q --profile %q --host 127.0.0.1 --port 3081 --no-open\n' \
    "$DSH_HOME" "$AGENT_STUDIO_SDK/lib/bin.js" "$DSH_PROFILE_NAME"
  printf 'CLI (another Bash terminal, after startup):\n  export PATH=%q:"$PATH"\n  export AGENT_STUDIO_ROOT=%q\n  agent-studio status\n' \
    "$DSH_HOME/profiles/$DSH_PROFILE_NAME/bin" "$HOME/.agent-studio/state"
fi
if [ "$INSTALL_ONLY" -eq 1 ]; then
  echo 'Installed only. No services started.'
  if [ -f docs/13-getting-started.md ]; then echo 'See docs/13-getting-started.md for first login.'; fi
  exit 0
fi

echo "== [4/6] Docker --network none sandbox image & Go Host Daemon Egress Gateway E2E"
if [ "$DOCKER_OK" -eq 1 ]; then
  echo "  Building sandbox image ${SANDBOX_IMAGE} from daemon/sandbox/Dockerfile..."
  DOCKER_BUILDKIT=1 docker build -t "${SANDBOX_IMAGE}" -f daemon/sandbox/Dockerfile daemon
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    node daemon/sandbox/verify-docker-sandbox.mjs --image "${SANDBOX_IMAGE}"
else
  echo "  Running Go Host Daemon + UDS Egress Gateway + CLI probes in --no-docker mode..."
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    node daemon/sandbox/verify-docker-sandbox.mjs --no-docker
fi

echo "== [4b] Zero-SSH / Zero-Node Reverse WebSocket E2E (Q12)"
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
  node daemon/sandbox/verify-zero-ssh.mjs

echo "== [5/6] Real OpenSSH end-to-end host check (optional SSH fallback)"
REPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-studio-report.XXXXXX")"
chmod 700 "$REPORT_DIR"
REPORT_FILE="${REPORT_DIR}/real-host-report.json"
FIXTURE_BASE=""
FIXTURE_STARTED=0
cleanup_verify() {
  [ -n "$FIXTURE_BASE" ] && rm -rf -- "$FIXTURE_BASE"
  [ -n "$REPORT_DIR" ] && rm -rf -- "$REPORT_DIR"
  if [ "$FIXTURE_STARTED" -eq 1 ]; then
    bash scripts/ci/ssh-host-fixture.sh stop >/dev/null 2>&1 || true
  fi
}
trap cleanup_verify EXIT
if [ -n "$SSH_ALIAS" ]; then
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    node scripts/real-host-check.mjs --alias "$SSH_ALIAS" --iterations 5 --json "$REPORT_FILE"
else
  SSHD_BIN="$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)"
  if [ -x "$SSHD_BIN" ]; then
    FIXTURE_STARTED=1
    bash scripts/ci/ssh-host-fixture.sh start 2 >/dev/null
    FIXTURE_BIN="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).bin')"
    FIXTURE_ALIAS="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).hosts[0].alias')"
    FIXTURE_WS="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).hosts[0].workspace')"
    FIXTURE_HELPER="$(dirname "$FIXTURE_WS")/helper"
    FIXTURE_BASE="$(mktemp -d "${TMPDIR:-/tmp}/agent-studio-check-base.XXXXXX")"
    PATH="${FIXTURE_BIN}:${PATH}" \
      env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
      NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
      node scripts/real-host-check.mjs --alias "$FIXTURE_ALIAS" --node "$(command -v node)" --base-dir "$FIXTURE_BASE" --install-root "$FIXTURE_HELPER" --iterations 3 --json "$REPORT_FILE"
  else
    echo "  Skipping OpenSSH fallback fixture (sshd not installed; primary zero-SSH transport already verified in [4b])"
  fi
fi

if [ "$SKIP_CI" -eq 0 ]; then
  echo "== [6/6] Full offline & OpenSSH CI suite (scripts/ci/run-offline.sh)"
  bash scripts/ci/run-offline.sh
else
  echo "== [6/6] Skipped full CI (--skip-ci); running core daemon-rpc + step3 control-plane tests"
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    node --test --test-concurrency=1 scripts/dev/daemon-rpc.test.mjs scripts/dev/step3-control-plane.test.mjs
fi

echo "========================================================================"
echo " PASS: Agent Studio v0.5+ deploy & verification completed successfully!"
echo "========================================================================"
