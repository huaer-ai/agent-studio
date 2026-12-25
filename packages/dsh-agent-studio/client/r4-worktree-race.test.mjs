import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorktreeIntegratePanel } from './worktree-integrate-ui.mjs';
import { createCockpitRaceDrawer } from './cockpit-race-drawer.mjs';
import { createWorktreeSpawnDrawer } from './worktree-ui.mjs';
import { AUTOMATION_TEXT } from './automation-text.mjs';
import { TEXT } from './i18n.mjs';

function makeReact() {
  const states = [];
  const effects = [];
  let cursor = 0;
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c != null && c !== false);
      if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
      return { type, props: props ?? {}, children: flat };
    },
    reset() { cursor = 0; },
    useState(init) {
      const idx = cursor++;
      if (states.length <= idx) states.push(typeof init === 'function' ? init() : init);
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    useRef(init) { return { current: init }; },
    async flushEffects() {
      const batch = effects.splice(0, effects.length);
      for (const fn of batch) fn();
      await new Promise(r => setTimeout(r, 0));
    },
  };
}

function findByTestId(node, id) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.['data-testid'] === id) return node;
  for (const c of (node.children ?? [])) {
    const hit = findByTestId(c, id);
    if (hit) return hit;
  }
  return null;
}

function collectTestIds(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.props?.['data-testid']) out.push(node.props['data-testid']);
  for (const c of (node.children ?? [])) collectTestIds(c, out);
  return out;
}

const Button = ({ label, onClick, disabled, testId, submit }) => ({
  type: 'button',
  props: { onClick, disabled, 'data-testid': testId, type: submit ? 'submit' : 'button' },
  children: [label],
});
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });

