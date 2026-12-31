// DSH Super Agent (`preset-super-agent`): zero-core-fork fleet commander preset,
// mechanical central-host write/eval isolation (I3), #162 self-approval & governance guardrails,
// concurrency/USD caps, and native `studio-sandbox` SubagentProvider + zero-eval `studio_sandbox_batch`.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunState } from '../router/agent-run.mjs';
import { StudioError } from '../store.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { aggregateFleetUsage } from './run-usage.mjs';
import { readGlobalBudgetConfig } from './budget-ledger.mjs';
import { createSuperAgentSlotTracker } from './sandbox-subagent-helpers.mjs';
import {
  STUDIO_SANDBOX_BATCH_TOOL, STUDIO_SANDBOX_DELEGATE_TOOL, STUDIO_SANDBOX_PIPELINE_TOOL,
  STUDIO_SANDBOX_PROVIDER_NAME, STUDIO_SANDBOX_REVIEW_LOOP_TOOL,
  createSandboxBatchTool, createSandboxDelegateTool, createSandboxPipelineTool, createSandboxReviewLoopTool,
  installStudioSandboxSubagentProvider,
} from './sandbox-subagent-provider.mjs';
import { installSuperAgentScheduleGuard } from './assistant-schedule-guard.mjs';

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
  'web_search',
  'skill',
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'wait_agent',
  'send_message',
  'list_agents',
  'studio_sandbox_subagent',
  STUDIO_SANDBOX_DELEGATE_TOOL,
  STUDIO_SANDBOX_BATCH_TOOL,
  STUDIO_SANDBOX_PIPELINE_TOOL,
  STUDIO_SANDBOX_REVIEW_LOOP_TOOL,
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]);

// Explicitly forbidden central-host mutation/eval/SSRF tools + owner-only governance mutators (defense-in-depth).
const FORBIDDEN_SUPER_AGENT_TOOLS = new Set([
  'bash', 'pwsh', 'read', 'write', 'edit', 'str_replace_editor', 'grep', 'glob', 'terminal',
  'workflow', 'studio_sandbox_workflow', 'web_fetch',
  'studio_profile_apply', 'studio_host_assign_profile', 'studio_host_bootstrap',
]);

const FORBIDDEN_GOVERNANCE_METHODS = new Set([...OWNER_ONLY_GOVERNANCE_METHODS, 'host.remove']);
const RUN_SPAWN_METHODS = new Set(['agent.dispatch', 'agent.retry', 'verifier.run', 'autopilot.trigger', 'workflow.start']);

// Stable KV-cache-friendly checkpoint progress guidance (aligned with DSH 0.4 progress-updates).
export const SUPER_AGENT_PROGRESS_GUIDANCE = 'Send the user a brief 1-2 sentence progress update before starting multi-host/sandbox orchestration and at natural checkpoints (after dispatching parallel runs, when key subagents finish, or when an approval/blocker occurs): state what you just found or finished, and what you are doing next.';

