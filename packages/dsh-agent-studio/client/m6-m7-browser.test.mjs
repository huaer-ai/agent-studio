// Real Chromium + real dsh 0.3.0-rc.4 E2E regression for M6 Autopilot Tab, M7 Notify Tab & Mobile Approval PWA (390x844).
import test from 'node:test';
import assert from 'node:assert/strict';
import { dismissPreviewNotice, ok, panelBrowser, skip } from './panel-browser.mjs';

test('M6/M7 live dsh 0.3.0-rc.4: Desktop Autopilot & Notify tabs create, toggle, trigger and test cleanly', { skip, timeout: 120000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'en-US');
  const rules = [];
  const runs = [];
  const channels = [];
  const calls = [];

  await page.route('**/agent-studio-rpc/*', route => {
    const { method, payload } = route.request().postDataJSON();
    calls.push({ method, payload });
    if (method === 'host.list') return ok(route, [{ host_id: 'h1', name: 'box', tags: [], state: 'ready', docker_ready: true }]);
    if (method === 'workspace.list') return ok(route, [{ workspace_id: 'ws1', host_id: 'h1', name: 'api', kind: 'sandbox', remote_root: '/srv/api', state: 'ready', connection: { state: 'connected' } }]);
    if (method === 'profile.list') return ok(route, []);
    if (method === 'agent.list') {
      return ok(route, {
        runs: [{
          run_id: 'r-board-1', environment_id: 'ws1', session_id: 's-board', backend: 'claude-code', model: 'claude-sonnet-4-6',
          state: 'running', label: 'fix-ci', usage_summary: { total_tokens: 6400, cost_usd: 0.032, tool_calls: 3, duration_ms: 42_000 },
        }],
      });
    }
    if (method === 'autopilot.list') return ok(route, rules);
    if (method === 'autopilot.runs') return ok(route, runs);
    if (method === 'autopilot.create') {
      const rule = {
        rule_id: 'ap-1', name: payload.name, trigger_kind: payload.trigger_kind,
        schedule_expr: payload.schedule_expr ?? '*/15 * * * *', template_kind: payload.template_kind,
        approval_timeout_sec: payload.approval_timeout_sec ?? 300, approval_on_timeout: payload.approval_on_timeout ?? 'deny',
        daily_run_cap: payload.daily_run_cap ?? 10, max_concurrent_runs: payload.max_concurrent_runs ?? 1,
        state: 'enabled', consecutive_failures: 0,
      };
      rules.push(rule);
      return ok(route, rule);
    }
    if (method === 'autopilot.pause') { rules[0].state = 'paused'; return ok(route, rules[0]); }
    if (method === 'autopilot.resume') { rules[0].state = 'enabled'; return ok(route, rules[0]); }
    if (method === 'autopilot.trigger') {
      const run = { ap_run_id: 'aprun-1', rule_id: 'ap-1', trigger_kind: 'manual', state: 'completed', verdict: 'pass', summary: 'All checks pass' };
      runs.unshift(run);
      return ok(route, run);
    }
    if (method === 'notify.vapid_public_key') return ok(route, { public_key: 'BTestVapidKey123456', pwa_url: `${dsh.origin}/agent-studio-mobile/` });
    if (method === 'notify.push.list') return ok(route, []);
    if (method === 'notify.channel.list') return ok(route, channels);
    if (method === 'notify.channel.create') {
      const ch = {
        channel_id: 'nch-1', name: payload.name, kind: payload.kind,
        callback_mode: payload.callback_mode ?? 'pwa_link_only', push_delay_sec: payload.push_delay_sec ?? 10,
        state: 'enabled',
      };
      channels.push(ch);
      return ok(route, ch);
    }
    if (method === 'notify.channel.test') return ok(route, { delivered: true });
    if (method === 'notify.channel.pause') { channels[0].state = 'paused'; return ok(route, channels[0]); }
    return ok(route, {});
  });

  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, 'Continue');
  await page.getByRole('button', { name: 'Studio', exact: true }).click();

  // 1) M6 Autopilot tab: create rule, trigger manual run, pause rule
  await page.getByTestId('tab-autopilot').click();
  await page.getByTestId('autopilot-new').click();
  await page.getByTestId('autopilot-name').fill('nightly-verify');
  await page.getByTestId('autopilot-schedule').fill('*/15 * * * *');
  await page.getByTestId('autopilot-save').click();
  await page.getByTestId('autopilot-trigger-ap-1').waitFor();
  await page.getByTestId('autopilot-trigger-ap-1').click();
  await page.getByText('All checks pass').waitFor();
  await page.getByTestId('autopilot-toggle-ap-1').click();
  assert.ok(calls.some(c => c.method === 'autopilot.create' && c.payload.name === 'nightly-verify'));
  assert.ok(calls.some(c => c.method === 'autopilot.trigger'));
  assert.ok(calls.some(c => c.method === 'autopilot.pause'));

  // 2) M7 Mobile / IM Notify tab: verify VAPID/PWA, create IM channel, send test & pause
  await page.getByTestId('tab-notify').click();
  await page.getByTestId('notify-copy-pwa').waitFor();
  await page.getByTestId('notify-new-channel').click();
  await page.getByTestId('notify-channel-name').fill('ops-feishu');
  await page.getByTestId('notify-webhook-url').fill('https://open.feishu.cn/open-apis/bot/v2/hook/test');
  await page.getByTestId('notify-channel-save').click();
  await page.getByTestId('notify-channel-test-nch-1').waitFor();
  await page.getByTestId('notify-channel-test-nch-1').click();
  await page.getByTestId('notify-channel-toggle-nch-1').click();
  assert.ok(calls.some(c => c.method === 'notify.channel.create' && c.payload.name === 'ops-feishu'));
  assert.ok(calls.some(c => c.method === 'notify.channel.test'));
  assert.ok(calls.some(c => c.method === 'notify.channel.pause'));

  // 3) v0.8 Global Cmd+K / Ctrl+K Command Palette -> Multi-Host Kanban Board & Fleet Usage summary
  await page.keyboard.press('Control+k');
  await page.getByTestId('studio-command-palette').waitFor();
  await page.getByTestId('studio-command-palette-input').fill('kanban');
  await page.keyboard.press('Enter');
  await page.getByTestId('runs-kanban-board').waitFor();
  await page.getByTestId('runs-fleet-usage').waitFor();
  assert.match(await page.getByTestId('fleet-usage-tokens').innerText(), /6\.4k/);
  assert.match(await page.getByTestId('fleet-usage-cost').innerText(), /\$0\.032/);
  await page.getByTestId('open-super-agent').waitFor();
  await page.getByTestId('open-command-palette').click();
  await page.getByTestId('studio-command-palette').waitFor();
  await page.getByTestId('palette-item-act-super-agent').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByTestId('studio-command-palette').count(), 0);
  assert.deepEqual(pageErrors, [], `unexpected pageerror: ${pageErrors.join('; ')}`);
});

