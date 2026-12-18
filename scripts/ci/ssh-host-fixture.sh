#!/usr/bin/env bash
# Local SSH "hosts" for backend tests and latency benchmarks.
#
# Starts one unprivileged-style sshd per host on 127.0.0.1 (ports 2222+),
# each with its own workspace directory, and writes everything a test needs
# into .fixtures/ssh/: client key, pinned host key (known_hosts), an
# ssh_config with one alias per host, and an `ssh` wrapper that applies that
# config without touching the user's ~/.ssh. Idempotent; `stop` tears down.
#
#   scripts/ci/ssh-host-fixture.sh [start|stop] [host-count]
#
# Output: .fixtures/ssh/fixture.json  (set AGENT_STUDIO_SSH_FIXTURE to it)
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD/.fixtures/ssh
action=${1:-start}
count=${2:-2}
sshd=$(command -v sshd || echo /usr/sbin/sshd)

stop() {
  for pid in "$root"/host-*/sshd.pid; do
    [ -f "$pid" ] && kill "$(cat "$pid")" 2>/dev/null || true
  done
}
if [ "$action" = stop ]; then stop; exit 0; fi
[ -x "$sshd" ] || { echo "sshd not found; install openssh-server" >&2; exit 2; }
stop
mkdir -p "$root/bin"
chmod 700 "$root"
[ -f "$root/client_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$root/client_key"
[ -f "$root/host_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$root/host_key"
cp "$root/client_key.pub" "$root/authorized_keys"
chmod 600 "$root/authorized_keys" "$root/client_key" "$root/host_key"
[ "$(id -u)" = 0 ] && mkdir -p /run/sshd
user=$(id -un)
: > "$root/known_hosts"
: > "$root/ssh_config"
for index in $(seq 1 "$count"); do
  name=host-$index
  port=$((2221 + index))
  dir=$root/$name
  mkdir -p "$dir/workspace"
  cat > "$dir/sshd_config" <<CONF
Port $port
ListenAddress 127.0.0.1
HostKey "$root/host_key"
PidFile "$dir/sshd.pid"
AuthorizedKeysFile "$root/authorized_keys"
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin prohibit-password
StrictModes no
UsePAM no
AllowTcpForwarding yes
AllowStreamLocalForwarding yes
StreamLocalBindUnlink yes
MaxSessions 64
MaxStartups 64:30:128
LogLevel ERROR
CONF
  "$sshd" -f "$dir/sshd_config" -E "$dir/sshd.log"
  echo "[127.0.0.1]:$port $(cut -d' ' -f1,2 "$root/host_key.pub")" >> "$root/known_hosts"
  cat >> "$root/ssh_config" <<CONF
Host as-$name
  HostName 127.0.0.1
  Port $port
  User $user
  IdentityFile "$root/client_key"
  IdentitiesOnly yes
  UserKnownHostsFile "$root/known_hosts"
  StrictHostKeyChecking yes
  BatchMode yes
CONF
done
cat > "$root/bin/ssh" <<'WRAP'
#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec /usr/bin/ssh -F "$dir/ssh_config" "$@"
WRAP
chmod 755 "$root/bin/ssh"
for index in $(seq 1 "$count"); do
  ready=0
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if "$root/bin/ssh" "as-host-$index" true 2>/dev/null; then
      ready=1
      break
    fi
    sleep 0.3
  done
  if [ "$ready" -ne 1 ]; then
    echo "ERROR: sshd fixture as-host-$index failed readiness probe" >&2
    stop
    exit 1
  fi
done
node -e '
  const [root, countRaw] = process.argv.slice(1);
  const count = Number(countRaw);
  const hosts = [];
  for (let i = 1; i <= count; i++) {
    const name = `host-${i}`;
    hosts.push({ name, alias: `as-${name}`, port: 2221 + i, workspace: `${root}/${name}/workspace` });
  }
  process.stdout.write(JSON.stringify({ root, bin: `${root}/bin`, sshConfig: `${root}/ssh_config`, hosts }) + "\n");
' "$root" "$count" > "$root/fixture.json"
echo "$root/fixture.json"
