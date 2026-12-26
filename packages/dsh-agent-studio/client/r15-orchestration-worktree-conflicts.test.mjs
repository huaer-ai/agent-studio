import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSuperAgentFleetCard, createWorktreeIntegratePanel } from './worktree-integrate-ui.mjs';
import { createWorktreeSettleDrawer } from './worktree-ui.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  const byComp = new Map();
  let activeMap = null;
  let curIdx = 0;
  let effects = [];
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat().filter(c => c !== null && c !== undefined && c !== false);
      if (typeof type === 'function') {
        const prevMap = activeMap, prevIdx = curIdx;
        if (!byComp.has(type)) byComp.set(type, new Map());
        activeMap = byComp.get(type);
        curIdx = 0;
        try { return type({ ...(props ?? {}), children: flat }); }
        finally { activeMap = prevMap; curIdx = prevIdx; }
      }
      return { type, props: props ?? {}, children: flat };
    },
    useState(init) {
      const m = activeMap;
      const i = curIdx++;
      if (!m.has(i)) m.set(i, typeof init === 'function' ? init() : init);
      return [m.get(i), next => m.set(i, typeof next === 'function' ? next(m.get(i)) : next)];
    },
    useEffect(fn) { effects.push(fn); },
    useRef(init) {
      const m = activeMap;
      const i = curIdx++;
      if (!m.has(i)) m.set(i, { current: init });
      return m.get(i);
    },
  };
  const render = (Comp, props) => {
    effects = [];
    const tree = React.createElement(Comp, props);
    return { tree, runEffects: () => { for (const fn of effects) fn(); } };
  };
  const h = React.createElement;
  const Button = ({ label, onClick, disabled, testId, submit, danger }) =>
    h('button', { type: submit ? 'submit' : 'button', onClick, disabled, 'data-testid': testId, 'data-danger': danger ? 'true' : undefined }, label);
  const Problem = ({ error }) => h('div', { 'data-testid': 'problem' }, String(error?.message ?? error));
  return { React, h, Button, Problem, render };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const ch of (node.children ?? [])) walk(ch, visit);
}
function findByTestId(tree, id) {
  let hit = null;
  walk(tree, n => { if (!hit && n.props?.['data-testid'] === id) hit = n; });
  return hit;
}
function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
}

