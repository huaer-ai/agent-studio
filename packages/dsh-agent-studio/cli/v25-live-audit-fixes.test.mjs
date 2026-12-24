// v2.5 Live Audit Hardening Regression Tests:
// 1. cockpit-session-runs normalizes coordinator.activeForSession() `.id` -> `run_id` so SQLite replayEvents never throws & live_step works.
// 2. parallel-race pre-checks sandbox CLIs, previews untracked new files in Diff, and prunes temporary `race/*` branches on cleanup.
// 3. client asset bundler inlines workspaces-tab.mjs cleanly with VerifierDrawer + Queue Auto-Drain + Sandbox Race guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, EnvironmentState, ChannelState } from '../store.mjs';
import { RunJournal } from './run-journal.mjs';
import { collectSessionRuns } from './cockpit-session-runs.mjs';
import { startParallelRace, getRaceCandidateDiff, cleanupParallelRace } from './parallel-race.mjs';
import { installClientAssets } from '../client/assets.mjs';

test('v2.5: collectSessionRuns normalizes activeForSession().id and extracts live_step from real SQLite RunJournal without bind errors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v25-runs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => store.close());

  const journal = new RunJournal({ store });
  const principal = store.principal;
  journal.upsertRun(principal, {
    run_id: 'run-live-42',
    environment_id: 'ws-1',
    session_id: 'sess-live-1',
    backend: 'claude-code',
    model: 'hroze-anthropic/deepseek-v4.1-flash',
    state: 'running',
    last_seq: 3,
  });
  journal.appendEvent('run-live-42', {
    seq: 2,
    kind: 'tool_call',
    data: { name: 'bash', command: 'npm test', status: 'running' },
  });

  // Real coordinator.activeForSession() returns raw AgentRun with `id` (NOT `run_id`)!
  const coordinator = {
    list: () => [{ id: 'run-live-42', session_id: 'sess-live-1', backend: 'claude-code', model: 'hroze-anthropic/deepseek-v4.1-flash', state: 'running', last_seq: 3 }],
    activeForSession: () => ({ id: 'run-live-42', session_id: 'sess-live-1', backend: 'claude-code', model: 'hroze-anthropic/deepseek-v4.1-flash', state: 'running', last_seq: 3 }),
  };
  const runLineage = {
    journal,
    decorateRun: r => ({ ...r }),
    decorateRuns: arr => arr.map(r => ({ ...r })),
  };

  const { activeRun, sessionRuns } = collectSessionRuns(principal, 'sess-live-1', coordinator, runLineage);
  assert.equal(activeRun?.run_id, 'run-live-42');
  assert.equal(activeRun?.latest_step?.name, 'bash');
  assert.equal(activeRun?.latest_step?.summary, 'npm test');
  assert.equal(sessionRuns.some(r => r.run_id === 'run-live-42' && r.latest_step?.name === 'bash'), true);
});

