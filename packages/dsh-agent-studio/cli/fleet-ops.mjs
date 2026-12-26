// v2.9 Zero-SSH Fleet Operations: Live Host Telemetry, 1-Click Daemon Upgrade (Reverse WS / SSH),
// and In-Place Sandbox Container Restart & Rebuild (preserving workspace files, DB record & sessions).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { EnvironmentKind, EnvironmentState, HostArch, HostState, StudioError, fields, now, requireThat, text } from '../store.mjs';
import { buildSandboxPayload } from '../providers/workspace-helpers.mjs';
import { existingSandboxGuard, sandboxProtection } from '../providers/sandbox-root.mjs';
import { localHostIdentity } from '../hosts/ssh-host.mjs';
import { clearSandboxToolsProbeCache } from './sandbox-tools-probe.mjs';
import { sharedTerminalManager } from './workspace-terminal.mjs';
import { HOST_ONBOARDING_RPC_METHODS, dispatchHostOnboardingRpc } from './host-onboarding-rpc.mjs';
import { OPS_AUDIT_RPC_METHODS, dispatchOpsAuditRpc } from './ops-audit-rpc.mjs';

export const FLEET_OPS_RPC_METHODS = Object.freeze([
  'fleet.telemetry',
  'host.daemon.upgrade',
  'workspace.sandbox.inspect_image',
  'workspace.sandbox.restart',
  'workspace.sandbox.rebuild',
  ...HOST_ONBOARDING_RPC_METHODS,
  ...OPS_AUDIT_RPC_METHODS,
]);
const HOST_ONBOARDING_SET = new Set(HOST_ONBOARDING_RPC_METHODS);
const OPS_AUDIT_SET = new Set(OPS_AUDIT_RPC_METHODS);

const CONTAINER_ID_RE = /^[a-f0-9]{12,64}$/;
const DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_DAEMON_BYTES = 120 * 1024 * 1024;

function parseExecText(ev) {
  const b64 = typeof ev?.data_b64 === 'string' ? ev.data_b64 : (typeof ev?.data?.base64 === 'string' ? ev.data.base64 : '');
  if (b64) return Buffer.from(b64, 'base64').toString('utf8');
  return typeof ev?.data?.text === 'string' ? ev.data.text : '';
}

export async function execDaemonCommand(daemon, argv, { cwd, env, timeoutMs = 15_000 } = {}) {
  requireThat(daemon && !daemon.closed, 'daemon-offline', 'host daemon is not connected');
  const execId = `fleet-${randomUUID().slice(0, 10)}`;
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let timedOut = false;
  let settled = false;
  await new Promise((resolve, reject) => {
    const finish = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => { timedOut = true; finish(); }, timeoutMs);
    timer.unref?.();
    const unsub = daemon.onNotification('exec.event', ev => {
      if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
      if (ev.kind === 'stdout') stdout += parseExecText(ev);
      else if (ev.kind === 'stderr') stderr += parseExecText(ev);
      else if (ev.kind === 'exit' || ev.kind === 'exited') {
        exitCode = ev.exit_code ?? ev.data?.exit_code ?? 0;
        finish();
      }
    });
    const params = { id: execId, argv, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) };
    const start = typeof daemon.execStart === 'function'
      ? daemon.execStart(params, { timeoutMs })
      : daemon.call('exec.start', params, { timeoutMs });
    start.catch(err => finish(err));
  });
  return { stdout, stderr, exitCode, timedOut };
}

function readCentralDigests(daemons) {
  const out = {};
  if (!daemons || typeof daemons.hasBinaryFor !== 'function' || typeof daemons.artifactForArch !== 'function') return out;
  for (const arch of [HostArch.amd64, HostArch.arm64]) {
    try {
      if (daemons.hasBinaryFor(arch)) out[arch] = daemons.artifactForArch(arch).sha256;
    } catch { /* missing arch binary is fine */ }
  }
  return out;
}

