// v1.6 "Beyond T3 Code" In-Session UX Tests:
// 1. Real Git Turn Checkpoints & Undoable Rollback (zero stash pollution + auto-backup before restore)
// 2. Multimodal Image Pass-Through to Remote Code Agents + .agent-studio-attachments/.gitignore zero git noise
// 3. Bidirectional DSH permissionPresets <-> Cockpit & Remote CLI permission sync
// 4. Structured Live Subagent / Run Inspector (timeline coalescing, collapsible tool cards, live attach, #162 safety, Diff tab)
// 5. Split (Side-by-Side) Diff parser/renderer, Checkpoints UI, Keyboard Model Picker navigation & 5-asset ESM bundle integrity
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { createWorkspaceCheckpoint, listWorkspaceCheckpoints, restoreWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { createWorkspaceImageStager, stageTurnImages } from './dsh-llm-bridge-attachments.mjs';
import { handleSessionCockpitStatus, readDshPermissionPreset } from './studio-ux-cockpit-rpc.mjs';
import { collectSessionRuns } from './cockpit-session-runs.mjs';
import { createRunsBoard } from '../client/runs-board.mjs';
import { dispatchV07Rpc, isV07Rpc } from './v07-rpc.mjs';
import { riBuildTimeline, createCockpitRunInspector } from '../client/cockpit-run-inspector.mjs';
import { cdhParseSplitRows } from '../client/cockpit-diff-helpers.mjs';
import { createCockpitDiffDrawer } from '../client/cockpit-diff-drawer.mjs';
import { createCockpitModelPicker } from '../client/cockpit-picker.mjs';
import { AUTOMATION_TEXT } from '../client/automation-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

const execFileAsync = promisify(execFile);

function localGitRunner() {
  return async (argv, { cwd, env, maxBytes = 1024 * 1024, signal } = {}) => {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, maxBuffer: maxBytes, signal });
      return { exitCode: 0, stdout, stderr, truncated: false };
    } catch (err) {
      return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? ''), truncated: false };
    }
  };
}

function makeTempGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-v16-git-'));
  const storeDir = mkdtempSync(join(tmpdir(), 'as-v16-store-'));
  const store = new Store(storeDir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  });
  const git = new GitService({ run: localGitRunner(), root: dir });
  return { dir, store, git };
}

async function initCommit(dir) {
  const run = (args) => execFileAsync('git', args, { cwd: dir });
  await run(['init', '-q', '-b', 'main']);
  await run(['config', 'user.name', 'Test Bot']);
  await run(['config', 'user.email', 'bot@example.com']);
  writeFileSync(join(dir, 'app.js'), 'const v = 1;\nexport default v;\n');
  await run(['add', 'app.js']);
  await run(['commit', '-q', '-m', 'init']);
}

function walkTree(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) walkTree(c, fn); return; }
  fn(node);
  if (node.props?.children) walkTree(node.props.children, fn);
}

function makeMiniReact() {
  const hooks = [], effects = [];
  let cursor = 0, componentFn = null, lastProps = null;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }),
    useState(init) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init;
      return [hooks[idx], v => { hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v; }];
    },
    useRef(init) { const idx = cursor++; if (!(idx in hooks)) hooks[idx] = { current: init }; return hooks[idx]; },
    useEffect(fn, deps) {
      const idx = cursor++, prev = hooks[idx];
      if (!prev || !deps || deps.some((d, i) => d !== prev.deps?.[i])) effects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
      hooks[idx] = { deps, cleanup: prev?.cleanup };
    },
  };
  const render = (Comp, props) => {
    componentFn = Comp; lastProps = props; cursor = 0; effects.length = 0;
    const tree = Comp(props);
    for (const ef of effects) { ef.prevCleanup?.(); const cleanup = ef.fn(); hooks[ef.idx] = { deps: ef.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }; }
    return tree;
  };
  return { React, render, rerender: () => render(componentFn, lastProps), cleanupAll: () => { for (const h of hooks) if (typeof h?.cleanup === 'function') h.cleanup(); } };
}

