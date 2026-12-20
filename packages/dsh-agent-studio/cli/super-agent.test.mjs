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
    for (const nativeTool of ['todo_write', 'ask_user_question', 'exit_plan_mode', 'create_goal', 'schedule_create', 'skill', 'subagent', 'workflow', 'team_task_create']) {
      assert.ok(set.has(nativeTool), `allowlist must include safe native tool ${nativeTool}`);
    }
    for (const forbidden of ['bash', 'pwsh', 'read', 'write', 'edit', 'str_replace_editor', 'grep', 'glob', 'terminal']) {
      assert.ok(!set.has(forbidden), `allowlist must NEVER include central-host tool ${forbidden}`);
    }

    const def = buildSuperAgentPresetDefinition({ studioToolNames: ORCHESTRATOR_TOOL_NAMES });
    assert.equal(def.id, SUPER_AGENT_PRESET_ID);
    const wdRow = def.plugins.find(p => p.name === '@deepseek-ai/dsh-working-directory-context');
    assert.equal(wdRow?.config?.required, false, 'super-agent must not require a central local folder');
    assert.ok(!def.plugins.some(p => /tool-(bash|pwsh|fs|str-replace-editor|terminal)/.test(p.name)));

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

      const coordinator = { list: () => running };
      const ctx = { agentPresets: { presetForSession: sess => sess?.preset ?? null } };
      const guard = createSuperAgentGuard({
        ctx, coordinator, runLineage: lineage, store, principal: store.principal,
        limits: { maxConcurrentRuns: 2, softCostUsd: 1, hardCostUsd: 5 },
      });
      const tools = new Map(createOrchestratorTools({ invoke: async () => ({ ok: true }), assertAllowed: guard }).map(t => [t.name, t]));
      const superExec = { agent: { session: { preset: 'super-agent' } } };
      const stdExec = { agent: { session: { preset: 'standard' } } };

      // 1) #162: Super Agent CANNOT self-allow an approval prompt, but CAN deny / interrupt / input
      await assert.rejects(
        () => tools.get('studio_agent_control').execute({ run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'allow' }, superExec),
        err => err?.code === 'super-agent-approval-forbidden',
      );
      await tools.get('studio_agent_control').execute({ run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'deny' }, superExec);
      await tools.get('studio_agent_control').execute({ run_id: 'r1', command: 'interrupt' }, superExec);
      // Standard mode is not blocked by super-agent guard
      await tools.get('studio_agent_control').execute({ run_id: 'r1', command: 'approve', approval_id: 'ap-1', decision: 'allow' }, stdExec);

      // 2) Concurrency cap reached (2/2 running) -> blocks dispatch
      await assert.rejects(
        () => tools.get('studio_agent_dispatch').execute({ environment_id: 'w1', session_id: 's3', backend: 'claude-code', prompt: 'hi' }, superExec),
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
    assert.doesNotMatch(String(doc?.content ?? ''), /dsh-tool-bash/);
    assert.doesNotMatch(String(doc?.content ?? ''), /dsh-tool-fs/);

    // Verify a workspace-less session binds cleanly to super-agent preset!
    const created = await dsh.rpc('diag.native', { namespace: 'session', method: 'create', args: { request: { agentPreset: 'super-agent' } } });
    assert.ok(created?.sessionId, `expected sessionId from workspace-less session.create: ${JSON.stringify(created)}`);
    const selected = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'select', args: { agentId: created.sessionId, agentPreset: 'super-agent' } });
    assert.equal(selected, 'super-agent');
    const composed = await dsh.rpc('diag.native', { namespace: 'agentPresets', method: 'composed', args: { agentId: created.sessionId } });
    assert.equal(composed, 'super-agent');
  });
});