export async function getFleetTelemetry(principal, input, { hosts, daemons }) {
  fields(input, ['host_id'], []);
  const filterId = input.host_id ? text(input.host_id, 'host_id') : null;
  const allHosts = hosts.list(principal).filter(h => !filterId || h.host_id === filterId);
  const centralBinaries = readCentralDigests(daemons);

  const entries = await Promise.all(allHosts.map(async host => {
    const centralSha = host.arch ? (centralBinaries[host.arch] ?? null) : null;
    const daemon = daemons?.getClient?.(host.host_id);
    if (!daemon || daemon.closed || host.state !== HostState.ready) {
      const storedSha = host.daemon_sha256 ?? null;
      return [host.host_id, {
        host_id: host.host_id, name: host.name, arch: host.arch ?? null, transport: host.transport ?? 'ssh',
        online: false, state: host.state, resources: null, cpu_pct: null, mem_used_kb: null, mem_pct: null, disk_free_kb: null,
        daemon_version: null, daemon_sha256: storedSha, central_sha256: centralSha,
        update_available: Boolean(centralSha && storedSha && storedSha !== centralSha),
        up_to_date: Boolean(centralSha && storedSha && storedSha === centralSha),
        persistence_mode: host.persistence_mode ?? null,
        running_sandboxes: 0, stopped_sandboxes: 0, sandboxes: [],
      }];
    }
    const [resR, infoR, sbR] = await Promise.allSettled([
      daemon.hostResources({ timeoutMs: 4500 }),
      daemon.info({ timeoutMs: 4500 }),
      daemon.listSandboxes({ timeoutMs: 4500 }),
    ]);
    const res = resR.status === 'fulfilled' ? resR.value : null;
    const info = infoR.status === 'fulfilled' ? infoR.value : null;
    const sbList = sbR.status === 'fulfilled'
      ? (Array.isArray(sbR.value?.containers) ? sbR.value.containers : (Array.isArray(sbR.value) ? sbR.value : []))
      : [];
    const cores = typeof res?.cores === 'number' && res.cores > 0 ? res.cores : null;
    const load1 = typeof res?.load1 === 'number' && Number.isFinite(res.load1) ? res.load1 : null;
    const memTotal = typeof res?.memory_total_kb === 'number' && res.memory_total_kb > 0 ? res.memory_total_kb : null;
    const memAvail = typeof res?.memory_available_kb === 'number' && res.memory_available_kb >= 0 ? res.memory_available_kb : null;
    const memUsed = memTotal !== null && memAvail !== null ? Math.max(0, memTotal - memAvail) : null;
    const cpuPct = cores !== null && load1 !== null ? Math.min(100, Math.round((load1 / cores) * 100)) : null;
    const memPct = memTotal !== null && memUsed !== null ? Math.min(100, Math.round((memUsed / memTotal) * 100)) : null;
    const diskFree = typeof res?.disk_free_kb === 'number' && res.disk_free_kb >= 0 ? res.disk_free_kb : null;
    const liveSha = (typeof info?.sha256 === 'string' && info.sha256) ? info.sha256 : (host.daemon_sha256 ?? null);
    const sandboxes = sbList.map(c => ({
      env_id: c.env_id ?? null, container_id: c.container_id ?? null,
      running: Boolean(c.running), status: c.status ?? (c.running ? 'running' : 'stopped'),
    }));
    const runningCount = sandboxes.filter(c => c.running).length;
    return [host.host_id, {
      host_id: host.host_id, name: host.name, arch: info?.arch ?? host.arch ?? null, transport: host.transport ?? 'ssh',
      online: true, state: host.state, resources: res,
      cpu_pct: cpuPct, mem_used_kb: memUsed, mem_pct: memPct, disk_free_kb: diskFree,
      daemon_version: info?.version ?? null, daemon_sha256: liveSha, central_sha256: centralSha,
      update_available: Boolean(centralSha && liveSha && liveSha !== centralSha),
      up_to_date: Boolean(centralSha && liveSha && liveSha === centralSha),
      persistence_mode: host.persistence_mode ?? null,
      docker_ready: info?.docker_ready ?? info?.docker?.available ?? Boolean(host.docker_ready),
      docker_rootless: info?.docker_rootless ?? info?.docker?.rootless ?? Boolean(host.docker_rootless),
      running_sandboxes: runningCount, stopped_sandboxes: Math.max(0, sandboxes.length - runningCount),
      sandboxes,
    }];
  }));

  return { hosts: Object.fromEntries(entries), central_binaries: centralBinaries, sampled_at: now() };
}