const SUPER_AGENT_PERSONA = [
  'You are the Agent Studio Resident Personal Assistant & Fleet Orchestrator, powered by the {{model}} model.',
  [
    '## Layer 1 · Resident Personal Assistant (Tool Hierarchy)',
    '- **Multi-Goal Tracking (Persistent)**: Always use `studio_task_create` / `studio_task_list` / `studio_task_update` for cross-workspace goals (supports multiple concurrent goals linked to workspaces, sessions, workflows, or PRs). Use `todo_write` ONLY for an ephemeral in-turn checklist; avoid `create_goal` for multi-goal tracking.',
    '- **Long-Term Memory (Zero Secrets)**: Use `studio_memory_list` / `studio_memory_put` (project scope) and `studio_memory_propose` (pass structured `{ key, value, category }` for global personal preference drafts awaiting owner confirmation; `studio_memory_archive` for stale project notes).',
    '- **Managed Workspace Sessions**: Create or steer interactive sessions in connected workspaces via `studio_session_create`, `studio_session_list`, `studio_session_inspect`, and non-interrupting `studio_session_followup` (never touch central host, I3).',
    '- **Patrol & Attention**: Prefer the built-in Proactive Multi-Goal Patrol toggle over creating duplicate recurring `schedule_create` jobs (use `schedule_create` targeting `this_session` only for specific user-requested reminders). Review compressed digests and checkpoints via `studio_triage_digest` / `studio_triage_list` / `studio_checkpoint_list`, and park overnight handoffs with `studio_checkpoint_park`.',
  ].join('\n'),
  '## Layer 2/3 · Fleet Orchestrator\nCoordinate multi-host Linux execution nodes and isolated `--network none` Docker sandboxes strictly through `studio_*` tools, detached crash-safe Layer 2 `studio_workflow_start`, structured `studio_sandbox_delegate`, `studio_sandbox_batch`, `studio_sandbox_pipeline`, and autonomous Coder<->Reviewer `studio_sandbox_review_loop` — never edit files or run code/shell commands on the central control-plane host (I3).',
  '## Hard Safety Boundaries\nNever self-approve child permission prompts (#162), release held untrusted PR/Autopilot runs, resume owner-only checkpoints/workflows, modify host security profiles, or auto-merge PRs; escalate pending approvals to the human via Desktop, Mobile PWA, or signed IM cards.',
  SUPER_AGENT_PROGRESS_GUIDANCE,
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
  const softRaw = overrides.softCostUsd !== undefined ? overrides.softCostUsd : envPositiveNum('AGENT_STUDIO_SUPER_AGENT_SOFT_USD', 0);
  const hardRaw = overrides.hardCostUsd !== undefined ? overrides.hardCostUsd : envPositiveNum('AGENT_STUDIO_SUPER_AGENT_HARD_USD', 0);
  return Object.freeze({
    maxConcurrentRuns: Math.max(1, Math.min(64, Math.round(
      overrides.maxConcurrentRuns ?? envPositiveNum('AGENT_STUDIO_SUPER_AGENT_MAX_CONCURRENT', 6),
    ))),
    softCostUsd: Math.round((Number(softRaw) || 0) * 1e6) / 1e6,
    hardCostUsd: Math.round((Number(hardRaw) || 0) * 1e6) / 1e6,
  });
}

export function defaultSkillsDir() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
}

/** Build strict NativeToolRegistry allowlist: safe `studio_*` tools + read-only/orchestration native tools only. */
export function buildSuperAgentAllowlist(studioToolNames = []) {
  const allowed = new Set(SUPER_AGENT_NATIVE_TOOLS);
  for (const name of studioToolNames) {
    if (typeof name === 'string' && name.startsWith('studio_') && !FORBIDDEN_SUPER_AGENT_TOOLS.has(name)) {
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
        id: 'delegation', name: 'cordis:group', group: true,
        config: [
          { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
          { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true } },
          { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
          { id: 'tool-subagent-sandbox', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: STUDIO_SANDBOX_PROVIDER_NAME, toolName: 'studio_sandbox_subagent', maxDepth: 'provider-managed' } },
        ],
      },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, searchTimeoutMs: 60000 } },
    ],
  };
}

export function isSuperAgentExec(ctx, exec) {
  const agent = exec?.agent;
  if (!agent) return false;
  if (agent.agentPreset === SUPER_AGENT_PRESET_ID) return true;
  let presets = null;
  try {
    presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
  } catch { presets = null; }
  if (!presets) return false;
  try {
    if (agent.session && presets.presetForSession?.(agent.session) === SUPER_AGENT_PRESET_ID) return true;
    if (agent.ctx && presets.composedPreset?.(agent.ctx) === SUPER_AGENT_PRESET_ID) return true;
  } catch { /* ignore */ }
  return false;
}

