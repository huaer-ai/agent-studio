#!/usr/bin/env bash
# Agent Studio v0.5+ turnkey installer, pure dsh plugin integrator, and real-host / Docker sandbox E2E test runner.
#
# Usage:
#   1) Run directly on the target Linux host (e.g. 10.147.18.30):
#      bash scripts/deploy/install-and-test.sh --local [--install-dsh-profile] [--ssh-alias ALIAS] [--skip-docker] [--skip-ci]
#
#   2) Push clean git tree and execute remotely over SSH from another host:
#      bash scripts/deploy/install-and-test.sh --remote ubuntu@10.147.18.30 [--remote-dir ~/agent-studio] [--install-dsh-profile]
set -euo pipefail

MODE="local"
REMOTE_TARGET=""
REMOTE_DIR="\$HOME/agent-studio"
SSH_ALIAS=""
INSTALL_DSH_PROFILE=0
SKIP_DOCKER=0
SKIP_CI=0
SANDBOX_IMAGE="${SANDBOX_IMAGE:-agent-studio-sandbox:local}"
DSH_PROFILE_NAME="${DSH_PROFILE_NAME:-agent-studio}"

usage() {
  cat <<'EOF'
Usage: scripts/deploy/install-and-test.sh [options]

Modes:
  --local                     Run installation, builds, and verification on this machine (default)
  --remote [user@]host        Sync repo via git archive over SSH and run full deploy+test on target host

Options:
  --remote-dir DIR            Target directory on remote host (default: $HOME/agent-studio)
  --install-dsh-profile       Install zero-fork pure dsh profile (dsh --profile agent-studio)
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
  echo "==> Pushing clean git snapshot of $(git rev-parse --short HEAD) to ${REMOTE_TARGET}:${REMOTE_DIR}"
  REMOTE_DIR_Q="$(printf '%q' "$REMOTE_DIR")"
  if [ "$REMOTE_DIR" = '\$HOME/agent-studio' ]; then
    REMOTE_DIR_EXPR='"$HOME/agent-studio"'
  else
    REMOTE_DIR_EXPR="$REMOTE_DIR_Q"
  fi
  ssh -o BatchMode=yes "$REMOTE_TARGET" "mkdir -p -- ${REMOTE_DIR_EXPR}"
  git archive --format=tar HEAD | ssh -o BatchMode=yes "$REMOTE_TARGET" "tar -xf - -C ${REMOTE_DIR_EXPR}"

  remote_flags="--local --image $(printf '%q' "$SANDBOX_IMAGE")"
  [ "$INSTALL_DSH_PROFILE" -eq 1 ] && remote_flags+=" --install-dsh-profile"
  [ "$SKIP_DOCKER" -eq 1 ] && remote_flags+=" --skip-docker"
  [ "$SKIP_CI" -eq 1 ] && remote_flags+=" --skip-ci"
  [ -n "$SSH_ALIAS" ] && remote_flags+=" --ssh-alias $(printf '%q' "$SSH_ALIAS")"

  echo "==> Running remote deployment & verification on ${REMOTE_TARGET}"
  exec ssh -t "$REMOTE_TARGET" "cd -- ${REMOTE_DIR_EXPR} && bash scripts/deploy/install-and-test.sh ${remote_flags}"
fi

# ---- Mode A: Local deployment & full verification ----
export PATH="${HOME}/.local/go/bin:${HOME}/.npm-global/bin:${HOME}/.local/bin:${PATH}"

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
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || { echo "ERROR: Node 24+ required, found $(node --version)" >&2; exit 2; }
echo "  Arch:   $HOST_ARCH"
echo "  Node:   $(node --version)"
echo "  Python: $(python3 --version 2>&1)"
echo "  Git:    $(git --version)"
if command -v go >/dev/null 2>&1; then
  echo "  Go:     $(go version)"
else
  echo "  Go:     not installed (will require prebuilt daemon/dist/${DAEMON_FILE})"
fi
for cli in dsh claude codex agy opencode; do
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

echo "== [3/6] Verify lockfile integrity and install pinned dsh SDK, SSH packages, backend plugins & dsh-better-sidebar"
bash scripts/ci/setup-deps.sh --verify-only
bash scripts/ci/setup-deps.sh
export AGENT_STUDIO_SDK="${AGENT_STUDIO_SDK:-$REPO/.deps/lib/node_modules/@deepseek-ai/dsh}"

if [ "$INSTALL_DSH_PROFILE" -eq 1 ]; then
  echo "== [3b] Installing pure zero-fork dsh profile '${DSH_PROFILE_NAME}' (N4)"
  DSH_HOME_DIR="${DSH_HOME:-${HOME}/.dsh}"
  PROF_DIR="${DSH_HOME_DIR}/profiles/${DSH_PROFILE_NAME}"
  mkdir -p "${PROF_DIR}/node_modules"
  cat > "${PROF_DIR}/package.json" <<'JSON'
{
  "name": "agent-studio-host-profile",
  "private": true,
  "type": "module",
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    }
  }
}
JSON
  # Prefer the active global `dsh` binary's own SDK packages so Cordis/dsh-sandbox share one module graph;
  # fall back to the pinned `.deps` SDK when `dsh` is not installed globally.
  DSH_BIN="$(command -v dsh 2>/dev/null || true)"
  PROFILE_SDK_ROOT="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const bin = process.argv[1];
    if (!bin) process.exit(0);
    try {
      let dir = path.dirname(fs.realpathSync(bin));
      for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, "node_modules", "@deepseek-ai"))) { console.log(dir); process.exit(0); }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {}
  ' "$DSH_BIN" 2>/dev/null || true)"
  PROFILE_SDK_ROOT="${PROFILE_SDK_ROOT:-${AGENT_STUDIO_SDK}}"
  for dep in @deepseek-ai ws yaml; do
    if [ -e "${PROFILE_SDK_ROOT}/node_modules/${dep}" ]; then
      if [ -L "${PROF_DIR}/node_modules/${dep}" ] || [ ! -e "${PROF_DIR}/node_modules/${dep}" ]; then
        ln -sfn "${PROFILE_SDK_ROOT}/node_modules/${dep}" "${PROF_DIR}/node_modules/${dep}"
      fi
    fi
  done
  # Copy the plugin inside the profile directory so Node ESM resolves `@deepseek-ai/*`
  # from `${PROF_DIR}/node_modules` and dsh discovers `agent-studio-dsh/client.js`.
  rm -rf "${PROF_DIR}/studio"
  cp -a "${REPO}/packages/dsh-agent-studio" "${PROF_DIR}/studio"
  SIDEBAR_ENTRY="${REPO}/.deps/sidebar/node_modules/dsh-better-sidebar/lib/index.js"
  cat > "${PROF_DIR}/cordis.patch.yml" <<YAML
