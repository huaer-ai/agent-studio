#!/usr/bin/env bash
# Install the dsh SDK and Sidebar versions pinned in the source lock into
# .deps/ (npm global layout, matching a developer's `npm install -g`).
# Skipped when AGENT_STUDIO_SDK / AGENT_STUDIO_SIDEBAR already point at installs.
set -euo pipefail
cd "$(dirname "$0")/../.."
lock=profiles/agent-studio-preview/sources.lock.json
sdk_version=$(node -p "require('./$lock').sdk.version")
sidebar_version=$(node -p "require('./$lock').sidebar.version")
prefix=$PWD/.deps
installed() { node -p "try{require('$1/package.json').version}catch{''}" 2>/dev/null; }
want=()
if [ -z "${AGENT_STUDIO_SDK:-}" ] && [ "$(installed "$prefix/lib/node_modules/@deepseek-ai/dsh")" != "$sdk_version" ]; then
  want+=("@deepseek-ai/dsh@$sdk_version")
fi
if [ -z "${AGENT_STUDIO_SIDEBAR:-}" ] && [ "$(installed "$prefix/lib/node_modules/dsh-better-sidebar")" != "$sidebar_version" ]; then
  want+=("dsh-better-sidebar@$sidebar_version")
fi
if [ ${#want[@]} -gt 0 ]; then
  echo "Installing ${want[*]} into .deps/"
  npm install -g --prefix "$prefix" --no-audit --no-fund --loglevel=error "${want[@]}"
fi