export function collectFleetMetrics({ coordinator, runLineage, budgetLedger, principal }) {
  const liveRuns = coordinator?.list ? coordinator.list(principal) : [];
  const activeRuns = liveRuns.filter(r => r.state === RunState.running).length;
  const pendingApprovals = liveRuns.filter(r => r.state === RunState.running && Boolean(r.pending_approval_id)).length;
  let fleetCostUsd = 0;
  let fleetEstimatedCostUsd = 0;
  let fleetTokens = 0;
  if (runLineage?.journal?.hasTables?.()) {
    let journalTotals;
    let knownIds;
    if (typeof runLineage.journal.getFleetUsageTotals === 'function' && typeof runLineage.journal.listRunIds === 'function') {
      journalTotals = runLineage.journal.getFleetUsageTotals(principal);
      knownIds = runLineage.journal.listRunIds(principal);
    } else {
      const agg = runLineage.journal.getFleetUsage(principal, { limit: 10000 });
      journalTotals = agg.totals;
      knownIds = new Set((agg.runs ?? []).map(r => r.run_id));
    }
    const liveOnly = liveRuns.filter(r => !knownIds.has(r.run_id));
    const liveExtra = liveOnly.length > 0 ? aggregateFleetUsage(runLineage.decorateRuns(liveOnly), { fallbackPricing: true }) : { cost_usd: 0, estimated_cost_usd: 0, total_tokens: 0 };
    fleetCostUsd = Math.round(((journalTotals.cost_usd ?? 0) + (liveExtra.cost_usd ?? 0)) * 1e6) / 1e6;
    fleetEstimatedCostUsd = Math.round(((journalTotals.estimated_cost_usd ?? 0) + (liveExtra.estimated_cost_usd ?? 0)) * 1e6) / 1e6;
    fleetTokens = (journalTotals.total_tokens ?? 0) + (liveExtra.total_tokens ?? 0);
  } else {
    const decorated = runLineage ? runLineage.decorateRuns(liveRuns) : liveRuns;
    const agg = aggregateFleetUsage(decorated, { fallbackPricing: true });
    fleetCostUsd = agg.cost_usd ?? 0;
    fleetEstimatedCostUsd = agg.estimated_cost_usd ?? 0;
    fleetTokens = agg.total_tokens ?? 0;
  }
  const centralLedger = budgetLedger?.getLedgerSpend?.(principal);
  const remoteLedger = budgetLedger?.getRemoteRunSpend?.(principal);
  const hasLedger = Boolean(centralLedger || remoteLedger);
  if (centralLedger && centralLedger.all_time_usd > 0) {
    fleetCostUsd = Math.round((fleetCostUsd + centralLedger.all_time_usd) * 1e6) / 1e6;
  }
  const todayCostUsd = hasLedger
    ? Math.round(((centralLedger?.today_usd ?? 0) + (remoteLedger?.today_usd ?? 0)) * 1e6) / 1e6
    : 0;
  const monthCostUsd = hasLedger
    ? Math.round(((centralLedger?.month_usd ?? 0) + (remoteLedger?.month_usd ?? 0)) * 1e6) / 1e6
    : Math.round((fleetCostUsd + fleetEstimatedCostUsd) * 1e6) / 1e6;
  return { activeRuns, pendingApprovals, fleetCostUsd, fleetEstimatedCostUsd, fleetTokens, todayCostUsd, monthCostUsd, hasLedger };
}