test('M7 Mobile Approval PWA (/agent-studio-mobile/) at 390x844: auth gate, preview render & one-tap Allow', { skip, timeout: 120000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'en-US');

  // Unauthenticated access to PWA HTML fails closed with 401 (I5), while manifest stays 200.
  const unauthHtml = await fetch(`${dsh.origin}/agent-studio-mobile/`);
  assert.equal(unauthHtml.status, 401);
  const manifestRes = await fetch(`${dsh.origin}/agent-studio-mobile/manifest.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.start_url, '/agent-studio-mobile/');

  let pending = true;
  const decisions = [];
  await page.route('**/agent-studio-rpc/agent.list', route => ok(route, {
    runs: pending ? [{ run_id: 'r-mob-1', backend: 'codex', environment_id: 'ws-prod', state: 'running', pending_approval_id: 'ap-mob-1' }] : [],
  }));
  await page.route('**/agent-studio-rpc/agent.control', route => {
    const { payload } = route.request().postDataJSON();
    if (payload.command === 'attach') {
      return ok(route, {
        events: [{ kind: 'approval_request', data: { approval_id: 'ap-mob-1', request: { tool_name: 'Bash', input: { command: 'npm test -- --grep smoke' } } } }],
      });
    }
    decisions.push(payload);
    pending = false;
    return ok(route, { applied: true });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${dsh.origin}/agent-studio-mobile/`, { waitUntil: 'networkidle' });
  const card = page.getByTestId('mobile-approval-card');
  await card.waitFor();
  assert.match(await card.innerText(), /npm test -- --grep smoke/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'mobile PWA must not overflow 390px viewport');

  await card.locator('[data-act="allow"]').click();
  await page.getByText('All clear — no pending approvals.').waitFor();
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].command, 'approve');
  assert.equal(decisions[0].approval_id, 'ap-mob-1');
  assert.equal(decisions[0].decision, 'allow');
  assert.match(decisions[0].op_id, /^mobile:ap-mob-1:[0-9a-f]{16}$/);
  assert.deepEqual(pageErrors, [], `unexpected mobile PWA pageerror: ${pageErrors.join('; ')}`);
});