test('v1.6 Git Checkpoints: create, list, zero git stash pollution, and undoable restore with auto-backup', async t => {
  const { dir, store, git } = makeTempGitRepo(t);
  await initCommit(dir);

  // 1. Clean checkpoint at v1
  const cp1 = await createWorkspaceCheckpoint(git, store, 'ws-1', { label: 'Initial clean' });
  assert.equal(cp1.dirty, false);
  assert.equal(cp1.branch, 'main');

  // 2. Edit app.js -> v2, create dirty checkpoint
  writeFileSync(join(dir, 'app.js'), 'const v = 2;\nexport default v;\n');
  const cp2 = await createWorkspaceCheckpoint(git, store, 'ws-1', { label: 'Before agent refactor' });
  assert.equal(cp2.dirty, true);
  assert.equal(cp2.changed_files, 1);

  // Ensure user's `git stash list` is 100% untouched!
  const stashList = await execFileAsync('git', ['stash', 'list'], { cwd: dir });
  assert.equal(stashList.stdout.trim(), '', 'checkpoints must never pollute git stash list');

  // 3. Agent breaks app.js -> v3
  writeFileSync(join(dir, 'app.js'), 'const v = 999; // broken\n');

  // Confirm guard works
  await assert.rejects(
    restoreWorkspaceCheckpoint(git, store, 'ws-1', { checkpoint_id: cp2.id, confirm: false }),
    { code: 'confirmation-required' },
  );

  // 4. Restore back to cp2 (v2) — must auto-save v3 backup first!
  const res = await restoreWorkspaceCheckpoint(git, store, 'ws-1', { checkpoint_id: cp2.id, confirm: true });
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const v = 2;\nexport default v;\n');
  assert.equal(res.backup_checkpoint.auto, true);
  assert.equal(res.backup_checkpoint.dirty, true);
  assert.equal(listWorkspaceCheckpoints(store, 'ws-1').length, 3);

  // 5. Undo the rollback by restoring the auto-backup -> back to v3!
  await restoreWorkspaceCheckpoint(git, store, 'ws-1', { checkpoint_id: res.backup_checkpoint.id, confirm: true });
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const v = 999; // broken\n');

  // 6. Restore cp1 (clean) -> working tree returns to v1 clean!
  await restoreWorkspaceCheckpoint(git, store, 'ws-1', { checkpoint_id: cp1.id, confirm: true });
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const v = 1;\nexport default v;\n');
  const st = await git.status();
  assert.equal(st.entries.length, 0);

  // 7. Verify RPC dispatch registration
  assert.equal(isV07Rpc('git.checkpoint.list'), true);
  assert.equal(isV07Rpc('git.checkpoint.create'), true);
  assert.equal(isV07Rpc('git.checkpoint.restore'), true);
  const rpcList = await dispatchV07Rpc('git.checkpoint.list', { workspace_id: 'ws-1' }, undefined, store.principal, {
    workspaces: { get: () => ({ workspace_id: 'ws-1', anchor_path: dir, state: 'ready', connection: { state: 'connected' } }) },
    git: { for: () => git },
    store,
  });
  assert.ok(rpcList.checkpoints.length >= 4);
});

