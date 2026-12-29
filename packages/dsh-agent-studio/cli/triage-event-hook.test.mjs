// Tests for live event -> Layer 1 Triage auto-wiring, WorkflowEngine events, SSE topic broadcast,
// Layer 1/2/3 CLI subcommands, table output, and MCP orchestrator tools.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../store.mjs';
import { AssistantTriageService, PlaybookRegistry, WorkflowEngine } from '../../agent-studio-extensions/index.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { attachTriageEventHook } from './triage-event-hook.mjs';
import { publishMutatingRpcEvent, wireOwnerEvents } from './owner-events-wire.mjs';
import { isReadOnlyRpc } from './audit-hygiene.mjs';
import { execute, USAGE } from './commands.mjs';
import { formatResult } from './output.mjs';
import { createServer } from './mcp-server.mjs';

const flush = (ms = 25) => new Promise(r => setTimeout(r, ms));

describe('Live Event-to-Triage Auto-Wiring, Workflow Events & 3-Layer CLI/MCP', () => {
  it('auto-ingests failed runs, PR awaiting_human/CI failures, Autopilot & Workflow events into AssistantTriage without blocking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-triage-hook-'));
    const store = new Store(join(dir, 'studio.sqlite'), 'owner-hook');
    try {
      const projects = new ProjectRegistry({ store });
      const proj = projects.create(store.principal, { name: 'alpha', workspace_ids: ['ws-1'] });
      const assistantTriage = new AssistantTriageService({ store });

      const coordListeners = [];
      const prListeners = [];
      const apListeners = [];
      const wfListeners = [];
      const published = [];

      const hub = { publish: ev => published.push(ev) };
      const coordinator = { subscribeAll: fn => { coordListeners.push(fn); return () => {}; } };
      const prReactions = { onEvent: fn => { prListeners.push(fn); return () => {}; } };
      const autopilot = { onEvent: fn => { apListeners.push(fn); return () => {}; } };
      const workflowEngine = { onEvent: fn => { wfListeners.push(fn); return () => {}; } };

      const unhook = attachTriageEventHook({
        principal: store.principal, assistantTriage, projects, coordinator, prReactions, autopilot, workflowEngine, hub,
      });

      // 1) Successful run exit & deliberate user interrupt (exit 130) must NOT create triage items
      coordListeners[0]({ kind: 'exited', run_id: 'r-ok', data: { exit_code: 0 } }, { run_id: 'r-ok', environment_id: 'ws-1', state: 'completed', backend: 'codex' });
      coordListeners[0]({ kind: 'exited', run_id: 'r-int', data: { exit_code: 130, state: 'interrupted' } }, { run_id: 'r-int', environment_id: 'ws-1', state: 'interrupted', backend: 'codex' });
      // 2) Failed run exit with multiline/long label MUST sanitize title & resolve project_id
      coordListeners[0]({ kind: 'exited', run_id: 'r-bad', data: { exit_code: 1, error: 'test failure' } }, { run_id: 'r-bad', environment_id: 'ws-1', state: 'failed', backend: 'claude-code', label: `fix-auth\n${'x'.repeat(220)}` });
      // 3) Paused / closed / reacting PR with failing CI must NOT spawn spurious alerts; awaiting_human & watching+failing MUST
      prListeners[0]({ type: 'pr.updated', binding_id: 'prb-paused', binding: { binding_id: 'prb-paused', environment_id: 'ws-1', repo: 'org/repo', pr_number: 40, state: 'paused', ci_state: 'failing', error_code: 'paused-by-owner', last_head_sha: 'aaa111' } });
      prListeners[0]({ type: 'pr.updated', binding_id: 'prb-closed', binding: { binding_id: 'prb-closed', environment_id: 'ws-1', repo: 'org/repo', pr_number: 41, state: 'closed', ci_state: 'failing', error_code: 'unbound', last_head_sha: 'bbb222' } });
      prListeners[0]({ type: 'pr.updated', binding_id: 'prb-1', binding: { binding_id: 'prb-1', environment_id: 'ws-1', repo: 'org/repo', pr_number: 42, state: 'awaiting_human', error_code: 'pr-protected-path-modified', last_head_sha: 'abc1234' } });
      // 4) Autopilot held using real formatRunRow `coder_env_id` resolves project_id
      apListeners[0]({ type: 'run_awaiting_human', rule_id: 'apr-1', run: { ap_run_id: 'aprun-1', coder_env_id: 'ws-1', state: 'awaiting_human', trigger_kind: 'webhook', summary: 'untrusted sender' } });

      await flush(40);
      const items = assistantTriage.listTriage(store.principal, { state: 'open', limit: 50 });
      assert.equal(items.length, 3, `expected exactly 3 triaged items (failed run + awaiting PR + held autopilot), got ${items.length}`);
      assert.ok(items.some(i => i.source_kind === 'run_terminal' && i.project_id === proj.project_id && /fix-auth/.test(i.title) && i.title.length <= 200));
      assert.ok(items.some(i => i.source_kind === 'pr_event' && i.priority === 'urgent'));
      assert.ok(items.some(i => i.source_kind === 'autopilot' && i.environment_id === 'ws-1' && i.project_id === proj.project_id));
      assert.ok(!items.some(i => /#40|#41|r-int/.test(i.title)), 'paused/closed PRs and interrupted runs must not triage');
      assert.ok(published.some(e => e.topic === 'assistant' && e.action === 'triage_ingested'));

      // Duplicate in-flight / window event must deduplicate
      const beforeCount = assistantTriage.listTriage(store.principal, { state: 'open', limit: 50 }).length;
      coordListeners[0]({ kind: 'exited', run_id: 'r-bad', data: { exit_code: 1 } }, { run_id: 'r-bad', environment_id: 'ws-1', state: 'failed', backend: 'claude-code', label: 'fix-auth' });
      await flush(30);
      const afterCount = assistantTriage.listTriage(store.principal, { state: 'open', limit: 50 }).length;
      assert.equal(afterCount, beforeCount, 'duplicate run_fail event must deduplicate');

      // Workflow sleeping fires cleanly when queue is idle
      wfListeners[0]({ type: 'workflow_sleeping', workflow_run_id: 'wfr-idle', project_id: proj.project_id, environment_id: 'ws-1', stage_id: 'signoff', checkpoint_id: 'hcp-9', title: 'Overnight Sign-Off' });
      await flush(30);
      const latest = assistantTriage.listTriage(store.principal, { state: 'open', limit: 50 });
      assert.ok(latest.some(i => /Overnight Sign-Off/.test(i.title) && i.project_id === proj.project_id));

      unhook();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires WorkflowEngine onEvent into ownerEvents SSE and broadcasts 3-layer mutating RPCs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wf-sse-'));
    const store = new Store(join(dir, 'studio.sqlite'), 'owner-wf');
    try {
      const assistantTriage = new AssistantTriageService({ store });
      const playbooks = new PlaybookRegistry({ store });
      const workflowEngine = new WorkflowEngine({
        store, playbooks,
        checkpoints: {
          park: (p, opts) => assistantTriage.parkCheckpoint(p, opts),
          resume: (p, id, opts) => assistantTriage.resumeCheckpoint(p, id, opts),
          cancel: (p, id) => assistantTriage.cancelCheckpoint(p, id),
        },
        dispatchAgent: async () => ({ run_id: 'r-wf-1' }),
        waitForRun: async () => ({ ok: true, summary: 'done', costUsd: 0.01 }),
        runVerifier: async () => ({ verdict: 'pass', summary: 'verified' }),
      });

      const events = [];
      const hub = { publish: ev => events.push(ev) };
      const unhook = wireOwnerEvents({
        principal: store.principal, store, workflowEngine, assistantTriage, hub,
      });

      const started = await workflowEngine.startWorkflow(store.principal, {
        playbook_id: 'default-general', environment_id: 'ws-1', goal: 'Test SSE wiring',
      });
      await flush(60);

      assert.ok(events.some(e => e.topic === 'workflow' && e.action === 'stage_completed' && e.resource_id === started.workflow.workflow_run_id));
      assert.ok(events.some(e => e.topic === 'workflow' && e.action === 'workflow_sleeping' && e.resource_id === started.workflow.workflow_run_id));

      // Verify publishMutatingRpcEvent & isReadOnlyRpc
      assert.equal(isReadOnlyRpc('triage.digest'), true);
      assert.equal(isReadOnlyRpc('workflow.start'), false);
      publishMutatingRpcEvent(hub, 'project.create', {}, { project: { project_id: 'prj-1' } });
      publishMutatingRpcEvent(hub, 'memory.put', {}, { entry: { memory_id: 'mem-1' } });
      publishMutatingRpcEvent(hub, 'workflow.start', {}, { workflow: { workflow_run_id: 'wfr-x' } });
      assert.ok(events.some(e => e.topic === 'project' && e.resource_id === 'prj-1'));
      assert.ok(events.some(e => e.topic === 'assistant' && e.resource_id === 'mem-1'));
      assert.ok(events.some(e => e.topic === 'workflow' && e.resource_id === 'wfr-x'));

      unhook();
      workflowEngine.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('translates 3-layer CLI commands, enforces --yes on destructive ops, formats tables, and exposes MCP orchestrator tools', async () => {
    const calls = [];
    const io = {
      call: async (method, payload) => { calls.push([method, payload]); return { ok: true }; },
      readText: async () => JSON.stringify({ schema_version: 1, playbook_id: 'p1', name: 'P1', stages: [] }),
    };

    await execute(['project', 'create', '--name', 'core', '--tag', 'linux', '--hard-daily-usd', '15', '--enforce-hard'], io);
    await execute(['project', 'bind', 'prj-1', 'ws-1'], io);
    await execute(['budget', 'status', '--project', 'prj-1'], io);
    await execute(['memory', 'put', '--key', 'style', '--value', 'concise', '--category', 'preference'], io);
    await execute(['triage', 'digest', '--max-items', '5'], io);
    await execute(['checkpoint', 'resume', 'hcp-1', '--allow-head-drift'], io);
    await execute(['playbook', 'register', '--file', 'pb.json'], io);
    await execute(['workflow', 'start', '--goal', 'Ship v2', '--playbook', 'default-general', '--workspace', 'ws-1'], io);
    await execute(['workflow', 'resume', 'wfr-1'], io);

    assert.deepEqual(calls.map(c => c[0]), [
      'project.create', 'project.bind_workspace', 'budget.ledger.status',
      'memory.put', 'triage.digest', 'checkpoint.resume',
      'playbook.register', 'workflow.start', 'workflow.resume',
    ]);
    assert.equal(calls[0][1].budget.hard_daily_usd, 15);
    assert.equal(calls[0][1].budget.enforce_hard_limit, true);
    assert.equal(calls[5][1].allow_head_drift, true);

    await assert.rejects(() => execute(['project', 'archive', 'prj-1'], io), /--yes/);
    await assert.rejects(() => execute(['memory', 'remove', 'mem-1'], io), /--yes/);
    await assert.rejects(() => execute(['playbook', 'remove', 'p1'], io), /--yes/);
    await assert.rejects(() => execute(['project', 'create', '--name', 'x', '--hard-daily-usd', ''], io), /non-negative number/);
    await assert.rejects(() => execute(['project', 'update', 'prj-1', '--enforce-hard', '--no-enforce-hard'], io), /cannot specify both/);

    assert.match(USAGE, /project create/);
    assert.match(USAGE, /triage digest/);
    assert.match(USAGE, /workflow start/);

    // Table formatters
    assert.match(formatResult(['project', 'list'], { projects: [{ project_id: 'prj-1', name: 'core', state: 'active', workspace_ids: ['ws-1'], allowed_host_tags: ['linux'] }] }, 'table'), /PROJECT ID/);
    assert.match(formatResult(['budget', 'status'], { scope: 'global', today_usd: 1.25, month_usd: 4.5, ledger_month_usd: 0.5, remote_month_usd: 4 }, 'table'), /LEDGER MO/);
    assert.match(formatResult(['playbook', 'list'], { playbooks: [{ playbook_id: 'default-general', builtin: true, roles: { a: {} }, stages: [{}], constraints: { max_budget_usd: 10 }, name: 'Default' }] }, 'table'), /default-general/);
    assert.match(formatResult(['workflow', 'list'], { workflows: [{ workflow_run_id: 'wfr-1', playbook_id: 'default-general', status: 'sleeping_awaiting_human', current_stage_id: 'signoff', goal: 'Ship' }] }, 'table'), /WORKFLOW ID/);

    // MCP orchestrator tools
    const mcpCalls = [];
    const srv = createServer({
      allowOrchestrator: true,
      call: async (m, p) => { mcpCalls.push([m, p]); return { ok: true }; },
    });
    await srv.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 't', version: '1' }, capabilities: {} } });
    const listRes = await srv.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = new Set(listRes.result.tools.map(t => t.name));
    for (const expected of ['project_list', 'budget_status', 'triage_digest', 'playbook_list', 'workflow_list', 'workflow_get', 'workflow_start', 'workflow_cancel']) {
      assert.ok(names.has(expected), `MCP orchestrator tier must include ${expected}`);
    }
    const deniedCancel = await srv.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workflow_cancel', arguments: { workflow_run_id: 'wfr-1', confirm: false } } });
    assert.equal(deniedCancel.result.isError, true, 'workflow_cancel must require confirm: true');
    const okCancel = await srv.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workflow_cancel', arguments: { workflow_run_id: 'wfr-1', confirm: true } } });
    assert.ok(!okCancel.result.isError);
    assert.deepEqual(mcpCalls[0], ['workflow.cancel', { workflow_run_id: 'wfr-1' }]);
    const okMulti = await srv.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'workflow_start', arguments: { goal: 'Line 1\nLine 2\tindented', environment_id: 'ws-1' } } });
    assert.ok(!okMulti.result.isError, 'MCP workflow_start must allow multiline goal');
  });
});