# Pure Agent Studio v0.5+ overlay profile (0 lines modifying dsh core, N4).
- id: connection
  inject: [webStartup, webServer]
- insert:
    - id: agent-studio
      name: "./studio/plugin.mjs"
      config:
        root: "${HOME}/.agent-studio/state"
        modules: "${REPO}/.deps/ssh/node_modules"
        daemonDistDir: "${REPO}/daemon/dist"
YAML
  if [ -f "${SIDEBAR_ENTRY}" ]; then
    cat >> "${PROF_DIR}/cordis.patch.yml" <<YAML
    - id: better-sidebar
      name: "${SIDEBAR_ENTRY}"
      config: {}
YAML
  fi
  echo "  Installed dsh profile at: ${PROF_DIR}"
  echo "  Linked SDK packages from: ${PROFILE_SDK_ROOT}"
  if command -v dsh >/dev/null 2>&1; then
    echo "  Launch command: dsh --profile ${DSH_PROFILE_NAME}"
  else
    echo "  Launch command: node \"${AGENT_STUDIO_SDK}/lib/bin.js\" --profile ${DSH_PROFILE_NAME}"
  fi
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
REPORT_FILE="${TMPDIR:-/tmp}/agent-studio-real-host-report.json"
if [ -n "$SSH_ALIAS" ]; then
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    node scripts/real-host-check.mjs --alias "$SSH_ALIAS" --iterations 5 --json "$REPORT_FILE"
else
  SSHD_BIN="$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)"
  if [ -x "$SSHD_BIN" ]; then
    trap 'bash scripts/ci/ssh-host-fixture.sh stop >/dev/null 2>&1 || true' EXIT
    bash scripts/ci/ssh-host-fixture.sh start 2 >/dev/null
    FIXTURE_BIN="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).bin')"
    FIXTURE_ALIAS="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).hosts[0].alias')"
    FIXTURE_WS="$(node -p 'JSON.parse(require("node:fs").readFileSync(".fixtures/ssh/fixture.json","utf8")).hosts[0].workspace')"
    FIXTURE_HELPER="$(dirname "$FIXTURE_WS")/helper"
    FIXTURE_BASE="$(mktemp -d "${TMPDIR:-/tmp}/agent-studio-check-base.XXXXXX")"
    trap 'rm -rf "$FIXTURE_BASE"; bash scripts/ci/ssh-host-fixture.sh stop >/dev/null 2>&1 || true' EXIT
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
