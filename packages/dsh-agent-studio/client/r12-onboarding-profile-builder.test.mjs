import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDirectoryPicker, createDockerImagePicker } from './workspace-onboarding-helpers.mjs';
import { createVisualProfileBuilder } from './profile-builder.mjs';
import { createWorkspacesTab } from './workspaces-tab.mjs';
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

function findAllByTestId(node, id, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.props?.['data-testid'] === id) out.push(node);
  for (const c of (node.children ?? [])) findAllByTestId(c, id, out);
  return out;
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
const Badge = ({ label }) => ({ type: 'span', props: {}, children: [label] });
const Field = ({ label, children, wide }) => ({ type: 'label', props: { className: `as-field${wide ? ' as-wide' : ''}` }, children: [label, ...children] });
const TextInput = ({ value, onChange, testId, placeholder }) => ({ type: 'input', props: { value, onChange, 'data-testid': testId, placeholder }, children: [] });
const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });
const Menu = ({ label }) => ({ type: 'button', props: {}, children: [label] });
const Empty = ({ text }) => ({ type: 'div', props: {}, children: [text] });
const SectionHead = ({ title, children = [] }) => ({ type: 'div', props: {}, children: [title, ...children] });
const Icon = () => ({ type: 'svg', props: {}, children: [] });

