// Unit tests for v0.7 Desktop UI components:
// - RunDiffPanel & RunHistoryPanel (D6-B)
// - WorktreePruneBar (D6-B safe batch cleanup)
// - NotifyTab M7.2 commands_enabled toggle
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunDiffPanel, createRunHistoryPanel } from './run-review-card.mjs';
import { createWorktreePruneBar } from './worktree-ui.mjs';
import { createNotifyTab } from './notify-tab.mjs';
import { installClientAssets } from './assets.mjs';
import { TEXT } from './i18n.mjs';

function makeHarness() {
  const slotsById = new Map();
  let curId = 'root', idx = 0, pending = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: init => {
      const slots = slotsById.get(curId); const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useCallback: (fn, deps) => {
      const slots = slotsById.get(curId); const i = idx++;
      const prev = slots[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useRef: init => { const slots = slotsById.get(curId); const i = idx++; return slots[i] ??= { current: init }; },
    useEffect: (fn, deps) => {
      const slots = slotsById.get(curId); const i = idx++;
      const prev = slots[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
        pending.push({ id: curId, slot: i, fn, deps, prevCleanup: prev?.cleanup });
      }
    },
  };
  const collect = (node, path = 'r', out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((c, i) => collect(c, `${path}.${i}`, out)); return out; }
    out.push(node);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`;
      if (!slotsById.has(key)) slotsById.set(key, []);
      const pId = curId, pIdx = idx; curId = key; idx = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      curId = pId; idx = pIdx;
      return collect(rendered, key, out);
    }
    (node.children ?? []).forEach((c, i) => collect(c, `${path}.${i}`, out));
    return out;
  };
  const render = el => {
    const nodes = collect(el);
    const fx = pending; pending = [];
    for (const e of fx) {
      e.prevCleanup?.();
      slotsById.get(e.id)[e.slot] = { deps: e.deps, cleanup: e.fn() };
    }
    return nodes;
  };
  const byId = (nodes, id) => nodes.find(n => (n.props?.testId ?? n.props?.['data-testid']) === id);
  const allById = (nodes, id) => nodes.filter(n => (n.props?.testId ?? n.props?.['data-testid']) === id);
  const deps = call => ({
    React, call,
    Badge: p => ({ type: 'span', props: p, children: [p.label] }),
    Button: p => ({ type: 'button', props: p, children: [p.label] }),
    Field: p => ({ type: 'div', props: p, children: p.children ?? [] }),
    TextInput: p => ({ type: 'input', props: p, children: [] }),
    Problem: p => ({ type: 'div', props: p, children: [] }),
    Empty: p => ({ type: 'div', props: p, children: [p.text] }),
    SectionHead: p => ({ type: 'div', props: p, children: p.children ?? [] }),
  });
  return { React, render, byId, allById, deps };
}

test('RunDiffPanel loads workspace diff summary and refreshes cleanly', async () => {
  const { React, render, byId, deps } = makeHarness();
  const calls = [];
  const call = async (method, input) => {
    calls.push([method, input]);
    return {
      diff_summary: {
        branch: 'as/fix-1', execution_location: 'container', dirty: true,
        total_files: 1, additions: 12, deletions: 3,
        files: [{ path: 'src/app.mjs', additions: 12, deletions: 3 }],
      },
    };
  };
  const RunDiffPanel = createRunDiffPanel(deps(call));
  render(React.createElement(RunDiffPanel, { t: TEXT.en, runId: 'run-1' }));
  await new Promise(r => setImmediate(r));
  const nodes = render(React.createElement(RunDiffPanel, { t: TEXT.en, runId: 'run-1' }));
  assert.equal(calls[0][0], 'agent.diff');
  assert.match(String(byId(nodes, 'run-diff-stats').children.join('')), /\+12 \/ -3/);
  assert.ok(byId(nodes, 'run-diff-files'));
});

test('RunHistoryPanel renders nested parent->child tree and replays persisted events', async () => {
  const { React, render, byId, allById, deps } = makeHarness();
  const calls = [];
  const call = async (method, input) => {
    calls.push([method, input]);
    if (method === 'agent.history') {
      return {
        count: 2,
        roots: [{
          run_id: 'r-parent', backend: 'claude-code', state: 'completed', last_seq: 4, read: false,
          children: [{ run_id: 'r-child', backend: 'harness:muse-code', state: 'completed', last_seq: 2, read: true, children: [] }],
        }],
      };
    }
    if (method === 'agent.replay') {
      return { events: [{ seq: 1, kind: 'assistant_delta', data: { text: 'replayed line' } }] };
    }
    return { run: { run_id: input.run_id, read: input.read } };
  };
  const RunHistoryPanel = createRunHistoryPanel(deps(call));
  let nodes = render(React.createElement(RunHistoryPanel, { t: TEXT.en }));
  byId(nodes, 'run-history-toggle').props.onClick();
  await new Promise(r => setImmediate(r));
  nodes = render(React.createElement(RunHistoryPanel, { t: TEXT.en }));
  assert.equal(allById(nodes, 'run-history-node').length, 2);

  await byId(nodes, 'history-replay-r-child').props.onClick();
  nodes = render(React.createElement(RunHistoryPanel, { t: TEXT.en }));
  assert.match(String(byId(nodes, 'run-history-replay-output').children.join('')), /replayed line/);

  await byId(nodes, 'history-read-r-parent').props.onClick();
  assert.ok(calls.some(([m, p]) => m === 'agent.mark_read' && p.run_id === 'r-parent' && p.read === true));

  // Replay error must reset replayingId so button returns to Replay (not stuck on Hide logs).
  const errCall = async (method) => {
    if (method === 'agent.history') return { count: 1, roots: [{ run_id: 'r-fail', backend: 'codex', state: 'failed', last_seq: 1, read: false, children: [] }] };
    if (method === 'agent.replay') throw new Error('replay-boom');
    return {};
  };
  const errHarness = makeHarness();
  const ErrHistory = createRunHistoryPanel(errHarness.deps(errCall));
  let errNodes = errHarness.render(errHarness.React.createElement(ErrHistory, { t: TEXT.en }));
  errHarness.byId(errNodes, 'run-history-toggle').props.onClick();
  await new Promise(r => setImmediate(r));
  errNodes = errHarness.render(errHarness.React.createElement(ErrHistory, { t: TEXT.en }));
  await errHarness.byId(errNodes, 'history-replay-r-fail').props.onClick();
  errNodes = errHarness.render(errHarness.React.createElement(ErrHistory, { t: TEXT.en }));
  assert.equal(errHarness.byId(errNodes, 'history-replay-r-fail').props.label, TEXT.en.runHistoryReplay);
  assert.ok(errHarness.byId(errNodes, 'run-history-error'));
});

test('WorktreePruneBar scans dry-run first, surfaces failed removals, and resets when hostId changes', async () => {
  const { React, render, byId, deps } = makeHarness();
  const calls = [];
  let refreshed = 0;
  const call = async (method, input) => {
    calls.push([method, input]);
    if (input.dry_run) {
      return {
        dry_run: true,
        eligible: [{ workspace_id: 'ws-1', name: 'task-1', branch: 'as/task-1' }],
        skipped: [{ workspace_id: 'ws-2', name: 'task-2', reason: 'dirty' }],
      };
    }
    return {
      dry_run: false,
      removed: [{ workspace_id: 'ws-1', name: 'task-1' }],
      failed: [{ workspace_id: 'ws-3', name: 'task-3', code: 'daemon-offline' }],
      skipped: [],
    };
  };
  const WorktreePruneBar = createWorktreePruneBar(deps(call));
  let nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h1', onDone: async () => { refreshed += 1; } }));
  await byId(nodes, 'worktree-prune-scan').props.onClick();
  nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h1', onDone: async () => { refreshed += 1; } }));
  assert.ok(byId(nodes, 'worktree-prune-preview'));
  // Switching hostId must clear stale preview from previous host
  nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h2', onDone: async () => { refreshed += 1; } }));
  nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h2', onDone: async () => { refreshed += 1; } }));
  assert.equal(byId(nodes, 'worktree-prune-preview'), undefined);

  await byId(nodes, 'worktree-prune-scan').props.onClick();
  nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h2', onDone: async () => { refreshed += 1; } }));
  await byId(nodes, 'worktree-prune-confirm').props.onClick();
  nodes = render(React.createElement(WorktreePruneBar, { t: TEXT.en, hostId: 'h2', onDone: async () => { refreshed += 1; } }));
  assert.equal(calls[0][1].dry_run, true);
  assert.deepEqual(calls[2][1], { workspace_ids: ['ws-1'], dry_run: false });
  assert.equal(refreshed, 1);
  assert.equal(byId(nodes, 'worktree-prune-result').props['data-tone'], 'warn');
  assert.ok(byId(nodes, 'worktree-prune-failed'));
});

test('NotifyTab exposes M7.2 commands_enabled checkbox on Mode 7B IM channel form', async () => {
  const { React, render, byId, deps } = makeHarness();
  const created = [];
  const call = async (method, input) => {
    if (method === 'notify.channel.create') { created.push(input); return { channel_id: 'nch-1', ...input }; }
    if (method === 'notify.vapid_public_key') return { public_key: 'pub' };
    return [];
  };
  const NotifyTab = createNotifyTab(deps(call));
  const run = async (_tag, fn) => fn();
  let nodes = render(React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  await new Promise(r => setImmediate(r));
  byId(nodes, 'notify-new-channel').props.onClick();
  nodes = render(React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  byId(nodes, 'notify-channel-name').props.onChange('ops-bot');
  byId(nodes, 'notify-callback-mode').props.onChange({ target: { value: 'interactive_callback' } });
  nodes = render(React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  byId(nodes, 'notify-signing-ref').props.onChange('AGENT_STUDIO_SIGN');
  byId(nodes, 'notify-allowed-users').props.onChange('ou_owner');
  byId(nodes, 'notify-commands-enabled').props.onChange({ target: { checked: true } });
  nodes = render(React.createElement(NotifyTab, { t: TEXT.en, run, busy: null }));
  await byId(nodes, 'notify-channel-form').props.onSubmit({ preventDefault() {} });
  assert.equal(created.length, 1);
  assert.equal(created[0].config.commands_enabled, true);
});

test('all 4 inlined browser .mjs assets have zero duplicate exports', () => {
  const routes = new Map();
  installClientAssets({ webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } }, admit: () => true });
  for (const [path, handler] of routes) {
    if (!path.endsWith('.mjs')) continue;
    let body = '';
    handler({ method: 'GET' }, { setHeader() {}, statusCode: 0, end(b) { body = b.toString('utf8'); } });
    const exported = new Set();
    for (const m of body.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
      assert.equal(exported.has(m[1]), false, `duplicate export ${m[1]} in ${path}`);
      exported.add(m[1]);
    }
    for (const m of body.matchAll(/^export\s+\{([^}]+)\}(?!\s*from)/gm)) {
      for (const spec of m[1].split(',').map(s => s.trim()).filter(Boolean)) {
        const name = spec.split(/\s+as\s+/).pop().trim();
        assert.equal(exported.has(name), false, `duplicate re-export ${name} in ${path}`);
        exported.add(name);
      }
    }
  }
});
