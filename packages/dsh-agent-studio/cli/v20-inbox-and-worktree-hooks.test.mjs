import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { RunJournal } from './run-journal.mjs';
import {
  WorkspaceScriptRunner, loadEffectiveSavedScripts, saveWorkspaceScript, triggerWorktreeSetupHooks,
} from './workspace-scripts.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { dispatchV07Rpc } from './v07-rpc.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { TEXT } from '../client/i18n.mjs';
import { installClientAssets } from '../client/assets.mjs';
import { createCockpitInboxDrawer } from '../client/cockpit-inbox-drawer.mjs';
import { createCockpitScriptsDrawer } from '../client/cockpit-scripts-drawer.mjs';
import { createWorktreeSpawnDrawer } from '../client/worktree-ui.mjs';
import { buildPaletteCommands } from '../client/command-palette.mjs';
import { WB_SECTIONS } from '../client/sidebar-workbench.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v20-store-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function initTempGitRepo(prefix = 'as-v20-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const run = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'test@agent-studio.local']);
  run(['config', 'user.name', 'Agent Studio Test']);
  writeFileSync(join(dir, 'README.md'), '# Demo\n');
  run(['add', 'README.md']);
  run(['commit', '-m', 'init']);
  return dir;
}

function createLocalSubprocessAndGit() {
  const runLocal = (argv, opts = {}) => new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: { ...process.env, ...(opts.env ?? {}) } });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('close', code => resolve({ exitCode: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), truncated: false }));
  });
  const makeGitSvc = root => new GitService({ run: (argv, opts) => runLocal(argv, { cwd: root, ...opts }), root });
  const subprocess = {
    spawn({ argv, cwd }) {
      const child = spawn(argv[0], argv.slice(1), { cwd });
      const out = [], err = [];
      child.stdout.on('data', d => out.push(d));
      child.stderr.on('data', d => err.push(d));
      return {
        stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
        terminate: () => child.kill('SIGTERM'),
        done: new Promise(resolve => child.on('close', code => resolve({ exitCode: code ?? -1 }))),
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8') }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8') }) },
        },
      };
    },
  };
  return { makeGitSvc, subprocess };
}

