// Real DSH 0.3.0-rc.4 + Chromium E2E test for v1.0 T3-style Topology Map, Zero-YAML Quick Setup,
// Left Sidebar Session Badges, and In-Session Coding Cockpit Bar (zh-CN locale).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dismissPreviewNotice, ok, panelBrowser, skip } from './panel-browser.mjs';

test('v1.0 live Chromium E2E (zh-CN): Topology Map, Zero-YAML Quick Setup, Sidebar Badge & Session Cockpit', { skip, timeout: 150000 }, async t => {
  const { dsh, page, pageErrors } = await panelBrowser(t, 'zh-CN', { AGENT_STUDIO_DIAGNOSTICS: '1' });

  const demoDir = join(dsh.root, 'demo-repo');
  mkdirSync(demoDir, { recursive: true });
  const { workspace } = await dsh.rpc('diag.native', {
    namespace: 'workspace', method: 'create', args: { request: { path: demoDir } },
  });

  const host = {
    host_id: 'h-rb', name: 'rb-arm64', arch: 'arm64', tags: ['arm64'], state: 'ready',
    transport: 'daemon', daemon_online: true, docker_ready: true, docker_rootless: true,
    tools: { opencode: '/usr/bin/opencode', git: '/usr/bin/git', rg: '/usr/bin/rg' }, profile_id: null,
  };
  const ws = {
    workspace_id: 'w-rb', dsh_workspace_id: workspace.workspaceId, host_id: 'h-rb',
    name: 'rb-sandbox-opencode', kind: 'sandbox', remote_root: '/home/ubuntu/as-rb-sandbox-src',
    container_id: '4966c438c190abcdef', generation: 1, state: 'ready', connection: { state: 'connected' },
  };
  let profiles = [];
  let quickSetupCalls = 0;

  await page.route('**/agent-studio-rpc/host.list', r => ok(r, [host]));
  await page.route('**/agent-studio-rpc/host.get', r => ok(r, host));
  await page.route('**/agent-studio-rpc/workspace.list', r => ok(r, [ws]));
  await page.route('**/agent-studio-rpc/workspace.get', r => ok(r, ws));
  await page.route('**/agent-studio-rpc/profile.list', r => ok(r, profiles));
  await page.route('**/agent-studio-rpc/egress.status', r => ok(r, { rules_count: 14, proxied_count: 28, denied_count: 1 }));
  await page.route('**/agent-studio-rpc/host.select', r => ok(r, {
    chosen: 'h-rb',
    candidates: [{ host_id: 'h-rb', name: 'rb-arm64', resources: { cores: 8, load1: 0.42, memory_available_kb: 12582912, disk_free_kb: 83886080 } }],
    excluded: [],
  }));
  await page.route('**/agent-studio-rpc/profile.test_provider', r => ok(r, {
    ok: true, status: 200, latency_ms: 36, credential_configured: true,
    discovered_models: ['deepseek-chat', 'deepseek-reasoner'],
  }));
  await page.route('**/agent-studio-rpc/credential.set', r => ok(r, { configured: true }));
  await page.route('**/agent-studio-rpc/profile.quick_setup', r => {
    quickSetupCalls += 1;
    const prof = {
      profile_id: 'p-default', name: 'default', digest: 'a'.repeat(64), hosts: ['h-rb'],
      content: { model_config: { providers: { deepseek: { api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', models: ['deepseek-chat'] } } } },
    };
    profiles = [prof];
    host.profile_id = 'p-default';
    return ok(r, { profile: prof, bound_host_ids: ['h-rb'], host_sync: { all_synced: true, hosts: [] } });
  });
  await page.route('**/agent-studio-rpc/profile.check', r => ok(r, {
    profile_id: 'p-default', compatible: true, ready: true,
    credentials: [{ ref: 'AGENT_STUDIO_DEEPSEEK_KEY', configured: true }],
  }));
  await page.route('**/agent-studio-rpc/session.environment.status', r => ok(r, {
    name: ws.name, host: host.name, kind: 'sandbox', connected: true, offline: false,
  }));
  await page.route('**/agent-studio-rpc/session.cockpit.status', r => ok(r, {
    session_id: 's1', workspace: ws, workspace_id: ws.workspace_id, name: ws.name, kind: 'sandbox',
    connected: true, host_id: host.host_id, host: host.name,
    needs_model_setup: host.profile_id === null,
    diff_summary: { insertions: 18, deletions: 4, files: [{ path: 'src/index.ts', insertions: 18, deletions: 4 }] },
    previews: [],
  }));

  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, '继续');
  await page.getByText('demo-repo', { exact: true }).first().waitFor();

  const ui = id => page.getByTestId(id);

  // 1) Open Studio panel -> verify grouped left nav + localized Workspace actions + Worktree Spawn drawer
  await page.getByRole('button', { name: '主机', exact: true }).click();
  await ui('workspace').waitFor();
  assert.match(await ui('workspace-preview').innerText(), /端口预览/);
  assert.match(await ui('workspace-verify-ro').innerText(), /只读验证/);
  assert.match(await ui('workspace-worktree-spawn').innerText(), /派生工作树/);

  // 2) Switch to Hosts tab -> verify Interactive Dotted Topology Map & Resource Probe
  await ui('tab-hosts').click();
  await ui('studio-topology-map').waitFor();
  await ui('topo-branch-rb-arm64').waitFor();
  await ui('topo-probe-btn').click();
  await ui('topo-resources-rb-arm64').waitFor();
  assert.match(await ui('topo-resources-rb-arm64').innerText(), /8 cores.*RAM 12 GB/);

  // 2b) Verify 390x844 phone viewport has ZERO horizontal scrolling on Hosts tab (panel.test.mjs:231)
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneLayout = await ui('agent-studio-panel').evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  assert.ok(phoneLayout.scroll <= phoneLayout.client, `no horizontal scrolling on a 390px phone (${JSON.stringify(phoneLayout)})`);
  await page.setViewportSize({ width: 1280, height: 800 });

  // 3) Open chat session before profile setup -> verify In-Session Cockpit Bar & Quick Setup Modal over chat
  await ui('tab-workspaces').click();
  await ui('workspace-open-session').click();
  await ui('session-environment').waitFor();
  await ui('cockpit-diff-stat').waitFor();
  assert.match(await ui('cockpit-diff-stat').innerText(), /\+18.*-4/);

  // Open QuickModelSetupModal right over the chat conversation and save DeepSeek in 1 click!
  await ui('cockpit-quick-model').click();
  await ui('studio-quick-setup-modal').waitFor();
  await ui('quick-preset-deepseek').click();
  await ui('quick-api-key').fill('sk-deepseek-demo');
  await ui('quick-test-btn').click();
  await ui('quick-probe-result').waitFor();
  await ui('quick-save-btn').click();
  await ui('quick-setup-notice').waitFor();
  assert.equal(quickSetupCalls, 1);
  await ui('quick-modal-close').click();
  await ui('studio-quick-setup-modal').waitFor({ state: 'detached' });

  // Open inline Port Preview drawer right inside the chat dock!
  await ui('cockpit-preview-toggle').click();
  await ui('preview-drawer').waitFor();
  assert.equal(await ui('preview-preset-5173').isVisible(), true);

  assert.deepEqual(pageErrors, []);
});
