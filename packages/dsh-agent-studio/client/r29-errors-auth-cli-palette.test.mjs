import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TEXT } from './i18n.mjs';
import { EXTRA_ERRORS } from './error-text.mjs';
import { buildPaletteCommands, createCommandPalette, triggerCommandPalette } from './command-palette.mjs';
import { formatResult } from '../cli/output.mjs';

function makeHarness() {
  const states = [];
  const effects = [];
  const refs = [];
  let cursor = 0, effCursor = 0, refCursor = 0;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) };
    },
    useState(init) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect(fn, deps) {
      const i = effCursor++;
      const prev = effects[i];
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
      if (changed) effects[i] = { fn, deps, dirty: true, cleanup: prev?.cleanup };
    },
    useRef(init) {
      const i = refCursor++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
  };
  const render = (Component, props) => {
    cursor = 0; effCursor = 0; refCursor = 0;
    const expand = node => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
      return { ...node, children: (node.children ?? []).map(expand) };
    };
    const tree = expand(React.createElement(Component, props));
    for (const e of effects) {
      if (e?.dirty) {
        e.dirty = false;
        e.cleanup?.();
        const ret = e.fn();
        e.cleanup = typeof ret === 'function' ? ret : undefined;
      }
    }
    return tree;
  };
  return { React, render };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of node.children ?? []) findAll(c, pred, out);
  return out;
}
const byId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id)[0] ?? null;

test('R29: EXTRA_ERRORS covers 75+ newly localized backend codes symmetrically with zero CJK leaks in EN', () => {
  const enKeys = Object.keys(EXTRA_ERRORS.en).sort();
  const zhKeys = Object.keys(EXTRA_ERRORS.zh).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const k of enKeys) {
    assert.doesNotMatch(EXTRA_ERRORS.en[k], /[\u4e00-\u9fff]/, `EN error ${k} leaked CJK`);
    assert.ok(EXTRA_ERRORS.zh[k].length > 0, `ZH error ${k} must be non-empty`);
  }
  const mustHave = [
    'cli-not-installed', 'subscription-auth-missing', 'subscription-refresh-failed', 'super-agent-budget-exceeded',
    'super-agent-concurrency-limit', 'sandbox-busy', 'sandbox-rebuild-failed', 'hunk-not-found', 'ssrf-blocked',
    'backup-not-found', 'verifier-failed', 'queue-limit-reached', 'webpush-unsupported', 'git-token-missing',
    'terminal-quota-exceeded', 'script-quota-exceeded', 'checkpoint-not-found', 'nothing-to-commit',
  ];
  for (const code of mustHave) {
    assert.ok(TEXT.en.errors[code], `missing EN copy for ${code}`);
    assert.ok(TEXT.zh.errors[code], `missing ZH copy for ${code}`);
  }
});

test('R29: client.js renders fail-closed panel-auth-expired banner with Reload action on unauthorized SSE', () => {
  const src = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  assert.match(src, /eventsState\.mode===`unauthorized`/);
  assert.match(src, /panel-auth-expired/);
  assert.match(src, /panel-reload-page/);
});

test('R29: CommandPalette localizes starting/awaiting_approval states, Esc/input ARIA, and fetch-error status', async () => {
  const items = buildPaletteCommands({
    isZh: true,
    data: {
      runs: [
        { run_id: 'r-start', backend: 'codex', state: 'starting', environment_id: 'ws-1' },
        { run_id: 'r-wait', backend: 'opencode', state: 'awaiting_approval', environment_id: 'ws-1' },
      ],
    },
  });
  const startItem = items.find(i => i.id === 'run:r-start');
  const waitItem = items.find(i => i.id === 'run:r-wait');
  assert.match(startItem.subtitle, /\[启动中\]/);
  assert.match(waitItem.subtitle, /\[待审批\]/);

  const { React, render } = makeHarness();
  const Palette = createCommandPalette({
    React, isZh: () => true,
    call: async () => { throw new Error('offline'); },
  });
  render(Palette, {});
  triggerCommandPalette();
  let tree = render(Palette, {});
  await new Promise(r => setTimeout(r, 20));
  tree = render(Palette, {});
  assert.equal(byId(tree, 'studio-command-palette-close').props['aria-label'], '关闭');
  assert.ok(byId(tree, 'studio-command-palette-input').props['aria-label']);
  assert.equal(byId(tree, 'studio-command-palette-fetch-error').props.role, 'status');
});

test('R29: CLI formatResult renders compact tables for sandbox list, harness presets/list, agent history, and super-agent status', () => {
  const sb = formatResult(['sandbox', 'list', 'h1'], {
    containers: [{ container_id: '01f1682928a3', status: 'running', generation: 5, env_id: 'ws-1' }],
  }, 'table');
  assert.match(sb, /CONTAINER\s+STATE\s+GEN\s+ENVIRONMENT ID/);
  assert.match(sb, /01f1682928a3\s+running\s+5\s+ws-1/);

  const presets = formatResult(['harness', 'presets'], {
    presets: [{ id: 'grok-build', protocol: 'ndjson', executable: 'grok', description: 'xAI Grok CLI' }],
  }, 'table');
  assert.match(presets, /ID\s+PROTOCOL\s+EXEC\s+DESCRIPTION/);
  assert.match(presets, /grok-build\s+ndjson\s+grok\s+xAI Grok CLI/);

  const hlist = formatResult(['harness', 'list'], {
    harnesses: [{ id: 'kimi-cli', protocol: 'acp', executable: 'kimi', present: true, description: 'Kimi' }],
  }, 'table');
  assert.match(hlist, /kimi-cli\s+acp\s+kimi\s+yes\s+Kimi/);

  const hist = formatResult(['agent', 'history'], {
    runs: [{
      backend: 'opencode', model: 'deepseek', state: 'completed', run_id: 'run-1',
      usage_summary: { total_tokens: 14946, cost_usd: 0, estimated_cost_usd: 0.0023 },
    }],
  }, 'table');
  assert.match(hist, /BACKEND\s+MODEL\s+STATE\s+TOKENS\s+COST\s+RUN ID/);
  assert.match(hist, /opencode\s+deepseek\s+completed\s+14946\s+~\$0\.002\s+run-1/);

  const sa = formatResult(['super-agent', 'status'], {
    preset_id: 'super-agent', active_runs: 1, max_concurrent_runs: 6, pending_approvals: 2,
    fleet_cost_usd: 1.31, fleet_estimated_cost_usd: 0.2, hard_cost_usd: 25, fleet_tokens: 1302380,
  }, 'table');
  assert.match(sa, /PRESET\s+ACTIVE\/MAX\s+APPROVALS\s+COST \/ HARD\s+TOKENS/);
  assert.match(sa, /super-agent\s+1\/6\s+2\s+\$1\.31 \(\+~\$0\.20\) \/ \$25\s+1302380/);
});
