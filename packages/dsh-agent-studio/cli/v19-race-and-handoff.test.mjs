import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { buildPriorContextPreamble, prepareTurnPrompt } from './dsh-llm-bridge-attachments.mjs';
import {
  consumeSessionForkCarry, consumeWorkspaceHandoff, handoffToWorktree, markSessionForkCarry, saveWorkspaceHandoff,
} from './worktree-handoff.mjs';
import { dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { listWorkspaceCheckpoints } from '../git/checkpoint-ops.mjs';
import { AUTOMATION_TEXT } from '../client/automation-text.mjs';
import { installClientAssets } from '../client/assets.mjs';
import { createCockpitRaceDrawer } from '../client/cockpit-race-drawer.mjs';
import { createWorktreeSpawnDrawer } from '../client/worktree-ui.mjs';
import { createSessionCockpit } from '../client/session-cockpit.mjs';
import { WB_SECTIONS } from '../client/sidebar-workbench.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v19-store-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function initTempGitRepo(prefix = 'as-v19-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const run = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'test@agent-studio.local']);
  run(['config', 'user.name', 'Agent Studio Test']);
  writeFileSync(join(dir, 'README.md'), '# Demo\nline-1\n');
  run(['add', 'README.md']);
  run(['commit', '-m', 'init']);
  return dir;
}

function createLocalGitAndSubprocess() {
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
        stdin: child.stdin,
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

test('v1.9 context-preserving cross-backend switch & forked session preamble (with strict retry idempotency)', async () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect auth middleware' }] },
    { role: 'assistant', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'Found token check in auth.mjs.' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Now add rate limiting' }] },
  ];

  // Same backend without fork -> verbatim prompt (empty preamble).
  assert.equal(buildPriorContextPreamble(messages, 2, { currentProvider: 'deepseek', force: false }), '');
  // Cross-backend (deepseek -> studio:codex) -> injects bounded <prior_conversation_context>.
  const cross = buildPriorContextPreamble(messages, 2, { currentProvider: 'studio:codex', force: false });
  assert.match(cross, /<prior_conversation_context>/);
  assert.match(cross, /Inspect auth middleware/);
  assert.match(cross, /Found token check in auth\.mjs/);
  // Same backend WITH explicit fork -> injects <prior_conversation_context>.
  const forced = buildPriorContextPreamble(messages, 2, { currentProvider: 'deepseek', force: true });
  assert.match(forced, /<prior_conversation_context>/);

  // Full DshLlmBridgeAdapter integration: one-shot handoff + cross-backend preamble + native cursor suppresses on turn 2.
  const { store, cleanup: cleanupStore } = makeTempStore();
  try {
    saveWorkspaceHandoff(store, 'ws-1', 'Handed off from main with 2 files.');
    markSessionForkCarry(store, 'sess-1');
    const dispatched = [];
    const adapter = new DshLlmBridgeAdapter({
      principal: store.principal,
      modelsForBackend: () => [{ id: 'gpt-5' }],
      resolveSessionEnv: () => ({
        environment_id: 'ws-1',
        consumeHandoff: () => consumeWorkspaceHandoff(store, 'ws-1'),
        consumeForkCarry: () => consumeSessionForkCarry(store, 'sess-1'),
      }),
      coordinator: {
        store,
        async dispatchAgentRun(_p, params) {
          dispatched.push(params);
          return { run_id: `run-${dispatched.length}`, native_session_id: 'nat-codex-1' };
        },
        subscribe: () => () => {},
        get: () => ({ native_session_id: 'nat-codex-1' }),
        controlAgentRun: async () => ({ run: { state: 'completed', exit_code: 0, native_session_id: 'nat-codex-1' }, events: [] }),
      },
    });

    const prepared = await adapter.prepareCall('studio:codex', 'gpt-5');
    for await (const _c of prepared.stream({ messages, sessionId: 'sess-1', turnId: 't-1' })) { /* drain */ }
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0].prompt, /<worktree_handoff_context>[\s\S]*Handed off from main/);
    assert.match(dispatched[0].prompt, /<prior_conversation_context>[\s\S]*Inspect auth middleware/);
    assert.match(dispatched[0].prompt, /Now add rate limiting$/);

    // One-shot flags are now consumed!
    assert.equal(consumeWorkspaceHandoff(store, 'ws-1'), null);
    assert.equal(consumeSessionForkCarry(store, 'sess-1'), false);

    // Turn 2 on same backend resumes native_session_id -> no duplicate preamble!
    const turn2Msgs = [
      ...messages,
      { role: 'assistant', source: { kind: 'model', provider: 'studio:codex', model: 'gpt-5' }, content: [{ type: 'text', text: 'Added limiter.' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Add tests too' }] },
    ];
    for await (const _c of prepared.stream({ messages: turn2Msgs, sessionId: 'sess-1', turnId: 't-2' })) { /* drain */ }
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].native_session_id, 'nat-codex-1');
    assert.equal(dispatched[1].prompt, 'Add tests too');

    // Retry idempotency with prevPending: reuses handoffDigest/forkCarry deterministically.
    const prevPending = { handoffDigest: 'saved-once', forkCarry: true };
    const retried = await prepareTurnPrompt({
      messages, userIndex: 2, images: [], rawPrompt: 'Now add rate limiting',
      currentProvider: 'studio:codex', hasNativeSession: false, prevPending,
      envTarget: { consumeHandoff: () => null, consumeForkCarry: () => false },
    });
    assert.match(retried.prompt, /saved-once/);
    assert.match(retried.prompt, /<prior_conversation_context>/);
  } finally {
    cleanupStore();
  }
});

