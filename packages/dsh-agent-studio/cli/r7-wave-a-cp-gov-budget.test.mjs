import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { createServer as createMcpServer } from './mcp-server.mjs';
import { createOrchestratorTools } from './orchestrator-tools.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';
import { dispatchProjectRpc } from './phase1-rpc.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { BudgetLedger } from './budget-ledger.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createAutopilotRuntime } from './owner-events-wire.mjs';

describe('R7 Wave A (#386) Control Plane Governance & Budget Stop-Bleeding Regressions', () => {
  it('KC-03 / CP-CLI-01 / CP-05: MCP & orchestrator cannot see or call owner-only governance mutations including project.*', async () => {
    const mcp = createMcpServer({ call: async () => ({ ok: true }), allowOrchestrator: true, allowDestructive: true });
    await mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
    const listed = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map(t => t.name);
    for (const forbidden of ['profile_apply', 'host_assign_profile', 'host_bootstrap']) {
      assert.equal(listed.includes(forbidden), false, `MCP must not expose ${forbidden}`);
    }
    const orchNames = createOrchestratorTools({ invoke: async () => ({ ok: true }) }).map(t => t.name);
    for (const forbidden of ['studio_profile_apply', 'studio_host_assign_profile', 'studio_host_bootstrap']) {
      assert.equal(orchNames.includes(forbidden), false, `orchestrator-tools must not expose ${forbidden}`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'r7-gov-'));
    const store = new Store(join(dir, 'db.sqlite'));
    try {
      const projects = new ProjectRegistry({ store });
      const rpc = createRpcDispatcher({
        ctx: { sessions: new Map() },
        store,
        hosts: { list: () => [], get: () => ({ host_id: 'h1', name: 'h1', tags: [] }) },
        workspaces: { list: () => [], get: () => ({ workspace_id: 'w1', host_id: 'h1' }) },
        router: { locate: () => undefined },
        profiles: { assigned: () => null, list: () => [], apply: () => ({ ok: true }) },
        git: { forget: () => {} },
        transfers: { forget: () => {} },
        coordinator: { list: () => [] },
        projects,
      });

      for (const via of ['mcp', 'orchestrator']) {
        for (const [method, input] of [
          ['profile.apply', { name: 'p1', content: {} }],
          ['host.profile', { host_id: 'h1', profile_id: 'p1' }],
          ['host.bootstrap_token', { name: 'h2' }],
          ['project.create', { name: 'Proj A' }],
          ['project.update', { project_id: 'pr1', name: 'x' }],
          ['project.bind_workspace', { project_id: 'pr1', workspace_id: 'w1' }],
          ['project.unbind_workspace', { workspace_id: 'w1' }],
          ['project.archive', { project_id: 'pr1' }],
          ['ops.backup', {}],
        ]) {
          await assert.rejects(
            () => rpc(method, input, undefined, store.principal, via),
            err => err?.code === 'owner-only-governance',
            `expected ${method} via ${via} rejected with owner-only-governance`,
          );
        }
        assert.throws(
          () => dispatchProjectRpc('project.create', { name: 'Direct' }, store.principal, { projects, store, via }),
          err => err?.code === 'owner-only-governance',
        );
      }
      // Owner panel (via=null) and CLI (via='cli') remain permitted.
      const created = await rpc('project.create', { name: 'Owner Proj' }, undefined, store.principal, null);
      assert.equal(created.project.name, 'Owner Proj');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CP-01: Autopilot Coder dispatches through RunLineage + BudgetLedger + Project allowed_host_tags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-ap-cp01-'));
    const store = new Store(join(dir, 'db.sqlite'));
    try {
      const projects = new ProjectRegistry({ store });
      const hostsMap = new Map([
        ['h-gpu', { host_id: 'h-gpu', name: 'gpu', tags: ['gpu'], state: 'ready' }],
        ['h-cpu', { host_id: 'h-cpu', name: 'cpu', tags: ['cpu'], state: 'ready' }],
      ]);
      const wsMap = new Map([
        ['w-gpu', { workspace_id: 'w-gpu', host_id: 'h-gpu', name: 'ws-gpu', state: 'ready' }],
        ['w-cpu', { workspace_id: 'w-cpu', host_id: 'h-cpu', name: 'ws-cpu', state: 'ready' }],
      ]);
      const hosts = { get: (_p, id) => hostsMap.get(id), list: () => [...hostsMap.values()] };
      const workspaces = { get: (_p, id) => wsMap.get(id), list: () => [...wsMap.values()] };
      const proj = projects.create(store.principal, {
        name: 'GPU Project',
        allowed_host_tags: ['gpu'],
        workspace_ids: ['w-gpu', 'w-cpu'],
        budget: { enforce_hard_limit: true, hard_daily_usd: 10 },
      });

      const subs = new Map();
      const runs = new Map();
      const coordinator = {
        runs,
        list: () => [...runs.values()],
        get: (_p, id) => runs.get(id),
        subscribe: (id, fn) => {
          if (!subs.has(id)) subs.set(id, new Set());
          subs.get(id).add(fn);
          return () => subs.get(id)?.delete(fn);
        },
        async dispatchAgentRun(_p, req) {
          const runId = `run-${runs.size + 1}`;
          req.onRunRegistered?.(runId);
          const view = {
            run_id: runId, environment_id: req.environment_id, session_id: req.session_id,
            backend: req.backend, model: req.model || 'gpt-5', state: 'running', last_seq: 0,
          };
          runs.set(runId, view);
          queueMicrotask(() => {
            const uEv = { seq: 1, kind: 'usage', data: { input_tokens: 1000, output_tokens: 500, total_cost_usd: 2.5 } };
            const eEv = { seq: 2, kind: 'exited', data: { state: 'completed', exit_code: 0 } };
            view.state = 'completed';
            view.exit_code = 0;
            view.last_seq = 2;
            for (const fn of subs.get(runId) ?? []) { fn(uEv); fn(eEv); }
          });
          return view;
        },
      };

      const runLineage = new RunLineageStore({ coordinator, workspaces, store });
      const budgetLedger = new BudgetLedger({ store, projects, workspaces, runLineage, coordinator });
      const apRuntime = createAutopilotRuntime({
        store, hosts, workspaces, profiles: { assigned: () => null }, daemons: {}, coordinator,
        runLineage, projects, budgetLedger, credentials: () => ({ get: async () => null }),
      });

      // 1) Disallowed host tag ('cpu' vs allowed ['gpu']) fails closed.
      const badRule = apRuntime.service.createRule(store.principal, {
        name: 'bad-host-rule', trigger_kind: 'manual', target_env_id: 'w-cpu',
        template_kind: 'single_sandbox', template: { prompt: 'do work', coder_backend: 'codex' },
      });
      const badTriggered = await apRuntime.service.triggerManual(store.principal, { rule_id: badRule.rule_id });
      await new Promise(r => setTimeout(r, 40));
      const badRow = store.db.prepare('SELECT state, error_code FROM autopilot_runs WHERE ap_run_id=?').get(badTriggered.ap_run_id);
      assert.equal(badRow.state, 'failed');
      assert.equal(badRow.error_code, 'host-tag-forbidden');

      // 2) Allowed host tag ('gpu') dispatches through RunLineage & meters $2.50 in BudgetLedger!
      const okRule = apRuntime.service.createRule(store.principal, {
        name: 'ok-gpu-rule', trigger_kind: 'manual', target_env_id: 'w-gpu',
        template_kind: 'single_sandbox', template: { prompt: 'do work', coder_backend: 'codex' },
      });
      const okTriggered = await apRuntime.service.triggerManual(store.principal, { rule_id: okRule.rule_id });
      await new Promise(r => setTimeout(r, 60));
      const okRow = store.db.prepare('SELECT state, coder_run_id FROM autopilot_runs WHERE ap_run_id=?').get(okTriggered.ap_run_id);
      assert.equal(okRow.state, 'completed');
      assert.ok(okRow.coder_run_id);

      const spend = budgetLedger.getRemoteRunSpend(store.principal, { project_id: proj.project_id });
      assert.equal(spend.today_usd, 2.5, 'Autopilot Coder spend must be metered in Project BudgetLedger');

      // CP-02 / CP-CLI-03: Removing/unbinding the workspace MUST NOT zero out Project spend!
      projects.unbindWorkspace(store.principal, 'w-gpu');
      wsMap.delete('w-gpu');
      runLineage.pruneWorkspace('w-gpu');
      const spendAfterCleanup = budgetLedger.getRemoteRunSpend(store.principal, { project_id: proj.project_id });
      assert.equal(spendAfterCleanup.today_usd, 2.5, 'Project spend must remain $2.50 after workspace unbind & worktree cleanup');

      apRuntime.dispose();
      runLineage.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