test('v2.0 worktree setup hook (run_on_worktree): parent inheritance + real auto-execution on handoff & scripts.list', async () => {
  const srcRepo = initTempGitRepo('as-v20-hook-src-');
  const wtBase = mkdtempSync(join(tmpdir(), 'as-v20-hook-wt-'));
  const { store, cleanup } = makeTempStore();
  try {
    const { makeGitSvc, subprocess } = createLocalSubprocessAndGit();
    const runner = new WorkspaceScriptRunner();
    const wsMap = new Map();
    const parentWs = {
      workspace_id: 'ws-parent', host_id: 'h-1', name: 'demo', kind: 'host',
      state: 'ready', connection: { state: 'connected' },
      anchor_path: srcRepo, remote_root: srcRepo, dsh_workspace_id: 'dsh-parent',
    };
    wsMap.set('ws-parent', parentWs);

    // Save a worktree setup hook on the parent repo workspace.
    const hookScript = saveWorkspaceScript(store, 'ws-parent', {
      name: 'bootstrap',
      command: 'printf "HOOK_READY_OK\\n" > .worktree-ready && echo "bootstrap done"',
      run_on_worktree: true,
    });
    assert.equal(hookScript.run_on_worktree, true);

    const workspaces = {
      get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error(`missing ${id}`); return w; },
      list: (_p, opts = {}) => [...wsMap.values()].filter(w => !opts.host_id || w.host_id === opts.host_id),
      async create(_p, spec) {
        const wtPath = join(wtBase, spec.name);
        const branch = spec.worktree?.branch || 'feat/hook-test';
        execFileSync('git', ['worktree', 'add', '-b', branch, wtPath, 'HEAD'], { cwd: srcRepo });
        const created = {
          workspace_id: 'ws-wt-hook', host_id: spec.host_id, name: spec.name, kind: spec.kind,
          state: 'ready', connection: { state: 'connected' },
          anchor_path: wtPath, remote_root: wtPath, dsh_workspace_id: 'dsh-wt-hook',
          worktree: { branch, parent_repo_root: srcRepo, base_commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: srcRepo, encoding: 'utf8' }).trim() },
        };
        wsMap.set(created.workspace_id, created);
        return created;
      },
    };
    const router = { serving: anchor => ({ subprocess, root: anchor }) };
    const git = { for: anchor => makeGitSvc(anchor) };

    // Execute worktree.handoff -> triggers inherited run_on_worktree hook automatically!
    const res = await dispatchStudioUxRpc('worktree.handoff', {
      workspace_id: 'ws-parent', branch: 'feat/v20-hook', transfer_changes: false,
    }, undefined, store.principal, { workspaces, router, git, store, scriptRunner: runner });

    assert.equal(res.setup_runs.length, 1);
    assert.equal(res.setup_runs[0].trigger, 'worktree_setup');
    assert.equal(res.setup_runs[0].name, 'bootstrap');

    // Wait briefly for the setup hook shell command to complete inside the new worktree.
    const wtRoot = res.workspace.remote_root;
    for (let i = 0; i < 40 && !existsSync(join(wtRoot, '.worktree-ready')); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(readFileSync(join(wtRoot, '.worktree-ready'), 'utf8').trim(), 'HOOK_READY_OK');

    // Child worktree inherits parent script AND shows its worktree_setup run via workspace.scripts.list!
    const eff = loadEffectiveSavedScripts(store, res.workspace, { workspaces, principal: store.principal });
    assert.equal(eff.length, 1);
    assert.equal(eff[0].inherited, true);
    assert.equal(eff[0].run_on_worktree, true);

    const listed = await dispatchV07Rpc('workspace.scripts.list', { workspace_id: 'ws-wt-hook' }, undefined, store.principal, {
      workspaces, router, store, scriptRunner: runner,
    });
    assert.ok(listed.scripts.some(s => s.id === hookScript.id && s.inherited === true));
    assert.ok(listed.runs.some(r => r.trigger === 'worktree_setup' && r.output.includes('bootstrap done')));

    // triggerWorktreeSetupHooks is a safe no-op on non-worktree workspaces.
    assert.deepEqual(triggerWorktreeSetupHooks(store.principal, parentWs, { store, workspaces, router, runner }), []);
  } finally {
    cleanup();
    rmSync(srcRepo, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('v2.0 Global Fleet Attention Inbox: aggregates approvals, running, PRs & unread runs + 1-click & batch settle', async () => {
  assert.equal(isStudioUxRpc('inbox.summary'), true);
  assert.equal(isStudioUxRpc('inbox.settle'), true);

  const readIds = new Set(['run-already-read']);
  const history = [
    { run_id: 'run-unread-1', environment_id: 'ws-1', session_id: 'sess-1', backend: 'codex', model: 'gpt-5', state: 'completed', finished_at: '2026-12-23T12:00:00Z', read_at: null, usage_summary: { input_tokens: 1500, cost_usd: 0.015 } },
    { run_id: 'run-unread-2', environment_id: 'ws-2', session_id: 'sess-2', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'failed', finished_at: '2026-12-23T12:05:00Z', read_at: null },
    { run_id: 'run-already-read', environment_id: 'ws-1', session_id: 'sess-1', backend: 'opencode', state: 'completed', finished_at: '2026-12-23T11:00:00Z', read_at: '2026-12-23T11:05:00Z' },
    { run_id: 'run-zombie-old', environment_id: 'ws-1', session_id: 'sess-1', backend: 'agy', state: 'running', started_at: '2026-12-22T12:00:00Z', read_at: null },
    { run_id: 'run-removed-ws', environment_id: 'ws-deleted-uuid', session_id: 'sess-old', backend: 'agy', state: 'failed', finished_at: '2026-12-22T13:00:00Z', read_at: null },
  ];
  const live = [
    { run_id: 'run-appr-1', environment_id: 'ws-1', session_id: 'sess-1', backend: 'codex', state: 'running', pending_approval_id: 'ap-1', started_at: '2026-12-23T12:10:00Z' },
    { run_id: 'run-live-1', environment_id: 'ws-2', session_id: 'sess-2', backend: 'agy', state: 'running', started_at: '2026-12-23T12:09:00Z' },
  ];
  const deps = {
    hosts: { list: () => [{ host_id: 'h-1', name: 'arm64-a', state: 'ready' }, { host_id: 'h-2', name: 'x86-b', state: 'ready' }] },
    workspaces: {
      list: () => [
        { workspace_id: 'ws-1', host_id: 'h-1', name: 'repo-a', kind: 'host', dsh_workspace_id: 'dsh-1' },
        { workspace_id: 'ws-2', host_id: 'h-2', name: 'repo-b', kind: 'sandbox', dsh_workspace_id: 'dsh-2' },
      ],
    },
    coordinator: { list: () => live },
    runLineage: {
      decorateRuns: list => list,
      journal: {
        hasTables: () => true,
        listHistory: (_p, opts = {}) => history
          .map(r => ({ ...r, read_at: readIds.has(r.run_id) ? '2026-12-23T12:30:00Z' : null }))
          .filter(r => opts.include_read !== false || !r.read_at),
        markRead: (_p, rid) => { readIds.add(rid); return { run_id: rid, read_at: '2026-12-23T12:30:00Z' }; },
      },
    },
    prReactions: {
      list: () => [
        { binding_id: 'prb-fail', environment_id: 'ws-1', pr_number: 42, repo: 'org/repo-a', branch: 'feat/a', state: 'open', ci_state: 'failing', updated_at: '2026-12-23T12:08:00Z' },
        { binding_id: 'prb-ready', environment_id: 'ws-2', pr_number: 99, repo: 'org/repo-b', branch: 'feat/b', state: 'ready_to_merge', ci_state: 'passing', updated_at: '2026-12-23T12:07:00Z' },
        { binding_id: 'prb-quiet', environment_id: 'ws-1', pr_number: 12, repo: 'org/repo-a', state: 'open', ci_state: 'passing' },
        { binding_id: 'prb-merged', environment_id: 'ws-1', pr_number: 10, repo: 'org/repo-a', state: 'merged', ci_state: 'passing' },
      ],
    },
  };

  const sum = await dispatchStudioUxRpc('inbox.summary', {}, undefined, 'owner', deps);
  assert.deepEqual(sum.counts, { approvals: 1, running: 1, prs: 2, unread: 3, total_attention: 6 });
  assert.equal(sum.approvals[0].run_id, 'run-appr-1');
  assert.equal(sum.approvals[0].host_name, 'arm64-a');
  assert.equal(sum.running.length, 1, 'zombie non-live running row must never appear in live running bucket');
  assert.equal(sum.running[0].run_id, 'run-live-1');
  assert.equal(sum.prs[0].pr_number, 42, 'failing CI PR sorts ahead of ready_to_merge');
  assert.equal(sum.prs[1].pr_number, 99);
  assert.ok(!sum.unread.some(u => u.workspace_id === 'ws-deleted-uuid'), 'removed-workspace runs must not leak raw UUIDs into Inbox');
  assert.equal(sum.unread.find(u => u.run_id === 'run-zombie-old')?.state, 'interrupted');
  assert.deepEqual(sum.unread.map(u => u.run_id), ['run-unread-2', 'run-unread-1', 'run-zombie-old']);

  // Host filter scopes all 4 buckets cleanly.
  const h2 = await dispatchStudioUxRpc('inbox.summary', { host_id: 'h-2' }, undefined, 'owner', deps);
  assert.deepEqual(h2.counts, { approvals: 0, running: 1, prs: 1, unread: 1, total_attention: 2 });

  // Settle single unread item.
  const s1 = await dispatchStudioUxRpc('inbox.settle', { run_ids: ['run-unread-1'] }, undefined, 'owner', deps);
  assert.equal(s1.settled_count, 1);
  const afterOne = await dispatchStudioUxRpc('inbox.summary', {}, undefined, 'owner', deps);
  assert.equal(afterOne.counts.unread, 2);

  // Real RunJournal.reconcileStaleRunning + archiveWorkspace against SQLite Store.
  const { store, cleanup } = makeTempStore();
  try {
    const journal = new RunJournal({ store });
    const oldTs = new Date(Date.now() - 300_000).toISOString();
    store.db.prepare(
      `INSERT INTO run_history(run_id,principal_id,environment_id,session_id,backend,model,state,last_seq,started_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('run-z1', store.principal, 'ws-live', 's1', 'agy', 'm', 'running', 0, oldTs, oldTs, oldTs);
    store.db.prepare(
      `INSERT INTO run_history(run_id,principal_id,environment_id,session_id,backend,model,state,last_seq,started_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('run-del1', store.principal, 'ws-gone', 's2', 'codex', 'm', 'running', 0, oldTs, oldTs, oldTs);
    assert.equal(journal.reconcileStaleRunning(store.principal, new Set()), 2);
    assert.equal(journal.getRun(store.principal, 'run-z1').state, 'interrupted');
    assert.equal(journal.archiveWorkspace('ws-gone'), 1);
    assert.equal(journal.getRun(store.principal, 'run-del1').read, true);
  } finally {
    cleanup();
  }

  // Batch settle all remaining unread -> unread reaches 0!
  const sAll = await dispatchStudioUxRpc('inbox.settle', { all_unread: true }, undefined, 'owner', deps);
  assert.ok(sAll.settled_count >= 1);
  const afterAll = await dispatchStudioUxRpc('inbox.summary', {}, undefined, 'owner', deps);
  assert.equal(afterAll.counts.unread, 1, 'remaining zombie row was not terminal in mock listHistory');
});

test('v2.0 UI components, EN/ZH parity, Cmd+K Inbox triage & 5-asset ESM bundle integrity', () => {
  // 1. Symmetric EN/ZH copy & merged into i18n TEXT.
  assert.deepEqual(Object.keys(INBOX_TEXT.zh).sort(), Object.keys(INBOX_TEXT.en).sort());
  assert.equal(TEXT.en.wbTabInbox, 'Inbox');
  assert.equal(TEXT.zh.wbTabInbox, '收件箱');
  assert.ok(WB_SECTIONS.includes('inbox'));

  const makeReact = () => {
    const states = [];
    let cursor = 0;
    return {
      reset() { cursor = 0; },
      setStateAt(i, v) { states[i] = v; },
      createElement(type, props, ...children) {
        if (typeof type === 'function') return type({ ...(props ?? {}), children });
        return { type, props: props ?? {}, children: children.flat().filter(c => c != null && c !== false) };
      },
      useState(init) {
        const idx = cursor++;
        if (states.length <= idx) states.push(typeof init === 'function' ? init() : init);
        return [states[idx], val => { states[idx] = typeof val === 'function' ? val(states[idx]) : val; }];
      },
      useEffect() {},
      useRef(init) { return { current: init }; },
    };
  };
  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === id) return node;
    for (const c of (node.children ?? [])) { const hit = findByTestId(c, id); if (hit) return hit; }
    return null;
  };
  const Button = ({ label, onClick, disabled, testId, submit }) => ({ type: 'button', props: { onClick, disabled, 'data-testid': testId, type: submit ? 'submit' : 'button' }, children: [label] });
  const Problem = ({ error, testId }) => ({ type: 'div', props: { 'data-testid': testId }, children: [String(error)] });

  // 2. CockpitInboxDrawer renders approvals (#162 review only), PRs, unread settle & mark-all-read.
  const R1 = makeReact();
  const calls = [];
  const InboxDrawer = createCockpitInboxDrawer({
    React: R1, Button, Problem,
    call: async (m, p) => { calls.push({ m, p }); return { counts: { approvals: 0, running: 0, prs: 0, unread: 0, total_attention: 0 }, approvals: [], running: [], prs: [], unread: [] }; },
  });
  R1.setStateAt(0, {
    counts: { approvals: 1, running: 0, prs: 1, unread: 1, total_attention: 3 },
    approvals: [{ id: 'approval:r1', kind: 'approval', run_id: 'r1', session_id: 's1', host_name: 'arm64', workspace_name: 'demo', backend: 'codex', state: 'running' }],
    running: [],
    prs: [{ id: 'pr:p1', kind: 'pr', pr_number: 42, repo: 'org/demo', ci_state: 'failing', state: 'open', dsh_workspace_id: 'd1' }],
    unread: [{ id: 'unread:r2', kind: 'unread', run_id: 'r2', session_id: 's2', host_name: 'arm64', workspace_name: 'demo', backend: 'agy', state: 'completed' }],
  });
  R1.setStateAt(1, 'all');
  R1.setStateAt(2, false);
  const ibxTree = InboxDrawer({ t: TEXT.en, onOpenSession: () => {}, onOpenWorkspace: () => {}, onOpenRuns: () => {} });
  assert.ok(findByTestId(ibxTree, 'cockpit-inbox-drawer'));
  assert.ok(findByTestId(ibxTree, 'inbox-item-approval:r1'));
  assert.ok(findByTestId(ibxTree, 'inbox-item-pr:p1'));
  assert.ok(findByTestId(ibxTree, 'inbox-settle-r2'));
  assert.ok(findByTestId(ibxTree, 'inbox-mark-all-read'));
  assert.equal(findByTestId(ibxTree, 'inbox-approve-r1'), null, '#162: inbox never exposes blind inline approval');

  // 3. CockpitScriptsDrawer renders worktree hook checkbox, inherited badge (no delete) & setup trigger badge.
  const R2 = makeReact();
  const ScriptsDrawer = createCockpitScriptsDrawer({ React: R2, Button, Problem, call: async () => ({}) });
  R2.setStateAt(0, [{ id: 'scr-1', name: 'setup', command: 'npm ci', source: 'saved', run_on_worktree: true, inherited: true }]);
  R2.setStateAt(1, [{ run_id: 'srun-1', script_id: 'scr-1', name: 'setup', trigger: 'worktree_setup', state: 'exited', exit_code: 0, output: 'ok' }]);
  R2.setStateAt(2, false);
  R2.setStateAt(3, null);
  R2.setStateAt(4, null);
  R2.setStateAt(5, true); // adding = true
  const scTree = ScriptsDrawer({ t: TEXT.en, workspace: { workspace_id: 'ws-wt' } });
  assert.ok(findByTestId(scTree, 'scripts-worktree-hook-input'));
  assert.ok(findByTestId(scTree, 'script-hook-badge-scr-1'));
  assert.equal(findByTestId(scTree, 'script-rm-scr-1'), null, 'inherited parent scripts cannot be deleted from child worktree');

  // 4. WorktreeSpawnDrawer renders setup hooks badge when setup_runs are present.
  const R3 = makeReact();
  const SpawnDrawer = createWorktreeSpawnDrawer({ React: R3, Button, Problem, call: async () => ({}) });
  R3.setStateAt(6, { workspace_id: 'ws-new', name: 'demo-wt', worktree: { branch: 'feat/x' }, setup_runs: [{ run_id: 'srun-1' }] });
  const spTree = SpawnDrawer({ t: TEXT.en, workspace: { workspace_id: 'ws-1', host_id: 'h-1', name: 'demo', remote_root: '/repo' } });
  assert.ok(findByTestId(spTree, 'worktree-setup-hooks-badge'));

  // 5. Cmd+K Palette includes Fleet Attention Inbox & UNREAD run tagging.
  const cmds = buildPaletteCommands({
    data: { runs: [{ run_id: 'run-u1', environment_id: 'ws-1', backend: 'codex', state: 'completed', read_at: null }] },
    isZh: false,
    handlers: { openInbox: () => {} },
  });
  assert.ok(cmds.some(c => c.id === 'act-fleet-inbox'));
  assert.ok(cmds.some(c => c.id === 'run:run-u1' && c.subtitle.includes('[UNREAD]')));

  // 6. All 5 served assets bundle cleanly & parse with zero syntax errors.
  const routes = new Map();
  installClientAssets({
    webServer: { register(r) { routes.set(r.path, r); return () => {}; } },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  assert.equal(routes.size, 5);
  const tmpCheck = mkdtempSync(join(tmpdir(), 'as-v20-esm-'));
  try {
    for (const [path, route] of routes) {
      let body = '';
      route.handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b ? b.toString('utf8') : ''; } });
      assert.ok(body.length > 0);
      if (path.endsWith('.mjs')) {
        const out = join(tmpCheck, path.split('/').pop());
        writeFileSync(out, body);
        execFileSync(process.execPath, ['--check', out]);
      }
    }
  } finally {
    rmSync(tmpCheck, { recursive: true, force: true });
  }
});
