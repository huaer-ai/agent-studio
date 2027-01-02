import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { TOOLS, ORCHESTRATOR_TOOLS } from './mcp-server.mjs';
import { generateWorkspaceReviewGuide } from './pr-review-guide.mjs';
import { handleSessionFork } from './mobile-session-fork.mjs';
import { installTerminalWsRoute } from './terminal-ws.mjs';
import { saveWorkspaceRaces, loadWorkspaceRaces, mutateWorkspaceRace } from './parallel-race.mjs';
import { verifyRaceCandidates, emitRaceDecisionCard } from './parallel-race-verify.mjs';
import { isReadOnlyRpc } from './audit-hygiene.mjs';
import { publishMutatingRpcEvent } from './owner-events-snapshot.mjs';
import { dispatchPrRpc } from './pr-rpc.mjs';
import { inspectStagedApk } from './mobile-apk-route.mjs';
import { createWorkflowsPanel } from '../client/workflows-panel.mjs';
import { createMulticaKanban } from '../client/multica-kanban.mjs';
import { createAssistantGoalsSection } from '../client/assistant-goals-section.mjs';
import { createPrReviewGuidePanel } from '../client/pr-review-guide-panel.mjs';
import { twsConnectTerminal } from '../client/terminal-ws-client.mjs';
import { TEXT } from '../client/i18n.mjs';

function makeMemStore() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE deployment (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const audits = [];
  return {
    db,
    principal: 'owner-1',
    transaction(fn) { return fn(); },
    audit(p, action, target, status, detail) { audits.push({ p, action, target, status, detail }); },
    audits,
  };
}

function makeFakeReact() {
  let stateIdx = 0;
  let refIdx = 0;
  const states = [];
  const refs = [];
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
    },
    useState(init) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect() {},
  };
  const render = node => {
    stateIdx = 0;
    refIdx = 0;
    const expand = n => {
      if (n == null || typeof n !== 'object') return n;
      if (Array.isArray(n)) return n.map(expand);
      if (n.type === React.Fragment) return expand(n.children);
      if (typeof n.type === 'function') return expand(n.type({ ...n.props, children: n.children }));
      return { ...n, children: n.children.map(expand) };
    };
    return expand(node);
  };
  const flatten = (tree, acc = []) => {
    if (!tree) return acc;
    if (Array.isArray(tree)) { for (const x of tree) flatten(x, acc); return acc; }
    if (typeof tree === 'object') {
      acc.push(tree);
      if (Array.isArray(tree.children)) flatten(tree.children, acc);
    }
    return acc;
  };
  const textOf = tree => {
    if (tree == null) return '';
    if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
    if (Array.isArray(tree)) return tree.map(textOf).join('');
    return textOf(tree.children);
  };
  return { React, render, flatten, textOf };
}

test('Wave W1-SEC: governance-guard blocks host.tags, pool mutators, models toggle, auth cluster ops & host.refresh(source); MCP drops host_set_tags', () => {
  const blocked = [
    'host.tags',
    'dsh.models.sync_toggle',
    'agent_auth.login_cancel',
    'agent_auth.refresh_cluster',
    'agent_auth.pool.save_slot',
    'agent_auth.pool.activate',
    'agent_auth.pool.failover',
    'agent_auth.pool.remove_slot',
  ];
  for (const via of ['mcp', 'orchestrator']) {
    for (const method of blocked) {
      assert.throws(
        () => assertOwnerGovernanceAllowed(method, via, {}),
        e => e?.code === 'owner-only-governance',
        `expected ${method} blocked via ${via}`,
      );
    }
    assert.throws(
      () => assertOwnerGovernanceAllowed('host.refresh', via, { input: { host_id: 'h1', source: 'ssh' } }),
      e => e?.code === 'owner-only-governance',
    );
  }
  assert.doesNotThrow(() => assertOwnerGovernanceAllowed('host.tags', 'panel', {}));
  assert.doesNotThrow(() => assertOwnerGovernanceAllowed('agent_auth.pool.save_slot', 'cli', {}));

  const toolNames = [...TOOLS, ...ORCHESTRATOR_TOOLS].map(t => t.name);
  assert.ok(!toolNames.includes('host_set_tags'), 'host_set_tags must not be registered on non-owner MCP server');
});

