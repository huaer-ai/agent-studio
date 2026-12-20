// Phase 1 · DSH Super Agent (`preset-super-agent`): zero-core-fork fleet commander preset,
// mechanical central-host write isolation (I3), #162 self-approval refusal, and concurrency/USD guardrails.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunState } from '../router/agent-run.mjs';
import { StudioError } from '../store.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import { aggregateFleetUsage } from './run-usage.mjs';

export const SUPER_AGENT_PRESET_ID = 'super-agent';

export const SUPER_AGENT_NATIVE_TOOLS = Object.freeze([
  'todo_write',
  'ask_user_question',
  'exit_plan_mode',
  'get_goal',
  'create_goal',
  'update_goal',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'web_fetch',
  'web_search',
  'skill',
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'wait_agent',
  'send_message',
  'list_agents',
  'workflow',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]);

// Explicitly forbidden central-host mutation tools (defense-in-depth alongside omitted plugin rows).
const FORBIDDEN_CENTRAL_TOOLS = new Set([
  'bash', 'pwsh', 'read', 'write', 'edit', 'str_replace_editor', 'grep', 'glob', 'terminal',
]);

const SUPER_AGENT_PERSONA = [
  'You are the Agent Studio Super Agent (Fleet Orchestrator), powered by the {{model}} model.',
  'You coordinate multi-host Linux execution nodes and isolated --network none Docker sandboxes strictly through `studio_*` tools — you never edit files or run shell commands on the central control-plane host.',
  'Follow the `studio-super-agent` skill loop: discover hosts/harnesses -> isolate per-task worktrees/sandboxes -> dispatch heterogeneous coding backends (`claude-code`, `codex`, `opencode`, `agy`, `dsh`, or M8 `harness:*`) with `parent_session_id` and `label` -> wait reactively with `studio_agent_wait` (never poll) -> inspect `studio_agent_diff` & `studio_agent_usage` and run `:ro` `studio_verifier_run` -> settle only within user scope.',
  'Never self-approve child permission prompts (#162) or auto-merge PRs; escalate pending approvals to the human via Desktop, Mobile PWA, or signed IM cards.',
].join('\n\n');

const SUPER_AGENT_PLAN_SECTION = [
  'You are in plan mode as the Agent Studio Super Agent.',
  'Inspect fleet capacity (`studio_host_list`, `studio_workspace_list`, `studio_harness_list`, `studio_super_agent_status`) without dispatching mutating runs or creating workspaces until the user approves your plan via `exit_plan_mode`.',
  'Include host/backend routing, worktree isolation strategy, verification gates (`:ro` Verifier), and estimated concurrency/budget in the plan.',
].join('\n\n');

function envPositiveNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveSuperAgentLimits(overrides = {}) {
  return Object.freeze({
    maxConcurrentRuns: Math.max(1, Math.min(64, Math.round(
      overrides.maxConcurrentRuns ?? envPositiveNum('AGENT_STUDIO_SUPER_AGENT_MAX_CONCURRENT', 6),
    ))),
    softCostUsd: Math.round((overrides.softCostUsd ?? envPositiveNum('AGENT_STUDIO_SUPER_AGENT_SOFT_USD', 5)) * 1e6) / 1e6,
    hardCostUsd: Math.round((overrides.hardCostUsd ?? envPositiveNum('AGENT_STUDIO_SUPER_AGENT_HARD_USD', 25)) * 1e6) / 1e6,
  });
}

export function defaultSkillsDir() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
}

/** Build strict NativeToolRegistry allowlist: all `studio_*` tools + read-only/orchestration native tools only. */
export function buildSuperAgentAllowlist(studioToolNames = []) {
  const allowed = new Set(SUPER_AGENT_NATIVE_TOOLS);
  for (const name of studioToolNames) {
    if (typeof name === 'string' && name.startsWith('studio_') && !FORBIDDEN_CENTRAL_TOOLS.has(name)) {
      allowed.add(name);
    }
  }
  return [...allowed];
}

