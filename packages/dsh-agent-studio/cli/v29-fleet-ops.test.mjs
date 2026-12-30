// v2.9 Zero-SSH Fleet Operations unit tests: live telemetry, zero-SSH daemon upgrade,
// sandbox restart & rebuild (preserving workspace/sessions), Super Agent guardrail, EN/ZH symmetry & ESM assets.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { ChannelState, EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { createSuperAgentGuard } from './super-agent.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const OWNER = 'local-owner';

function makeMockDaemon({ info, resources, sandboxes = [], onExec }) {
  const notifListeners = new Set();
  const uploads = new Map();
  let uploadSeq = 0;
  return {
    closed: false,
    uploads,
    onNotification(method, fn) {
      if (method !== 'exec.event') return () => {};
      notifListeners.add(fn);
      return () => notifListeners.delete(fn);
    },
    async hostResources() { return resources; },
    async info() { return info; },
    async listSandboxes() { return { containers: sandboxes }; },
    async inspectSandbox(cid) {
      const hit = sandboxes.find(c => c.container_id === cid);
      return hit ? { exists: true, running: hit.running, status: hit.status, container_id: cid } : { exists: false, running: false, status: 'missing', container_id: cid };
    },
    async startSandbox(cid) {
      const hit = sandboxes.find(c => c.container_id === cid);
      if (hit) { hit.running = true; hit.status = 'running'; }
      return { started: true };
    },
    async removeSandbox(cid) {
      const idx = sandboxes.findIndex(c => c.container_id === cid);
      if (idx >= 0) sandboxes.splice(idx, 1);
      return { removed: true };
    },
    async createSandbox(payload) {
      const cid = `${createHash('sha256').update(`${payload.env_id}:${payload.generation}:${payload.image}`).digest('hex').slice(0, 16)}`;
      sandboxes.push({ env_id: payload.env_id, container_id: cid, running: true, status: 'running', image: payload.image, generation: payload.generation });
      return { container_id: cid, image: payload.image };
    },
    async previewCloseEnv() { return { closed: true }; },
    async fsUploadBegin(p) {
      const id = `up-${++uploadSeq}`;
      uploads.set(id, { ...p, chunks: [] });
      return { upload_id: id };
    },
    async fsUploadChunk({ upload_id, data_b64 }) {
      const u = uploads.get(upload_id);
      u.chunks.push(Buffer.from(data_b64, 'base64'));
      return { written: u.chunks.at(-1).length };
    },
    async fsUploadCommit(upload_id) {
      const u = uploads.get(upload_id);
      u.buffer = Buffer.concat(u.chunks);
      return { ok: true };
    },
    async execStart(params) {
      const res = await onExec?.(params) ?? { stdout: '', stderr: '', exitCode: 0 };
      queueMicrotask(() => {
        if (res.stdout) for (const fn of notifListeners) fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from(res.stdout).toString('base64') });
        if (res.stderr) for (const fn of notifListeners) fn({ id: params.id, kind: 'stderr', data_b64: Buffer.from(res.stderr).toString('base64') });
        for (const fn of notifListeners) fn({ id: params.id, kind: 'exit', exit_code: res.exitCode ?? 0 });
      });
      return { started: true };
    },
  };
}