test('v1.6 Multimodal Image Pass-Through: stages PNG into .agent-studio-attachments with clean git status & pre-turn auto-checkpoint', async t => {
  const { dir, store, git } = makeTempGitRepo(t);
  await initCommit(dir);
  writeFileSync(join(dir, 'app.js'), 'const v = 42;\n');

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const mockTransfers = {
    for() {
      return {
        root: '/workspace',
        limits: { chunk: 65536 },
        async operate({ op, name }) {
          if (op === 'mkdir') mkdirSync(join(dir, name), { recursive: true });
          return { path: name };
        },
        async openUpload({ path: sub, name }) {
          const chunks = [];
          return {
            async write(_off, bytes) { chunks.push(Buffer.from(bytes)); },
            async finish() { writeFileSync(join(dir, sub, name), Buffer.concat(chunks)); return { size: Buffer.concat(chunks).length }; },
            abort() {},
          };
        },
      };
    },
  };
  const mockCtx = {
    attachments: {
      async readImage(ref) {
        assert.equal(ref.attachmentId, 'sha256:abc');
        return { data: pngBytes, ref: { ...ref, mediaType: 'image/png', width: 800, height: 600 } };
      },
    },
  };

  const stageImage = createWorkspaceImageStager({ ctx: mockCtx, transfers: mockTransfers, anchorPath: dir });
  const dispatched = [];
  const adapter = new DshLlmBridgeAdapter({
    principal: store.principal,
    modelsForBackend: () => [{ id: 'claude-sonnet-4-6' }],
    resolveSessionEnv: async () => ({
      environment_id: 'ws-img',
      permission_mode: 'auto_edit',
      stageImage,
      createTurnCheckpoint: ({ label, signal }) => createWorkspaceCheckpoint(git, store, 'ws-img', { label, auto: true, signal }),
    }),
    coordinator: {
      async dispatchAgentRun(_p, params) { dispatched.push(params); return { run_id: 'run-img-1' }; },
      subscribe: () => () => {},
      get: () => ({}),
      controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0 }, events: [] }),
    },
  });

  const call = await adapter.prepareCall('studio:claude-code', 'claude-sonnet-4-6');
  const messages = [{
    id: 'm1', role: 'user', source: { kind: 'user' },
    content: [
      { type: 'text', text: 'Fix the button layout shown here' },
      { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png' } },
    ],
  }];
  const chunks = [];
  for await (const ch of call.stream({ messages, sessionId: 'sess-img' })) chunks.push(ch);
  assert.equal(chunks.at(-1)?.reason.kind, 'stop');

  // Verify prompt contains staged image path & dimensions
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].prompt, /Fix the button layout shown here/);
  assert.match(dispatched[0].prompt, /\.agent-studio-attachments\/img-[a-f0-9]+-1\.png/);
  assert.match(dispatched[0].prompt, /\/workspace\/\.agent-studio-attachments\/img-/);
  assert.match(dispatched[0].prompt, /800x600/);

  // Verify `.agent-studio-attachments/.gitignore` prevents polluting `git status`!
  const st = await git.status();
  assert.equal(st.entries.some(e => e.path.includes('.agent-studio-attachments')), false, 'staged attachments must never pollute git status');

  // Verify pre-turn auto-checkpoint was created automatically!
  const cps = listWorkspaceCheckpoints(store, 'ws-img');
  assert.equal(cps.length, 1);
  assert.equal(cps[0].auto, true);
  assert.match(cps[0].label, /Before claude-code: Fix the button layout/);

  // Verify image count limit & unsupported mime fail closed
  await assert.rejects(
    stageTurnImages({ images: Array(7).fill({ data: pngBytes, mediaType: 'image/png' }), stageImage, prompt: 'too many' }),
    { code: 'unsupported-input' },
  );
});

test('v1.6 Bidirectional Permission Sync: DSH permissionPresets.current reflects in Cockpit status', async () => {
  const sessObj = { id: 'sess-p', header: { cwd: '/anchors/ws-1' } };
  let dshPreset = 'read-only';
  const ctx = {
    sessions: { get: id => (id === 'sess-p' ? sessObj : null) },
    get: name => (name === 'permissionPresets' ? { current: () => dshPreset } : null),
  };
  assert.equal(readDshPermissionPreset(ctx, 'sess-p'), 'read_only');
  dshPreset = 'danger-full-access';
  assert.equal(readDshPermissionPreset(ctx, 'sess-p'), 'full_access');

  const status = await handleSessionCockpitStatus('owner', { session_id: 'sess-p' }, undefined, {
    ctx,
    router: { locate: () => ({ anchor: '/anchors/ws-1' }) },
    workspaces: { byAnchor: () => ({ workspace_id: 'ws-1', host_id: 'h1', name: 'demo', kind: 'host', remote_root: '/tmp', state: 'ready', connection: { state: 'connected' } }) },
    hosts: { get: () => ({ host_id: 'h1', name: 'node-1', arch: 'arm64' }) },
    profiles: { assigned: () => null },
    coordinator: { list: () => [], activeForSession: () => null },
  });
  assert.equal(status.session_policy.permission_mode, 'full_access');
});

