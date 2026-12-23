// v1.7 Delivery Closure & Live Cockpit Mastery Tests:
// 1. Smart Conventional Commit Suggester (real Git repo + git.suggest_commit RPC)
// 2. Interactive In-Session PR / CI Drawer (bind, sync, trigger_fix, pause, 2-click unbind, events)
// 3. Branch Switcher / Creator + Pull + Suggest Commit in CockpitDiffDrawer
// 4. Live Tool Step Pill (`latest_step`) on CockpitLiveRunStrip
// 5. Embedded Responsive Port Preview Frame (Desktop / Tablet / Mobile + Reload)
// 6. Cmd+K Command Palette (Code Agents + cross-restart historyRuns), EN/ZH parity & 5-asset ESM bundle check
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GitService } from '../git/git-service.mjs';
import { suggestCommitMessage } from '../git/commit-suggest.mjs';
import { dispatchV07Rpc, isV07Rpc } from './v07-rpc.mjs';
import { collectSessionRuns } from './cockpit-session-runs.mjs';
import { createCockpitPrDrawer } from '../client/cockpit-pr-drawer.mjs';
import { createCockpitDiffDrawer } from '../client/cockpit-diff-drawer.mjs';
import { createCockpitLiveRunStrip } from '../client/cockpit-run-strip.mjs';
import { createPreviewDrawer } from '../client/preview-ui.mjs';
import { buildPaletteCommands } from '../client/command-palette.mjs';
import { installSidebarWorkbench, hasSidebarWorkbench, WB_TAB_ID, WB_TAB_KIND } from '../client/sidebar-workbench.mjs';
import { createSessionCockpit } from '../client/session-cockpit.mjs';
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

function makeMiniReact() {
  const hooks = [], effects = [];
  let cursor = 0, comp = null, lastProps = null;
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
  const render = (C, props) => {
    comp = C; lastProps = props; cursor = 0; effects.length = 0;
    const tree = C(props);
    for (const ef of effects) { ef.prevCleanup?.(); const c = ef.fn(); hooks[ef.idx] = { deps: ef.deps, cleanup: typeof c === 'function' ? c : null }; }
    return tree;
  };
  return { React, render, rerender: () => render(comp, lastProps), cleanupAll: () => { for (const h of hooks) if (typeof h?.cleanup === 'function') h.cleanup(); } };
}

function findAll(tree, pred, out = []) {
  if (!tree || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) { for (const x of tree) findAll(x, pred, out); return out; }
  if (pred(tree)) out.push(tree);
  if (tree.props?.children) findAll(tree.props.children, pred, out);
  return out;
}

const byTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id || n.props?.testId === id)[0] ?? null;

