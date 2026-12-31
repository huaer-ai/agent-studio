// Real DSH + Playwright Chromium E2E test covering ALL Wave 1–3 coding & multi-agent collaboration UI flows:
// - Live MissionBoardCard (blackboard expand, mid-flight steer, abort, cross-workspace visibility)
// - Failed run 1-line error hint, inline RunRetryBar backend switch ("换 codex 接盘"), Mark-Read
// - WorktreeIntegratePanel preflight, per-file cherry-pick, 1-click "采用此源" resolution, checkpoint apply & cleanup
// - Regular workspace Scripts->Auto-Check presets/save + live Dock Auto-Check fail strip -> Fix -> Re-run pass!
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dismissPreviewNotice, ok, panelBrowser, skip } from './panel-browser.mjs';

test('Waves 1–3 live Chromium E2E (zh-CN): Mission steer/abort, Retry switch, 1-click Integrate resolve & Dock Auto-Check', { skip, timeout: 150000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'zh-CN', { AGENT_STUDIO_DIAGNOSTICS: '1' });

  const superDir = join(dsh.root, 'super-dir');
  const demoDir = join(dsh.root, 'demo-repo');
  mkdirSync(superDir, { recursive: true });
  mkdirSync(demoDir, { recursive: true });
  const { workspace: superWsDsh } = await dsh.rpc('diag.native', { namespace: 'workspace', method: 'create', args: { request: { path: superDir } } });
  const { workspace: demoWsDsh } = await dsh.rpc('diag.native', { namespace: 'workspace', method: 'create', args: { request: { path: demoDir } } });

  const host = { host_id: 'h-1', name: 'rb-arm64', arch: 'arm64', state: 'ready', transport: 'daemon', daemon_online: true, docker_ready: true, tags: [] };
  const wsTarget = { workspace_id: 'ws-t', dsh_workspace_id: demoWsDsh.workspaceId, host_id: 'h-1', name: 'demo-main', kind: 'sandbox', remote_root: '/srv/demo', state: 'ready', connection: { state: 'connected' } };
  const wsSrcA = { workspace_id: 'ws-a', dsh_workspace_id: null, host_id: 'h-1', name: 'demo-wt-a', kind: 'sandbox', remote_root: '/srv/demo-a', branch: 'feat/a', worktree: { branch: 'feat/a' }, state: 'ready', connection: { state: 'connected' } };
  const wsSrcB = { workspace_id: 'ws-b', dsh_workspace_id: null, host_id: 'h-1', name: 'demo-wt-b', kind: 'sandbox', remote_root: '/srv/demo-b', branch: 'feat/b', worktree: { branch: 'feat/b' }, state: 'ready', connection: { state: 'connected' } };

  let mode = 'super'; // 'super' | 'workspace'
  const rpcLog = [];
  let mission = {
    mission_id: 'msn-1', kind: 'review_loop', title: 'Auth Refactor', state: 'running', phase: 'coding',
    current_step: 2, total_steps: 3, branch: 'feat/auth', guidance_count: 0,
    blackboard: [{ round: 1, verdict: 'request_changes', summary: 'Verify token exp', issues: [{ severity: 'major', file: 'auth.js', detail: 'check exp claim' }] }],
  };
  let unreadRuns = [{ run_id: 'r-fail', state: 'failed' }];
  let acCfg = { workspace_id: 'ws-t', enabled: false, command: '', timeout_sec: 45, max_auto_fix_rounds: 1, inherited: false, last_result: null };
  let acRunCount = 0;

  const fleetObj = {
    hosts_total: 1, hosts_ready: 1, workspaces_connected: 3, sandboxes_connected: 3,
    active_runs: 1, max_concurrent_runs: 6, fleet_cost_usd: 0.12, fleet_estimated_cost_usd: 0.03, hard_cost_usd: 25,
    active_missions: [mission],
    workspaces: [wsTarget, wsSrcA, wsSrcB],
  };
  const failedRun = {
    run_id: 'r-fail', environment_id: 'ws-t', session_id: 's-1', backend: 'agy', model: 'subscription/gemini-helium-high',
    state: 'failed', error_code: 'subscription-token-expired:agy', workspace_name: 'demo-main',
  };

  await page.route('**/agent-studio-rpc/**', async route => {
    const method = decodeURIComponent(new URL(route.request().url()).pathname.split('/agent-studio-rpc/')[1] || '');
    const payload = route.request().postDataJSON?.()?.payload ?? {};
    rpcLog.push({ method, payload });

    if (method === 'host.list') return ok(route, [host]);
    if (method === 'workspace.list') return ok(route, [wsTarget, wsSrcA, wsSrcB]);
    if (method === 'profile.list') return ok(route, []);
    if (method === 'credentials.list') return ok(route, []);
    if (method === 'agent.list') return ok(route, { runs: [] });
    if (method === 'fleet.telemetry') return ok(route, { hosts: {} });
    if (method === 'inbox.summary') return ok(route, { counts: { urgent: 0, unread: unreadRuns.length, failed_unread: unreadRuns.length }, items: [] });
    if (method === 'session.environment.status') {
      return ok(route, mode === 'super' ? null : { name: wsTarget.name, host: host.name, kind: 'sandbox', connected: true, offline: false });
    }
    if (method === 'session.cockpit.status') {
      if (mode === 'super') {
        return ok(route, { central_orchestrator: true, is_super_agent: true, fleet: fleetObj, session_runs: [failedRun] });
      }
      return ok(route, {
        session_id: payload.session_id, workspace: wsTarget, workspace_id: wsTarget.workspace_id, name: wsTarget.name,
        kind: 'sandbox', connected: true, host_id: host.host_id, host: host.name, code_agents: [], dsh_models: null,
        session_runs: [failedRun], diff_summary: { dirty: true, total_files: 1, additions: 3, deletions: 1 }, previews: [],
      });
    }
    if (method === 'super_agent.resume') {
      return ok(route, { fleet: fleetObj, missions: [mission], recent_runs: [failedRun], unread_terminal_runs: unreadRuns, running_runs: [], pending_approvals: [], active_worktrees: [wsSrcA, wsSrcB], active_prs: [] });
    }
    if (method === 'mission.list') return ok(route, { missions: [mission] });
    if (method === 'mission.steer') {
      mission = { ...mission, guidance_count: mission.guidance_count + 1 };
      return ok(route, { mission, delivered_live_runs: ['r-live-1'] });
    }
    if (method === 'mission.abort') {
      mission = { ...mission, state: 'aborted', phase: 'aborted', summary: 'operator aborted' };
      return ok(route, { mission, interrupted_runs: ['r-live-1'] });
    }
    if (method === 'agent.retry') {
      return ok(route, { previous_run_id: payload.run_id, switched_backend: payload.backend !== 'agy', carried_context: true, run: { run_id: 'r-retry-99', backend: payload.backend } });
    }
    if (method === 'inbox.settle') {
      unreadRuns = [];
      return ok(route, { settled: payload.run_ids?.length ?? 0 });
    }
    if (method === 'workspace.worktree.integrate') {
      const resolvedShared = payload.file_resolutions?.['shared.txt']?.action === 'use_source';
      if (payload.dry_run !== false) {
        return ok(route, {
          dry_run: true, target_workspace_id: 'ws-t', target_name: 'demo-main',
          merge_mode: '3way', can_apply_cleanly: resolvedShared, total_files: 3,
          overlaps: [
            ...(resolvedShared ? [] : [{ path: 'shared.txt', workspace_ids: ['ws-a', 'ws-b'] }]),
            { path: 'utils.js', workspace_ids: ['ws-a', 'ws-b'], auto_mergeable: true },
          ],
          conflicts: [],
          per_worktree: [
            {
              workspace_id: 'ws-a', name: 'demo-wt-a', branch: 'feat/a', files: ['shared.txt', 'utils.js', 'extra.txt'], check_ok: true,
              file_diffs: [
                { path: 'shared.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+fromA' },
                { path: 'utils.js', status: 'modified', additions: 2, deletions: 0, patch: '@@ -1 +1,3 @@\n+top' },
                { path: 'extra.txt', status: 'untracked', additions: 1, deletions: 0, patch: '+extra' },
              ],
            },
            {
              workspace_id: 'ws-b', name: 'demo-wt-b', branch: 'feat/b', files: ['shared.txt', 'utils.js'], check_ok: true,
              file_diffs: [
                { path: 'shared.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+fromB' },
                { path: 'utils.js', status: 'modified', additions: 2, deletions: 0, patch: '@@ -20 +20,2 @@\n+bottom' },
              ],
            },
          ],
        });
      }
      return ok(route, {
        dry_run: false, target_workspace_id: 'ws-t', applied_files: ['shared.txt', 'utils.js'],
        backup_checkpoint: { id: 'cp-1', short_oid: 'abc12345' },
        merged_worktrees: [{ workspace_id: 'ws-a', name: 'demo-wt-a', applied_count: 2 }, { workspace_id: 'ws-b', name: 'demo-wt-b', applied_count: 1 }],
      });
    }
    if (method === 'workspace.worktree.batch_remove') {
      return ok(route, { removed: payload.workspace_ids, removed_count: payload.workspace_ids.length });
    }
    if (method === 'workspace.scripts.list') return ok(route, { scripts: [], runs: [] });
    if (method === 'workspace.autocheck.get') return ok(route, acCfg);
    if (method === 'workspace.autocheck.set') {
      acCfg = { ...acCfg, enabled: Boolean(payload.enabled), command: payload.command || '', timeout_sec: payload.timeout_sec ?? 45, max_auto_fix_rounds: payload.max_auto_fix_rounds ?? 1 };
      return ok(route, acCfg);
    }
    if (method === 'workspace.autocheck.run') {
      acRunCount += 1;
      const passed = acRunCount >= 2;
      const res = {
        workspace_id: 'ws-t', ran: true, passed, exit_code: passed ? 0 : 1, duration_ms: 42,
        command: payload.command || acCfg.command, ran_at: `2026-12-25T10:00:0${acRunCount}.000Z`,
        ...(passed ? {} : { output_tail: 'AssertionError: expected 2 to equal 1' }),
      };
      acCfg = { ...acCfg, last_result: { passed: res.passed, exit_code: res.exit_code, duration_ms: res.duration_ms, command: res.command, ran_at: res.ran_at, ...(res.output_tail ? { output_tail: res.output_tail } : {}) } };
      return ok(route, res);
    }
    return ok(route, {});
  });

  const ui = id => page.locator(`[data-testid="${id}"]`);
  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, '继续');
  await page.getByText('super-dir', { exact: true }).first().waitFor();

  // --- FLOW A: Super Agent Fleet (Live Mission Pill, MissionBoard steer/abort, RunRetryBar switch, Mark-Read, Worktree Integrate resolve+cleanup) ---
  await page.getByText('super-dir').first().click();
  await ui('super-agent-live-mission-pill').waitFor({ timeout: 15000 });
  assert.match(await ui('super-agent-live-mission-pill').innerText(), /轮次 2\/3 · coding · 纠偏/);
  await ui('super-agent-live-mission-pill').click();
  await ui('wb-super-agent-fleet').waitFor({ timeout: 12000 });
  await ui('sa-scope-fleet').click();
  await ui('mb-mission-board').waitFor({ timeout: 8000 });

  // Quick Orchestration backend pickers must exclude central-only "dsh"
  await ui('sa-toggle-launcher').click();
  const primaryOpts = await ui('sal-primary-select').locator('option').allInnerTexts();
  assert.ok(!primaryOpts.includes('dsh'), `quick launcher must not offer central-only dsh: ${JSON.stringify(primaryOpts)}`);
  await ui('sa-toggle-launcher').click();

  // Clean non-truncated tab title
  assert.equal((await ui('studio-workbench-tab-title').innerText()).trim(), '任务');

  // Blackboard expand -> Steer -> Abort
  await ui('mb-bb-toggle-msn-1').click();
  await ui('mb-bb-list-msn-1').waitFor();
  assert.match(await ui('mb-bb-list-msn-1').innerText(), /check exp claim/);
  await ui('mb-steer-toggle-msn-1').click();
  await ui('mb-steer-input').fill('Keep API backwards-compatible');
  await ui('mb-steer-submit').click();
  await ui('mb-notice').waitFor();
  assert.ok(rpcLog.some(r => r.method === 'mission.steer' && r.payload.text === 'Keep API backwards-compatible'));
  await ui('mb-abort-msn-1').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="mb-abort-msn-1"]'), { timeout: 5000 });
  assert.ok(rpcLog.some(r => r.method === 'mission.abort' && r.payload.mission_id === 'msn-1'));

  // Failed run 1-line error hint -> Retry backend switch -> Submit
  assert.match(await ui('cockpit-run-err-r-fail').innerText(), /subscription-token-expired:agy/);
  await ui('cockpit-run-retry-r-fail').click();
  await ui('run-retry-backend-r-fail').selectOption('codex');
  assert.equal((await ui('run-retry-submit-r-fail').innerText()).trim(), '↻ 换 codex 接盘');
  await ui('run-retry-note-r-fail').fill('Finish remaining tests');
  await ui('run-retry-submit-r-fail').click();
  await ui('run-retry-sent-r-fail').waitFor();
  const retryCall = rpcLog.find(r => r.method === 'agent.retry');
  assert.equal(retryCall.payload.backend, 'codex');
  assert.equal(retryCall.payload.extra_instruction, 'Finish remaining tests');

  // Mark-read button (settles unread terminal runs via inbox.settle)
  await ui('sa-mark-read-btn').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="sa-mark-read-btn"]'), { timeout: 5000 });
  assert.ok(rpcLog.some(r => r.method === 'inbox.settle' && r.payload.run_ids?.includes('r-fail')));

  // Worktree Integrate: preflight -> cherry-pick uncheck -> 1-click "采用此源" -> apply -> cleanup merged worktrees!
  await ui('sa-toggle-integrate').click();
  await ui('wti-preflight-btn').click();
  await ui('wti-preflight-result').waitFor();
  assert.equal(await ui('wti-apply-btn').isDisabled(), true);
  await ui('wti-file-check-ws-a-extra.txt').uncheck();
  await ui('wti-use-source-ws-a').click();
  await page.waitForFunction(() => {
    const b = document.querySelector('[data-testid="wti-apply-btn"]');
    return b && !b.disabled;
  }, { timeout: 5000 });
  await ui('wti-apply-btn').click();
  await ui('wti-applied-result').waitFor();
  const applyCall = rpcLog.find(r => r.method === 'workspace.worktree.integrate' && r.payload.dry_run === false);
  assert.deepEqual(applyCall.payload.file_resolutions, { 'shared.txt': { action: 'use_source', workspace_id: 'ws-a' } });
  assert.equal(applyCall.payload.file_selections['ws-a'].includes('extra.txt'), false);
  await ui('wti-cleanup-merged-btn').click();
  await ui('wti-cleanup-done').waitFor();
  assert.ok(rpcLog.some(r => r.method === 'workspace.worktree.batch_remove' && r.payload.workspace_ids.length === 2));

  // --- FLOW B: Regular Workspace Session (Scripts->Auto-Check preset/save, Dock fail strip->Fix->Re-run pass, cross-ws MissionBoard) ---
  mode = 'workspace';
  await page.getByText('demo-repo').first().click();
  await ui('cockpit-diff-stat').waitFor({ timeout: 15000 });
  await ui('cockpit-diff-toggle').click();
  await ui('wb-tab-more').waitFor({ timeout: 10000 });
  await ui('wb-tab-more').click();
  await ui('wb-tab-scripts').click();
  await ui('scripts-subtab-autocheck').click();
  await ui('ac-preset-pytest').waitFor();
  assert.equal((await ui('studio-workbench-tab-title').innerText()).trim(), '脚本');
  await ui('ac-preset-pytest').click();
  await ui('ac-save-btn').click();
  await ui('ac-saved').waitFor();
  assert.ok(rpcLog.some(r => r.method === 'workspace.autocheck.set' && r.payload.command === 'pytest -q' && r.payload.enabled === true));

  // Re-open workspace session (or trigger reload) so Dock pill loads enabled config -> run failing check -> Fix -> Re-run pass!
  await page.reload({ waitUntil: 'networkidle' });
  await ui('cockpit-autocheck-pill').waitFor({ timeout: 15000 });
  await ui('cockpit-autocheck-pill').click();
  await ui('ac-dock-failure').waitFor({ timeout: 10000 });
  await ui('ac-dock-logs-btn').click();
  assert.match(await ui('ac-dock-failure').innerText(), /AssertionError: expected 2 to equal 1/);
  await ui('ac-dock-fix-btn').click();
  await page.waitForFunction(() => /已发送修复指令/.test(document.querySelector('[data-testid="ac-dock-fix-btn"]')?.textContent || ''), { timeout: 5000 });
  assert.match(await ui('ac-dock-fix-btn').innerText(), /已发送修复指令/);
  await ui('ac-dock-rerun-btn').click();
  await ui('ac-dock-failure').waitFor({ state: 'detached', timeout: 10000 });
  assert.match(await ui('cockpit-autocheck-pill').innerText(), /校验通过/);

  // Regular workspace Runs tab also displays MissionBoardCard!
  await ui('cockpit-runs-toggle').click();
  await ui('mb-mission-board').waitFor({ timeout: 10000 });

  // Narrow 3-column layout regression check: center dock must NEVER overflow right edge when diff + autocheck + picker are all visible!
  const narrowDock = await page.evaluate(() => {
    const dock = document.querySelector('[data-testid="session-environment"]');
    const bar = dock?.querySelector('.as-cockpit-bar');
    const picker = dock?.querySelector('[data-testid="cockpit-model-picker-toggle"]');
    if (!dock || !bar || !picker) return null;
    const dr = dock.getBoundingClientRect();
    const pr = picker.getBoundingClientRect();
    return { overflowPx: Math.round(pr.right - dr.right), barScrollOverflow: Math.round(bar.scrollWidth - bar.clientWidth) };
  });
  assert.ok(narrowDock, 'narrow dock metrics must be present');
  assert.ok(narrowDock.overflowPx <= 2 && narrowDock.barScrollOverflow <= 2, `narrow 3-col dock overflowed: ${JSON.stringify(narrowDock)}`);

  // Mobile 390px Hosts tab layout regression check: section & Register button must stay within 390px viewport!
  await page.getByRole('button', { name: '工作台', exact: true }).click();
  await ui('tab-hosts').waitFor({ timeout: 10000 });
  await ui('tab-hosts').click();
  await ui('register-host-open').waitFor({ timeout: 10000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const mobileHosts = await page.evaluate(() => {
    const sec = document.querySelector('.as-section')?.getBoundingClientRect();
    const reg = document.querySelector('[data-testid="register-host-open"]')?.getBoundingClientRect();
    return {
      secRight: sec ? Math.round(sec.right) : 0,
      regRight: reg ? Math.round(reg.right) : 0,
      vw: window.innerWidth,
    };
  });
  assert.ok(mobileHosts.secRight <= mobileHosts.vw + 2 && mobileHosts.regRight <= mobileHosts.vw + 2,
    `mobile 390px Hosts tab overflowed: ${JSON.stringify(mobileHosts)}`);

  assert.deepEqual(pageErrors, []);
});