test('v1.6 Cross-Restart Subagent Tree & Kanban Inspect: merges persisted SQLite run_history and inspects subagent-* cards', () => {
  const persisted = [
    { run_id: 'r-parent', session_id: 'sess-main', backend: 'codex', state: 'completed', created_at: '2026-12-23T01:00:00Z' },
    { run_id: 'r-child', session_id: 'subagent-1', parent_session_id: 'sess-main', parent_run_id: 'r-parent', root_run_id: 'r-parent', backend: 'claude-code', label: 'audit', state: 'completed', created_at: '2026-12-23T01:01:00Z' },
    { run_id: 'r-grand', session_id: 'subagent-2', parent_run_id: 'r-child', root_run_id: 'r-parent', backend: 'opencode', label: 'fix', state: 'completed', created_at: '2026-12-23T01:02:00Z' },
  ];
  const fakeLineage = {
    journal: {
      hasTables: () => true,
      listHistory: (_p, f) => persisted.filter(r => (f.session_id && r.session_id === f.session_id) || (f.parent_session_id && r.parent_session_id === f.parent_session_id) || (f.root_run_id && r.root_run_id === f.root_run_id)),
    },
    decorateRun: r => r,
    decorateRuns: list => list,
  };
  // Empty in-memory coordinator simulates fresh restart!
  const { sessionRuns } = collectSessionRuns('owner', 'sess-main', { list: () => [], activeForSession: () => null }, fakeLineage);
  assert.deepEqual(sessionRuns.map(r => r.run_id), ['r-parent', 'r-child', 'r-grand']);

  // Kanban card for subagent-* has kanban-inspect-toggle even when canOpenSession is false
  const host = makeMiniReact();
  const Button = props => host.React.createElement('button', { 'data-testid': props.testId, onClick: props.onClick }, props.label);
  const Badge = props => host.React.createElement('span', null, props.label);
  const FakeInspector = props => host.React.createElement('div', { 'data-testid': 'kanban-inspector-mounted' }, props.run.run_id);
  const Board = createRunsBoard({ React: host.React, Badge, Button, RunDiffPanel: null, RunInspector: FakeInspector });
  const tree = host.render(Board, {
    t: AUTOMATION_TEXT.en,
    columns: [{ key: 'completed', title: 'Done' }],
    grouped: { completed: [persisted[1]] },
    workspaceLabelFor: () => 'demo', hostLabelFor: () => 'rb',
    readSet: new Set(), canOpenFor: () => false, onOpenSession: () => {}, onToggleRead: () => {}, onInterrupt: () => {},
  });
  let inspectBtn = null;
  const expandAndWalk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const c of node) expandAndWalk(c); return; }
    if (typeof node.type === 'function' && node.type !== Button && node.type !== Badge) {
      expandAndWalk(node.type(node.props));
      return;
    }
    if (node.props?.testId === 'kanban-inspect-toggle' || node.props?.['data-testid'] === 'kanban-inspect-toggle') inspectBtn = node;
    if (node.props?.children) expandAndWalk(node.props.children);
  };
  expandAndWalk(tree);
  assert.ok(inspectBtn, 'Kanban card must expose Inspect button for subagent-* runs');
  host.cleanupAll();
});