describe('Round 12: Directory Filter, Curated Docker Image Picker, Localized Worktree Toggle & ProfileBuilder Polish', () => {
  it('DirectoryPicker filters folders live and clears filter on navigation', () => {
    const R = makeReact();
    const Picker = createDirectoryPicker({ React: R, call: async () => ({}), Button, Problem, Icon, FOLDER: '', joinPath: (a, b) => `${a}/${b}` });
    const browsed = [];
    const props = {
      t: TEXT.zh, hostId: 'h1',
      picker: { path: '/home/ubuntu', parent: '/home', home: '/home/ubuntu', hidden: false, loading: false, entries: ['Documents', 'as-rb-demo', 'as-rb-sandbox-src', 'workspace'] },
      browse: p => browsed.push(p), use: () => {}, close: () => {},
    };
    let tree = Picker(props);
    assert.equal(findAllByTestId(tree, 'dir-entry').length, 4);
    findByTestId(tree, 'picker-filter').props.onChange({ target: { value: 'rb-' } });
    R.reset();
    tree = Picker(props);
    const filtered = findAllByTestId(tree, 'dir-entry');
    assert.equal(filtered.length, 2);
    assert.deepEqual(filtered.map(n => n.props['data-name']), ['as-rb-demo', 'as-rb-sandbox-src']);

    // No match state
    findByTestId(tree, 'picker-filter').props.onChange({ target: { value: 'does-not-exist' } });
    R.reset();
    tree = Picker(props);
    assert.ok(findByTestId(tree, 'picker-no-matches'));

    // Navigating resets filter
    findByTestId(tree, 'picker-up').props.onClick();
    assert.deepEqual(browsed, ['/home']);
    R.reset();
    tree = Picker(props);
    assert.equal(findByTestId(tree, 'picker-filter').props.value, '');
  });

  it('DockerImagePicker prioritizes recommended sandbox images and collapses unrelated local images behind a toggle', async () => {
    const R = makeReact();
    const Picker = createDockerImagePicker({
      React: R, Button,
      call: async () => ({
        images: [
          { image: 'agent-studio-sandbox:rb-all-arm64', recommended: true, clis: ['claude', 'codex'], size: '2.59GB' },
          { image: 'edge-tunnel:release-1', recommended: false, size: '267MB' },
        ],
        prebuilt: [],
      }),
    });
    const props = { t: TEXT.zh, hostId: 'h1', dockerReady: true, selectedImage: '', onSelect: () => {} };
    let tree = Picker(props);
    await findByTestId(tree, 'docker-images-detect').props.onClick();
    R.reset();
    tree = Picker(props);

    assert.ok(findByTestId(tree, 'docker-image-chip-agent-studio-sandbox_rb-all-arm64'));
    assert.equal(findByTestId(tree, 'docker-image-chip-edge-tunnel_release-1'), null, 'non-recommended clutter hidden by default');
    const toggleBtn = findByTestId(tree, 'docker-images-toggle-other');
    assert.match(textOf(toggleBtn), /展开其他本地镜像 \(\+1\)/);

    toggleBtn.props.onClick();
    R.reset();
    tree = Picker(props);
    assert.ok(findByTestId(tree, 'docker-image-chip-edge-tunnel_release-1'), 'clicking toggle reveals other local images');
  });

  it('WorkspacesTab localizes worktree toggle in zh-CN, gives Workspace Name full width, and hides worktree toggle in Clone mode', () => {
    const R = makeReact();
    const Tab = createWorkspacesTab({
      React: R, useFormOpener: () => ({ current: null }), call: async () => ({}),
      hostAvailability: () => 'ready', humanKb: () => '',
      Badge, Button, Field, TextInput, Menu, Problem, Empty, SectionHead, Icon, FOLDER: '',
    });
    const props = {
      t: TEXT.zh,
      data: { hosts: [{ host_id: 'h1', name: 'rb-arm64', state: 'ready', daemon_online: true, docker_ready: true, tags: [] }], workspaces: [], profiles: [] },
      hostName: () => 'rb-arm64', run: (_k, fn) => fn(), busy: null, load: async () => {}, go: () => {},
      intent: { openDirectory: true }, consumeIntent: () => {},
    };
    let tree = Tab(props);
    const formTxt = textOf(findByTestId(tree, 'add-workspace'));
    assert.match(formTxt, /派生独立任务工作树/);
    assert.doesNotMatch(formTxt, /Isolate in a task Git copy/);
    assert.match(JSON.stringify(findByTestId(tree, 'add-workspace')), /"className":"as-field as-wide".*workspace-name/);
    assert.ok(findByTestId(tree, 'workspace-worktree-toggle'));

    // Switch to Clone Git URL mode -> worktree toggle hidden
    findByTestId(tree, 'ws-mode-clone').props.onClick();
    R.reset();
    tree = Tab(props);
    assert.equal(findByTestId(tree, 'workspace-worktree-toggle'), null);
  });

  it('VisualProfileBuilder avoids EN CJK leaks, keeps provider header on 1 nowrap row & localizes egress actions', () => {
    const sampleJson = JSON.stringify({
      model_config: { providers: { anthropic: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', models: ['claude-sonnet-4-6'] } } },
      egress_rules: [{ match: 'api.anthropic.com', action: 'llm_gateway' }, { match: '*', action: 'deny' }],
    });
    const Ren = makeReact();
    const PbEn = createVisualProfileBuilder({ React: Ren, call: async () => ({}), Button });
    const treeEn = PbEn({ t: TEXT.en, jsonText: sampleJson, onChangeJson: () => {}, hosts: [], egressMap: {} });
    assert.equal(textOf(findByTestId(treeEn, 'visual-add-provider-deepseek-claude')).trim(), '+ DeepSeek (Anthropic)');
    assert.doesNotMatch(textOf(treeEn), /[\u4e00-\u9fff]/, 'VisualProfileBuilder in EN must have zero CJK leaks');

    const Rzh = makeReact();
    const PbZh = createVisualProfileBuilder({ React: Rzh, call: async () => ({}), Button });
    let treeZh = PbZh({ t: TEXT.zh, jsonText: sampleJson, onChangeJson: () => {}, hosts: [], egressMap: {} });
    assert.match(JSON.stringify(treeZh), /"flexWrap":"nowrap".*anthropic-messages.*✕/);

    // Switch to Egress tab -> localized action options
    findByTestId(treeZh, 'visual-tab-egress').props.onClick();
    Rzh.reset();
    treeZh = PbZh({ t: TEXT.zh, jsonText: sampleJson, onChangeJson: () => {}, hosts: [], egressMap: {} });
    const egTxt = textOf(treeZh);
    assert.match(egTxt, /direct（直连放行）/);
    assert.match(egTxt, /llm_gateway（LLM 密钥注入）/);
    assert.match(egTxt, /upstream_proxy（上游代理）/);
    assert.match(egTxt, /deny（拦截）/);
  });
});