export function getSuperAgentStatus({
  registered = false, broken = null, subagentProviderRegistered = false, subagentProviderError = null,
  store, coordinator, runLineage, budgetLedger, principal, limits = resolveSuperAgentLimits(),
}) {
  const m = collectFleetMetrics({ coordinator, runLineage, budgetLedger, principal });
  const globalBudget = store ? readGlobalBudgetConfig(store, principal) : null;
  const effectiveCostUsd = m.hasLedger
    ? m.monthCostUsd
    : Math.round(((m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0)) * 1e6) / 1e6;
  const ledgerSoftUsd = globalBudget ? (globalBudget.monthly_usd || globalBudget.daily_usd || 0) : 0;
  const ledgerHardUsd = globalBudget?.enforce_hard_limit ? (globalBudget.hard_monthly_usd || globalBudget.hard_daily_usd || 0) : 0;
  const effectiveSoftUsd = limits.softCostUsd > 0 ? limits.softCostUsd : ledgerSoftUsd;
  const effectiveHardUsd = limits.hardCostUsd > 0 ? limits.hardCostUsd : ledgerHardUsd;
  const softReached = limits.softCostUsd > 0
    ? effectiveCostUsd >= limits.softCostUsd
    : Boolean(globalBudget && ((globalBudget.daily_usd > 0 && m.todayCostUsd >= globalBudget.daily_usd) || (globalBudget.monthly_usd > 0 && m.monthCostUsd >= globalBudget.monthly_usd)));
  const hardReached = limits.hardCostUsd > 0
    ? effectiveCostUsd >= limits.hardCostUsd
    : Boolean(globalBudget?.enforce_hard_limit && ((globalBudget.hard_daily_usd > 0 && m.todayCostUsd >= globalBudget.hard_daily_usd) || (globalBudget.hard_monthly_usd > 0 && m.monthCostUsd >= globalBudget.hard_monthly_usd)));
  return {
    preset_id: SUPER_AGENT_PRESET_ID,
    registered,
    ...(broken ? { broken } : {}),
    subagent_provider: STUDIO_SANDBOX_PROVIDER_NAME,
    subagent_provider_registered: subagentProviderRegistered,
    ...(subagentProviderError ? { subagent_provider_error: subagentProviderError } : {}),
    active_runs: m.activeRuns,
    pending_approvals: m.pendingApprovals,
    max_concurrent_runs: limits.maxConcurrentRuns,
    fleet_tokens: m.fleetTokens,
    fleet_cost_usd: m.hasLedger ? m.monthCostUsd : m.fleetCostUsd,
    ...(m.fleetEstimatedCostUsd > 0 ? { fleet_estimated_cost_usd: m.fleetEstimatedCostUsd } : {}),
    effective_cost_usd: effectiveCostUsd,
    today_cost_usd: m.todayCostUsd,
    month_cost_usd: m.monthCostUsd,
    budget_period: m.hasLedger ? 'monthly' : 'session',
    soft_cost_usd: effectiveSoftUsd,
    hard_cost_usd: effectiveHardUsd,
    hard_limit_enabled: effectiveHardUsd > 0,
    soft_budget_reached: softReached,
    hard_budget_reached: hardReached,
    approval_self_allow: false,
    central_host_writes: false,
  };
}

/**
 * Runtime guardrail for Super Agent tool calls:
 * 1) #162: mechanically forbids self-allowing child approvals, stdin input while approval is pending,
 *    releasing held untrusted Autopilot/PR runs, and owner-only profile/host governance mutations.
 * 2) Enforces shared synchronous fleet maxConcurrentRuns and hardCostUsd before spawning runs.
 */
