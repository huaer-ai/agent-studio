#!/usr/bin/env bash
# Offline checks that run on a clean checkout: documentation structure,
# Python unit tests and Node tests. Needs Node 24+, Python 3.12+ and access
# to the npm registry for the pinned dsh SDK and Sidebar (cached in .deps/).
# Tests that need the dsh-ssh-remote helper candidate (a GitHub release
# asset) skip with a reason unless AGENT_STUDIO_HELPER_CANDIDATE is set.
set -euo pipefail
cd "$(dirname "$0")/../.."
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then echo "Node 24+ required, found $(node --version)" >&2; exit 2; fi
scripts/ci/setup-deps.sh
export AGENT_STUDIO_SDK=${AGENT_STUDIO_SDK:-$PWD/.deps/lib/node_modules/@deepseek-ai/dsh}
export AGENT_STUDIO_SIDEBAR=${AGENT_STUDIO_SIDEBAR:-$PWD/.deps/lib/node_modules/dsh-better-sidebar}
echo '== documentation'
python3 -I scripts/check_docs.py
python3 -I scripts/test_check_docs.py
echo '== python'
for file in scripts/dev/test_*.py; do echo "-- $file"; python3 -I "$file"; done
echo '== node'
node --test --test-concurrency=1 scripts/dev/*.test.mjs
