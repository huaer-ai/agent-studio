import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOpsAuditPanel, opsOutcomeTone } from './ops-audit-panel.mjs';
import { createHostDiagnoseDrawer } from './host-diagnose.mjs';
import { apoolFmtRemaining, createSubscriptionPoolPanel } from './agents-pool-ui.mjs';
import { createAgentsTab } from './agents-tab.mjs';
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
    useCallback(fn) { return fn; },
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

  return { React, Button, render };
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

test('styles.css prevents flex row squishing inside scroll containers and top-aligns agent cards', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.as-list-row\{[^}]*flex-shrink:0/);
  assert.match(css, /\.as-agent-grid\{[^}]*align-items:start/);
});

test('opsOutcomeTone classifies normal audit outcomes as ok instead of false amber warnings', () => {
  for (const ok of ['done', 'ok', 'verified', 'chosen', 'integrated', 'dispatched', 'pass', 'ready', 'saved', 'steered', 'active']) {
    assert.equal(opsOutcomeTone(ok), 'ok', `expected ${ok} -> ok`);
  }
  for (const bad of ['failed', 'error', 'denied', 'rejected', 'blocked', 'corrupt']) {
    assert.equal(opsOutcomeTone(bad), 'bad', `expected ${bad} -> bad`);
  }
  for (const warn of ['discarded', 'disconnected', 'needs_human', 'fork_required', 'revert']) {
    assert.equal(opsOutcomeTone(warn), 'warn', `expected ${warn} -> warn`);
  }
});

test('OpsAuditPanel prevents row overlap, supports filter reset, localizes backup counts & uses inline 2-click backup removal', async () => {
  const calls = [];
  const call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'audit.list') {
      return {
        events: [
          { event_id: 'e1', created_at: '2026-12-26T04:40:00Z', action: 'host.select', outcome: 'chosen', resource_id: 'host-1', details: { score: 0.9 } },
          { event_id: 'e2', created_at: '2026-12-26T04:39:00Z', action: 'rpc.failed', outcome: 'failed', resource_id: 'ws-1', details: {} },
        ],
        has_more: false,
        total_count: 2,
        facets: { actions: ['host.select', 'rpc.failed'], outcomes: ['chosen', 'failed'] },
      };
    }
    if (method === 'state.backup.list') {
      return {
        schema_version: 19,
        backups_dir: '/tmp/backups',
        schedule: { enabled: false, interval_hours: 24, keep: 15 },
        backups: [
          { backup_id: 'b1', schema_version: 19, size_bytes: 524288, sha256_short: 'abcdef12', created_at: '2026-12-26T04:41:00Z', rows: { hosts: 2, workspaces: 16, environment_profiles: 2, audit_events: 276 } },
        ],
      };
    }
    if (method === 'state.backup.remove') return { backups: [] };
    return {};
  };

  const { React, Button, render } = makeHarness();
  const OpsAuditPanel = createOpsAuditPanel({ React, call, Button });

  let tree = render(OpsAuditPanel, { t: TEXT.zh });
  findByTestId(tree, 'ops-tab-audit').props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  tree = render(OpsAuditPanel, { t: TEXT.zh });

  // Audit list should not flex-squish rows, and every row has flex: 'none'
  const listEl = findByTestId(tree, 'ops-audit-list');
  assert.notEqual(listEl.props.style?.display, 'flex');
  const rows = findAll(tree, n => n.props?.['data-testid'] === 'ops-audit-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].props.style?.flex, 'none');

  // Clear filter button appears only when filter is active and resets filters
  assert.equal(findByTestId(tree, 'ops-audit-clear'), null);
  findByTestId(tree, 'ops-audit-action').props.onChange({ target: { value: 'host.select' } });
  await Promise.resolve();
  tree = render(OpsAuditPanel, { t: TEXT.zh });
  const clearBtn = findByTestId(tree, 'ops-audit-clear');
  assert.ok(clearBtn, 'clear filter button should render when actionFilter active');
  clearBtn.props.onClick();
  await Promise.resolve();
  tree = render(OpsAuditPanel, { t: TEXT.zh });
  assert.equal(findByTestId(tree, 'ops-audit-clear'), null);

  // Switch to Backups tab -> verify localized counts & inline 2-click removal without globalThis.confirm
  let confirmCalled = false;
  const origConfirm = globalThis.confirm;
  globalThis.confirm = () => { confirmCalled = true; return true; };
  try {
    findByTestId(tree, 'ops-tab-backups').props.onClick();
    await Promise.resolve();
    await Promise.resolve();
    tree = render(OpsAuditPanel, { t: TEXT.zh });

    const countsText = textOf(findByTestId(tree, 'ops-backup-counts-b1'));
    assert.match(countsText, /主机 2 · 工作区 16 · 档案 2 · 审计 276/);
    assert.doesNotMatch(countsText, /H:2 W:16/);

    // Step 1: click Remove -> shows inline confirm/cancel without invoking RPC or window.confirm
    findByTestId(tree, 'ops-backup-remove-b1').props.onClick();
    tree = render(OpsAuditPanel, { t: TEXT.zh });
    assert.equal(confirmCalled, false);
    assert.ok(findByTestId(tree, 'ops-backup-remove-confirm-b1'));
    assert.ok(findByTestId(tree, 'ops-backup-remove-cancel-b1'));
    assert.equal(calls.filter(c => c.method === 'state.backup.remove').length, 0);

    // Cancel hides inline confirm
    findByTestId(tree, 'ops-backup-remove-cancel-b1').props.onClick();
    tree = render(OpsAuditPanel, { t: TEXT.zh });
    assert.equal(findByTestId(tree, 'ops-backup-remove-confirm-b1'), null);

    // Step 2: click Remove then Confirm -> removes backup
    findByTestId(tree, 'ops-backup-remove-b1').props.onClick();
    tree = render(OpsAuditPanel, { t: TEXT.zh });
    await findByTestId(tree, 'ops-backup-remove-confirm-b1').props.onClick();
    tree = render(OpsAuditPanel, { t: TEXT.zh });
    assert.equal(confirmCalled, false);
    assert.equal(calls.filter(c => c.method === 'state.backup.remove').length, 1);
  } finally {
    globalThis.confirm = origConfirm;
  }
});

