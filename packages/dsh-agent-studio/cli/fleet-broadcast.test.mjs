import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { dispatchFleetBroadcastRpc } from './fleet-broadcast.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { assertSafeCachePath, parseRepoCacheManifest } from './worktree-cache.mjs';
import { reconcileTaskAutonomy } from './task-autonomy.mjs';
import { reconcilePrEventForTask, scrubCollabText } from './task-autonomy-helpers.mjs';
import { isReadOnlyRpc, MUTATING_RPC_TOPIC } from './audit-hygiene.mjs';

function makeStore() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE deployment (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const audits = [];
  return {
    db,
    audits,
    transaction(fn) { return fn(); },
    audit(principal, action, resource, outcome, details) {
      audits.push({ principal, action, resource, outcome, details });
    },
  };
}

function makeDeps(store, overrides = {}) {
  const wsMap = new Map([
    ['ws_a', { workspace_id: 'ws_a', name: 'api', host_id: 'h1', kind: 'host', state: 'ready', connection: { state: 'connected' } }],
    ['ws_b', { workspace_id: 'ws_b', name: 'web', host_id: 'h1', kind: 'host', state: 'ready', connection: { state: 'connected' } }],
    ['ws_c', { workspace_id: 'ws_c', name: 'worker', host_id: 'h2', kind: 'host', state: 'ready', connection: { state: 'connected' } }],
  ]);
  const liveRuns = new Map();
  let runSeq = 0;
  const controlled = [];
  return {
    store,
    liveRuns,
    controlled,
    workspaces: { get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error(`missing ${id}`); return w; } },
    hosts: { get: (_p, id) => ({ host_id: id, name: id === 'h1' ? 'box-1' : 'box-2' }) },
    coordinator: {
      async dispatchAgentRun(_p, req) {
        const run_id = `run_${++runSeq}`;
        const run = {
          run_id, environment_id: req.environment_id, session_id: req.session_id,
          backend: req.backend, state: 'running',
          usage_summary: { cost_usd: 0.05 },
          diff_summary: { additions: 10, deletions: 2, total_files: 1 },
          ...(runSeq === 2 ? { pending_approval_id: 'ap_2', pending_approval: { tool: 'bash', command: 'npm test' } } : {}),
        };
        req.onRunRegistered?.(run_id);
        liveRuns.set(run_id, run);
        return run;
      },
      list: () => [...liveRuns.values()],
      async controlAgentRun(_p, req) {
        controlled.push(req);
        const r = liveRuns.get(req.run_id);
        if (r && req.command === 'interrupt') r.state = 'interrupted';
        return { ok: true };
      },
    },
    ...overrides,
  };
}

test('Z1-B: fleet.broadcast.start fans out, replays idempotently, enriches list, and cancels active runs', async () => {
  const store = makeStore();
  const deps = makeDeps(store);

  const started = await dispatchFleetBroadcastRpc('fleet.broadcast.start', {
    op_id: 'bcast-op-1',
    prompt: 'Audit dependencies and run unit tests',
    workspace_ids: ['ws_a', 'ws_b', 'ws_c'],
    backend: 'codex',
  }, null, 'owner', deps);

  assert.equal(started.idempotent_replay, false);
  assert.equal(started.targets.length, 3);
  assert.equal(started.status, 'running');
  assert.equal(started.summary.running, 3);
  assert.equal(started.summary.approvals, 1);
  assert.equal(started.summary.total_cost_usd, 0.15);

  // Idempotent op_id replay must NOT dispatch duplicate runs
  const replayed = await dispatchFleetBroadcastRpc('fleet.broadcast.start', {
    op_id: 'bcast-op-1',
    prompt: 'Audit dependencies and run unit tests',
    workspace_ids: ['ws_a', 'ws_b', 'ws_c'],
    backend: 'codex',
  }, null, 'owner', deps);
  assert.equal(replayed.idempotent_replay, true);
  assert.equal(replayed.broadcast_id, started.broadcast_id);
  assert.equal(deps.liveRuns.size, 3);

  // Mark one completed and verify fleet.broadcast.list aggregates cleanly
  deps.liveRuns.get('run_1').state = 'completed';
  const listed = await dispatchFleetBroadcastRpc('fleet.broadcast.list', { limit: 5 }, null, 'owner', deps);
  assert.equal(listed.broadcasts.length, 1);
  assert.equal(listed.broadcasts[0].summary.completed, 1);
  assert.equal(listed.broadcasts[0].summary.running, 2);

  // Cancel active targets only (skips already-completed run_1)
  const cancelled = await dispatchFleetBroadcastRpc('fleet.broadcast.cancel', { broadcast_id: started.broadcast_id }, null, 'owner', deps);
  assert.deepEqual(cancelled.cancelled_run_ids, ['run_2', 'run_3']);
  assert.equal(deps.controlled.length, 2);
});

