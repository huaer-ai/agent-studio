// Super Agent v3 tests: zero-eval multi-stage DAG studio_sandbox_pipeline (inherit_workspace_from,
// redacted {{prev.<label>.<field>}} interpolation, stage-end integrate_into), durable super_agent.resume,
// studio-sandbox subagent folder resolution for Better Sidebar 0.36 agentCardBadges, and Fleet/Integrate UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import { SUPER_AGENT_NATIVE_TOOLS, buildSuperAgentAllowlist } from './super-agent.mjs';
import {
  STUDIO_SANDBOX_PIPELINE_TOOL, createSandboxPipelineTool, interpolatePipelinePrompt,
} from './sandbox-pipeline-tool.mjs';
import { getStructuredSandboxTarget } from './sandbox-subagent-helpers.mjs';
import {
  buildSuperAgentResumeSummary, resolveSubagentSessionFolder,
} from './super-agent-cockpit.mjs';
import { createSuperAgentFleetCard, createWorktreeIntegratePanel } from '../client/worktree-integrate-ui.mjs';
import { TEXT } from '../client/i18n.mjs';

test('Super Agent allowlist includes studio_sandbox_pipeline and studio_super_agent_resume while blocking central writes', () => {
  assert.ok(SUPER_AGENT_NATIVE_TOOLS.includes(STUDIO_SANDBOX_PIPELINE_TOOL));
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes('studio_super_agent_resume'));
  const allow = buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES);
  assert.ok(allow.includes('studio_sandbox_pipeline'));
  assert.ok(allow.includes('studio_super_agent_resume'));
  assert.equal(allow.includes('workflow'), false);
  assert.equal(allow.includes('bash'), false);
});

test('interpolatePipelinePrompt substitutes whitelisted fields, redacts secrets, and rejects unknown labels or fields', () => {
  const prev = new Map([
    ['impl-a', {
      output: 'Done with token sk-secret-1234567890abcdef',
      workspace_id: 'ws-wt-1',
      branch: 'studio/impl-a',
      diff_summary: { total_files: 2, additions: 14, deletions: 1 },
    }],
  ]);
  const out = interpolatePipelinePrompt(
    'Review branch {{prev.impl-a.branch}} in {{prev.impl-a.workspace_id}}: {{prev.impl-a.output}} diff={{prev.impl-a.diff_summary}}',
    prev,
  );
  assert.match(out, /Review branch studio\/impl-a in ws-wt-1/);
  assert.match(out, /\[REDACTED\]/);
  assert.equal(out.includes('sk-secret-1234567890abcdef'), false);
  assert.match(out, /"additions":14/);

  assert.throws(() => interpolatePipelinePrompt('{{prev.missing.output}}', prev), err => err.code === 'invalid-input');
  assert.throws(() => interpolatePipelinePrompt('{{prev.impl-a.constructor}}', prev), err => err.code === 'invalid-input');
});

test('studio_sandbox_pipeline chains parallel Stage 1 -> integrate_into -> Stage 2 inherit_workspace_from + interpolation', async () => {
  const baseWs = { workspace_id: 'ws-main', host_id: 'h-1', name: 'app', kind: 'sandbox', remote_root: '/srv/app', state: 'ready' };
  const wsMap = new Map([[baseWs.workspace_id, baseWs]]);
  const activations = [];
  const integrateCalls = [];

  const subagents = {
    async startActivation(req) {
      activations.push({ ...req, capturedTarget: getStructuredSandboxTarget() });
      const n = activations.length;
      return {
        childId: `pipe-run-${n}`,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: `Stage task ${req.label} completed cleanly.` }],
        }),
        dispose: async () => {},
      };
    },
  };

  let wtSeq = 0;
  const invoke = async (method, payload) => {
    if (method === 'workspace.create') {
      wtSeq += 1;
      const ws = {
        workspace_id: `ws-wt-${wtSeq}`, host_id: payload.host_id, name: payload.name, kind: payload.kind,
        remote_root: `/srv/.wt/${payload.name}`, state: 'ready',
        worktree: { branch: payload.worktree?.branch ?? `studio/wt-${wtSeq}` },
      };
      wsMap.set(ws.workspace_id, ws);
      return ws;
    }
    if (method === 'agent.diff') return { diff_summary: { dirty: true, total_files: 1, additions: 12, deletions: 3 } };
    if (method === 'agent.usage') return { usage_summary: { total_tokens: 1000, cost_usd: 0.01 } };
    if (method === 'workspace.worktree.integrate') {
      integrateCalls.push(payload);
      if (payload.dry_run) return { dry_run: true, can_apply_cleanly: true, overlaps: [], conflicts: [], total_files: 2 };
      return { dry_run: false, applied_files: ['a.js', 'b.js'], backup_checkpoint: { id: 'cp-1', short_oid: 'abc12345' } };
    }
    return {};
  };

  const pipeline = createSandboxPipelineTool({
    ctx: { get: k => (k === 'subagents' ? subagents : null) },
    limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 25 },
    principal: 'owner',
    workspaces: { list: () => [...wsMap.values()] },
    hosts: { list: () => [{ host_id: 'h-1', name: 'rb-arm64' }] },
    invoke,
  });

  const res = await pipeline.execute({
    stages: [
      {
        name: 'implement',
        integrate_into: 'ws-main',
        tasks: [
          { label: 'impl-a', workspace: 'ws-main', isolation: 'worktree', branch: 'feat/a', prompt: 'Implement A' },
          { label: 'impl-b', workspace: 'ws-main', isolation: 'worktree', branch: 'feat/b', prompt: 'Implement B' },
        ],
      },
      {
        name: 'review',
        tasks: [
          {
            label: 'rev-a',
            inherit_workspace_from: 'impl-a',
            prompt: 'Review {{prev.impl-a.branch}} notes: {{prev.impl-a.output}}',
          },
        ],
      },
    ],
  }, { agent: { id: 'p-1', session: { id: 's-super' } } });

  assert.equal(res.status, 'completed');
  assert.equal(res.stages_total, 2);
  assert.equal(res.stages_completed, 2);
  assert.equal(integrateCalls.length, 2, 'preflight dry_run=true then dry_run=false');
  assert.equal(integrateCalls[0].dry_run, true);
  assert.equal(integrateCalls[1].dry_run, false);
  assert.deepEqual(integrateCalls[1].source_workspace_ids.sort(), ['ws-wt-1', 'ws-wt-2']);
  assert.equal(activations[2].capturedTarget?.workspace, 'ws-wt-1', 'Stage 2 inherited Stage 1 worktree');
  assert.doesNotMatch(activations[2].prompt[0].text, /\[studio-target:/);
  assert.match(activations[2].prompt[0].text, /Review feat\/a notes: Stage task impl-a completed cleanly\./);
  assert.equal(res.totals.total_tokens, 3000);
  assert.equal(res.totals.additions, 36);
});

