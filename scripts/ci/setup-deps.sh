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

# Official SSH backend packages share one dependency tree (one Cordis
# instance), so they live in a plain project rather than the global layout.
ssh=$prefix/ssh
if [ "$(installed "$ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh")" != "$sdk_version" ]; then
  echo "Installing dsh SSH backend $sdk_version into .deps/ssh/"
  mkdir -p "$ssh"
  [ -f "$ssh/package.json" ] || echo '{"name":"agent-studio-ssh-deps","private":true,"type":"module"}' > "$ssh/package.json"
  (cd "$ssh" && npm install --no-audit --no-fund --loglevel=error \
    "@deepseek-ai/dsh-ssh@$sdk_version" "@deepseek-ai/dsh-fs-ssh@$sdk_version" \
    "@deepseek-ai/dsh-subprocess-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-ssh@$sdk_version" "@deepseek-ai/dsh-sandbox-policy@$sdk_version" \
    "@deepseek-ai/dsh-session-projection@$sdk_version")
fi

# Session backends that run an agent CLI as a dsh model provider. Their peer dependencies must be the SDK's
# own modules (one Cordis instance), so the scope is linked to the SDK rather than installed again.
claude_plugin_version=0.1.0
codex_plugin_version=0.2.2
plugins=$prefix/plugins
if [ "$(installed "$plugins/node_modules/dsh-plugin-claude")" != "$claude_plugin_version" ] || [ "$(installed "$plugins/node_modules/dsh-plugin-codex-app-server")" != "$codex_plugin_version" ]; then
  echo "Installing the Claude Code and Codex session plugins into .deps/plugins/"
  mkdir -p "$plugins"
  [ -f "$plugins/package.json" ] || echo '{"name":"agent-studio-backend-plugins","private":true}' > "$plugins/package.json"
  # Scripts stay off: nothing from these packages runs at install time.
  (cd "$plugins" && npm install --no-audit --no-fund --loglevel=error --ignore-scripts --legacy-peer-deps \
    "dsh-plugin-claude@$claude_plugin_version" "dsh-plugin-codex-app-server@$codex_plugin_version")
fi
sdk_scope=${AGENT_STUDIO_SDK:-$prefix/lib/node_modules/@deepseek-ai/dsh}/node_modules/@deepseek-ai
[ -L "$plugins/node_modules/@deepseek-ai" ] || { rm -rf "$plugins/node_modules/@deepseek-ai"; ln -s "$sdk_scope" "$plugins/node_modules/@deepseek-ai"; }


# The community Sidebar (dsh-better-sidebar): optional, only the tests that run it against host workspaces use it.
# Pinned in the lock file, installed with scripts off, and a failed install is a warning, not a failure.
sidebar_version=$(node -p "require('./$lock').sidebar.version")
sidebar=$prefix/sidebar
if [ "$(installed "$sidebar/node_modules/dsh-better-sidebar")" != "$sidebar_version" ]; then
  echo "Installing dsh-better-sidebar $sidebar_version into .deps/sidebar/"
  mkdir -p "$sidebar"
  [ -f "$sidebar/package.json" ] || echo '{"name":"agent-studio-sidebar","private":true}' > "$sidebar/package.json"
  (cd "$sidebar" && npm install --no-audit --no-fund --loglevel=error --ignore-scripts --save-exact "dsh-better-sidebar@$sidebar_version") \
    || echo "warning: dsh-better-sidebar could not be installed; the Sidebar tests will be skipped" >&2
fi
