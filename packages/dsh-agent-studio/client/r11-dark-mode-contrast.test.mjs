import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ibxRelativeTime } from './cockpit-inbox-drawer.mjs';
import { createRunHistoryPanel } from './run-review-card.mjs';
import { TEXT } from './i18n.mjs';

function makeReact() {
  const states = [];
  const refs = [];
  const effects = [];
  let sIdx = 0;
  let rIdx = 0;
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c != null && c !== false);
      if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
      return { type, props: props ?? {}, children: flat };
    },
    reset() { sIdx = 0; rIdx = 0; },
    useState(init) {
      const idx = sIdx++;
      if (states.length <= idx) states.push(typeof init === 'function' ? init() : init);
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = rIdx++;
      if (refs.length <= idx) refs.push({ current: init });
      return refs[idx];
    },
    useEffect(fn) { effects.push(fn); },
    async flush() {
      const batch = effects.splice(0, effects.length);
      for (const fn of batch) fn();
      await new Promise(r => setTimeout(r, 15));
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

const Badge = ({ state, label }) => ({ type: 'span', props: { className: 'as-pill', 'data-state': state }, children: [label] });
const Button = ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] });
const Problem = ({ error }) => ({ type: 'div', props: {}, children: [String(error)] });

describe('Round 11: Dark Mode Contrast, Theme-Aware Diff Stats, Non-Wrapping Badges & Responsive Kanban', () => {
  it('styles.css resets button.as-chip background, themes select options, prevents badge wrap & auto-fits kanban columns', () => {
    const css = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    assert.match(css, /button\.as-chip\{[^}]*background:transparent/);
    assert.match(css, /button\.as-chip\[data-tone=bad\]\{[^}]*color-mix/);
    assert.match(css, /select\.as-input option\{[^}]*background:var\(--dsw-alias-bg-layer-2/);
    assert.match(css, /\.as-pill\{[^}]*white-space:nowrap[^}]*flex:none/);
    assert.match(css, /\.as-kanban-grid\{[^}]*repeat\(auto-fit,minmax\(220px,1fr\)\)/);
  });

  it('diff +/- counters across Inbox, Diff, History, Race & Session Cockpit use theme-aware --as-ok/--as-danger vars', () => {
    for (const file of [
      './cockpit-inbox-drawer.mjs',
      './cockpit-diff-drawer.mjs',
      './cockpit-git-history.mjs',
      './cockpit-race-drawer.mjs',
      './session-cockpit.mjs',
    ]) {
      const src = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
      assert.doesNotMatch(src, /color:\s*'#2e9d57'/, `${file} must not hardcode light-mode #2e9d57`);
      assert.doesNotMatch(src, /color:\s*'#d6453d'/, `${file} must not hardcode light-mode #d6453d`);
      assert.match(src, /var\(--as-ok/, `${file} should use var(--as-ok)`);
      assert.match(src, /var\(--as-danger/, `${file} should use var(--as-danger)`);
    }
  });

  it('ibxRelativeTime localizes Chinese relative times while keeping compact English format', () => {
    const now = Date.now();
    assert.match(ibxRelativeTime(new Date(now - 25_000).toISOString(), true), /秒前$/);
    assert.match(ibxRelativeTime(new Date(now - 5 * 60_000).toISOString(), true), /^5分钟前$/);
    assert.match(ibxRelativeTime(new Date(now - 3 * 3600_000).toISOString(), true), /^3小时前$/);
    assert.match(ibxRelativeTime(new Date(now - 2 * 86400_000).toISOString(), true), /^2天前$/);
    assert.equal(ibxRelativeTime(new Date(now - 3 * 3600_000).toISOString(), false), '3h');
  });

  it('RunHistoryPanel keeps backend names non-wrapping and truncates long run IDs cleanly', async () => {
    const R = makeReact();
    const Panel = createRunHistoryPanel({
      React: R, Badge, Button, Problem,
      call: async () => ({
        count: 1,
        roots: [{ run_id: 'run-c67d95d4-b9d3-4e6a-88e5-639e8663418f', backend: 'codex', label: 'coder-r2', state: 'completed', last_seq: 46 }],
      }),
    });
    Panel({ t: TEXT.zh, defaultOpen: true });
    await R.flush();
    R.reset();
    const tree = Panel({ t: TEXT.zh, defaultOpen: true });
    const row = findByTestId(tree, 'run-history-node').children[0];
    assert.equal(row.children[0].props.style?.whiteSpace, 'nowrap');
    assert.equal(row.children[0].props.style?.flex, 'none');
    const idNode = row.children.find(c => typeof c?.props?.title === 'string' && c.props.title.includes('run-c67d95d4'));
    assert.ok(idNode, 'long run_id should carry title tooltip');
    assert.equal(idNode.props.style?.textOverflow, 'ellipsis');
    assert.equal(idNode.props.style?.whiteSpace, 'nowrap');
  });
});
