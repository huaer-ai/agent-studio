import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { taCreateBuffer, taFeed, taRenderSpans } from './terminal-ansi.mjs';
import { ctmCopyText, ctmLinkifySpans, ctmPushCmdHistory, ctmStepCmdHistory } from './terminal-helpers.mjs';
import { createCockpitTerminalDrawer } from './cockpit-terminal-drawer.mjs';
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

const Button = ({ label, onClick, disabled, testId, submit }) => ({
  type: 'button',
  props: { onClick, disabled, 'data-testid': testId, type: submit ? 'submit' : 'button' },
  children: [label],
});
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });

describe('Round 6: Interactive Web PTY Terminal Power-User Workflows', () => {
  it('ctmLinkifySpans detects Vite bold-port URLs split across ANSI style spans', () => {
    const buf = taCreateBuffer({ cols: 80, rows: 10 });
    taFeed(buf, '  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n');
    const [firstLine] = taRenderSpans(buf);
    assert.ok(firstLine.length >= 3, 'Vite bold port splits into multiple ANSI spans');
    const segs = ctmLinkifySpans(firstLine);
    const link = segs.find(s => s.port === 5173);
    assert.ok(link, 'cross-span Vite URL matched port 5173');
    assert.equal(link.parts.map(p => p.text).join(''), 'http://localhost:5173/');
    assert.ok(link.parts.some(p => p.text === '5173' && p.span.bold), 'bold styling on port preserved');
  });

  it('ctmPushCmdHistory & ctmStepCmdHistory recall previous commands and preserve draft', () => {
    let h = [];
    h = ctmPushCmdHistory(h, 'git status');
    h = ctmPushCmdHistory(h, 'npm test');
    h = ctmPushCmdHistory(h, 'git status');
    assert.deepEqual(h, ['npm test', 'git status']);

    const up1 = ctmStepCmdHistory(h, -1, '', -1, 'partial');
    assert.equal(up1.value, 'git status');
    assert.equal(up1.draft, 'partial');
    const up2 = ctmStepCmdHistory(h, up1.cursor, up1.draft, -1, up1.value);
    assert.equal(up2.value, 'npm test');
    const dn1 = ctmStepCmdHistory(h, up2.cursor, up2.draft, 1, up2.value);
    assert.equal(dn1.value, 'git status');
    const dn2 = ctmStepCmdHistory(h, dn1.cursor, dn1.draft, 1, dn1.value);
    assert.equal(dn2.value, 'partial');
    assert.equal(dn2.cursor, -1);
  });

  it('ctmCopyText falls back to document.execCommand when navigator.clipboard is unavailable', async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    let copied = '';
    try {
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
      const fakeTa = { value: '', style: {}, setAttribute() {}, focus() {}, select() {} };
      Object.defineProperty(globalThis, 'document', {
        value: {
          createElement: () => fakeTa,
          body: { appendChild() {}, removeChild() {} },
          execCommand: cmd => { if (cmd === 'copy') { copied = fakeTa.value; return true; } return false; },
        },
        configurable: true,
      });
      const ok = await ctmCopyText('hello-lan-http');
      assert.equal(ok, true);
      assert.equal(copied, 'hello-lan-http');
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else delete globalThis.document;
    }
  });

  it('CockpitTerminalDrawer shows 1-click Restart button on exited shell & localized sandbox status', async () => {
    const R = makeReact();
    const calls = [];
    const call = async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'terminal.list') {
        return { terminals: [{ term_id: 't-dead', name: 'Shell 1', state: 'exited', exit_code: 42 }] };
      }
      if (method === 'terminal.open') {
        return { term_id: 't-fresh', name: 'Shell 2', state: 'running', cols: 80, rows: 24 };
      }
      return { ok: true, chunks: [] };
    };
    const Drawer = createCockpitTerminalDrawer({ React: R, call, Button, Problem });
    const ws = { workspace_id: 'ws-sb', name: 'sb', kind: 'sandbox' };
    Drawer({ t: TEXT.zh, workspace: ws, onOpenPreviewPort: () => {}, onClose: () => {} });
    await R.flush();
    R.reset();
    let tree = Drawer({ t: TEXT.zh, workspace: ws, onOpenPreviewPort: () => {}, onClose: () => {} });
    assert.match(JSON.stringify(tree), /沙箱 · \/workspace/, 'localized sandbox status in zh-CN');
    const restartBtn = findByTestId(tree, 'terminal-restart-btn');
    assert.ok(restartBtn, 'exited shell exposes 1-click Restart button');
    restartBtn.props.onClick();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(calls.some(c => c.method === 'terminal.close' && c.payload.term_id === 't-dead'));
    assert.ok(calls.some(c => c.method === 'terminal.open' && c.payload.workspace_id === 'ws-sb'));
  });
});