/** Build a valid `@deepseek-ai/dsh-agent-preset-registry` PresetDefinition for `super-agent` (zero dsh core edits, N4). */
export function buildSuperAgentPresetDefinition({ skillsDir = defaultSkillsDir(), studioToolNames = [] } = {}) {
  const allow = buildSuperAgentAllowlist(studioToolNames);
  return {
    id: SUPER_AGENT_PRESET_ID,
    name: 'Super Agent',
    description: 'Multi-host fleet orchestrator: plans tasks, isolates worktrees/sandboxes, dispatches Claude/Codex/OpenCode/M8 Harnesses in parallel, verifies in :ro sandboxes, and escalates approvals without touching central host files.',
    order: 2,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: SUPER_AGENT_PERSONA } },
      { id: 'optional-working-directory-context', name: '@deepseek-ai/dsh-working-directory-context', config: { required: false } },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native', config: { allow } },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [skillsDir] } },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
      { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
      {
        id: 'planning', name: 'cordis:group', group: true, isolate: { planMode: true },
        config: [{ id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: SUPER_AGENT_PLAN_SECTION } }],
      },
      {
        id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
        ],
      },
      {
        id: 'delegation', name: 'cordis:group', group: true, isolate: { workflowEngine: true },
        config: [
          { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
          { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true } },
          { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
          { id: 'workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
          { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
        ],
      },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    ],
  };
}

export function isSuperAgentExec(ctx, exec) {
  const agent = exec?.agent;
  if (!agent) return false;
  if (agent.agentPreset === SUPER_AGENT_PRESET_ID) return true;
  const presets = ctx?.agentPresets;
  if (!presets) return false;
  try {
    if (agent.session && presets.presetForSession?.(agent.session) === SUPER_AGENT_PRESET_ID) return true;
    if (agent.ctx && presets.composedPreset?.(agent.ctx) === SUPER_AGENT_PRESET_ID) return true;
  } catch { /* ignore */ }
  return false;
}

function collectFleetMetrics({ coordinator, runLineage, principal }) {
  const liveRuns = coordinator?.list ? coordinator.list(principal) : [];
  const activeRuns = liveRuns.filter(r => r.state === RunState.running).length;
  const pendingApprovals = liveRuns.filter(r => r.state === RunState.running && Boolean(r.pending_approval_id)).length;
  let fleetCostUsd = 0;
  let fleetTokens = 0;
  if (runLineage?.journal?.hasTables()) {
    const agg = runLineage.journal.getFleetUsage(principal, { limit: 500 });
    fleetCostUsd = agg.totals.cost_usd ?? 0;
    fleetTokens = agg.totals.total_tokens ?? 0;
  } else {
    const decorated = runLineage ? runLineage.decorateRuns(liveRuns) : liveRuns;
    const agg = aggregateFleetUsage(decorated);
    fleetCostUsd = agg.cost_usd ?? 0;
    fleetTokens = agg.total_tokens ?? 0;
  }
  return { activeRuns, pendingApprovals, fleetCostUsd, fleetTokens };
}

export function getSuperAgentStatus({ registered = false, broken = null, coordinator, runLineage, principal, limits = resolveSuperAgentLimits() }) {
  const m = collectFleetMetrics({ coordinator, runLineage, principal });
  return {
    preset_id: SUPER_AGENT_PRESET_ID,
    registered,
    ...(broken ? { broken } : {}),
    active_runs: m.activeRuns,
    pending_approvals: m.pendingApprovals,
    max_concurrent_runs: limits.maxConcurrentRuns,
    fleet_tokens: m.fleetTokens,
    fleet_cost_usd: m.fleetCostUsd,
    soft_cost_usd: limits.softCostUsd,
    hard_cost_usd: limits.hardCostUsd,
    soft_budget_reached: m.fleetCostUsd >= limits.softCostUsd,
    hard_budget_reached: m.fleetCostUsd >= limits.hardCostUsd,
    approval_self_allow: false,
    central_host_writes: false,
  };
}

