// Shared structured delegation engine for DSH Super Agent (`studio_sandbox_delegate` & `studio_sandbox_batch`).
// Supports first-class JSON Schema target routing, one-call `isolation: 'worktree'` derivation,
// automatic `diff_summary` + `usage_summary` enrichment, optional `:ro` Verifier gate, and clean-worktree cleanup.
import { randomBytes } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import {
  assertNotInWorkspaceSession, redactSubagentDiagnostic, resolveSandboxWorkspace,
  runWithStructuredSandboxTarget, sanitizeSubagentLabel,
} from './sandbox-subagent-helpers.mjs';
import { buildAutoFixPrompt } from './workspace-autocheck.mjs';
import { studioPresenters } from './tool-presentation.mjs';

export const STUDIO_SANDBOX_DELEGATE_TOOL = 'studio_sandbox_delegate';

export function buildStudioTargetDirective(task) {
  const parts = [];
  for (const key of ['workspace', 'host', 'backend', 'model', 'reasoning_effort', 'timeout_ms']) {
    const val = task[key];
    if (val === undefined || val === null || val === '') continue;
    const str = String(val);
    const safe = /[\s"'\]]/.test(str) ? JSON.stringify(str) : str;
    parts.push(`${key}=${safe}`);
  }
  return parts.length > 0 ? `[studio-target: ${parts.join(' ')}]\n` : '';
}

function slugifyLabel(raw, fallback = 'task') {
  const s = String(raw ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
  return s || fallback;
}

function normalizeWorktreeSpec(task) {
  const wantsWt = task.isolation === 'worktree' || task.worktree === true
    || (task.worktree && typeof task.worktree === 'object');
  if (!wantsWt) return null;
  const spec = task.worktree && typeof task.worktree === 'object' ? { ...task.worktree } : {};
  if (typeof task.branch === 'string' && task.branch.trim() && !spec.branch) spec.branch = task.branch.trim();
  if (typeof task.base_ref === 'string' && task.base_ref.trim() && !spec.base_ref) spec.base_ref = task.base_ref.trim();
  return spec;
}

function compactDiffSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ds = raw.diff_summary ?? raw;
  if (!ds || typeof ds !== 'object') return null;
  const files = Array.isArray(ds.files) ? ds.files.slice(0, 30) : [];
  return {
    dirty: Boolean(ds.dirty),
    total_files: ds.total_files ?? ds.changed_files ?? files.length,
    additions: ds.additions ?? ds.insertions ?? 0,
    deletions: ds.deletions ?? 0,
    ...(files.length > 0 ? { files } : {}),
  };
}

function compactUsageSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw.usage_summary ?? raw.totals ?? raw;
  if (!u || typeof u !== 'object') return null;
  const totalTokens = Number(u.total_tokens ?? ((u.input_tokens ?? 0) + (u.output_tokens ?? 0))) || 0;
  const costUsd = Number(u.cost_usd ?? 0) || 0;
  const estimatedCostUsd = Number(u.estimated_cost_usd ?? 0) || 0;
  const toolCalls = Number(u.tool_calls ?? 0) || 0;
  const durationMs = Number(u.duration_ms ?? 0) || 0;
  if (totalTokens === 0 && costUsd === 0 && estimatedCostUsd === 0 && toolCalls === 0 && durationMs === 0) return null;
  return {
    total_tokens: totalTokens,
    cost_usd: Math.round(costUsd * 1e6) / 1e6,
    ...(estimatedCostUsd > 0 ? { estimated_cost_usd: Math.round(estimatedCostUsd * 1e6) / 1e6 } : {}),
    ...(toolCalls > 0 ? { tool_calls: toolCalls } : {}),
    ...(durationMs > 0 ? { duration_ms: durationMs } : {}),
  };
}

/** Aggregate batch-level token, USD cost, and diff totals across settled delegation results. */
export function aggregateBatchTotals(results = []) {
  let total_tokens = 0, cost_usd = 0, estimated_cost_usd = 0, files_changed = 0, additions = 0, deletions = 0;
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    if (r.usage_summary) {
      total_tokens += Number(r.usage_summary.total_tokens ?? 0) || 0;
      cost_usd += Number(r.usage_summary.cost_usd ?? 0) || 0;
      estimated_cost_usd += Number(r.usage_summary.estimated_cost_usd ?? 0) || 0;
    }
    if (r.diff_summary) {
      files_changed += Number(r.diff_summary.total_files ?? 0) || 0;
      additions += Number(r.diff_summary.additions ?? 0) || 0;
      deletions += Number(r.diff_summary.deletions ?? 0) || 0;
    }
  }
  return {
    total_tokens,
    cost_usd: Math.round(cost_usd * 1e6) / 1e6,
    ...(estimated_cost_usd > 0 ? { estimated_cost_usd: Math.round(estimated_cost_usd * 1e6) / 1e6 } : {}),
    files_changed,
    additions,
    deletions,
  };
}

