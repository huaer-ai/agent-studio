#!/bin/sh
# One-command local preview control: prepare | start | stop | status.
#
# Portable across Linux and macOS: all process identity goes through the
# launcher (scripts/dev/preview.mjs), whose ownership checks use /proc on
# Linux and fall back to ps on macOS. Never touches any other root than
# AGENT_STUDIO_PREVIEW_ROOT (default: the fresh instance root).
#
# Usage:
#   scripts/dev/start-local.sh prepare|start|stop|status [--root <path>]
#
# Environment:
#   AGENT_STUDIO_PREVIEW_ROOT  preview root override
#   AGENT_STUDIO_SDK           installed @deepseek-ai/dsh root override
#   AGENT_STUDIO_SIDEBAR       installed dsh-better-sidebar root override
#   AGENT_STUDIO_HOST          bind host for start (default 127.0.0.1)

set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
command=${1:-}
[ -n "$command" ] || { echo "usage: $0 prepare|start|stop|status [--root <path>]" >&2; exit 2; }
shift || true

case "$command" in
  prepare|start|stop|status) ;;
  *) echo "unknown command: $command" >&2; exit 2 ;;
esac

root=${AGENT_STUDIO_PREVIEW_ROOT:-$repo/.preview/agent-studio-fresh/dsh}
if [ "${1:-}" = '--root' ]; then
  [ -n "${2:-}" ] || { echo '--root requires a path' >&2; exit 2; }
  root=$2
  shift 2 || true
fi
case "$root" in
  /*) ;;
  *) root=$repo/$root ;;
esac

# Node 24 ships node:sqlite, which the runtime requires; prefer an explicit
# local installation over whatever the base system provides.
if [ -d "$HOME/.local/node24/bin" ]; then
  PATH="$HOME/.local/node24/bin:$PATH"
fi
export PATH
: "${AGENT_STUDIO_SDK:=$HOME/.dsh-fresh/npm-global/node_modules/@deepseek-ai/dsh}"
: "${AGENT_STUDIO_SIDEBAR:=$HOME/.dsh-fresh/profiles/web/node_modules/dsh-better-sidebar}"
export AGENT_STUDIO_SDK AGENT_STUDIO_SIDEBAR

launcher="$repo/scripts/dev/preview.mjs"
[ -f "$launcher" ] || { echo "launcher missing: $launcher" >&2; exit 1; }

node_args="--root"
host_arg=""
if [ "$command" = start ]; then
  host_arg="--host ${AGENT_STUDIO_HOST:-127.0.0.1}"
fi

case "$command" in
  prepare) exec node "$launcher" register-local $node_args "$root" ;;
  start)   exec node "$launcher" start $host_arg $node_args "$root" ;;
  stop)    exec node "$launcher" stop $node_args "$root" ;;
  status)  exec node "$launcher" status $node_args "$root" ;;
esac
