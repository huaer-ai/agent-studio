// Safe host daemon self-upgrade helpers: active-run busy guard, .bak backup & automatic rollback (DistSys/Ops-P0-14).
import { requireThat } from '../store.mjs';

export function assertHostNotBusy(coordinator, workspaces, principal, hostId, force) {
  if (force || !coordinator?.list) return;
  const wsIdsOnHost = new Set();
  if (typeof workspaces?.list === 'function') {
    for (const ws of workspaces.list(principal, { include_failed: true }) ?? []) {
      if (ws?.host_id === hostId && ws?.workspace_id) wsIdsOnHost.add(ws.workspace_id);
    }
  }
  const active = (coordinator.list(principal) ?? []).filter(r => {
    if (!r || (r.state !== 'starting' && r.state !== 'running')) return false;
    if (r.host_id && r.host_id === hostId) return true;
    return Boolean(r.environment_id && wsIdsOnHost.has(r.environment_id));
  });
  requireThat(
    active.length === 0,
    'host-busy',
    `${active.length} active agent run(s) are executing on this host; wait/cancel them or pass force: true to upgrade`,
  );
}

// Remote POSIX shell script for zero-SSH self-upgrade with SHA-256 verification, .bak snapshot,
// custom --state-dir preservation in nohup mode, and automatic rollback if the upgraded daemon fails to start.
export const INSTALL_AND_RESTART_SH = [
  'set -eu',
  'BIN="$1"; TMP="$2"; EXPECT="$3"; MODE="$4"',
  'BAK="${BIN}.bak"',
  'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
  'GOT="$(sha256sum "$TMP" | awk \'{print $1}\')"',
  'if [ "$GOT" != "$EXPECT" ]; then rm -f "$TMP"; echo "sha256-mismatch:$GOT" >&2; exit 11; fi',
  'chmod 0755 "$TMP"',
  'if ! "$TMP" --version >/dev/null 2>&1; then rm -f "$TMP"; echo "binary-probe-failed: new daemon binary failed --version" >&2; exit 13; fi',
  'IS_SYS=0; IS_USR=0',
  'if [ "$MODE" = "systemd-system" ] && command -v systemctl >/dev/null 2>&1; then IS_SYS=1; fi',
  'if [ "$IS_SYS" -eq 0 ] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-active agent-studio-daemon.service >/dev/null 2>&1; then IS_USR=1; fi',
  'ARGS=""; STATE_DIR="${HOME}/.agent-studio/daemon-state"',
  'if [ "$IS_SYS" -eq 0 ] && [ "$IS_USR" -eq 0 ]; then',
  '  RAW_ARGS="$(tr \'\\0\' \'\\n\' < "/proc/$PPID/cmdline" 2>/dev/null | tail -n +2 || true)"',
  '  ARGS="$(printf "%s\\n" "$RAW_ARGS" | sed "s/\'/\'\\\\\\\\\'\'/g; s/^/\'/; s/$/\'/" | tr \'\\n\' \' \' || true)"',
  '  if [ -z "$(printf "%s" "$ARGS" | tr -d "[:space:]")" ]; then',
  '    rm -f "$TMP"; echo "nohup-args-unavailable: cannot inspect /proc/$PPID/cmdline (e.g. hidepid=2); refuse unsafe upgrade" >&2; exit 12',
  '  fi',
  '  NEXT_SD=0',
  '  while IFS= read -r tok; do',
  '    if [ "$NEXT_SD" -eq 1 ] && [ -n "$tok" ]; then STATE_DIR="$tok"; NEXT_SD=0; break; fi',
  '    case "$tok" in',
  '      --state-dir) NEXT_SD=1 ;;',
  '      --state-dir=*) STATE_DIR="${tok#--state-dir=}"; break ;;',
  '    esac',
  '  done <<EOF',
  '$RAW_ARGS',
  'EOF',
  'fi',
  'if [ -f "$BIN" ]; then cp -p "$BIN" "$BAK"; fi',
  'mv -f "$TMP" "$BIN"',
  'UPGRADE_LOG="${STATE_DIR}/upgrade.log"',
  'mkdir -p "$STATE_DIR" 2>/dev/null || true',
  'if [ "$IS_SYS" -eq 1 ]; then',
  '  nohup sh -c \'sleep 0.4; if ! systemctl restart agent-studio-daemon.service >>"$3" 2>&1; then if [ -f "$2" ]; then cp -p "$2" "$1" && systemctl restart agent-studio-daemon.service >>"$3" 2>&1 || true; fi; exit 1; fi; sleep 2; if ! systemctl is-active --quiet agent-studio-daemon.service; then if [ -f "$2" ]; then cp -p "$2" "$1" && systemctl restart agent-studio-daemon.service >>"$3" 2>&1 || true; fi; fi\' _ "$BIN" "$BAK" "$UPGRADE_LOG" >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:systemd-system"',
  'elif [ "$IS_USR" -eq 1 ]; then',
  '  nohup sh -c \'sleep 0.4; export XDG_RUNTIME_DIR="$1"; if ! systemctl --user restart agent-studio-daemon.service >>"$4" 2>&1; then if [ -f "$3" ]; then cp -p "$3" "$2" && systemctl --user restart agent-studio-daemon.service >>"$4" 2>&1 || true; fi; exit 1; fi; sleep 2; if ! systemctl --user is-active --quiet agent-studio-daemon.service; then if [ -f "$3" ]; then cp -p "$3" "$2" && systemctl --user restart agent-studio-daemon.service >>"$4" 2>&1 || true; fi; fi\' _ "$XDG_RUNTIME_DIR" "$BIN" "$BAK" "$UPGRADE_LOG" >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:systemd-user"',
  'else',
  '  nohup sh -c \'sleep 0.4; kill "$1" 2>/dev/null || true; w=0; while [ "$w" -lt 50 ] && kill -0 "$1" 2>/dev/null; do w=$((w+1)); sleep 0.1; done; mkdir -p "$3"; eval "set -- $4"; "$2" "$@" >>"$3/daemon.log" 2>&1 & NEW_PID=$!; printf "%s\\n" "$NEW_PID" > "$3/daemon.pid"; sleep 1.5; if ! kill -0 "$NEW_PID" 2>/dev/null && [ -f "$5" ]; then cp -p "$5" "$2" && chmod 0755 "$2"; "$2" "$@" >>"$3/daemon.log" 2>&1 & printf "%s\\n" "$!" > "$3/daemon.pid"; fi\' _ "$PPID" "$BIN" "$STATE_DIR" "$ARGS" "$BAK" >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:nohup"',
  'fi',
].join('\n');
