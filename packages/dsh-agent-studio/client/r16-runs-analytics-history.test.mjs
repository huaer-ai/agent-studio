import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRunsAnalyticsPanel } from './runs-analytics-ui.mjs';
import { createRunHistoryPanel } from './run-review-card.mjs';
import { loadRunsViewMode, saveRunsViewMode } from './runs-board.mjs';
import { createRunsTab } from './runs-tab.mjs';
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
  const Badge = ({ state, label }) => h('span', { 'data-state': state }, label);
  const Button = ({ label, onClick, disabled, testId, submit }) =>
    h('button', { type: submit ? 'submit' : 'button', onClick, disabled, 'data-testid': testId }, label);
  const TextInput = ({ value, onChange, testId, placeholder }) =>
    h('input', { value, placeholder, onChange: e => onChange(e.target.value), 'data-testid': testId });
  const Empty = ({ text, children }) => h('div', { 'data-testid': 'empty' }, text, ...(children ?? []));
  const SectionHead = ({ title, count, children }) => h('div', null, title, count, ...(children ?? []));
  const Problem = ({ error }) => h('div', { 'data-testid': 'problem' }, String(error?.message ?? error));
  return { React, h, Badge, Button, TextInput, Empty, SectionHead, Problem, render };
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

describe('Round 16: Runs Analytics No-Wrap Table, History Tree Filter & Replay i18n, Analytics Persistence & Host-Scoped Filters', () => {
  it('RunsAnalyticsPanel keeps USD prices & token counts single-line nowrap and displays unpriced legend', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const call = async () => ({
      summary: { total_runs: 10, completed_runs: 8, failed_runs: 2, success_rate_pct: 80, total_tokens: 900_000, total_cost_usd: 1.31, unpriced_tokens: 400_000, today_cost_usd: 0.12, month_cost_usd: 1.31 },
      budget: { daily_usd: 0, monthly_usd: 0, daily_pct: 0, monthly_pct: 0, status: 'unset' },
      daily: [{ date: '2026-12-25', runs: 10, failed: 2, tokens: 900_000, cost_usd: 1.31 }],
      by_workspace: [{ workspace_id: 'ws-long-uuid', name: 'ws-8186f4b4-dd47-4f3d-a2fc', runs: 6, tokens: 744_900, cost_usd: 0.99 }],
      by_model: [{ backend: 'claude-code', model: 'hroze/deepseek-v4.1-flash', runs: 6, tokens: 527_500, cost_usd: 1.31 }],
    });
    const Panel = createRunsAnalyticsPanel({ React, call, Button, Problem });
    let r = render(Panel, { t: zh });
    r.runEffects();
    await new Promise(res => setTimeout(res, 15));
    r = render(Panel, { t: zh });
    const modelCard = findByTestId(r.tree, 'analytics-by-model');
    let strongPrice = null;
    walk(modelCard, n => { if (n.type === 'strong' && textOf(n) === '$1.31') strongPrice = n; });
    assert.ok(strongPrice, 'expected $1.31 price cell');
    assert.equal(strongPrice.props.style?.whiteSpace, 'nowrap');
    assert.equal(strongPrice.props.style?.flex, 'none');
    const legend = findByTestId(r.tree, 'analytics-unpriced-legend');
    assert.ok(legend && textOf(legend).includes('未上报美元计费'));
  });

  it('RunHistoryPanel hides +0/-0 diff chips, localizes Raw events in zh-CN, and filters history tree by search & state', async () => {
    const { React, Badge, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const call = async method => {
      if (method === 'agent.history') {
        return {
          count: 3,
          roots: [
            { run_id: 'run-zero', backend: 'opencode', state: 'completed', read: true, diff_summary: { additions: 0, deletions: 0 }, children: [] },
            { run_id: 'run-parent', backend: 'codex', label: 'coder-r1', state: 'completed', read: false, diff_summary: { additions: 12, deletions: 2 }, children: [
              { run_id: 'run-child-fail', backend: 'agy', label: 'audit', state: 'failed', read: false, children: [] },
            ] },
          ],
        };
      }
      if (method === 'agent.replay') {
        return { events: [{ seq: 1, kind: 'assistant_delta', data: { delta: 'hi' } }] };
      }
      return {};
    };
    const History = createRunHistoryPanel({ React, call, Badge, Button, Problem });
    let r = render(History, { t: zh, defaultOpen: true });
    r.runEffects();
    await new Promise(res => setTimeout(res, 15));
    r = render(History, { t: zh, defaultOpen: true });
    const panelTxt = textOf(findByTestId(r.tree, 'run-history-panel'));
    assert.ok(!panelTxt.includes('+0/-0'), `must not display +0/-0 chip: ${panelTxt}`);
    assert.ok(panelTxt.includes('+12/-2'), 'non-zero diff chip must still display');

    await findByTestId(r.tree, 'history-replay-run-zero').props.onClick();
    r = render(History, { t: zh, defaultOpen: true });
    const replayTxt = textOf(findByTestId(r.tree, 'run-history-structured'));
    assert.ok(replayTxt.includes('原始事件 (1)'), `expected zh Raw events label, got: ${replayTxt}`);

    // Filter by failed state -> keeps run-parent (ancestor) + run-child-fail, hides run-zero
    findByTestId(r.tree, 'run-history-state-failed').props.onClick();
    r = render(History, { t: zh, defaultOpen: true });
    assert.equal(findByTestId(r.tree, 'history-replay-run-zero'), null);
    assert.ok(findByTestId(r.tree, 'history-replay-run-child-fail'));

    // Search miss -> shows empty state
    findByTestId(r.tree, 'run-history-filter').props.onChange({ target: { value: 'does-not-exist' } });
    r = render(History, { t: zh, defaultOpen: true });
    assert.ok(findByTestId(r.tree, 'run-history-no-matches'));
  });

  it('persists analytics view mode in sessionStorage and scopes RunsTab workspace dropdown to selected host', () => {
    const store = new Map();
    const prevStorage = globalThis.sessionStorage;
    globalThis.sessionStorage = {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, String(v)); },
    };
    try {
      saveRunsViewMode('analytics');
      assert.equal(loadRunsViewMode(), 'analytics');
      saveRunsViewMode('board');
      assert.equal(loadRunsViewMode(), 'board');
      saveRunsViewMode('list');
      assert.equal(loadRunsViewMode(), 'list');
    } finally {
      globalThis.sessionStorage = prevStorage;
    }

    const { React, Badge, Button, TextInput, Empty, SectionHead, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const RunsTab = createRunsTab({ React, call: async () => ({}), Badge, Button, TextInput, Empty, SectionHead, Problem, requestId: () => 'req', timeoutMs: 5000 });
    const data = {
      hosts: [{ host_id: 'h1', name: 'host-a' }, { host_id: 'h2', name: 'host-b' }],
      workspaces: [
        { workspace_id: 'w1', host_id: 'h1', name: 'ws-on-a' },
        { workspace_id: 'w2', host_id: 'h2', name: 'ws-on-b' },
      ],
      runs: [{ run_id: 'r1', environment_id: 'w1', backend: 'codex', state: 'completed' }],
      egress: {},
      profiles: [],
    };
    const props = { t: zh, data, hostName: id => (id === 'h1' ? 'host-a' : 'host-b'), run() {}, busy: null, load() {} };
    let r = render(RunsTab, props);
    findByTestId(r.tree, 'runs-filter-workspace').props.onChange({ target: { value: 'w2' } });
    r = render(RunsTab, props);
    assert.equal(findByTestId(r.tree, 'runs-filter-workspace').props.value, 'w2');
    // Switch hostFilter to h1 -> workspace dropdown must only include ws-on-a and reset w2 to ''!
    findByTestId(r.tree, 'runs-filter-host').props.onChange({ target: { value: 'h1' } });
    r = render(RunsTab, props);
    const wsSel = findByTestId(r.tree, 'runs-filter-workspace');
    assert.equal(wsSel.props.value, '', 'workspaceFilter must reset when hostFilter switches away');
    const wsOptTxt = textOf(wsSel);
    assert.ok(wsOptTxt.includes('ws-on-a') && !wsOptTxt.includes('ws-on-b'), `workspace options must be scoped to h1: ${wsOptTxt}`);
  });
});