describe('Round 4: Worktree Integrate, Parallel Race & Worktree Spawn UX', () => {
  it('WorktreeIntegratePanel never auto-checks unrelated standalone workspaces and matches derived worktrees to parent repo', () => {
    const R1 = makeReact();
    const Panel1 = createWorktreeIntegratePanel({ React: R1, call: async () => ({}), Button, Problem });
    const standalone = [
      { workspace_id: 'ws-a', name: 'as-rb-demo', kind: 'host', branch: null, remote_root: '/srv/a' },
      { workspace_id: 'ws-b', name: 'rb-sandbox-opencode', kind: 'sandbox', branch: null, remote_root: '/srv/b' },
    ];
    const tree1 = Panel1({ t: TEXT.zh, workspaces: standalone });
    assert.ok(findByTestId(tree1, 'wti-no-derived-hint'), 'shows no-derived hint when no worktrees exist');
    assert.equal(findByTestId(tree1, 'wti-preflight-btn')?.props?.disabled, true, 'preflight stays disabled until user picks a source');

    const R2 = makeReact();
    const Panel2 = createWorktreeIntegratePanel({ React: R2, call: async () => ({}), Button, Problem });
    const withDerived = [
      { workspace_id: 'ws-a', name: 'as-rb-demo', kind: 'host', branch: null, remote_root: '/srv/a' },
      { workspace_id: 'ws-b', name: 'rb-sandbox-opencode', kind: 'sandbox', branch: null, remote_root: '/srv/b' },
      { workspace_id: 'ws-b-wt', name: 'rb-sandbox-opencode-wt', kind: 'sandbox', branch: 'feat/x', parent_repo_root: '/srv/b' },
    ];
    const tree2 = Panel2({ t: TEXT.zh, workspaces: withDerived });
    assert.equal(findByTestId(tree2, 'wti-target-select')?.props?.value, 'ws-b', 'prefers parent repo with derived worktrees as default target');
    assert.equal(findByTestId(tree2, 'wti-no-derived-hint'), null);
    assert.equal(findByTestId(tree2, 'wti-preflight-btn')?.props?.disabled, false);
  });

  it('wbTabRace uses compact 2-char Chinese tab label so header never clips close button', () => {
    assert.equal(AUTOMATION_TEXT.zh.wbTabRace, '赛马');
    assert.equal(AUTOMATION_TEXT.en.wbTabRace, 'Race');
  });

  it('CockpitRaceDrawer enforces sandbox subscription guard, unique testids, and zh-CN localized states', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'race.list') {
        return {
          races: [{
            race_id: 'race-1',
            status: 'completed',
            adopted_candidate_id: 'c-1',
            prompt: 'fix bug',
            candidates: [
              { id: 'c-1', label: 'OpenCode · deepseek-v3', state: 'completed', workspace_id: 'w1' },
              { id: 'c-2', label: 'OpenCode · glm-5', state: 'running', workspace_id: 'w2' },
            ],
          }],
        };
      }
      return {};
    };
    const RaceDrawer = createCockpitRaceDrawer({ React: R, call, Button, Problem });
    const rich = {
      kind: 'sandbox',
      code_agents: [
        {
          id: 'opencode', name: 'OpenCode', icon: '▣', ready: true,
          models: [
            { id: 'hroze/deepseek-v3', dsh_model: 'hroze/deepseek-v3', source: 'api' },
            { id: 'hroze/glm-5', dsh_model: 'hroze/glm-5', source: 'api' },
          ],
        },
        {
          id: 'agy', name: 'Antigravity', icon: '▲', ready: true, hosts: [{ agy_sandbox_token_support: false }],
          models: [{ id: 'subscription/gemini-pro', dsh_model: 'subscription/gemini-pro', source: 'subscription' }],
        },
      ],
    };
    RaceDrawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-sb' }, sessionId: 's-1', rich });
    await R.flushEffects();
    R.reset();
    const tree = RaceDrawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-sb' }, sessionId: 's-1', rich });

    const agyPick = findByTestId(tree, 'race-pick-agy');
    assert.equal(agyPick?.props?.disabled, true, 'subscription-only agy without sandbox token support is disabled in sandbox');
    assert.match(String(agyPick?.children?.[0] ?? ''), /仅宿主机/);

    const ids = collectTestIds(tree).filter(id => id.startsWith('race-pick-'));
    assert.equal(new Set(ids).size, ids.length, 'all race-pick testids are unique');
    assert.ok(ids.includes('race-pick-opencode'));
    assert.ok(ids.includes('race-pick-opencode-1'));

    const text = JSON.stringify(tree);
    assert.match(text, /已采纳/);
    assert.match(text, /已完成/);
    assert.match(text, /运行中/);
  });

  it('WorktreeSpawnDrawer lists existing derived worktrees of the same repo with quick session open', async () => {
    const R = makeReact();
    const opened = [];
    const call = async method => {
      if (method === 'workspace.list') {
        return [
          { workspace_id: 'ws-root', host_id: 'h1', name: 'demo', remote_root: '/srv/demo', dsh_workspace_id: 'd-root' },
          {
            workspace_id: 'ws-wt-1', host_id: 'h1', name: 'demo-feat-a', remote_root: '/wt/a', dsh_workspace_id: 'd-wt-1',
            worktree: { branch: 'feat/a', parent_repo_root: '/srv/demo' },
          },
          {
            workspace_id: 'ws-other', host_id: 'h1', name: 'other-wt', remote_root: '/wt/other', dsh_workspace_id: 'd-other',
            worktree: { branch: 'feat/other', parent_repo_root: '/srv/other' },
          },
        ];
      }
      return {};
    };
    const SpawnDrawer = createWorktreeSpawnDrawer({ React: R, call, Button, Problem });
    const ws = { workspace_id: 'ws-root', host_id: 'h1', name: 'demo', remote_root: '/srv/demo', kind: 'host' };
    SpawnDrawer({ t: TEXT.zh, workspace: ws, openSession: w => opened.push(w.workspace_id) });
    await R.flushEffects();
    R.reset();
    const tree = SpawnDrawer({ t: TEXT.zh, workspace: ws, openSession: w => opened.push(w.workspace_id) });
    assert.ok(findByTestId(tree, 'worktree-spawn-existing'));
    assert.ok(findByTestId(tree, 'worktree-existing-ws-wt-1'));
    assert.equal(findByTestId(tree, 'worktree-existing-ws-other'), null, 'unrelated repo worktrees are excluded');
    findByTestId(tree, 'worktree-existing-open-ws-wt-1').props.onClick();
    assert.deepEqual(opened, ['ws-wt-1']);
  });
});
