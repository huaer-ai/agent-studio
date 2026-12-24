// Regression tests for v2.6 P0 polish:
// 1. listParallelRaces restores persisted journal state via RunJournal.getRun (no getHistory TypeError).
// 2. adaptDefaultPolicyForSandbox auto-selects installed sandbox CLI for brand-new sessions without overriding explicit choices.
// 3. Sidebar Workbench wraps tabs cleanly (no horizontal clipping) and workspaces-tab.mjs bundle compiles cleanly.
// 4. inbox.settle supports completed_only sweep while preserving failed/interrupted items for review.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { RunJournal } from './run-journal.mjs';
import { listParallelRaces } from './parallel-race.mjs';
import { adaptDefaultPolicyForSandbox, projectAgentsForSandbox } from './sandbox-tools-probe.mjs';
import { settleInboxItems } from './attention-inbox.mjs';
import { dispatchStudioUxRpc } from './studio-ux-rpc.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v26-p0-'));
  const store = new Store(dir);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('v2.6 P0-1: listParallelRaces reads persisted RunJournal via getRun without getHistory warning', async () => {
  const { store, cleanup } = makeTempStore();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const journal = new RunJournal({ store });
    journal.upsertRun(store.principal, {
      run_id: 'run-race-persisted-1',
      environment_id: 'ws-cand-1',
      session_id: 'sess-1',
      backend: 'opencode',
      model: 'hroze-anthropic/deepseek-v4.1-flash',
      state: 'completed',
      exit_code: 0,
    });
    journal.appendEvent('run-race-persisted-1', {
      seq: 1, kind: 'usage', data: { input_tokens: 400, output_tokens: 120, cost_usd: 0.002 },
    });
    store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('parallel_races:ws-parent', JSON.stringify([{
      race_id: 'race-persisted',
      workspace_id: 'ws-parent',
      prompt: 'test race',
      created_at: new Date().toISOString(),
      candidates: [{
        candidate_id: 'cand-1',
        label: 'OpenCode',
        backend: 'opencode',
        model: 'hroze-anthropic/deepseek-v4.1-flash',
        run_id: 'run-race-persisted-1',
        workspace_id: 'ws-cand-1',
        removed: true,
      }],
    }]));

    const res = await listParallelRaces(store.principal, { workspace_id: 'ws-parent' }, {
      workspaces: { get: (_p, id) => ({ workspace_id: id, state: 'ready', connection: { state: 'connected' } }) },
      coordinator: { list: () => [] }, // run already left memory; MUST fall back to SQLite journal!
      runLineage: { journal },
      store,
    });
    assert.equal(warnings.filter(w => w.includes('getHistory')).length, 0);
    assert.equal(res.races.length, 1);
    assert.equal(res.races[0].candidates[0].state, 'completed');
    assert.equal(res.races[0].candidates[0].exit_code, 0);
    assert.equal(res.races[0].candidates[0].usage_summary?.input_tokens, 400);
  } finally {
    console.warn = origWarn;
    cleanup();
  }
});

