import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createVerifierDrawer } from './verifier-ui.mjs';
import { createCockpitPrDrawer } from './cockpit-pr-drawer.mjs';
import { createAutopilotTab } from './autopilot-tab.mjs';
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
    useCallback(fn) { return fn; },
    async flush() {
      const batch = effects.splice(0, effects.length);
      for (const fn of batch) fn();
      await new Promise(r => setTimeout(r, 10));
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
const Badge = ({ label }) => ({ type: 'span', props: {}, children: [label] });
const Field = ({ label, children }) => ({ type: 'label', props: {}, children: [label, ...(children ?? [])] });
const TextInput = ({ value, onChange, placeholder, testId }) => ({
  type: 'input', props: { value, placeholder, 'data-testid': testId, onChange: e => onChange?.(e.target.value) }, children: [],
});
const Empty = ({ text }) => ({ type: 'div', props: {}, children: [text] });
const SectionHead = ({ title, children }) => ({ type: 'div', props: {}, children: [title, ...(children ?? [])] });

describe('Round 7: :ro Verifier, PR Delivery & Autopilot UX', () => {
  it('VerifierDrawer blocks host-only subscription backend on sandboxes & localizes zh verdicts', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'verifier.run') {
        return { verdict: 'pass', workspace_read_only: true, summary: 'All checks passed.', findings: [] };
      }
      return {};
    };
    const Verifier = createVerifierDrawer({ React: R, call, Button, Problem });
    const rich = {
      kind: 'sandbox',
      code_agents: [
        {
          id: 'agy', name: 'Antigravity', ready: true, hosts: [{ agy_sandbox_token_support: false }],
          models: [{ id: 'subscription/gemini-pro', source: 'subscription' }],
        },
        {
          id: 'codex', name: 'Codex', ready: true,
          models: [{ id: 'gpt-5', dsh_model: 'gpt-5', source: 'api' }],
        },
      ],
    };
    let tree = Verifier({ t: TEXT.zh, workspace: { workspace_id: 'ws-sb', kind: 'sandbox' }, rich });
    await R.flush();
    const sel = findByTestId(tree, 'verifier-backend');
    assert.equal(sel.props.value, 'codex', 'auto-selects sandbox-runnable codex instead of host-only agy');
    const agyOpt = sel.children.find(o => o.props.value === 'agy');
    assert.equal(agyOpt.props.disabled, true);
    assert.match(String(agyOpt.children[0]), /仅宿主机/);

    await findByTestId(tree, 'verifier-submit').props.onClick();
    R.reset();
    tree = Verifier({ t: TEXT.zh, workspace: { workspace_id: 'ws-sb', kind: 'sandbox' }, rich });
    assert.match(JSON.stringify(findByTestId(tree, 'verifier-result')), /已通过/);
  });

  it('CockpitPrDrawer guards same-branch & no-remote PR drafts and localizes PR/CI badges', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'pr.list') return [];
      if (method === 'pr.draft') {
        return { provider: null, host: null, repo: null, branch: 'master', base: 'master', title: 'master', body: '## Summary', compare_url: null };
      }
      return {};
    };
    const PrDrawer = createCockpitPrDrawer({ React: R, call, Button, Problem });
    let tree = PrDrawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-1' } });
    await R.flush();
    await findByTestId(tree, 'cockpit-pr-draft').props.onClick();
    R.reset();
    tree = PrDrawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-1' } });
    assert.ok(findByTestId(tree, 'cockpit-pr-draft-warn'), 'renders warning banner when no remote / same branch');
    assert.equal(findByTestId(tree, 'cockpit-pr-create').props.disabled, true, 'disables Push & Create PR when guard warning active');

    // Bound PR displays localized Chinese state & CI pills
    const R2 = makeReact();
    const PrBound = createCockpitPrDrawer({ React: R2, call: async () => [], Button, Problem });
    const boundTree = PrBound({
      t: TEXT.zh,
      workspace: { workspace_id: 'ws-1' },
      initialBinding: { binding_id: 'b1', repo: 'acme/app', branch: 'feat/x', pr_number: 12, state: 'ready_to_merge', ci_state: 'passing', auto_rounds_used: 0 },
    });
    const boundJson = JSON.stringify(boundTree);
    assert.match(boundJson, /可合并/);
    assert.match(boundJson, /通过中/);
  });

  it('AutopilotTab warns when selecting host workspace for :ro template & localizes placeholders/chips', async () => {
    const R = makeReact();
    const call = async method => {
      if (method === 'autopilot.list') {
        return [{ rule_id: 'r1', name: 'nightly', state: 'active', trigger_kind: 'cron', template_kind: 'coder_verifier', schedule_expr: '0 9 * * *' }];
      }
      if (method === 'autopilot.runs') {
        return [{ ap_run_id: 'ap-1', state: 'completed', verdict: 'pass', trigger_kind: 'cron', trigger_key: 'k1' }];
      }
      return {};
    };
    const Tab = createAutopilotTab({ React: R, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead });
    const data = {
      workspaces: [
        { workspace_id: 'ws-host', name: 'demo-host', kind: 'host', state: 'ready', remote_root: '/srv/host' },
        { workspace_id: 'ws-sb', name: 'demo-sb', kind: 'sandbox', state: 'ready', remote_root: '/srv/sb' },
      ],
      profiles: [],
    };
    let tree = Tab({ t: TEXT.zh, data, run: async (_, fn) => fn(), busy: null });
    await R.flush();
    R.reset();
    tree = Tab({ t: TEXT.zh, data, run: async (_, fn) => fn(), busy: null });
    const listText = JSON.stringify(tree);
    assert.match(listText, /编码 \+ :ro 验证/);
    assert.match(listText, /已完成/);
    assert.match(listText, /已通过/);

    // Open New Rule form & pick bare host workspace with default coder_verifier template
    findByTestId(tree, 'autopilot-new').props.onClick();
    R.reset();
    tree = Tab({ t: TEXT.zh, data, run: async (_, fn) => fn(), busy: null });
    assert.match(findByTestId(tree, 'autopilot-coder-prompt').props.placeholder, /运行测试/);
    findByTestId(tree, 'autopilot-target-env').props.onChange({ target: { value: 'ws-host' } });
    R.reset();
    tree = Tab({ t: TEXT.zh, data, run: async (_, fn) => fn(), busy: null });
    assert.ok(findByTestId(tree, 'autopilot-host-ro-warn'), 'warns when bare host workspace selected for :ro verifier template');
  });
});
