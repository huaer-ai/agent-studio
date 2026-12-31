// Layer 2 WorkflowEngine convergence bridge for `studio_sandbox_pipeline` & `studio_sandbox_review_loop` (KC-06, Q15, Q18).
// Compiles declarative tool invocations into zero-eval PlaybookSpecs and delegates to durable WorkflowEngine.startWorkflow()
// so long-running orchestrations survive control-plane restarts via deterministic op_id & reconcilePendingRuns.
import { createHash } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { PLAYBOOK_SCHEMA_VERSION, StageFailurePolicy, StageKind } from './extensions-port.mjs';

const VALID_BACKEND_RE = /^(?:claude-code|codex|opencode|agy|harness:[a-z0-9][a-z0-9_-]{0,63})$/;
const BUILTIN_VERIFY_BACKENDS = new Set(['claude-code', 'codex', 'opencode', 'agy']);

function safeSlug(raw, fallback) {
  const s = String(raw ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 48);
  return s.length >= 2 ? s : fallback;
}

function normalizeRemoteBackend(raw, fallback = 'claude-code') {
  const v = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  if (!VALID_BACKEND_RE.test(v)) {
    throw new StudioError('invalid-backend', `detached workflow requires remote/sandbox backend (not "${v}")`);
  }
  return v;
}

function sanitizeTemplatePrompt(raw, labelToStageId = new Map(), knownStageIds = new Set()) {
  return String(raw ?? '').replace(/\{\{([\s\S]*?)\}\}/g, (_full, inner) => {
    const trimmed = String(inner ?? '').trim();
    if (trimmed === 'goal' || trimmed === 'project_name') return `{{${trimmed}}}`;
    const stageMatch = trimmed.match(/^stage\.([a-z0-9_-]{1,64})\.(output|summary|verdict)$/);
    if (stageMatch && knownStageIds.has(stageMatch[1])) return `{{${trimmed}}}`;
    const prevMatch = trimmed.match(/^prev\.([A-Za-z0-9._-]+)\.(output|summary|verdict)$/);
    if (prevMatch && labelToStageId.has(prevMatch[1])) {
      return `{{stage.${labelToStageId.get(prevMatch[1])}.${prevMatch[2]}}}`;
    }
    return `{ {${trimmed.slice(0, 80)}} }`;
  }).slice(0, 7500);
}

function registerRole(roles, roleKeyMap, { backend, model, readOnly = false, prefix = '' }) {
  const b = normalizeRemoteBackend(backend);
  const m = typeof model === 'string' && model.trim() ? model.trim().slice(0, 160) : '';
  const key = `${b}|${m}|${readOnly ? 'ro' : 'rw'}|${prefix.slice(0, 64)}`;
  if (roleKeyMap.has(key)) return roleKeyMap.get(key);
  const id = `r_${roleKeyMap.size + 1}_${safeSlug(b.replace(':', '_'), 'agent')}`.slice(0, 48);
  roleKeyMap.set(key, id);
  roles[id] = {
    backend: b,
    ...(m ? { model: m } : {}),
    ...(prefix ? { prompt_prefix: prefix.slice(0, 1800) } : {}),
    read_only: Boolean(readOnly),
  };
  return id;
}

function deterministicPlaybookId(prefix, payload) {
  const h = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return `${prefix}-${h}`;
}

export function resolveWorkflowEnvironmentId({ principal, workspaces, candidate }) {
  const raw = typeof candidate === 'string' ? candidate.trim() : '';
  if (!raw) return null;
  if (typeof workspaces?.list !== 'function') return raw;
  const list = workspaces.list(principal) ?? [];
  const byId = list.find(w => w?.workspace_id === raw);
  if (byId) return byId.workspace_id;
  const byName = list.find(w => w?.name === raw);
  return byName?.workspace_id ?? raw;
}