test('v2.9 fleet.telemetry & zero-SSH host.daemon.upgrade stream verified binary and reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v29-fleet-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    const newBin = Buffer.from('#!/bin/sh\necho fake-new-daemon-v0.8\n');
    const newBinPath = join(dir, 'agent-studio-daemon-linux-arm64');
    writeFileSync(newBinPath, newBin);
    const newSha = createHash('sha256').update(newBin).digest('hex');
    const oldSha = '1'.repeat(64);

    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,alias,transport,tags_json,identity,arch,daemon_sha256,docker_ready,tools_json,generation,state,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('h-arm', OWNER, 'rb-arm64', 'ubuntu@arm64', 'ssh', '[]', 'a'.repeat(64), HostArch.arm64, oldSha, 1, JSON.stringify({ reverse_ws: true, persistence_mode: 'systemd-user-linger', docker_rootless: true }), 1, HostState.ready, at, at);
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,alias,transport,tags_json,identity,arch,daemon_sha256,docker_ready,tools_json,generation,state,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('h-off', OWNER, 'offline-box', 'ubuntu@off', 'ssh', '[]', 'b'.repeat(64), HostArch.amd64, oldSha, 0, JSON.stringify({ reverse_ws: true }), 1, HostState.ready, at, at);

    const clients = new Map();
    const clientListeners = new Set();
    const nextClient = makeMockDaemon({
      info: { version: '0.8.0', sha256: newSha, arch: HostArch.arm64, docker_ready: true, docker_rootless: true },
      resources: { cores: 4, load1: 0.4, memory_total_kb: 16_000_000, memory_available_kb: 12_000_000, disk_free_kb: 50_000_000 },
      sandboxes: [{ env_id: 'ws-1', container_id: 'aaaa111122223333', running: true, status: 'running' }],
    });

    let installArgs = null;
    const prevClient = makeMockDaemon({
      info: { version: '0.7.0', sha256: oldSha, arch: HostArch.arm64, docker_ready: true, docker_rootless: true },
      resources: { cores: 4, load1: 1.0, memory_total_kb: 16_000_000, memory_available_kb: 8_000_000, disk_free_kb: 40_000_000 },
      sandboxes: [
        { env_id: 'ws-1', container_id: 'aaaa111122223333', running: true, status: 'running' },
        { env_id: 'ws-2', container_id: 'bbbb111122223333', running: false, status: 'exited' },
      ],
      onExec: async params => {
        const script = String(params.argv?.[2] ?? '');
        if (script.includes('readlink')) {
          return { stdout: '/home/ubuntu/.agent-studio/daemon/agent-studio-daemon\n', exitCode: 0 };
        }
        installArgs = params.argv;
        setTimeout(() => {
          prevClient.closed = true;
          clients.set('h-arm', nextClient);
          for (const fn of clientListeners) fn('h-arm', nextClient);
        }, 30);
        return { stdout: 'restarting:systemd-user\n', exitCode: 0 };
      },
    });
    clients.set('h-arm', prevClient);

    const daemons = {
      hasBinaryFor: arch => arch === HostArch.arm64,
      artifactForArch: arch => ({ arch, filename: 'agent-studio-daemon-linux-arm64', path: newBinPath, sha256: newSha }),
      getClient: id => clients.get(id),
      onClient: fn => { clientListeners.add(fn); return () => clientListeners.delete(fn); },
    };
    const hosts = {
      list: () => [
        { host_id: 'h-arm', name: 'rb-arm64', arch: HostArch.arm64, transport: 'daemon', state: HostState.ready, daemon_sha256: oldSha, docker_ready: true, persistence_mode: 'systemd-user-linger' },
        { host_id: 'h-off', name: 'offline-box', arch: HostArch.amd64, transport: 'daemon', state: HostState.ready, daemon_sha256: oldSha, docker_ready: false },
      ],
      get: (_p, id) => hosts.list().find(h => h.host_id === id),
    };

    assert.equal(isStudioUxRpc('fleet.telemetry'), true);
    assert.equal(isStudioUxRpc('host.daemon.upgrade'), true);

    // 1. Telemetry samples live resources + detects outdated daemon on h-arm + handles offline h-off gracefully
    const tel = await dispatchStudioUxRpc('fleet.telemetry', {}, null, OWNER, { hosts, daemons });
    assert.equal(tel.hosts['h-arm'].online, true);
    assert.equal(tel.hosts['h-arm'].cpu_pct, 25);
    assert.equal(tel.hosts['h-arm'].mem_pct, 50);
    assert.equal(tel.hosts['h-arm'].running_sandboxes, 1);
    assert.equal(tel.hosts['h-arm'].stopped_sandboxes, 1);
    assert.equal(tel.hosts['h-arm'].update_available, true);
    assert.equal(tel.hosts['h-arm'].up_to_date, false);
    assert.equal(tel.hosts['h-off'].online, false);

    // 2. Zero-SSH Reverse-WS Upgrade streams binary via fsUpload, verifies sha, restarts & reconnects
    let syncedHosts = [];
    const upg = await dispatchStudioUxRpc('host.daemon.upgrade', { host_id: 'h-arm' }, null, OWNER, {
      hosts, daemons, store, syncHosts: async ids => { syncedHosts = ids; },
    });
    assert.equal(upg.upgraded, true);
    assert.equal(upg.verified, true);
    assert.equal(upg.sha256, newSha);
    assert.equal(upg.version, '0.8.0');
    assert.equal(upg.restart_mode, 'systemd-user');
    assert.deepEqual(syncedHosts, ['h-arm']);
    const uploaded = [...prevClient.uploads.values()][0];
    assert.deepEqual(uploaded.buffer, newBin);
    assert.equal(installArgs[4], '/home/ubuntu/.agent-studio/daemon/agent-studio-daemon');
    assert.equal(installArgs[6], newSha);
    const dbRow = store.db.prepare('SELECT daemon_sha256 FROM hosts WHERE host_id=?').get('h-arm');
    assert.equal(dbRow.daemon_sha256, newSha);

    // 3. Second call without force reports already_up_to_date
    const noop = await dispatchStudioUxRpc('host.daemon.upgrade', { host_id: 'h-arm' }, null, OWNER, { hosts, daemons, store });
    assert.equal(noop.upgraded, false);
    assert.equal(noop.already_up_to_date, true);

    // 4. Super Agent guardrail blocks governance mutations
    const guard = createSuperAgentGuard({ ctx: {} });
    const saExec = { agent: { agentPreset: 'super-agent' } };
    assert.throws(() => guard(saExec, { method: 'host.daemon.upgrade' }), err => err?.code === 'super-agent-governance-forbidden');
    assert.throws(() => guard(saExec, { method: 'workspace.sandbox.rebuild' }), err => err?.code === 'super-agent-governance-forbidden');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9 sandbox inspect_image, restart, and rebuild preserve workspace/sessions and recover destroyed containers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v29-sb-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    const at = now();
    const oldCid = '4966c438c190abcd';
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,alias,transport,tags_json,identity,arch,daemon_sha256,docker_ready,tools_json,generation,state,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('h1', OWNER, 'rb-arm64', 'ubuntu@arm64', 'ssh', '[]', 'c'.repeat(64), HostArch.arm64, 'd'.repeat(64), 1, '{}', 1, HostState.ready, at, at);
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,container_id,anchor_path,dsh_workspace_id,generation,state,tombstone,error_code,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`,
    ).run('ws-sb', OWNER, 'rb-sandbox-opencode', 'h1', EnvironmentKind.sandbox, '/home/ubuntu/rb-sandbox', oldCid, '/tmp/anchors/ws-sb', 'dsh-ws-1', 1, EnvironmentState.ready, null, at, at);

    const sandboxes = [{ env_id: 'ws-sb', container_id: oldCid, running: true, status: 'running', image: 'agent-studio-sandbox:rb-opencode-arm64' }];
    const execCalls = [];
    const daemon = makeMockDaemon({
      info: { version: '0.7.0', sha256: 'd'.repeat(64), arch: HostArch.arm64, docker_ready: true, sandbox_root_guard: true },
      resources: { cores: 4, load1: 0.5 },
      sandboxes,
      onExec: async params => {
        execCalls.push(params.argv);
        if (params.argv[0] === 'docker' && params.argv[1] === 'inspect') {
          return { stdout: 'agent-studio-sandbox:rb-opencode-arm64\n', exitCode: 0 };
        }
        return { stdout: `${oldCid}\n`, exitCode: 0 };
      },
    });
    let activeRuns = [{ environment_id: 'ws-sb', state: 'running' }];
    let reconnects = 0;
    const workspaces = {
      dshHome: '/tmp/dsh-home',
      privateRoots: [],
      centralIdentity: null,
      row: (_p, id) => store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(id),
      get: (_p, id) => {
        const r = store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(id);
        return { ...r, connection: { state: ChannelState.connected } };
      },
      close: async () => {},
      connect: async () => { reconnects += 1; },
      updateRebuiltSandbox: (p, id, { containerId = null, generation, errorCode = null } = {}) => (
        generation !== undefined
          ? store.db.prepare('UPDATE workspaces SET container_id=?,generation=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0').run(containerId, generation, errorCode, new Date().toISOString(), id, p, EnvironmentState.ready)
          : store.db.prepare('UPDATE workspaces SET container_id=?,error_code=?,updated_at=? WHERE workspace_id=? AND principal_id=? AND state=? AND tombstone=0').run(containerId, errorCode, new Date().toISOString(), id, p, EnvironmentState.ready)
      ),
    };
    const hosts = { get: () => ({ host_id: 'h1', name: 'rb-arm64', state: HostState.ready, docker_ready: true, identity: 'c'.repeat(64), generation: 1 }) };
    const profiles = { assignedForExecution: () => ({ content: { sandbox_spec: { image: 'agent-studio-sandbox:v2', cpus: 2, memory_mb: 2048 } } }) };
    const daemons = { getClient: () => daemon };
    const coordinator = { list: () => activeRuns };
    const deps = { workspaces, hosts, profiles, daemons, coordinator, store };

    // 1. Inspect image surfaces current container image + profile default
    const imgInfo = await dispatchStudioUxRpc('workspace.sandbox.inspect_image', { workspace_id: 'ws-sb' }, null, OWNER, deps);
    assert.equal(imgInfo.current_image, 'agent-studio-sandbox:rb-opencode-arm64');
    assert.equal(imgInfo.profile_image, 'agent-studio-sandbox:v2');
    assert.equal(imgInfo.suggested_image, 'agent-studio-sandbox:rb-opencode-arm64');

    // 2. Restart refuses when active run is executing (unless force: true)
    await assert.rejects(() => dispatchStudioUxRpc('workspace.sandbox.restart', { workspace_id: 'ws-sb' }, null, OWNER, deps), err => err?.code === 'sandbox-busy');
    activeRuns = [];

    const restarted = await dispatchStudioUxRpc('workspace.sandbox.restart', { workspace_id: 'ws-sb' }, null, OWNER, deps);
    assert.equal(restarted.restarted, true);
    assert.equal(restarted.container_id, oldCid);
    assert.equal(reconnects, 1);
    assert.ok(execCalls.some(a => a[0] === 'docker' && a[1] === 'restart' && a[2] === oldCid));

    // 3. Rebuild requires confirm: true, enforces E6 fail-closed on externally destroyed sandboxes,
    //    and replaces a healthy/stopped container while preserving dsh_workspace_id & anchor_path
    await assert.rejects(() => dispatchStudioUxRpc('workspace.sandbox.rebuild', { workspace_id: 'ws-sb' }, null, OWNER, deps), err => err?.code === 'confirm-required');
    store.db.prepare('UPDATE workspaces SET error_code=? WHERE workspace_id=?').run('container-destroyed-externally', 'ws-sb');
    await assert.rejects(() => dispatchStudioUxRpc('workspace.sandbox.rebuild', { workspace_id: 'ws-sb', image: 'agent-studio-sandbox:v2', confirm: true }, null, OWNER, deps), err => err?.code === 'container-destroyed-externally');
    store.db.prepare('UPDATE workspaces SET error_code=NULL WHERE workspace_id=?').run('ws-sb');
    const rebuilt = await dispatchStudioUxRpc('workspace.sandbox.rebuild', {
      workspace_id: 'ws-sb', image: 'agent-studio-sandbox:v2', confirm: true,
    }, null, OWNER, deps);
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.previous_container_id, oldCid);
    assert.notEqual(rebuilt.container_id, oldCid);
    assert.equal(rebuilt.image, 'agent-studio-sandbox:v2');
    assert.equal(rebuilt.generation, 2);
    assert.equal(reconnects, 2);

    const dbRow = store.db.prepare('SELECT container_id, generation, state, error_code, dsh_workspace_id, anchor_path FROM workspaces WHERE workspace_id=?').get('ws-sb');
    assert.equal(dbRow.container_id, rebuilt.container_id);
    assert.equal(dbRow.generation, 2);
    assert.equal(dbRow.state, EnvironmentState.ready);
    assert.equal(dbRow.error_code, null);
    assert.equal(dbRow.dsh_workspace_id, 'dsh-ws-1');
    assert.equal(dbRow.anchor_path, '/tmp/anchors/ws-sb');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9 EN/ZH i18n symmetry & clean 5-asset ESM compilation for hosts-tab and workspaces-tab', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.en).sort(), Object.keys(INBOX_TEXT.zh).sort());
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: r => { routes.set(r.path, r.handler); return () => routes.delete(r.path); } },
    admit: () => ({ ok: true }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'as-v29-assets-'));
  try {
    assert.equal(routes.size, 5);
    for (const name of ['i18n.mjs', 'hosts-tab.mjs', 'workspaces-tab.mjs', 'profiles-tab.mjs']) {
      let body = null;
      const res = {
        statusCode: 0,
        setHeader() {},
        end(chunk) { body = chunk; },
      };
      routes.get(`/agent-studio-assets/${name}`)({ method: 'GET' }, res);
      assert.equal(res.statusCode, 200);
      const outPath = join(dir, name);
      writeFileSync(outPath, body);
      execFileSync(process.execPath, ['--check', outPath]);
    }
  } finally {
    dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