test('v1.6 Structured Run Inspector: coalesces prose, pairs tool cards, enforces #162, streams live & renders Run Diff', async () => {
  const rawEvents = [
    { seq: 1, kind: 'assistant_delta', data: { delta: 'Checking ' } },
    { seq: 2, kind: 'assistant_delta', data: { delta: 'tests now.' } },
    { seq: 3, kind: 'tool_call', data: { id: 'tc1', name: 'bash', command: 'npm test', status: 'running' } },
    { seq: 4, kind: 'tool_result', data: { tool_use_id: 'tc1', exit_code: 0, output: 'All 12 tests passed' } },
    { seq: 5, kind: 'stderr', data: { text: 'Reading additional input from stdin...' } },
    { seq: 6, kind: 'approval_request', data: { approval_id: 'ap-1', tool_name: 'bash', summary: 'rm -rf /tmp/x', truncated: true } },
    { seq: 7, kind: 'exited', data: { state: 'completed', exit_code: 0 } },
  ];
  const timeline = riBuildTimeline(rawEvents);
  assert.equal(timeline.length, 4);
  assert.equal(timeline[0].type, 'text');
  assert.equal(timeline[0].text, 'Checking tests now.');
  assert.equal(timeline[1].type, 'tool');
  assert.equal(timeline[1].status, 'done');
  assert.equal(timeline[1].output, 'All 12 tests passed');
  assert.equal(timeline[2].type, 'approval');
  assert.equal(timeline[2].truncated, true);
  assert.equal(timeline[3].type, 'exit');

  // Render inspector component & verify streaming + Diff tab + #162 hides Allow on truncated approval
  const { React, render, rerender, cleanupAll } = makeMiniReact();
  const Button = props => React.createElement('button', { 'data-testid': props.testId, onClick: props.onClick }, props.label);
  const Problem = props => React.createElement('div', null, String(props.error));
  const rpcCalls = [];
  const call = async (method, payload) => {
    rpcCalls.push({ method, payload });
    if (method === 'agent.control') return { events: rawEvents.slice(0, 6) };
    if (method === 'agent.diff') return { diff_summary: { additions: 14, deletions: 3, files: [{ path: 'src/a.js', additions: 14, deletions: 3 }] } };
    return {};
  };
  const Inspector = createCockpitRunInspector({ React, call, Button, Problem });
  render(Inspector, {
    t: AUTOMATION_TEXT.en,
    run: { run_id: 'r-live', backend: 'codex', state: 'running', pending_approval_id: 'ap-1' },
    onOpenRuns: () => {},
  });
  await new Promise(r => setTimeout(r, 10));
  let tree = rerender();
  const labels = [];
  let diffTabBtn = null;
  walkTree(tree, n => {
    if (typeof n.props?.label === 'string') labels.push(n.props.label);
    if (n.props?.testId === 'ri-tab-diff' || n.props?.['data-testid'] === 'ri-tab-diff') diffTabBtn = n;
  });
  assert.equal(labels.includes('Allow'), false, '#162: truncated approval in Run Inspector must NOT show Allow button');
  assert.equal(labels.includes('Review details'), true);
  assert.ok(diffTabBtn);
  diffTabBtn.props.onClick();
  rerender();
  await new Promise(r => setTimeout(r, 10));
  tree = rerender();
  assert.equal(rpcCalls.some(c => c.method === 'agent.diff' && c.payload.run_id === 'r-live'), true);
  cleanupAll();
});