/**
 * Runtime guardrail for Super Agent tool calls:
 * 1) #162: mechanically forbids self-allowing child approval prompts.
 * 2) Enforces fleet maxConcurrentRuns and hardCostUsd before `studio_agent_dispatch`.
 */
export function createSuperAgentGuard({ ctx, coordinator, runLineage, store, principal, limits = resolveSuperAgentLimits() }) {
  const fail = (meta, code, message) => {
    if (store) auditRpcFailure(store, { method: meta?.method ?? meta?.name ?? 'super_agent.guard', principal: principal ?? store.principal, code });
    throw new StudioError(code, message);
  };
  return (exec, meta) => {
    if (!isSuperAgentExec(ctx, exec)) return;
    const method = meta?.method;
    const args = meta?.args && typeof meta.args === 'object' ? meta.args : {};
    if (method === 'agent.control' && args.command === 'approve' && args.decision === 'allow') {
      fail(
        meta,
        'super-agent-approval-forbidden',
        'Super Agent cannot self-approve child permission prompts (#162); escalate to the human via Desktop, Mobile PWA, or signed IM card.',
      );
    }
    if (method === 'agent.dispatch') {
      const m = collectFleetMetrics({ coordinator, runLineage, principal: principal ?? store?.principal });
      if (m.activeRuns >= limits.maxConcurrentRuns) {
        fail(
          meta,
          'super-agent-concurrency-limit',
          `Super Agent concurrency cap reached (${m.activeRuns}/${limits.maxConcurrentRuns} active runs); wait with studio_agent_wait or interrupt finished work before dispatching more.`,
        );
      }
      if (limits.hardCostUsd > 0 && m.fleetCostUsd >= limits.hardCostUsd) {
        fail(
          meta,
          'super-agent-budget-exceeded',
          `Super Agent fleet USD budget cap reached ($${m.fleetCostUsd.toFixed(4)} >= $${limits.hardCostUsd}); ask the operator via ask_user_question before dispatching further runs.`,
        );
      }
    }
  };
}

/** Mount Layer 2 `studio_*` tools with Super Agent guardrails AND register the `super-agent` preset on `ctx.agentPresets`. */
export function installSuperAgentLayer(ctx, {
  installOrchestratorTools, studioToolNames, router, acts, anchorsRoot, store, principal, coordinator, runLineage, invoke, limits,
}) {
  const resolvedLimits = resolveSuperAgentLimits(limits);
  const state = { registered: false, broken: null };
  const superGuard = createSuperAgentGuard({ ctx, coordinator, runLineage, store, principal, limits: resolvedLimits });

  ctx.inject(['tools'], scope => {
    const installed = installOrchestratorTools(scope, {
      router, acts, anchorsRoot, store, principal, assertAllowed: superGuard, invoke,
    });
    scope.effect(() => () => installed.dispose());
  });

  ctx.inject(['agentPresets'], scope => {
    let unregister = null;
    let disposed = false;
    const def = buildSuperAgentPresetDefinition({ studioToolNames });
    void scope.agentPresets.register(def).then(
      disposeFn => {
        if (disposed) { void disposeFn?.(); return; }
        unregister = disposeFn;
        state.registered = true;
        state.broken = null;
      },
      err => {
        state.registered = false;
        state.broken = err?.message ?? String(err);
        ctx.logger?.warn?.('agent-studio: failed to register super-agent preset: %s', state.broken);
      },
    );
    scope.effect(() => () => {
      disposed = true;
      state.registered = false;
      void unregister?.();
    });
  });

  return {
    getStatus: p => getSuperAgentStatus({
      registered: state.registered, broken: state.broken,
      coordinator, runLineage, principal: p ?? principal, limits: resolvedLimits,
    }),
  };
}
