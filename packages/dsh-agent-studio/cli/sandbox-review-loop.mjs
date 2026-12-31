// Bounded Coder <-> Reviewer/Verifier autonomous peer collaboration loop (`studio_sandbox_review_loop`).
// Preserves --network none Docker sandbox isolation and zero-secret boundaries while letting heterogeneous
// remote backends exchange structured review findings across 1..4 rounds without bouncing through Super Agent context.
import { StudioError, requireThat } from '../store.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import {
  assertNotInWorkspaceSession, redactSubagentDiagnostic, redactSubagentText, sanitizeSubagentLabel,
} from './sandbox-subagent-helpers.mjs';
import { aggregateBatchTotals, runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';
import { studioPresenters } from './tool-presentation.mjs';
import { compileReviewLoopToPlaybook, launchDetachedWorkflow } from './workflow-convergence.mjs';

export const STUDIO_SANDBOX_REVIEW_LOOP_TOOL = 'studio_sandbox_review_loop';

const MAX_REVIEW_ROUNDS = 4;
const MAX_BLACKBOARD_TEXT = 2400;
const MAX_ISSUES = 16;

export const REVIEW_VERDICT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['verdict', 'summary'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'detail'],
        properties: {
          severity: { type: 'string', enum: ['blocking', 'major', 'minor', 'nit'] },
          file: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
  },
});

function clipRedacted(value, maxLen = MAX_BLACKBOARD_TEXT) {
  const safe = redactSubagentText(String(value ?? '').trim());
  return safe.length > maxLen ? `${safe.slice(0, maxLen)}… [truncated]` : safe;
}

/** Normalize structured reviewer verdict (or safe JSON fallback) with fail-closed validation. */
export function normalizeReviewVerdict(res) {
  const s = res?.structured;
  if (s && typeof s === 'object' && (s.verdict === 'approve' || s.verdict === 'request_changes')) {
    const rawIssues = Array.isArray(s.issues) ? s.issues.slice(0, MAX_ISSUES) : [];
    return {
      ok: true,
      verdict: s.verdict,
      summary: clipRedacted(s.summary || '', 1200),
      issues: rawIssues
        .filter(i => i && typeof i === 'object' && typeof i.detail === 'string' && i.detail.trim())
        .map(i => ({
          severity: ['blocking', 'major', 'minor', 'nit'].includes(i.severity) ? i.severity : 'major',
          ...(typeof i.file === 'string' && i.file.trim() ? { file: i.file.trim().slice(0, 240) } : {}),
          detail: clipRedacted(i.detail, 400),
        })),
    };
  }
  return {
    ok: false,
    verdict: 'error',
    summary: redactSubagentDiagnostic(res?.diagnostic || res?.output || 'reviewer did not return a valid structured verdict', 600),
    issues: [],
  };
}

/** Build round-2+ Coder revision prompt directly from redacted Reviewer blackboard findings. */
export function buildCoderRevisionPrompt(basePrompt, round, prevEntry) {
  const issuesText = (prevEntry.issues ?? []).length > 0
    ? prevEntry.issues.map((i, idx) => `${idx + 1}. [${i.severity}]${i.file ? ` (${i.file})` : ''} ${i.detail}`).join('\n')
    : '- See reviewer summary above.';
  return [
    String(basePrompt ?? '').trim(),
    '',
    `[Peer Review Blackboard — Round ${round - 1} -> Round ${round}]`,
    `Reviewer verdict: ${prevEntry.verdict}`,
    `Reviewer summary: ${prevEntry.review_summary || '(none)'}`,
    'Findings to address:',
    issuesText,
    'Apply targeted fixes in the current workspace, re-verify affected behavior, and summarize what you changed.',
  ].join('\n');
}

