#!/usr/bin/env bash
# Usage: bash replay.sh /path/to/prepared/dsh-better-sidebar-checkout
# Reads checkout and dependencies only; all run artifacts go under new /tmp root.
set -euo pipefail
src=$(realpath "${1:?Pass the patched upstream checkout with its installed dependencies}")
studio=$(realpath "$(dirname "$0")/../../..")
probe="$studio/packages/dsh-agent-studio/sidebar/test-fixtures/retained-editor"
base=0f4b87c49dc6ae4aef7371be0a78f9d277a7b4e0
[[ -d "$src/src/client" && -d "$src/node_modules/.pnpm" ]]
git -C "$src" cat-file -e "$base^{commit}"
work=$(mktemp -d /tmp/sidebar32.XXXXXXXX)
printf 'Isolated replay directory: %s\n' "$work"
mkdir -p "$work"/{baseline,candidate,display,results}
cp -- "$probe"/{build.mjs,index.html,fixture.tsx,primitives.tsx,run.py} "$work/"
git -C "$src" archive "$base" src | tar -x -C "$work/baseline"
cp -R -- "$src/src" "$work/candidate/"
ln -s -- "$src/node_modules" "$work/node_modules"
cd "$work"
sha256sum candidate/src/client/{EditorHost.tsx,TextEditor.tsx,service.ts,locales.ts} | tee results/candidate-sources.sha256
for flavor in baseline candidate; do
  node build.mjs "$flavor"
  python3 run.py "$flavor" | tee "results/$flavor-seat.log"
  # Native mode uses a fresh X display and new Chrome profile; DevTools on ephemeral loopback only.
  TMPDIR="$work/display" xvfb-run -a -f "$work/display/xa-$flavor" \
    -s '-screen 0 1280x800x24 -nolisten tcp' \
    python3 run.py "$flavor" native-tabs | tee "results/$flavor-native-tabs.log"
done
printf 'Done. Each log begins with its evidence directory. No application service was started.\n'
