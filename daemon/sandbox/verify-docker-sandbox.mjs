#!/usr/bin/env node
// Real-host & real-Docker (--network none) end-to-end verification for Go Host Daemon + Egress Gateway.
// Exercises I10 (zero secrets in disk/env, default-deny, host-side /_llm/ and /_mcp/ secret injection),
// I11 (managed AgentRun monotonic seq replay), and Docker sandbox create/list/inspect/remove lifecycle.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { waitForBridgeReady } from './bridge-ready.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RPC_CONTRACT = JSON.parse(readFileSync(new URL('../proto/daemon-rpc.v1.json', import.meta.url), 'utf8'));
const [RUN_RUNNING, RUN_COMPLETED] = RPC_CONTRACT.enums.RunState;

function connectDaemonUDS(sockPath) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.off('error', reject);
      const pending = new Map();
      let nextId = 1;
      const rl = createInterface({ input: sock, crlfDelay: Infinity });
      rl.on('line', line => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(`${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        }
      });
      const call = (method, params) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        sock.write(`${JSON.stringify(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params })}\n`);
      });
      resolve({
        closed: false,
        info: () => call('daemon.info'),
        syncProfile: p => call('profile.sync', p),
        createSandbox: p => call('sandbox.create', p),
        listSandboxes: () => call('sandbox.list', {}),
        inspectSandbox: container_id => call('sandbox.inspect', { container_id }),
        removeSandbox: (container_id, force = true) => call('sandbox.remove', { container_id, force }),
        startAgent: p => call('agent.start', p),
        attachAgent: (run_id, last_seq = 0) => call('agent.attach', { run_id, last_seq }),
        close() { this.closed = true; rl.close(); sock.destroy(); },
      });
    });
  });
}

const execFileAsync = promisify(execFile);
const HTTP_TIMEOUT_MS = 10_000;
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const argv = process.argv.slice(2);
const noDocker = argv.includes('--no-docker');
const imageArgIdx = argv.indexOf('--image');
const SANDBOX_IMAGE = imageArgIdx >= 0 ? argv[imageArgIdx + 1] : (process.env.SANDBOX_IMAGE || 'agent-studio-sandbox:local');
const DAEMON_BIN = join(REPO, 'daemon/dist', process.arch === 'arm64' ? 'agent-studio-daemon-linux-arm64' : 'agent-studio-daemon-linux-amd64');

const SECRET_LLM = 'sk-host-only-llm-secret-do-not-leak-9f3a';
const SECRET_MCP = 'mcp-host-only-token-do-not-leak-7c2b';

function collectStrings(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectStrings(full));
    else out.push({ path: full, body: readFileSync(full, 'utf8') });
  }
  return out;
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function httpProxyAttempt(proxyHost, proxyPort, targetUrl) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxyHost, port: proxyPort, method: 'GET', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), path: targetUrl, headers: { Host: new URL(targetUrl).host } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function docker(...args) {
  // The mock upstream lives on this event loop; never block it waiting for docker exec.
  const { stdout } = await execFileAsync('docker', args, { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  return stdout.trim();
}

function dockerExec(containerId, ...args) {
  return docker('exec', containerId, ...args);
}

function curlCode(containerId, ...args) {
  // Bound the in-container process too: killing the Docker CLI alone need not stop curl.
  return dockerExec(containerId, 'curl', '-sS', '--connect-timeout', '3', '--max-time', String(HTTP_TIMEOUT_MS / 1000),
    '-o', '/dev/null', '-w', '%{http_code}', ...args);
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) await new Promise(r => setTimeout(r, 40));
  assert.ok(existsSync(filePath), `timed out waiting for ${filePath}`);
}

function probeBridge(containerId, timeout) {
  return execFileAsync('docker', ['exec', containerId, 'node', '-e', `
    const s = require('node:net').createConnection({ host: '127.0.0.1', port: 18080, timeout: 500 });
    s.on('connect', () => s.destroy());
    s.on('error', err => { console.error(err.message); process.exitCode = 1; });
    s.on('timeout', () => s.destroy(new Error('socket timed out')));
  `], { timeout, killSignal: 'SIGKILL' });
}

async function waitForRunDone(client, runId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let att;
  while (Date.now() < deadline) {
    att = await client.attachAgent(runId, 0);
    if (att.state !== RUN_RUNNING) return att;
    await new Promise(r => setTimeout(r, 100));
  }
  return att;
}

async function main() {
  assert.ok(existsSync(DAEMON_BIN), `Go Host Daemon binary missing: ${DAEMON_BIN} (run: make -C daemon verify-static)`);
  const work = mkdtempSync(join(tmpdir(), 'as-deploy-e2e-'));
  const stateDir = join(work, 'daemon-state');
  const projectDir = join(work, 'project');
  const sockPath = join(work, 'daemon.sock');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'sentinel.txt'), 'host-project-must-survive\n');
  writeFileSync(join(projectDir, 'existing.txt'), 'before-edit\n', { mode: 0o644 });
  chmodSync(join(projectDir, 'existing.txt'), 0o644);

  const observed = { llmAuth: null, mcpToken: null };
  const upstream = http.createServer((req, res) => {
    if (req.url?.startsWith('/v1/models')) {
      observed.llmAuth = req.headers.authorization ?? null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, route: 'llm' }));
      return;
    }
    if (req.url?.startsWith('/mcp/tools')) {
      observed.mcpToken = req.headers['x-mcp-token'] ?? null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, route: 'mcp' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const daemonProc = spawn(DAEMON_BIN, ['--state-dir', stateDir, '--listen-uds', sockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let daemonErr = '';
  daemonProc.stderr.on('data', chunk => { daemonErr += chunk; });

  let client;
  let bridgeProc;
  let containerId;
  try {
    await waitForFile(sockPath, 8000);
    client = await connectDaemonUDS(sockPath);

    const info = await client.info();
    console.log(`[PASS] daemon.info: version=${info.version} arch=${info.arch} docker.available=${info.docker.available} rootless=${info.docker.rootless}`);

    const syncRes = await client.syncProfile({
      profile_id: 'deploy-e2e-profile',
      digest: 'deploy-e2e-v1',
      content: {
        egress_rules: [
          { match: upstream.address().address, action: 'llm_gateway' },
          { match: 'allowed.example.invalid', action: 'direct' },
        ],
        model_config: {
          providers: {
            testllm: {
              api: 'openai-responses',
              baseURL: `http://127.0.0.1:${upPort}`,
              apiKeyRef: 'AGENT_STUDIO_TEST_LLM_KEY',
              models: ['gpt-5.4'],
            },
          },
        },
        mcp_servers: {
          testmcp: {
            transport: 'http',
            url: `http://127.0.0.1:${upPort}/mcp`,
            credentials: { 'X-Mcp-Token': 'AGENT_STUDIO_TEST_MCP_TOKEN' },
          },
        },
        skills: ['kernel-map'],
        plugins: [
          { name: 'gh-plug', source_kind: 'github', repo: 'deepseek-ai/example', ref: 'main' },
          { name: 'gl-plug', source_kind: 'gitlab', host: 'gitlab.corp.internal', repo: 'infra/tools', ref: 'main' },
        ],
        secrets: ['AGENT_STUDIO_TEST_LLM_KEY', 'AGENT_STUDIO_TEST_MCP_TOKEN'],
      },
      resolved_secrets: {
        AGENT_STUDIO_TEST_LLM_KEY: SECRET_LLM,
        AGENT_STUDIO_TEST_MCP_TOKEN: SECRET_MCP,
      },
    });
    assert.equal(syncRes.plugins_synced, 2);

    // I10: verify managed_config_dir contains ZERO secrets on disk.
    const diskFiles = collectStrings(info.managed_config_dir);
    assert.ok(diskFiles.length >= 3, 'managed_config_dir must materialize sanitized manifest/models/mcp/plugins');
    for (const f of diskFiles) {
      assert.equal(f.body.includes(SECRET_LLM), false, `LLM secret leaked to ${f.path}`);
      assert.equal(f.body.includes(SECRET_MCP), false, `MCP secret leaked to ${f.path}`);
    }
    console.log(`[PASS] I10 managed_config_dir (${diskFiles.length} sanitized files, 0 secrets on disk)`);

    if (!noDocker && info.docker.available) {
      // Use a host-created repository with an existing tracked file. No safe.directory override.
      await execFileAsync('git', ['-C', projectDir, 'init', '-q']);
      await execFileAsync('git', ['-C', projectDir, 'add', '--', 'existing.txt']);
      if (!info.docker.rootless && process.geteuid() === 0) {
        // Model a developer-owned checkout for a root-run daemon dropping to UID 10001.
        // Only this disposable host fixture changes owner, never a caller's project.
        await execFileAsync('chown', ['-R', `10001:${process.getegid()}`, '--', projectDir]);
      }
      const created = await client.createSandbox({
        env_id: 'deploy-e2e-1',
        name: 'deploy-e2e',
        workspace_root: projectDir,
        image: SANDBOX_IMAGE,
        cpus: 2,
        memory_mb: 1024,
        pids_limit: 256,
      });
      containerId = created.container_id;
      assert.equal(created.network_mode, 'none', 'container MUST run with --network none');
      console.log(`[PASS] sandbox.create: container=${containerId.slice(0, 12)} network=none rootless=${created.rootless}`);

      const listed = await client.listSandboxes();
      assert.ok(listed.containers.some(c => c.env_id === 'deploy-e2e-1' && c.running), 'sandbox.list must discover running container by label');
      console.log('[PASS] sandbox.list: labeled container discovered');

      const uid = await dockerExec(containerId, 'id', '-u');
      if (created.rootless) {
        assert.equal(uid, '0', 'rootless sandbox maps container UID 0 to unprivileged host user');
      } else {
        assert.match(uid, /^[1-9]\d*$/, 'rootful sandbox commands must run as a non-root user');
      }
      const userInfo = JSON.parse(await dockerExec(containerId, 'node', '-e', 'console.log(JSON.stringify(require("node:os").userInfo()))'));
      assert.ok(userInfo.username && userInfo.homedir === '/var/lib/agent-studio/state', `unexpected os.userInfo(): ${JSON.stringify(userInfo)}`);
      const pyUser = await dockerExec(containerId, 'python3', '-c', 'import getpass; print(getpass.getuser())');
      assert.equal(pyUser, userInfo.username, 'Python getpass.getuser() must match os.userInfo().username');

      const mounts = JSON.parse(await docker('inspect', '--format', '{{json .Mounts}}', containerId));
      for (const [path, writable] of [['/etc/agent-studio/managed', false], ['/run/agent-studio', false],
        ['/etc/passwd', false], ['/etc/group', false], ['/var/lib/agent-studio/state', true], ['/workspace', true]]) {
        assert.equal(mounts.find(m => m.Destination === path)?.RW, writable, `expected ${path} mounted ${writable ? 'rw' : 'ro'}`);
      }
      // Verify real in-container file ops: edit existing 0644 file, create nested subdir & 0600 files (cleaned by host rmSync),
      // git status without dubious ownership, and read-only enforcement on /run/agent-studio & /etc/agent-studio/managed.
      await dockerExec(containerId, '/bin/sh', '-ec', `
        test "$AGENT_STUDIO_STATE_DIR" = /var/lib/agent-studio/state
        mkdir -p "$AGENT_STUDIO_STATE_DIR/sub"
        printf 'state-ok' > "$AGENT_STUDIO_STATE_DIR/sub/private-state"
        chmod 600 "$AGENT_STUDIO_STATE_DIR/sub/private-state"
        test "$(cat "$AGENT_STUDIO_STATE_DIR/sub/private-state")" = state-ok
        printf 'after-edit\\n' > /workspace/existing.txt
        mkdir -p /workspace/nested/sub
        printf 'nested-ok' > /workspace/nested/sub/priv.txt
        chmod 600 /workspace/nested/sub/priv.txt
        test "$(git -C /workspace status --porcelain -- existing.txt)" = 'AM existing.txt'
        if ( : > /run/agent-studio/should-fail ) 2>/dev/null; then echo 'egress dir writable!' >&2; exit 2; fi
        if ( : > /etc/agent-studio/managed/should-fail ) 2>/dev/null; then echo 'managed dir writable!' >&2; exit 2; fi
      `);
      if (created.rootless) {
        await dockerExec(containerId, '/bin/sh', '-ec', 'if ( : > /etc/should-fail ) 2>/dev/null; then echo "rootless rootfs writable!" >&2; exit 2; fi');
      }
      assert.equal(readFileSync(join(projectDir, 'existing.txt'), 'utf8'), 'after-edit\n');
      assert.equal(readFileSync(join(projectDir, 'nested/sub/priv.txt'), 'utf8'), 'nested-ok');
      rmSync(join(projectDir, 'nested'), { recursive: true });
      console.log(`[PASS] sandbox uid=${uid} (${userInfo.username}): os.userInfo/getpass/git/0644 edit/nested 0600 + ro mounts verified`);

      // Assertion 1: Zero secrets in container env or mounted /etc/agent-studio/managed.
      const envDump = await dockerExec(containerId, '/bin/sh', '-ec', 'env && cat /etc/agent-studio/managed/*.json');
      assert.equal(envDump.includes(SECRET_LLM), false, 'LLM secret leaked inside container!');
      assert.equal(envDump.includes(SECRET_MCP), false, 'MCP secret leaked inside container!');
      console.log('[PASS] I10 inside container: 0 secrets in container env or /etc/agent-studio/managed');

      // Assertion 2: Physical --network none isolation blocks direct public & LAN TCP egress.
      assert.equal(await docker('inspect', '--format', '{{.HostConfig.NetworkMode}}', containerId), 'none');
      for (const host of ['1.1.1.1', '192.168.1.1']) {
        const netCheck = await dockerExec(containerId, 'node', '-e', `
          const s = require('node:net').createConnection({ host: process.argv[1], port: 443, timeout: 1500 });
          s.on('connect', () => { console.error('unexpected direct egress'); process.exit(2); });
          s.on('error', e => console.log('BLOCKED:' + e.code));
          s.on('timeout', () => { console.log('BLOCKED:TIMEOUT'); s.destroy(); });
        `, host);
        assert.ok(netCheck.startsWith('BLOCKED:'), `expected --network none to block direct egress, got: ${netCheck}`);
        console.log(`[PASS] I10 physical isolation (--network none): ${host} ${netCheck}`);
      }

      // Wait for PID 1 `uds-bridge` to listen on 127.0.0.1:18080 before issuing HTTP requests.
      await waitForBridgeReady(timeout => probeBridge(containerId, timeout));

      // Assertion 3: Container uds-bridge -> host Egress Gateway injects real secrets & enforces default-deny.
      const llmCode = await curlCode(containerId, '--noproxy', '*', 'http://127.0.0.1:18080/_llm/testllm/v1/models');
      const mcpCode = await curlCode(containerId, '--noproxy', '*', 'http://127.0.0.1:18080/_mcp/testmcp/tools');
      const denyCode = await curlCode(containerId, '--noproxy', '', '-x', 'http://127.0.0.1:18080', 'http://blocked.example.com/secret');
      assert.equal(llmCode, '200', `LLM gateway failed with HTTP ${llmCode}`);
      assert.equal(mcpCode, '200', `MCP gateway failed with HTTP ${mcpCode}`);
      assert.equal(denyCode, '403', `expected default-deny HTTP 403, got ${denyCode}`);
      assert.equal(observed.llmAuth, `Bearer ${SECRET_LLM}`, 'Egress Gateway must inject LLM Bearer secret outside container');
      assert.equal(observed.mcpToken, SECRET_MCP, 'Egress Gateway must inject MCP token outside container');
      console.log('[PASS] I10 inside-container UDS bridge -> Egress Gateway: host-side LLM & MCP secret injection + 403 default-deny verified');

      // Assertion 4: Managed AgentRun inside real container with monotonic seq replay (I11).
      const started = await client.startAgent({
        run_id: 'deploy-container-run-1',
        env_id: 'deploy-e2e-1',
        backend: 'codex',
        workdir: '/workspace',
        container_id: containerId,
        argv: ['/bin/sh', '-c', 'cat /workspace/sentinel.txt && echo sandbox-run-ok'],
      });
      assert.equal(started.state, RUN_RUNNING);
      const attached = await waitForRunDone(client, 'deploy-container-run-1', 15000);
      assert.equal(attached.state, RUN_COMPLETED, 'container AgentRun must finish');
      let lastSeq = 0;
      for (const event of attached.events) {
        assert.ok(Number.isSafeInteger(event.seq) && event.seq > lastSeq, 'replayed seq must strictly increase');
        lastSeq = event.seq;
      }
      assert.equal(lastSeq, attached.last_seq);
      const output = attached.events.map(e => e.data?.text ?? '').join('\n');
      assert.ok(output.includes('host-project-must-survive') && output.includes('sandbox-run-ok'), `unexpected container run output: ${output}`);
      console.log(`[PASS] I11 in-container AgentRun: seq replay (${attached.last_seq} events) verified`);

      // Assertion 5: sandbox.remove destroys container without touching host project files.
      await client.removeSandbox(containerId, true);
      const after = await client.inspectSandbox(containerId);
      assert.equal(after.exists, false);
      containerId = null;
      assert.equal(readFileSync(join(projectDir, 'sentinel.txt'), 'utf8').trim(), 'host-project-must-survive');
      console.log('[PASS] sandbox.remove: container removed, host project untouched');

      // Assertion 6 (I15 / SEC-P1-2): Real Docker :ro Verifier enforces Linux VFS EROFS & read-only ro/egress.sock.
      const roCreated = await client.createSandbox({
        env_id: 'deploy-ro-verify-1', owner: 'deploy-verify', generation: 1, name: 'deploy-ro-verify',
        workspace_root: projectDir, workspace_read_only: true, image: SANDBOX_IMAGE,
      });
      assert.equal(roCreated.workspace_read_only, true, 'daemon must confirm workspace_read_only');
      containerId = roCreated.container_id;
      await waitForBridgeReady(timeout => probeBridge(containerId, timeout));
      const roWrite = await dockerExec(containerId, '/bin/sh', '-c', 'printf tamper > /workspace/tamper.txt 2>&1 || echo EROFS_BLOCKED');
      assert.ok(roWrite.includes('EROFS_BLOCKED'), `expected :ro /workspace write failure, got: ${roWrite}`);
      assert.equal(existsSync(join(projectDir, 'tamper.txt')), false, ':ro verifier must never write to host workspace');
      assert.equal(await curlCode(containerId, '--noproxy', '*', 'http://127.0.0.1:18080/_llm/testllm/v1/models'), '200', ':ro verifier must allow /_llm/');
      assert.equal(await curlCode(containerId, '--noproxy', '*', 'http://127.0.0.1:18080/_mcp/testmcp/tools'), '403', ':ro verifier must reject /_mcp/ via ro/egress.sock');
      await client.removeSandbox(containerId, true);
      containerId = null;
      console.log('[PASS] I15/SEC-P1-2 real Docker :ro Verifier: EROFS write-block + ro/egress.sock (/_llm/ 200, /_mcp/ 403) verified');
    } else {
      // No dockerd mode: still verify live `agent-studio-daemon uds-bridge` -> `egress.sock` secret injection + default-deny!
      const bridgePort = 18080 + (process.pid % 500);
      bridgeProc = spawn(DAEMON_BIN, ['uds-bridge', '--listen', `127.0.0.1:${bridgePort}`, '--socket', info.egress_socket], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise(r => setTimeout(r, 350));

      const llmRes = await httpGet(`http://127.0.0.1:${bridgePort}/_llm/testllm/v1/models`);
      assert.equal(llmRes.status, 200);
      assert.equal(observed.llmAuth, `Bearer ${SECRET_LLM}`);
      const mcpRes = await httpGet(`http://127.0.0.1:${bridgePort}/_mcp/testmcp/tools`);
      assert.equal(mcpRes.status, 200);
      assert.equal(observed.mcpToken, SECRET_MCP);
      const deniedRes = await httpProxyAttempt('127.0.0.1', bridgePort, 'http://blocked.example.com/secret');
      assert.equal(deniedRes.status, 403, `expected default-deny 403, got ${deniedRes.status}`);
      console.log('[PASS] uds-bridge -> Egress Gateway (no-docker mode): LLM & MCP host-side secret injection + 403 default-deny verified');
    }

    // Non-destructive live check of installed real CLIs through Go Host Daemon Supervisor.
    const detectedClis = [];
    for (const [backend, bin] of [['dsh', 'dsh'], ['claude-code', 'claude'], ['codex', 'codex'], ['agy', 'agy'], ['opencode', 'opencode']]) {
      let path = '';
      try { path = (await execFileAsync('which', [bin], { encoding: 'utf8', timeout: 3000 })).stdout.trim(); } catch (err) {
        if (err.code !== 1) throw err;
      }
      if (!path) continue;
      const runId = `cli-probe-${backend}`;
      await client.startAgent({ run_id: runId, env_id: 'cli-probe', backend, workdir: work, argv: [path, '--version'] });
      const att = await waitForRunDone(client, runId, 10000);
      const ver = att.events.map(e => e.data?.text ?? '').join(' ').trim();
      assert.equal(att.state, RUN_COMPLETED, `${backend} --version failed: ${ver}`);
      detectedClis.push(`${backend}=${ver}`);
    }
    const coverage = detectedClis.length === 5 ? 'PASS' : detectedClis.length ? 'PARTIAL' : 'SKIP';
    console.log(`[${coverage}] Go Host Daemon managed CLI probes (${detectedClis.length}/5): ${detectedClis.join(' | ') || 'no supported CLI installed on host'}`);
  } finally {
    if (containerId && client && !client.closed) {
      try { await client.removeSandbox(containerId, true); } catch (err) { console.error('cleanup removeSandbox failed:', err.message); }
    }
    if (bridgeProc) bridgeProc.kill('SIGTERM');
    if (client) client.close();
    daemonProc.kill('SIGTERM');
    await new Promise(r => daemonProc.once('exit', r));
    upstream.close();
    rmSync(work, { recursive: true, force: true });
    if (daemonErr.trim()) console.error('daemon stderr:', daemonErr.trim());
  }
}

main().catch(err => {
  console.error('[FAIL] verify-docker-sandbox:', err?.stack ?? err);
  process.exit(1);
});