/** Build read-only Reviewer prompt containing redacted Coder handoff & real diff summary. */
export function buildReviewerPrompt({ customPrompt, round, maxRounds, coderResult, verifyCommands = [] }) {
  const ds = coderResult?.diff_summary;
  const files = Array.isArray(ds?.files)
    ? ds.files.slice(0, 24).map(f => (typeof f === 'string' ? f : (f?.path ?? ''))).filter(Boolean).join(', ')
    : '';
  const diffLine = ds
    ? `${ds.total_files ?? 0} file(s), +${ds.additions ?? 0}/-${ds.deletions ?? 0}${files ? ` [${files}]` : ''}`
    : '(no tracked diff metadata captured — inspect git status/diff directly)';
  const cmds = Array.isArray(verifyCommands) && verifyCommands.length > 0
    ? `Suggested read-only verification commands:\n${verifyCommands.slice(0, 6).map(c => `- ${String(c).slice(0, 200)}`).join('\n')}`
    : '';
  return [
    customPrompt?.trim() || 'Perform a rigorous peer code review of the current workspace changes.',
    '',
    `[Review Round ${round}/${maxRounds} — STRICT READ-ONLY PEER REVIEW]`,
    '- Do NOT modify, create, or delete repository files. Only inspect code, git diff, and run read-only verification/test commands.',
    `- Changed files summary: ${diffLine}`,
    ...(cmds ? [cmds] : []),
    '- Coder handoff summary:',
    clipRedacted(coderResult?.output || '(no output)', 1800),
    '',
    'Return ONLY a structured verdict JSON matching the schema (`verdict: "approve"` when ready, or `"request_changes"` with specific actionable `issues`).',
  ].join('\n');
}

function checkFleetBudget({ limits, collectMetrics, store, principal }) {
  if (!limits || typeof collectMetrics !== 'function') return null;
  const m = collectMetrics();
  const effectiveCost = Math.round(((m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0)) * 1e6) / 1e6;
  if (limits.hardCostUsd > 0 && effectiveCost >= limits.hardCostUsd) {
    if (store) auditRpcFailure(store, { method: STUDIO_SANDBOX_REVIEW_LOOP_TOOL, principal, code: 'super-agent-budget-exceeded' });
    return `Super Agent fleet USD budget cap reached ($${effectiveCost.toFixed(4)} >= $${limits.hardCostUsd})`;
  }
  return null;
}

/**
 * Create the native `studio_sandbox_review_loop` tool for Super Agent.
 * Executes an autonomous, budget-guarded Coder <-> Reviewer/Verifier loop on a shared isolated worktree
 * with redacted blackboard handoffs, optional `:ro` Verifier gate, and optional checkpoint-backed integration.
 */
