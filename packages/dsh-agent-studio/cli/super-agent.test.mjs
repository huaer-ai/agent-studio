import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../store.mjs';
import { ORCHESTRATOR_TOOL_NAMES, createOrchestratorTools } from './orchestrator-tools.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import {
  SUPER_AGENT_PRESET_ID,
  buildSuperAgentAllowlist,
  buildSuperAgentPresetDefinition,
  createSuperAgentGuard,
  defaultSkillsDir,
  getSuperAgentStatus,
} from './super-agent.mjs';
import { buildPaletteCommands, filterPaletteCommands } from '../client/command-palette.mjs';
import { startDsh } from '../../../scripts/dev/dsh-process.mjs';
import { REPO } from '../../../scripts/dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const skipLiveDsh = !existsSync(join(sdk, 'lib/bin.js')) || !existsSync(join(modules, '@deepseek-ai/dsh-ssh/lib/helper.js'))
  ? 'requires pinned DSH SDK and SSH packages'
  : false;

describe('DSH Super Agent (preset-super-agent) allowlist, Skill, guardrails & live dsh activation', () => {
  it('builds a strict I3 tool allowlist (all studio_* + safe orchestration tools, zero central-host bash/fs)', () => {
    const allow = buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES);
    const set = new Set(allow);
    for (const tool of ['studio_host_select', 'studio_workspace_create', 'studio_agent_dispatch', 'studio_agent_wait', 'studio_agent_diff', 'studio_agent_usage', 'studio_verifier_run', 'studio_harness_list', 'studio_super_agent_status']) {
      assert.ok(set.has(tool), `allowlist must include ${tool}`);
    }
    for (const nativeTool of ['todo_write', 'ask_user_question', 'exit_plan_mode', 'create_goal', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'skill', 'subagent', 'studio_sandbox_subagent', 'studio_sandbox_batch', 'team_task_create']) {
      assert.ok(set.has(nativeTool), `allowlist must include safe native tool ${nativeTool}`);
    }
    for (const forbidden of [
      'bash', 'pwsh', 'read', 'write', 'edit', 'str_replace_editor', 'grep', 'glob', 'terminal',
      'workflow', 'studio_sandbox_workflow', 'web_fetch',
      'studio_profile_apply', 'studio_host_assign_profile', 'studio_host_bootstrap',
    ]) {
      assert.ok(!set.has(forbidden), `allowlist must NEVER include forbidden tool ${forbidden}`);
    }

    const def = buildSuperAgentPresetDefinition({ studioToolNames: ORCHESTRATOR_TOOL_NAMES });
    assert.equal(def.id, SUPER_AGENT_PRESET_ID);
    const wdRow = def.plugins.find(p => p.name === '@deepseek-ai/dsh-working-directory-context');
    assert.equal(wdRow?.config?.required, false, 'super-agent must not require a central local folder');
    assert.ok(!def.plugins.some(p => /tool-(bash|pwsh|fs|str-replace-editor|terminal|workflow)|workflow-ptc/.test(p.name)));
    assert.ok(def.plugins.some(p => p.name === '@deepseek-ai/dsh-tool-schedule'), 'super-agent mounts dsh-tool-schedule for Q14 reminders');
    const webRow = def.plugins.find(p => p.name === '@deepseek-ai/dsh-tool-web');
    assert.equal(webRow?.config?.fetch, false, 'super-agent must disable central-host web_fetch SSRF');

    const skillPath = join(defaultSkillsDir(), 'studio-super-agent', 'SKILL.md');
    assert.ok(existsSync(skillPath), 'bundled studio-super-agent SKILL.md must exist');
    const skillText = readFileSync(skillPath, 'utf8');
    assert.ok(skillText.length > 500 && skillText.length < 8192, 'SKILL.md must fit under dsh 8192-char tool pruner threshold');
    assert.match(skillText, /name:\s*studio-super-agent/);

    const called = [];
    const items = buildPaletteCommands({ isZh: true, handlers: { startSuperAgent: () => called.push('super') } });
    const hits = filterPaletteCommands(items, 'super agent');
    assert.equal(hits[0].id, 'act-super-agent');
    hits[0].run();
    assert.deepEqual(called, ['super']);
  });

  it('enforces #162 self-approval refusal, concurrency cap, and hard USD budget cap inside super-agent sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-super-guard-'));
    const store = new Store(join(dir, 'studio.sqlite'), 'owner-super');
    try {
      const lineage = new RunLineageStore({ store });
      const running = [
        { run_id: 'r1', environment_id: 'w1', session_id: 's1', backend: 'claude-code', state: 'running', pending_approval_id: 'ap-1' },
        { run_id: 'r2', environment_id: 'w2', session_id: 's2', backend: 'codex', state: 'running' },
      ];
      lineage.recordDispatched(store.principal, running[0]);
      lineage.recordEvent('r1', { seq: 1, kind: 'usage', data: { input_tokens: 5000, output_tokens: 1000, cost_usd: 1.5, cumulative: true } });

      const coordinator = {
        list: () => running,
        get: (_p, id) => running.find(r => r.run_id === id),
      };
      const ctx = { agentPresets: { presetForSession: sess => sess?.preset ?? null } };
      const guard = createSuperAgentGuard({
        ctx, coordinator, runLineage: lineage, store, principal: store.principal,
        limits: { maxConcurrentRuns: 2, softCostUsd: 1, hardCostUsd: 5 },
      });
      const tools = new Map(createOrchestratorTools({ invoke: async () => ({ ok: true }), assertAllowed: guard }).map(t => [t.name, t]));
      const superExec = { agent: { session: { preset: 'super-agent' } } };
      const stdExec = { agent: { session: { preset: 'standard' } } };

      // 1) #162: Super Agent CANNOT self-allow an approval prompt, send stdin while approval is pending,
      //    release held Autopilot/PR runs, or mutate owner-only profiles/bootstrap tokens.
      await assert.rejects(
        () => tools.get('studio_agent_control').execute({ op_id: 'op-1', run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'allow' }, superExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      await assert.rejects(
        () => tools.get('studio_agent_control').execute({ op_id: 'op-2', run_id: 'r1', command: 'input', text: 'yes' }, superExec),
        err => err?.code === 'approval-pending',
      );
      assert.equal(tools.has('studio_profile_apply'), false, 'owner-only studio_profile_apply must not be registered');
      assert.equal(tools.has('studio_host_assign_profile'), false, 'owner-only studio_host_assign_profile must not be registered');
      assert.equal(tools.has('studio_host_bootstrap'), false, 'owner-only studio_host_bootstrap must not be registered');
      assert.throws(
        () => guard(superExec, { method: 'profile.apply', name: 'studio_profile_apply', args: { name: 'p', content: {} } }),
        err => err?.code === 'super-agent-governance-forbidden',
      );
      assert.throws(
        () => guard(superExec, { method: 'project.create', name: 'project.create', args: { name: 'p' } }),
        err => err?.code === 'super-agent-governance-forbidden',
      );
      await assert.rejects(
        () => tools.get('studio_autopilot_trigger').execute({ rule_id: 'ap-1', ap_run_id: 'apr-1' }, superExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      await assert.rejects(
        () => tools.get('studio_pr_control').execute({ binding_id: 'b-1', command: 'trigger_fix' }, superExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      await assert.rejects(
        () => tools.get('studio_pr_control').execute({ binding_id: 'b-1', command: 'reset_budget' }, superExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      await tools.get('studio_agent_control').execute({ op_id: 'op-3', run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'deny' }, superExec);
      await tools.get('studio_agent_control').execute({ op_id: 'op-4', run_id: 'r1', command: 'interrupt' }, superExec);
      // Standard mode MUST also respect #162 self-approval & governance guardrails (only Super Agent concurrency/USD caps are scoped to super-agent).
      await assert.rejects(
        () => tools.get('studio_agent_control').execute({ op_id: 'op-5', run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'allow' }, stdExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      assert.throws(
        () => guard(stdExec, { method: 'profile.apply', name: 'studio_profile_apply', args: { name: 'p', content: {} } }),
        err => err?.code === 'super-agent-governance-forbidden',
      );
      await tools.get('studio_agent_control').execute({ op_id: 'op-5b', run_id: 'r1', command: 'interrupt' }, stdExec);

      // 2) Concurrency cap reached (2/2 running) -> blocks dispatch AND verifier.run
      await assert.rejects(
        () => tools.get('studio_agent_dispatch').execute({ op_id: 'op-6', environment_id: 'w1', session_id: 's3', backend: 'claude-code', prompt: 'hi' }, superExec),
        err => err?.code === 'super-agent-concurrency-limit',
      );
      await assert.rejects(
        () => tools.get('studio_verifier_run').execute({ workspace_id: 'w1' }, superExec),
        err => err?.code === 'super-agent-concurrency-limit',
      );

      // 3) Drop concurrency below limit, exceed hard USD budget -> blocks dispatch with super-agent-budget-exceeded
      running.pop();
      lineage.recordEvent('r1', { seq: 2, kind: 'usage', data: { input_tokens: 50000, output_tokens: 10000, cost_usd: 5.2, cumulative: true } });
      await assert.rejects(
        () => tools.get('studio_agent_dispatch').execute({ environment_id: 'w1', session_id: 's3', backend: 'claude-code', prompt: 'hi' }, superExec),
        err => err?.code === 'super-agent-budget-exceeded',
      );

      const st = getSuperAgentStatus({
        registered: true, coordinator, runLineage: lineage, principal: store.principal,
        limits: { maxConcurrentRuns: 2, softCostUsd: 1, hardCostUsd: 5 },
      });
      assert.equal(st.preset_id, 'super-agent');
      assert.equal(st.registered, true);
      assert.equal(st.active_runs, 1);
      assert.equal(st.pending_approvals, 1);
      assert.equal(st.fleet_cost_usd, 5.2);
      assert.equal(st.soft_budget_reached, true);
      assert.equal(st.hard_budget_reached, true);
      assert.equal(st.approval_self_allow, false);
      assert.equal(st.central_host_writes, false);
      lineage.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers super-agent cleanly inside a real dsh 0.3.0-rc.4 process with zero broken/failed/leaked rows', { skip: skipLiveDsh, timeout: 90000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'as-super-live-'));
    let dsh;
    t.after(async () => {
      try { await dsh?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
    });
    dsh = await startDsh({ root, sdk, modules, env: { AGENT_STUDIO_DIAGNOSTICS: '1' } });
    // Wait briefly if async preset activation is settling after ready.json
    let st = await dsh.rpc('super_agent.status', {});
    for (let i = 0; i < 30 && !st.registered && !st.broken; i += 1) {
      await new Promise(r => setTimeout(r, 150));
      st = await dsh.rpc('super_agent.status', {});
    }
    assert.equal(st.preset_id, 'super-agent');
    assert.equal(st.broken, undefined, `super-agent preset failed to mount: ${st.broken}\n${dsh.log().slice(-2000)}`);
    assert.equal(st.registered, true, `expected super-agent preset registered; status=${JSON.stringify(st)}`);
    assert.equal(st.subagent_provider, 'studio-sandbox');
    assert.equal(st.subagent_provider_registered, true, `expected studio-sandbox subagent provider registered; status=${JSON.stringify(st)}`);
    assert.equal(st.subagent_provider_error, undefined);
    assert.equal(st.approval_self_allow, false);
    assert.equal(st.central_host_writes, false);

    // Verify dsh's own agentPresets.list() and read() expose super-agent with zero broken diagnostic!
    const roster = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'list', args: {} });
    const entry = roster?.presets?.find(p => p.id === 'super-agent');
    assert.ok(entry, `super-agent missing from dsh agentPresets.list(): ${JSON.stringify(roster)}`);
    assert.equal(entry.broken, undefined, `dsh reported super-agent broken: ${entry.broken}`);
    assert.equal(entry.name, 'Super Agent');

    const doc = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'read', args: { agentPreset: 'super-agent' } });
    assert.match(String(doc?.content ?? ''), /dsh-tool-registry-native/);
    assert.match(String(doc?.content ?? ''), /studio_agent_dispatch/);
    assert.match(String(doc?.content ?? ''), /studio_sandbox_subagent/);
    assert.match(String(doc?.content ?? ''), /studio_sandbox_batch/);
    assert.match(String(doc?.content ?? ''), /studio-sandbox/);
    assert.doesNotMatch(String(doc?.content ?? ''), /dsh-tool-bash/);
    assert.doesNotMatch(String(doc?.content ?? ''), /dsh-tool-fs/);
    assert.match(String(doc?.content ?? ''), /dsh-tool-schedule/);
    assert.doesNotMatch(String(doc?.content ?? ''), /dsh-workflow-ptc/);

    // Verify a workspace-less session binds cleanly to super-agent preset!
    const created = await dsh.rpc('diag.native', { namespace: 'session', method: 'create', args: { request: { agentPreset: 'super-agent' } } });
    assert.ok(created?.sessionId, `expected sessionId from workspace-less session.create: ${JSON.stringify(created)}`);
    const selected = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'select', args: { agentId: created.sessionId, agentPreset: 'super-agent' } });
    assert.equal(selected, 'super-agent');
    const composed = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'composed', args: { agentId: created.sessionId } });
    assert.equal(composed, 'super-agent');

    // End-to-end real tool execution inside the live super-agent session:
    // 1) Central-host bash, workflow (PTC eval), web_fetch, and governance mutations are mechanically refused!
    for (const [toolName, toolArgs] of [
      ['bash', { command: 'echo oops' }],
      ['workflow', { meta: { name: 'x', description: 'x' }, script: 'return 1;' }],
      ['web_fetch', { url: 'http://127.0.0.1:80' }],
      ['studio_profile_apply', { name: 'p', content: {} }],
    ]) {
      const attempt = await dsh.rpc('diag.tool', { session_id: created.sessionId, name: toolName, args: toolArgs });
      assert.equal(attempt.is_error, true, `super-agent must mechanically refuse ${toolName}`);
    }

    // 2) `studio_super_agent_status` runs cleanly and reports studio-sandbox provider registered
    const statusCall = await dsh.rpc('diag.tool', { session_id: created.sessionId, name: 'studio_super_agent_status', args: {} });
    assert.equal(statusCall.is_error, false, `studio_super_agent_status failed: ${JSON.stringify(statusCall)}`);
    assert.equal(statusCall.value?.subagent_provider_registered, true);

    // 3) `studio_sandbox_subagent` actually routes through dsh's SubagentRuntime -> our studio-sandbox provider (fail-closed with no ready workspace)
    const sbCall = await dsh.rpc('diag.tool', {
      session_id: created.sessionId,
      name: 'studio_sandbox_subagent',
      args: { description: 'smoke check', prompt: 'run unit tests' },
    });
    assert.equal(sbCall.is_error, true);
    assert.match(JSON.stringify(sbCall.content), /no ready Agent Studio workspace\/sandbox available/);

    // 4) Zero-eval `studio_sandbox_batch` routes through dsh's SubagentRuntime -> studio-sandbox cleanly!
    const batchCall = await dsh.rpc('diag.tool', {
      session_id: created.sessionId,
      name: 'studio_sandbox_batch',
      args: { tasks: [{ label: 'smoke-1', prompt: 'run unit tests' }] },
    });
    assert.equal(batchCall.is_error, false, `studio_sandbox_batch failed: ${JSON.stringify(batchCall)}`);
    assert.equal(batchCall.value?.total, 1);
    assert.equal(batchCall.value?.failed, 1);
    assert.match(batchCall.value?.results?.[0]?.diagnostic ?? '', /no ready Agent Studio workspace\/sandbox available/);
  });
});
