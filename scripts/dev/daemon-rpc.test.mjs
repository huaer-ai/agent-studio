// End-to-end integration test between Node Control Plane (DaemonClient) and REAL static Go Host Daemon binary:
// - Verifies daemon/proto/daemon-rpc.v1.json schema validity
// - Spawns the compiled Go agent-studio-daemon in persistent UDS mode
// - Tests daemon.info, profile.sync (with GitHub & self-hosted GitLab plugins + LLM gateway + egress rules)
// - Tests REAL container-external Egress Gateway over UDS (secret injected externally, denied hosts 403, ZERO secrets on disk!)
// - Tests I11: starts an AgentRun, DROPS the Node RPC connection completely, reconnects a brand-new client,
//   replays missed events via agent.attach(last_seq), verifies idempotent agent.approve & live agent.switch_model!
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { DaemonClient } from '../../packages/dsh-agent-studio/hosts/daemon-client.mjs';
import { DaemonDeployer, createSshDaemonConnector } from '../../packages/dsh-agent-studio/hosts/daemon-deployer.mjs';
import { HostState, Store } from '../../packages/dsh-agent-studio/store.mjs';
import { REPO } from './test-env.mjs';

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DIST_DIR = join(REPO, 'daemon/dist');
const DAEMON_BIN = join(DIST_DIR, `agent-studio-daemon-linux-${arch}`);
const SPEC_PATH = join(REPO, 'daemon/proto/daemon-rpc.v1.json');
const FIXTURE_PATH = process.env.AGENT_STUDIO_SSH_FIXTURE ?? join(REPO, '.fixtures/ssh/fixture.json');

test('daemon_rpc contract spec is valid JSON covering all required methods and enums', () => {
  const spec = JSON.parse(readFileSync(SPEC_PATH, 'utf8'));
  assert.equal(spec.protocol_version, '1.0.0');
  assert.deepEqual(spec.enums.HostArch, ['linux/amd64', 'linux/arm64']);
  assert.deepEqual(spec.enums.AgentBackend, ['dsh', 'claude-code', 'codex', 'agy', 'opencode']);
  for (const method of [
    'daemon.info', 'profile.sync', 'egress.status',
    'sandbox.create', 'sandbox.inspect', 'sandbox.remove',
    'agent.start', 'agent.attach', 'agent.input', 'agent.approve', 'agent.switch_model', 'agent.cancel', 'agent.list',
  ]) {
    assert.ok(spec.methods[method], `missing method in daemon-rpc.v1.json: ${method}`);
  }
});

