// Real Chromium + real dsh 0.3.0-rc.4 E2E regression for M1:
// 1. Real GET/HEAD /agent-studio-events auth (401/403/204), non-gzip streaming & <500ms live change delivery.
// 2. Real multi-tab Web Locks leader election (3 tabs -> strictly 1 SSE connection, seamless failover on leader close).
// 3. Global sidebar approval badge, conversation dock alert bar -> one-click jump to Runs inbox, attention groups & mark-read.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { ok, panelBrowser, skip } from './panel-browser.mjs';

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    const frame = {};
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id:')) frame.id = line.slice(3).trim();
      else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
    }
    frames.push(frame);
  }
  return frames;
}

async function waitReady(page, hostsLabel = '工作台', contLabel = '继续') {
  await page.goto(page._studioOrigin, { waitUntil: 'networkidle' });
  const online = await page.evaluate(() => navigator.onLine);
  await page.getByRole('button', { name: contLabel, exact: true }).click({ timeout: online ? 15000 : 500 }).catch(err => {
    if (err?.name !== 'TimeoutError') throw err;
  });
  await page.getByRole('button', { name: hostsLabel, exact: true }).waitFor({ timeout: 20000 });
}

test('M1 live dsh 0.3.0-rc.4: GET/HEAD /agent-studio-events auth, Origin fence, streaming & multi-tab Web Locks single SSE', { skip, timeout: 120000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'zh-CN');

  // 1. Real server auth & Origin fence checks
  const unauthRes = await fetch(`${dsh.origin}/agent-studio-events`, { method: 'HEAD' });
  assert.equal(unauthRes.status, 401);

  const crossOriginRes = await fetch(`${dsh.origin}/agent-studio-events`, {
    method: 'HEAD',
    headers: { cookie: dsh.cookie, origin: 'https://attacker.example' },
  });
  assert.equal(crossOriginRes.status, 403);

  const headOk = await fetch(`${dsh.origin}/agent-studio-events`, {
    method: 'HEAD',
    headers: { cookie: dsh.cookie },
  });
  assert.equal(headOk.status, 204);

  // 2. Real SSE stream: snapshot + <500ms live push on mutating RPC
  await new Promise((resolve, reject) => {
    const chunks = [];
    const req = http.get(`${dsh.origin}/agent-studio-events`, {
      headers: { cookie: dsh.cookie, 'accept-encoding': 'gzip, deflate' },
    }, res => {
      try {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type']), /^text\/event-stream/i);
        assert.equal(res.headers['content-encoding'], undefined, 'live dsh must not gzip SSE');
      } catch (err) {
        req.destroy();
        reject(err);
        return;
      }
      let triggered = false;
      let t0 = 0;
      res.on('data', buf => {
        chunks.push(buf.toString('utf8'));
        const frames = parseSseFrames(chunks.join(''));
        if (!triggered && frames.some(f => f.event === 'snapshot')) {
          triggered = true;
          t0 = Date.now();
          dsh.rpc('profile.create', { name: 'm1-sse-live', content: {} }).catch(err => { req.destroy(); reject(err); });
        }
        if (frames.some(f => f.event === 'change' && f.data?.topic === 'profile')) {
          const latency = Date.now() - t0;
          assert.ok(latency < 500, `expected <500ms live push, got ${latency}ms`);
          req.destroy();
          resolve();
        }
      });
      res.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
    });
    req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
  });

  // 3. Multi-tab Web Locks election in real Chromium (3 tabs -> strictly 1 live SSE GET)
  const ctx = page.context();
  const sseUrls = [];
  ctx.on('request', req => {
    if (req.method() === 'GET' && new URL(req.url()).pathname === '/agent-studio-events') sseUrls.push(req.url());
  });

  page._studioOrigin = dsh.origin;
  await waitReady(page);
  const tab2 = await ctx.newPage();
  const tab3 = await ctx.newPage();
  tab2._studioOrigin = dsh.origin;
  tab3._studioOrigin = dsh.origin;
  await waitReady(tab2);
  await waitReady(tab3);
  await page.waitForTimeout(300);

  assert.equal(sseUrls.length, 1, `expected strictly 1 SSE connection across 3 tabs, saw ${sseUrls.length}: ${JSON.stringify(sseUrls)}`);

  // Closing the leader tab (page) causes a surviving tab to acquire the Web Lock and open failover SSE
  await page.close();
  await tab2.waitForTimeout(400);
  assert.equal(sseUrls.length, 2, 'closing leader tab should trigger 1 failover SSE connection on a surviving tab');
  await tab2.close();
  await tab3.close();
  assert.deepEqual(pageErrors, []);
});

