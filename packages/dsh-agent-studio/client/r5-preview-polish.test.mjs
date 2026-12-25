import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewFeedbackPanel } from './preview-feedback.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { analyzePreviewBody } from '../cli/preview-inspect.mjs';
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

const Button = ({ label, onClick, disabled, testId, submit }) => ({
  type: 'button',
  props: { onClick, disabled, 'data-testid': testId, type: submit ? 'submit' : 'button' },
  children: [label],
});
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });

describe('Round 5: Port Preview stale-state cleanup, auto-embed, i18n & head stripping', () => {
  it('PreviewFeedbackPanel clears stale snapshot & inspect on route/reload/viewport changes and localizes zh badges', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'preview.inspect') {
        return { ok: true, http_status: 200, latency_ms: 12, title: 'Demo', detected_errors: [], server_log_errors: [] };
      }
      if (method === 'preview.screenshot') {
        return {
          available: true, width: 1280, height: 800, bytes: 10240, mime_type: 'image/png',
          data_url: 'data:image/png;base64,AA==', broken_images: 1, blocked_external_requests: 2,
          console_errors: [
            { kind: 'console', message: 'boom' },
            { kind: 'network', message: '404' },
          ],
        };
      }
      return {};
    };
    const Panel = createPreviewFeedbackPanel({ React: R, call, Button, Problem });
    const pv = { preview_id: 'pv-1', target_port: 3000 };

    let tree = Panel({ t: TEXT.zh, preview: pv, path: '/', viewport: 'desktop', reloadKey: 0 });
    await R.flush();
    findByTestId(tree, 'preview-snapshot-btn').props.onClick();
    await new Promise(r => setTimeout(r, 10));
    R.reset();
    tree = Panel({ t: TEXT.zh, preview: pv, path: '/', viewport: 'desktop', reloadKey: 0 });
    await R.flush();

    const summary = JSON.stringify(findByTestId(tree, 'preview-snapshot-summary'));
    assert.match(summary, /1 处破图/);
    const shotCard = JSON.stringify(findByTestId(tree, 'preview-screenshot-card'));
    assert.match(shotCard, /拦截 2 个外链/);
    const errList = JSON.stringify(findByTestId(tree, 'preview-error-list'));
    assert.match(errList, /控制台/);
    assert.match(errList, /网络/);

    // Switching viewport must clear stale desktop PNG snapshot while keeping inspect
    R.reset();
    tree = Panel({ t: TEXT.zh, preview: pv, path: '/', viewport: 'mobile', reloadKey: 0 });
    await R.flush();
    R.reset();
    tree = Panel({ t: TEXT.zh, preview: pv, path: '/', viewport: 'mobile', reloadKey: 0 });
    assert.equal(findByTestId(tree, 'preview-snapshot-summary'), null, 'desktop snapshot cleared on viewport switch');
    assert.ok(findByTestId(tree, 'preview-inspect-status'), 'HTTP inspect status remains on same route');

    // Navigating to /broken must clear stale inspect status too
    R.reset();
    tree = Panel({ t: TEXT.zh, preview: pv, path: '/broken', viewport: 'mobile', reloadKey: 0 });
    await R.flush();
    R.reset();
    tree = Panel({ t: TEXT.zh, preview: pv, path: '/broken', viewport: 'mobile', reloadKey: 0 });
    assert.equal(findByTestId(tree, 'preview-inspect-status'), null, 'stale inspect cleared on route change');
  });

  it('PreviewDrawer auto-embeds on preview-open-submit', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'preview.list') return [];
      if (method === 'workspace.ports') return { ports: [] };
      if (method === 'preview.open') {
        return { preview_id: 'pv-new', target_port: 3000, mode: 'csp_sandbox', url: 'http://127.0.0.1/__agent-studio-preview/pv-new/' };
      }
      return {};
    };
    const Drawer = createPreviewDrawer({ React: R, call, Button, Problem });
    let tree = Drawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
    await R.flush();
    await findByTestId(tree, 'preview-open-submit').props.onClick();
    R.reset();
    tree = Drawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
    assert.ok(findByTestId(tree, 'preview-embed-box'), 'newly opened preview auto-embeds immediately');
  });

  it('analyzePreviewBody ignores <head>/<title> text so Error-titled 200 docs do not trigger false positives', () => {
    const clean200 = analyzePreviewBody({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><head><title>Error Handling Guide</title></head><body><h1>Welcome</h1><p>All systems nominal.</p></body></html>',
    });
    assert.equal(clean200.title, 'Error Handling Guide');
    assert.deepEqual(clean200.detected_errors, []);

    const err500 = analyzePreviewBody({
      status: 500,
      statusText: 'Internal Server Error',
      contentType: 'text/html',
      body: '<!doctype html><html><head><title>Server Error</title></head><body><h1>500</h1><pre>TypeError: boom</pre></body></html>',
    });
    assert.equal(err500.title, 'Server Error');
    assert.ok(err500.detected_errors.some(e => e.includes('TypeError: boom')));
    assert.equal(err500.detected_errors.includes('Server Error'), false, 'title text is not duplicated into detected_errors');
  });
});
