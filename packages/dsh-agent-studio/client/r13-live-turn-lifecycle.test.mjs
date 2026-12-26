import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCockpitRunInspector, riBuildTimeline, riRenderTimelineItems } from './cockpit-run-inspector.mjs';
import { createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { createRunRetryBar } from './super-agent-launcher-ui.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createBranchPanel, createCheckpointsSection } from './cockpit-diff-helpers.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  const states = new Map();
  let curIdx = 0;
  let effects = [];
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat().filter(c => c !== null && c !== undefined && c !== false);
      if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
      return { type, props: props ?? {}, children: flat };
    },
    useState(init) {
      const i = curIdx++;
      if (!states.has(i)) states.set(i, typeof init === 'function' ? init() : init);
      return [states.get(i), next => states.set(i, typeof next === 'function' ? next(states.get(i)) : next)];
    },
    useEffect(fn) { effects.push(fn); },
    useRef(init) {
      const i = curIdx++;
      if (!states.has(i)) states.set(i, { current: init });
      return states.get(i);
    },
  };
  const render = (Comp, props) => {
    curIdx = 0;
    effects = [];
    const tree = Comp(props);
    return { tree, runEffects: () => { for (const fn of effects) fn(); } };
  };
  const h = React.createElement;
  const Button = ({ label, onClick, disabled, testId, submit, variant }) =>
    h('button', { type: submit ? 'submit' : 'button', onClick, disabled, 'data-testid': testId, 'data-variant': variant }, label);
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

