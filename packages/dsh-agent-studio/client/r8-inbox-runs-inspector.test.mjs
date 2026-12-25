import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAttentionInbox } from '../cli/attention-inbox.mjs';
import { createCockpitInboxDrawer } from './cockpit-inbox-drawer.mjs';
import { createCockpitRunInspector } from './cockpit-run-inspector.mjs';
import { createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { installSidebarWorkbench } from './sidebar-workbench.mjs';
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

describe('Round 8: Attention Inbox on Super Agent, Failed-Run Error Preview & Run Tree i18n', () => {
  it('installSidebarWorkbench preserves Inbox tab on Super Agent sessions across loadStatus reloads', async () => {
    const R = makeReact();
    let Body = null;
    const dispose = installSidebarWorkbench({
      React: R,
      isZh: () => true,
      sidebarRightTabs: { register() { return () => {}; } },
      slots: {
        inject(_name, factory) { factory(); return () => {}; },
        register(spec, comp) { if (spec.name === 'sidebar.right.pane.tab') Body = comp; return () => {}; },
      },
      sidebarRight: { open() {} },
      call: async method => {
        if (method === 'session.cockpit.status') {
          return { central_orchestrator: true, workspace: null, fleet: { hosts_ready: 1, hosts_total: 1, workspaces_connected: 1, sandboxes_connected: 1, workspaces: [] }, session_runs: [] };
        }
        if (method === 'inbox.summary') {
          return { counts: { approvals: 0, running: 0, prs: 0, autopilot: 0, unread: 1 }, approvals: [], running: [], prs: [], autopilot: [], unread: [] };
        }
        return {};
      },
      useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
    });
    try {
      assert.ok(Body, 'WorkbenchBody registered');
      Body({ sessionId: 'sa-sess-1', useTabInfo: () => ({ tab: { navigation: { params: { section: 'runs' }, revision: 1 } } }) });
      await R.flush();
      R.reset();
      let tree = Body({ sessionId: 'sa-sess-1', useTabInfo: () => ({ tab: { navigation: { params: { section: 'runs' }, revision: 1 } } }) });
      assert.equal(tree.props['data-section'], 'runs');

      // Clicking wb-tab-inbox must stay on 'inbox' even after loadStatus resolves with central_orchestrator: true
      findByTestId(tree, 'wb-tab-inbox').props.onClick();
      await new Promise(r => setTimeout(r, 20));
      R.reset();
      tree = Body({ sessionId: 'sa-sess-1', useTabInfo: () => ({ tab: { navigation: { params: { section: 'runs' }, revision: 1 } } }) });
      assert.equal(tree.props['data-section'], 'inbox', 'Inbox tab is NOT clobbered back to runs on Super Agent');
    } finally {
      dispose();
    }
  });

  it('buildAttentionInbox forwards error/exit_code and CockpitInboxDrawer renders error strip & localized badges', async () => {
    const inbox = buildAttentionInbox('owner', {}, {
      hosts: { list: () => [{ host_id: 'h1', name: 'rb-arm64', state: 'ready' }] },
      workspaces: { list: () => [{ workspace_id: 'ws1', host_id: 'h1', name: 'sb', kind: 'sandbox' }] },
      coordinator: {
        list: () => [{
          run_id: 'run-err-1', environment_id: 'ws1', backend: 'agy', model: 'gemini-pro',
          state: 'failed', error_code: 'subscription-token-expired:agy', exit_code: 1,
          finished_at: new Date().toISOString(),
        }],
      },
    });
    assert.equal(inbox.unread[0].error, 'subscription-token-expired:agy');
    assert.equal(inbox.unread[0].exit_code, 1);

    const R = makeReact();
    const InboxDrawer = createCockpitInboxDrawer({
      React: R, Button, Problem,
      call: async () => ({
        ...inbox,
        prs: [{ id: 'pr:1', kind: 'pr', pr_number: 9, repo: 'acme/app', state: 'awaiting_human', ci_state: 'failing' }],
        autopilot: [{ id: 'ap:1', kind: 'autopilot', ap_run_id: 'ap-1', state: 'awaiting_human', summary: 'held' }],
      }),
    });
    InboxDrawer({ t: TEXT.zh });
    await R.flush();
    R.reset();
    const tree = InboxDrawer({ t: TEXT.zh });
    assert.ok(findByTestId(tree, 'inbox-err-run-err-1'), 'renders 1-line error strip on failed inbox card');
    const serialized = JSON.stringify(tree);
    assert.match(serialized, /subscription-token-expired:agy/);
    assert.match(serialized, /待人工放行/);
    assert.match(serialized, /CI: 失败/);
  });

  it('CockpitRunInspector displays run.error fallback when 0 timeline events were streamed', async () => {
    const R = makeReact();
    const Inspector = createCockpitRunInspector({
      React: R, Button, Problem,
      call: async () => ({ events: [] }),
    });
    const run = {
      run_id: 'run-fail-0', backend: 'agy', state: 'failed',
      error: 'subscription-token-expired:agy: refresh at https://example.test/reauth',
    };
    Inspector({ t: TEXT.zh, run });
    await R.flush();
    R.reset();
    const tree = Inspector({ t: TEXT.zh, run });
    const fb = findByTestId(tree, 'ri-run-error-fallback');
    assert.ok(fb, 'renders run.error fallback instead of empty timeline message');
    assert.match(JSON.stringify(fb), /subscription-token-expired:agy/);
    assert.match(JSON.stringify(fb), /https:\/\/example\.test\/reauth/);
  });

  it('CockpitRunsDrawer renders localized zh-CN run state badges on run tree nodes', () => {
    const R = makeReact();
    const RunsDrawer = createCockpitRunsDrawer({ React: R, call: async () => ({}), Button, Problem });
    const tree = RunsDrawer({
      t: TEXT.zh,
      sessionRuns: [
        { run_id: 'r1', backend: 'agy', state: 'failed', error: 'boom' },
        { run_id: 'r2', backend: 'codex', state: 'completed' },
      ],
    });
    const text = JSON.stringify(tree);
    assert.match(text, /"失败"/);
    assert.match(text, /"已完成"/);
  });
});
