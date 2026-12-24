// v3.0 Cross-Host Session Search, Session Pinning, Context Window Meter & Run Inspector unit tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EnvironmentKind, Store } from '../store.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { computeSessionContextMeter } from './session-search.mjs';
import { buildPaletteCommands, filterPaletteCommands } from '../client/command-palette.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const OWNER = 'local-owner';

test('v3.0 computeSessionContextMeter computes real model window utilization & warning tiers', () => {
  const catalog = {
    code_agents: [
      { id: 'claude-code', models: [{ id: 'claude-sonnet-4-6', contextWindow: 200_000 }] },
      { id: 'opencode', models: [{ id: 'deepseek-v4.1-flash', contextWindow: 128_000 }] },
    ],
  };

  // Healthy (<65%)
  const ok = computeSessionContextMeter({
    sessionRuns: [
      { backend: 'claude-code', model: 'claude-sonnet-4-6', usage_summary: { input_tokens: 40_000, output_tokens: 4_000, cost_usd: 0.12 } },
      { backend: 'claude-code', model: 'claude-sonnet-4-6', usage_summary: { input_tokens: 18_000, output_tokens: 2_000, cost_usd: 0.05 } },
    ],
    latestRun: { backend: 'claude-code', model: 'claude-sonnet-4-6', usage_summary: { input_tokens: 40_000, output_tokens: 4_000, cost_usd: 0.12 } },
    sessionPolicy: { backend: 'claude-code', model: 'claude-sonnet-4-6' },
    codeAgentsCatalog: catalog,
  });
  assert.equal(ok.context_window, 200_000);
  assert.equal(ok.used_tokens, 44_000);
  assert.equal(ok.session_total_tokens, 64_000);
  assert.equal(ok.pct, 22);
  assert.equal(ok.level, 'ok');
  assert.equal(ok.total_cost_usd, 0.17);

  // Warning (>=65%)
  const warn = computeSessionContextMeter({
    latestRun: { backend: 'opencode', model: 'deepseek-v4.1-flash', usage_summary: { total_tokens: 90_000, cost_usd: 0.01 } },
    sessionRuns: [{ backend: 'opencode', model: 'deepseek-v4.1-flash', usage_summary: { total_tokens: 90_000, cost_usd: 0.01 } }],
    sessionPolicy: { backend: 'opencode', model: 'deepseek-v4.1-flash' },
    codeAgentsCatalog: catalog,
  });
  assert.equal(warn.context_window, 128_000);
  assert.equal(warn.pct, 70);
  assert.equal(warn.level, 'warn');

  // Critical (>=85%) with Agy 1M default fallback
  const bad = computeSessionContextMeter({
    latestRun: { backend: 'agy', model: 'gemini-3-pro', usage_summary: { input_tokens: 870_000, output_tokens: 20_000 } },
    sessionRuns: [{ backend: 'agy', model: 'gemini-3-pro', usage_summary: { input_tokens: 870_000, output_tokens: 20_000 } }],
    sessionPolicy: { backend: 'agy', model: 'gemini-3-pro' },
  });
  assert.equal(bad.context_window, 1_000_000);
  assert.equal(bad.pct, 89);
  assert.equal(bad.level, 'bad');
});