describe('Round 15: Super Agent Orchestration Tool Ordering & Worktree Conflict Resolution UX', () => {
  it('SuperAgentFleetCard renders Quick Orchestrate / Integrate ABOVE MissionBoardCard so tools stay in view', () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const FleetCard = createSuperAgentFleetCard({ React, call: async () => ({}), Button, Problem });
    const fleet = {
      hosts_ready: 1, hosts_total: 1, workspaces_connected: 2, sandboxes_connected: 1,
      active_runs: 0, max_concurrent_runs: 6, fleet_cost_usd: 0.5, hard_cost_usd: 25,
      workspaces: [
        { workspace_id: 'w-main', name: 'as-rb-demo', kind: 'host', remote_root: '/repo' },
        { workspace_id: 'w-wt1', name: 'wt-1', kind: 'host', branch: 'feat/a', parent_repo_root: '/repo' },
      ],
    };
    const resume = {
      missions: [{ mission_id: 'm1', kind: 'review_loop', title: 'Old Mission', state: 'completed', current_step: 2, total_steps: 2 }],
    };
    let r = render(FleetCard, { t: zh, fleet, resume, runScope: 'session', onScopeChange() {}, onSendPrompt() {} });
    findByTestId(r.tree, 'sa-toggle-launcher').props.onClick();
    r = render(FleetCard, { t: zh, fleet, resume, runScope: 'session', onScopeChange() {}, onSendPrompt() {} });
    const order = [];
    walk(r.tree, n => {
      const id = n.props?.['data-testid'];
      if (id === 'wb-super-agent-fleet' || id === 'sal-panel' || id === 'mb-mission-board') order.push(id);
    });
    assert.deepEqual(order, ['wb-super-agent-fleet', 'sal-panel', 'mb-mission-board'], 'active tool panel must render above MissionBoardCard');
  });

  it('WorktreeIntegratePanel hides unrelated repos behind toggle, differentiates winning vs skipped source, and offers 2-click force cleanup for skipped dirty sources', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const settleCalls = [];
    const call = async (method, payload) => {
      if (method === 'workspace.worktree.integrate' && payload.dry_run) {
        const hasRes = Boolean(payload.file_resolutions?.['README.md']);
        return {
          can_apply_cleanly: hasRes,
          total_files: 2,
          overlaps: [{ path: 'README.md', workspace_ids: ['wt-a', 'wt-b'], auto_mergeable: false }],
          conflicts: [],
          per_worktree: [
            { workspace_id: 'wt-a', name: 'r15-wt-a', branch: 'r15/wt-a', files: ['README.md'], check_ok: true, file_diffs: [{ path: 'README.md', status: 'modified', additions: 2, deletions: 2, patch: '' }] },
            { workspace_id: 'wt-b', name: 'r15-wt-b', branch: 'r15/wt-b', files: ['README.md', 'b.txt'], check_ok: true, file_diffs: [{ path: 'README.md', status: 'modified', additions: 2, deletions: 2, patch: '' }] },
          ],
        };
      }
      if (method === 'workspace.worktree.integrate' && !payload.dry_run) {
        return {
          applied_files: ['README.md', 'b.txt'],
          backup_checkpoint: { short_oid: 'abc1234' },
          merged_worktrees: [{ workspace_id: 'wt-a' }, { workspace_id: 'wt-b' }],
        };
      }
      if (method === 'workspace.worktree.batch_remove') {
        return { removed: [], skipped: [{ workspace_id: 'wt-a', reason: 'dirty' }, { workspace_id: 'wt-b', reason: 'dirty' }] };
      }
      if (method === 'workspace.worktree.settle') {
        settleCalls.push(payload);
        return { removed: true };
      }
      return {};
    };
    const workspaces = [
      { workspace_id: 'w-main', name: 'as-rb-demo', kind: 'host', remote_root: '/repo' },
      { workspace_id: 'wt-a', name: 'r15-wt-a', kind: 'host', branch: 'r15/wt-a', parent_repo_root: '/repo' },
      { workspace_id: 'wt-b', name: 'r15-wt-b', kind: 'host', branch: 'r15/wt-b', parent_repo_root: '/repo' },
      { workspace_id: 'w-other', name: 'unrelated-sandbox', kind: 'sandbox', remote_root: '/other' },
    ];
    const Panel = createWorktreeIntegratePanel({ React, call, Button, Problem });
    let r = render(Panel, { t: zh, workspaces });
    const sourceChipTexts = [];
    walk(r.tree, n => { if (n.type === 'label' && n.props?.className === 'as-chip') sourceChipTexts.push(textOf(n)); });
    assert.ok(!sourceChipTexts.some(s => s.includes('unrelated-sandbox')), `unrelated non-derived workspace must be collapsed by default: ${sourceChipTexts}`);
    assert.ok(textOf(findByTestId(r.tree, 'wti-toggle-other-ws')).includes('+1'));

    await findByTestId(r.tree, 'wti-preflight-btn').props.onClick();
    r = render(Panel, { t: zh, workspaces });
    const wtATxt = textOf(findByTestId(r.tree, 'wti-wt-wt-a'));
    assert.ok(wtATxt.includes('1 文件 ✓'), `expected localized file count, got: ${wtATxt}`);

    findByTestId(r.tree, 'wti-use-source-wt-a').props.onClick();
    await new Promise(res => setTimeout(res, 15));
    r = render(Panel, { t: zh, workspaces });
    const resA = findByTestId(r.tree, 'wti-resolved-wt-a');
    const resB = findByTestId(r.tree, 'wti-resolved-wt-b');
    assert.equal(resA.props['data-tone'], 'ok');
    assert.ok(textOf(resA).includes('已采用此源'));
    assert.equal(resB.props['data-tone'], undefined, 'non-winning source must not show green ok tone');
    assert.ok(textOf(resB).includes('已跳过'), `non-winning source must show Skipped, got: ${textOf(resB)}`);

    await findByTestId(r.tree, 'wti-apply-btn').props.onClick();
    r = render(Panel, { t: zh, workspaces });
    await findByTestId(r.tree, 'wti-cleanup-merged-btn').props.onClick();
    r = render(Panel, { t: zh, workspaces });
    const cleanTxt = textOf(findByTestId(r.tree, 'wti-cleanup-done'));
    assert.ok(cleanTxt.includes('跳过 2 个'), `expected skipped count in cleanup feedback, got: ${cleanTxt}`);
    findByTestId(r.tree, 'wti-cleanup-force-btn').props.onClick();
    r = render(Panel, { t: zh, workspaces });
    await findByTestId(r.tree, 'wti-cleanup-force-confirm').props.onClick();
    assert.equal(settleCalls.length, 2);
    assert.equal(settleCalls[0].action, 'discard_and_remove');
    assert.equal(settleCalls[0].force_remove, true);
  });

  it('WorktreeSettleDrawer localizes dirty/clean/ahead/behind status chips in zh-CN', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const call = async method => {
      if (method === 'workspace.worktree.status') return { has_upstream: false, dirty: true, staged: 1, unstaged: 2, untracked: 3, ahead: 2, behind: 1, commits: [] };
      return [];
    };
    const Drawer = createWorktreeSettleDrawer({ React, call, Button, Problem });
    const ws = { workspace_id: 'wt-1', name: 'r15-wt-a', worktree: { branch: 'r15/wt-a', mode: 'host-worktree' } };
    let r = render(Drawer, { t: zh, workspace: ws, onDone() {}, onClose() {} });
    r.runEffects();
    await new Promise(res => setTimeout(res, 15));
    r = render(Drawer, { t: zh, workspace: ws, onDone() {}, onClose() {} });
    const summaryTxt = textOf(findByTestId(r.tree, 'worktree-summary'));
    assert.ok(summaryTxt.includes('有未提交改动（1 已暂存 · 2 已修改 · 3 未跟踪）'), `expected zh dirty summary, got: ${summaryTxt}`);
    assert.ok(summaryTxt.includes('领先 2 次提交') && summaryTxt.includes('落后 1 次提交'), `expected zh ahead/behind, got: ${summaryTxt}`);
  });
});
