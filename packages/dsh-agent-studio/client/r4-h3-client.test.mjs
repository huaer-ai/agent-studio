// Regression tests for Round-4 Batch H3 (#230): Web Client EN/ZH error i18n alignment,
// HostsTab Refresh button disabled during host.state === 'registering', and real-host-check install_root forwarding.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installClientAssets } from './assets.mjs';
import { EXTRA_ERRORS } from './error-text.mjs';
import { TEXT } from './i18n.mjs';
import { createHostsTab } from './hosts-tab.mjs';

const REQUIRED_NEW_CODES = [
  'host-registering',
  'upload-busy',
  'container-missing',
  'host-create-interrupted',
  'missing-field',
  'ssh-modules-required',
  'invalid-executables',
  'environment-suspended',
  'environment-not-connected',
  'environment-unavailable',
];

function renderTree(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renderTree);
  if (typeof node.type === 'function') return renderTree(node.type(node.props));
  return { ...node, children: (node.children ?? []).map(renderTree) };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (Array.isArray(node.children)) findAll(node.children, pred, out);
  return out;
}

describe('R4 Batch H3 (#230): Web Client error i18n parity & asset inlining', () => {
  it('keeps EN and ZH error dictionaries 100% key-aligned and covers all new Batch H3 error codes', () => {
    assert.deepEqual(Object.keys(EXTRA_ERRORS.en).sort(), Object.keys(EXTRA_ERRORS.zh).sort());
    assert.deepEqual(Object.keys(TEXT.en.errors).sort(), Object.keys(TEXT.zh.errors).sort());
    for (const code of REQUIRED_NEW_CODES) {
      assert.equal(typeof EXTRA_ERRORS.en[code], 'string', `missing EN EXTRA_ERRORS[${code}]`);
      assert.equal(typeof EXTRA_ERRORS.zh[code], 'string', `missing ZH EXTRA_ERRORS[${code}]`);
      assert.ok(TEXT.en.errors[code].trim().length > 0, `empty EN TEXT.en.errors[${code}]`);
      assert.ok(TEXT.zh.errors[code].trim().length > 0, `empty ZH TEXT.zh.errors[${code}]`);
    }
  });

  it('inlines EXTRA_ERRORS cleanly into served /agent-studio-assets/i18n.mjs', () => {
    const routes = new Map();
    const dispose = installClientAssets({
      webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      admit: () => true,
    });
    try {
      const handler = routes.get('/agent-studio-assets/i18n.mjs');
      assert.equal(typeof handler, 'function');
      let body = '';
      const res = {
        statusCode: 0,
        headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
      };
      handler({ method: 'GET' }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(body.includes('./error-text.mjs'), false);
      for (const code of REQUIRED_NEW_CODES) {
        assert.ok(body.includes(`'${code}':`), `inlined i18n.mjs missing ${code}`);
      }
    } finally {
      dispose();
    }
  });
});

describe('R4 Batch H3 (#230): HostsTab Refresh button disabled during registering', () => {
  it('disables Refresh when host.state === registering and enables it for ready/failed hosts when idle', () => {
    const FakeReact = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
      useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
      useEffect() {},
      useRef(init) { return { current: init }; },
    };
    const Stub = tag => props => ({ type: tag, props, children: [] });
    const HostsTab = createHostsTab({
      React: FakeReact,
      useFormOpener: () => ({ current: null }),
      call: async () => ({}),
      parseTags: () => [],
      Badge: Stub('Badge'),
      Button: Stub('Button'),
      Field: Stub('Field'),
      TextInput: Stub('TextInput'),
      Menu: Stub('Menu'),
      Empty: Stub('Empty'),
      SectionHead: Stub('SectionHead'),
    });

    const makeHost = (host_id, name, state, error_code = null) => ({
      host_id, name, state, error_code, alias: name, tags: [], transport: 'ssh',
      generation: 1, persistence_mode: null, profile_id: null, tools: {}, node: {},
    });
    const renderFor = busy => renderTree(HostsTab({
      t: TEXT.en,
      data: {
        loaded: true,
        hosts: [
          makeHost('h-reg', 'reg-box', 'registering'),
          makeHost('h-ok', 'ok-box', 'ready'),
          makeHost('h-fail', 'fail-box', 'failed', 'node-missing'),
        ],
        workspaces: [],
        profiles: [],
        checks: {},
      },
      run: () => {},
      busy,
      load: () => {},
      go: () => {},
      openHere: () => {},
    }));

    const idleTree = renderFor(null);
    const cards = findAll(idleTree, n => n.props?.['data-testid'] === 'host');
    assert.equal(cards.length, 3);
    const refreshDisabled = Object.fromEntries(cards.map(card => {
      const btn = findAll(card, n => n.type === 'Button' && n.props?.testId === 'host-refresh')[0];
      assert.ok(btn, `missing host-refresh button on ${card.props['data-host']}`);
      return [card.props['data-host'], btn.props.disabled];
    }));
    assert.deepEqual(refreshDisabled, { 'reg-box': true, 'ok-box': false, 'fail-box': false });

    const busyTree = renderFor('refresh:h-ok');
    const busyCards = findAll(busyTree, n => n.props?.['data-testid'] === 'host');
    for (const card of busyCards) {
      const btn = findAll(card, n => n.type === 'Button' && n.props?.testId === 'host-refresh')[0];
      assert.equal(btn.props.disabled, true);
    }
  });
});

describe('R4 Batch H3 (#230): scripts/real-host-check.mjs forwards install_root on host.refresh', () => {
  it('passes install_root when provided during host.refresh', () => {
    const scriptPath = fileURLToPath(new URL('../../../scripts/real-host-check.mjs', import.meta.url));
    const src = readFileSync(scriptPath, 'utf8');
    const refreshLine = src.split('\n').find(line => line.includes("dsh.rpc('host.refresh'"));
    assert.ok(refreshLine, 'host.refresh call must exist in scripts/real-host-check.mjs');
    assert.match(refreshLine, /install_root\s*:\s*installRoot/);
  });
});
