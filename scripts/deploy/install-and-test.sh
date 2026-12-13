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
REMOTE_DIR="\$HOME/agent-studio"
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

# Both modes install from this checkout; never update a shared dependency cache.
if [ -L .deps ]; then
  echo 'ERROR: .deps is a symlink. Install from a dedicated checkout with its own .deps directory.' >&2
  exit 2
fi
# setup-deps.sh interpolates the checkout path in a single-quoted JS string.
if [[ "$REPO" == *"'"* || "$REPO" == *'\'* || "$REPO" == *$'\n'* ]]; then
  echo 'ERROR: use a checkout path without apostrophes, backslashes or newlines.' >&2
  exit 2
fi
if [ "$INSTALL_ONLY" -eq 0 ]; then
  export PATH="${HOME}/.local/go/bin:${HOME}/.npm-global/bin:${HOME}/.local/bin:${PATH}"
fi
[ "$(uname -s)" = Linux ] || { echo 'ERROR: Linux required' >&2; exit 2; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || { echo "ERROR: Node 24+ required, found $(node --version)" >&2; exit 2; }

if [ "$INSTALL_ONLY" -eq 1 ]; then
  # The plugin serves these two binaries to execution hosts. The central machine
  # does not need an installed daemon, a Docker engine or an SSH fixture.
  for tool in npm make go sha256sum; do
    command -v "$tool" >/dev/null || { echo "ERROR: missing $tool (see docs/13-getting-started.md)" >&2; exit 2; }
  done
  echo '==> Building Host Daemon downloads for linux/amd64 and linux/arm64'
  make -C daemon build-all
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
bash scripts/ci/setup-deps.sh
AGENT_STUDIO_SDK="$(realpath -e -- "${AGENT_STUDIO_SDK:-$REPO/.deps/lib/node_modules/@deepseek-ai/dsh}")"
export AGENT_STUDIO_SDK

if [ "$INSTALL_DSH_PROFILE" -eq 1 ]; then
  DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
  DSH_HOME="$DSH_HOME" DSH_PROFILE_NAME="$DSH_PROFILE_NAME" node --input-type=module <<'NODE'
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const repo = process.cwd();
const { HOME: home, DSH_HOME: dshHome, DSH_PROFILE_NAME: name, AGENT_STUDIO_SDK: sdk } = process.env;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const manifest = dir => json(join(dir, 'package.json'));
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const lock = json('scripts/ci/deps.lock.json');
const version = lock.sdk.version;
function checkPackage(dir, expected, pin = version) {
  const pkg = manifest(dir);
  if (!pin || pkg.name !== expected || pkg.version !== pin) {
    throw new Error(`Expected ${expected}@${pin}, found ${pkg.name}@${pkg.version} in ${dir}`);
  }
}
// The launcher, bundles and plugin imports must use one SDK tree (#106).
// Read the pin from this checkout; never infer it from a global dsh.
checkPackage(sdk, '@deepseek-ai/dsh');
if (!stat(join(sdk, 'lib/bin.js'))?.isFile()) throw new Error(`Missing dsh launcher in ${sdk}`);
function checkScope(modules, required) {
  const scope = join(modules, '@deepseek-ai');
  const packages = readdirSync(scope).filter(dep => dep.startsWith('dsh-'));
  for (const dep of new Set([...required, ...packages])) checkPackage(join(scope, dep), `@deepseek-ai/${dep}`);
}
checkScope(join(sdk, 'node_modules'), ['dsh-base', 'dsh-web-app', 'dsh-api-workspace-files']);
const modules = join(repo, '.deps/ssh/node_modules');
checkScope(modules, ['dsh-sandbox-ssh']);
const config = { root: resolve(home, '.agent-studio/state'), modules, daemonDistDir: join(repo, 'daemon/dist') };
const insert = [{ id: 'agent-studio', name: './studio/plugin.mjs', config }];
const sidebar = join(repo, '.deps/sidebar/node_modules/dsh-better-sidebar');
if (existsSync(join(sidebar, 'lib/index.js'))) {
  checkPackage(sidebar, lock.sidebar.package, lock.sidebar.version);
  checkScope(join(repo, '.deps/sidebar/node_modules'), ['dsh-client-ui-slots']);
  insert.push({ id: 'better-sidebar', name: join(sidebar, 'lib/index.js'), config: {} });
}
const overlay = [{ id: 'connection', inject: ['webStartup', 'webServer'] }];
// #105: opt in explicitly. Never infer a central project from a remote path.
const documentsDirectory = process.env.AGENT_STUDIO_DOCUMENTS_DIR;
if (documentsDirectory) {
  if (!isAbsolute(documentsDirectory)) throw new Error('AGENT_STUDIO_DOCUMENTS_DIR must be absolute');
  overlay.push({ id: 'workspace-controller', config: { documentsDirectory } });
}
overlay.push({ insert });

if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid DSH_PROFILE_NAME');
if (!isAbsolute(dshHome)) throw new Error('DSH_HOME must be absolute');
const profiles = resolve(dshHome, 'profiles'), dir = join(profiles, name);
const deps = join(dir, 'node_modules'), studio = join(dir, 'studio'), bin = join(dir, 'bin');
const source = join(repo, 'packages/dsh-agent-studio');
if (dir.startsWith(`${source}/`)) throw new Error('DSH_HOME must not place a profile inside the plugin source');
if (manifest(source).name !== 'agent-studio-dsh' || !stat(join(source, 'plugin.mjs'))?.isFile()) {
  throw new Error(`Missing Agent Studio plugin in ${source}`);
}
const pkg = join(dir, 'package.json'), patch = join(dir, 'cordis.patch.yml');
const profile = { name: 'agent-studio-host-profile', private: true, type: 'module',
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } };
// Refuse unmanaged profiles and redirected outputs before replacing anything.
for (const path of [dshHome, profiles, dir, deps, studio, bin, pkg, patch]) {
  if (stat(path)?.isSymbolicLink()) throw new Error(`Refusing profile symlink: ${path}`);
}
if (stat(dir) && (!stat(pkg) || manifest(dir).name !== profile.name)) throw new Error(`Unmanaged profile: ${dir}`);
if (stat(studio) && (realpathSync(studio) !== studio || manifest(studio).name !== 'agent-studio-dsh' ||
    repo === studio || repo.startsWith(`${studio}/`))) throw new Error(`Unsafe plugin directory: ${studio}`);
const cli = join(bin, 'agent-studio'), entry = '../studio/cli/agent-studio.mjs';
if (stat(cli) && (!stat(cli).isSymbolicLink() || readlinkSync(cli) !== entry)) throw new Error(`Unmanaged CLI: ${cli}`);
accessSync(join(source, 'cli/agent-studio.mjs'), constants.X_OK);
const links = ['@deepseek-ai', 'ws', 'yaml'];
for (const dep of links) {
  const file = join(deps, dep);
  if (!existsSync(join(sdk, 'node_modules', dep))) throw new Error(`SDK dependency missing: ${dep}`);
  if (stat(file) && !stat(file).isSymbolicLink()) throw new Error(`Refusing to replace ${file}`);
}
for (const path of [deps, bin, config.root]) mkdirSync(path, { recursive: true, mode: 0o700 });
for (const dep of links) {
  const file = join(deps, dep), target = join(sdk, 'node_modules', dep);
  if (stat(file)) {
    if (existsSync(file) && realpathSync(file) === realpathSync(target)) continue;
    if (realpathSync(deps) !== deps || !stat(file).isSymbolicLink()) throw new Error(`Unsafe dependency link: ${file}`);
    rmSync(file); // The old link, not its SDK.
  }
  symlinkSync(target, file, 'dir');
}
if (stat(studio)) rmSync(studio, { recursive: true });
// A developer's local dependencies would shadow the profile's pinned imports.
cpSync(source, studio, { recursive: true, filter: path => basename(path) !== 'node_modules' });
if (!stat(cli)) symlinkSync(entry, cli);
// JSON is valid YAML, including paths containing quotes and spaces.
writeFileSync(pkg, JSON.stringify(profile, null, 2) + '\n');
writeFileSync(patch, JSON.stringify(overlay, null, 2) + '\n');
console.log(`Installed dsh profile: ${dir}\nLinked SDK: ${sdk} (${version})`);
NODE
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
  echo 'Installed only. No services started. See docs/13-getting-started.md for first login.'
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
