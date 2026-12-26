import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCockpitDiffDrawer } from './cockpit-diff-drawer.mjs';
import { createBranchPanel } from './cockpit-diff-helpers.mjs';
import { cghFormatRelTime, createCommitHistorySection } from './cockpit-git-history.mjs';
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
  const Button = ({ label, onClick, disabled, testId, submit }) =>
    h('button', { type: submit ? 'submit' : 'button', onClick, disabled, 'data-testid': testId }, label);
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

describe('Round 14: Git Power-User Workflows (Localized History, Branch Filter, Untracked Badge, Amend & Dismissible Feedback)', () => {
  it('cghFormatRelTime localizes LC_ALL=C git relative timestamps cleanly in zh-CN and en-US', () => {
    const zh = TEXT.zh;
    const en = TEXT.en;
    assert.equal(cghFormatRelTime('2 seconds ago', zh), '2秒前');
    assert.equal(cghFormatRelTime('14 minutes ago', zh), '14分钟前');
    assert.equal(cghFormatRelTime('3 hours ago', zh), '3小时前');
    assert.equal(cghFormatRelTime('5 days ago', zh), '5天前');
    assert.equal(cghFormatRelTime('2 weeks ago', zh), '2周前');
    assert.equal(cghFormatRelTime('4 months ago', zh), '4个月前');
    assert.equal(cghFormatRelTime('1 year ago', zh), '1年前');
    assert.equal(cghFormatRelTime('5 days ago', en), '5d');
    assert.equal(cghFormatRelTime('just now', zh), 'just now');
  });

  it('CommitHistorySection renders localized relative times and live commit search filter when >= 6 commits', async () => {
    const { React, Button, render } = makeHarness();
    const zh = TEXT.zh;
    const commits = Array.from({ length: 6 }, (_, i) => ({
      hash: `abcdef${i}0123456789012345678901234567890`,
      short_hash: `abcdef${i}`,
      author: i === 2 ? 'alice' : 'bob',
      relative_time: i === 0 ? '2 seconds ago' : `${i + 1} days ago`,
      subject: i === 2 ? 'feat: split diff review' : `chore: step ${i}`,
      refs: i === 0 ? ['HEAD -> main'] : [],
      files_changed: 1, insertions: 3, deletions: 1,
    }));
    const call = async method => (method === 'git.commits' ? { commits } : {});
    const History = createCommitHistorySection({ React, call, Button });
    let r = render(History, { t: zh, workspaceId: 'ws-1' });
    r.runEffects();
    await new Promise(res => setTimeout(res, 10));
    r = render(History, { t: zh, workspaceId: 'ws-1' });
    const listTxt = textOf(findByTestId(r.tree, 'git-history-list'));
    assert.ok(listTxt.includes('2秒前') && listTxt.includes('5天前'), `expected zh timestamps, got: ${listTxt}`);
    assert.ok(!listTxt.includes('days ago'), `must not leak English relative_time in zh-CN: ${listTxt}`);

    const filterInput = findByTestId(r.tree, 'git-history-filter');
    assert.ok(filterInput, 'expected git-history-filter when >= 6 commits');
    filterInput.props.onChange({ target: { value: 'alice' } });
    r = render(History, { t: zh, workspaceId: 'ws-1' });
    assert.ok(findByTestId(r.tree, 'git-commit-abcdef2'));
    assert.equal(findByTestId(r.tree, 'git-commit-abcdef0'), null);

    findByTestId(r.tree, 'git-history-filter').props.onChange({ target: { value: 'nonexistent-xyz' } });
    r = render(History, { t: zh, workspaceId: 'ws-1' });
    assert.ok(findByTestId(r.tree, 'git-history-no-matches'));
  });

  it('BranchPanel renders live branch filter when >= 5 branches and handles empty matches', () => {
    const { React, Button, render } = makeHarness();
    const zh = TEXT.zh;
    const branches = [
      { name: 'main', current: true, remote: false, commit: '1111111' },
      { name: 'feat/auth', current: false, remote: false, commit: '2222222' },
      { name: 'feat/billing', current: false, remote: false, commit: '3333333' },
      { name: 'fix/dark-mode', current: false, remote: false, commit: '4444444' },
      { name: 'origin/release-v2', current: false, remote: true, commit: '5555555' },
    ];
    const Panel = createBranchPanel({ React, call: async () => ({}), Button });
    let r = render(Panel, { t: zh, workspaceId: 'ws-1', branches, loading: false, busy: null, setBusy() {} });
    const filter = findByTestId(r.tree, 'cockpit-branch-filter');
    assert.ok(filter, 'expected branch filter when >= 5 branches');
    filter.props.onChange({ target: { value: 'dark' } });
    r = render(Panel, { t: zh, workspaceId: 'ws-1', branches, loading: false, busy: null, setBusy() {} });
    assert.ok(findByTestId(r.tree, 'cockpit-branch-fix/dark-mode'));
    assert.equal(findByTestId(r.tree, 'cockpit-branch-feat/auth'), null);
    findByTestId(r.tree, 'cockpit-branch-filter').props.onChange({ target: { value: 'zzzzz' } });
    r = render(Panel, { t: zh, workspaceId: 'ws-1', branches, loading: false, busy: null, setBusy() {} });
    assert.ok(findByTestId(r.tree, 'cockpit-branch-no-matches'));
  });

  it('CockpitDiffDrawer renders untracked badge, localized Amend label/submit, short 7-char commit SHA & dismissible feedback', async () => {
    const { React, Button, Problem, render } = makeHarness();
    const zh = TEXT.zh;
    const statusRes = {
      repository: true,
      branch: { head: 'feat/r14', ahead: 0, behind: 0, upstream: null },
      entries: [
        { path: 'notes.txt', kind: 'untracked', staged: false, unstaged: true },
        { path: 'app.js', kind: 'modified', staged: true, unstaged: false },
      ],
    };
    const call = async method => {
      if (method === 'git.status') return statusRes;
      if (method === 'git.checkpoint.list') return { checkpoints: [] };
      if (method === 'git.commit') return { commit: { hash: '332593966a56cc9ef9a8ba46e1a80f3e2433837d' }, repository: true, branch: statusRes.branch, entries: [] };
      return {};
    };
    const Drawer = createCockpitDiffDrawer({ React, call, Button, Problem });
    const initialDiff = { files: [{ path: 'notes.txt', additions: 0, deletions: 0 }, { path: 'app.js', additions: 4, deletions: 1 }] };
    let r = render(Drawer, { t: zh, workspaceId: 'ws-1', initialDiff, diffSource: 'workspace' });
    r.runEffects();
    await new Promise(res => setTimeout(res, 10));
    r = render(Drawer, { t: zh, workspaceId: 'ws-1', initialDiff, diffSource: 'workspace' });

    const untrackedTxt = textOf(findByTestId(r.tree, 'cockpit-diff-file-notes.txt'));
    assert.ok(untrackedTxt.includes('新文件'), `expected 新文件 badge on untracked file, got: ${untrackedTxt}`);
    assert.ok(!untrackedTxt.includes('+0 -0'), `must not show misleading +0 -0 on untracked file: ${untrackedTxt}`);

    const formTxtBefore = textOf(findByTestId(r.tree, 'cockpit-commit-form'));
    assert.ok(formTxtBefore.includes('追加修正'), `expected localized Amend checkbox in zh-CN, got: ${formTxtBefore}`);

    findByTestId(r.tree, 'cockpit-commit-amend').props.onChange({ target: { checked: true } });
    findByTestId(r.tree, 'cockpit-commit-input').props.onChange({ target: { value: 'fix: amend test' } });
    r = render(Drawer, { t: zh, workspaceId: 'ws-1', initialDiff, diffSource: 'workspace' });
    assert.equal(textOf(findByTestId(r.tree, 'cockpit-commit-btn')), '修正上次提交');

    await findByTestId(r.tree, 'cockpit-commit-form').props.onSubmit({ preventDefault() {} });
    r = render(Drawer, { t: zh, workspaceId: 'ws-1', initialDiff, diffSource: 'workspace' });
    const fbTxt = textOf(findByTestId(r.tree, 'cockpit-diff-feedback'));
    assert.ok(fbTxt.includes('3325939') && !fbTxt.includes('332593966a56'), `expected short 7-char SHA in feedback, got: ${fbTxt}`);
    findByTestId(r.tree, 'cockpit-diff-feedback-dismiss').props.onClick();
    r = render(Drawer, { t: zh, workspaceId: 'ws-1', initialDiff, diffSource: 'workspace' });
    assert.equal(findByTestId(r.tree, 'cockpit-diff-feedback'), null, 'feedback banner must dismiss cleanly');
  });
});