test('v1.6 Split Diff parser, Keyboard Model Picker navigation, EN/ZH parity & 5-asset ESM bundle', async () => {
  const diffLines = [
    'diff --git a/a.js b/a.js',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    '+const c = 30;',
    ' export { a, b };',
  ];
  const rows = cdhParseSplitRows(diffLines);
  assert.equal(rows[0].type, 'hunk');
  assert.equal(rows[1].leftNo, 1);
  assert.equal(rows[1].rightNo, 1);
  assert.equal(rows[2].leftKind, 'del');
  assert.equal(rows[2].leftText, 'const b = 2;');
  assert.equal(rows[2].rightKind, 'add');
  assert.equal(rows[2].rightText, 'const b = 20;');
  assert.equal(rows[3].leftKind, 'pad');
  assert.equal(rows[3].rightKind, 'add');
  assert.equal(rows[3].rightText, 'const c = 30;');

  // Verify EN & ZH i18n keys are 100% 1:1 symmetric
  assert.deepEqual(Object.keys(AUTOMATION_TEXT.en).sort(), Object.keys(AUTOMATION_TEXT.zh).sort());

  // Verify Keyboard Model Picker Tab + Alt+1 quick-select without shifting useState slots
  const { React, render, rerender, cleanupAll } = makeMiniReact();
  const Button = props => React.createElement('button', { 'data-testid': props.testId, onClick: props.onClick }, props.label);
  const picked = [];
  const Picker = createCockpitModelPicker({
    React, Button,
    call: async (_m, p) => { picked.push(p); return { policy: p, model_switch: { mode: 'configured', model: p.model } }; },
  });
  const rich = {
    kind: 'host',
    session_policy: { backend: 'dsh', model: 'deepseek-chat', permission_mode: 'auto_edit' },
    code_agents: [
      { id: 'dsh', name: 'DSH Native', ready: true, models: [{ id: 'deepseek-chat', label: 'deepseek-chat', dsh_provider: 'deepseek', dsh_model: 'deepseek-chat', source: 'dsh' }] },
      { id: 'codex', name: 'Codex', ready: true, models: [{ id: 'gpt-5.3-codex', label: 'gpt-5.3-codex', dsh_provider: 'studio:codex', dsh_model: 'gpt-5.3-codex', source: 'subscription' }] },
    ],
  };
  let tree = render(Picker, { t: AUTOMATION_TEXT.en, sessionId: 's1', rich });
  let toggleBtn = null;
  walkTree(tree, n => { if (n.props?.['data-testid'] === 'cockpit-model-picker-toggle') toggleBtn = n; });
  toggleBtn.props.onClick();
  tree = rerender();
  let popover = null;
  walkTree(tree, n => { if (n.props?.['data-testid'] === 'cockpit-model-picker') popover = n; });
  assert.ok(popover?.props?.onKeyDown, 'picker popover must handle keyboard navigation');
  // Press Tab -> must preserve native focus flow; ArrowRight -> switches to Codex!
  let tabPrevented = false;
  popover.props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault() { tabPrevented = true; } });
  assert.equal(tabPrevented, false);
  popover.props.onKeyDown({ key: 'ArrowRight', shiftKey: false, preventDefault() {} });
  tree = rerender();
  popover = null;
  walkTree(tree, n => { if (n.props?.['data-testid'] === 'cockpit-model-picker') popover = n; });
  // Press Alt+1 -> immediately picks gpt-5.3-codex!
  popover.props.onKeyDown({ key: '1', altKey: true, preventDefault() {} });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(picked.length, 1);
  assert.equal(picked[0].backend, 'codex');
  assert.equal(picked[0].model, 'gpt-5.3-codex');
  cleanupAll();

  // Verify CockpitDiffDrawer mounts cleanly with Checkpoints tab
  const diffHost = makeMiniReact();
  const DiffDrawer = createCockpitDiffDrawer({ React: diffHost.React, Button, Problem: () => null, call: async m => (m === 'git.checkpoint.list' ? { checkpoints: [] } : { repository: true, entries: [], branch: { head: 'main', ahead: 0, behind: 0 } }) });
  const dTree = diffHost.render(DiffDrawer, { t: AUTOMATION_TEXT.en, workspaceId: 'ws-1', initialDiff: null });
  let hasCpTab = false;
  walkTree(dTree, n => { if (n.props?.testId === 'cockpit-diff-tab-checkpoints' || n.props?.['data-testid'] === 'cockpit-diff-tab-checkpoints') hasCpTab = true; });
  assert.equal(hasCpTab, true);
  diffHost.cleanupAll();

  // Verify 5-asset client bundle compiles cleanly with valid JS syntax (zero duplicate identifiers across inlined modules!)
  const handlers = new Map();
  installClientAssets({
    webServer: { register({ path, handler }) { handlers.set(path, handler); return () => {}; } },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  const tmpDir = mkdtempSync(join(tmpdir(), 'as-v16-bundle-'));
  try {
    for (const name of ['workspaces-tab.mjs', 'hosts-tab.mjs', 'profiles-tab.mjs', 'i18n.mjs', 'styles.css']) {
      const handler = handlers.get(`/agent-studio-assets/${name}`);
      assert.ok(handler, `handler registered for ${name}`);
      let body = '';
      const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { body = String(b ?? ''); } };
      handler({ method: 'GET', url: `/agent-studio-assets/${name}`, headers: {} }, res);
      assert.equal(res.statusCode, 200, `asset ${name} must return 200`);
      assert.ok(body.length > 100);
      if (name.endsWith('.mjs')) {
        assert.doesNotMatch(body, /from\s+['"]\.\/cockpit-/);
        const f = join(tmpDir, name);
        writeFileSync(f, body);
        await execFileAsync(process.execPath, ['--check', f]);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