export function createSandboxReviewLoopTool({
  ctx, limits, router, acts, anchorsRoot, store, principal, workspaces, hosts, invoke,
  collectMetrics, slotTracker, coordinator, playbooks = null, workflowEngine = null, guard = null, providerName = 'studio-sandbox', missionTracker = sharedMissionTracker,
}) {
  return {
    name: STUDIO_SANDBOX_REVIEW_LOOP_TOOL,
    description: 'Run an autonomous bounded Coder <-> Reviewer peer collaboration loop (1..4 rounds) in a shared isolated remote worktree/sandbox without bouncing every review round through Super Agent context. Supports heterogeneous backends/models (e.g. Codex implements, Claude/DeepSeek reviews), structured approve/request_changes blackboard handoffs, optional :ro Verifier gate, and optional checkpoint-backed integration on approval.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['coder'],
      properties: {
        workspace: { type: 'string', description: 'Base workspace id or name.' },
        host: { type: 'string', description: 'Optional host id or name.' },
        isolation: { type: 'string', enum: ['none', 'worktree'], description: 'Set "worktree" to derive one isolated worktree shared across all Coder/Reviewer rounds.' },
        branch: { type: 'string', description: 'Optional branch name when isolation="worktree".' },
        base_ref: { type: 'string', description: 'Optional base git ref when isolation="worktree".' },
        max_rounds: { type: 'integer', minimum: 1, maximum: MAX_REVIEW_ROUNDS, description: 'Maximum Coder->Reviewer rounds (1..4, default 2).' },
        coder: {
          type: 'object',
          additionalProperties: false,
          required: ['prompt'],
          properties: {
            label: { type: 'string' },
            prompt: { type: 'string' },
            backend: { type: 'string' },
            model: { type: 'string' },
            reasoning_effort: { type: 'string' },
            timeout_ms: { type: 'integer', minimum: 5000, maximum: 600000 },
          },
        },
        reviewer: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string' },
            prompt: { type: 'string' },
            backend: { type: 'string' },
            model: { type: 'string' },
            reasoning_effort: { type: 'string' },
            timeout_ms: { type: 'integer', minimum: 5000, maximum: 600000 },
            verify_commands: { type: 'array', items: { type: 'string' }, maxItems: 6 },
          },
        },
        verify: { type: 'boolean', description: 'When true, run mechanical :ro Verifier container after Reviewer approves (Docker sandboxes).' },
        verify_prompt: { type: 'string' },
        integrate_into: { type: 'string', description: 'Optional target workspace id to preflight & checkpoint-merge cleanly ONLY after approval (and passing :ro verify if enabled).' },
        cleanup_if_clean: { type: 'boolean' },
        detached: { type: 'boolean', description: 'When true, compile Coder -> :ro Verifier review workflow and run durably via Layer 2 WorkflowEngine (returns workflow_run_id immediately).' },
        op_id: { type: 'string' },
        project_id: { type: 'string' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    ...studioPresenters('studio_sandbox_review_loop'),
    async execute(args, exec) {
      assertNotInWorkspaceSession({
        acts, parent: exec?.agent, router,
        workingDirectory: ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory,
        anchorsRoot, store, principal,
      });
      const coderSpec = args?.coder;
      requireThat(coderSpec && typeof coderSpec === 'object' && typeof coderSpec.prompt === 'string' && coderSpec.prompt.trim().length > 0,
        'invalid-input', 'coder.prompt is required');
      const reviewerSpec = args?.reviewer && typeof args.reviewer === 'object' ? args.reviewer : {};
      const maxRounds = Math.min(MAX_REVIEW_ROUNDS, Math.max(1, Number.isInteger(args?.max_rounds) ? args.max_rounds : 2));
      if (args.detached === true) {
        const spec = compileReviewLoopToPlaybook({ coder: coderSpec, reviewer: reviewerSpec, maxRounds, verifyPrompt: args.verify_prompt, maxBudgetUsd: limits?.hardCostUsd });
        return launchDetachedWorkflow({ workflowEngine, playbooks, principal, workspaces, environmentCandidate: args.workspace, projectId: args.project_id, opId: args.op_id, goal: coderSpec.prompt, playbookSpec: spec, guard, exec });
      }
      const subagents = ctx?.get?.('subagents') ?? ctx?.subagents;
      requireThat(Boolean(subagents && typeof subagents.startActivation === 'function'),
        'subagents-unavailable', 'dsh subagents service is unavailable');

      const genericLabels = new Set(['coder', 'worker', 'task', 'agent', 'impl', 'review']);
      const rawLabel = typeof coderSpec.label === 'string' ? coderSpec.label.trim() : '';
      const firstLine = String(coderSpec.prompt).trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
      const promptTitle = firstLine.length > 88 ? `${firstLine.slice(0, 87).trimEnd()}…` : firstLine;
      const missionTitle = (typeof args?.title === 'string' && args.title.trim())
        || (rawLabel && !genericLabels.has(rawLabel.toLowerCase()) ? rawLabel : promptTitle);
      if (store) missionTracker.bindStore?.(store);
      const mission = missionTracker.start({
        principal, kind: 'review_loop',
        title: missionTitle,
        totalSteps: maxRounds, workspaceId: args?.workspace || null,
      });
      const signal = exec?.signal ? AbortSignal.any([exec.signal, mission.signal]) : mission.signal;
      const allRuns = [];
      const blackboard = [];
      let activeWorkspaceId = args?.workspace;
      let activeWorkspaceName = null;
      let activeBranch = null;
      let derivedWorktree = false;
      let finalStatus = 'changes_requested';
      let finalVerdict = null;
      let stopReasonDetail = null;
      let lastDiffSummary = null;
      let verifier = null;
      let integration = null;

      try {
      for (let round = 1; round <= maxRounds; round += 1) {
        if (signal?.aborted) { finalStatus = 'aborted'; break; }
        const budgetErr = checkFleetBudget({ limits, collectMetrics, store, principal });
        if (budgetErr) { finalStatus = 'budget_stopped'; stopReasonDetail = budgetErr; break; }

        const prevEntry = blackboard[blackboard.length - 1] ?? null;
        const steerBeforeCoder = missionTracker.consumeGuidance(mission.mission_id);
        const steerSuffix = steerBeforeCoder.length > 0
          ? `\n\n[Operator Mid-Flight Guidance]\n${steerBeforeCoder.map(g => `- ${g.text}`).join('\n')}` : '';
        const coderPrompt = `${round === 1 ? coderSpec.prompt : buildCoderRevisionPrompt(coderSpec.prompt, round, prevEntry)}${steerSuffix}`;
        const coderLabel = sanitizeSubagentLabel(coderSpec.label ? `${coderSpec.label}-r${round}` : `coder-r${round}`) ?? `coder-r${round}`;
        missionTracker.update(mission.mission_id, { current_step: round, phase: 'coding', active_run_ids: [] });
        const coderTask = {
          label: coderLabel,
          prompt: coderPrompt,
          workspace: activeWorkspaceId,
          ...(round === 1 && !derivedWorktree && args?.host ? { host: args.host } : {}),
          ...(round === 1 && args?.isolation === 'worktree' ? { isolation: 'worktree', branch: args.branch, base_ref: args.base_ref } : {}),
          ...(coderSpec.backend ? { backend: coderSpec.backend } : {}),
          ...(coderSpec.model ? { model: coderSpec.model } : {}),
          ...(coderSpec.reasoning_effort ? { reasoning_effort: coderSpec.reasoning_effort } : {}),
          ...(coderSpec.timeout_ms ? { timeout_ms: coderSpec.timeout_ms } : {}),
        };

        const coderRes = await runSandboxDelegationTask({
          task: coderTask, index: (round - 1) * 2, fallbackLabel: coderLabel,
          parent: exec?.agent, signal, subagents, providerName,
          workspaces, hosts, router, principal, invoke, limits, collectMetrics, slotTracker, coordinator, store,
          onChildStarted: rid => missionTracker.update(mission.mission_id, { active_run_ids: [rid] }),
        });
        allRuns.push(coderRes);
        if (coderRes.workspace_id) activeWorkspaceId = coderRes.workspace_id;
        if (coderRes.workspace_name) activeWorkspaceName = coderRes.workspace_name;
        if (coderRes.branch) activeBranch = coderRes.branch;
        if (coderRes.derived_worktree) derivedWorktree = true;
        if (coderRes.diff_summary) lastDiffSummary = coderRes.diff_summary;
        missionTracker.update(mission.mission_id, {
          workspace_id: activeWorkspaceId, workspace_name: activeWorkspaceName, branch: activeBranch, active_run_ids: [],
        });

        if (coderRes.stop_reason !== 'completed') {
          finalStatus = coderRes.stop_reason === 'aborted' ? 'aborted' : 'error';
          stopReasonDetail = coderRes.diagnostic || `coder failed on round ${round}`;
          blackboard.push({ round, coder_run_id: coderRes.run_id ?? null, coder_stop_reason: coderRes.stop_reason, error: stopReasonDetail });
          break;
        }

        const revBudgetErr = checkFleetBudget({ limits, collectMetrics, store, principal });
        if (revBudgetErr) {
          finalStatus = 'budget_stopped';
          stopReasonDetail = revBudgetErr;
          blackboard.push({ round, coder_run_id: coderRes.run_id ?? null, coder_summary: clipRedacted(coderRes.output, 800), reviewer_skipped: revBudgetErr });
          break;
        }

        const revLabel = sanitizeSubagentLabel(reviewerSpec.label ? `${reviewerSpec.label}-r${round}` : `reviewer-r${round}`) ?? `reviewer-r${round}`;
        const steerBeforeRev = missionTracker.consumeGuidance(mission.mission_id);
        const revSteer = steerBeforeRev.length > 0
          ? `\n\n[Operator Mid-Flight Guidance]\n${steerBeforeRev.map(g => `- ${g.text}`).join('\n')}` : '';
        missionTracker.update(mission.mission_id, { current_step: round, phase: 'reviewing', active_run_ids: [] });
        const revTask = {
          label: revLabel,
          auto_check: false,
          prompt: `${buildReviewerPrompt({
            customPrompt: reviewerSpec.prompt, round, maxRounds, coderResult: coderRes, verifyCommands: reviewerSpec.verify_commands,
          })}${revSteer}`,
          workspace: activeWorkspaceId,
          ...(reviewerSpec.backend ? { backend: reviewerSpec.backend } : {}),
          ...(reviewerSpec.model ? { model: reviewerSpec.model } : {}),
          ...(reviewerSpec.reasoning_effort ? { reasoning_effort: reviewerSpec.reasoning_effort } : {}),
          ...(reviewerSpec.timeout_ms ? { timeout_ms: reviewerSpec.timeout_ms } : {}),
          output_schema: REVIEW_VERDICT_SCHEMA,
        };

        const revRes = await runSandboxDelegationTask({
          task: revTask, index: (round - 1) * 2 + 1, fallbackLabel: revLabel,
          parent: exec?.agent, signal, subagents, providerName,
          workspaces, hosts, router, principal, invoke, limits, collectMetrics, slotTracker, coordinator, store,
          onChildStarted: rid => missionTracker.update(mission.mission_id, { active_run_ids: [rid] }),
        });
        allRuns.push(revRes);
        const parsed = normalizeReviewVerdict(revRes);
        const entry = {
          round,
          coder_run_id: coderRes.run_id ?? null,
          coder_summary: clipRedacted(coderRes.output, 800),
          reviewer_run_id: revRes.run_id ?? null,
          verdict: parsed.verdict,
          review_summary: parsed.summary,
          issues: parsed.issues,
        };
        blackboard.push(entry);
        missionTracker.update(mission.mission_id, {
          active_run_ids: [],
          blackboard_entry: { round, verdict: parsed.verdict, summary: parsed.summary, issues: parsed.issues },
        });
        finalVerdict = parsed.verdict;

        if (revRes.stop_reason !== 'completed' || !parsed.ok) {
          finalStatus = revRes.stop_reason === 'aborted' ? 'aborted' : 'error';
          stopReasonDetail = parsed.summary || revRes.diagnostic || `reviewer failed on round ${round}`;
          break;
        }
        if (parsed.verdict === 'approve') {
          finalStatus = 'approved';
          break;
        }
      }

      // Optional mechanical :ro Verifier gate after peer approval (budget & concurrency guarded; O-P1-2 & P0-11).
      if (finalStatus === 'approved' && args?.verify === true && activeWorkspaceId && typeof invoke === 'function' && !signal?.aborted) {
        const vBudgetErr = checkFleetBudget({ limits, collectMetrics, store, principal });
        const m = typeof collectMetrics === 'function' ? collectMetrics() : null;
        const occupied = m ? (m.activeRuns + (slotTracker?.unregisteredCount?.(coordinator) ?? 0)) : 0;
        if (vBudgetErr) {
          verifier = { verdict: 'skipped', reason: vBudgetErr };
        } else if (limits && m && occupied >= limits.maxConcurrentRuns) {
          if (store) auditRpcFailure(store, { method: 'verifier.run', principal, code: 'super-agent-concurrency-limit' });
          verifier = { verdict: 'skipped', reason: `concurrency cap reached (${occupied}/${limits.maxConcurrentRuns})` };
        } else {
          const releaseSlot = slotTracker?.acquire?.() ?? (() => {});
          try {
            const vRes = await invoke('verifier.run', {
              workspace_id: activeWorkspaceId,
              ...(typeof args.verify_prompt === 'string' && args.verify_prompt.trim() ? { prompt: args.verify_prompt.trim() } : {}),
            }, signal);
            const verifierRunId = vRes?.verifier_run_id ?? vRes?.run_id;
            verifier = {
              verdict: vRes?.verdict ?? (vRes?.passed ? 'pass' : 'fail'),
              ...(verifierRunId ? { run_id: verifierRunId } : {}),
              ...(vRes?.summary ? { summary: redactSubagentDiagnostic(vRes.summary, 1024) } : {}),
            };
          } catch (vErr) {
            verifier = { verdict: 'error', reason: redactSubagentDiagnostic(vErr?.message ?? String(vErr), 512) };
          } finally {
            releaseSlot();
          }
        }
        if (verifier?.verdict !== 'pass') {
          finalStatus = 'verifier_failed';
          stopReasonDetail = verifier?.summary || verifier?.reason || `read-only verifier verdict: ${verifier?.verdict ?? 'unknown'}`;
        }
      }

      // Optional checkpoint-backed integration ONLY when approved (and :ro verifier passed when requested).
      const canIntegrate = finalStatus === 'approved'
        && (!args?.verify || verifier?.verdict === 'pass')
        && typeof args?.integrate_into === 'string' && args.integrate_into.trim()
        && activeWorkspaceId && activeWorkspaceId !== args.integrate_into.trim()
        && typeof invoke === 'function' && !signal?.aborted;
      if (canIntegrate) {
        const targetId = args.integrate_into.trim();
        try {
          const pre = await invoke('workspace.worktree.integrate', {
            target_workspace_id: targetId, source_workspace_ids: [activeWorkspaceId], dry_run: true,
          }, signal);
          if (!pre?.can_apply_cleanly) {
            integration = { applied: false, blocked: true, target_workspace_id: targetId, reason: 'overlap-or-conflict', preflight: pre };
          } else {
            const applied = await invoke('workspace.worktree.integrate', {
              target_workspace_id: targetId, source_workspace_ids: [activeWorkspaceId], dry_run: false,
              label: `Review loop approved (${activeWorkspaceName || activeWorkspaceId})`,
            }, signal);
            integration = {
              applied: true,
              target_workspace_id: targetId,
              applied_files: applied?.applied_files ?? [],
              backup_checkpoint_id: applied?.backup_checkpoint?.id ?? null,
            };
          }
        } catch (intErr) {
          integration = { applied: false, blocked: true, target_workspace_id: targetId, error: redactSubagentDiagnostic(intErr?.message ?? String(intErr), 512) };
        }
        if (integration?.blocked === true) {
          finalStatus = 'integration_failed';
          stopReasonDetail = integration.error || integration.reason || 'integration blocked';
        }
      }

      let cleanedUp = false;
      if (args?.cleanup_if_clean === true && derivedWorktree && activeWorkspaceId && typeof invoke === 'function' && !signal?.aborted) {
        try {
          const st = await invoke('workspace.worktree.status', { workspace_id: activeWorkspaceId }, signal);
          if (st && !st.dirty && (st.ahead ?? 0) === 0) {
            await invoke('workspace.remove', { workspace_id: activeWorkspaceId, force: false }, signal);
            cleanedUp = true;
          }
        } catch (cleanErr) { console.warn('agent-studio: review loop cleanup skipped:', cleanErr?.message ?? cleanErr); }
      }

      return {
        mission_id: mission.mission_id, status: finalStatus, rounds_completed: blackboard.length, max_rounds: maxRounds,
        ...(activeWorkspaceId ? { workspace_id: activeWorkspaceId } : {}),
        ...(activeWorkspaceName ? { workspace_name: activeWorkspaceName } : {}),
        ...(activeBranch ? { branch: activeBranch } : {}),
        ...(derivedWorktree ? { derived_worktree: true } : {}),
        ...(cleanedUp ? { cleaned_up: true } : {}),
        ...(finalVerdict ? { final_verdict: finalVerdict } : {}),
        ...(stopReasonDetail ? { diagnostic: stopReasonDetail } : {}),
        ...(lastDiffSummary ? { diff_summary: lastDiffSummary } : {}),
        ...(verifier ? { verifier } : {}),
        ...(integration ? { integration } : {}),
        blackboard, totals: aggregateBatchTotals(allRuns),
      };
      } finally {
        missionTracker.complete(mission.mission_id, {
          state: finalStatus,
          summary: stopReasonDetail || blackboard[blackboard.length - 1]?.review_summary || finalStatus,
        });
      }
    },
  };
}