test('M1 UI: global sidebar badge + conversation dock alert jump to attention-grouped Runs inbox & mark-read', { skip, timeout: 120000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'en-US', { AGENT_STUDIO_DIAGNOSTICS: '1' });
  await dsh.rpc('diag.native', {
    namespace: 'workspace', method: 'create', args: { request: { path: join(dsh.root, 'cwd') } },
  });

  const runs = [
    { run_id: 'r-ap', environment_id: 'w1', session_id: 's-ap', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'running', pending_approval_id: 'ap-1', last_seq: 5 },
    { run_id: 'r-run', environment_id: 'w1', session_id: 's-run', backend: 'codex', model: 'gpt-5', state: 'running', last_seq: 2 },
    { run_id: 'r-done', environment_id: 'w1', session_id: 's-done', backend: 'opencode', model: 'm1', state: 'completed', exit_code: 0, last_seq: 9 },
  ];
  const snapshotPayload = {
    schema_version: 1,
    type: 'snapshot',
    cursor: 3,
    ts: '2026-12-19T07:00:00Z',
    summary: {
      hosts: { total: 1, ready: 1, attention: 0 },
      workspaces: { total: 1, connected: 1, attention: 0 },
      runs: { total: 3, needs_attention: 1, pending_approvals: 1, running: 2, completed: 1, failed_or_interrupted: 0 },
    },
    pending_approvals: [{
      run_id: 'r-ap', environment_id: 'w1', session_id: 's-ap', backend: 'claude-code',
      model: 'claude-sonnet-4-6', approval_id: 'ap-1', workspace_name: 'demo-app', host_name: 'lab-1',
    }],
  };

  // Serve deterministic SSE snapshot via Playwright route so test doesn't depend on a real remote daemon process
  await page.route('**/agent-studio-events**', route => {
    if (route.request().method() === 'HEAD') return route.fulfill({ status: 204 });
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      body: `id: 3\nevent: snapshot\ndata: ${JSON.stringify(snapshotPayload)}\n\n`,
    });
  });
  await page.route('**/agent-studio-rpc/host.list', route => ok(route, [{ host_id: 'h1', name: 'lab-1', state: 'ready', daemon_online: true, tags: [] }]));
  await page.route('**/agent-studio-rpc/workspace.list', route => ok(route, [{ workspace_id: 'w1', host_id: 'h1', name: 'demo-app', kind: 'sandbox', state: 'ready', remote_root: '/workspace', connection: { state: 'connected' } }]));
  await page.route('**/agent-studio-rpc/agent.list', route => ok(route, { runs }));
  await page.route('**/agent-studio-rpc/egress.status', route => ok(route, { listening: true, rules_count: 2, proxied_count: 1, denied_count: 0 }));
  await page.route('**/agent-studio-rpc/agent.control', route => {
    const payload = route.request().postDataJSON().payload;
    if (payload.command === 'attach') {
      return ok(route, { events: [{ seq: 5, kind: 'approval_request', data: { approval_id: 'ap-1', request: { tool_name: 'Bash', input: { command: 'npm test' } } } }] });
    }
    return ok(route, { applied: true });
  });

  page._studioOrigin = dsh.origin;
  await waitReady(page, 'Studio', 'Continue');

  // Global sidebar badge appears immediately without opening Hosts panel or any conversation
  const badge = page.getByTestId('studio-sidebar-approvals-badge');
  await badge.waitFor({ timeout: 10000 });
  assert.equal(await badge.textContent(), '1');

  // Open a conversation in a separate workspace -> global conversation dock alert appears
  await page.getByText('cwd', { exact: true }).first().hover();
  await page.getByRole('button', { name: 'New session in cwd', exact: true }).click();
  const dockBar = page.getByTestId('studio-global-approvals-bar');
  await dockBar.waitFor({ timeout: 10000 });
  assert.match(await dockBar.innerText(), /lab-1 \/ demo-app/);

  // Clicking "Review approvals" opens Hosts panel directly on Runs tab
  await page.getByTestId('studio-open-approvals').click();
  await page.getByTestId('runs-group-needs_attention').waitFor({ timeout: 10000 });
  await page.getByTestId('runs-group-running').waitFor();
  await page.getByTestId('runs-group-completed').waitFor();
  await page.getByTestId('runs-completed-bounded-note').waitFor();
  assert.equal(await page.getByTestId('summary-approvals').isVisible(), true);

  // Mark completed run as read -> moves from completed group to archived group
  await page.getByTestId('run-mark-read').click();
  await page.getByTestId('runs-group-archived').waitFor();
  assert.equal(await page.getByTestId('runs-group-completed').count(), 0);
  await page.getByTestId('run-unmark-read').waitFor();

  assert.deepEqual(pageErrors, []);
});