async function waitForReconnectedClient(daemons, hostId, prevClient, timeoutMs = 20_000) {
  const current = daemons.getClient?.(hostId);
  if (current && current !== prevClient && !current.closed) return current;
  return new Promise(resolve => {
    let done = false;
    const finish = client => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      unsub?.();
      resolve(client);
    };
    const unsub = daemons.onClient?.((hid, client) => {
      if (hid === hostId && client && client !== prevClient && !client.closed) finish(client);
    });
    const poll = setInterval(() => {
      const c = daemons.getClient?.(hostId);
      if (c && c !== prevClient && !c.closed) finish(c);
    }, 300);
    poll.unref?.();
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
  });
}

const INSTALL_AND_RESTART_SH = [
  'set -eu',
  'BIN="$1"; TMP="$2"; EXPECT="$3"; MODE="$4"',
  'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
  'GOT="$(sha256sum "$TMP" | awk \'{print $1}\')"',
  'if [ "$GOT" != "$EXPECT" ]; then rm -f "$TMP"; echo "sha256-mismatch:$GOT" >&2; exit 11; fi',
  'IS_SYS=0; IS_USR=0',
  'if [ "$MODE" = "systemd-system" ] && command -v systemctl >/dev/null 2>&1; then IS_SYS=1; fi',
  'if [ "$IS_SYS" -eq 0 ] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-active agent-studio-daemon.service >/dev/null 2>&1; then IS_USR=1; fi',
  'ARGS=""',
  'if [ "$IS_SYS" -eq 0 ] && [ "$IS_USR" -eq 0 ]; then',
  '  ARGS="$(tr \'\\0\' \'\\n\' < "/proc/$PPID/cmdline" 2>/dev/null | tail -n +2 | sed "s/\'/\'\\\\\\\\\'\'/g; s/^/\'/; s/$/\'/" | tr \'\\n\' \' \' || true)"',
  '  if [ -z "$(printf "%s" "$ARGS" | tr -d "[:space:]")" ]; then',
  '    rm -f "$TMP"; echo "nohup-args-unavailable: cannot inspect /proc/$PPID/cmdline (e.g. hidepid=2); refuse unsafe upgrade" >&2; exit 12',
  '  fi',
  'fi',
  'chmod 0755 "$TMP"',
  'mv -f "$TMP" "$BIN"',
  'if [ "$IS_SYS" -eq 1 ]; then',
  '  nohup sh -c \'sleep 0.4; systemctl restart agent-studio-daemon.service\' >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:systemd-system"',
  'elif [ "$IS_USR" -eq 1 ]; then',
  '  nohup sh -c \'sleep 0.4; XDG_RUNTIME_DIR="$1" systemctl --user restart agent-studio-daemon.service\' _ "$XDG_RUNTIME_DIR" >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:systemd-user"',
  'else',
  '  STATE_DIR="${HOME}/.agent-studio/daemon-state"',
  '  nohup sh -c \'sleep 0.4; kill "$1" 2>/dev/null || true; w=0; while [ "$w" -lt 50 ] && kill -0 "$1" 2>/dev/null; do w=$((w+1)); sleep 0.1; done; mkdir -p "$3"; printf "%s\\n" "$$" > "$3/daemon.pid"; eval "set -- $4"; exec "$2" "$@" >>"$3/daemon.log" 2>&1\' _ "$PPID" "$BIN" "$STATE_DIR" "$ARGS" >/dev/null 2>&1 </dev/null &',
  '  echo "restarting:nohup"',
  'fi',
].join('\n');

