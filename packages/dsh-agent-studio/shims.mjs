// Placeholders for the agent CLIs that session backends launch (Claude Code, Codex).
//
// The Claude Code and Codex plugins look for their CLI on the machine dsh runs on,
// and the Codex plugin refuses to start a session without one. Inside a workspace
// session the CLI that actually runs is the host's own (the router remaps any
// `claude` or `codex` executable to the one the host reported), so what the plugins
// need centrally is only a file that exists and means the right thing: configure
// the plugin's `executable` as <state root>/shims/claude or .../codex.
//
// Run on the central machine (the Codex plugin lists its models once at startup),
// a placeholder forwards to a real CLI on PATH if there is one, and otherwise says
// plainly that there is none and exits 127, which the plugins report as an
// unavailable model list rather than a failure of the session.
import {chmodSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const SHIMMED_CLIS=Object.freeze(['claude','codex']);

const script=name=>`#!/bin/sh
# Agent Studio placeholder for \`${name}\`. In a workspace session Agent Studio runs the host's own \`${name}\`
# instead of this file; here, on the central machine, it forwards to an installed one if there is one.
set -f
self="$0"
rest="$PATH:"
while [ -n "$rest" ]; do
  dir="\${rest%%:*}"
  rest="\${rest#*:}"
  [ -z "$dir" ] && dir=.
  candidate="$dir/${name}"
  if [ -f "$candidate" ] && [ -x "$candidate" ] && [ ! "$candidate" -ef "$self" ]; then
    exec "$candidate" "$@"
  fi
done
echo "${name} is not installed on the central machine; workspace sessions run the host's own ${name}" >&2
exit 127
`;

/** Write the placeholders into <root>/shims (idempotent) and return that directory. */
export function installShims(root) {
  const directory=join(root,'shims');
  mkdirSync(directory,{recursive:true,mode:0o700});
  for(const name of SHIMMED_CLIS) {
    const path=join(directory,name);
    writeFileSync(path,script(name),{mode:0o755});
    chmodSync(path,0o755);
  }
  return directory;
}
