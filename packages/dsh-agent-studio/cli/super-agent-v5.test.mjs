// Super Agent v5 tests:
// 1. Non-Claude backend token-to-USD reference cost estimation (reported vs estimated separation, free/local exclusion).
// 2. Visual Super Agent Quick-Orchestrate Launcher (4 templates EN/ZH + component dispatch).
// 3. Worktree Integrate one-click conflict-resolution handoff prompt & UI button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateFleetUsage, estimateTokenCostUsd, summarizeRunUsage } from './run-usage.mjs';
import {
  buildSuperAgentLaunchPrompt, buildWorktreeConflictPrompt, createSuperAgentLauncherPanel,
} from '../client/super-agent-launcher-ui.mjs';
import { createSuperAgentFleetCard, createWorktreeIntegratePanel } from '../client/worktree-integrate-ui.mjs';
import { TEXT } from '../client/i18n.mjs';

function collectByTestId(node, targetId) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.testId === targetId || node.props?.['data-testid'] === targetId) return node;
  for (const ch of Array.isArray(node.children) ? node.children : []) {
    const found = collectByTestId(ch, targetId);
    if (found) return found;
  }
  return null;
}

test('estimateTokenCostUsd & aggregateFleetUsage normalize non-reporting backends transparently without mutating reported cost_usd', () => {
  // Known models compute positive reference estimates
  const dsEst = estimateTokenCostUsd({ model: 'hroze-openai/deepseek-v4.1-flash', input_tokens: 8000, output_tokens: 2000 });
  assert.ok(dsEst > 0 && dsEst < 0.01);
  // Free / local / unknown models strictly stay $0
  assert.equal(estimateTokenCostUsd({ model: 'opencode/deepseek-v4.1-flash-free', total_tokens: 50_000 }), 0);
  assert.equal(estimateTokenCostUsd({ model: 'ollama/llama3', total_tokens: 50_000 }), 0);
  assert.equal(estimateTokenCostUsd({ model: 'custom-unknown-xyz', total_tokens: 50_000 }), 0);

  // Provider-reported cost stays exact and NOT marked estimated
  const claudeRun = {
    run_id: 'r-claude', host_id: 'h1', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'completed',
    usage_summary: summarizeRunUsage({
      model: 'claude-sonnet-4-6',
      events: [{ kind: 'usage', data: { input_tokens: 2000, output_tokens: 500, cost_usd: 0.013, cumulative: true } }],
    }),
  };
  assert.equal(claudeRun.usage_summary.cost_usd, 0.013);
  assert.equal(claudeRun.usage_summary.cost_estimated, undefined);

  // Codex / OpenCode omitting cost_usd receive transparent estimated_cost_usd while keeping cost_usd = 0
  const codexRun = {
    run_id: 'r-codex', host_id: 'h1', backend: 'codex', model: 'hroze-openai/deepseek-v4.1-flash', state: 'completed',
    usage_summary: summarizeRunUsage({
      model: 'hroze-openai/deepseek-v4.1-flash',
      events: [{ kind: 'usage', data: { input_tokens: 8000, output_tokens: 2000 } }],
    }),
  };
  assert.equal(codexRun.usage_summary.cost_usd, 0);
  assert.equal(codexRun.usage_summary.cost_estimated, true);
  assert.ok(codexRun.usage_summary.estimated_cost_usd > 0);

  const fleet = aggregateFleetUsage([claudeRun, codexRun]);
  assert.equal(fleet.cost_usd, 0.013);
  assert.equal(fleet.estimated_cost_usd, codexRun.usage_summary.estimated_cost_usd);
  assert.equal(fleet.effective_cost_usd, Math.round((0.013 + codexRun.usage_summary.estimated_cost_usd) * 1e6) / 1e6);
});

test('buildSuperAgentLaunchPrompt covers all 4 visual playbooks (ZH & EN) and SuperAgentLauncherPanel dispatches cleanly', () => {
  const ws = { workspace_id: 'ws-sb-1', name: 'rb-sandbox-opencode', kind: 'sandbox', host_name: 'rb-arm64' };
  const pLoop = buildSuperAgentLaunchPrompt({ mode: 'review_loop', goal: 'Fix JWT expiry', workspace: ws, coderBackend: 'codex', reviewerBackend: 'claude-code', zh: true });
  assert.match(pLoop, /studio_sandbox_review_loop/);
  assert.match(pLoop, /ws-sb-1/);
  assert.match(pLoop, /verify=true/);

  const pPipe = buildSuperAgentLaunchPrompt({ mode: 'pipeline', goal: 'Add metrics endpoint', workspace: ws, zh: false });
  assert.match(pPipe, /studio_sandbox_pipeline/);
  assert.match(pPipe, /inherit_workspace_from/);

  const pAudit = buildSuperAgentLaunchPrompt({ mode: 'audit', goal: 'Check SSRF', workspace: ws, zh: true });
  assert.match(pAudit, /studio_sandbox_batch/);
  assert.match(pAudit, /禁止修改仓库文件/);

  const pRace = buildSuperAgentLaunchPrompt({ mode: 'race', goal: 'Optimize SQL query', workspace: ws, zh: false });
  assert.match(pRace, /isolation="worktree"/);

  // Render SuperAgentLauncherPanel and verify dispatch button invokes onSendPrompt
  const sent = [];
  let idx = 0;
  const states = ['review_loop', 'ws-sb-1', 'codex', 'claude-code', 'Add rate limiter', false];
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: () => [states[idx++], () => {}],
    useEffect: () => {},
  };
  const Button = props => ({ type: 'button', props });
  const Launcher = createSuperAgentLauncherPanel({ React: fakeReact, Button });
  const tree = Launcher({ t: TEXT.zh, workspaces: [ws], onSendPrompt: (p, mode) => sent.push({ p, mode }), onClose: () => {} });
  assert.equal(tree?.props?.['data-testid'], 'sal-panel');
  const dispatchBtn = collectByTestId(tree, 'sal-dispatch-btn')?.props;
  assert.ok(dispatchBtn && !dispatchBtn.disabled);
  dispatchBtn.onClick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mode, 'queue');
  assert.match(sent[0].p, /Add rate limiter/);
});