export async function upgradeHostDaemon(principal, input, { hosts, daemons, store, syncHosts }) {
  fields(input, ['host_id', 'force'], ['host_id']);
  const hostId = text(input.host_id, 'host_id');
  const force = input.force === true;
  const host = hosts.get(principal, hostId);
  requireThat(host.state === HostState.ready, 'host-not-ready', `host ${host.name} is not ready`);
  requireThat(Boolean(daemons && host.arch && daemons.hasBinaryFor?.(host.arch)), 'daemon-binary-missing', `central has no compiled daemon binary for ${host.arch ?? 'unknown arch'}`);
  const artifact = daemons.artifactForArch(host.arch);
  const startedAt = Date.now();

  if (host.transport !== 'daemon') {
    const prevSha = host.daemon_sha256 ?? null;
    daemons.disconnectHost(hostId);
    const client = await daemons.ensureConnected(hostId, { allowUpgrade: true });
    const info = await client.info({ timeoutMs: 10_000 });
    const nextSha = info?.sha256 ?? artifact.sha256;
    store.db.prepare('UPDATE hosts SET daemon_sha256=?,updated_at=? WHERE host_id=? AND principal_id=?').run(nextSha, now(), hostId, principal);
    store.audit(principal, 'host.daemon.upgrade', hostId, 'upgraded', { transport: 'ssh', previous_sha256: prevSha, sha256: nextSha });
    try { await syncHosts?.([hostId]); } catch (syncErr) { console.warn('fleet-ops post-upgrade host sync skipped:', syncErr?.message ?? syncErr); }
    return { upgraded: true, transport: 'ssh', previous_sha256: prevSha, sha256: nextSha, version: info?.version ?? null, reconnect_ms: Date.now() - startedAt };
  }

  const prevClient = daemons.getClient?.(hostId);
  requireThat(prevClient && !prevClient.closed, 'daemon-offline', 'host daemon must be online via Reverse WebSocket to self-upgrade');
  const prevInfo = await prevClient.info({ timeoutMs: 5_000 });
  const prevSha = prevInfo?.sha256 ?? host.daemon_sha256 ?? null;
  if (!force && prevSha && prevSha === artifact.sha256) {
    return { upgraded: false, already_up_to_date: true, transport: 'daemon', previous_sha256: prevSha, sha256: prevSha, version: prevInfo?.version ?? null };
  }

  const binBuf = readFileSync(artifact.path);
  const actualSha = createHash('sha256').update(binBuf).digest('hex');
  requireThat(actualSha === artifact.sha256, 'daemon-digest-mismatch', 'central daemon binary changed during read');

  const pathProbe = await execDaemonCommand(prevClient, [
    '/bin/sh', '-c', 'p="$(readlink -f "/proc/$PPID/exe" 2>/dev/null || true)"; p="${p% (deleted)}"; [ -n "$p" ] && [ -d "$(dirname "$p")" ] && printf "%s\\n" "$p" || printf "%s\\n" "$HOME/.agent-studio/daemon/agent-studio-daemon"',
  ], { timeoutMs: 8_000 });
  const rawBinPath = pathProbe.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  requireThat(rawBinPath.startsWith('/') && !/[\u0000-\u001f]/.test(rawBinPath), 'daemon-upgrade-failed', `could not determine live daemon binary path (exit=${pathProbe.exitCode})`);
  const binDir = posix.dirname(rawBinPath);
  const tmpName = `agent-studio-daemon.upgrade-${randomUUID().slice(0, 8)}.tmp`;
  const tmpPath = posix.join(binDir, tmpName);

  const { upload_id } = await prevClient.fsUploadBegin({
    root: binDir, dir: '.', name: tmpName, size: binBuf.length, maxBytes: MAX_DAEMON_BYTES, overwrite: true, strictRoot: true,
  }, { timeoutMs: 15_000 });
  try {
    for (let offset = 0; offset < binBuf.length; offset += UPLOAD_CHUNK_BYTES) {
      const slice = binBuf.subarray(offset, Math.min(binBuf.length, offset + UPLOAD_CHUNK_BYTES));
      await prevClient.fsUploadChunk({ upload_id, offset, data_b64: slice.toString('base64') }, { timeoutMs: 30_000 });
    }
    await prevClient.fsUploadCommit(upload_id, { timeoutMs: 15_000 });
  } catch (err) {
    try { await prevClient.fsUploadAbort?.(upload_id); } catch (abortErr) { console.warn('fleet-ops upload abort cleanup failed:', abortErr?.message ?? abortErr); }
    throw err;
  }

  const installRes = await execDaemonCommand(prevClient, [
    '/bin/sh', '-c', INSTALL_AND_RESTART_SH, '_', rawBinPath, tmpPath, artifact.sha256, String(host.persistence_mode ?? ''),
  ], { timeoutMs: 15_000 });
  requireThat(installRes.exitCode === 0, 'daemon-upgrade-failed', installRes.stderr.trim() || `daemon upgrade script exited ${installRes.exitCode}`);
  const restartMode = installRes.stdout.trim().replace(/^restarting:/, '') || host.persistence_mode || 'unknown';

  const reconnectStart = Date.now();
  const nextClient = await waitForReconnectedClient(daemons, hostId, prevClient, 20_000);
  if (!nextClient) {
    store.audit(principal, 'host.daemon.upgrade', hostId, 'reconnecting', { transport: 'daemon', previous_sha256: prevSha, expected_sha256: artifact.sha256, restart_mode: restartMode });
    return { upgraded: true, reconnecting: true, transport: 'daemon', restart_mode: restartMode, previous_sha256: prevSha, sha256: artifact.sha256 };
  }
  const nextInfo = await nextClient.info({ timeoutMs: 8_000 });
  const reportedSha = typeof nextInfo?.sha256 === 'string' && nextInfo.sha256.trim() ? nextInfo.sha256.trim() : null;
  const verified = Boolean(reportedSha && reportedSha === artifact.sha256);
  if (reportedSha) {
    store.db.prepare('UPDATE hosts SET daemon_sha256=?,updated_at=? WHERE host_id=? AND principal_id=?').run(reportedSha, now(), hostId, principal);
  }
  store.audit(principal, 'host.daemon.upgrade', hostId, verified ? 'upgraded' : 'unverified', { transport: 'daemon', previous_sha256: prevSha, sha256: reportedSha, expected_sha256: artifact.sha256, verified, restart_mode: restartMode });
  try { await syncHosts?.([hostId]); } catch (syncErr) { console.warn('fleet-ops post-upgrade host sync skipped:', syncErr?.message ?? syncErr); }
  return {
    upgraded: true, reconnecting: false, transport: 'daemon', restart_mode: restartMode,
    previous_sha256: prevSha, sha256: reportedSha, expected_sha256: artifact.sha256, verified,
    version: nextInfo?.version ?? null, reconnect_ms: Date.now() - reconnectStart,
  };
}

