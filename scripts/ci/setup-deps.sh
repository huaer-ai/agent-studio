#!/usr/bin/env bash
# Install the dsh SDK and companion packages pinned in scripts/ci/deps.lock.json + scripts/ci/locks/*/package-lock.json
# into .deps/ via lockfile-verified `npm ci` (#75). Pass --verify-only to verify lockfiles without installing.
set -euo pipefail
cd "$(dirname "$0")/../.."
lock=scripts/ci/deps.lock.json

# Verify all 4 committed lockfiles match deps.lock.json and have 100% SHA-512/SHA-256 registry integrity (#75).
node - "$lock" <<'NODE'
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const depsLock = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const sdkVer = depsLock.sdk?.version;
const sidebarVer = depsLock.sidebar?.version;
if (!sdkVer || !sidebarVer) { console.error('deps.lock.json missing sdk/sidebar version'); process.exit(1); }
const EXPECTED = {
  sdk: { '@deepseek-ai/dsh': sdkVer },
  ssh: {
    '@deepseek-ai/dsh-ssh': sdkVer, '@deepseek-ai/dsh-fs-ssh': sdkVer,
    '@deepseek-ai/dsh-subprocess-ssh': sdkVer, '@deepseek-ai/dsh-sandbox-ssh': sdkVer,
    '@deepseek-ai/dsh-sandbox-policy': sdkVer, '@deepseek-ai/dsh-session-projection': sdkVer,
    '@deepseek-ai/dsh-session-data-persisted': sdkVer,
  },
  plugins: { 'dsh-plugin-claude': '0.1.0', 'dsh-plugin-codex-app-server': '0.2.4' },
  sidebar: { 'dsh-better-sidebar': sidebarVer },
};
const INT_RE = /^sha(?:512|256)-[A-Za-z0-9+/]+=*$/;
let count = 0;
for (const [name, deps] of Object.entries(EXPECTED)) {
  const dir = join('scripts/ci/locks', name);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const lf = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  if ((lf.lockfileVersion ?? 0) < 3) { console.error(`${name}: lockfileVersion < 3`); process.exit(1); }
  for (const [dep, want] of Object.entries(deps)) {
    if (pkg.dependencies?.[dep] !== want || lf.packages?.[`node_modules/${dep}`]?.version !== want) {
      console.error(`${name}: version mismatch for ${dep} (want ${want})`); process.exit(1);
    }
  }
  if (name === 'sdk') {
    for (const nested of ['dsh-web-app', 'dsh-api-workspace-files', 'dsh-host-authentication-token', 'dsh-session-store', 'dsh-session-data-persisted']) {
      if (!lf.packages?.[`node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/${nested}`]) {
        console.error(`sdk: lockfile must use shallow/global layout (missing nested @deepseek-ai/${nested})`);
        process.exit(1);
      }
    }
  }
  for (const [k, v] of Object.entries(lf.packages ?? {})) {
    if (!k || v.link === true) continue;
    count += 1;
    if (k.includes('node_modules/@deepseek-ai/dsh-') && v.version !== sdkVer) {
      console.error(`${name}: mixed dsh versions at ${k}: ${v.version} (want ${sdkVer})`); process.exit(1);
    }
    if (typeof v.integrity !== 'string' || !INT_RE.test(v.integrity)) { console.error(`${name}: missing integrity on ${k}`); process.exit(1); }
    if (typeof v.resolved !== 'string' || !v.resolved.startsWith('https://registry.npmjs.org/')) { console.error(`${name}: unexpected resolved URL on ${k}`); process.exit(1); }
  }
}
console.log(`PASS: verified 4 lockfiles (${count} packages, 100% integrity & registry pinned, sdk=${sdkVer}, sidebar=${sidebarVer})`);
NODE
if [ "${1:-}" = "--verify-only" ]; then
  exit 0
fi

node packages/dsh-agent-studio/cli/check-node.cjs
sdk_version=$(node -p "require('./$lock').sdk.version")
prefix=$PWD/.deps
installed() { node -p 'try { require(process.argv[1]).version } catch { "" }' "$1/package.json"; }

# Helper: enforce lockfile-verified `npm ci` whenever scripts/ci/locks/<name>/package-lock.json is present (#75).
install_locked_dir() {
  local name="$1" dir="$2" ci_flags="$3"
  shift 3
  mkdir -p "$dir"
  local lock_dir="scripts/ci/locks/${name}"
  if [ -f "${lock_dir}/package.json" ] && [ -f "${lock_dir}/package-lock.json" ]; then
    cp "${lock_dir}/package.json" "${lock_dir}/package-lock.json" "$dir/"
    # shellcheck disable=SC2086
    (cd "$dir" && npm ci --no-audit --no-fund --loglevel=error ${ci_flags})
  else
    [ -f "$dir/package.json" ] || echo "{\"name\":\"agent-studio-${name}-deps\",\"private\":true}" > "$dir/package.json"
    # shellcheck disable=SC2086
    (cd "$dir" && npm install --no-audit --no-fund --loglevel=error ${ci_flags} "$@")
  fi
}

