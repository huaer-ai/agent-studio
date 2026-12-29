// Phase 3 Layer 2 Generic Orchestration & Declarative Playbook RPCs + Control-Plane Runtime Ports (Q15, Q16, Q17).
import { RunState } from '../router/agent-run.mjs';
import { fields, requireThat, text } from '../store.mjs';
import { runReadOnlyVerifier } from '../../agent-studio-extensions/index.mjs';

export const WORKFLOW_RPC_METHODS = Object.freeze([
  'playbook.list',
  'playbook.get',
  'playbook.register',
  'playbook.remove',
  'workflow.start',
  'workflow.list',
  'workflow.get',
  'workflow.resume',
  'workflow.cancel',
  'workflow.reconcile',
]);

const WORKFLOW_METHOD_SET = new Set(WORKFLOW_RPC_METHODS);
export const isWorkflowRpc = method => WORKFLOW_METHOD_SET.has(method);

async function probeGitContext(principal, envId, { workspaces, git, signal } = {}) {
  if (!envId || !workspaces?.get || !git?.for) return { gitRef: null, headSha: null };
  try {
    const ws = workspaces.get(principal, envId);
    if (!ws?.anchor_path) return { gitRef: null, headSha: null };
    const st = await git.for(ws.anchor_path).status(signal);
    return { gitRef: st?.branch?.head ?? ws.worktree?.branch ?? null, headSha: st?.branch?.oid ?? null };
  } catch (err) {
    console.warn('agent-studio: workflow git probe skipped:', err?.message ?? err);
    return { gitRef: null, headSha: null };
  }
}

/** Build thin control_plane dependency ports injected into pure-Node `WorkflowEngine` (N1). */
export function createWorkflowEnginePorts({
  store, workspaces, hosts, profiles, daemons, coordinator, runLineage, git, getGit, projects, budgetLedger, assistantTriage,
} = {}) {
  const resolveContext = async (principal, { project_id = null, environment_id = null } = {}) => {
    let project = null;
    if (project_id && projects?.get) {
      try { project = projects.get(principal, project_id); }
      catch (err) { console.warn('agent-studio: workflow project get skipped:', err?.message ?? err); }
    } else if (environment_id && projects?.resolveForWorkspace) {
      project = projects.resolveForWorkspace(principal, environment_id, { workspaces });
    }
    let profileBackends = null;
    if (environment_id && workspaces?.get && profiles?.assignedForExecution) {
      try {
        const ws = workspaces.get(principal, environment_id);
        const content = ws?.host_id ? profiles.assignedForExecution(principal, ws.host_id)?.content : null;
        if (content?.backends && typeof content.backends === 'object') {
          profileBackends = Object.keys(content.backends);
        }
      } catch (err) {
        console.warn('agent-studio: workflow profile backends probe skipped:', err?.message ?? err);
      }
    }
    const { gitRef, headSha } = await probeGitContext(principal, environment_id, { workspaces, git: git ?? getGit?.() });
    return { project, profileBackends, gitRef, headSha };
  };

  const dispatchAgent = async (principal, { op_id, environment_id, backend, model, prompt, label, workflow_run_id }) => {
    requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'), 'coordinator-unavailable', 'agent coordinator is not mounted');
    requireThat(Boolean(environment_id), 'invalid-input', 'environment_id is required to run agent workflow stage');
    const run = await coordinator.dispatchAgentRun(principal, {
      op_id,
      environment_id,
      session_id: `wf-${workflow_run_id}`,
      backend,
      ...(model ? { model } : {}),
      prompt,
      label: label || 'workflow',
    });
    runLineage?.recordDispatched?.(principal, run, { label: label || 'workflow' });
    return { run_id: run.run_id };
  };

  const inspectRun = async (principal, runId) => {
    if (!coordinator) return { missing: true };
    try {
      const live = typeof coordinator.get === 'function'
        ? coordinator.get(principal, runId)
        : (coordinator.list?.(principal) ?? []).find(r => r.run_id === runId);
      if (live) {
        if (live.state === RunState.running) return { done: false };
        return { done: true, ok: live.state === RunState.completed, summary: live.summary ?? '', error: live.error ?? null };
      }
    } catch (err) {
      if (err?.code !== 'run-not-found') console.warn('agent-studio: workflow inspectRun live failed:', err?.message ?? err);
    }
    const hist = runLineage?.journal?.getRun?.(principal, runId);
    if (!hist) return { missing: true };
    if (hist.state === RunState.running) return { done: false };
    return { done: true, ok: hist.state === RunState.completed, summary: hist.summary ?? '', error: hist.error ?? null };
  };

  const waitForRun = (principal, runId, { timeoutMs = 1800_000 } = {}) => new Promise(resolve => {
    let settled = false;
    let unsub = null;
    let timer = null;
    const chunks = [];
    const finish = out => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { unsub?.(); } catch (err) { console.warn('agent-studio: workflow unsub failed:', err?.message ?? err); }
      resolve(out);
    };
    timer = setTimeout(() => finish({ ok: false, error: `stage timed out after ${Math.round(timeoutMs / 1000)}s` }), Math.max(50, timeoutMs));
    timer.unref?.();
    if (typeof coordinator?.subscribe === 'function') {
      unsub = coordinator.subscribe(runId, ev => {
        if (ev?.kind === 'assistant_delta' && typeof ev.data?.text === 'string') chunks.push(ev.data.text);
        else if (ev?.kind === 'output' && typeof ev.data === 'string') chunks.push(ev.data);
        else if (ev?.kind === 'exited') {
          const exitCode = ev.data?.exit_code ?? ev.exit_code;
          const ok = exitCode === 0 || ev.data?.state === RunState.completed;
          finish({ ok, summary: chunks.join('').slice(-2000), error: ok ? null : (ev.data?.error ?? `exit ${exitCode}`) });
        }
      });
    }
    void inspectRun(principal, runId).then(cur => {
      if (cur?.done) finish({ ok: cur.ok, summary: cur.summary ?? '', error: cur.error ?? null });
    });
  });

  const cancelRun = async (principal, runId) => {
    if (!coordinator?.controlAgentRun) return;
    await coordinator.controlAgentRun(principal, { op_id: `wf-cancel:${runId}`, run_id: runId, command: 'interrupt' });
  };

  const runVerifier = async (principal, { workflow_run_id, environment_id, backend, model, prompt, op_id, timeout_ms }) => {
    requireThat(Boolean(environment_id), 'invalid-input', 'environment_id is required for verify_ro workflow stage');
    return runReadOnlyVerifier({
      store, hosts, workspaces, profiles, daemons, principal,
      budgetGuard: budgetLedger?.createExtensionPort?.(principal) ?? null,
      sourceEnvId: environment_id, backend, model, prompt, timeoutMs: timeout_ms, apRunId: op_id || workflow_run_id,
    });
  };

  const checkpoints = assistantTriage ? {
    park: (principal, opts) => assistantTriage.parkCheckpoint(principal, opts),
    resume: (principal, cpId, opts) => assistantTriage.resumeCheckpoint(principal, cpId, opts),
    cancel: (principal, cpId) => assistantTriage.cancelCheckpoint(principal, cpId),
  } : null;

  return {
    resolveContext,
    dispatchAgent,
    waitForRun,
    inspectRun,
    cancelRun,
    runVerifier,
    checkpoints,
    budgetGuard: budgetLedger?.createExtensionPort?.(store?.principal) ?? null,
  };
}