test('Z1-B: fleet.broadcast.start rolls back all BudgetLedger holds on overflow and enforces owner-only governance', async () => {
  const store = makeStore();
  const released = [];
  let reserveCount = 0;
  const deps = makeDeps(store, {
    budgetLedger: {
      createExtensionPort: () => ({
        checkAndReserve({ environment_id }) {
          reserveCount += 1;
          if (reserveCount === 2) throw new Error('budget-exceeded');
          return { release: () => released.push(environment_id), attachRun: () => {} };
        },
      }),
    },
  });

  await assert.rejects(
    () => dispatchFleetBroadcastRpc('fleet.broadcast.start', {
      prompt: 'Migrate config',
      workspace_ids: ['ws_a', 'ws_b'],
      backend: 'claude-code',
    }, null, 'owner', deps),
    /budget-exceeded/,
  );
  assert.deepEqual(released, ['ws_a']);
  assert.equal(deps.liveRuns.size, 0);

  assert.throws(
    () => assertOwnerGovernanceAllowed('fleet.broadcast.start', 'mcp', { principal: 'owner' }),
    /owner-only/,
  );
  assert.throws(
    () => assertOwnerGovernanceAllowed('fleet.broadcast.cancel', 'orchestrator', { principal: 'owner' }),
    /owner-only/,
  );
});

test('Wave Y1 P0-1: worktree-cache blocks secret paths and restricts untrusted .agent-studio.json to build cache dirs', () => {
  for (const bad of ['.env', '.env.local', 'apps/.npmrc', '.aws', '.ssh', 'config/secrets.json', 'certs/server.pem', 'id_rsa']) {
    assert.throws(() => assertSafeCachePath(bad), /unsafe cache path/, `expected reject for ${bad}`);
  }
  const parsed = parseRepoCacheManifest(JSON.stringify({
    shared_cache_paths: ['node_modules', '.env', 'apps/web/.venv', 'custom-untrusted-dir', 'target'],
  }));
  assert.deepEqual(parsed?.paths, ['node_modules', 'apps/web/.venv', 'target']);
});

test('Wave Y1 P1-3, P1-4, P2-2, P2-4: replayEvents tail, pr-merged/last_head_sha, truncated PEM scrub, and audit-hygiene', () => {
  const store = makeStore();
  // P2-2: truncated PEM key without closing END marker
  const scrubbed = scrubCollabText('leaked:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890truncated');
  assert.ok(!scrubbed.includes('MIIEpAIBAAKCAQEA'), 'truncated PEM body must be redacted');
  assert.ok(scrubbed.includes('[REDACTED]'));

  // P1-3: reconcileTaskAutonomy uses journal.replayEvents (tail) and transitions in_progress -> waiting_human
  let flushed = false;
  let capturedAfterSeq = -1;
  let updatedPatch = null;
  const task = { task_id: 't1', title: 'Fix API', status: 'in_progress', run_id: 'run_tail', pr_binding_id: 'prb_1' };
  const assistantTasks = {
    update: (_p, _tid, patch) => { updatedPatch = patch; return { ...task, ...patch }; },
    list: () => [task],
  };
  const rec = reconcileTaskAutonomy('owner', task, {
    store,
    assistantTasks,
    coordinator: { list: () => [{ run_id: 'run_tail', backend: 'codex', state: 'completed', last_seq: 150 }] },
    runLineage: {
      journal: {
        flushEvents: () => { flushed = true; },
        getRun: () => ({ run_id: 'run_tail', backend: 'codex', state: 'completed', last_seq: 150 }),
        replayEvents: (_p, _rid, opts) => {
          capturedAfterSeq = opts.after_seq;
          return { events: [{ seq: 150, data: { text: 'All 42 unit tests passed.' } }] };
        },
      },
    },
  });
  assert.equal(flushed, true);
  assert.equal(capturedAfterSeq, 70);
  assert.equal(rec.transitioned, true);
  assert.ok(updatedPatch.progress_note.includes('All 42 unit tests passed.'));

  // P1-4: reconcilePrEventForTask handles error_code='pr-merged' and distinct last_head_sha values
  const tCi1 = reconcilePrEventForTask('owner', {
    type: 'pr.updated',
    binding_id: 'prb_1',
    binding: { binding_id: 'prb_1', repo: 'org/repo', pr_number: 99, state: 'open', ci_state: 'failing', last_head_sha: 'aaaa11112222' },
  }, { store, assistantTasks });
  const tCi2 = reconcilePrEventForTask('owner', {
    type: 'pr.updated',
    binding_id: 'prb_1',
    binding: { binding_id: 'prb_1', repo: 'org/repo', pr_number: 99, state: 'open', ci_state: 'failing', last_head_sha: 'bbbb33334444' },
  }, { store, assistantTasks });
  const tMerged = reconcilePrEventForTask('owner', {
    type: 'pr.updated',
    binding_id: 'prb_1',
    binding: { binding_id: 'prb_1', repo: 'org/repo', pr_number: 99, state: 'closed', error_code: 'pr-merged', last_head_sha: 'bbbb33334444' },
  }, { store, assistantTasks });
  assert.equal(tCi1, 1);
  assert.equal(tCi2, 1, 'second CI failure on new last_head_sha must NOT be suppressed');
  assert.equal(tMerged, 1, 'error_code=pr-merged must trigger merged notification');

  // P2-4: audit-hygiene read-only & topic classifications
  assert.equal(isReadOnlyRpc('pr.review_guide'), true);
  assert.equal(isReadOnlyRpc('session.models.available'), true);
  assert.equal(MUTATING_RPC_TOPIC.get('mobile.channels.save'), 'notify');
  assert.equal(MUTATING_RPC_TOPIC.get('fleet.broadcast.start'), 'run');
  assert.equal(MUTATING_RPC_TOPIC.get('fleet.broadcast.cancel'), 'run');
});