test('v1.9 worktree.handoff transfers tracked diff + untracked files, auto-checkpoints clean source & persists one-shot context', async () => {
  const srcRepo = initTempGitRepo('as-v19-ho-src-');
  const wtBase = mkdtempSync(join(tmpdir(), 'as-v19-ho-wt-'));
  const { store, cleanup: cleanupStore } = makeTempStore();
  try {
    // Modify tracked file (staged + unstaged) AND create untracked file + ignored attachment dir.
    writeFileSync(join(srcRepo, 'README.md'), '# Demo\nline-1\nstaged-change\n');
    execFileSync('git', ['add', 'README.md'], { cwd: srcRepo });
    writeFileSync(join(srcRepo, 'README.md'), '# Demo\nline-1\nstaged-change\nunstaged-change\n');
    mkdirSync(join(srcRepo, 'src'), { recursive: true });
    writeFileSync(join(srcRepo, 'src/helper.js'), 'export const answer = 42;\n');
    mkdirSync(join(srcRepo, '.agent-studio-attachments'), { recursive: true });
    writeFileSync(join(srcRepo, '.agent-studio-attachments/.gitignore'), '*\n');
    writeFileSync(join(srcRepo, '.agent-studio-attachments/tmp.png'), 'skip-me');

    const { makeGitSvc, subprocess } = createLocalGitAndSubprocess();
    const wsMap = new Map();
    const srcWs = {
      workspace_id: 'ws-src', host_id: 'h-1', name: 'demo', kind: 'host',
      state: 'ready', connection: { state: 'connected' },
      anchor_path: srcRepo, remote_root: srcRepo, dsh_workspace_id: 'dsh-src',
    };
    wsMap.set('ws-src', srcWs);

    const workspaces = {
      get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error(`missing ${id}`); return w; },
      async create(_p, spec) {
        const wtPath = join(wtBase, spec.name);
        const branch = spec.worktree?.branch || 'handoff/test-1';
        execFileSync('git', ['worktree', 'add', '-b', branch, wtPath, 'HEAD'], { cwd: srcRepo });
        const created = {
          workspace_id: 'ws-wt-1', host_id: spec.host_id, name: spec.name, kind: spec.kind,
          state: 'ready', connection: { state: 'connected' },
          anchor_path: wtPath, remote_root: wtPath, dsh_workspace_id: 'dsh-wt-1',
          worktree: { branch, parent_repo_root: srcRepo, base_commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: srcRepo, encoding: 'utf8' }).trim() },
        };
        wsMap.set(created.workspace_id, created);
        return created;
      },
    };
    const router = { serving: anchor => ({ subprocess, root: anchor }) };
    const git = { for: anchor => makeGitSvc(anchor) };

    assert.equal(isStudioUxRpc('worktree.handoff'), true);
    const res = await dispatchStudioUxRpc('worktree.handoff', {
      workspace_id: 'ws-src', branch: 'feat/handoff-test', transfer_changes: true,
      clean_source: true, note: 'Finish unit tests here',
    }, undefined, store.principal, { workspaces, router, git, store });

    assert.equal(res.workspace.workspace_id, 'ws-wt-1');
    assert.equal(res.handoff_saved, true);
    assert.ok(res.checkpoint_backup_id, 'expected undoable backup checkpoint on source');
    assert.deepEqual(res.transferred_files.sort(), ['README.md', 'src/helper.js']);

    // Verify target worktree received BOTH tracked diff and untracked file (and skipped .agent-studio-attachments).
    const wtRoot = res.workspace.remote_root;
    assert.match(readFileSync(join(wtRoot, 'README.md'), 'utf8'), /unstaged-change/);
    assert.equal(readFileSync(join(wtRoot, 'src/helper.js'), 'utf8'), 'export const answer = 42;\n');
    // Verify source repo is completely clean AND has the undoable backup checkpoint.
    const srcStatus = execFileSync('git', ['status', '--porcelain'], { cwd: srcRepo, encoding: 'utf8' }).trim();
    assert.equal(srcStatus, '', 'source workspace should be clean after clean_source handoff');
    const cps = listWorkspaceCheckpoints(store, 'ws-src');
    assert.equal(cps.length, 1);
    assert.equal(cps[0].id, res.checkpoint_backup_id);

    // Verify one-shot handoff digest is persisted & consumed cleanly.
    const digest = consumeWorkspaceHandoff(store, 'ws-wt-1');
    assert.match(digest, /Finish unit tests here/);
    assert.match(digest, /README\.md/);
    assert.equal(consumeWorkspaceHandoff(store, 'ws-wt-1'), null);
  } finally {
    cleanupStore();
    rmSync(srcRepo, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('v1.9 parallel race lifecycle: start -> list -> diff -> adopt (requires confirm + auto-checkpoint + cleans losers) -> cleanup', async () => {
  const srcRepo = initTempGitRepo('as-v19-race-src-');
  const wtBase = mkdtempSync(join(tmpdir(), 'as-v19-race-wt-'));
  const { store, cleanup: cleanupStore } = makeTempStore();
  try {
    const { makeGitSvc, subprocess } = createLocalGitAndSubprocess();
    const wsMap = new Map();
    const removedWs = [];
    const interruptedRuns = [];
    const liveRuns = [];
    let wtSeq = 0;

    wsMap.set('ws-src', {
      workspace_id: 'ws-src', host_id: 'h-1', name: 'demo', kind: 'host',
      state: 'ready', connection: { state: 'connected' },
      anchor_path: srcRepo, remote_root: srcRepo, dsh_workspace_id: 'dsh-src',
    });

    const workspaces = {
      get: (_p, id) => { const w = wsMap.get(id); if (!w) throw Object.assign(new Error('missing'), { code: 'workspace-not-found' }); return w; },
      anyLiveRow: (_p, id) => wsMap.get(id),
      async create(_p, spec) {
        wtSeq += 1;
        const wid = `ws-race-${wtSeq}`;
        const wtPath = join(wtBase, `${spec.name}-${wtSeq}`);
        execFileSync('git', ['worktree', 'add', '-b', spec.worktree.branch, wtPath, 'HEAD'], { cwd: srcRepo });
        const created = {
          workspace_id: wid, host_id: spec.host_id, name: spec.name, kind: spec.kind,
          state: 'ready', connection: { state: 'connected' },
          anchor_path: wtPath, remote_root: wtPath, dsh_workspace_id: `dsh-${wid}`,
          worktree: { branch: spec.worktree.branch, parent_repo_root: srcRepo, base_commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: srcRepo, encoding: 'utf8' }).trim() },
        };
        wsMap.set(wid, created);
        return created;
      },
      async remove(_p, id) {
        const w = wsMap.get(id);
        removedWs.push(id);
        wsMap.delete(id);
        if (w) execFileSync('git', ['worktree', 'remove', '--force', w.remote_root], { cwd: srcRepo });
      },
    };
    const coordinator = {
      async dispatchAgentRun(_p, req) {
        const runId = `run-${liveRuns.length + 1}`;
        const run = {
          run_id: runId, environment_id: req.environment_id, session_id: req.session_id,
          backend: req.backend, model: req.model ?? '', state: 'completed', exit_code: 0,
          usage_summary: { input_tokens: 1200, output_tokens: 450, cost_usd: 0.012 },
          started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
        };
        liveRuns.push(run);
        // Simulate candidate edits inside its isolated worktree!
        const w = wsMap.get(req.environment_id);
        writeFileSync(join(w.remote_root, 'README.md'), `# Demo\nimplemented by ${req.backend}\n`);
        writeFileSync(join(w.remote_root, `${req.backend}.txt`), `winner=${req.backend}\n`);
        return run;
      },
      list: () => liveRuns,
      async controlAgentRun(_p, req) {
        interruptedRuns.push(req);
        return { run: { run_id: req.run_id, state: 'interrupted' }, interrupted: true };
      },
    };
    const deps = {
      workspaces, coordinator, store,
      router: { serving: anchor => ({ subprocess, root: anchor }) },
      git: { for: anchor => makeGitSvc(anchor), forget: () => {} },
      transfers: { forget: () => {} },
    };

    for (const m of ['race.start', 'race.list', 'race.diff', 'race.adopt', 'race.cleanup']) {
      assert.equal(isStudioUxRpc(m), true, `${m} should be registered`);
    }

    // Reject < 2 candidates.
    await assert.rejects(
      () => dispatchStudioUxRpc('race.start', { workspace_id: 'ws-src', prompt: 'Refactor', candidates: [{ backend: 'codex' }] }, undefined, store.principal, deps),
      { code: 'invalid-input' },
    );

    const started = await dispatchStudioUxRpc('race.start', {
      workspace_id: 'ws-src',
      prompt: 'Add greeting feature',
      candidates: [
        { backend: 'claude-code', model: 'claude-sonnet-4-6', label: 'Claude Sonnet' },
        { backend: 'codex', model: 'gpt-5', label: 'Codex GPT-5' },
      ],
    }, undefined, store.principal, deps);
    assert.equal(started.candidates.length, 2);
    assert.ok(started.candidates.every(c => c.workspace_id && c.run_id && !c.spawn_error));

    const listed = await dispatchStudioUxRpc('race.list', { workspace_id: 'ws-src' }, undefined, store.principal, deps);
    assert.equal(listed.races.length, 1);
    assert.equal(listed.races[0].status, 'completed');
    assert.equal(listed.races[0].candidates[0].usage_summary.cost_usd, 0.012);
    assert.ok(listed.races[0].candidates[0].diff_summary.total_files >= 1);

    const diffRes = await dispatchStudioUxRpc('race.diff', {
      workspace_id: 'ws-src', race_id: started.race_id, candidate_id: 'cand-1',
    }, undefined, store.principal, deps);
    assert.match(diffRes.diff, /implemented by claude-code/);

    // Adopt fails closed without confirm: true.
    await assert.rejects(
      () => dispatchStudioUxRpc('race.adopt', { workspace_id: 'ws-src', race_id: started.race_id, candidate_id: 'cand-1' }, undefined, store.principal, deps),
      { code: 'confirmation-required' },
    );

    // Adopt winner cand-1 with confirm: true + cleanup_losers: true.
    const adopted = await dispatchStudioUxRpc('race.adopt', {
      workspace_id: 'ws-src', race_id: started.race_id, candidate_id: 'cand-1', confirm: true, cleanup_losers: true,
    }, undefined, store.principal, deps);
    assert.equal(adopted.adopted_candidate_id, 'cand-1');
    assert.ok(adopted.backup_checkpoint?.id);
    assert.deepEqual(adopted.cleaned_losers, ['cand-2']);
    assert.equal(interruptedRuns.length, 1);
    assert.equal(interruptedRuns[0].command, 'interrupt', 'must use canonical command: interrupt');
    assert.deepEqual(removedWs, [started.candidates[1].workspace_id]);
    assert.match(readFileSync(join(srcRepo, 'README.md'), 'utf8'), /implemented by claude-code/);
    assert.equal(readFileSync(join(srcRepo, 'claude-code.txt'), 'utf8'), 'winner=claude-code\n');

    // Cleanup removes remaining winner worktree cleanly.
    const cleaned = await dispatchStudioUxRpc('race.cleanup', {
      workspace_id: 'ws-src', race_id: started.race_id,
    }, undefined, store.principal, deps);
    assert.deepEqual(cleaned.removed, ['cand-1']);
  } finally {
    cleanupStore();
    rmSync(srcRepo, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('v1.9 UI components, EN/ZH parity, Workbench race section & 5-asset ESM bundle integrity', async () => {
  // 1. EN/ZH key parity.
  const enKeys = Object.keys(AUTOMATION_TEXT.en).sort();
  const zhKeys = Object.keys(AUTOMATION_TEXT.zh).sort();
  assert.deepEqual(zhKeys, enKeys, 'AUTOMATION_TEXT.en and .zh must have 1:1 key parity');
  assert.ok(WB_SECTIONS.includes('race'), 'Sidebar Workbench must include race section');

  // 2. Static render checks for CockpitRaceDrawer and WorktreeSpawnDrawer Handoff toggle.
  const makeReact = () => {
    const states = [];
    let cursor = 0;
    return {
      reset() { cursor = 0; },
      createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat().filter(c => c != null && c !== false) }; },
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

  const calls = [];
  const call = async (method, payload) => { calls.push({ method, payload }); return { workspace: { workspace_id: 'ws-ho', name: 'demo-ho', worktree: { branch: 'feat/ho' } }, transferred_files: ['a.js'], checkpoint_backup_id: 'cp-1', races: [] }; };

  // CockpitRaceDrawer renders candidate chips from rich.code_agents.
  const R1 = makeReact();
  const RaceDrawer = createCockpitRaceDrawer({ React: R1, call, Button, Problem });
  const rich = {
    code_agents: [
      { id: 'claude-code', name: 'Claude Code', icon: '✴', ready: true, models: [{ id: 'claude-sonnet-4-6', dsh_model: 'claude-sonnet-4-6' }] },
      { id: 'codex', name: 'Codex', icon: '◎', ready: true, models: [{ id: 'gpt-5', dsh_model: 'gpt-5' }] },
    ],
  };
  const raceTree = RaceDrawer({ t: AUTOMATION_TEXT.en, workspace: { workspace_id: 'ws-1' }, sessionId: 's-1', rich });
  assert.ok(findByTestId(raceTree, 'race-drawer'));
  assert.ok(findByTestId(raceTree, 'race-pick-claude-code'));
  assert.ok(findByTestId(raceTree, 'race-pick-codex'));

  // WorktreeSpawnDrawer with handoff toggle invokes worktree.handoff.
  const R2 = makeReact();
  const SpawnDrawer = createWorktreeSpawnDrawer({ React: R2, call, Button, Problem });
  const ws = { workspace_id: 'ws-1', host_id: 'h-1', name: 'demo', remote_root: '/repo', kind: 'host' };
  let spawnTree = SpawnDrawer({ t: AUTOMATION_TEXT.en, workspace: ws, sessionId: 'sess-1' });
  const toggle = findByTestId(spawnTree, 'worktree-handoff-toggle');
  assert.ok(toggle, 'handoff checkbox must render');
  toggle.props.onChange({ target: { checked: true } });
  R2.reset();
  spawnTree = SpawnDrawer({ t: AUTOMATION_TEXT.en, workspace: ws, sessionId: 'sess-1' });
  assert.ok(findByTestId(spawnTree, 'worktree-handoff-clean'));
  assert.ok(findByTestId(spawnTree, 'worktree-handoff-note'));
  await findByTestId(spawnTree, 'worktree-spawn-drawer').props.onSubmit({ preventDefault() {} });
  assert.equal(calls.at(-1).method, 'worktree.handoff');
  assert.equal(calls.at(-1).payload.session_id, 'sess-1');

  const R3 = makeReact();
  R3.useState = init => {
    const idx = R3._idx = (R3._idx ?? 0) + 1;
    if (idx === 1) return [{ sessionId: 'sess-orig', target: { kind: 'host', host: 'h1', name: 'demo', connected: true } }, () => {}];
    if (idx === 2) return [{ sessionId: 'sess-orig', data: { workspace: { workspace_id: 'ws-1', dsh_workspace_id: 'dsh-ws-1', host_id: 'h1', kind: 'host', name: 'demo' } } }, () => {}];
    return [typeof init === 'function' ? init() : init, () => {}];
  };
  const forkCalls = [], openedSessions = [], selectedModels = [], policyCalls = [];
  let shouldRejectFork = false;
  const SessionEnv = createSessionCockpit({
    React: R3, isZh: () => false, readTimeoutMs: 2000, pollMs: 60000,
    getUiWorkspace: () => ({ openSession: async sid => { openedSessions.push(sid); }, openWorkspace: async (_w, cb) => { cb?.('sess-fresh-fallback'); } }),
    selectDshModel: async sel => { selectedModels.push(sel); },
    forkDshSession: async sid => { forkCalls.push(sid); if (shouldRejectFork) throw new Error('session/fork-unavailable'); return 'sess-forked-child'; },
    call: async (m, p) => { if (m === 'session.policy.set') policyCalls.push(p); return {}; },
    useGlobalEvents: () => ({ lastEventAt: 0, pendingApprovals: [] }),
  });
  const findProp = (n, k) => (!n || typeof n !== 'object') ? null : (typeof n.props?.[k] === 'function' ? n.props[k] : (n.children ?? []).reduce((a, c) => a ?? findProp(c, k), null));
  const onForkSession = findProp(SessionEnv({ sessionId: 'sess-orig' }), 'onForkSession');
  assert.ok(onForkSession, 'CockpitModelPicker must receive onForkSession');
  await onForkSession({ backend: 'codex', model: 'gpt-5', reasoning_effort: 'high' });
  assert.deepEqual(forkCalls, ['sess-orig']);
  assert.deepEqual(openedSessions, ['sess-forked-child']);
  assert.equal(policyCalls[0]?.session_id, 'sess-forked-child');
  assert.equal(policyCalls[0]?.fork_carry_context, true);
  assert.deepEqual(selectedModels[0], { sessionId: 'sess-forked-child', provider: 'studio:codex', model: 'gpt-5', reasoningEffort: 'high' });
  shouldRejectFork = true;
  await onForkSession({ backend: 'claude-code', model: 'claude-sonnet-4-6' });
  assert.deepEqual(selectedModels[1], { sessionId: 'sess-fresh-fallback', provider: 'studio:claude-code', model: 'claude-sonnet-4-6' });

  // 4. All 5 served assets bundle cleanly & parse with zero syntax errors.
  const routes = new Map();
  installClientAssets({
    webServer: { register(r) { routes.set(r.path, r); return () => {}; } },
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
  });
  assert.equal(routes.size, 5);
  const tmpCheck = mkdtempSync(join(tmpdir(), 'as-v19-esm-'));
  try {
    for (const [path, route] of routes) {
      let body = '';
      route.handler({ method: 'GET' }, { setHeader() {}, end(b) { body = b ? b.toString('utf8') : ''; } });
      assert.ok(body.length > 0, `asset ${path} should be non-empty`);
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
