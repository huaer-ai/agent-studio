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
  let lastQuickSetupPayload = null;
  let sessionPolicy = { backend: 'opencode', model: 'deepseek-chat', reasoning_effort: 'high', permission_mode: 'auto_edit' };
  const policyCalls = [];
  const credSetCalls = [];
  const probeCalls = [];
  const dshUpsertCalls = [];

  await page.route('**/agent-studio-rpc/dsh.models.list', r => ok(r, {
    auto_sync: true, disabled_routes: [], dsh_settings_writable: true, total_hosts: 1, online_hosts: 1,
    providers: [{ route: 'local3091', displayName: 'Local Qwen 3091', api: 'openai-completions', baseURL: 'http://10.147.18.30:8000/v1', configured: true, routable: true, sync_enabled: true, models: [{ id: 'qwen-local-3091', name: 'Qwen Local 3091' }] }],
  }));
  await page.route('**/agent-studio-rpc/agents.catalog', r => ok(r, {
    dsh_models: {
      auto_sync: true, disabled_routes: [], dsh_settings_writable: true,
      providers: [{ route: 'local3091', displayName: 'Local Qwen 3091', api: 'openai-completions', baseURL: 'http://10.147.18.30:8000/v1', configured: true, routable: true, sync_enabled: true, models: [{ id: 'qwen-local-3091', name: 'Qwen Local 3091' }] }],
    },
    agents: [
      { id: 'dsh', name: 'DSH 原生', icon: '◈', dsh_provider: null, cli_installed: true, supports_subscription: false, ready: true, models: [{ id: 'qwen-local-3091', label: 'Qwen Local 3091', route: 'local3091', dsh_provider: 'local3091', dsh_model: 'qwen-local-3091', source: 'dsh' }], hosts: [{ host_id: 'h-rb', host_name: 'rb-arm64', daemon_online: true, cli_installed: true }] },
      { id: 'claude-code', name: 'Claude Code', icon: '✴', dsh_provider: 'studio:claude-code', cli_name: 'claude', cli_installed: true, supports_subscription: true, subscription_label: 'Claude Pro / Max 订阅', subscription_authenticated: false, ready: false, models: [], hosts: [{ host_id: 'h-rb', host_name: 'rb-arm64', daemon_online: true, cli_installed: true, subscription_authenticated: false }] },
      { id: 'opencode', name: 'OpenCode', icon: '▣', dsh_provider: 'studio:opencode', cli_name: 'opencode', cli_installed: true, supports_subscription: false, ready: true, models: [{ id: 'local3091/qwen-local-3091', label: 'Qwen Local 3091', route: 'local3091', dsh_provider: 'studio:opencode', dsh_model: 'local3091/qwen-local-3091', source: 'dsh' }], hosts: [{ host_id: 'h-rb', host_name: 'rb-arm64', daemon_online: true, cli_installed: true }] },
    ],
  }));
  await page.route('**/agent-studio-rpc/host.list', r => ok(r, [host]));
  await page.route('**/agent-studio-rpc/host.get', r => ok(r, host));
  await page.route('**/agent-studio-rpc/host.diagnose', r => ok(r, {
    host_id: 'h-rb', name: 'rb-arm64', state: 'ready', arch: 'arm64', daemon_online: true,
    harness_support: true, docker_ready: true, docker_rootless: true,
    profile: host.profile_id ? { profile_id: 'p-default', name: 'default', providers_count: 1, missing_credentials: [] } : null,
    clis: [{ name: 'opencode', present: true }, { name: 'git', present: true }],
    harnesses: [],
    findings: host.profile_id ? [{ level: 'ok', code: 'all_healthy' }] : [{ level: 'warn', code: 'no_profile', action: 'quick_setup' }],
  }));
  await page.route('**/agent-studio-rpc/workspace.list', r => ok(r, [ws]));
  await page.route('**/agent-studio-rpc/workspace.get', r => ok(r, ws));
  await page.route('**/agent-studio-rpc/profile.list', r => ok(r, profiles));
  await page.route('**/agent-studio-rpc/egress.status', r => ok(r, { rules_count: 14, proxied_count: 28, denied_count: 1 }));
  await page.route('**/agent-studio-rpc/host.select', r => ok(r, {
    chosen: 'h-rb',
    candidates: [{ host_id: 'h-rb', name: 'rb-arm64', resources: { cores: 8, load1: 0.42, memory_available_kb: 12582912, disk_free_kb: 83886080 } }],
    excluded: [],
  }));
  await page.route('**/agent-studio-rpc/profile.test_provider', r => {
    probeCalls.push(r.request().postDataJSON?.()?.payload ?? {});
    return ok(r, {
      ok: true, status: 200, latency_ms: 36, credential_configured: true,
      discovered_models: ['deepseek-chat', 'deepseek-reasoner'],
    });
  });
  await page.route('**/agent-studio-rpc/dsh.models.upsert', r => {
    dshUpsertCalls.push(r.request().postDataJSON?.()?.payload ?? {});
    return r.continue();
  });
  await page.route('**/agent-studio-rpc/credential.describe', r => ok(r, {}));
  await page.route('**/agent-studio-rpc/credential.set', r => {
    const body = r.request().postDataJSON?.() ?? {};
    credSetCalls.push(body.payload ?? {});
    return ok(r, { configured: true });
  });
  await page.route('**/agent-studio-rpc/profile.quick_setup', r => {
    quickSetupCalls += 1;
    lastQuickSetupPayload = r.request().postDataJSON?.()?.payload ?? null;
    const prof = {
      profile_id: 'p-default', name: 'default', digest: 'a'.repeat(64), hosts: ['h-rb'],
      content: { model_config: { providers: { deepseek: { api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', models: ['deepseek-chat', 'deepseek-reasoner'] } } } },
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
  await page.route('**/agent-studio-rpc/session.policy.set', r => {
    const p = r.request().postDataJSON?.()?.payload ?? {};
    policyCalls.push(p);
    sessionPolicy = {
      backend: p.backend ?? sessionPolicy.backend,
      model: p.model ?? sessionPolicy.model,
      reasoning_effort: p.reasoning_effort !== undefined ? p.reasoning_effort : sessionPolicy.reasoning_effort,
      permission_mode: p.permission_mode ?? sessionPolicy.permission_mode,
    };
    return ok(r, { session_id: 's1', policy: sessionPolicy, ...(p.model ? { model_switch: { mode: 'configured', model: p.model } } : {}) });
  });
  await page.route('**/agent-studio-rpc/session.cockpit.status', r => ok(r, {
    session_id: 's1', workspace: ws, workspace_id: ws.workspace_id, name: ws.name, kind: 'sandbox',
    connected: true, host_id: host.host_id, host: host.name,
    needs_model_setup: host.profile_id === null,
    session_policy: sessionPolicy,
    profile: {
      profile_id: 'p-default', name: 'default', missing_credentials: [],
      providers: [{ route: 'deepseek', displayName: 'DeepSeek', api: 'openai-completions', configured: true, models: ['deepseek-chat', 'deepseek-reasoner'], reasoningEfforts: ['low', 'medium', 'high'] }],
      bindings: { opencode: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
    },
    diff_source: 'workspace',
    diff_summary: { total_files: 1, additions: 18, deletions: 4, dirty: true, files: [{ path: 'src/index.ts', additions: 18, deletions: 4 }] },
    previews: [],
  }));

  await page.goto(dsh.origin, { waitUntil: 'networkidle' });
  await dismissPreviewNotice(page, '继续');
  await page.getByText('demo-repo', { exact: true }).first().waitFor();

  const ui = id => page.getByTestId(id);

  // 1) Open Studio panel -> verify grouped left nav + localized Workspace actions + Worktree Spawn drawer
  await page.getByRole('button', { name: '工作台', exact: true }).click();
  await ui('workspace').waitFor();
  assert.match(await ui('workspace-preview').innerText(), /端口预览/);
  assert.match(await ui('workspace-verify-ro').innerText(), /只读验证/);
  assert.match(await ui('workspace-worktree-spawn').innerText(), /派生工作树/);

  // 2) Switch to Hosts tab -> verify Interactive Dotted Topology Map, Resource Probe & Host Diagnostics Drawer
  await ui('tab-hosts').click();
  await ui('studio-topology-map').waitFor();
  await ui('topo-branch-rb-arm64').waitFor();
  await ui('topo-probe-btn').click();
  await ui('topo-resources-rb-arm64').waitFor();
  assert.match(await ui('topo-resources-rb-arm64').innerText(), /8 核.*内存 12 GB/);
  await ui('host-diagnose').click();
  await ui('host-diagnose-drawer').waitFor();
  await ui('host-diag-finding-no_profile').waitFor();
  await ui('host-diagnose-close').click();

  // 2b) Verify 390x844 phone viewport has ZERO horizontal scrolling on Hosts tab (panel.test.mjs:231)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => (document.querySelector('[data-testid="agent-studio-panel"]')?.clientWidth ?? 0) >= 300, null, { timeout: 3000 });
  const phoneLayout = await ui('agent-studio-panel').evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  assert.ok(phoneLayout.scroll <= phoneLayout.client, `no horizontal scrolling on a 390px phone (${JSON.stringify(phoneLayout)})`);
  await page.setViewportSize({ width: 1280, height: 800 });

  // 2c) Switch to Code Agents tab -> verify Unified DSH Model Pool & First-Class Code Agents cards
  await ui('tab-agents').click();
  await ui('agents-tab').waitFor();
  await ui('dsh-provider-row-local3091').waitFor();
  await ui('agent-card-dsh').waitFor();
  await ui('agent-card-claude-code').waitFor();
  await ui('agent-login-btn-claude-code').waitFor();

  // 3) Open chat session before profile setup -> verify In-Session Cockpit Bar & Quick Setup Modal over chat
  await ui('tab-workspaces').click();
  await ui('workspace-open-session').click();
  await ui('session-environment').waitFor();
  await ui('cockpit-diff-stat').waitFor();
  assert.match(await ui('cockpit-diff-stat').innerText(), /\+18.*-4/);

  // Open QuickModelSetupModal right over the chat conversation, verify ZERO input overlap,
  // verify default DSH Single-Source-of-Truth upsert (real DSH SettingsForms!), and Profile quick_setup!
  await ui('cockpit-quick-model').click();
  await ui('studio-quick-setup-modal').waitFor();
  await ui('quick-target-dsh').waitFor();
  const rects = await page.evaluate(() => {
    const a = document.querySelector('[data-testid="quick-base-url"]')?.getBoundingClientRect();
    const b = document.querySelector('[data-testid="quick-api-key"]')?.getBoundingClientRect();
    return { a: a ? { left: a.left, right: a.right, top: a.top } : null, b: b ? { left: b.left, right: b.right, top: b.top } : null };
  });
  assert.ok(rects.a && rects.b, 'both base-url and api-key inputs must be rendered');
  assert.ok(rects.a.right <= rects.b.left - 4, `form inputs must NEVER overlap (baseUrl.right=${rects.a.right}, apiKey.left=${rects.b.left})`);
  assert.ok(Math.abs(rects.a.top - rects.b.top) <= 4, `left/right inputs must align vertically (baseUrl.top=${rects.a.top}, apiKey.top=${rects.b.top})`);
  // 3a) Default DSH Single-Source-of-Truth mode writes straight into real DSH SettingsForms (llm-pi-ai)!
  await ui('quick-preset-deepseek').click();
  await ui('quick-api-key').fill('sk-deepseek-demo');
  await ui('quick-test-btn').click();
  await ui('quick-probe-result').waitFor();
  await ui('quick-save-btn').click();
  await ui('quick-setup-notice').waitFor();
  await ui('studio-quick-setup-modal').waitFor({ state: 'detached' });
  assert.equal(credSetCalls.length, 0, 'DSH mode probe must NOT call credential.set with non-AGENT_STUDIO_* ref');
  assert.ok(probeCalls.some(c => c.dsh_api_key_env === 'DEEPSEEK_API_KEY' && c.api_key === 'sk-deepseek-demo'), 'DSH mode probe must pass dsh_api_key_env and ephemeral api_key');
  assert.ok(dshUpsertCalls.some(c => c.route === 'deepseek' && c.apiKeyEnv === 'DEEPSEEK_API_KEY' && c.api_key === 'sk-deepseek-demo'), 'DSH mode must save DEEPSEEK_API_KEY via dsh.models.upsert');

  // 3b) Re-open and test Profile mode (profile.quick_setup + AGENT_STUDIO_DEEPSEEK_KEY)
  await ui('cockpit-quick-model').click();
  await ui('studio-quick-setup-modal').waitFor();
  await ui('quick-target-profile').click();
  await ui('quick-preset-deepseek').click();
  await ui('quick-api-key').fill('sk-deepseek-profile');
  await ui('quick-save-btn').click();
  await ui('quick-setup-notice').waitFor();
  assert.equal(quickSetupCalls, 1);
  await ui('studio-quick-setup-modal').waitFor({ state: 'detached' });

  // Open inline Port Preview drawer right inside the chat dock!
  await ui('cockpit-preview-toggle').click();
  await ui('preview-drawer').waitFor();
  assert.equal(await ui('preview-preset-5173').isVisible(), true);
  await ui('cockpit-preview-toggle').click();

  // Open T3-style 3-in-1 Model + Thinking Level + Permission Mode Popover inside the chat cockpit!
  await ui('cockpit-model-picker-toggle').click();
  await ui('cockpit-model-picker').waitFor();
  await ui('picker-model-search').fill('reasoner');
  await ui('picker-model-deepseek-reasoner').click();
  await ui('picker-feedback').waitFor();
  await ui('picker-perm-full_access').click();
  assert.ok(policyCalls.some(c => c.model === 'deepseek-reasoner'));
  assert.ok(policyCalls.some(c => c.permission_mode === 'full_access'));
  assert.equal(lastQuickSetupPayload?.apiKeyRef, 'AGENT_STUDIO_DEEPSEEK_KEY');
  assert.equal(lastQuickSetupPayload?.api_key, 'sk-deepseek-profile');

  assert.deepEqual(pageErrors, []);
});