/** Compile a declarative `studio_sandbox_pipeline` invocation into a zero-eval PlaybookSpec (KC-06, Q15). */
export function compilePipelineToPlaybook({ stages, goal = '', maxBudgetUsd = 10 }) {
  requireThat(Array.isArray(stages) && stages.length >= 1 && stages.length <= 8, 'invalid-input', 'stages must have 1..8 items');
  const roles = {};
  const roleKeyMap = new Map();
  const compiledStages = [];
  const knownStageIds = new Set();
  const labelToStageId = new Map();
  let prevStageId = null;
  let hasVerify = false;

  for (let sIdx = 0; sIdx < stages.length; sIdx++) {
    const st = stages[sIdx];
    const tasks = Array.isArray(st?.tasks) ? st.tasks : [];
    requireThat(tasks.length >= 1 && tasks.length <= 8, 'invalid-input', `detached pipeline stage ${sIdx + 1} requires 1..8 tasks`);
    const baseId = safeSlug(st?.name, `stage_${sIdx + 1}`);
    const stageId = knownStageIds.has(baseId) ? `${baseId}_${sIdx + 1}` : baseId;
    const deps = prevStageId ? [prevStageId] : [];

    if (tasks.length === 1) {
      const tk = tasks[0];
      const role = registerRole(roles, roleKeyMap, { backend: tk.backend ?? 'claude-code', model: tk.model, readOnly: false });
      const timeoutSec = tk.timeout_ms ? Math.max(30, Math.min(7200, Math.round(tk.timeout_ms / 1000))) : 1800;
      compiledStages.push({
        id: stageId,
        name: String(st?.name || tk.label || stageId).slice(0, 120),
        kind: StageKind.agent,
        role,
        prompt_template: sanitizeTemplatePrompt(tk.prompt, labelToStageId, knownStageIds) || '{{goal}}',
        on_failure: StageFailurePolicy.fail,
        max_retries: 0,
        timeout_sec: timeoutSec,
        depends_on: deps,
      });
      knownStageIds.add(stageId);
      if (tk.label) labelToStageId.set(String(tk.label), stageId);
      prevStageId = stageId;
      if (tk.verify === true) {
        hasVerify = true;
        const vBackend = BUILTIN_VERIFY_BACKENDS.has(roles[role].backend) ? roles[role].backend : 'codex';
        const vRole = registerRole(roles, roleKeyMap, { backend: vBackend, readOnly: true, prefix: 'Verify changes strictly in :ro mode.' });
        const vId = `${stageId}_verify`.slice(0, 60);
        compiledStages.push({
          id: vId, name: `${stageId} (:ro verify)`.slice(0, 120), kind: StageKind.verifyRo, role: vRole,
          prompt_template: sanitizeTemplatePrompt(tk.verify_prompt || `Verify stage ${stageId} for:\n{{goal}}\n\nSummary:\n{{stage.${stageId}.summary}}`, labelToStageId, knownStageIds),
          on_failure: StageFailurePolicy.parkHuman, max_retries: 0, timeout_sec: 900, depends_on: [stageId],
        });
        knownStageIds.add(vId);
        prevStageId = vId;
      }
    } else {
      const seenTids = new Set();
      const pTasks = tasks.map((tk, tIdx) => {
        const baseTid = safeSlug(tk.label, `task_${tIdx + 1}`);
        const tid = seenTids.has(baseTid) ? `${baseTid}_${tIdx + 1}` : baseTid;
        seenTids.add(tid);
        const role = registerRole(roles, roleKeyMap, { backend: tk.backend ?? 'claude-code', model: tk.model, readOnly: false });
        return { id: tid, role, prompt_template: sanitizeTemplatePrompt(tk.prompt, labelToStageId, knownStageIds) || '{{goal}}' };
      });
      compiledStages.push({
        id: stageId, name: String(st?.name || stageId).slice(0, 120), kind: StageKind.parallel,
        tasks: pTasks, prompt_template: '{{goal}}', on_failure: StageFailurePolicy.fail, max_retries: 0, timeout_sec: 1800, depends_on: deps,
        ...(st?.isolation ? { isolation: st.isolation } : {}),
        ...(st?.merge_strategy ? { merge_strategy: st.merge_strategy } : {}),
      });
      knownStageIds.add(stageId);
      prevStageId = stageId;
    }
  }

  const allowedBackends = [...new Set(Object.values(roles).map(r => r.backend))];
  return {
    schema_version: PLAYBOOK_SCHEMA_VERSION,
    playbook_id: deterministicPlaybookId('wf-pipe', { stages: compiledStages, roles }),
    name: `Pipeline: ${String(goal || compiledStages[0].name).slice(0, 80)}`,
    description: 'Compiled declarative detached pipeline run (KC-06, Q15).',
    roles,
    stages: compiledStages,
    constraints: {
      max_budget_usd: Number.isFinite(Number(maxBudgetUsd)) && Number(maxBudgetUsd) > 0
        ? Math.max(0.01, Math.min(200, Number(maxBudgetUsd)))
        : 10,
      allowed_backends: allowedBackends,
      allowed_host_tags: [],
      require_ro_verifier: hasVerify,
      allow_auto_push: false,
    },
  };
}