export function createSuperAgentGuard({
  ctx, coordinator, runLineage, budgetLedger, store, principal, limits = resolveSuperAgentLimits(), slotTracker = createSuperAgentSlotTracker(),
}) {
  const effectivePrincipal = principal ?? store?.principal;
  const fail = (meta, code, message) => {
    if (store) auditRpcFailure(store, { method: meta?.method ?? meta?.name ?? 'super_agent.guard', principal: effectivePrincipal, code });
    throw new StudioError(code, message);
  };
  return (exec, meta) => {
    // Enforce #162 self-approval & owner-only governance guardrails across ALL LLM presets (standard/ptc/cordis/super-agent).
    const method = meta?.method;
    const args = meta?.args && typeof meta.args === 'object' ? meta.args : {};

    if (FORBIDDEN_GOVERNANCE_METHODS.has(method)) {
      fail(meta, 'super-agent-governance-forbidden',
        `Orchestrator tool cannot invoke owner-only governance mutation "${method}"; ask the human operator.`);
    }
    if (method === 'agent.dispatch' && args.bypass_budget === true) {
      fail(meta, 'super-agent-governance-forbidden',
        'Orchestrator tool cannot set bypass_budget=true on agent.dispatch (Q16); ask the operator to raise Budget caps.');
    }
    if (method === 'agent.control' && args.command === 'approve' && args.decision === 'allow') {
      fail(meta, 'super-agent-approval-forbidden',
        'LLM agents cannot self-approve child permission prompts (#162); escalate to the human via Desktop, Mobile PWA, or signed IM card.');
    }
    if (method === 'agent.control' && args.command === 'input' && typeof args.run_id === 'string') {
      let target = null;
      try { target = coordinator?.get?.(effectivePrincipal, args.run_id) ?? null; } catch { target = null; }
      if (target?.pending_approval_id) {
        fail(meta, 'approval-pending',
          `Run ${args.run_id} has pending approval ${target.pending_approval_id}; cannot send stdin input until a human resolves the approval (#162).`);
      }
    }
    if (method === 'autopilot.trigger' && typeof args.ap_run_id === 'string' && args.ap_run_id.trim()) {
      fail(meta, 'super-agent-approval-forbidden',
        'LLM agents cannot release held awaiting_human Autopilot runs (#162); ask the human operator to approve it.');
    }
    if (method === 'pr.control' && ['trigger_fix', 'reset_budget', 'resume', 'unbind'].includes(args.command)) {
      fail(meta, 'super-agent-approval-forbidden',
        `LLM agents cannot invoke pr.control "${args.command}" (#162/M4 human gate); escalate to the human operator.`);
    }
    if (method === 'pr.bind' && args.policy && typeof args.policy === 'object') {
      const p = args.policy;
      if (p.push_policy === 'auto_push_worktree' || p.auto_push_on_fix === true || p.auto_react_trusted_reviewers === true
        || p.trusted_reviewers !== undefined || p.max_auto_rounds !== undefined || p.protected_paths !== undefined
        || p.api_route === 'central_direct') {
        fail(meta, 'super-agent-governance-forbidden',
          'LLM agents cannot escalate PR automation policy on pr.bind (push_policy/trusted_reviewers/max_auto_rounds/protected_paths/central_direct require human operator).');
      }
    }
    if (!isSuperAgentExec(ctx, exec)) return undefined;
    const spawnsRun = RUN_SPAWN_METHODS.has(method)
      || (method === 'session.create_managed' && Boolean(String(args.initial_prompt ?? '').trim()));
    if (spawnsRun) {
      const m = collectFleetMetrics({ coordinator, runLineage, budgetLedger, principal: effectivePrincipal });
      const occupied = m.activeRuns + slotTracker.unregisteredCount(coordinator);
      if (occupied >= limits.maxConcurrentRuns) {
        fail(meta, 'super-agent-concurrency-limit',
          `Super Agent concurrency cap reached (${occupied}/${limits.maxConcurrentRuns} active runs); wait with studio_agent_wait or interrupt finished work before dispatching more.`);
      }
      const effectiveCostUsd = m.hasLedger
        ? m.monthCostUsd
        : Math.round(((m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0)) * 1e6) / 1e6;
      if (limits.hardCostUsd > 0 && effectiveCostUsd >= limits.hardCostUsd) {
        fail(meta, 'super-agent-budget-exceeded',
          `Super Agent fleet USD budget cap reached ($${effectiveCostUsd.toFixed(4)} >= $${limits.hardCostUsd}); ask the operator via ask_user_question before dispatching further runs.`);
      } else if (limits.hardCostUsd <= 0 && budgetLedger && typeof budgetLedger.checkAndReserve === 'function') {
        const verdict = budgetLedger.checkAndReserve(effectivePrincipal, { dryRun: true });
        if (verdict?.blocked) {
          fail(meta, 'super-agent-budget-exceeded',
            `Global ${verdict.period || 'budget'} USD cap reached ($${Number(verdict.effective_usd ?? verdict.spent_usd ?? 0).toFixed(4)} >= $${Number(verdict.limit_usd ?? 0)}); ask the operator via ask_user_question before dispatching further runs.`);
        }
      }
      const opKey = method === 'agent.dispatch' && typeof args.op_id === 'string' && args.op_id
        ? `${effectivePrincipal}:${args.op_id}` : null;
      return slotTracker.acquire(opKey);
    }
    return undefined;
  };
}

