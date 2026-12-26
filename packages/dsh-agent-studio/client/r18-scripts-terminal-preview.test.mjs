import test from 'node:test';
import assert from 'node:assert/strict';
import { createCockpitScriptsDrawer } from './cockpit-scripts-drawer.mjs';
import { createCockpitSkillsDrawer } from './cockpit-skills-drawer.mjs';
import { createCockpitTerminalDrawer } from './cockpit-terminal-drawer.mjs';
import { ctmCountSearchMatches, ctmRenderTerminalLines } from './terminal-helpers.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createPreviewFeedbackPanel } from './preview-feedback.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  const byComp = new Map();
  let curComp = null;
  let stateIdx = 0;
  let effectIdx = 0;
  let refIdx = 0;
  const pendingEffects = [];

  const getStore = comp => {
    if (!byComp.has(comp)) byComp.set(comp, { states: [], effects: [], refs: [] });
    return byComp.get(comp);
  };

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) };
    },
    useState(init) {
      const store = getStore(curComp);
      const i = stateIdx++;
      if (!(i in store.states)) store.states[i] = typeof init === 'function' ? init() : init;
      const set = val => { store.states[i] = typeof val === 'function' ? val(store.states[i]) : val; };
      return [store.states[i], set];
    },
    useEffect(fn, deps) {
      const store = getStore(curComp);
      const i = effectIdx++;
      const prev = store.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          store.effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
        });
      }
    },
    useRef(init) {
      const store = getStore(curComp);
      const i = refIdx++;
      if (!(i in store.refs)) store.refs[i] = { current: init };
      return store.refs[i];
    },
  };

  const Button = props => React.createElement('button', {
    type: props.submit ? 'submit' : 'button',
    disabled: props.disabled,
    onClick: props.onClick,
    'data-testid': props.testId,
  }, props.label);

  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const prevComp = curComp;
      const prevS = stateIdx;
      const prevE = effectIdx;
      const prevR = refIdx;
      curComp = node.type;
      stateIdx = 0;
      effectIdx = 0;
      refIdx = 0;
      const out = node.type({ ...node.props, children: node.children });
      curComp = prevComp;
      stateIdx = prevS;
      effectIdx = prevE;
      refIdx = prevR;
      return expand(out);
    }
    return { ...node, children: (node.children ?? []).map(expand) };
  };

  const render = (Comp, props) => {
    const tree = expand(React.createElement(Comp, props));
    while (pendingEffects.length > 0) pendingEffects.shift()();
    return tree;
  };

  const unmount = () => {
    for (const store of byComp.values()) {
      for (const eff of store.effects) eff?.cleanup?.();
      store.effects = [];
    }
  };

  return { React, Button, render, unmount };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const ch of node.children ?? []) findAll(ch, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n.props?.['data-testid'] === id)[0] ?? null;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join('');
}

test('CockpitScriptsDrawer localizes saved badge, run status, exit code, empty output & exposes Copy Output', async () => {
  const { React, Button, render } = makeHarness();
  const Drawer = createCockpitScriptsDrawer({
    React,
    call: async method => {
      if (method === 'workspace.scripts.list') {
        return {
          scripts: [{ id: 's1', name: 'check', source: 'saved', command: 'echo ok' }],
          runs: [
            { run_id: 'r1', script_id: 's1', name: 'check', state: 'exited', exit_code: 0, output: '\x1b[32mhello\x1b[0m\n' },
            { run_id: 'r2', script_id: 's1', name: 'empty', state: 'exited', exit_code: 0, output: '' },
          ],
        };
      }
      return {};
    },
    Button,
    Problem: () => null,
  });

  render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  await new Promise(r => setTimeout(r, 0));
  let tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });

  assert.match(textOf(findByTestId(tree, 'script-row-s1')), /自定义/);
  assert.doesNotMatch(textOf(findByTestId(tree, 'script-row-s1')), /\bsaved\b/);
  assert.equal(textOf(findByTestId(tree, 'script-run-status')), 'check · 已退出 (退出码 0)');
  assert.ok(findByTestId(tree, 'script-copy-output'), 'copy output button should render when output is non-empty');

  // Switch to run r2 (no output) -> localized （无输出）
  findByTestId(tree, 'script-run-tab-r2').props.onClick();
  tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  assert.equal(textOf(findByTestId(tree, 'script-log-output')), '（无输出）');
});

test('CockpitSkillsDrawer localizes card kind badges in ZH and EN', async () => {
  const { React, Button, render } = makeHarness();
  const Drawer = createCockpitSkillsDrawer({
    React,
    call: async () => ({
      items: [
        { id: '1', slug: 'sec-tpl', kind: 'template', name: 'Audit', builtin: true, content: 'x' },
        { id: '2', slug: 'safe-rule', kind: 'rule', name: 'Safe', builtin: true, content: 'y' },
        { id: '3', slug: 'my-skill', kind: 'skill', name: 'Skill', builtin: false, content: 'z' },
      ],
    }),
    Button,
    Problem: () => null,
  });

  render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' } });
  await Promise.resolve();
  await Promise.resolve();
  const zhTree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' } });
  assert.equal(textOf(findByTestId(zhTree, 'skill-kind-sec-tpl')), '模板');
  assert.equal(textOf(findByTestId(zhTree, 'skill-kind-safe-rule')), '规则');
  assert.equal(textOf(findByTestId(zhTree, 'skill-kind-my-skill')), '技能');

  const enTree = render(Drawer, { t: TEXT.en, workspace: { workspace_id: 'ws-1' } });
  assert.equal(textOf(findByTestId(enTree, 'skill-kind-sec-tpl')), 'Template');
  assert.equal(textOf(findByTestId(enTree, 'skill-kind-safe-rule')), 'Rule');
  assert.equal(textOf(findByTestId(enTree, 'skill-kind-my-skill')), 'Skill');
});