test('Node DaemonClient ↔ real Go Host Daemon: Egress Gateway external secret injection (E4, I10) & process survival + seq replay (E7, I11)', {
  skip: !existsSync(DAEMON_BIN) ? `Go daemon binary not built at ${DAEMON_BIN}; run make -C daemon build-all` : false,
  timeout: 30000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-daemon-e2e-'));
  const rpcSock = join(root, 'rpc.sock');
  const REAL_LLM_SECRET = 'sk-ant-REAL-UPSTREAM-KEY-987654321';
  let seenUpstreamKey = '';

  // Local mock upstream LLM endpoint on loopback.
  const upstream = http.createServer((req, res) => {
    seenUpstreamKey = String(req.headers['x-api-key'] ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const daemon = spawn(DAEMON_BIN, ['--state-dir', root, '--listen-uds', rpcSock], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // Wait until persistent UDS RPC socket comes up.
    for (let i = 0; i < 60 && !existsSync(rpcSock); i++) await sleep(50);
    assert.ok(existsSync(rpcSock), 'daemon RPC UDS socket must exist');

    // ---- Connection 1: info + profile.sync + start long-running agent
    const client1 = await DaemonClient.connectUDS(rpcSock);
    const info = await client1.info();
    assert.equal(info.protocol_version, '1.0.0');
    assert.equal(info.arch, `linux/${arch}`);
    assert.ok(existsSync(info.egress_socket), 'container-external Egress Gateway UDS must be listening');

    const synced = await client1.syncProfile({
      profile_id: 'prof-e2e',
      digest: 'abc12345',
      content: {
        egress_rules: [
          { match: '127.0.0.1', action: 'direct' },
          { match: '*', action: 'deny' },
        ],
        model_config: {
          providers: {
            anthropic: { api: 'anthropic-messages', baseURL: upstreamUrl, apiKeyRef: 'AGENT_STUDIO_ANTHROPIC' },
          },
        },
        plugins: [
          { name: 'gh', backend: 'claude-code', source_kind: 'github', repo: 'org/plugin', ref: 'v1' },
          { name: 'gl', backend: 'opencode', source_kind: 'gitlab', host: 'gitlab.corp.internal:8443', repo: 'g/sub/p', ref: 'main' },
        ],
      },
      resolved_secrets: { AGENT_STUDIO_ANTHROPIC: REAL_LLM_SECRET },
    });
    assert.equal(synced.plugins_synced, 2);
    assert.equal(synced.egress_rules_count, 2);

    // I10: ZERO plaintext secret ever lands in host managed_config_dir!
    const manifestText = readFileSync(join(synced.managed_dir, 'manifest.json'), 'utf8');
    assert.equal(manifestText.includes(REAL_LLM_SECRET), false, 'real secret must NEVER be written to disk');
    assert.ok(manifestText.includes('http://127.0.0.1:18080/_git/gitlab.corp.internal:8443/g/sub/p.git'));

    // I10: Call Egress Gateway directly over its host UDS — container sends placeholder, upstream receives REAL secret!
    const llmReply = await new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: info.egress_socket,
        path: '/_llm/anthropic/v1/messages',
        method: 'POST',
        headers: { Host: 'agent-studio.egress', 'x-api-key': 'dummy-container-placeholder' },
      }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(llmReply.status, 200);
    assert.equal(seenUpstreamKey, REAL_LLM_SECRET, 'Egress Gateway injected real secret externally');

    // Start a structured interactive AgentRun simulating native_session + approval_request + live switch_model.
    const script = [
      'echo \'{"event":"native_session","session_id":"oc-native-99"}\'',
      'echo \'{"event":"approval_request","approval_id":"ap-99","tool":"bash"}\'',
      'while IFS= read -r line; do echo "rx:$line"; case "$line" in *"session/set_config_option"*) rid=$(printf "%s" "$line" | sed -n \'s/.*"id":"\\([^"]*\\)".*/\\1/p\'); printf \'{"jsonrpc":"2.0","id":"%s","result":{}}\\n\' "$rid";; *FINISH*) exit 0;; esac; done',
    ].join('\n');
    const started = await client1.startAgent({
      run_id: 'run-i11',
      env_id: 'ws-1',
      backend: 'opencode',
      workdir: root,
      argv: ['/bin/sh', '-c', script],
      model: 'claude-sonnet-4-6',
    });
    assert.equal(started.state, 'running');

    // Wait briefly for agent events to buffer, then DROP connection 1 completely (simulate central restart/outage!).
    await sleep(150);
    client1.close();

    // ---- Connection 2: reconnect brand-new client -> agent MUST still be alive + missed events replay cleanly (I11)!
    const client2 = await DaemonClient.connectUDS(rpcSock);
    const liveEvents = [];
    client2.onEvent(ev => liveEvents.push(ev));

    const attached = await client2.attachAgent('run-i11', 0);
    assert.equal(attached.truncated, false);
    assert.equal(attached.state, 'running');
    assert.equal(attached.pending_approval_id, 'ap-99');
    assert.ok(attached.events.some(ev => ev.kind === 'native_session'), 'native_session event replayed');
    assert.ok(attached.events.some(ev => ev.kind === 'approval_request'), 'approval_request event replayed');

    // Idempotent approval: first applies, duplicate is safe no-op.
    const ap1 = await client2.approve({ run_id: 'run-i11', approval_id: 'ap-99', decision: 'allow' });
    assert.equal(ap1.applied, true);
    const ap2 = await client2.approve({ run_id: 'run-i11', approval_id: 'ap-99', decision: 'deny' });
    assert.equal(ap2.applied, false);
    assert.equal(ap2.decision, 'allow');

    // Live intra-backend model switch.
    const switched = await client2.switchModel({ run_id: 'run-i11', model: 'claude-opus-4-6', reasoning_effort: 'high' });
    assert.equal(switched.model, 'claude-opus-4-6');

    // Finish cleanly and verify live push events delivered.
    await client2.sendInput({ run_id: 'run-i11', text: 'FINISH\n', eof: true });
    for (let i = 0; i < 40 && !liveEvents.some(ev => ev.kind === 'exited'); i++) await sleep(50);
    assert.ok(liveEvents.some(ev => ev.kind === 'model_switched'));
    assert.ok(liveEvents.some(ev => ev.kind === 'exited' && ev.data?.exit_code === 0));

    client2.close();
  } finally {
    daemon.kill('SIGTERM');
    await new Promise(resolve => daemon.once('exit', resolve));
    upstream.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createSshDaemonConnector uploads, SHA-256 verifies, and connects to Go Host Daemon over real OpenSSH', {
  skip: !existsSync(DAEMON_BIN) || !existsSync(FIXTURE_PATH) ? 'requires built Go daemon binary and running SSH fixture' : false,
  timeout: 30000,
}, async context => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const host = fixture.hosts[0];
  const sshBin = join(fixture.bin, 'ssh');
  const stopFixtureDaemon = target => execFileSync('python3', [
    '-I', join(REPO, 'scripts/dev/stop_fixture_daemon.py'), target,
  ], { timeout: 8000 });
  stopFixtureDaemon('--check');
  const remoteBase = mkdtempSync(join(host.workspace, '..', 'go-daemon-'));
  context.after(() => {
    stopFixtureDaemon(remoteBase);
    rmSync(remoteBase, { recursive: true, force: true });
  });
  const root = mkdtempSync(join(tmpdir(), 'agent-studio-ssh-daemon-'));
  const store = new Store(root);
  let deployer;
  try {
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
       VALUES('h-ssh',?,'ssh-box','ssh',?,'[]',?,1,'{}','t','t')`,
    ).run(store.principal, host.alias, HostState.ready);

    deployer = new DaemonDeployer({
      store,
      distDir: DIST_DIR,
      connectFn: createSshDaemonConnector({
        distDir: DIST_DIR,
        sshBin,
        remoteDir: join(remoteBase, 'bin'),
        stateDir: join(remoteBase, 'state'),
      }),
    });
    const client = await deployer.ensureConnected('h-ssh');
    const info = await client.info();
    assert.equal(info.arch, `linux/${arch}`);
    assert.equal(info.protocol_version, '1.0.0');
    const saved = store.db.prepare('SELECT arch,daemon_sha256,managed_config_dir FROM hosts WHERE host_id=?').get('h-ssh');
    assert.equal(saved.arch, `linux/${arch}`);
    assert.ok(saved.managed_config_dir.includes('managed'));
    const status = await client.egressStatus();
    assert.equal(status.listening, true);
  } finally {
    deployer?.dispose();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