/** Mount Layer 2 `studio_*` tools, `studio-sandbox` SubagentProvider, `studio_sandbox_batch`, AND `super-agent` preset. */
export function installSuperAgentLayer(ctx, {
  installOrchestratorTools, studioToolNames, router, acts, anchorsRoot, store, principal, workspaces, hosts, projects = null, coordinator, runLineage, budgetLedger, playbooks = null, workflowEngine = null, invoke, limits,
}) {
  const resolvedLimits = resolveSuperAgentLimits(limits);
  const state = { registered: false, broken: null };
  const slotTracker = createSuperAgentSlotTracker();
  const superGuard = createSuperAgentGuard({ ctx, coordinator, runLineage, budgetLedger, store, principal, limits: resolvedLimits, slotTracker });

  const collectMetrics = () => collectFleetMetrics({ coordinator, runLineage, budgetLedger, principal });
  const sandboxProvider = installStudioSandboxSubagentProvider(ctx, {
    store, principal, workspaces, hosts, projects, router, acts, workingDirectory: ctx.workingDirectory, anchorsRoot,
    coordinator, runLineage, invoke, limits: resolvedLimits, slotTracker, collectMetrics,
  });

  ctx.inject(['tools'], scope => {
    const installed = installOrchestratorTools(scope, {
      router, acts, anchorsRoot, store, principal, assertAllowed: superGuard, invoke,
    });
    const delegationDeps = {
      ctx: scope, limits: resolvedLimits, router, acts, anchorsRoot, store, principal,
      workspaces, hosts, invoke, collectMetrics, slotTracker, coordinator, playbooks, workflowEngine, guard: superGuard,
    };
    const disposeDelegate = scope.tools.register(createSandboxDelegateTool(delegationDeps));
    const disposeBatch = scope.tools.register(createSandboxBatchTool(delegationDeps));
    const disposePipeline = scope.tools.register(createSandboxPipelineTool(delegationDeps));
    const disposeReviewLoop = scope.tools.register(createSandboxReviewLoopTool(delegationDeps));
    const disposeScheduleGuard = installSuperAgentScheduleGuard(scope, { isSuperAgentExec, store, principal });
    scope.effect(() => () => { disposeScheduleGuard?.(); disposeReviewLoop?.(); disposePipeline?.(); disposeDelegate?.(); disposeBatch?.(); installed.dispose(); });
  });

  ctx.inject(['agentPresets'], scope => {
    let unregister = null;
    let disposed = false;
    const def = buildSuperAgentPresetDefinition({ studioToolNames });
    void scope.agentPresets.register(def).then(
      async disposeFn => {
        if (disposed) { void disposeFn?.(); return; }
        unregister = disposeFn;
        let broken = null;
        try {
          const entry = (await scope.agentPresets.resolve?.(SUPER_AGENT_PRESET_ID))
            ?? (await scope.agentPresets.list?.())?.presets?.find(p => p.id === SUPER_AGENT_PRESET_ID);
          if (entry?.broken) broken = String(entry.broken);
        } catch { /* ignore lookup errors */ }
        state.broken = broken;
        state.registered = !broken;
        if (broken) ctx.logger?.warn?.('agent-studio: super-agent preset marked broken: %s', broken);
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
      subagentProviderRegistered: sandboxProvider.isRegistered(),
      subagentProviderError: sandboxProvider.getError(),
      store, coordinator, runLineage, budgetLedger, principal: p ?? principal, limits: resolvedLimits,
    }),
  };
}
