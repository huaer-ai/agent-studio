import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../store.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { RunJournal } from './run-journal.mjs';
import { dispatchV07Rpc, isV07Rpc } from './v07-rpc.mjs';
import { aggregateFleetUsage, extractEventUsage, summarizeRunUsage } from './run-usage.mjs';
import { PHASE_B_COMMANDS } from './phase-b-commands.mjs';
import { PHASE_B_TOOL_SPECS } from './phase-b-tools.mjs';
import { parseArgs } from './args.mjs';

describe('v0.8 Per-Run & Fleet Usage, Cost & Duration Aggregation', () => {
  it('extracts metrics across Claude result, Codex turn.completed, OpenCode step_finish, and daemon usage without double-counting', () => {
    const claude = extractEventUsage({
      kind: 'assistant_delta',
      data: {
        type: 'result',
        total_cost_usd: 0.042,
        duration_ms: 15000,
        num_turns: 3,
        usage: { input_tokens: 1200, output_tokens: 400, cache_read_input_tokens: 800 },
      },
    });
    assert.equal(claude.input_tokens, 1200);
    assert.equal(claude.output_tokens, 400);
    assert.equal(claude.cache_read_tokens, 800);
    assert.equal(claude.total_tokens, 2400);
    assert.equal(claude.cost_usd, 0.042);
    assert.equal(claude.cumulative, true);

    const codex = extractEventUsage({
      kind: 'usage',
      data: { input_tokens: 500, output_tokens: 150, cache_read_tokens: 100 },
    });
    assert.equal(codex.total_tokens, 750);
    assert.equal(codex.cumulative, false);

    const opencode = extractEventUsage({
      kind: 'assistant_delta',
      data: { type: 'step_finish', part: { cost: 0.015, tokens: { input: 300, output: 100, cache: { read: 50, write: 20 } } } },
    });
    assert.equal(opencode.total_tokens, 470);
    assert.equal(opencode.cost_usd, 0.015);

    assert.equal(extractEventUsage({ kind: 'usage', data: { input_tokens: -10 } }), null);

    // Mixed incremental turns + final cumulative result takes max (never double-counts)
    const sum = summarizeRunUsage({
      started_at: '2026-12-20T05:00:00.000Z',
      finished_at: '2026-12-20T05:01:30.000Z',
      state: 'completed',
      events: [
        { kind: 'tool_call', data: { name: 'Bash' } },
        { kind: 'usage', data: { input_tokens: 400, output_tokens: 100, cost_usd: 0.01 } },
        { kind: 'tool_call', data: { name: 'Read' } },
        { kind: 'usage', data: { input_tokens: 500, output_tokens: 200, cost_usd: 0.02 } },
        { kind: 'usage', data: { input_tokens: 900, output_tokens: 300, cost_usd: 0.03, cumulative: true } },
      ],
    });
    assert.equal(sum.input_tokens, 900);
    assert.equal(sum.output_tokens, 300);
    assert.equal(sum.total_tokens, 1200);
    assert.equal(sum.cost_usd, 0.03);
    assert.equal(sum.tool_calls, 2);
    assert.equal(sum.duration_ms, 90_000);
    assert.equal(sum.has_usage, true);
  });

  it('persists usage in Schema 19 run_events across restarts and serves agent.usage RPC + CLI + Orchestrator tool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v08-usage-'));
    const store = new Store(join(dir, 'studio.sqlite'), 'owner-v08');
    const principal = store.principal;
    try {
      const wsMap = new Map([
        ['ws-1', { workspace_id: 'ws-1', host_id: 'host-a', name: 'api' }],
        ['ws-2', { workspace_id: 'ws-2', host_id: 'host-b', name: 'web' }],
      ]);
      const lineage = new RunLineageStore({ store, workspaces: { get: (_p, id) => wsMap.get(id) } });
      lineage.recordDispatched(principal, {
        run_id: 'run-u1', environment_id: 'ws-1', session_id: 's1', backend: 'claude-code', model: 'claude-sonnet-4-6', state: 'running',
      });
      lineage.recordEvent('run-u1', { seq: 1, kind: 'tool_call', data: { name: 'Read' } });
      lineage.recordEvent('run-u1', { seq: 2, kind: 'usage', data: { input_tokens: 2000, output_tokens: 500, cost_usd: 0.025, cumulative: true } });
      lineage.recordEvent('run-u1', { seq: 3, kind: 'exited', data: { exit_code: 0 } });

      lineage.recordDispatched(principal, {
        run_id: 'run-u2', environment_id: 'ws-2', session_id: 's2', backend: 'harness:grok-build', model: 'grok-3', state: 'running',
      });
      lineage.recordEvent('run-u2', { seq: 1, kind: 'usage', data: { input_tokens: 1000, output_tokens: 300, cost_usd: 0.012 } });
      lineage.dispose();

      // Rehydrate across simulated restart
      const freshJournal = new RunJournal({ store });
      const freshLineage = new RunLineageStore({ store });
      assert.equal(isV07Rpc('agent.usage'), true);

      const single = await dispatchV07Rpc('agent.usage', { run_id: 'run-u1' }, null, principal, { runLineage: freshLineage });
      assert.equal(single.usage_summary.total_tokens, 2500);
      assert.equal(single.usage_summary.cost_usd, 0.025);
      assert.equal(single.usage_summary.tool_calls, 1);

      const fleet = await dispatchV07Rpc('agent.usage', {}, null, principal, { runLineage: freshLineage });
      assert.equal(fleet.totals.run_count, 2);
      assert.equal(fleet.totals.total_tokens, 3800);
      assert.equal(fleet.totals.cost_usd, 0.037);
      assert.equal(fleet.totals.by_host.length, 2);
      assert.equal(fleet.totals.by_backend.length, 2);

      const hostOnly = await dispatchV07Rpc('agent.usage', { host_id: 'host-b' }, null, principal, { runLineage: freshLineage });
      assert.equal(hostOnly.totals.run_count, 1);
      assert.equal(hostOnly.totals.total_tokens, 1300);

      // CLI command wiring
      const calls = [];
      const cmd = PHASE_B_COMMANDS['agent usage'];
      const parsed = parseArgs(['--run', 'run-u1'], cmd.spec);
      await cmd.run(parsed, { call: async (m, p) => { calls.push([m, p]); return { ok: true }; } });
      assert.deepEqual(calls, [['agent.usage', { run_id: 'run-u1' }]]);

      // Orchestrator tool spec
      assert.ok(PHASE_B_TOOL_SPECS.some(s => s.name === 'studio_agent_usage' && s.method === 'agent.usage'));

      const agg = aggregateFleetUsage(freshJournal.listHistory(principal));
      assert.equal(agg.total_tokens, 3800);
      freshLineage.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
