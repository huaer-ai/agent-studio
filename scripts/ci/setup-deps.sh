#!/usr/bin/env bash
# Install the dsh SDK version pinned in scripts/ci/deps.lock.json into
# .deps/ (npm global layout, matching a developer's `npm install -g`).
# Skipped when AGENT_STUDIO_SDK already points at an install.
set -euo pipefail
cd "$(dirname "$0")/../.."
lock=scripts/ci/deps.lock.json
sdk_version=$(node -p "require('./$lock').sdk.version")
prefix=$PWD/.deps
installed() { node -p "try{require('$1/package.json').version}catch{''}" 2>/dev/null; }
want=()
if [ -z "${AGENT_STUDIO_SDK:-}" ] && [ "$(installed "$prefix/lib/node_modules/@deepseek-ai/dsh")" != "$sdk_version" ]; then
  want+=("@deepseek-ai/dsh@$sdk_version")
fi
if [ ${#want[@]} -gt 0 ]; then
  echo "Installing ${want[*]} into .deps/"
  npm install -g --prefix "$prefix" --no-audit --no-fund --loglevel=error "${want[@]}"
fi

# Helper: prefer lockfile-verified `npm ci` when a committed lockfile exists in scripts/ci/locks/<name>/package-lock.json (#75).
install_locked_dir() {
  local name="$1" dir="$2" ignore_scripts="$3"
  shift 3
  mkdir -p "$dir"
  [ -f "$dir/package.json" ] || echo "{\"name\":\"agent-studio-${name}-deps\",\"private\":true}" > "$dir/package.json"
  local lock_dir="scripts/ci/locks/${name}"
  if [ -f "${lock_dir}/package.json" ] && [ -f "${lock_dir}/package-lock.json" ]; then
    cp "${lock_dir}/package.json" "${lock_dir}/package-lock.json" "$dir/"
    (cd "$dir" && npm ci --no-audit --no-fund --loglevel=error ${ignore_scripts:+--ignore-scripts})
  else
    (cd "$dir" && npm install --no-audit --no-fund --loglevel=error ${ignore_scripts:+--ignore-scripts} "$@")
  fi
}

# Official SSH backend packages share one dependency tree (one Cordis instance).
# Note: @deepseek-ai/dsh-subprocess-local / node-pty rely on postinstall helpers, so --ignore-scripts
# cannot be forced unconditionally until upstream removes install scripts (#75).
ssh=$prefix/ssh
if [ "$(installed "$ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh")" != "$sdk_version" ]; then
  echo "Installing dsh SSH backend $sdk_version into .deps/ssh/"
  install_locked_dir ssh "$ssh" "" \
    "@deepseek-ai/dsh-ssh@$sdk_version" "@deepseek-ai/dsh-fs-ssh@$sdk_version" \
    "@deepseek-ai/dsh-subprocess-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-policy@$sdk_version" \
    "@deepseek-ai/dsh-session-projection@$sdk_version"
fi

# Session backends that run an agent CLI as a dsh model provider. Their peer dependencies must be the SDK's
# own modules (one Cordis instance), so the scope is linked to the SDK rather than installed again.
claude_plugin_version=0.1.0
codex_plugin_version=0.2.2
plugins=$prefix/plugins
if [ "$(installed "$plugins/node_modules/dsh-plugin-claude")" != "$claude_plugin_version" ] || [ "$(installed "$plugins/node_modules/dsh-plugin-codex-app-server")" != "$codex_plugin_version" ]; then
  echo "Installing the Claude Code and Codex session plugins into .deps/plugins/"
  # Scripts stay off: nothing from these packages runs at install time.
  install_locked_dir plugins "$plugins" "1" --legacy-peer-deps \
    "dsh-plugin-claude@$claude_plugin_version" "dsh-plugin-codex-app-server@$codex_plugin_version"
fi
sdk_scope=${AGENT_STUDIO_SDK:-$prefix/lib/node_modules/@deepseek-ai/dsh}/node_modules/@deepseek-ai
[ -L "$plugins/node_modules/@deepseek-ai" ] || { rm -rf "$plugins/node_modules/@deepseek-ai"; ln -s "$sdk_scope" "$plugins/node_modules/@deepseek-ai"; }


# The community Sidebar (dsh-better-sidebar): optional, only the tests that run it against host workspaces use it.
# Pinned in the lock file, installed with scripts off, and a failed install is a warning, not a failure.
sidebar_version=$(node -p "require('./$lock').sidebar.version")
sidebar=$prefix/sidebar
if [ "$(installed "$sidebar/node_modules/dsh-better-sidebar")" != "$sidebar_version" ]; then
  echo "Installing dsh-better-sidebar $sidebar_version into .deps/sidebar/"
  install_locked_dir sidebar "$sidebar" "1" --save-exact "dsh-better-sidebar@$sidebar_version" \
    || echo "warning: dsh-better-sidebar could not be installed; the Sidebar tests will be skipped" >&2
fi