function assertSandboxNotBusy(coordinator, principal, workspaceId, force) {
  if (force || !coordinator?.list) return;
  const active = coordinator.list(principal).filter(r => r.environment_id === workspaceId && (r.state === 'starting' || r.state === 'running'));
  requireThat(active.length === 0, 'sandbox-busy', `${active.length} active agent run(s) are executing in this sandbox; cancel them or confirm force restart`);
}

async function detectContainerImage(daemon, containerId, inspected = null) {
  const fromInspect = typeof inspected?.image === 'string' ? inspected.image.trim() : '';
  if (fromInspect && DOCKER_IMAGE_RE.test(fromInspect)) return fromInspect;
  if (!daemon || daemon.closed || !containerId || !CONTAINER_ID_RE.test(containerId)) return null;
  if (!inspected && typeof daemon.inspectSandbox === 'function') {
    try {
      const insp = await daemon.inspectSandbox(containerId);
      const img = typeof insp?.image === 'string' ? insp.image.trim() : '';
      if (img && DOCKER_IMAGE_RE.test(img)) return img;
    } catch { /* fall through to legacy docker inspect */ }
  }
  try {
    const res = await execDaemonCommand(daemon, ['docker', 'inspect', '--format', '{{.Config.Image}}', containerId], { timeoutMs: 8_000 });
    const img = res.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0]?.trim() : '';
    return img && DOCKER_IMAGE_RE.test(img) ? img : null;
  } catch { return null; }
}

function resolveProfileSandboxSpec(profiles, principal, hostId) {
  const prof = profiles?.assignedForExecution
    ? profiles.assignedForExecution(principal, hostId)
    : (() => { const pid = profiles?.assigned?.(hostId); return pid ? profiles.get(principal, pid) : null; })();
  return prof?.content?.sandbox_spec ?? null;
}

