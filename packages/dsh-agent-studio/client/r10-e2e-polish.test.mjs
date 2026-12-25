import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpComputePopoverPlacement } from './cockpit-picker.mjs';
import { buildPaletteCommands, createCommandPalette, filterPaletteCommands, triggerCommandPalette } from './command-palette.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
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
    useCallback: fn => fn,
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

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join(' ');
}

const Button = ({ label, onClick, disabled, testId, submit }) => ({
  type: 'button',
  props: { onClick, disabled, 'data-testid': testId, type: submit ? 'submit' : 'button' },
  children: [label],
});
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });

describe('Round 10: Viewport-Safe Picker Placement, Full Cmd+K Workbench + A11y & Zero EN CJK Leaks', () => {
  it('cpComputePopoverPlacement prevents top-edge viewport clipping on centered New Session and short viewports', () => {
    const centered = cpComputePopoverPlacement({ top: 380, bottom: 408 }, 800);
    assert.equal(centered.below, true, 'should flip downward when spaceAbove < 390 and spaceBelow is larger');
    assert.ok(centered.maxHeight <= 800 - 408 - 14, `maxHeight ${centered.maxHeight} must fit below anchor`);

    const bottomDock = cpComputePopoverPlacement({ top: 720, bottom: 748 }, 800);
    assert.equal(bottomDock.below, false, 'should open upward from bottom composer');
    assert.equal(bottomDock.maxHeight, 440);

    const cramped = cpComputePopoverPlacement({ top: 310, bottom: 338 }, 600);
    const avail = cramped.below ? (600 - 338 - 14) : (310 - 14);
    assert.ok(cramped.maxHeight <= avail, `maxHeight ${cramped.maxHeight} must stay within available ${avail}px`);
    assert.ok(cramped.maxHeight >= 200);
  });

  it('Command Palette includes Git/PR/Runs/Verifier workbench jumps, localizes ZH run states & supports Home/End + footer', async () => {
    const opened = [];
    const handlers = { openWorkbenchSection: sec => opened.push(sec) };
    const itemsZh = buildPaletteCommands({
      isZh: true,
      handlers,
      data: {
        hosts: [{ host_id: 'h1', name: 'rb-arm64', daemon_online: true }],
        workspaces: [{ workspace_id: 'w1', host_id: 'h1', name: 'rb-sandbox-opencode', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
        runs: [
          { run_id: 'run-fail-1', environment_id: 'w1', backend: 'agy', state: 'failed', read_at: '2026-12-25T00:00:00Z' },
          { run_id: 'run-done-2', environment_id: 'w1', backend: 'codex', state: 'completed', read_at: '2026-12-25T00:00:00Z' },
        ],
      },
    });
    for (const sec of ['diff', 'pr', 'runs', 'verify', 'scripts', 'race', 'worktree', 'preview', 'terminal']) {
      const hit = itemsZh.find(x => x.id === `wb-${sec}`);
      assert.ok(hit, `expected workbench palette command wb-${sec}`);
      hit.run();
    }
    assert.deepEqual(opened, ['diff', 'pr', 'runs', 'verify', 'scripts', 'race', 'worktree', 'preview', 'terminal']);

    const failRun = itemsZh.find(x => x.id === 'run:run-fail-1');
    assert.match(failRun.subtitle, /\[失败\]/);
    assert.doesNotMatch(failRun.subtitle, /\[failed\]/);
    const doneRun = itemsZh.find(x => x.id === 'run:run-done-2');
    assert.match(doneRun.subtitle, /\[已完成\]/);
    assert.ok(filterPaletteCommands(itemsZh, 'git diff').some(x => x.id === 'wb-diff'));
    assert.ok(filterPaletteCommands(itemsZh, 'verifier').some(x => x.id === 'wb-verify'));

    // Render interactive palette & test Home / End + aria-activedescendant + footer
    const R = makeReact();
    const Palette = createCommandPalette({ React: R, isZh: () => true, handlers });
    Palette({ liveData: {} });
    await R.flush();
    triggerCommandPalette({});
    R.reset();
    let tree = Palette({ liveData: {} });
    const input = findByTestId(tree, 'studio-command-palette-input');
    assert.equal(input.props['aria-activedescendant'], 'as-pal-opt-0');
    assert.match(textOf(findByTestId(tree, 'studio-command-palette-foot')), /Home\/End/);

    input.props.onKeyDown({ key: 'End', preventDefault() {} });
    R.reset();
    tree = Palette({ liveData: {} });
    const endDesc = findByTestId(tree, 'studio-command-palette-input').props['aria-activedescendant'];
    assert.notEqual(endDesc, 'as-pal-opt-0', 'End key should jump to last option');

    findByTestId(tree, 'studio-command-palette-input').props.onKeyDown({ key: 'Home', preventDefault() {} });
    R.reset();
    tree = Palette({ liveData: {} });
    assert.equal(findByTestId(tree, 'studio-command-palette-input').props['aria-activedescendant'], 'as-pal-opt-0', 'Home key should jump back to first option');
  });

  it('QuickSetupCard renders zero CJK leaks in EN locale and localized DeepSeek Anthropic label in ZH', () => {
    const Ren = makeReact();
    const QuickEn = createQuickSetupCard({ React: Ren, call: async () => ({}), Button, Problem });
    const treeEn = QuickEn({ t: TEXT.en, hosts: [{ host_id: 'h1', name: 'rb-arm64' }], profiles: [] });
    const enBtn = findByTestId(treeEn, 'quick-preset-deepseek-claude');
    assert.equal(textOf(enBtn).trim(), 'DeepSeek (Anthropic)');
    assert.doesNotMatch(textOf(treeEn), /[\u4e00-\u9fff]/, 'QuickSetupCard in EN must have zero CJK characters');

    const Rzh = makeReact();
    const QuickZh = createQuickSetupCard({ React: Rzh, call: async () => ({}), Button, Problem });
    const treeZh = QuickZh({ t: TEXT.zh, hosts: [{ host_id: 'h1', name: 'rb-arm64' }], profiles: [] });
    assert.equal(textOf(findByTestId(treeZh, 'quick-preset-deepseek-claude')).trim(), 'DeepSeek (Claude 兼容)');
  });
});