test('studio_sandbox_pipeline halts downstream stages when stage-end integrate_into detects overlaps', async () => {
  const baseWs = { workspace_id: 'ws-main', host_id: 'h-1', name: 'app', kind: 'host', remote_root: '/srv/app', state: 'ready' };
  const wsMap = new Map([[baseWs.workspace_id, baseWs]]);
  let calls = 0;
  const subagents = {
    async startActivation() {
      calls += 1;
      return { childId: `r-${calls}`, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }), dispose: async () => {} };
    },
  };
  const invoke = async (method, payload) => {
    if (method === 'workspace.create') {
      const ws = { workspace_id: `ws-wt-${calls + 1}`, host_id: 'h-1', name: payload.name, kind: 'host', state: 'ready', worktree: { branch: 'b' } };
      wsMap.set(ws.workspace_id, ws);
      return ws;
    }
    if (method === 'workspace.worktree.integrate') {
      return { dry_run: true, can_apply_cleanly: false, overlaps: [{ path: 'shared.js', workspace_ids: ['ws-wt-1'] }], conflicts: [] };
    }
    return {};
  };

  const pipeline = createSandboxPipelineTool({
    ctx: { get: k => (k === 'subagents' ? subagents : null) },
    limits: { maxConcurrentRuns: 4, softCostUsd: 5, hardCostUsd: 25 },
    principal: 'owner',
    workspaces: { list: () => [...wsMap.values()] },
    invoke,
  });

  const res = await pipeline.execute({
    stages: [
      { name: 's1', integrate_into: 'ws-main', tasks: [{ label: 'a', workspace: 'ws-main', isolation: 'worktree', prompt: 'edit' }] },
      { name: 's2', tasks: [{ label: 'b', workspace: 'ws-main', prompt: 'should be skipped' }] },
    ],
  }, { agent: { id: 'p-1', session: { id: 's-super' } } });

  assert.equal(res.status, 'failed');
  assert.equal(res.stages[0].integration.blocked, true);
  assert.equal(res.stages[1].status, 'skipped');
  assert.equal(calls, 1, 'stage 2 never started after integration conflict');
});