export async function inspectSandboxImage(principal, input, { workspaces, profiles, daemons }) {
  fields(input, ['workspace_id'], ['workspace_id']);
  const workspaceId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, workspaceId);
  requireThat(ws.kind === EnvironmentKind.sandbox, 'not-a-sandbox', 'workspace is not a Docker sandbox');
  const daemon = daemons?.getClient?.(ws.host_id);
  let inspected = null, running = null;
  if (daemon && !daemon.closed && ws.container_id && typeof daemon.inspectSandbox === 'function') {
    try { inspected = await daemon.inspectSandbox(ws.container_id); running = Boolean(inspected?.running); } catch { running = null; }
  }
  const currentImage = await detectContainerImage(daemon, ws.container_id, inspected);
  const spec = resolveProfileSandboxSpec(profiles, principal, ws.host_id);
  const profileImage = typeof spec?.image === 'string' && spec.image.trim() ? spec.image.trim() : null;
  return {
    workspace_id: workspaceId, container_id: ws.container_id ?? null,
    current_image: currentImage, profile_image: profileImage,
    suggested_image: currentImage || profileImage || '', running,
  };
}

export async function restartWorkspaceSandbox(principal, input, { workspaces, hosts, daemons, coordinator, store }) {
  fields(input, ['workspace_id', 'force'], ['workspace_id']);
  const workspaceId = text(input.workspace_id, 'workspace_id');
  const row = workspaces.row(principal, workspaceId);
  requireThat(row.kind === EnvironmentKind.sandbox, 'not-a-sandbox', 'only Docker sandbox workspaces can restart containers');
  requireThat(row.state === EnvironmentState.ready, 'workspace-not-ready');
  requireThat(typeof row.container_id === 'string' && CONTAINER_ID_RE.test(row.container_id), 'sandbox-container-missing', 'sandbox container ID is missing; use Rebuild container instead');
  assertSandboxNotBusy(coordinator, principal, workspaceId, input.force === true);
  const host = hosts.get(principal, row.host_id);
  const daemon = daemons?.getClient?.(row.host_id) ?? await daemons?.ensureConnected?.(row.host_id);
  requireThat(daemon && !daemon.closed, 'daemon-offline', 'host daemon is offline');

  sharedTerminalManager.closeWorkspace(workspaceId);
  await workspaces.close(workspaceId, { preserveProcesses: false });
  const guard = await existingSandboxGuard(row, {
    hosts, dshHome: workspaces.dshHome, privateRoots: workspaces.privateRoots,
  });
  const inspected = await daemon.inspectSandbox(row.container_id, { guard });
  requireThat(inspected?.exists === true, 'container-destroyed-externally', 'sandbox container no longer exists; use Rebuild container to recreate it');
  if (inspected.running) {
    const res = await execDaemonCommand(daemon, ['docker', 'restart', row.container_id], { timeoutMs: 30_000 });
    requireThat(res.exitCode === 0, 'sandbox-restart-failed', res.stderr.trim() || `docker restart exited ${res.exitCode}`);
  } else {
    await daemon.startSandbox(row.container_id, { guard });
  }
  clearSandboxToolsProbeCache(row.container_id);
  await workspaces.connect(workspaceId, { startStopped: true, allowReplacedIdentity: true });
  store.audit(principal, 'workspace.sandbox.restart', workspaceId, 'restarted', { container_id: row.container_id });
  return { restarted: true, container_id: row.container_id, workspace: workspaces.get(principal, workspaceId) };
}

