// Zero-eval declarative multi-stage DAG orchestrator (`studio_sandbox_pipeline`) for DSH Super Agent (I3 safe).
// Supports 1..8 sequential stages, parallel tasks per stage, `inherit_workspace_from` worktree handoff,
// safe `{{prev.<label>.<field>}}` template interpolation (redacted & bounded, zero eval),
// optional stage-end `integrate_into` atomic checkpoint integration, and fleet-wide totals.
import { requireThat } from '../store.mjs';
import {
  assertNotInWorkspaceSession, redactSubagentDiagnostic, redactSubagentText, sanitizeSubagentLabel,
} from './sandbox-subagent-helpers.mjs';
import { aggregateBatchTotals, runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';
import { studioPresenters } from './tool-presentation.mjs';
import { compilePipelineToPlaybook, launchDetachedWorkflow } from './workflow-convergence.mjs';

export const STUDIO_SANDBOX_PIPELINE_TOOL = 'studio_sandbox_pipeline';
const MAX_STAGES = 8;
const MAX_TASKS_PER_STAGE = 16;
const MAX_TOTAL_TASKS = 32;
const MAX_INTERP_CHARS = 16 * 1024;
const PLACEHOLDER_RE = /\{\{\s*prev\.([A-Za-z0-9._-]+)\.([a-z_]+)\s*\}\}/g;
const ALLOWED_INTERP_FIELDS = new Set([
  'output', 'workspace_id', 'workspace_name', 'branch', 'stop_reason', 'diff_summary', 'structured', 'verifier',
]);

function formatPrevField(entry, field) {
  if (!entry || !ALLOWED_INTERP_FIELDS.has(field)) return null;
  const val = entry[field];
  if (val === undefined || val === null) return '';
  const raw = typeof val === 'string' ? val : JSON.stringify(val);
  const safe = redactSubagentText(raw);
  return safe.length > MAX_INTERP_CHARS ? `${safe.slice(0, MAX_INTERP_CHARS)}… [truncated]` : safe;
}

/**
 * Pure zero-eval placeholder interpolation for `{{prev.<label>.<field>}}`.
 * Fails closed when referencing an unknown prior label or unsupported field.
 */
export function interpolatePipelinePrompt(template, prevByLabel) {
  const src = String(template ?? '');
  return src.replace(PLACEHOLDER_RE, (_full, label, field) => {
    requireThat(ALLOWED_INTERP_FIELDS.has(field), 'invalid-input',
      `unsupported pipeline placeholder field "${field}" (allowed: ${[...ALLOWED_INTERP_FIELDS].join(', ')})`);
    requireThat(prevByLabel.has(label), 'invalid-input',
      `pipeline placeholder references unknown prior task label "${label}"`);
    return formatPrevField(prevByLabel.get(label), field);
  });
}

function buildTaskSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['prompt'],
    properties: {
      label: { type: 'string' },
      workspace: { type: 'string' },
      inherit_workspace_from: { type: 'string' },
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
      cleanup_if_clean: { type: 'boolean' },
    },
  };
}

/**
 * Declarative multi-stage DAG fan-out/handoff tool (`studio_sandbox_pipeline`) for Super Agent.
 * Zero central-host code execution (I3 compliant).
 */