test('super_agent.resume gathers durable restart state and resolveSubagentSessionFolder resolves remote studio-sandbox cards', () => {
  const hosts = {
    list: () => [{ host_id: 'h-1', name: 'rb-arm64', state: HostState.ready, daemon_online: true }],
    get: () => ({ host_id: 'h-1', name: 'rb-arm64' }),
  };
  const wsSandbox = {
    workspace_id: 'ws-sb', host_id: 'h-1', name: 'rb-sandbox', kind: EnvironmentKind.sandbox,
    state: EnvironmentState.ready, remote_root: '/srv/sb', dsh_workspace_id: 'dsh-sb',
    worktree: { branch: 'studio/feat-1', parent_repo_root: '/srv/app' },
    connection: { state: ChannelState.connected },
  };
  const workspaces = {
    list: () => [wsSandbox],
    get: (_p, id) => (id === 'ws-sb' ? wsSandbox : null),
  };
  const liveRun = {
    run_id: 'run-live-1', session_id: 'subagent-uuid-1', environment_id: 'ws-sb',
    backend: 'claude-code', model: 'claude-sonnet', state: RunState.running,
    pending_approval_id: 'app-9', label: 'impl-auth',
  };
  const persistedFailed = {
    run_id: 'run-hist-2', session_id: 'subagent-uuid-2', environment_id: 'ws-sb',
    backend: 'codex', model: 'gpt-5', state: RunState.failed,
    acknowledged_at: null, label: 'tests-api', error: 'exit 1',
  };
  const coordinator = { list: () => [liveRun] };
  const runLineage = {
    decorateRuns: rows => rows,
    journal: {
      hasTables: () => true,
      getRun: (_p, id) => (id === 'run-hist-2' ? persistedFailed : null),
      listHistory: (_p, opts) => (opts?.session_id ? (opts.session_id === 'subagent-uuid-2' ? [persistedFailed] : []) : [persistedFailed]),
    },
  };
  const prReactions = {
    list: () => [{ binding_id: 'pr-1', environment_id: 'ws-sb', pr_number: 42, state: 'active', ci_state: 'failed' }],
  };

  // 1. Durable resume summary
  const summary = buildSuperAgentResumeSummary('owner', {
    hosts, workspaces, coordinator, runLineage, prReactions,
    getSuperAgentStatus: () => ({ active_runs: 1, pending_approvals: 1, max_concurrent_runs: 6, fleet_cost_usd: 1.5, soft_cost_usd: 5, hard_cost_usd: 25 }),
  });
  assert.equal(summary.running_runs.length, 1);
  assert.equal(summary.pending_approvals.length, 1);
  assert.equal(summary.unread_terminal_runs.length, 1);
  assert.equal(summary.active_worktrees.length, 1);
  assert.equal(summary.active_prs.length, 1);
  assert.ok(summary.recommended_next_steps.some(s => /approval/i.test(s)));
  assert.ok(summary.recommended_next_steps.some(s => /failed\/interrupted/i.test(s)));
  assert.ok(summary.recommended_next_steps.some(s => /worktree/i.test(s)));
  assert.ok(summary.recommended_next_steps.some(s => /PR binding/i.test(s)));

  // 2. Subagent folder lookup resolves both live run_id, subagent session_id, and persisted run_id
  assert.deepEqual(
    resolveSubagentSessionFolder('owner', 'run-live-1', { coordinator, runLineage, workspaces, hosts }),
    { name: 'rb-sandbox', kind: 'sandbox', host: 'rb-arm64', path: '/workspace' },
  );
  assert.deepEqual(
    resolveSubagentSessionFolder('owner', 'subagent-uuid-1', { coordinator, runLineage, workspaces, hosts }),
    { name: 'rb-sandbox', kind: 'sandbox', host: 'rb-arm64', path: '/workspace' },
  );
  assert.deepEqual(
    resolveSubagentSessionFolder('owner', 'run-hist-2', { coordinator, runLineage, workspaces, hosts }),
    { name: 'rb-sandbox', kind: 'sandbox', host: 'rb-arm64', path: '/workspace' },
  );
  assert.equal(resolveSubagentSessionFolder('owner', 'unknown-id', { coordinator, runLineage, workspaces, hosts }), null);
});

test('SuperAgentFleetCard and WorktreeIntegratePanel render cleanly without undefined references', () => {
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  };
  const Button = props => ({ type: 'button', props });
  const Problem = props => ({ type: 'div', props });
  const FleetCard = createSuperAgentFleetCard({ React: fakeReact, call: async () => ({}), Button, Problem });
  const IntegratePanel = createWorktreeIntegratePanel({ React: fakeReact, call: async () => ({}), Button, Problem });

  const fleet = {
    hosts_ready: 1, hosts_total: 1, workspaces_connected: 2, sandboxes_connected: 1,
    active_runs: 0, max_concurrent_runs: 6, fleet_cost_usd: 0.32, hard_cost_usd: 25,
    workspaces: [
      { workspace_id: 'ws-1', name: 'app', kind: 'host', host_name: 'rb-arm64', branch: null, dsh_workspace_id: 'd1' },
      { workspace_id: 'ws-2', name: 'app-wt', kind: 'sandbox', host_name: 'rb-arm64', branch: 'feat/x', dsh_workspace_id: 'd2' },
    ],
  };
  const cardTree = FleetCard({
    t: TEXT.zh, fleet,
    resume: {
      recent_runs: [],
      unread_terminal_runs: [{ run_id: 'r1', state: 'failed' }],
      active_worktrees: [{ workspace_id: 'ws-2' }],
      recommended_next_steps: ['Inspect 1 unread failed/interrupted run(s) via studio_agent_replay.'],
    },
    runScope: 'session', onScopeChange: () => {}, onOpenWorkspace: () => {}, onSendPrompt: () => {}, onRefresh: () => {},
  });
  assert.ok(cardTree);
  const serialized = JSON.stringify(cardTree);
  assert.match(serialized, /1 条未阅失败\/中断任务/);
  assert.doesNotMatch(serialized, /studio_agent_replay/);

  const panelTree = IntegratePanel({ t: TEXT.zh, workspaces: fleet.workspaces, onDone: () => {}, onClose: () => {} });
  assert.equal(panelTree?.props?.['data-testid'], 'wti-panel');
});