export async function rebuildWorkspaceSandbox(principal, input, { workspaces, hosts, profiles, daemons, coordinator, store }) {
  fields(input, ['workspace_id', 'image', 'force', 'confirm'], ['workspace_id']);
  requireThat(input.confirm === true, 'confirm-required', 'rebuilding a sandbox container requires confirm: true');
  const workspaceId = text(input.workspace_id, 'workspace_id');
  const row = workspaces.row(principal, workspaceId);
  requireThat(row.kind === EnvironmentKind.sandbox, 'not-a-sandbox', 'only Docker sandbox workspaces can rebuild containers');
  requireThat(row.state === EnvironmentState.ready, 'workspace-not-ready');
  requireThat(row.error_code !== 'container-destroyed-externally', 'container-destroyed-externally', 'externally destroyed sandbox must be removed and recreated cleanly (E6)');
  assertSandboxNotBusy(coordinator, principal, workspaceId, input.force === true);
  const host = hosts.get(principal, row.host_id);
  requireThat(host.state === HostState.ready && host.docker_ready === true, 'docker-unavailable');
  const daemon = daemons?.getClient?.(row.host_id) ?? await daemons?.ensureConnected?.(row.host_id);
  requireThat(daemon && !daemon.closed, 'daemon-offline', 'host daemon is offline');

  const sandboxSpec = resolveProfileSandboxSpec(profiles, principal, row.host_id);
  const requestedImage = typeof input.image === 'string' && input.image.trim() ? input.image.trim() : '';
  if (requestedImage) requireThat(DOCKER_IMAGE_RE.test(requestedImage), 'invalid-sandbox-image', 'invalid Docker image reference');
  const detectedImage = requestedImage ? null : await detectContainerImage(daemon, row.container_id);
  const resolvedImage = requestedImage || detectedImage || (typeof sandboxSpec?.image === 'string' ? sandboxSpec.image.trim() : '');
  requireThat(resolvedImage.length > 0, 'sandbox-image-required', 'specify a Docker image or configure profile sandbox_spec.image');

  const centralIdentity = workspaces.centralIdentity ?? await localHostIdentity();
  const protection = sandboxProtection(row.remote_root, host, {
    centralIdentity, dshHome: workspaces.dshHome, privateRoots: workspaces.privateRoots,
    managedWorktreeEnvId: row.worktree_meta ? row.workspace_id : undefined,
  });
  const registryAuth = profiles?.resolveRegistryAuth ? await profiles.resolveRegistryAuth(principal, row.host_id, resolvedImage) : undefined;
  const oldContainerId = row.container_id ?? null;

  sharedTerminalManager.closeWorkspace(workspaceId);
  await workspaces.close(workspaceId, { preserveProcesses: false });
  try { await daemon.previewCloseEnv?.(workspaceId); } catch (pvErr) { console.warn('fleet-ops previewCloseEnv skipped:', pvErr?.message ?? pvErr); }
  if (oldContainerId) {
    try { await daemon.removeSandbox(oldContainerId, true, { env_id: workspaceId }); }
    catch (err) {
      if (!/not found|no such container/i.test(String(err?.message ?? ''))) throw err;
    }
  }
  const nextGen = (row.generation ?? 1) + 1;
  const created = await daemon.createSandbox(buildSandboxPayload({
    workspace_id: workspaceId, principal, host: { ...host, generation: nextGen },
    name: row.name, root: row.remote_root, resolvedImage, sandboxSpec, registryAuth, ...protection,
  }));
  const newContainerId = created.container_id;
  requireThat(typeof newContainerId === 'string' && newContainerId.length > 0, 'sandbox-rebuild-failed', 'daemon did not return new container_id');

  store.db.prepare(
    'UPDATE workspaces SET container_id=?,generation=?,error_code=NULL,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0',
  ).run(newContainerId, nextGen, now(), workspaceId, principal, EnvironmentState.ready);
  clearSandboxToolsProbeCache(oldContainerId);
  clearSandboxToolsProbeCache(newContainerId);
  await workspaces.connect(workspaceId, { startStopped: true, allowReplacedIdentity: true });
  store.audit(principal, 'workspace.sandbox.rebuild', workspaceId, 'rebuilt', {
    previous_container_id: oldContainerId, container_id: newContainerId, image: resolvedImage, generation: nextGen,
  });
  return {
    rebuilt: true, previous_container_id: oldContainerId, container_id: newContainerId,
    image: resolvedImage, generation: nextGen, workspace: workspaces.get(principal, workspaceId),
  };
}

export async function dispatchFleetOpsRpc(method, input, principal, deps) {
  if (HOST_ONBOARDING_SET.has(method)) return dispatchHostOnboardingRpc(method, input, principal, deps, execDaemonCommand);
  if (OPS_AUDIT_SET.has(method)) return dispatchOpsAuditRpc(method, input, principal, deps);
  switch (method) {
    case 'fleet.telemetry': return getFleetTelemetry(principal, input, deps);
    case 'host.daemon.upgrade': return upgradeHostDaemon(principal, input, deps);
    case 'workspace.sandbox.inspect_image': return inspectSandboxImage(principal, input, deps);
    case 'workspace.sandbox.restart': return restartWorkspaceSandbox(principal, input, deps);
    case 'workspace.sandbox.rebuild': return rebuildWorkspaceSandbox(principal, input, deps);
    default: throw new StudioError('unknown-method');
  }
}