test('Wave W1-BUG: pr.review_guide works with GitService.run(), object status.branch, status.entries, blocks leading-dash base, and wires semanticRunner', async () => {
  const gitCalls = [];
  const workspaces = {
    get: () => ({ workspace_id: 'ws-1', anchor_path: '/tmp/anchor-1', state: 'ready', connection: { state: 'connected' } }),
  };
  const git = {
    for() {
      return {
        git: '/usr/bin/git',
        root: '/repo',
        async status() {
          return {
            branch: { head: 'feat/w1-fix', detached: false },
            entries: [
              { path: 'packages/dsh-agent-studio/cli/governance-guard.mjs', x: 'M', y: ' ' },
              { path: 'packages/dsh-agent-studio/cli/new-untracked.mjs', x: '?', y: '?' },
            ],
          };
        },
        async run(argv) {
          gitCalls.push(argv);
          const joined = argv.join(' ');
          if (joined.includes('symbolic-ref')) return { exitCode: 0, stdout: 'origin/main\n' };
          if (joined.includes('--numstat')) {
            return { exitCode: 0, stdout: '12\t3\tpackages/dsh-agent-studio/cli/governance-guard.mjs\n' };
          }
          if (joined.includes('log')) return { exitCode: 0, stdout: 'abc1234 harden guard\n' };
          return { exitCode: 0, stdout: '' };
        },
      };
    },
  };

  await assert.rejects(
    () => generateWorkspaceReviewGuide('owner-1', { workspace_id: 'ws-1', base: '--output=/tmp/pwn' }, { workspaces, git }),
    e => e?.code === 'invalid-input',
  );

  let semanticPromptSeen = false;
  const guide = await generateWorkspaceReviewGuide(
    'owner-1',
    { workspace_id: 'ws-1', semantic: true },
    {
      workspaces,
      git,
      async semanticRunner({ userPrompt }) {
        semanticPromptSeen = userPrompt.includes('governance-guard.mjs');
        return {
          overview: 'Hardens owner-only governance guard.',
          questions: ['Are all pool mutators covered?'],
          chapters: [],
        };
      },
    },
  );
  assert.equal(guide.branch, 'feat/w1-fix');
  assert.equal(guide.base, 'main');
  assert.equal(guide.semantic_mode, 'auxiliary');
  assert.equal(semanticPromptSeen, true);
  assert.equal(guide.semantic_overview, 'Hardens owner-only governance guard.');
  assert.deepEqual(guide.semantic_questions, ['Are all pool mutators covered?']);
  assert.ok(guide.total_files >= 2, 'must merge status.entries including untracked files');
  assert.ok(gitCalls.some(argv => argv.includes('--')), 'git diff/log must include -- separator');
});

test('Wave W1-BUG: mobile-session-fork uses resolveForWorkspace and throws StudioError (no ReferenceError)', async () => {
  const ctx = {
    sessions: new Map([['sess-src', { id: 'sess-src', header: { cwd: '/tmp/a1' } }]]),
    get(name) {
      if (name === 'sessionController') {
        return {
          getSession: () => ({ id: 'sess-src', workspaceId: 'dsh-ws-1', title: 'Src' }),
          events: async () => [],
          createSession: async () => ({ id: 'sess-new' }),
        };
      }
      return null;
    },
  };
  const router = { locate: cwd => ({ anchor: cwd }) };
  const workspaces = {
    byAnchor: (_p, anchor) => (anchor === '/tmp/a1' ? { workspace_id: 'ws-1', dsh_workspace_id: 'dsh-ws-1', anchor_path: '/tmp/a1', state: 'ready', connection: { state: 'connected' } } : null),
    get: (_p, id) => ({ workspace_id: id, dsh_workspace_id: `dsh-${id}`, anchor_path: `/tmp/${id}`, state: 'ready', connection: { state: 'connected' } }),
  };
  const projects = {
    resolveForWorkspace(_p, envId) {
      if (envId === 'ws-1') return { project_id: 'proj-a' };
      if (envId === 'ws-2') return { project_id: 'proj-b' };
      return null;
    },
  };
  await assert.rejects(
    () => handleSessionFork('owner-1', { session_id: 'sess-src', environment_id: 'ws-2' }, undefined, { ctx, router, workspaces, projects }),
    e => e?.code === 'cross-project-fork-forbidden',
  );
});