test('Terminal drawer appends new tabs chronologically & supports scrollback search highlighting', async () => {
  const { React, Button, render, unmount } = makeHarness();
  const sampleLines = [[{ text: 'Build OK: 2 warnings' }], [{ text: 'WARN: check cache' }]];
  assert.equal(ctmCountSearchMatches(sampleLines, 'warn'), 2);
  const rendered = ctmRenderTerminalLines({ React, lines: sampleLines, taSpanStyle: () => null, t: TEXT.zh, searchQuery: 'warn' });
  const hits = findAll({ children: rendered }, n => n.props?.['data-testid'] === 'terminal-search-hit');
  assert.equal(hits.length, 2);

  let nextId = 1;
  const origES = globalThis.EventSource;
  globalThis.EventSource = undefined;
  try {
    const Drawer = createCockpitTerminalDrawer({
      React,
      call: async method => {
        if (method === 'terminal.list') return { terminals: [{ term_id: 't1', name: 'Shell 1', state: 'running', cols: 80, rows: 24 }] };
        if (method === 'terminal.open') return { term_id: `t${++nextId}`, name: `Shell ${nextId}`, state: 'running', cols: 80, rows: 24 };
        if (method === 'terminal.read') return { chunks: [{ seq: 1, data: 'R18_MATCH_ONE\r\nR18_MATCH_TWO\r\n' }] };
        return {};
      },
      Button,
      Problem: () => null,
    });

    render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1', kind: 'host', remote_root: '/tmp' }, onClose: () => {} });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    let tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1', kind: 'host', remote_root: '/tmp' }, onClose: () => {} });

    // Open Shell 2 -> tabs should appear in chronological order: Shell 1, then Shell 2
    await findByTestId(tree, 'terminal-new-btn').props.onClick();
    tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1', kind: 'host', remote_root: '/tmp' }, onClose: () => {} });
    const tabBtns = findAll(tree, n => String(n.props?.['data-testid'] ?? '').startsWith('terminal-tab-'));
    assert.deepEqual(tabBtns.map(b => b.props['data-testid']), ['terminal-tab-t1', 'terminal-tab-t2']);

    // Switch back to t1, open search bar, query "r18_match" -> shows 2 处匹配
    findByTestId(tree, 'terminal-tab-t1').props.onClick();
    findByTestId(tree, 'terminal-search-toggle').props.onClick();
    tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1', kind: 'host', remote_root: '/tmp' }, onClose: () => {} });
    assert.ok(findByTestId(tree, 'terminal-search-bar'));
    findByTestId(tree, 'terminal-search-input').props.onChange({ target: { value: 'r18_match' } });
    tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1', kind: 'host', remote_root: '/tmp' }, onClose: () => {} });
    assert.equal(textOf(findByTestId(tree, 'terminal-search-count')), '2 处匹配');
  } finally {
    unmount();
    globalThis.EventSource = origES;
  }
});

test('PreviewDrawer styles accent link, shows TTL + extend notice, and PreviewFeedbackPanel puts errors above screenshot', async () => {
  const { React, Button, render } = makeHarness();
  const expiresAt = new Date(Date.now() + 29 * 60 * 1000).toISOString();
  const Drawer = createPreviewDrawer({
    React,
    call: async method => {
      if (method === 'preview.list') return [{ preview_id: 'p1', target_port: 18181, mode: 'csp_sandbox', url: 'http://10.0.0.1:3091/__p/abc/', expires_at: expiresAt }];
      if (method === 'workspace.ports') return { ports: [] };
      if (method === 'preview.extend') return { ok: true };
      return {};
    },
    Button,
    Problem: () => null,
  });

  render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  await new Promise(r => setTimeout(r, 0));
  let tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });

  const link = findByTestId(tree, 'preview-link');
  assert.equal(link.props.style?.color, 'var(--as-accent)');
  assert.equal(link.props.style?.textOverflow, 'ellipsis');
  assert.match(textOf(findByTestId(tree, 'preview-ttl-p1')), /剩 \d+ 分钟/);

  await findByTestId(tree, 'preview-extend').props.onClick();
  tree = render(Drawer, { t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  assert.equal(textOf(findByTestId(tree, 'preview-notice')), '已续期 30 分钟。');

  // PreviewFeedbackPanel: preview-error-list must appear BEFORE preview-screenshot-card in DOM order
  const Feedback = createPreviewFeedbackPanel({
    React,
    call: async method => {
      if (method === 'preview.inspect') return { ok: false, http_status: 200, latency_ms: 5, detected_errors: ['Boom'] };
      if (method === 'preview.screenshot') return { available: true, data_url: 'data:image/png;base64,AA==', width: 390, height: 844, bytes: 1024 };
      return {};
    },
    Button,
    Problem: () => null,
  });

  const fbTree0 = render(Feedback, { t: TEXT.zh, preview: { preview_id: 'p1', target_port: 18181 }, path: '/err', viewport: 'mobile', clientErrors: [] });
  findByTestId(fbTree0, 'preview-snapshot-btn').props.onClick();
  await new Promise(r => setTimeout(r, 0));
  const fbTree = render(Feedback, { t: TEXT.zh, preview: { preview_id: 'p1', target_port: 18181 }, path: '/err', viewport: 'mobile', clientErrors: [] });
  const idsInOrder = findAll(fbTree, n => n.props?.['data-testid'] === 'preview-error-list' || n.props?.['data-testid'] === 'preview-screenshot-card')
    .map(n => n.props['data-testid']);
  assert.deepEqual(idsInOrder, ['preview-error-list', 'preview-screenshot-card']);
});