export async function dispatchWorkflowRpc(method, input, signal, principal, {
  playbooks, workflowEngine, workspaces, git,
} = {}) {
  switch (method) {
    case 'playbook.list': {
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, []);
      return { playbooks: playbooks.list(principal) };
    }
    case 'playbook.get': {
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['playbook_id'], ['playbook_id']);
      return { playbook: playbooks.get(principal, text(input.playbook_id, 'playbook_id', 64)) };
    }
    case 'playbook.register': {
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['spec'], ['spec']);
      return { playbook: playbooks.register(principal, input.spec) };
    }
    case 'playbook.remove': {
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['playbook_id'], ['playbook_id']);
      return playbooks.remove(principal, text(input.playbook_id, 'playbook_id', 64));
    }
    case 'workflow.start': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      return workflowEngine.startWorkflow(principal, input);
    }
    case 'workflow.list': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, ['project_id', 'status', 'limit']);
      return {
        workflows: workflowEngine.listRuns(principal, {
          project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
          statusFilter: input.status ? text(input.status, 'status', 32) : null,
          limit: input.limit,
        }),
      };
    }
    case 'workflow.get': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, ['workflow_run_id'], ['workflow_run_id']);
      return { workflow: workflowEngine.getRun(principal, text(input.workflow_run_id, 'workflow_run_id', 128)) };
    }
    case 'workflow.resume': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, ['workflow_run_id', 'current_head_sha', 'allow_head_drift'], ['workflow_run_id']);
      const wfId = text(input.workflow_run_id, 'workflow_run_id', 128);
      const cur = workflowEngine.getRun(principal, wfId);
      const probed = input.current_head_sha
        ? text(input.current_head_sha, 'current_head_sha', 64)
        : (await probeGitContext(principal, cur.environment_id, { workspaces, git, signal })).headSha;
      return workflowEngine.resumeWorkflow(principal, wfId, {
        currentHeadSha: probed,
        allow_head_drift: input.allow_head_drift === true,
      });
    }
    case 'workflow.cancel': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, ['workflow_run_id'], ['workflow_run_id']);
      return workflowEngine.cancelWorkflow(principal, text(input.workflow_run_id, 'workflow_run_id', 128));
    }
    case 'workflow.reconcile': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, []);
      return { reconciled_workflow_run_ids: workflowEngine.reconcilePendingRuns(principal) };
    }
    default:
      return undefined;
  }
}