export function createSandboxPipelineTool({
  ctx, providerName = 'studio-sandbox', limits, router, acts, anchorsRoot, store, principal,
  workspaces, hosts, invoke, collectMetrics, slotTracker, coordinator, playbooks = null, workflowEngine = null, guard = null, missionTracker = sharedMissionTracker,
}) {
  return {
    name: STUDIO_SANDBOX_PIPELINE_TOOL,
    description: 'Run a declarative 1..8 stage DAG across remote hosts / --network none Docker sandboxes with zero central-host eval. Tasks within a stage execute in parallel; downstream stages can reuse upstream worktrees via inherit_workspace_from="<label>", safely reference upstream results via {{prev.<label>.output|workspace_id|branch|diff_summary|structured|verifier}}, and optionally preflight & atomically integrate stage worktrees via integrate_into.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['stages'],
      properties: {
        stages: {
          type: 'array', minItems: 1, maxItems: MAX_STAGES,
          items: {
            type: 'object', additionalProperties: false, required: ['tasks'],
            properties: {
              name: { type: 'string' },
              tasks: { type: 'array', minItems: 1, maxItems: MAX_TASKS_PER_STAGE, items: buildTaskSchema() },
              max_concurrency: { type: 'integer', minimum: 1, maximum: 64 },
              stop_on_error: { type: 'boolean' },
              integrate_into: { type: 'string' },
              allow_overlap: { type: 'boolean' },
            },
          },
        },
        max_concurrency: { type: 'integer', minimum: 1, maximum: 64 },
        stop_on_stage_error: { type: 'boolean' },
        detached: { type: 'boolean', description: 'When true, compile to a declarative Playbook and execute durably via Layer 2 WorkflowEngine (returns workflow_run_id immediately and survives restarts).' },
        op_id: { type: 'string' },
        environment_id: { type: 'string' },
        project_id: { type: 'string' },
        goal: { type: 'string' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    ...studioPresenters('studio_sandbox_pipeline'),
    async execute(args, exec) {
      assertNotInWorkspaceSession({
        acts, parent: exec?.agent, router,
        workingDirectory: ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory,
        anchorsRoot, store, principal,
      });
      requireThat(args && typeof args === 'object' && Array.isArray(args.stages) && args.stages.length >= 1 && args.stages.length <= MAX_STAGES,
        'invalid-input', `stages must be an array of 1..${MAX_STAGES} stage objects`);
      let totalDeclared = 0;
      for (const st of args.stages) {
        requireThat(st && Array.isArray(st.tasks) && st.tasks.length >= 1 && st.tasks.length <= MAX_TASKS_PER_STAGE,
          'invalid-input', `each stage must have 1..${MAX_TASKS_PER_STAGE} tasks`);
        totalDeclared += st.tasks.length;
      }
      requireThat(totalDeclared <= MAX_TOTAL_TASKS, 'invalid-input', `pipeline exceeds ${MAX_TOTAL_TASKS} total tasks`);

      if (args.detached === true) {
        const firstWs = args.environment_id || args.stages.flatMap(s => s.tasks).find(t => t?.workspace)?.workspace;
        const goal = args.goal || args.stages.map((s, i) => s.name || `stage-${i + 1}`).join(' -> ');
        const spec = compilePipelineToPlaybook({ stages: args.stages, goal, maxBudgetUsd: limits?.hardCostUsd });
        return launchDetachedWorkflow({ workflowEngine, playbooks, principal, workspaces, environmentCandidate: firstWs, projectId: args.project_id, opId: args.op_id, goal, playbookSpec: spec, guard, exec });
      }

      const parent = exec?.agent;
      requireThat(parent !== undefined, 'subagent-context-unavailable', 'studio_sandbox_pipeline requires a live parent agent');
      const subagents = ctx?.get?.('subagents') ?? ctx?.subagents;
      requireThat(subagents && typeof subagents.startActivation === 'function', 'subagent-provider-unavailable', 'dsh subagents service is not mounted');

      const stopOnStageError = args.stop_on_stage_error !== false;
      const defaultCap = Math.max(1, Math.min(args.max_concurrency ?? limits.maxConcurrentRuns, limits.maxConcurrentRuns));
      if (store) missionTracker.bindStore?.(store);
      const mission = missionTracker.start({
        principal, kind: 'pipeline',
        title: args.stages.map((s, i) => s.name || `stage-${i + 1}`).join(' → '),
        totalSteps: args.stages.length,
      });
      const rootSignal = exec?.signal ? AbortSignal.any([exec.signal, mission.signal]) : mission.signal;
      const prevByLabel = new Map();
      const stageReports = [];
      const allResults = [];
      let halted = false;

      try {
      for (let sIdx = 0; sIdx < args.stages.length; sIdx += 1) {
        const stage = args.stages[sIdx];
        const stageName = sanitizeSubagentLabel(stage.name) ?? `stage-${sIdx + 1}`;
        if (halted || rootSignal?.aborted) {
          stageReports.push({ index: sIdx, name: stageName, status: 'skipped', results: [] });
          continue;
        }
        const stageGuidance = missionTracker.consumeGuidance(mission.mission_id);
        const guidanceSuffix = stageGuidance.length > 0
          ? `\n\n[Operator Mid-Flight Guidance]\n${stageGuidance.map(g => `- ${g.text}`).join('\n')}` : '';
        const liveRunIds = new Set();
        missionTracker.update(mission.mission_id, { current_step: sIdx + 1, phase: `stage:${stageName}`, active_run_ids: [] });

        const stageCap = Math.max(1, Math.min(stage.max_concurrency ?? defaultCap, limits.maxConcurrentRuns));
        const stopOnTaskError = stage.stop_on_error === true;
        const stageAc = new AbortController();
        const onParentAbort = () => stageAc.abort(rootSignal?.reason ?? 'pipeline aborted');
        if (rootSignal?.aborted) stageAc.abort(rootSignal.reason);
        else rootSignal?.addEventListener?.('abort', onParentAbort, { once: true });

        const stageResults = new Array(stage.tasks.length);
        let cursor = 0;
        const runTask = async tIdx => {
          const rawTask = stage.tasks[tIdx];
          const fallbackLabel = `${stageName}-${tIdx + 1}`;
          const label = sanitizeSubagentLabel(rawTask.label) ?? fallbackLabel;
          try {
            let resolvedWorkspace = rawTask.workspace;
            let inheritedDerivedWorktree = false;
            if (typeof rawTask.inherit_workspace_from === 'string' && rawTask.inherit_workspace_from.trim()) {
              const refLabel = rawTask.inherit_workspace_from.trim();
              const prior = prevByLabel.get(refLabel);
              requireThat(Boolean(prior?.workspace_id), 'invalid-input',
                `inherit_workspace_from "${refLabel}" has no available workspace_id`);
              resolvedWorkspace = prior.workspace_id;
              inheritedDerivedWorktree = Boolean(prior.derived_worktree);
            }
            const prompt = `${interpolatePipelinePrompt(rawTask.prompt, prevByLabel)}${guidanceSuffix}`;
            const task = { ...rawTask, label, workspace: resolvedWorkspace, prompt };
            const res = await runSandboxDelegationTask({
              task, index: tIdx, fallbackLabel, parent, signal: stageAc.signal, subagents, providerName,
              workspaces, hosts, router, principal, invoke, limits, collectMetrics, slotTracker, coordinator, store,
              onChildStarted: rid => { liveRunIds.add(rid); missionTracker.update(mission.mission_id, { active_run_ids: [...liveRunIds] }); },
            });
            if (inheritedDerivedWorktree && res && !res.derived_worktree) res.derived_worktree = true;
            if (res?.run_id) { liveRunIds.delete(res.run_id); missionTracker.update(mission.mission_id, { active_run_ids: [...liveRunIds] }); }
            stageResults[tIdx] = res;
            const taskFailed = res.stop_reason !== 'completed' || (res.verifier && res.verifier.verdict !== 'pass');
            if (stopOnTaskError && taskFailed) stageAc.abort('stop_on_error');
          } catch (err) {
            stageResults[tIdx] = {
              index: tIdx, label, stop_reason: 'error', output: '',
              diagnostic: redactSubagentDiagnostic(err?.message ?? String(err)),
            };
            if (stopOnTaskError) stageAc.abort('stop_on_error');
          }
        };

        try {
          const workers = Array.from({ length: Math.min(stageCap, stage.tasks.length) }, async () => {
            while (cursor < stage.tasks.length) {
              const idx = cursor++;
              await runTask(idx);
            }
          });
          await Promise.all(workers);
        } finally {
          rootSignal?.removeEventListener?.('abort', onParentAbort);
        }

        for (const r of stageResults) {
          if (r) {
            allResults.push(r);
            if (r.label) prevByLabel.set(r.label, r);
          }
        }

        const isTaskPassed = r => r?.stop_reason === 'completed' && (!r.verifier || r.verifier.verdict === 'pass');
        const failedCount = stageResults.filter(r => !isTaskPassed(r)).length;
        let integration = null;

        // Optional stage-end preflight + atomic checkpoint integration of derived worktrees into target workspace.
        if (typeof stage.integrate_into === 'string' && stage.integrate_into.trim() && failedCount === 0 && typeof invoke === 'function' && !rootSignal?.aborted) {
          const targetId = stage.integrate_into.trim();
          const sourceIds = [...new Set(
            stageResults
              .filter(r => isTaskPassed(r) && r.derived_worktree && r.workspace_id && r.workspace_id !== targetId)
              .map(r => r.workspace_id),
          )];
          if (sourceIds.length > 0) {
            try {
              const pre = await invoke('workspace.worktree.integrate', {
                target_workspace_id: targetId,
                source_workspace_ids: sourceIds,
                dry_run: true,
                allow_overlap: stage.allow_overlap === true,
              }, rootSignal);
              if (pre?.can_apply_cleanly) {
                integration = await invoke('workspace.worktree.integrate', {
                  target_workspace_id: targetId,
                  source_workspace_ids: sourceIds,
                  dry_run: false,
                  allow_overlap: stage.allow_overlap === true,
                  label: `Pipeline stage ${stageName} (${sourceIds.length} worktrees)`,
                }, rootSignal);
              } else {
                integration = { ...pre, applied: false, blocked: true };
              }
            } catch (intErr) {
              integration = { applied: false, blocked: true, error: redactSubagentDiagnostic(intErr?.message ?? String(intErr), 512) };
            }
          }
        }

        const stageFailed = failedCount > 0 || integration?.blocked === true;
        missionTracker.update(mission.mission_id, {
          active_run_ids: [],
          blackboard_entry: { stage: stageName, verdict: stageFailed ? 'failed' : 'completed', summary: `${stageResults.length - failedCount}/${stageResults.length} completed` },
        });
        stageReports.push({
          index: sIdx,
          name: stageName,
          status: stageFailed ? 'failed' : 'completed',
          completed: stageResults.filter(r => r?.stop_reason === 'completed').length,
          failed: failedCount,
          ...(integration ? { integration } : {}),
          results: stageResults,
        });
        if (stageFailed && stopOnStageError) halted = true;
      }

      const finalStatus = rootSignal?.aborted ? 'aborted' : (stageReports.every(s => s.status === 'completed') ? 'completed' : 'failed');
      return {
        mission_id: mission.mission_id,
        status: finalStatus,
        stages_total: stageReports.length,
        stages_completed: stageReports.filter(s => s.status === 'completed').length,
        totals: aggregateBatchTotals(allResults),
        stages: stageReports,
      };
      } finally {
        missionTracker.complete(mission.mission_id, {
          state: rootSignal?.aborted ? 'aborted' : (stageReports.every(s => s.status === 'completed') ? 'completed' : 'failed'),
          summary: `${stageReports.filter(s => s.status === 'completed').length}/${args.stages.length} stages completed`,
        });
      }
    },
  };
}