describe('Round 13: Live Turn Lifecycle, Inspector, Retry Bar, Picker Stop-Switch & Checkpoints Polish', () => {
  it('renders OpenCode completed tool calls as ok/✓ and localizes diff file count', async () => {
    const { React, h, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const timeline = riBuildTimeline([
      { seq: 1, kind: 'tool_call', data: { part: { callID: 'c1', tool: 'write', state: { status: 'completed', title: 'r13.txt' } } } },
      { seq: 2, kind: 'tool_call', data: { part: { callID: 'c2', tool: 'bash', state: { status: 'running', title: 'pytest' } } } },
    ]);
    const nodes = riRenderTimelineItems(h, { timeline, run: { run_id: 'r1' }, t: zh });
    assert.equal(nodes[0].props['data-tone'], 'ok');
    assert.ok(textOf(nodes[0]).includes('✓'), 'completed OpenCode tool must show ✓, not ⋯');
    assert.equal(nodes[1].props['data-tone'], 'warn');
    assert.ok(textOf(nodes[1]).includes('⋯'), 'running tool still shows ⋯');

    const call = async method => {
      if (method === 'agent.replay') return { events: [] };
      if (method === 'agent.diff') return { diff_summary: { additions: 5, deletions: 1, files: [{ path: 'a.py', additions: 5, deletions: 1 }] } };
      return {};
    };
    const Inspector = createCockpitRunInspector({ React, call, Button, Problem });
    const run = { run_id: 'r1', backend: 'opencode', state: 'completed' };
    let r = render(Inspector, { t: zh, run, workspaceId: 'ws-1' });
    r.runEffects();
    findByTestId(r.tree, 'ri-tab-diff').props.onClick();
    r = render(Inspector, { t: zh, run, workspaceId: 'ws-1' });
    r.runEffects();
    await new Promise(res => setTimeout(res, 10));
    r = render(Inspector, { t: zh, run, workspaceId: 'ws-1' });
    const diffTxt = textOf(findByTestId(r.tree, 'ri-diff-output'));
    assert.ok(diffTxt.includes('1 个文件'), `expected zh file count, got: ${diffTxt}`);
    assert.ok(!diffTxt.includes('file(s)'), `must not leak English file(s) in zh-CN: ${diffTxt}`);
  });

  it('freezes terminal run duration when finished_at is missing and hides finished missions in workspace Runs drawer', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    assert.equal(zh.cockpitRunsBtn, '任务');
    const calls = [];
    const call = async (method, payload) => {
      calls.push({ method, payload });
      return { missions: [] };
    };
    const Drawer = createCockpitRunsDrawer({ React, call, Button, Problem });
    const t0 = new Date(Date.now() - 3600_000).toISOString();
    const t1 = new Date(Date.now() - 3600_000 + 12_000).toISOString();
    const runs = [{ run_id: 'r-done', backend: 'opencode', state: 'completed', started_at: t0, last_event_at: t1 }];
    const r = render(Drawer, { t: zh, sessionRuns: runs, workspaceId: 'ws-1', fleet: null });
    r.runEffects();
    const missionCall = calls.find(c => c.method === 'mission.list');
    assert.equal(missionCall?.payload?.include_finished, false, 'workspace drawer must only load live missions');
    const nodeTxt = textOf(findByTestId(r.tree, 'cockpit-run-node-r-done'));
    assert.ok(nodeTxt.includes('12s'), `expected frozen 12s duration from last_event_at, got: ${nodeTxt}`);
    assert.ok(!nodeTxt.includes('60m'), `terminal run must not tick against Date.now(): ${nodeTxt}`);
  });

  it('RunRetryBar defaults dsh runs to opencode takeover, includes custom harnesses, and avoids EN CJK leaks', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const en = TEXT.en;
    const zh = TEXT.zh;
    const retryCalls = [];
    const call = async (m, p) => { retryCalls.push({ m, p }); return { run: { run_id: 'r-new' } }; };
    const RetryBar = createRunRetryBar({ React, call, Button, Problem });

    const rDsh = render(RetryBar, { t: zh, run: { run_id: 'r-dsh', backend: 'dsh', state: 'failed' } });
    const selDsh = findByTestId(rDsh.tree, 'run-retry-backend-r-dsh');
    const submitBtn = findByTestId(rDsh.tree, 'run-retry-submit-r-dsh');
    assert.equal(selDsh.props.value, 'opencode', 'dsh run must default retry select to opencode');
    assert.ok(textOf(submitBtn).includes('换 opencode 接盘'), `expected takeover button, got: ${textOf(submitBtn)}`);
    await findByTestId(rDsh.tree, 'run-retry-bar-r-dsh').props.onSubmit({ preventDefault() {} });
    assert.equal(retryCalls[0].p.backend, 'opencode', 'submitting retry for dsh run must dispatch opencode, never dsh');

    const h2 = makeHarness();
    const RetryBarEn = createRunRetryBar({ React: h2.React, call, Button: h2.Button, Problem: h2.Problem });
    const rM8 = h2.render(RetryBarEn, { t: en, run: { run_id: 'r-m8', backend: 'cursor-cli', state: 'failed' } });
    const barTxt = textOf(findByTestId(rM8.tree, 'run-retry-bar-r-m8'));
    assert.ok(barTxt.includes('cursor-cli (orig)'), `expected custom M8 harness option with (orig), got: ${barTxt}`);
    assert.equal(/[\u4e00-\u9fff]/.test(barTxt), false, `EN RunRetryBar must not leak CJK: ${barTxt}`);
  });

  it('CockpitModelPicker Stop & switch passes _closeOnSuccess: true inside patch and closes popover', async () => {
    const { React, Button, render } = makeHarness();
    const en = TEXT.en;
    const policyCalls = [];
    const call = async (method, payload) => {
      if (method === 'session.policy.set') {
        policyCalls.push(payload);
        if (payload.stop_active) return { policy: { backend: 'codex', model: 'gpt-5' }, model_switch: { mode: 'switched', model: 'gpt-5' } };
        return { model_switch: { mode: 'fork_required', reason: 'active_run', model: 'gpt-5', previous_backend: 'opencode' } };
      }
      return {};
    };
    const Picker = createCockpitModelPicker({ React, call, Button });
    const rich = {
      session_policy: { backend: 'opencode', model: 'm1', permission_mode: 'auto_edit' },
      code_agents: [
        { id: 'opencode', name: 'OpenCode', ready: true, models: [{ id: 'm1', label: 'M1', dsh_provider: 'studio:opencode', dsh_model: 'm1' }] },
        { id: 'codex', name: 'Codex', ready: true, models: [{ id: 'gpt-5', label: 'GPT-5', dsh_provider: 'studio:codex', dsh_model: 'gpt-5' }] },
      ],
    };
    let r = render(Picker, { t: en, sessionId: 's1', rich });
    findByTestId(r.tree, 'cockpit-model-picker-toggle').props.onClick();
    r = render(Picker, { t: en, sessionId: 's1', rich });
    findByTestId(r.tree, 'picker-agent-codex').props.onClick();
    r = render(Picker, { t: en, sessionId: 's1', rich });
    findByTestId(r.tree, 'picker-model-GPT-5').props.onClick();
    await new Promise(res => setTimeout(res, 15));
    r = render(Picker, { t: en, sessionId: 's1', rich });
    const stopSwitchBtn = findByTestId(r.tree, 'picker-stop-switch-btn');
    assert.ok(stopSwitchBtn, 'expected picker-stop-switch-btn on fork_required');
    stopSwitchBtn.props.onClick();
    await new Promise(res => setTimeout(res, 15));
    r = render(Picker, { t: en, sessionId: 's1', rich });
    assert.equal(policyCalls.at(-1)?.stop_active, true);
    assert.equal(findByTestId(r.tree, 'cockpit-model-picker'), null, 'popover must close after Stop & switch succeeds');
  });

  it('CheckpointsSection localizes metadata/untracked, classifies ---/+++ headers as meta, and BranchPanel localizes remote', async () => {
    const { React, Button, render } = makeHarness();
    const zh = TEXT.zh;
    const call = async method => {
      if (method === 'git.checkpoint.diff') {
        return {
          added_untracked: ['tmp.txt'],
          diff_text: 'diff --git a/a.py b/a.py\nindex 111..222 100644\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-old\n+new',
        };
      }
      return {};
    };
    const Checkpoints = createCheckpointsSection({ React, call, Button });
    const cp = { id: 'cp1', label: 'snap', short_oid: 'abcd1234', dirty: true, changed_files: 2, auto: false, created_at: new Date(Date.now() - 7200_000).toISOString() };
    let r = render(Checkpoints, { t: zh, workspaceId: 'ws-1', checkpoints: [cp], loading: false, busy: null, setBusy() {} });
    const rowTxt = textOf(findByTestId(r.tree, 'cockpit-cp-cp1'));
    assert.ok(rowTxt.includes('2 文件') && rowTxt.includes('2小时前'), `expected localized zh checkpoint meta, got: ${rowTxt}`);

    await findByTestId(r.tree, 'cockpit-cp-diff-cp1').props.onClick();
    r = render(Checkpoints, { t: zh, workspaceId: 'ws-1', checkpoints: [cp], loading: false, busy: null, setBusy() {} });
    const diffView = findByTestId(r.tree, 'cockpit-cp-diff-view-cp1');
    const lines = [];
    walk(diffView, n => { if (n.props?.className === 'as-diff-line') lines.push({ kind: n.props['data-kind'], text: textOf(n) }); });
    assert.ok(lines.some(l => l.text.includes('[未跟踪] tmp.txt')), 'expected localized untracked label');
    assert.equal(lines.find(l => l.text.startsWith('--- a/'))?.kind, 'meta', '--- header must be meta, not del');
    assert.equal(lines.find(l => l.text.startsWith('+++ b/'))?.kind, 'meta', '+++ header must be meta, not add');
    assert.equal(lines.find(l => l.text === '-old')?.kind, 'del');
    assert.equal(lines.find(l => l.text === '+new')?.kind, 'add');

    const h2 = makeHarness();
    const Branches = createBranchPanel({ React: h2.React, call, Button: h2.Button });
    const rb = h2.render(Branches, { t: zh, workspaceId: 'ws-1', branches: [{ name: 'origin/feat', remote: true, current: false }], loading: false, busy: null, setBusy() {} });
    assert.ok(textOf(rb.tree).includes('远程'), 'expected localized remote branch badge');
  });
});