test('WorktreeIntegratePanel renders conflict-resolution handoff button and SuperAgentFleetCard surfaces estimated fleet spend', () => {
  const preflight = {
    target_workspace_id: 'ws-main',
    can_apply_cleanly: false,
    total_files: 1,
    overlaps: [{ path: 'src/router.mjs', workspace_ids: ['ws-a', 'ws-b'] }],
    conflicts: [{ workspace_id: 'ws-b', name: 'wt-b', branch: 'feat/b', error: 'patch failed at line 12' }],
    per_worktree: [
      { workspace_id: 'ws-a', name: 'wt-a', branch: 'feat/a', files: ['src/router.mjs'], check_ok: true, file_diffs: [] },
      { workspace_id: 'ws-b', name: 'wt-b', branch: 'feat/b', files: ['src/router.mjs'], check_ok: false, file_diffs: [] },
    ],
  };

  const zhPrompt = buildWorktreeConflictPrompt({ preflight, targetName: 'main', zh: true });
  assert.match(zhPrompt, /src\/router\.mjs/);
  assert.match(zhPrompt, /wt-a \(feat\/a\)/);
  assert.match(zhPrompt, /patch failed at line 12/);

  const sent = [];
  let idx = 0;
  const states = ['ws-main', ['ws-a', 'ws-b'], null, null, preflight, null, null, false, new Set(), null];
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: () => [states[idx++], () => {}],
    useEffect: () => {},
  };
  const Button = props => ({ type: 'button', props });
  const Problem = props => ({ type: 'div', props });
  const Panel = createWorktreeIntegratePanel({ React: fakeReact, call: async () => ({}), Button, Problem });
  const panelTree = Panel({
    t: TEXT.zh,
    workspaces: [
      { workspace_id: 'ws-main', name: 'main' },
      { workspace_id: 'ws-a', name: 'wt-a', branch: 'feat/a' },
      { workspace_id: 'ws-b', name: 'wt-b', branch: 'feat/b' },
    ],
    onSendPrompt: (p, mode) => sent.push({ p, mode }),
  });
  const resolveBtn = collectByTestId(panelTree, 'wti-resolve-conflict-btn')?.props;
  assert.ok(resolveBtn, 'conflict resolution handoff button should render when preflight fails');
  resolveBtn.onClick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].p, /src\/router\.mjs/);

  // SuperAgentFleetCard surfaces launcher toggle + estimated budget suffix
  let cardIdx = 0;
  const cardStates = [null, false];
  const cardReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: () => [cardStates[cardIdx++], () => {}],
    useEffect: () => {},
  };
  const FleetCard = createSuperAgentFleetCard({ React: cardReact, call: async () => ({}), Button: props => ({ type: 'button', props }), Problem });
  const cardTree = FleetCard({
    t: TEXT.zh,
    fleet: {
      hosts_ready: 1, hosts_total: 1, workspaces_connected: 2, sandboxes_connected: 1,
      active_runs: 0, max_concurrent_runs: 6, fleet_cost_usd: 0.32, fleet_estimated_cost_usd: 0.04, hard_cost_usd: 25,
      workspaces: [
        { workspace_id: 'ws-1', name: 'demo', kind: 'host', host_name: 'rb-arm64' },
        { workspace_id: 'ws-2', name: 'sandbox', kind: 'sandbox', host_name: 'rb-arm64' },
      ],
    },
    resume: { recent_runs: [] },
    runScope: 'fleet',
    onScopeChange: () => {}, onOpenWorkspace: () => {}, onSendPrompt: () => {}, onRefresh: () => {},
  });
  const serialized = JSON.stringify(cardTree);
  assert.match(serialized, /sa-toggle-launcher/);
  assert.match(serialized, /\+~\$0\.04 估/);
});