test('Wave W1-BUG: terminal-ws early upgrade close does not throw TDZ ReferenceError on onData', () => {
  let upgradeHandler = null;
  const webServer = {
    registerUpgrade(spec) { upgradeHandler = spec.handler; return () => {}; },
  };
  let closeCb = null;
  const fakeSocket = {
    destroyed: false,
    write() {},
    end() {},
    destroy() { this.destroyed = true; },
    on(ev, cb) { if (ev === 'close') closeCb = cb; },
    off() {},
    setNoDelay() {},
  };
  const terminals = {
    subscribe() {
      closeCb?.();
      return { terminal: { term_id: 't1', state: 'running' }, chunks: [], unsubscribe() {} };
    },
  };
  installTerminalWsRoute({
    webServer,
    admit: () => ({ ok: true, principal: 'owner-1', peerSignal: new AbortController().signal }),
    terminals,
  });
  assert.doesNotThrow(() => {
    upgradeHandler(
      {
        url: '/agent-studio-terminal/ws?term_id=t1',
        headers: {
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
        },
      },
      fakeSocket,
      Buffer.alloc(0),
    );
  });
});

test('Wave W1-RACE & AUDIT: atomic mutateWorkspaceRace prevents lost updates; race.verify audited & emits assistant triage event', async () => {
  const store = makeMemStore();
  const wsMap = new Map([
    ['ws-src', { workspace_id: 'ws-src', name: 'api', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
    ['ws-c1', { workspace_id: 'ws-c1', name: 'api-r1', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
  ]);
  const workspaces = { get: (_p, id) => wsMap.get(id) };
  saveWorkspaceRaces(store, 'ws-src', [{
    race_id: 'race-1', principal_id: 'owner-1', workspace_id: 'ws-src', prompt: 'fix',
    created_at: new Date().toISOString(), adopted_candidate_id: null,
    candidates: [{ id: 'cand-1', label: 'Codex', backend: 'codex', workspace_id: 'ws-c1', removed: false }],
  }]);

  let dismissPrefix = null;
  let capturedProjectId = null;
  const autopilot = {
    async runStandaloneVerifier() {
      const cur = loadWorkspaceRaces(store, 'ws-src');
      saveWorkspaceRaces(store, 'ws-src', [{ race_id: 'race-2', principal_id: 'owner-1', workspace_id: 'ws-src', prompt: 'concurrent', candidates: [] }, ...cur]);
      return { verdict: 'pass', summary: 'ok', findings: [], exit_code: 0, cost_usd: 0.01 };
    },
  };
  const projects = { resolveForWorkspace: () => ({ project_id: 'proj-42' }) };
  const assistantTriage = {
    autoResolveByDedupePrefix(_p, prefix) { dismissPrefix = prefix; },
    async ingestEvent(_p, ev) {
      capturedProjectId = ev.project_id;
      return { item: { triage_id: 'tri-9', title: ev.title, state: 'open' } };
    },
  };

  await verifyRaceCandidates('owner-1', { workspace_id: 'ws-src', race_id: 'race-1' }, {
    workspaces, autopilot, projects, assistantTriage, store,
  });
  const after = loadWorkspaceRaces(store, 'ws-src');
  assert.equal(after.length, 2, 'concurrent race-2 must not be overwritten during race.verify');
  assert.equal(dismissPrefix, 'race-decision:race-1');
  assert.equal(capturedProjectId, 'proj-42');

  mutateWorkspaceRace(store, 'ws-src', 'race-2', r => ({ ...r, prompt: 'updated' }));
  assert.equal(loadWorkspaceRaces(store, 'ws-src').find(r => r.race_id === 'race-2').prompt, 'updated');

  assert.equal(isReadOnlyRpc('race.verify'), false);
  assert.equal(isReadOnlyRpc('race.decision_card'), false);
  assert.equal(isReadOnlyRpc('state.backup.verify'), true);

  const emitted = [];
  publishMutatingRpcEvent({ publish: ev => emitted.push(ev) }, 'race.verify', { workspace_id: 'ws-src', race_id: 'race-1' }, {
    decision_card: { triage_item: { triage_id: 'tri-9' } },
  });
  assert.ok(emitted.some(ev => ev.topic === 'assistant' && ev.action === 'triage_ingested'));

  capturedProjectId = null;
  await emitRaceDecisionCard('owner-1', { workspace_id: 'ws-src', race_id: 'race-1' }, { workspaces, projects, assistantTriage, store });
  assert.equal(capturedProjectId, 'proj-42');
});

test('Wave W1-PR: pr.bind infers provider/host/repo from git remote on non-worktree workspaces', async () => {
  let boundPayload = null;
  const res = await dispatchPrRpc('pr.bind', { workspace_id: 'ws-plain', pr_number: 42 }, undefined, 'owner-1', {
    workspaces: {
      get: () => ({ workspace_id: 'ws-plain', anchor_path: '/tmp/ws-plain', worktree: null, state: 'ready', connection: { state: 'connected' } }),
    },
    git: {
      for: () => ({
        git: '/usr/bin/git',
        root: '/repo',
        async run(argv) {
          if (argv.includes('get-url')) return { exitCode: 0, stdout: 'https://github.com/acme/demo.git\n' };
          return { exitCode: 0, stdout: 'feat/plain\n' };
        },
      }),
    },
    prReactions: {
      bind: async (_p, p) => { boundPayload = p; return { binding_id: 'b-42', ...p }; },
    },
  });
  assert.equal(res.binding_id, 'b-42');
  assert.equal(boundPayload.provider, 'github');
  assert.equal(boundPayload.host, 'github.com');
  assert.equal(boundPayload.repo, 'acme/demo');
});

test('Wave W1-APK: inspectStagedApk ignores stale release.json metadata when sha256 mismatches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w1-apk-'));
  try {
    const apkDir = join(dir, 'android');
    mkdirSync(apkDir, { recursive: true });
    const bytes = Buffer.from('PK\x03\x04fresh-apk-binary');
    writeFileSync(join(apkDir, 'agent-studio-latest.apk'), bytes);
    writeFileSync(join(apkDir, 'release.json'), JSON.stringify({
      version_name: '9.9.9-stale',
      version_code: 99,
      sha256: '0'.repeat(64),
    }));
    const info = inspectStagedApk({ root: dir });
    assert.equal(info.available, true);
    assert.equal(info.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(info.version_name, '0.2.0-lite');
    assert.equal(info.version_code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave W1-UI: Kanban Q21 done->in_progress, Goals cancelled reopen, PrReviewGuide EN, i18n parity & terminal-ws-client SSE close', async () => {
  assert.ok(TEXT.en.errors['checkpoint-branch-drift']);
  assert.ok(TEXT.zh.errors['checkpoint-branch-drift']);
  assert.equal(TEXT.en.cockpitPrSubTabGuide, 'Review Guide');
  assert.equal(TEXT.zh.cockpitPrSubTabGuide, '审阅导览');

  // 1. MulticaKanban: done card back-arrow targets in_progress & rejects drop onto needs_you
  const h1 = makeFakeReact();
  const MulticaKanban = createMulticaKanban({ React: h1.React });
  const moved = [];
  const kbTree = h1.render(h1.React.createElement(MulticaKanban, {
    t: TEXT.en,
    tasks: [{ task_id: 'task_done1', title: 'Shipped feature', status: 'done', priority: 'normal' }],
    onMoveTask: (tid, st) => { moved.push([tid, st]); },
  }));
  const kbNodes = h1.flatten(kbTree);
  const prevBtn = kbNodes.find(n => n.props?.['data-testid'] === 'kb-move-prev-task_done1');
  assert.ok(prevBtn, 'done card prev button must exist');
  prevBtn.props.onClick();
  assert.deepEqual(moved, [['task_done1', 'in_progress']]);

  const needsYouCol = kbNodes.find(n => n.props?.['data-testid'] === 'kb-col-needs_you');
  needsYouCol.props.onDrop({ preventDefault() {}, dataTransfer: { getData: () => 'task_done1' } });
  assert.equal(moved.length, 1, 'dropping done card onto needs_you must be rejected');

  // 2. AssistantGoalsSection: cancelled Reopen targets todo (Q21)
  const h2 = makeFakeReact();
  const calls2 = [];
  const Button2 = p => h2.React.createElement('button', { 'data-testid': p.testId, onClick: p.onClick }, p.label);
  const Field2 = p => h2.React.createElement('label', null, p.label, p.children);
  const TextInput2 = p => h2.React.createElement('input', { value: p.value });
  const Empty2 = p => h2.React.createElement('div', null, p.text);
  const SectionHead2 = p => h2.React.createElement('div', null, p.title, p.children);
  const Goals = createAssistantGoalsSection({
    React: h2.React, call: async (m, a) => { calls2.push([m, a]); return {}; },
    Button: Button2, Field: Field2, TextInput: TextInput2, Empty: Empty2, SectionHead: SectionHead2,
  });
  // Click "Done/Closed" filter first to show cancelled task, then render again
  let gTree = h2.render(h2.React.createElement(Goals, {
    t: TEXT.en, run: async (_k, fn) => fn(), busy: null, loaded: true,
    tasks: [{ task_id: 't-c1', title: 'Cancelled goal', status: 'cancelled', priority: 'normal' }],
  }));
  h2.flatten(gTree).find(n => n.props?.['data-testid'] === 'ag-filter-closed').props.onClick();
  gTree = h2.render(h2.React.createElement(Goals, {
    t: TEXT.en, run: async (_k, fn) => fn(), busy: null, loaded: true,
    tasks: [{ task_id: 't-c1', title: 'Cancelled goal', status: 'cancelled', priority: 'normal' }],
  }));
  await h2.flatten(gTree).find(n => n.props?.['data-testid'] === 'ag-task-reopen-t-c1').props.onClick();
  assert.deepEqual(calls2[0], ['task.update', { task_id: 't-c1', status: 'todo' }]);

  // 3. PrReviewGuidePanel renders English loading without hardcoded Chinese
  const h3 = makeFakeReact();
  const PrGuide = createPrReviewGuidePanel({
    React: h3.React, call: async () => ({}),
    Button: p => h3.React.createElement('button', { 'data-testid': p.testId }, p.label),
    Problem: p => h3.React.createElement('div', null, String(p.error)),
  });
  const prText = h3.textOf(h3.render(h3.React.createElement(PrGuide, { t: TEXT.en, workspace: { workspace_id: 'ws-1' } })));
  assert.ok(!/[\u4e00-\u9fff]/.test(prText), `EN PrReviewGuidePanel leaked CJK: ${prText}`);

  // 4. WorkflowsPanel compiles & renders cleanly
  const h4 = makeFakeReact();
  const Wf = createWorkflowsPanel({
    React: h4.React, call: async () => ({}),
    Badge: p => h4.React.createElement('span', null, p.label),
    Button: p => h4.React.createElement('button', { 'data-testid': p.testId }, p.label),
    Field: p => h4.React.createElement('label', null, p.label, p.children),
    TextInput: p => h4.React.createElement('input', { value: p.value }),
    Problem: p => h4.React.createElement('div', null, String(p.error)),
    Empty: p => h4.React.createElement('div', null, p.text),
    SectionHead: p => h4.React.createElement('div', null, p.title, p.children),
  });
  const wfTree = h4.render(h4.React.createElement(Wf, { t: TEXT.en, run: async (_k, fn) => fn(), busy: null }));
  assert.ok(h4.flatten(wfTree).some(n => n.props?.['data-testid'] === 'workflows-panel'));

  // 5. terminal-ws-client closes EventSource when SSE init reports exited terminal
  const origEs = globalThis.EventSource;
  const origWs = globalThis.WebSocket;
  let esClosed = false;
  const listeners = new Map();
  globalThis.WebSocket = undefined;
  globalThis.EventSource = class FakeES {
    constructor() { this.readyState = 1; }
    addEventListener(ev, fn) { listeners.set(ev, fn); }
    close() { esClosed = true; this.readyState = 2; }
  };
  try {
    const conn = twsConnectTerminal({
      termId: 'term-1',
      getAfterSeq: () => 0,
      call: async () => ({}),
      onChunks() {},
      onExit() {},
    });
    listeners.get('init')?.({ data: JSON.stringify({ chunks: [], terminal: { term_id: 'term-1', state: 'exited', exit_code: 0 } }) });
    assert.equal(esClosed, true, 'EventSource must close immediately on exited init');
    conn.close();
  } finally {
    globalThis.EventSource = origEs;
    globalThis.WebSocket = origWs;
  }
});
