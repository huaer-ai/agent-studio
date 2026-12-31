// Tests for Wave M: Guided PR Review Tour (`pr.review_guide`), owner-only Session Fork (`session.fork`),
// Live Model Catalog (`session.models.available`), and Desktop PR Drawer Review Guide bundling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildGuideFromEntries } from './pr-review-guide.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { installClientAssets } from '../client/assets.mjs';

test('Wave M: buildGuideFromEntries classifies risk layers, protected paths, time estimate & missing-test checklist', () => {
  const highRisk = buildGuideFromEntries([
    { path: '.github/workflows/ci.yml', insertions: 12, deletions: 4 },
    { path: 'packages/dsh-agent-studio/cli/mobile-chat-rpc.mjs', insertions: 95, deletions: 10 },
    { path: 'packages/dsh-agent-studio/client/styles.css', insertions: 15, deletions: 2 },
  ], { branch: 'feat/wave-m', base: 'main' });

  assert.equal(highRisk.risk_level, 'high');
  assert.equal(highRisk.total_files, 3);
  assert.equal(highRisk.total_insertions, 122);
  assert.deepEqual(highRisk.protected_paths, ['.github/workflows/ci.yml']);
  assert.equal(highRisk.chapters[0].id, 'security_kernel');
  assert.equal(highRisk.chapters[1].id, 'core_logic');
  assert.equal(highRisk.chapters[2].id, 'ui_client');
  assert.ok(highRisk.checklist.some(c => c.includes('未包含测试文件')));
  assert.ok(highRisk.estimated_minutes >= 4);

  const tested = buildGuideFromEntries([
    { path: 'packages/dsh-agent-studio/cli/foo.mjs', insertions: 20, deletions: 2 },
    { path: 'packages/dsh-agent-studio/cli/foo.test.mjs', insertions: 45, deletions: 0 },
  ]);
  assert.equal(tested.risk_level, 'medium');
  assert.ok(tested.checklist.some(c => c.includes('已包含 1 个测试文件')));
});

test('Wave M: session.models.available aggregates profile backends, synced providers & current session default', async () => {
  const profiles = {
    list: () => [{
      content: {
        backends: {
          codex: { model: 'gpt-5.4' },
          claude: { model: 'claude-sonnet-4-6', models: ['claude-opus-4-6'] },
        },
        model_config: {
          providers: { myprov: { models: [{ id: 'my-fast-model' }] } },
        },
      },
    }],
  };
  const dshModelSync = {
    getCachedProviders: () => [{ route: 'synced', routable: true, sync_enabled: true, models: ['deepseek-v4.1'] }],
  };
  const sessionDefaults = new Map([['s1', { backend: 'codex', model: 'gpt-5.4', reasoning_effort: 'high' }]]);

  const res = await dispatchAssistantRpc('session.models.available', { session_id: 's1' }, undefined, 'owner', {
    profiles, dshModelSync, sessionDefaults,
  });
  assert.deepEqual(res.current, { backend: 'codex', model: 'gpt-5.4', reasoning_effort: 'high' });
  const codex = res.backends.find(b => b.id === 'codex');
  const opencode = res.backends.find(b => b.id === 'opencode');
  assert.ok(codex.models.includes('gpt-5.4'));
  assert.ok(opencode.models.includes('myprov/my-fast-model'));
  assert.ok(opencode.models.includes('synced/deepseek-v4.1'));
});

test('Wave M: session.fork enforces owner-only ACL and rejects non-owner callers', async () => {
  assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('session.fork'), true);
  for (const via of ['mcp', 'orchestrator']) {
    await assert.rejects(
      () => dispatchAssistantRpc('session.fork', { session_id: 's1' }, undefined, 'owner', { via }),
      err => err.code === 'owner-only-governance',
    );
  }
});

test('Wave M: desktop workspaces-tab.mjs cleanly inlines pr-review-guide-panel.mjs with valid ESM syntax', () => {
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        return () => routes.delete(entry.path);
      },
    },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  try {
    let payload = '';
    const handler = routes.get('/agent-studio-assets/workspaces-tab.mjs');
    assert.ok(handler);
    handler(
      { method: 'GET', headers: {} },
      { setHeader() {}, end(buf) { payload = String(buf ?? ''); }, statusCode: 0 },
    );
    assert.ok(payload.includes('pr-review-guide-panel'));
    assert.ok(payload.includes('pr.review_guide'));
    const dir = mkdtempSync(join(tmpdir(), 'studio-ws-bundle-'));
    try {
      const f = join(dir, 'workspaces-tab.mjs');
      writeFileSync(f, payload);
      execFileSync(process.execPath, ['--check', f]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    dispose();
  }
});
