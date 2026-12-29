// #31 SC-07 4-tier real Go Host Daemon + Sidebar HTTP + headless Chromium verification & 2 MiB transfer baseline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';
import { buildRouterEntry } from '../providers/workspace-helpers.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { installSidebarBridge } from '../sidebar/bridge.mjs';
import { WorkspaceTransfers } from './file-transfer.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64';
const DAEMON_BIN = join(REPO, 'daemon', 'dist', `agent-studio-daemon-linux-${ARCH}`);
const RTTS = [0, 30, 100, 200];
const ITERATIONS = 20;
const TWO_MIB = 2 * 1024 * 1024;
const SMALL_TEXT = `${'SC-07 seventy-one byte payload for real Go Host Daemon latency checks!\n'}`.slice(0, 71);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const percentile = (vals, p) => {
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const round = v => Math.round(v * 10) / 10;

function spawnDelayedDaemon(halfRttMs) {
  const child = spawn(DAEMON_BIN, ['rpc'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let deliver = () => {};
  let notifyClose = () => {};
  let outChain = Promise.resolve();
  let inChain = Promise.resolve();
  const sentMethods = [];
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

  rl.on('line', line => {
    const deliverAt = performance.now() + halfRttMs;
    if (halfRttMs <= 0) { deliver(line); return; }
    inChain = inChain.then(async () => {
      const rem = deliverAt - performance.now();
      if (rem > 0) await sleep(rem);
      deliver(line);
    });
  });
  child.once('close', code => { inChain.then(() => notifyClose(`daemon exited ${code}`)); });

  const daemon = DaemonClient.fromTransport({
    onLine: fn => { deliver = fn; },
    onClose: fn => { notifyClose = fn; },
    sendLine: line => {
      const parsed = JSON.parse(line);
      if (parsed.method) sentMethods.push(parsed.method);
      if (halfRttMs <= 0) {
        if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
        return;
      }
      const arriveAt = performance.now() + halfRttMs;
      outChain = outChain.then(async () => {
        const rem = arriveAt - performance.now();
        if (rem > 0) await sleep(rem);
        if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
      });
    },
    close: () => {
      rl.close();
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    },
  });
  return {
    daemon,
    takeRpcMethods: () => sentMethods.splice(0),
    close: async () => {
      daemon.close();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise(resolve => child.once('exit', resolve));
      }
    },
  };
}

function createSidebarTestServer() {
  const exact = new Map();
  const prefixes = new Map();
  const webServer = {
    exact,
    prefixes,
    register(route) {
      if (route.kind === 'exact') exact.set(route.path, route);
      else prefixes.set(route.path, route);
      return () => {
        if (route.kind === 'exact') exact.delete(route.path);
        else prefixes.delete(route.path);
      };
    },
    registerUpgrade() { return () => {}; },
  };
  exact.set('/sidebar/write', { kind: 'exact', path: '/sidebar/write', handler() { throw new Error('unexpected write fallback'); } });
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/sc07-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>ok</body></html>');
      return;
    }
    const hit = exact.get(pathname);
    if (hit) return void (await hit.handler(req, res));
    res.writeHead(404);
    res.end();
  });
  return { webServer, server };
}