test('v2.6 P0-2: adaptDefaultPolicyForSandbox picks installed sandbox CLI for fresh sessions and respects explicit defaults', () => {
  const hostAgents = [
    { id: 'dsh', cli_name: null, ready: true, models: [{ id: 'deepseek-v4.1-flash', dsh_provider: 'hroze-anthropic', dsh_model: 'deepseek-v4.1-flash', configured: true }] },
    { id: 'claude-code', cli_name: 'claude', dsh_provider: 'studio:claude-code', ready: true, models: [{ id: 'deepseek-v4.1-flash', dsh_model: 'deepseek-v4.1-flash', configured: true }] },
    { id: 'opencode', cli_name: 'opencode', dsh_provider: 'studio:opencode', ready: true, models: [
      { id: 'opencode/big-pickle', dsh_model: 'opencode/big-pickle', source: 'free', configured: true },
      { id: 'hroze-anthropic/deepseek-v4.1-flash', dsh_model: 'hroze-anthropic/deepseek-v4.1-flash', source: 'profile', configured: true, reasoningEfforts: ['low', 'high'] },
    ] },
  ];
  const projected = projectAgentsForSandbox(hostAgents, {
    sandboxTools: { probed: true, tools: { opencode: '/usr/local/bin/opencode' } },
    image: 'agent-studio-sandbox:rb-opencode-arm64',
  });
  const basePolicy = { backend: 'claude-code', dsh_provider: 'studio:claude-code', model: 'deepseek-v4.1-flash', reasoning_effort: 'high', permission_mode: 'auto_edit' };
  const bindings = { opencode: { model: 'hroze-anthropic/deepseek-v4.1-flash', reasoningEffort: 'high' } };

  // Brand-new session -> auto-adapts to installed OpenCode + bound model.
  const adapted = adaptDefaultPolicyForSandbox(basePolicy, projected, { bindings, hasExplicitDefault: false, hasRuns: false });
  assert.equal(adapted.backend, 'opencode');
  assert.equal(adapted.dsh_provider, 'studio:opencode');
  assert.equal(adapted.model, 'hroze-anthropic/deepseek-v4.1-flash');
  assert.equal(adapted.reasoning_effort, 'high');
  assert.equal(adapted.auto_adapted_for_sandbox, true);

  // Explicit default or existing runs -> never overridden.
  assert.equal(adaptDefaultPolicyForSandbox(basePolicy, projected, { bindings, hasExplicitDefault: true, hasRuns: false }), basePolicy);
  assert.equal(adaptDefaultPolicyForSandbox(basePolicy, projected, { bindings, hasExplicitDefault: false, hasRuns: true }), basePolicy);
});

test('v2.6 P0-3 & P0-4: inbox completed_only sweep, EN/ZH symmetry, wrapped Workbench CSS & valid ESM asset bundle', async () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.zh).sort(), Object.keys(INBOX_TEXT.en).sort());

  const { store, cleanup } = makeTempStore();
  try {
    const journal = new RunJournal({ store });
    for (const [id, st] of [['r-ok-1', 'completed'], ['r-ok-2', 'completed'], ['r-fail-1', 'failed']]) {
      journal.upsertRun(store.principal, {
        run_id: id, environment_id: 'ws-1', session_id: 's-1', backend: 'opencode', model: 'm',
        state: st, exit_code: st === 'completed' ? 0 : 1,
      });
    }
    const res = await dispatchStudioUxRpc('inbox.settle', { all_unread: true, completed_only: true }, undefined, store.principal, {
      runLineage: { journal },
    });
    assert.equal(res.settled_count, 2);
    assert.equal(journal.getRun(store.principal, 'r-ok-1').read, true);
    assert.equal(journal.getRun(store.principal, 'r-ok-2').read, true);
    assert.equal(journal.getRun(store.principal, 'r-fail-1').read, false, 'failed run must stay unread for human attention');

    const resAll = settleInboxItems(store.principal, { all_unread: true }, { runLineage: { journal } });
    assert.equal(resAll.settled_count, 1);
    assert.equal(journal.getRun(store.principal, 'r-fail-1').read, true);
  } finally {
    cleanup();
  }

  const css = readFileSync(new URL('../client/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.as-wb-tabs\{[^}]*flex-wrap:wrap/);

  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path); } },
    admit: () => ({ ok: true }),
  });
  let body = '';
  const dir = mkdtempSync(join(tmpdir(), 'as-v26-esm-'));
  try {
    routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET' }, {
      setHeader() {},
      end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    });
    assert.ok(body.includes('autoAdaptedRef'), 'auto-adapted sandbox backend sync bundled');
    assert.ok(body.includes('inbox-clear-completed'), 'Inbox Clear completed bundled');
    const file = join(dir, 'workspaces-tab.mjs');
    writeFileSync(file, body, 'utf8');
    execFileSync(process.execPath, ['--check', file]);
  } finally {
    dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
