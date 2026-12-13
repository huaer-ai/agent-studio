#!/usr/bin/env bash
# Offline checks that run on a clean checkout: documentation structure,
# Python unit tests, Go Host Daemon race tests & dual-arch static builds,
# kernel-map alignment check, and Node tests.
set -euo pipefail
cd "$(dirname "$0")/../.."
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then echo "Node 24+ required, found $(node --version)" >&2; exit 2; fi
scripts/ci/setup-deps.sh
export AGENT_STUDIO_SDK=${AGENT_STUDIO_SDK:-$PWD/.deps/lib/node_modules/@deepseek-ai/dsh}

echo '== documentation'
python3 -I scripts/check_docs.py
python3 -I scripts/test_check_docs.py

echo '== python'
for file in scripts/dev/test_*.py; do echo "-- $file"; python3 -I "$file"; done

if command -v go >/dev/null 2>&1 || [ -x "${HOME}/.local/go/bin/go" ]; then
  echo '== go host daemon (test -race + linux/amd64 & linux/arm64 static build)'
  PATH="${HOME}/.local/go/bin:${PATH}" make -C daemon test
  PATH="${HOME}/.local/go/bin:${PATH}" make -C daemon verify-static
else
  echo '== go host daemon skipped (go toolchain not installed)'
fi

if [ -f .kernel-map/bin/check_alignment.py ] && [ -f kernel.yaml ]; then
  echo '== kernel-map alignment'
  python3 .kernel-map/bin/check_alignment.py --root . --base HEAD
fi

echo '== node'
# Some branches predate the installer tests. Keep the other test globs mandatory.
shopt -s nullglob
deploy_tests=(scripts/deploy/*.test.mjs)
shopt -u nullglob
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  NO_PROXY="127.0.0.1,localhost" no_proxy="127.0.0.1,localhost" \
  node --test --test-concurrency=1 scripts/dev/*.test.mjs daemon/sandbox/bridge-ready.test.mjs packages/dsh-agent-studio/*/*.test.mjs "${deploy_tests[@]}"