async function runHttpScenario({ baseUrl, sessionId, anchor, takeRpcMethods }) {
  const postJson = async (method, payload) => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/sidebar/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, ...payload }),
    });
    const elapsed = performance.now() - t0;
    assert.equal(res.status, 200, `${method} returned HTTP ${res.status}`);
    const rawLen = res.headers.get('content-length');
    const body = await res.json();
    assert.equal(body.ok, true, `${method} ok !== true`);
    return { value: body.value, elapsed, contentLength: rawLen === null ? null : Number(rawLen), rpcs: takeRpcMethods() };
  };

  const writeCas = async (relPath, text, mtimeMs) => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/sidebar/write?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(`${anchor}/${relPath}`)}&expectedMtimeMs=${encodeURIComponent(String(mtimeMs))}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: text,
    });
    const elapsed = performance.now() - t0;
    assert.equal(res.status, 200, `/sidebar/write returned HTTP ${res.status}`);
    const rawLen = res.headers.get('content-length');
    const body = await res.json();
    assert.equal(body.ok, true);
    return { value: body.value, elapsed, contentLength: rawLen === null ? null : Number(rawLen), rpcs: takeRpcMethods() };
  };

  let curMtime = (await postJson('fs.read', { path: 'save.txt' })).value.mtimeMs;
  const ops = {
    root: async () => {
      const r = await postJson('fs.tree', { path: '.' });
      assert.ok(r.contentLength > 0);
      assert.deepEqual(r.rpcs, ['fs.workspaceList']);
      return r.elapsed;
    },
    child: async () => {
      const r = await postJson('fs.tree', { path: 'src' });
      assert.ok(r.contentLength > 0);
      assert.deepEqual(r.rpcs, ['fs.workspaceList']);
      return r.elapsed;
    },
    smallRead: async () => {
      const r = await postJson('fs.read', { path: 'small.txt' });
      assert.equal(r.value.content, SMALL_TEXT);
      assert.ok(r.contentLength > 0);
      assert.deepEqual(r.rpcs, ['fs.workspaceRead']);
      return r.elapsed;
    },
    largeRead: async () => {
      const r = await postJson('fs.read', { path: 'large.txt' });
      assert.equal(r.value.kind, 'text');
      assert.equal(r.value.size, TWO_MIB);
      assert.equal(r.value.content.length, TWO_MIB);
      assert.deepEqual(r.rpcs, ['fs.workspaceRead']);
      return r.elapsed;
    },
    save: async i => {
      const body = `saved-${String(i).padStart(4, '0')}-${'x'.repeat(55)}\n`;
      const r = await writeCas('save.txt', body, curMtime);
      curMtime = r.value.mtimeMs;
      assert.ok(r.contentLength > 0);
      assert.deepEqual(r.rpcs, ['fs.workspaceWrite']);
      return r.elapsed;
    },
    search: async () => {
      const r = await postJson('fs.search', { query: 'file-25' });
      assert.equal(r.value.matches.length, 1);
      assert.ok(r.contentLength > 0);
      assert.deepEqual(r.rpcs, ['fs.search']);
      return r.elapsed;
    },
  };

  const row = {};
  for (const [name, fn] of Object.entries(ops)) {
    const samples = [];
    for (let i = 0; i < ITERATIONS + 2; i += 1) {
      const ms = await fn(i);
      if (i >= 2) samples.push(ms);
    }
    row[name] = { p50: round(percentile(samples, 50)), p95: round(percentile(samples, 95)) };
  }
  return row;
}