test('v2.5: startParallelRace blocks missing sandbox CLIs; getRaceCandidateDiff renders untracked new files; cleanupParallelRace prunes race/* branches', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v25-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'bindings.sqlite'));
  t.after(() => store.close());
  const principal = store.principal;

  // 1) Sandbox CLI guard rejects uninstalled `claude-code` before creating worktrees.
  const sandboxWs = {
    workspace_id: 'ws-sb-1', host_id: 'h1', name: 'rb-sandbox-opencode', kind: 'sandbox',
    container_id: 'ctr-sb-opencode-only', remote_root: '/workspace', anchor_path: '/tmp/a-sb',
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  let createCalled = false;
  const notifs = new Map();
  const fakeDaemons = {
    getClient: () => ({
      onNotification(method, fn) {
        if (!notifs.has(method)) notifs.set(method, new Set());
        notifs.get(method).add(fn);
        return () => notifs.get(method)?.delete(fn);
      },
      async execStart(params) {
        setTimeout(() => {
          for (const fn of notifs.get('exec.event') ?? []) {
            fn({ id: params.id, kind: 'stdout', data_b64: Buffer.from('opencode=/usr/local/bin/opencode\n').toString('base64') });
            fn({ id: params.id, kind: 'exit', exit_code: 0 });
          }
        }, 5);
        return { id: params.id };
      },
    }),
  };
  await assert.rejects(
    () => startParallelRace(principal, {
      workspace_id: 'ws-sb-1',
      prompt: 'test race',
      candidates: [{ backend: 'opencode', model: 'm1' }, { backend: 'claude-code', model: 'm2' }],
    }, {
      workspaces: { get: () => sandboxWs, create: async () => { createCalled = true; } },
      daemons: fakeDaemons,
      coordinator: { dispatchAgentRun: async () => ({ run_id: 'r1' }) },
      store,
    }),
    { code: 'sandbox-cli-not-installed' },
  );
  assert.equal(createCalled, false);

  // 2) Untracked new-file diff preview + race/* branch prune on cleanup.
  const hostWs = {
    workspace_id: 'ws-host-1', host_id: 'h1', name: 'demo', kind: 'host',
    remote_root: '/repo', anchor_path: '/anchor/host',
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  const candWs = {
    workspace_id: 'ws-race-c1', host_id: 'h1', name: 'demo-race-1', kind: 'host',
    remote_root: '/wt/c1', anchor_path: '/anchor/c1',
    state: EnvironmentState.ready, connection: { state: ChannelState.connected },
  };
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?)').run(
    'parallel_races:ws-host-1',
    JSON.stringify([{
      race_id: 'race-test-1',
      workspace_id: 'ws-host-1',
      host_id: 'h1',
      prompt: 'write new file',
      created_at: new Date().toISOString(),
      candidates: [{
        id: 'cand-1', backend: 'opencode', label: 'OpenCode', workspace_id: 'ws-race-c1',
        branch: 'race/abc123-1-opencode', base_commit: 'HEAD', run_id: 'run-r1', removed: false,
      }],
    }]),
  );

  const branchDeletions = [];
  const fakeGit = {
    for(anchor) {
      return {
        git: 'git',
        root: anchor === '/anchor/c1' ? '/wt/c1' : '/repo',
        async run(argv) {
          if (argv.includes('diff')) return { exitCode: 0, stdout: '', truncated: false };
          if (argv.includes('--porcelain')) return { exitCode: 0, stdout: '?? race_probe.txt\n' };
          if (argv[0] === '/bin/sh' && argv.includes('race_probe.txt')) return { exitCode: 0, stdout: 'RACE_OK_123\n' };
          if (argv.includes('branch') && argv.includes('-D')) {
            branchDeletions.push(argv[argv.length - 1]);
            return { exitCode: 0, stdout: '' };
          }
          return { exitCode: 0, stdout: '' };
        },
      };
    },
    forget() {},
  };

  const diffOut = await getRaceCandidateDiff(principal, {
    workspace_id: 'ws-host-1', race_id: 'race-test-1', candidate_id: 'cand-1',
  }, {
    workspaces: { get: (_p, id) => (id === 'ws-race-c1' ? candWs : hostWs) },
    git: fakeGit,
    store,
  });
  assert.match(diffOut.diff, /\+\+\+ b\/race_probe\.txt/);
  assert.match(diffOut.diff, /\+RACE_OK_123/);

  const removedIds = [];
  const cleaned = await cleanupParallelRace(principal, {
    workspace_id: 'ws-host-1', race_id: 'race-test-1',
  }, {
    workspaces: {
      get: (_p, id) => (id === 'ws-race-c1' ? candWs : hostWs),
      anyLiveRow: () => candWs,
      remove: async (_p, id) => { removedIds.push(id); },
    },
    git: fakeGit,
    transfers: { forget() {} },
    coordinator: { controlAgentRun: async () => {}, pruneWorkspace() {} },
    runLineage: { pruneWorkspace() {} },
    store,
  });
  assert.deepEqual(cleaned.removed, ['cand-1']);
  assert.deepEqual(removedIds, ['ws-race-c1']);
  assert.deepEqual(branchDeletions, ['race/abc123-1-opencode']);
});

test('v2.5: client asset bundle compiles workspaces-tab.mjs cleanly with VerifierDrawer & Queue Auto-Drain', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-v25-asset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map();
  const dispose = installClientAssets({
    webServer: {
      register({ path, handler }) {
        handlers.set(path, handler);
        return () => handlers.delete(path);
      },
    },
    admit: () => ({ ok: true }),
  });
  try {
    const h = handlers.get('/agent-studio-assets/workspaces-tab.mjs');
    assert.ok(h, 'workspaces-tab.mjs route registered');
    let body = '';
    h({ method: 'GET' }, {
      setHeader() {},
      end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    });
    assert.ok(body.includes('usePromptQueueAutoDrain'), 'Queue auto-drain bundled');
    assert.ok(body.includes('vuiResolveBackends'), 'Sandbox-aware VerifierDrawer bundled');
    assert.ok(body.includes('cliMissing'), 'Sandbox Race CLI guard bundled');
    const outFile = join(dir, 'workspaces-tab.mjs');
    writeFileSync(outFile, body, 'utf8');
    execFileSync(process.execPath, ['--check', outFile], { stdio: 'pipe' });
  } finally {
    dispose();
  }
});