# Note: @deepseek-ai/dsh and @deepseek-ai/dsh-*-ssh depend on @deepseek-ai/dsh-subprocess-local, koffi, and node-pty
# whose postinstall hooks prepare native helpers, so --ignore-scripts stays off for sdk/ssh while npm ci enforces
# exact lockfile integrity (#75). The sdk tree uses --install-strategy=shallow to match npm global layout
# (.deps/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/*).
if [ -z "${AGENT_STUDIO_SDK:-}" ] && {
  [ "$(installed "$prefix/lib/node_modules/@deepseek-ai/dsh")" != "$sdk_version" ] \
    || [ ! -d "$prefix/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-app" ] \
    || [ ! -d "$prefix/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-workspace-files" ];
}; then
  echo "Installing @deepseek-ai/dsh@$sdk_version into .deps/lib/ via lockfile npm ci (--install-strategy=shallow)"
  install_locked_dir sdk "$prefix/lib" "--install-strategy=shallow" "@deepseek-ai/dsh@$sdk_version"
  if [ -x "$prefix/lib/node_modules/.bin/dsh" ]; then
    mkdir -p "$prefix/bin"
    ln -sf ../lib/node_modules/.bin/dsh "$prefix/bin/dsh"
  fi
fi

# An explicit SDK is allowed, but it must match the release tested here. Also
# validate a restored CI cache before linking any plugins into the runtime.
sdk_root=$(node --input-type=module - "${AGENT_STUDIO_SDK:-$prefix/lib/node_modules/@deepseek-ai/dsh}" "$sdk_version" <<'NODE'
import { checkedSdk } from './packages/dsh-agent-studio/cli/install-profile.mjs';
console.log(checkedSdk(process.argv[2], process.argv[3]));
NODE
)

# Official SSH backend packages share one dependency tree (one Cordis instance).
ssh=$prefix/ssh
if [ "$(installed "$ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh")" != "$sdk_version" ] || [ "$(installed "$ssh/node_modules/@deepseek-ai/dsh-session-data-persisted")" != "$sdk_version" ]; then
  echo "Installing dsh SSH backend $sdk_version into .deps/ssh/ via lockfile npm ci"
  install_locked_dir ssh "$ssh" "" \
    "@deepseek-ai/dsh-ssh@$sdk_version" "@deepseek-ai/dsh-fs-ssh@$sdk_version" \
    "@deepseek-ai/dsh-subprocess-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-policy@$sdk_version" \
    "@deepseek-ai/dsh-session-projection@$sdk_version" "@deepseek-ai/dsh-session-data-persisted@$sdk_version"
fi

# The community Sidebar (dsh-better-sidebar): optional, only the tests that run it against host workspaces use it.
# Pinned in the lockfile, installed with scripts off, and a failed install is a warning, not a failure.
sidebar_version=$(node -p "require('./$lock').sidebar.version")
sidebar=$prefix/sidebar
if [ "$(installed "$sidebar/node_modules/dsh-better-sidebar")" != "$sidebar_version" ]; then
  echo "Installing dsh-better-sidebar $sidebar_version into .deps/sidebar/ via lockfile npm ci"
  install_locked_dir sidebar "$sidebar" "--ignore-scripts" "dsh-better-sidebar@$sidebar_version" \
    || echo "warning: dsh-better-sidebar could not be installed; the Sidebar tests will be skipped" >&2
fi

# In deployment mode, validate all profile inputs before changing even a valid old
# plugin link. npm ci itself replaces node_modules, so guard the output before it too.
if [ "${AGENT_STUDIO_CHECK_PROFILE:-0}" = 1 ]; then
  AGENT_STUDIO_SDK="$sdk_root" node packages/dsh-agent-studio/cli/install-profile.mjs --check
fi

# Session backends that run an agent CLI as a dsh model provider. Their peer dependencies must be the SDK's
# own modules (one Cordis instance), so the scope is linked to the SDK rather than installed again.
claude_plugin_version=0.1.0
codex_plugin_version=0.2.4
plugins=$prefix/plugins
if [ -L "$plugins" ] || [ -L "$plugins/node_modules" ]; then
  echo "Refusing a redirected plugin cache: $plugins" >&2
  exit 1
fi
sdk_scope="$sdk_root/node_modules/@deepseek-ai"
plugin_scope="$plugins/node_modules/@deepseek-ai"
if [ -e "$plugin_scope" ] && [ ! -L "$plugin_scope" ]; then
  echo "Refusing to replace a non-link plugin dependency: $plugin_scope" >&2
  exit 1
fi
if [ "$(installed "$plugins/node_modules/dsh-plugin-claude")" != "$claude_plugin_version" ] || [ "$(installed "$plugins/node_modules/dsh-plugin-codex-app-server")" != "$codex_plugin_version" ]; then
  echo "Installing the Claude Code and Codex session plugins into .deps/plugins/ via lockfile npm ci"
  # Scripts stay off: nothing from these packages runs at install time.
  install_locked_dir plugins "$plugins" "--ignore-scripts --legacy-peer-deps" \
    "dsh-plugin-claude@$claude_plugin_version" "dsh-plugin-codex-app-server@$codex_plugin_version"
fi
if [ ! -L "$plugin_scope" ] || [ "$(readlink "$plugin_scope")" != "$sdk_scope" ]; then
  ln -sfn "$sdk_scope" "$plugin_scope"
fi