test('HostDiagnoseDrawer localizes Docker availability chip in ZH and EN', async () => {
  const { React, Button, render } = makeHarness();
  const HostDiagnoseDrawer = createHostDiagnoseDrawer({
    React,
    call: async () => ({ clis: [], harnesses: [], docker_ready: false, docker_rootless: false, findings: [] }),
    Button,
  });

  render(HostDiagnoseDrawer, { t: TEXT.zh, host: { host_id: 'h1', name: 'arm1' }, onClose: () => {} });
  await Promise.resolve();
  await Promise.resolve();
  const zhTree = render(HostDiagnoseDrawer, { t: TEXT.zh, host: { host_id: 'h1', name: 'arm1' }, onClose: () => {} });
  assert.equal(textOf(findByTestId(zhTree, 'host-diag-docker')), 'Docker 不可用');

  const enTree = render(HostDiagnoseDrawer, { t: TEXT.en, host: { host_id: 'h1', name: 'arm1' }, onClose: () => {} });
  assert.equal(textOf(findByTestId(enTree, 'host-diag-docker')), 'Docker unavailable');
});

test('apoolFmtRemaining and AgentsTab localize durations, DSH subtitle & prevent provider name wrapping', async () => {
  assert.equal(apoolFmtRemaining(45, TEXT.zh), '45 秒');
  assert.equal(apoolFmtRemaining(900, TEXT.zh), '15 分钟');
  assert.equal(apoolFmtRemaining(7500, TEXT.zh), '2 小时 5 分');
  assert.equal(apoolFmtRemaining(7200, TEXT.zh), '2 小时');
  assert.equal(apoolFmtRemaining(45, TEXT.en), '45s');
  assert.equal(apoolFmtRemaining(900, TEXT.en), '15m');
  assert.equal(apoolFmtRemaining(7500, TEXT.en), '2h5m');

  const { React, Button, render } = makeHarness();
  const SubscriptionPoolPanel = createSubscriptionPoolPanel({ React, call: async () => ({}), Button, Problem: () => null });
  const poolTree = render(SubscriptionPoolPanel, {
    t: TEXT.zh,
    agent: {
      id: 'agy',
      cluster_auth: { email: 'a@b.c' },
      subscription_pool: {
        slots: [{ slot_id: 's1', label: 'Primary', status: 'cooldown', cooldown_remaining_sec: 900, ttl_sec: 3600, active: false }],
      },
    },
    hostId: 'h1',
  });
  const slotText = textOf(findByTestId(poolTree, 'agent-pool-slot-agy-s1'));
  assert.match(slotText, /冷却中 15 分钟/);
  assert.match(slotText, /1 小时/);

  const AgentsTab = createAgentsTab({
    React,
    call: async () => ({
      dsh_models: {
        auto_sync: true,
        providers: [{ route: 'deepseek', displayName: 'DeepSeek API', api: 'anthropic-messages', configured: false, routable: true, sync_enabled: false, models: [{ id: 'm1' }] }],
      },
      agents: [
        { id: 'dsh', name: 'DSH 原生', ready: true, models: [{ id: 'm1', source: 'dsh' }], hosts: [] },
        {
          id: 'agy', name: 'Antigravity', ready: true, supports_subscription: true, models: [],
          cluster_auth: { expired: false, ttl_sec: 900 },
          hosts: [{ host_id: 'h1', daemon_online: true, cli_installed: true, subscription_authenticated: true, subscription_source: 'cluster' }],
        },
      ],
    }),
    Button,
    Problem: () => null,
    Empty: () => null,
    SectionHead: ({ title, children }) => React.createElement('div', null, title, children),
  });

  render(AgentsTab, { t: TEXT.zh, data: { hosts: [{ host_id: 'h1', name: 'rb', daemon_online: true }] } });
  await Promise.resolve();
  await Promise.resolve();
  const agentsTree = render(AgentsTab, { t: TEXT.zh, data: { hosts: [{ host_id: 'h1', name: 'rb', daemon_online: true }] } });

  const providerRow = findByTestId(agentsTree, 'dsh-provider-row-deepseek');
  const strongName = findAll(providerRow, n => n.type === 'strong')[0];
  assert.equal(strongName.props.style?.whiteSpace, 'nowrap');

  assert.match(textOf(findByTestId(agentsTree, 'agent-card-dsh')), /中央编排循环 \+ 远端路由/);
  assert.match(textOf(findByTestId(agentsTree, 'agent-sub-chip-agy')), /15 分钟/);
});