/**
 * Execute one structured remote/sandbox delegation task via the native `studio-sandbox` subagent provider.
 * Handles optional one-call `worktree` isolation, automatic `diff_summary` & `usage_summary` enrichment,
 * optional `:ro` Verifier gate (budget/concurrency guarded), and safe clean-worktree cleanup.
 */
export async function runSandboxDelegationTask({
  task, index = 0, fallbackLabel = 'delegate', parent, signal, subagents, providerName = 'studio-sandbox',
  workspaces, hosts, router, principal, invoke, limits, collectMetrics, slotTracker, coordinator, store, onChildStarted = null,
}) {
  const label = sanitizeSubagentLabel(task?.label) ?? fallbackLabel;
  if (signal?.aborted) {
    return { index, label, stop_reason: 'aborted', output: '', diagnostic: 'cancelled before start' };
  }

  let derivedWs = null;
  let targetWs = null;
  let activation = null;
  let result = null;
  const wtSpec = normalizeWorktreeSpec(task);

  try {
    if (workspaces) {
      try {
        targetWs = resolveSandboxWorkspace({
          directive: { workspace: task.workspace, host: task.host },
          workspaces, hosts, router, principal,
        });
      } catch (resolveErr) {
        if (wtSpec) throw resolveErr;
        // Let studio-sandbox provider handle fallback/error reporting when no worktree derivation is requested.
      }
    }

    if (wtSpec) {
      requireThat(typeof invoke === 'function', 'rpc-unavailable', 'cannot derive isolated worktree without invoke');
      requireThat(Boolean(targetWs), 'workspace-unavailable', 'a ready base workspace is required for worktree isolation');
      const rand = randomBytes(2).toString('hex');
      const slug = slugifyLabel(label, `wt-${index + 1}`);
      const derivedName = `${targetWs.name.slice(0, 48)}-${slug}-${rand}`.slice(0, 96);
      const created = await invoke('workspace.create', {
        host_id: targetWs.host_id,
        root: targetWs.worktree?.parent_repo_root || targetWs.remote_root,
        name: derivedName,
        kind: targetWs.kind,
        ...(targetWs.image ? { image: targetWs.image } : {}),
        worktree: { ...wtSpec, parent_workspace_id: targetWs.workspace_id },
      }, signal);
      derivedWs = created;
      targetWs = created;
      if (signal?.aborted) throw new StudioError('cancelled', 'delegation aborted after worktree creation');
      // Wait for any triggered `run_on_worktree` setup hooks to finish before dispatching the coding agent.
      const setupIds = Array.isArray(created?.setup_runs)
        ? created.setup_runs.map(r => r?.run_id).filter(Boolean)
        : [];
      if (setupIds.length > 0 && !signal?.aborted) {
        const setupWait = await invoke('workspace.scripts.wait', {
          workspace_id: created.workspace_id, run_ids: setupIds, timeout_ms: 45_000,
        }, signal).catch(err => {
          console.warn('agent-studio: worktree setup hook wait skipped:', err?.message ?? err);
          return null;
        });
        if (setupWait?.failed?.length > 0) {
          console.warn('agent-studio: worktree setup hook exited non-zero:', setupWait.failed.map(f => `${f.name}(${f.exit_code})`).join(', '));
        }
      }
    }

    const effectiveTask = derivedWs
      ? { ...task, workspace: derivedWs.workspace_id, host: undefined }
      : task;

    const structuredTarget = {
      ...(effectiveTask.workspace ? { workspace: effectiveTask.workspace } : {}),
      ...(effectiveTask.host ? { host: effectiveTask.host } : {}),
      ...(effectiveTask.project_id ? { project_id: effectiveTask.project_id } : {}),
      ...(effectiveTask.backend ? { backend: effectiveTask.backend } : {}),
      ...(effectiveTask.model ? { model: effectiveTask.model } : {}),
      ...(effectiveTask.reasoning_effort ? { reasoning_effort: effectiveTask.reasoning_effort } : {}),
      ...(effectiveTask.timeout_ms !== undefined ? { timeout_ms: effectiveTask.timeout_ms } : {}),
    };

    // CP-CLI-04: pass routing target strictly out-of-band (never in-band text prefix in prompt).
    activation = await runWithStructuredSandboxTarget(structuredTarget, () => subagents.startActivation({
      provider: providerName,
      label,
      delivery: 'caller',
      parent,
      signal,
      prompt: [{ type: 'text', text: String(task.prompt ?? '') }],
      ...(task.output_schema ? { outputSchema: task.output_schema } : {}),
    }));
    if (activation?.childId && typeof onChildStarted === 'function') {
      try { onChildStarted(activation.childId); } catch { /* ignore */ }
    }

    const settled = await activation.result;
    const text = (settled.output ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
    const wsId = targetWs?.workspace_id ?? null;
    const wsName = targetWs?.name ?? null;
    const branch = targetWs?.worktree?.branch ?? derivedWs?.worktree?.branch ?? null;

    result = {
      index,
      label,
      run_id: activation.childId,
      ...(wsId ? { workspace_id: wsId } : {}),
      ...(wsName ? { workspace_name: wsName } : {}),
      ...(branch ? { branch } : {}),
      ...(derivedWs ? { derived_worktree: true } : {}),
      ...(task.backend ? { backend: task.backend } : {}),
      ...(task.model ? { model: task.model } : {}),
      stop_reason: settled.stopReason,
      output: text,
      ...(settled.structured !== undefined ? { structured: settled.structured } : {}),
      ...(settled.diagnostic ? { diagnostic: settled.diagnostic } : {}),
    };

    // Best-effort diff + usage enrichment so Super Agent does not need extra follow-up round-trips.
    if (typeof invoke === 'function' && activation.childId && !signal?.aborted) {
      const [diffRes, usageRes] = await Promise.all([
        invoke('agent.diff', { run_id: activation.childId, refresh: true }, signal).catch(err => {
          console.warn('agent-studio: delegation diff enrichment skipped:', err?.message ?? err);
          return null;
        }),
        invoke('agent.usage', { run_id: activation.childId }, signal).catch(err => {
          console.warn('agent-studio: delegation usage enrichment skipped:', err?.message ?? err);
          return null;
        }),
      ]);
      const diffSummary = compactDiffSummary(diffRes);
      const usageSummary = compactUsageSummary(usageRes);
      if (diffSummary) result.diff_summary = diffSummary;
      if (usageSummary) result.usage_summary = usageSummary;
    }

    // Lightweight post-turn Auto-Check gate (with bounded self-heal retries when enabled on workspace/parent repo).
    if (task.auto_check !== false && settled.stopReason === 'completed' && wsId && typeof invoke === 'function' && !signal?.aborted) {
      try {
        const acCfg = await invoke('workspace.autocheck.get', { workspace_id: wsId }, signal);
        if (acCfg?.enabled && acCfg.command) {
          let checkRes = await invoke('workspace.autocheck.run', { workspace_id: wsId }, signal);
          const maxFix = Math.min(2, Math.max(0, Number(acCfg.max_auto_fix_rounds ?? 0) || 0));
          let fixAttempts = 0;
          while (checkRes?.ran && !checkRes.passed && fixAttempts < maxFix && !signal?.aborted) {
            const m = typeof collectMetrics === 'function' ? collectMetrics() : null;
            const effCost = m ? ((m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0)) : 0;
            if (limits?.hardCostUsd > 0 && m && effCost >= limits.hardCostUsd) break;
            fixAttempts += 1;
            const fixPrompt = buildAutoFixPrompt({
              command: checkRes.command || acCfg.command, exitCode: checkRes.exit_code,
              outputTail: checkRes.output_tail || '', attempt: fixAttempts, maxAttempts: maxFix,
            });
            const fixAct = await runWithStructuredSandboxTarget(structuredTarget, () => subagents.startActivation({
              provider: providerName, label: `${label}-fix${fixAttempts}`, delivery: 'caller', parent, signal,
              prompt: [{ type: 'text', text: fixPrompt }],
            }));
            let fixSettled;
            try {
              if (fixAct?.childId && typeof onChildStarted === 'function') {
                try { onChildStarted(fixAct.childId); } catch { /* ignore */ }
              }
              fixSettled = await fixAct.result;
            } finally {
              if (fixAct?.dispose) {
                await fixAct.dispose().catch(disposeErr => {
                  console.warn('agent-studio: auto-fix activation dispose failed:', disposeErr?.message ?? disposeErr);
                });
              }
            }
            if (fixSettled?.stopReason !== 'completed') break;
            checkRes = await invoke('workspace.autocheck.run', { workspace_id: wsId }, signal);
          }
          if (fixAttempts > 0 && activation.childId && !signal?.aborted) {
            const refreshedDiff = await invoke('agent.diff', { run_id: activation.childId, refresh: true }, signal).catch(diffErr => {
              console.warn('agent-studio: auto-fix diff refresh skipped:', diffErr?.message ?? diffErr);
              return null;
            });
            const nextSummary = compactDiffSummary(refreshedDiff);
            if (nextSummary) result.diff_summary = nextSummary;
          }
          if (checkRes?.ran) {
            result.auto_check = {
              passed: Boolean(checkRes.passed), exit_code: checkRes.exit_code, duration_ms: checkRes.duration_ms,
              command: checkRes.command || acCfg.command, fix_attempts: fixAttempts,
              ...(checkRes.output_tail && !checkRes.passed ? { output_tail: checkRes.output_tail } : {}),
            };
          }
        }
      } catch (acErr) {
        console.warn('agent-studio: post-turn autocheck skipped:', acErr?.message ?? acErr);
      }
    }

    // Optional physically :ro Verifier gate after a completed run (fail-closed on non-sandbox workspaces; budget & concurrency guarded).
    if (task.verify === true && settled.stopReason === 'completed' && !signal?.aborted) {
      if (!wsId || targetWs?.kind !== 'sandbox' || typeof invoke !== 'function') {
        result.verifier = { verdict: 'skipped', reason: 'read-only verifier requires a Docker sandbox workspace' };
      } else {
        const m = typeof collectMetrics === 'function' ? collectMetrics() : { activeRuns: 0, fleetCostUsd: 0, fleetEstimatedCostUsd: 0 };
        const effCost = (m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0);
        const occupied = (m.activeRuns ?? 0) + (slotTracker?.unregisteredCount?.(coordinator) ?? 0);
        if (limits && occupied >= limits.maxConcurrentRuns) {
          if (store) auditRpcFailure(store, { method: 'verifier.run', principal, code: 'super-agent-concurrency-limit' });
          result.verifier = { verdict: 'skipped', reason: `concurrency cap reached (${occupied}/${limits.maxConcurrentRuns})` };
        } else if (limits && limits.hardCostUsd > 0 && effCost >= limits.hardCostUsd) {
          if (store) auditRpcFailure(store, { method: 'verifier.run', principal, code: 'super-agent-budget-exceeded' });
          result.verifier = { verdict: 'skipped', reason: `USD budget cap reached ($${effCost.toFixed(4)} >= $${limits.hardCostUsd})` };
        } else {
          const releaseSlot = slotTracker?.acquire?.() ?? (() => {});
          try {
            const vRes = await invoke('verifier.run', {
              workspace_id: wsId,
              ...(typeof task.verify_prompt === 'string' && task.verify_prompt.trim() ? { prompt: task.verify_prompt.trim() } : {}),
            }, signal);
            const verifierRunId = vRes?.verifier_run_id ?? vRes?.run_id;
            result.verifier = {
              verdict: vRes?.verdict ?? (vRes?.passed ? 'pass' : 'fail'),
              ...(verifierRunId ? { run_id: verifierRunId } : {}),
              ...(vRes?.summary ? { summary: redactSubagentDiagnostic(vRes.summary, 1024) } : {}),
            };
          } catch (vErr) {
            result.verifier = { verdict: 'error', reason: redactSubagentDiagnostic(vErr?.message ?? String(vErr), 512) };
          } finally {
            releaseSlot();
          }
        }
      }
    }

    // Optional clean-only removal of temporary derived worktrees (NEVER removes dirty or ahead branches).
    if (task.cleanup_if_clean === true && derivedWs?.workspace_id && typeof invoke === 'function' && !signal?.aborted) {
      try {
        const st = await invoke('workspace.worktree.status', { workspace_id: derivedWs.workspace_id }, signal);
        if (st && !st.dirty && (st.ahead ?? 0) === 0) {
          await invoke('workspace.remove', { workspace_id: derivedWs.workspace_id, force: false }, signal);
          result.cleaned_up = true;
        }
      } catch (cleanErr) {
        console.warn('agent-studio: clean-worktree cleanup skipped:', cleanErr?.message ?? cleanErr);
      }
    }

    return result;
  } catch (err) {
    // Clean up an empty derived worktree if subagent failed to start at all (zero orphan leak).
    if (derivedWs?.workspace_id && !activation && typeof invoke === 'function') {
      await invoke('workspace.remove', { workspace_id: derivedWs.workspace_id, force: true }).catch(rmErr => {
        console.warn('agent-studio: orphan worktree cleanup skipped:', rmErr?.message ?? rmErr);
      });
    }
    return {
      index,
      label,
      ...(activation?.childId ? { run_id: activation.childId } : {}),
      ...(derivedWs?.workspace_id && activation ? { workspace_id: derivedWs.workspace_id, derived_worktree: true } : {}),
      stop_reason: signal?.aborted ? 'aborted' : 'error',
      output: '',
      diagnostic: redactSubagentDiagnostic(err?.message ?? String(err)),
    };
  } finally {
    if (activation?.dispose) {
      try {
        await activation.dispose();
      } catch (disposeErr) {
        if (result && !result.diagnostic) {
          result.diagnostic = redactSubagentDiagnostic(disposeErr?.message ?? String(disposeErr));
        }
      }
    }
  }
}

/**
 * First-class structured single-task delegation tool (`studio_sandbox_delegate`) for Super Agent.
 * Replaces brittle `[studio-target: ...]` text prefixes with typed JSON Schema routing,
 * one-call `isolation: 'worktree'`, automatic diff/usage enrichment, and optional `:ro` Verifier gate.
 */
export function createSandboxDelegateTool({
  ctx, providerName = 'studio-sandbox', limits, router, acts, anchorsRoot, store, principal,
  workspaces, hosts, invoke, collectMetrics, slotTracker, coordinator,
}) {
  return {
    name: STUDIO_SANDBOX_DELEGATE_TOOL,
    description: 'Delegate one focused coding/review/research task to a remote host or --network none Docker sandbox with typed target routing, optional one-call isolation="worktree" checkout derivation, automatic diff/usage summary enrichment, optional JSON Schema output_schema, and optional physically :ro Verifier gate (verify=true).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        label: { type: 'string' },
        workspace: { type: 'string' },
        host: { type: 'string' },
        backend: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string' },
        isolation: { type: 'string', enum: ['shared', 'worktree'] },
        branch: { type: 'string' },
        base_ref: { type: 'string' },
        worktree: { oneOf: [{ type: 'boolean' }, { type: 'object', additionalProperties: false, properties: { branch: { type: 'string' }, base_ref: { type: 'string' }, mode: { type: 'string', enum: ['sandbox-clone', 'host-worktree'] } } }] },
        prompt: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 3600000 },
        output_schema: { type: 'object', additionalProperties: true },
        verify: { type: 'boolean' },
        verify_prompt: { type: 'string' },
        auto_check: { type: 'boolean' },
        cleanup_if_clean: { type: 'boolean' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    ...studioPresenters('studio_sandbox_delegate'),
    async execute(args, exec) {
      assertNotInWorkspaceSession({
        acts, parent: exec?.agent, router,
        workingDirectory: ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory,
        anchorsRoot, store, principal,
      });
      requireThat(args && typeof args === 'object' && typeof args.prompt === 'string' && args.prompt.trim().length > 0,
        'invalid-input', 'prompt must be a non-empty string');
      const parent = exec?.agent;
      requireThat(parent !== undefined, 'subagent-context-unavailable', 'studio_sandbox_delegate requires a live parent agent');
      const subagents = ctx?.get?.('subagents') ?? ctx?.subagents;
      requireThat(subagents && typeof subagents.startActivation === 'function', 'subagent-provider-unavailable', 'dsh subagents service is not mounted');

      const out = await runSandboxDelegationTask({
        task: args, index: 0, fallbackLabel: 'delegate', parent, signal: exec?.signal, subagents, providerName,
        workspaces, hosts, router, principal, invoke, limits, collectMetrics, slotTracker, coordinator, store,
      });
      const { index: _unused, ...clean } = out;
      return clean;
    },
  };
}