test('v3.0 session.search & session.pin search across hosts/sandboxes/worktrees and persist pins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v30-search-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    assert.equal(isStudioUxRpc('session.search'), true);
    assert.equal(isStudioUxRpc('session.pin'), true);

    const anchorA = '/tmp/anchors/ws-a';
    const anchorB = '/tmp/anchors/ws-b';
    const wsA = { workspace_id: 'ws-a', dsh_workspace_id: 'dsh-a', name: 'api-core', host_id: 'h-eu', kind: EnvironmentKind.host, anchor_path: anchorA, worktree: { branch: 'feat/oauth' } };
    const wsB = { workspace_id: 'ws-b', dsh_workspace_id: 'dsh-b', name: 'rb-sandbox', host_id: 'h-jp', kind: EnvironmentKind.sandbox, anchor_path: anchorB };

    const deps = {
      store,
      hosts: { list: () => [{ host_id: 'h-eu', name: 'eu-amd64' }, { host_id: 'h-jp', name: 'rb-arm64' }] },
      workspaces: {
        list: () => [wsA, wsB],
        byAnchor: (_p, a) => (a === anchorA ? wsA : a === anchorB ? wsB : undefined),
      },
      router: { locate: cwd => (cwd?.startsWith(anchorA) ? { anchor: anchorA } : cwd?.startsWith(anchorB) ? { anchor: anchorB } : null) },
      getSessionPersistence: () => ({
        list: async () => [
          { id: 'sess-old', header: { title: 'Refactor JWT refresh', cwd: anchorA, updatedAt: '2026-12-20T10:00:00Z' } },
          { id: 'sess-sb', header: { cwd: anchorB, updatedAt: '2026-12-24T01:00:00Z' } },
          { id: 'subagent-hidden', header: { title: 'Hidden subagent', cwd: anchorB, updatedAt: '2026-12-24T02:00:00Z' } },
          { id: 'sess-unmanaged', header: { title: 'Random local chat', cwd: '/tmp/other', updatedAt: '2026-12-24T03:00:00Z' } },
        ],
      }),
      ctx: {
        sessions: new Map([
          ['sess-live', { header: { title: 'Fleet orchestration', agent: 'agent-studio-super-agent', updatedAt: '2026-12-23T12:00:00Z' } }],
        ]),
        sessionQuery: {
          readTitleSnapshots: async ids => ids.map(id => (id === 'sess-sb'
            ? { status: 'fulfilled', value: { session: { id }, title: { title: 'Fix sandbox test runner' } } }
            : { status: 'fulfilled', value: { session: { id } } })),
        },
      },
      coordinator: {
        list: () => [
          { run_id: 'run-1', session_id: 'sess-sb', environment_id: 'ws-b', backend: 'opencode', model: 'deepseek-v4.1-flash', state: 'completed', finished_at: '2026-12-24T01:05:00Z' },
        ],
      },
      runLineage: { journal: { hasTables: () => false } },
    };

    // 1. Default search returns managed + super-agent sessions, excluding hidden subagent-* and unmanaged local chats
    const initial = await dispatchStudioUxRpc('session.search', {}, null, OWNER, deps);
    assert.deepEqual(initial.sessions.map(s => s.session_id), ['sess-sb', 'sess-live', 'sess-old']);
    assert.equal(initial.sessions[0].host_name, 'rb-arm64');
    assert.equal(initial.sessions[0].backend, 'opencode');
    assert.equal(initial.sessions[2].branch, 'feat/oauth');

    // 2. Pin sess-old -> floats above non-running sess-sb and persists in SQLite
    const pinRes = await dispatchStudioUxRpc('session.pin', { session_id: 'sess-old', pinned: true }, null, OWNER, deps);
    assert.equal(pinRes.pinned, true);
    const afterPin = await dispatchStudioUxRpc('session.search', {}, null, OWNER, deps);
    assert.equal(afterPin.sessions[0].session_id, 'sess-old');
    assert.equal(afterPin.sessions[0].pinned, true);

    // 3. Multi-token query matches branch + host + title across hosts
    const byBranch = await dispatchStudioUxRpc('session.search', { query: 'eu-amd64 oauth' }, null, OWNER, deps);
    assert.deepEqual(byBranch.sessions.map(s => s.session_id), ['sess-old']);

    const pinnedOnly = await dispatchStudioUxRpc('session.search', { pinned_only: true }, null, OWNER, deps);
    assert.deepEqual(pinnedOnly.sessions.map(s => s.session_id), ['sess-old']);

    // 4. Command Palette includes Sessions group with openSession action
    let opened = null;
    const items = buildPaletteCommands({
      data: { sessions: afterPin.sessions },
      isZh: false,
      handlers: { openSession: sid => { opened = sid; } },
    });
    const matched = filterPaletteCommands(items, 'oauth');
    assert.ok(matched.some(it => it.id === 'sess:sess-old'));
    matched.find(it => it.id === 'sess:sess-old').run();
    assert.equal(opened, 'sess-old');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v3.0 EN/ZH copy symmetry & 5-asset ESM compilation', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.en).sort(), Object.keys(INBOX_TEXT.zh).sort());
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: r => { routes.set(r.path, r.handler); return () => routes.delete(r.path); } },
    admit: () => ({ ok: true }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'as-v30-assets-'));
  try {
    assert.equal(routes.size, 5);
    for (const name of ['i18n.mjs', 'hosts-tab.mjs', 'workspaces-tab.mjs', 'profiles-tab.mjs']) {
      let body = null;
      const res = { statusCode: 0, setHeader() {}, end(chunk) { body = chunk; } };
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