test('v1.7 Smart Conventional Commit Suggester: infers docs/test/feat/fix types & scopes on real git repo', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v17-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = args => execFileAsync('git', args, { cwd: dir });
  await run(['init', '-q', '-b', 'main']);
  await run(['config', 'user.name', 'Test']);
  await run(['config', 'user.email', 'test@example.com']);
  mkdirSync(join(dir, 'packages/app/client'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# hello\n');
  writeFileSync(join(dir, 'packages/app/client/index.mjs'), 'export const ok = true;\n');
  await run(['add', 'README.md', 'packages/app/client/index.mjs']);
  await run(['commit', '-q', '-m', 'init']);

  const git = new GitService({ run: localGitRunner(), root: dir });
  await assert.rejects(suggestCommitMessage(git), { code: 'nothing-to-commit' });

  // Docs edit -> docs: update README
  writeFileSync(join(dir, 'README.md'), '# hello v2\n');
  const docsMsg = await suggestCommitMessage(git);
  assert.equal(docsMsg.type, 'docs');
  assert.match(docsMsg.message, /^docs.*README/);

  // New source file -> feat(client): ...
  await run(['checkout', '--', 'README.md']);
  writeFileSync(join(dir, 'packages/app/client/banner.mjs'), 'export const x = 1;\n');
  const featMsg = await suggestCommitMessage(git);
  assert.equal(featMsg.type, 'feat');
  assert.equal(featMsg.scope, 'client');
  assert.match(featMsg.message, /^feat\(client\): add banner/);

  // RPC dispatch check
  assert.equal(isV07Rpc('git.suggest_commit'), true);
  const rpcRes = await dispatchV07Rpc('git.suggest_commit', { workspace_id: 'ws-1' }, undefined, 'owner', {
    workspaces: { get: () => ({ workspace_id: 'ws-1', anchor_path: dir, state: 'ready', connection: { state: 'connected' } }) },
    git: { for: () => git },
  });
  assert.equal(rpcRes.message, featMsg.message);
});

test('v1.7 In-Session CockpitPrDrawer: binds PR, displays CI/review/events & triggers fix/sync/unbind', async () => {
  const host = makeMiniReact();
  const Button = p => host.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label);
  const Problem = p => host.React.createElement('div', null, String(p.error));
  const rpcCalls = [];
  let bound = {
    binding_id: 'prb-1', provider: 'github', host: 'github.com', repo: 'huaer-ai/agent-studio',
    pr_number: 274, branch: 'feat/v17', state: 'watching', ci_state: 'failed', review_state: 'changes_requested',
    auto_rounds_used: 1, auto_policy: { max_auto_rounds: 3 },
  };
  const call = async (m, payload) => {
    rpcCalls.push([m, payload]);
    if (m === 'pr.list') return bound ? [bound] : [];
    if (m === 'pr.events') return [{ event_id: 'e1', event_kind: 'ci_failed', actor_login: 'github-actions', disposition: 'dispatched', summary: { check_name: 'offline' } }];
    if (m === 'pr.unbind') { bound = null; return { ok: true }; }
    return { ok: true };
  };
  const PrDrawer = createCockpitPrDrawer({ React: host.React, call, Button, Problem });
  host.render(PrDrawer, { t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1', worktree: { branch: 'feat/v17', upstream_url: 'https://github.com/huaer-ai/agent-studio.git' } } });
  await new Promise(r => setTimeout(r, 10));
  let tree = host.rerender();
  assert.ok(byTestId(tree, 'cockpit-pr-ci'));
  assert.ok(byTestId(tree, 'cockpit-pr-events'));

  await byTestId(tree, 'cockpit-pr-fix').props.onClick();
  await byTestId(tree, 'cockpit-pr-sync').props.onClick();
  assert.ok(rpcCalls.some(([m, p]) => m === 'pr.trigger_fix' && p.binding_id === 'prb-1'));
  assert.ok(rpcCalls.some(([m, p]) => m === 'pr.sync_now' && p.binding_id === 'prb-1'));

  // 2-click unbind -> shows bind input & Create PR compare link
  byTestId(tree, 'cockpit-pr-unbind').props.onClick();
  tree = host.rerender();
  await byTestId(tree, 'cockpit-pr-unbind-confirm').props.onClick();
  await new Promise(r => setTimeout(r, 10));
  tree = host.rerender();
  assert.ok(byTestId(tree, 'cockpit-pr-input'), 'unbound state must render bind input');
  host.cleanupAll();
});

test('v1.7 CockpitDiffDrawer: branch toggle, suggest commit & pull button', async () => {
  const host = makeMiniReact();
  const Button = p => host.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label);
  const rpcCalls = [];
  const call = async (m, payload) => {
    rpcCalls.push([m, payload]);
    if (m === 'git.status') return { repository: true, branch: { head: 'main', ahead: 1, behind: 2 }, entries: [{ path: 'a.js', kind: 'modified', staged: false, unstaged: true }] };
    if (m === 'git.branches') return { branches: [{ name: 'main', current: true, remote: false, commit: 'abc1234' }, { name: 'dev', current: false, remote: false, commit: 'def5678' }] };
    if (m === 'git.suggest_commit') return { message: 'fix(app): update a' };
    if (m === 'git.checkpoint.list') return { checkpoints: [] };
    return { repository: true, branch: { head: 'dev', ahead: 0, behind: 0 }, entries: [] };
  };
  const DiffDrawer = createCockpitDiffDrawer({ React: host.React, call, Button, Problem: () => null });
  host.render(DiffDrawer, { t: AUTOMATION_TEXT.en, workspaceId: 'ws-1', initialDiff: null });
  await new Promise(r => setTimeout(r, 10));
  let tree = host.rerender();

  // Suggest commit fills commit input
  await byTestId(tree, 'cockpit-suggest-commit').props.onClick();
  tree = host.rerender();
  assert.equal(byTestId(tree, 'cockpit-commit-input').props.value, 'fix(app): update a');

  // Pull button shown when behind > 0
  assert.ok(byTestId(tree, 'cockpit-pull-btn'));
  await byTestId(tree, 'cockpit-pull-btn').props.onClick();
  assert.ok(rpcCalls.some(([m]) => m === 'git.pull'));

  // Branch toggle fetches branches
  byTestId(tree, 'cockpit-branch-toggle').props.onClick();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(rpcCalls.some(([m]) => m === 'git.branches'));
  host.cleanupAll();
});

test('v1.7 Live Step Pill, Embedded Preview Viewports, Cmd+K Upgrade, EN/ZH parity & 5-asset ESM bundle', async () => {
  // 1. collectSessionRuns extracts latest_step from journal for running runs
  const liveRun = { run_id: 'r1', session_id: 's1', backend: 'codex', state: 'running', last_seq: 4 };
  const fakeLineage = {
    journal: {
      hasTables: () => true,
      listHistory: () => [],
      replayEvents: () => ({ events: [{ seq: 3, kind: 'tool_call', data: { name: 'bash', command: 'npm test', status: 'running' } }] }),
    },
    decorateRun: r => r, decorateRuns: l => l,
  };
  const { activeRun } = collectSessionRuns('owner', 's1', { list: () => [liveRun], activeForSession: () => liveRun }, fakeLineage);
  assert.equal(activeRun.latest_step?.name, 'bash');
  assert.equal(activeRun.latest_step?.summary, 'npm test');

  const stripHost = makeMiniReact();
  const Button = p => stripHost.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label);
  const LiveStrip = createCockpitLiveRunStrip({ React: stripHost.React, call: async () => ({}), Button });
  const stripTree = stripHost.render(LiveStrip, { t: AUTOMATION_TEXT.en, activeRun, sessionRuns: [activeRun] });
  assert.ok(byTestId(stripTree, 'cockpit-live-step'), 'Live Strip must render live tool step badge');
  stripHost.cleanupAll();

  // 2. PreviewDrawer Embed toggle + Mobile viewport resize
  const pvHost = makeMiniReact();
  const PvButton = p => pvHost.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label);
  const Preview = createPreviewDrawer({
    React: pvHost.React, Button: PvButton, Problem: () => null,
    call: async m => (m === 'preview.list' ? [{ preview_id: 'pv-1', target_port: 5173, mode: 'isolated_domain', url: 'https://pv.local/' }] : {}),
  });
  pvHost.render(Preview, { t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1' }, onClose: () => {} });
  await new Promise(r => setTimeout(r, 10));
  let pvTree = pvHost.rerender();
  byTestId(pvTree, 'preview-embed-toggle').props.onClick();
  pvTree = pvHost.rerender();
  assert.equal(byTestId(pvTree, 'preview-embed-frame').props.style.width, '100%');
  byTestId(pvTree, 'preview-vp-mobile').props.onClick();
  pvTree = pvHost.rerender();
  assert.equal(byTestId(pvTree, 'preview-embed-frame').props.style.width, '390px');
  pvHost.cleanupAll();

  // 3. Cmd+K palette includes Code Agents & cross-restart historyRuns
  const cmds = buildPaletteCommands({
    data: { runs: [], historyRuns: [{ run_id: 'r-hist', backend: 'claude-code', state: 'completed', session_id: 's-old', environment_id: 'ws-1' }] },
    isZh: false, handlers: { openTab: () => {} },
  });
  assert.ok(cmds.some(c => c.id === 'nav-agents'));
  assert.ok(cmds.some(c => c.id === 'run:r-hist'));

  // 4. EN/ZH parity & 5-asset ESM syntax check
  assert.deepEqual(Object.keys(AUTOMATION_TEXT.en).sort(), Object.keys(AUTOMATION_TEXT.zh).sort());
  const handlers = new Map();
  installClientAssets({
    webServer: { register({ path, handler }) { handlers.set(path, handler); return () => {}; } },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  const tmpDir = mkdtempSync(join(tmpdir(), 'as-v17-bundle-'));
  try {
    for (const name of ['workspaces-tab.mjs', 'hosts-tab.mjs', 'profiles-tab.mjs', 'i18n.mjs', 'styles.css']) {
      let body = '';
      handlers.get(`/agent-studio-assets/${name}`)({ method: 'GET', url: `/agent-studio-assets/${name}`, headers: {} }, {
        statusCode: 0, setHeader() {}, end(b) { body = String(b ?? ''); },
      });
      if (name.endsWith('.mjs')) {
        const f = join(tmpDir, name);
        writeFileSync(f, body);
        await execFileAsync(process.execPath, ['--check', f]);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.7.1 Native Right Sidebar Workbench: chat dock links open sidebarRight with ZERO inline drawer bloat', async () => {
  const registeredDefs = [];
  const registeredSlots = new Map();
  const openedTabs = [];
  const fakeSidebarRight = {
    mounted: { getSnapshot: () => 'sess-wb-1' },
    openTab: (kind, opts) => { openedTabs.push({ kind, opts }); },
  };
  const fakeSidebarRightTabs = {
    register: def => { registeredDefs.push(def); return () => {}; },
  };
  const fakeSlots = {
    inject: (_name, fn) => fn(),
    register: (meta, comp) => { registeredSlots.set(`${meta.name}:${meta.key}`, comp); return () => {}; },
  };
  const wbHost = makeMiniReact();
  const richSnap = {
    host_id: 'h1',
    workspace: { workspace_id: 'ws-1', dsh_workspace_id: 'dsh-ws-1', host_id: 'h1', kind: 'host', name: 'demo' },
    diff_summary: { additions: 5, deletions: 1, total_files: 1, files: [{ path: 'README.md', additions: 5, deletions: 1 }] },
    pr_binding: { pr_number: 275, state: 'open', ci_state: 'passed', url: 'https://github.com/org/repo/pull/275' },
    previews: [],
    session_runs: [],
    active_run: null,
  };
  const call = async m => {
    if (m === 'session.environment.status') return { name: 'demo', host: 'rb-arm64', kind: 'host', connected: true };
    if (m === 'session.cockpit.status') return richSnap;
    if (m === 'git.status') return { repository: true, branch: { name: 'main', ahead: 0, behind: 0 }, entries: [{ path: 'README.md', kind: 'modified', staged: false, unstaged: true }] };
    if (m === 'git.checkpoint.list') return { checkpoints: [] };
    if (m === 'pr.list') return [richSnap.pr_binding];
    if (m === 'pr.events') return { events: [] };
    if (m === 'preview.list') return [];
    return {};
  };

  const dispose = installSidebarWorkbench({
    slots: fakeSlots, sidebarRight: fakeSidebarRight, sidebarRightTabs: fakeSidebarRightTabs,
    React: wbHost.React, call, isZh: () => false, readTimeoutMs: 2000,
    useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
    openRunsPanel: () => {}, getUiWorkspace: () => null,
  });

  try {
    assert.equal(hasSidebarWorkbench(), true);
    assert.equal(registeredDefs.length, 1);
    assert.equal(registeredDefs[0].id, WB_TAB_ID);
    assert.equal(registeredDefs[0].kind, WB_TAB_KIND);
    const BodyComp = registeredSlots.get(`sidebar.right.pane.tab:${WB_TAB_ID}`);
    const TitleComp = registeredSlots.get(`sidebar.right.pane.tab.title:${WB_TAB_ID}`);
    assert.ok(BodyComp && TitleComp, 'must register both sidebar body and live title slots');

    // Mount slim chat dock and click Git / PR / Preview links -> must route to sidebarRight & render ZERO inline drawers!
    const dockHost = makeMiniReact();
    const Dock = createSessionCockpit({
      React: dockHost.React, call, isZh: () => false, readTimeoutMs: 2000, pollMs: 60_000,
      getUiWorkspace: () => null, selectDshModel: () => {}, openAgentsTab: () => {},
      useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }), openRunsPanel: () => {},
    });
    const origDoc = globalThis.document;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    try {
      dockHost.render(Dock, { sessionId: 'sess-wb-1' });
      await new Promise(r => setTimeout(r, 20));
      let dockTree = dockHost.rerender();
      byTestId(dockTree, 'cockpit-diff-toggle').props.onClick();
      byTestId(dockTree, 'cockpit-pr-toggle').props.onClick();
      byTestId(dockTree, 'cockpit-preview-toggle').props.onClick();
      dockTree = dockHost.rerender();
      assert.deepEqual(openedTabs.map(x => [x.kind, x.opts?.params?.section]), [
        [WB_TAB_KIND, 'diff'], [WB_TAB_KIND, 'pr'], [WB_TAB_KIND, 'preview'],
      ]);
      assert.equal(byTestId(dockTree, 'cockpit-diff-drawer'), null, 'chat dock must NOT mount inline diff drawer when sidebarRight exists');
      assert.equal(byTestId(dockTree, 'cockpit-pr-drawer'), null, 'chat dock must NOT mount inline PR drawer when sidebarRight exists');
      assert.equal(byTestId(dockTree, 'preview-drawer'), null, 'chat dock must NOT mount inline preview drawer when sidebarRight exists');
    } finally {
      dockHost.cleanupAll();
      globalThis.document = origDoc;
    }

    // Mount WorkbenchBody inside Right Sidebar -> switches cleanly between PR and Git!
    wbHost.render(BodyComp, {
      sessionId: 'sess-wb-1',
      useTabInfo: () => ({ tab: { navigation: { params: { section: 'pr' }, revision: 1 }, actions: { close: () => {} } } }),
    });
    await new Promise(r => setTimeout(r, 20));
    let wbTree = wbHost.rerender();
    const wbRoot = byTestId(wbTree, 'studio-sidebar-workbench');
    assert.equal(wbRoot?.props?.['data-section'], 'pr');
    const secNode = findAll(wbTree, n => typeof n.type === 'function' && n.props?.section === 'pr')[0];
    assert.ok(secNode, 'Right Sidebar Workbench must render WorkbenchSectionView for section=pr');
    assert.equal(secNode.type(secNode.props)?.type?.name, 'CockpitPrDrawer');
    byTestId(wbTree, 'wb-tab-diff').props.onClick();
    await new Promise(r => setTimeout(r, 15));
    wbTree = wbHost.rerender();
    assert.equal(byTestId(wbTree, 'studio-sidebar-workbench')?.props?.['data-section'], 'diff');
    const diffSec = findAll(wbTree, n => typeof n.type === 'function' && n.props?.section === 'diff')[0];
    assert.equal(diffSec?.type(diffSec.props)?.type?.name, 'CockpitDiffDrawer');
    wbHost.cleanupAll();
  } finally {
    dispose();
    assert.equal(hasSidebarWorkbench(), false);
  }
});