/** Compile a declarative `studio_sandbox_review_loop` invocation into a zero-eval PlaybookSpec (KC-06, Q15). */
export function compileReviewLoopToPlaybook({ coder, reviewer = {}, maxRounds = 2, verifyPrompt = '', maxBudgetUsd = 10 }) {
  const roles = {};
  const roleKeyMap = new Map();
  const coderRole = registerRole(roles, roleKeyMap, {
    backend: coder?.backend ?? 'claude-code', model: coder?.model, readOnly: false,
    prefix: 'Implement requested changes cleanly with targeted tests.',
  });
  const revBackendRaw = reviewer?.backend ?? 'codex';
  const revBackend = BUILTIN_VERIFY_BACKENDS.has(revBackendRaw) ? revBackendRaw : 'codex';
  const verifierRole = registerRole(roles, roleKeyMap, {
    backend: revBackend, model: reviewer?.model, readOnly: true,
    prefix: 'Perform strict read-only peer review & verification in :ro mode and emit <verifier_verdict> JSON.',
  });
  const rounds = Math.max(1, Math.min(4, Math.round(Number(maxRounds) || 2)));
  const coderPrompt = sanitizeTemplatePrompt(coder?.prompt || '{{goal}}');
  const revBase = sanitizeTemplatePrompt(verifyPrompt || reviewer?.prompt || 'Independently review and verify the workspace changes against the goal.');
  const stages = [
    {
      id: 'implement', name: 'Coder Implement', kind: StageKind.agent, role: coderRole,
      prompt_template: `${coderPrompt}\n\nGoal:\n{{goal}}`.slice(0, 7500),
      on_failure: rounds > 1 ? StageFailurePolicy.retryStage : StageFailurePolicy.fail,
      max_retries: Math.min(3, rounds - 1),
      timeout_sec: coder?.timeout_ms ? Math.max(30, Math.min(7200, Math.round(coder.timeout_ms / 1000))) : 1800,
      depends_on: [],
    },
    {
      id: 'verify', name: 'Read-Only Reviewer/Verifier', kind: StageKind.verifyRo, role: verifierRole,
      prompt_template: `${revBase}\n\nGoal:\n{{goal}}\n\nCoder Summary:\n{{stage.implement.summary}}`.slice(0, 7500),
      on_failure: StageFailurePolicy.parkHuman, max_retries: 0,
      ...(rounds > 1 ? { on_reject_stage: 'implement', max_revision_rounds: rounds - 1 } : {}),
      timeout_sec: reviewer?.timeout_ms ? Math.max(30, Math.min(7200, Math.round(reviewer.timeout_ms / 1000))) : 900,
      depends_on: ['implement'],
    },
  ];
  const allowedBackends = [...new Set(Object.values(roles).map(r => r.backend))];
  return {
    schema_version: PLAYBOOK_SCHEMA_VERSION,
    playbook_id: deterministicPlaybookId('wf-rev', { stages, roles }),
    name: `Review Loop: ${String(coder?.label || coder?.prompt || 'Review').slice(0, 80)}`,
    description: 'Compiled declarative detached Coder -> :ro Verifier review workflow (KC-06, Q15).',
    roles,
    stages,
    constraints: {
      max_budget_usd: Number.isFinite(Number(maxBudgetUsd)) && Number(maxBudgetUsd) > 0
        ? Math.max(0.01, Math.min(200, Number(maxBudgetUsd)))
        : 10,
      allowed_backends: allowedBackends,
      allowed_host_tags: [],
      require_ro_verifier: true,
      allow_auto_push: false,
    },
  };
}

/** Launch a crash-safe detached workflow via Layer 2 WorkflowEngine without mutating owner-governed `studio_playbooks` (F3, Q15). */
export async function launchDetachedWorkflow({
  workflowEngine, principal, workspaces, environmentCandidate, projectId = null, opId, goal, playbookSpec, guard = null, exec = null,
}) {
  requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'Layer 2 WorkflowEngine is not mounted; detached execution unavailable');
  const envId = resolveWorkflowEnvironmentId({ principal, workspaces, candidate: environmentCandidate });
  requireThat(Boolean(envId), 'invalid-input', 'detached workflow requires environment_id or workspace');
  const normalizedGoal = String(goal || playbookSpec?.name || 'Detached workflow run').trim().slice(0, 4000) || 'Detached workflow run';
  if (typeof guard === 'function') {
    guard(exec, {
      method: 'workflow.start',
      args: {
        environment_id: envId,
        ...(projectId ? { project_id: String(projectId).trim() } : {}),
        goal: normalizedGoal,
      },
    });
  }
  const started = await workflowEngine.startWorkflow(principal, {
    ...(opId ? { op_id: String(opId).trim() } : {}),
    ephemeral_spec: playbookSpec,
    ...(projectId ? { project_id: String(projectId).trim() } : {}),
    environment_id: envId,
    goal: normalizedGoal,
  });
  return {
    mode: 'detached_workflow',
    workflow_run_id: started.workflow.workflow_run_id,
    op_id: started.workflow.op_id,
    playbook_id: started.workflow.playbook_id,
    environment_id: started.workflow.environment_id,
    workflow_status: started.workflow.workflow_status,
    idempotent_replay: Boolean(started.idempotent_replay),
    stages: started.workflow.stages,
    workflow: started.workflow,
  };
}
