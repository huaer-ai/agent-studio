import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { installClientAssets } from './assets.mjs';
import { RUN_TEXT } from './run-text.mjs';
import { createRunsTab } from './runs-tab.mjs';
import {
  formatCostUsd, formatDurationCompact, formatTokensCompact, formatUsagePill, summarizeBoardUsage,
} from './runs-board.mjs';
import { buildPaletteCommands, createCommandPalette, filterPaletteCommands } from './command-palette.mjs';
import { createStudioPaletteHandlers } from './event-widgets.mjs';

function makeMockReact(stateOverrides = []) {
  let cursor = 0;
  const states = [...stateOverrides];
  return {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
    },
    useState(init) {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useEffect() {},
    useRef(init) { return { current: init }; },
    _reset() { cursor = 0; },
    _states: states,
  };
}

function walkTree(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  if (typeof node.type === 'function') {
    try { walkTree(node.type({ ...(node.props ?? {}), children: node.children }), visit); } catch { /* stateful child */ }
  }
  for (const child of node.children ?? []) walkTree(child, visit);
}

describe('v0.8 Multi-Host Kanban Board, Usage Pills & Cmd+K Command Palette', () => {
  it('formats token counts, USD costs, durations, usage pills, and fleet totals cleanly', () => {
    assert.equal(formatTokensCompact(950), '950');
    assert.equal(formatTokensCompact(12400), '12.4k');
    assert.equal(formatTokensCompact(1_500_000), '1.5M');
    assert.equal(formatCostUsd(0.042), '$0.042');
    assert.equal(formatCostUsd(1.25), '$1.25');
    assert.equal(formatDurationCompact(84_000), '1m 24s');

    const pill = formatUsagePill({ total_tokens: 12400, cost_usd: 0.042, duration_ms: 84_000, tool_calls: 4 });
    assert.equal(pill, '12.4k tok · $0.042 · 1m 24s');

    const fallbackPill = formatUsagePill({ total_tokens: 0, cost_usd: 0, duration_ms: 15_000, tool_calls: 3 });
    assert.equal(fallbackPill, '3 tools · 15s');

    const fleet = summarizeBoardUsage([
      { state: 'running', pending_approval_id: 'ap-1', usage_summary: { total_tokens: 5000, cost_usd: 0.02, tool_calls: 2, duration_ms: 30_000 } },
      { state: 'completed', usage_summary: { total_tokens: 3000, cost_usd: 0.015, tool_calls: 1, duration_ms: 10_000 } },
    ]);
    assert.equal(fleet.count, 2);
    assert.equal(fleet.running, 1);
    assert.equal(fleet.attention, 1);
    assert.equal(fleet.total_tokens, 8000);
    assert.equal(fleet.cost_usd, 0.035);
    assert.equal(fleet.tool_calls, 3);
  });

  it('renders Fleet Usage Bar, per-run usage pills, and 4-column Multi-Host Kanban Board in RunsTab', () => {
    const React = makeMockReact(['board']); // initial viewMode = 'board'
    const h = React.createElement;
    const Stub = ({ label, testId, children }) => h('div', { 'data-testid': testId }, label, children);
    const RunsTab = createRunsTab({
      React, call: async () => ({}), Badge: Stub, Button: Stub, TextInput: Stub, Empty: Stub,
      SectionHead: ({ title, children }) => h('header', null, title, children), Problem: Stub,
      requestId: () => 'req-1', timeoutMs: 3000,
    });
    const tree = RunsTab({
      t: { ...RUN_TEXT.en, state: { running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted' } },
      data: {
        hosts: [
          { host_id: 'h1', name: 'gpu-west' },
          { host_id: 'h2', name: 'arm-east' },
        ],
        workspaces: [
          { workspace_id: 'w1', host_id: 'h1', name: 'api' },
          { workspace_id: 'w2', host_id: 'h2', name: 'frontend' },
        ],
        runs: [
          { run_id: 'r1', environment_id: 'w1', session_id: 's1', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'running', pending_approval_id: 'ap-1', usage_summary: { total_tokens: 4200, cost_usd: 0.02, duration_ms: 20_000 } },
          { run_id: 'r2', environment_id: 'w2', session_id: 's2', backend: 'harness:grok-build', model: 'grok-3', state: 'running', usage_summary: { total_tokens: 1800, cost_usd: 0.008, duration_ms: 12_000 } },
          { run_id: 'r3', environment_id: 'w1', session_id: 's3', backend: 'codex', model: 'gpt-5', state: 'completed', usage_summary: { total_tokens: 900, cost_usd: 0.004, duration_ms: 8_000 } },
        ],
        egress: {},
        stale: {},
      },
      hostName: id => (id === 'h1' ? 'gpu-west' : 'arm-east'),
      run: async () => {},
      busy: null,
      load: async () => {},
    });

    const testIds = new Set();
    walkTree(tree, n => { if (n?.props?.['data-testid']) testIds.add(n.props['data-testid']); });
    assert.ok(testIds.has('runs-view-board'));
    assert.ok(testIds.has('runs-fleet-usage'));
    assert.ok(testIds.has('runs-filter-backend'));
    assert.ok(testIds.has('runs-kanban-board'));
    assert.ok(testIds.has('kanban-col-needs_attention'));
    assert.ok(testIds.has('kanban-col-running'));
    assert.ok(testIds.has('kanban-col-completed'));
    assert.ok(testIds.has('kanban-col-archived'));
    assert.ok(testIds.has('kanban-usage-pill'));
    assert.ok(testIds.has('kanban-review-approval'));
    // Board subtitle must not duplicate host name ("gpu-west · api", not "gpu-west · api (gpu-west)").
    const subs = [];
    walkTree(tree, n => { if (n?.props?.className === 'as-sub') subs.push(n.children.join('')); });
    assert.ok(subs.includes('gpu-west · api'));
    assert.equal(subs.some(s => s.includes('(gpu-west)')), false);
  });

  it('startSuperAgent chooses a non-Studio local workspace and never inherits a Studio anchor (I5)', async () => {
    const started = [];
    const openedTabs = [];
    const handlers = createStudioPaletteHandlers({
      call: async method => {
        if (method === 'workspace.list') return [{ workspace_id: 'ws-remote-1', dsh_workspace_id: 'dsh-ws-remote' }];
        return [];
      },
      readTimeoutMs: 3000,
      getUiWorkspace: () => ({ startSession: (wsId, opts) => started.push({ wsId, opts }) }),
      getDshWorkspaces: () => ({
        list: {
          getSnapshot: () => ({
            items: [
              { workspaceId: 'dsh-ws-remote', path: '/tmp/as/anchors/ws-remote-1' },
              { workspaceId: 'dsh-ws-local', path: '/home/owner/control-plane' },
            ],
          }),
        },
      }),
      openStudioTab: tab => openedTabs.push(tab),
    });
    await handlers.startSuperAgent();
    assert.equal(started.length, 1);
    assert.equal(started[0].wsId, 'dsh-ws-local', 'must never inherit Studio anchor workspace');
    assert.equal(started[0].opts.agentPreset, 'super-agent');
    assert.equal(openedTabs.length, 0);
  });

  it('builds and ranks Cmd+K Command Palette items (pending approvals first) and executes keyboard actions', () => {
    const called = [];
    const items = buildPaletteCommands({
      isZh: true,
      data: {
        hosts: [{ host_id: 'h1', name: 'builder-arm64', daemon_online: true, arch: 'linux/arm64', tags: ['arm64'] }],
        workspaces: [{ workspace_id: 'w1', host_id: 'h1', name: 'billing-api', kind: 'sandbox', state: 'ready', connection: { state: 'connected' }, worktree: { branch: 'feat/pay' } }],
        runs: [
          { run_id: 'run-done', environment_id: 'w1', backend: 'codex', state: 'completed', label: 'cleanup' },
          { run_id: 'run-urgent', environment_id: 'w1', backend: 'claude-code', state: 'running', pending_approval_id: 'ap-9', label: 'prod-fix' },
        ],
      },
      handlers: {
        openRunsBoard: () => called.push('board'),
        openRun: r => called.push(`run:${r.run_id}`),
        openWorkspace: w => called.push(`ws:${w.workspace_id}`),
      },
    });
    const runItems = items.filter(i => i.id.startsWith('run:'));
    assert.equal(runItems[0].id, 'run:run-urgent', 'pending approval runs should sort first');

    const boardHit = filterPaletteCommands(items, 'kanban');
    assert.equal(boardHit[0].id, 'nav-runs-board');
    boardHit[0].run();
    assert.deepEqual(called, ['board']);

    const wsHit = filterPaletteCommands(items, 'billing feat/pay');
    assert.equal(wsHit[0].id, 'ws:w1');
    wsHit[0].run();
    assert.deepEqual(called, ['board', 'ws:w1']);

    // Render opened palette dialog directly
    const React = makeMockReact([true, 'kanban', 0, { hosts: [], workspaces: [], runs: [] }, false]);
    const Palette = createCommandPalette({ React, isZh: () => false, handlers: { openRunsBoard: () => called.push('enter-board') } });
    const dialogTree = Palette({ liveData: { hosts: [], workspaces: [], runs: [] } });
    const ids = new Set();
    walkTree(dialogTree, n => { if (n?.props?.['data-testid']) ids.add(n.props['data-testid']); });
    assert.ok(ids.has('studio-command-palette'));
    assert.ok(ids.has('palette-item-nav-runs-board'));
  });

  it('inlines all 4 served .mjs panel assets with zero duplicate exports or syntax collisions', () => {
    const routes = new Map();
    const dispose = installClientAssets({
      webServer: { register: entry => { routes.set(entry.path, entry.handler); return () => {}; } },
      admit: () => true,
    });
    try {
      for (const path of ['/agent-studio-assets/i18n.mjs', '/agent-studio-assets/hosts-tab.mjs', '/agent-studio-assets/workspaces-tab.mjs', '/agent-studio-assets/profiles-tab.mjs']) {
        let body = null;
        routes.get(path)({ method: 'GET' }, { statusCode: 0, setHeader() {}, end(buf) { body = buf.toString('utf8'); } });
        assert.ok(body && body.length > 0, `${path} should serve non-empty asset`);
        execFileSync(process.execPath, ['--input-type=module', '--check'], { input: body, stdio: ['pipe', 'pipe', 'pipe'] });
      }
    } finally {
      dispose();
    }
  });
});