test('#31 SC-07: real Go Host Daemon 4-tier single-RPC scaling (list, 71B read, 2MiB transfer baseline, write CAS, search)', async t => {
  assert.ok(existsSync(DAEMON_BIN), `missing built daemon binary ${DAEMON_BIN}`);
  const root = mkdtempSync(join(tmpdir(), 'as-sc07-target-'));
  const anchor = mkdtempSync(join(tmpdir(), 'as-sc07-anchor-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(anchor, { recursive: true, force: true });
  });

  mkdirSync(join(root, 'src', 'nested-dir-a'), { recursive: true });
  mkdirSync(join(root, 'src', 'nested-dir-b'), { recursive: true });
  for (let i = 0; i < 40; i += 1) writeFileSync(join(root, 'src', `file-${i}.txt`), `line ${i}\n`);
  writeFileSync(join(root, 'small.txt'), SMALL_TEXT);
  writeFileSync(join(root, 'save.txt'), SMALL_TEXT);
  writeFileSync(join(root, 'large.txt'), `${'A'.repeat(63)}\n`.repeat(TWO_MIB / 64));

  const sessionId = 'sess-sc07';
  const workspace = { workspace_id: 'ws-sc07', name: 'sc07', host_id: 'host-sc07', kind: 'host', remote_root: root, generation: 1, principal_id: 'owner' };
  const table = {};

  for (const rtt of RTTS) {
    const router = new SessionRouter();
    const { daemon, takeRpcMethods, close } = spawnDelayedDaemon(rtt / 2);
    const env = openDaemonEnvironment({ daemon, host_id: 'host-sc07', root, key: `sc07-${rtt}`, generation: 1 });
    router.bindWorkspace(anchor, buildRouterEntry({ environment: env, row: workspace, activeDaemon: daemon }));
    const transfers = new WorkspaceTransfers(router);
    const { webServer, server } = createSidebarTestServer();
    const unbridge = installSidebarBridge({
      webServer,
      admit: () => true,
      session: sid => (sid === sessionId ? { sessionId, cwd: anchor, anchor, workspace } : undefined),
      files: a => transfers.for(a),
      git: () => ({}),
      anchorsRoot: anchor,
      original: () => undefined,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      table[rtt] = await runHttpScenario({ baseUrl, sessionId, anchor, takeRpcMethods });
      // Drive real headless Chromium at 0ms when installed in AGENT_STUDIO_PLAYWRIGHT or .deps/browser (zero page.route callback overhead).
      const pwBase = process.env.AGENT_STUDIO_PLAYWRIGHT ?? join(REPO, '.deps/browser/node_modules');
      const pwEntry = join(pwBase, 'playwright/index.mjs');
      if (rtt === 0 && existsSync(pwEntry)) {
        const req = createRequire(import.meta.url);
        const pw = req(join(pwBase, 'playwright'));
        const execPath = pw.chromium.executablePath();
        if (execPath && existsSync(execPath)) {
          const browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server'] });
          try {
            const page = await browser.newPage();
            await page.goto(`${baseUrl}/sc07-page`);
            const got = await page.evaluate(async () => {
              const r1 = await fetch('/sidebar/api/fs.tree', { method: 'POST', body: JSON.stringify({ sessionId: 'sess-sc07', path: '.' }) }).then(r => r.json());
              const r2 = await fetch('/sidebar/api/fs.read', { method: 'POST', body: JSON.stringify({ sessionId: 'sess-sc07', path: 'small.txt' }) }).then(r => r.json());
              return { dirs: r1.value.entries.length, content: r2.value.content };
            });
            assert.ok(got.dirs >= 3);
            assert.equal(got.content, SMALL_TEXT);
            assert.deepEqual(takeRpcMethods(), ['fs.workspaceList', 'fs.workspaceRead']);
          } finally {
            await browser.close();
          }
        }
      }
    } finally {
      unbridge();
      transfers.dispose();
      router.unbindWorkspace(anchor);
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      await env.close();
      await close();
    }
  }

  const base = table[0];
  const transfer2MiBMs = round(base.largeRead.p50 - base.smallRead.p50);
  t.diagnostic(`SC-07 Go Host Daemon 2MiB transfer baseline at 0ms: ${transfer2MiBMs}ms`);
  for (const rtt of RTTS) {
    const r = table[rtt];
    t.diagnostic(`RTT=${rtt}ms: root=${r.root.p50}/${r.root.p95} child=${r.child.p50}/${r.child.p95} read71B=${r.smallRead.p50}/${r.smallRead.p95} read2MiB=${r.largeRead.p50}/${r.largeRead.p95} save=${r.save.p50}/${r.save.p95} search=${r.search.p50}/${r.search.p95}`);
  }
  for (const rtt of [30, 100, 200]) {
    for (const op of ['root', 'child', 'smallRead', 'save', 'search']) {
      if (rtt >= 100) {
        const roundTrips = (table[rtt][op].p50 - base[op].p50) / rtt;
        assert.ok(
          roundTrips <= 1.4,
          `expected single round trip for ${op} at ${rtt}ms RTT: p50=${table[rtt][op].p50}ms, base=${base[op].p50}ms (ratio=${roundTrips.toFixed(2)})`,
        );
      } else {
        const overhead = table[rtt][op].p50 - base[op].p50 - rtt;
        assert.ok(
          overhead <= 25,
          `expected single round trip for ${op} at ${rtt}ms RTT: p50=${table[rtt][op].p50}ms, base=${base[op].p50}ms (overhead=${overhead.toFixed(1)}ms)`,
        );
      }
    }
    // 2 MiB transfer includes V8 JSON/UTF-8 codec jitter; verify single-RPC count (asserted per request) + bounded scaling.
    assert.ok(
      table[rtt].largeRead.p50 <= rtt + base.largeRead.p95 + 150,
      `largeRead p50 at ${rtt}ms unexpectedly high: ${table[rtt].largeRead.p50}ms (0ms p95=${base.largeRead.p95}ms)`,
    );
  }
});
