// Phase 3 Layer 2 Generic Orchestration & Declarative Playbook RPCs + Control-Plane Runtime Ports (Q15, Q16, Q17).
import { RunState } from '../router/agent-run.mjs';
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { runReadOnlyVerifier } from './extensions-port.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';
import { effectiveRunCostUsd } from './budget-ledger.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';
import { createWorkflowWorktreePorts, extractProfileMcpNames } from './workflow-worktree-port.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { extractConciseStderrError } from './dsh-llm-bridge-format.mjs';

export const WORKFLOW_RPC_METHODS = Object.freeze([
  'playbook.list', 'playbook.get', 'playbook.register', 'playbook.export', 'playbook.import', 'playbook.remove',
  'workflow.start', 'workflow.list', 'workflow.get', 'workflow.resume', 'workflow.cancel', 'workflow.reconcile',
]);

const WORKFLOW_METHOD_SET = new Set(WORKFLOW_RPC_METHODS);
export const isWorkflowRpc = method => WORKFLOW_METHOD_SET.has(method);
const MAX_BUFFER_CHARS = 4096;

async function probeGitContext(principal, envId, { workspaces, git, signal } = {}) {
  if (!envId || !workspaces?.get || !git?.for) return { gitRef: null, headSha: null };
  try {
    const ws = workspaces.get(principal, envId);
    if (!ws?.anchor_path) return { gitRef: null, headSha: null };
    const st = await git.for(ws.anchor_path).status(signal);
    const branch = st?.branch;
    const gitRef = branch ? (branch.head || '(detached)') : (ws.worktree?.branch ?? null);
    return { gitRef, headSha: branch?.oid ?? null };
  } catch (err) {
    console.warn('agent-studio: workflow git probe skipped:', err?.message ?? err);
    return { gitRef: null, headSha: null };
  }
}

function normalizeBackendAlias(b) {
  return b === 'claude' ? 'claude-code' : b;
}

export function extractProfileAllowedBackends(content) {
  if (!content || typeof content !== 'object') return null;
  const set = new Set();
  if (content.model_config?.backend_bindings && typeof content.model_config.backend_bindings === 'object') {
    for (const b of Object.keys(content.model_config.backend_bindings)) set.add(normalizeBackendAlias(b));
  }
  if (content.backends && typeof content.backends === 'object') {
    for (const b of Object.keys(content.backends)) set.add(normalizeBackendAlias(b));
  }
  if (content.harnesses && typeof content.harnesses === 'object') {
    for (const h of Object.keys(content.harnesses)) set.add(`harness:${h}`);
  }
  // CP-07: derive compatible built-in backends from model_config.providers when configured without explicit backend_bindings.
  if (content.model_config?.providers && typeof content.model_config.providers === 'object') {
    for (const [provKey, provCfg] of Object.entries(content.model_config.providers)) {
      const api = String(provCfg?.api ?? provKey ?? '').toLowerCase();
      if (api.includes('anthropic') || api.includes('claude')) { set.add('claude-code'); set.add('opencode'); }
      if (api.includes('openai') || api.includes('codex')) { set.add('codex'); set.add('opencode'); }
      if (api.includes('google') || api.includes('gemini') || api.includes('antigravity')) { set.add('agy'); set.add('opencode'); }
    }
  }
  return set.size > 0 ? [...set] : null;
}

function reconstructReplayTail(runLineage, principal, runId, { stderrOnly = false } = {}) {
  if (!runLineage?.journal?.replayEvents) return '';
  try {
    const replayed = runLineage.journal.replayEvents(principal, runId, { after_seq: 0, limit: 200 });
    let tail = '';
    for (const ev of replayed?.events ?? []) {
      const isErrKind = ev?.kind === 'stderr' || ev?.kind === 'error';
      if (stderrOnly && !isErrKind) continue;
      if (!stderrOnly && isErrKind) continue;
      const piece = ev?.data?.text ?? ev?.data?.delta ?? ev?.data?.error ?? ev?.data?.message ?? (typeof ev?.data === 'string' ? ev.data : '');
      if (typeof piece === 'string' && piece) tail = (tail + (tail && isErrKind ? '\n' : '') + piece).slice(-MAX_BUFFER_CHARS);
    }
    return tail.slice(-2000);
  } catch (err) {
    console.warn('agent-studio: workflow replay tail skipped:', err?.message ?? err);
    return '';
  }
}

/** Build thin control_plane dependency ports injected into pure-Node `WorkflowEngine` (N1). */
export function createWorkflowEnginePorts({
  store, workspaces, hosts, profiles, daemons, coordinator, runLineage, git, getGit,
  projects, budgetLedger, assistantTriage, dshModelSync = null, codeAgents = null, ensureFreshSubscription,
} = {}) {
  const resolveMergedProfile = async (principal, hostId) => {
    const base = profiles?.assignedForExecution ? (profiles.assignedForExecution(principal, hostId)?.content ?? null) : null;
    if (dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
      await dshModelSync.refresh().catch(err => console.warn('agent-studio: workflow dshModelSync refresh skipped:', err?.message ?? err));
    }
    return mergeDshModelsIntoProfile(base, dshModelSync) ?? base;
  };

  const resolveContext = async (principal, { project_id = null, environment_id = null } = {}) => {
    let ws = null;
    if (environment_id && workspaces?.get) {
      ws = workspaces.get(principal, environment_id);
    }
    const envProject = environment_id && projects?.resolveForWorkspace
      ? projects.resolveForWorkspace(principal, environment_id, { workspaces })
      : null;

    let project = envProject;
    if (project_id && projects?.get) {
      // Never swallow project-not-found or archived projects; enforce workspace<->project consistency (Q16).
      const explicit = projects.get(principal, project_id);
      requireThat(explicit.state !== 'archived', 'project-archived', `project ${project_id} is archived`);
      if (environment_id && envProject?.project_id !== explicit.project_id) {
        throw new StudioError('cross-project-forbidden', `workspace ${environment_id} is outside project ${project_id} boundary (Q16)`);
      }
      project = explicit;
    }

    let profileBackends = null;
    let profileMcpNames = null;
    let hostTags = [];
    if (ws?.host_id) {
      if (hosts?.get) {
        try { hostTags = hosts.get(principal, ws.host_id)?.tags ?? []; }
        catch (err) { console.warn('agent-studio: workflow host tags probe skipped:', err?.message ?? err); }
      }
      if (profiles?.assignedForExecution || dshModelSync) {
        try {
          const content = await resolveMergedProfile(principal, ws.host_id);
          profileBackends = extractProfileAllowedBackends(content);
          profileMcpNames = extractProfileMcpNames(content);
          if (codeAgents && Array.isArray(profileBackends)) {
            const mergedSet = new Set(profileBackends);
            for (const subB of ['claude-code', 'codex', 'agy']) {
              const meta = codeAgents.subAuthHub?.getMeta?.(subB) ?? null;
              const clusterValid = Boolean(meta && !(meta.expired && (!meta.has_refresh || meta.last_refresh_error)));
              const hostAuth = codeAgents.getCachedAuth?.(ws.host_id, subB);
              if (clusterValid || hostAuth?.authenticated) mergedSet.add(subB);
            }
            profileBackends = [...mergedSet];
          }
        } catch (err) {
          console.warn('agent-studio: workflow profile backends probe skipped:', err?.message ?? err);
        }
      }
    }
    const { gitRef, headSha } = await probeGitContext(principal, environment_id, { workspaces, git: git ?? getGit?.() });
    return { project, profileBackends, profileMcpNames, hostTags, gitRef, headSha };
  };

  const dispatchAgent = async (principal, { op_id, environment_id, backend, model, prompt, label, workflow_run_id, permission_mode, allowed_tools, allowed_mcp, onRunRegistered }) => {
    requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'), 'coordinator-unavailable', 'agent coordinator is not mounted');
    requireThat(Boolean(environment_id), 'invalid-input', 'environment_id is required to run agent workflow stage');
    if (permission_mode === 'read_only') {
      requireThat(typeof runLineage?.withDispatchMeta === 'function', 'read-only-enforcement-unavailable', 'read_only workflow role requires runLineage dispatch metadata hook');
    }
    const harness = resolveDispatchHarness(principal, { backend, environment_id }, { workspaces, profiles, daemons });
    const ws = workspaces?.get ? workspaces.get(principal, environment_id) : null;
    let effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : undefined;
    if (!effectiveModel && !harness && ws?.host_id && (profiles?.assignedForExecution || dshModelSync)) {
      try {
        effectiveModel = resolveDefaultBackendModel(await resolveMergedProfile(principal, ws.host_id), backend);
      } catch (err) {
        console.warn('agent-studio: workflow default model lookup skipped:', err?.message ?? err);
      }
    }
    let subBinding = null;
    const modelStr = String(effectiveModel ?? '');
    const usesSub = !harness && (modelStr.startsWith('subscription/') || modelStr.startsWith('subscription:')
      || (['agy', 'claude-code', 'codex'].includes(backend) && (!modelStr || !modelStr.includes('/'))));
    if (usesSub && typeof ensureFreshSubscription === 'function' && ws?.host_id) {
      // Fail-fast on expired/broken subscription routes instead of dispatching with a dead token (P0-2).
      subBinding = (await ensureFreshSubscription(ws.host_id, backend)) ?? null;
    }
    const roleEnv = {};
    if (Array.isArray(allowed_tools) && allowed_tools.length > 0) roleEnv.AGENT_STUDIO_ROLE_ALLOWED_TOOLS = allowed_tools.join(',');
    if (Array.isArray(allowed_mcp) && allowed_mcp.length > 0) roleEnv.AGENT_STUDIO_ROLE_ALLOWED_MCP = allowed_mcp.join(',');
    const sessionId = `wf-${workflow_run_id}`;
    const meta = { label: label || 'workflow', ...(permission_mode ? { permission_mode } : {}) };
    const handleRegistered = rid => {
      subBinding?.recordRun?.(rid);
      runLineage?.recordDispatched?.(principal, {
        run_id: rid, environment_id, session_id: sessionId, backend, model: effectiveModel ?? '', state: RunState.running, last_seq: 0,
      }, meta);
      onRunRegistered?.(rid);
    };
    const doDispatch = () => coordinator.dispatchAgentRun(principal, {
      op_id, environment_id, session_id: sessionId, backend,
      ...(harness ? { harness } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(permission_mode ? { permission_mode } : {}),
      ...(Object.keys(roleEnv).length > 0 ? { env: roleEnv } : {}),
      prompt,
      label: label || 'workflow',
      onRunRegistered: handleRegistered,
    });
    const run = typeof runLineage?.withDispatchMeta === 'function'
      ? await runLineage.withDispatchMeta(meta, doDispatch)
      : await doDispatch();
    subBinding?.recordRun?.(run.run_id);
    runLineage?.recordDispatched?.(principal, run, meta);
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
        const dec = runLineage?.decorateRun ? runLineage.decorateRun(live) : live;
        return {
          done: true, ok: live.state === RunState.completed,
          summary: live.summary || reconstructReplayTail(runLineage, principal, runId),
          error: live.error ?? null, costUsd: effectiveRunCostUsd(dec),
        };
      }
    } catch (err) {
      if (err?.code !== 'run-not-found') console.warn('agent-studio: workflow inspectRun live failed:', err?.message ?? err);
    }
    const hist = runLineage?.journal?.getRun?.(principal, runId);
    if (!hist) return { missing: true };
    if (hist.state === RunState.running) {
      // If the host daemon is currently online & reconciled yet coordinator no longer has this run live,
      // the daemon died and lost the process — reconcile stale journal immediately instead of hanging until timeout_sec!
      let hostId = hist.host_id ?? null;
      if (!hostId && hist.environment_id && workspaces?.get) {
        try { hostId = workspaces.get(principal, hist.environment_id)?.host_id ?? null; }
        catch { hostId = null; }
      }
      const onlineHostIds = resolveReconciledHostIds(daemons ?? runLineage?.daemons);
      if (hostId && onlineHostIds?.has(hostId)) {
        const liveRuns = coordinator?.list?.(principal) ?? [];
        const activeIds = new Set(liveRuns.filter(r => r?.state === RunState.running).map(r => r.run_id));
        try { runLineage?.journal?.reconcileStaleRunning?.(principal, activeIds, { onlineHostIds }); }
        catch (err) { console.warn('agent-studio: workflow stale-run reconcile skipped:', err?.message ?? err); }
        return { missing: true };
      }
      return { done: false };
    }
    return {
      done: true, ok: hist.state === RunState.completed,
      summary: reconstructReplayTail(runLineage, principal, runId),
      error: hist.error ?? null, costUsd: effectiveRunCostUsd(hist),
    };
  };

  const cancelRun = async (principal, runId) => {
    if (!coordinator?.controlAgentRun) return;
    await coordinator.controlAgentRun(principal, { op_id: `wf-cancel:${runId}`, run_id: runId, command: 'interrupt' });
  };

  const waitForRun = (principal, runId, { timeoutMs = 1800_000, signal } = {}) => new Promise(resolve => {
    let settled = false;
    let unsub = null;
    let timer = null;
    let onAbort = null;
    let tail = '';
    let errTail = '';
    const finish = out => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try { unsub?.(); } catch (err) { console.warn('agent-studio: workflow unsub failed:', err?.message ?? err); }
      resolve(out);
    };
    const cancelAndFinish = reason => {
      void cancelRun(principal, runId).catch(err => console.warn('agent-studio: workflow timeout/abort cancel skipped:', err?.message ?? err));
      finish({ ok: false, summary: tail.slice(-2000), error: reason });
    };
    if (signal?.aborted) { cancelAndFinish('cancelled'); return; }
    onAbort = () => cancelAndFinish('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => cancelAndFinish(`stage timed out after ${Math.round(timeoutMs / 1000)}s`), Math.max(50, timeoutMs));
    timer.unref?.();

    if (typeof coordinator?.subscribe === 'function') {
      unsub = coordinator.subscribe(runId, ev => {
        if (ev?.kind === 'assistant_delta' || ev?.kind === 'stdout') {
          const piece = ev.data?.text ?? ev.data?.delta ?? (typeof ev.data === 'string' ? ev.data : '');
          if (typeof piece === 'string' && piece) tail = (tail + piece).slice(-MAX_BUFFER_CHARS);
        } else if (ev?.kind === 'stderr' || ev?.kind === 'error') {
          const piece = ev.data?.text ?? ev.data?.error ?? ev.data?.message ?? (typeof ev.data === 'string' ? ev.data : '');
          if (typeof piece === 'string' && piece) errTail = (errTail + (errTail ? '\n' : '') + piece).slice(-MAX_BUFFER_CHARS);
        } else if (ev?.kind === 'output' && typeof ev.data === 'string') {
          tail = (tail + ev.data).slice(-MAX_BUFFER_CHARS);
        } else if (ev?.kind === 'exited') {
          const exitCode = ev.data?.exit_code ?? ev.exit_code;
          const st = ev.data?.state;
          // CP-CLI-08: never treat interrupted/failed/cancelled runs as succeeded even if exit_code === 0.
          const ok = st
            ? (st === RunState.completed && (exitCode === undefined || exitCode === null || exitCode === 0))
            : exitCode === 0;
          const hist = runLineage?.journal?.getRun?.(principal, runId);
          const conciseErr = !ok
            ? ((ev.data?.error && ev.data.error !== 'failed' ? ev.data.error : '')
              || extractConciseStderrError(errTail || reconstructReplayTail(runLineage, principal, runId, { stderrOnly: true }))
              || (st && st !== RunState.completed ? st : `exit ${exitCode}`))
            : null;
          finish({
            ok,
            summary: tail.slice(-2000) || reconstructReplayTail(runLineage, principal, runId),
            error: conciseErr,
            costUsd: hist ? effectiveRunCostUsd(hist) : 0,
          });
        }
      });
    }
    void inspectRun(principal, runId)
      .then(cur => {
        if (cur?.done) finish({ ok: cur.ok, summary: tail.slice(-2000) || cur.summary || '', error: cur.error ?? null, costUsd: cur.costUsd ?? 0 });
        else if (cur?.missing) finish({ ok: false, summary: tail.slice(-2000), error: 'run-missing', costUsd: 0 });
      })
      .catch(err => finish({ ok: false, summary: tail.slice(-2000), error: err?.message ?? 'inspect-failed', costUsd: 0 }));
  });

  const runVerifier = async (principal, { workflow_run_id, environment_id, backend, model, prompt, op_id, timeout_ms, signal }) => {
    requireThat(Boolean(environment_id), 'invalid-input', 'environment_id is required for verify_ro workflow stage');
    return runReadOnlyVerifier({
      store, hosts, workspaces, profiles, daemons, principal,
      budgetGuard: budgetLedger?.createExtensionPort?.(principal) ?? null,
      sourceEnvId: environment_id, backend, model, prompt, timeoutMs: timeout_ms, apRunId: op_id || workflow_run_id, signal,
    });
  };

  const checkpoints = assistantTriage ? {
    park: (principal, opts) => assistantTriage.parkCheckpoint(principal, opts),
    resume: (principal, cpId, opts) => assistantTriage.resumeCheckpoint(principal, cpId, opts),
    cancel: (principal, cpId) => assistantTriage.cancelCheckpoint(principal, cpId),
  } : null;

  const dynamicBudgetGuard = budgetLedger ? {
    checkAndReserve: opts => budgetLedger.createExtensionPort(opts?.principal ?? store?.principal).checkAndReserve(opts),
    summarizeAndRecordEvents: opts => budgetLedger.createExtensionPort(opts?.principal ?? store?.principal).summarizeAndRecordEvents(opts),
  } : null;

  return {
    resolveContext, dispatchAgent, waitForRun, inspectRun, cancelRun, runVerifier, checkpoints,
    budgetGuard: dynamicBudgetGuard,
    ...createWorkflowWorktreePorts({ workspaces, git, getGit }),
  };
}

export async function dispatchWorkflowRpc(method, input, signal, principal, {
  playbooks, workflowEngine, workspaces, git, assistantTasks = null, via = null,
} = {}) {
  const requireOwnerActor = opName => {
    requireThat(
      via !== 'mcp' && via !== 'orchestrator',
      'owner-only-governance',
      `${opName} requires direct human owner confirmation (cannot be triggered via ${via || 'agent'})`,
    );
  };
  switch (method) {
    case 'playbook.list':
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, []);
      return { playbooks: playbooks.list(principal) };
    case 'playbook.get':
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['playbook_id'], ['playbook_id']);
      return { playbook: playbooks.get(principal, text(input.playbook_id, 'playbook_id', 64)) };
    case 'playbook.register':
      requireOwnerActor('playbook.register');
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['spec'], ['spec']);
      return { playbook: playbooks.register(principal, input.spec) };
    case 'playbook.export':
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['playbook_id', 'include_builtin']);
      return playbooks.exportBundle(principal, { playbook_id: input.playbook_id ? text(input.playbook_id, 'playbook_id', 64) : null, include_builtin: input.include_builtin === true });
    case 'playbook.import':
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['bundle', 'overwrite', 'dry_run'], ['bundle']);
      if (input.dry_run !== true) requireOwnerActor('playbook.import');
      return playbooks.importBundle(principal, input.bundle, { overwrite: input.overwrite === true, dry_run: input.dry_run === true });
    case 'playbook.remove':
      requireOwnerActor('playbook.remove');
      requireThat(Boolean(playbooks), 'playbook-registry-unavailable', 'playbook registry is not mounted');
      fields(input, ['playbook_id'], ['playbook_id']);
      return playbooks.remove(principal, text(input.playbook_id, 'playbook_id', 64));
    case 'workflow.start': {
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input ?? {}, ['op_id', 'playbook_id', 'project_id', 'environment_id', 'goal', 'inputs', 'task_id'], ['goal']);
      const taskId = input?.task_id ? text(input.task_id, 'task_id', 128) : null;
      const { task_id: _tid, ...wfInput } = input ?? {};
      const existingTask = taskId ? (requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted'), assistantTasks.get(principal, taskId)) : null;
      if (existingTask) {
        requireThat(existingTask.status !== 'done' && existingTask.status !== 'cancelled', 'invalid-state', `task "${taskId}" is closed`);
        const reqPid = wfInput.project_id ? text(wfInput.project_id, 'project_id', 128) : null;
        requireThat(!existingTask.project_id || !reqPid || existingTask.project_id === reqPid, 'cross-project-forbidden', `task "${taskId}" belongs to another project (Q16)`);
        if (existingTask.project_id && !reqPid) wfInput.project_id = existingTask.project_id;
      }
      const started = await workflowEngine.startWorkflow(principal, wfInput);
      if (existingTask && started?.workflow?.workflow_run_id) {
        const actor = (via === 'mcp' || via === 'orchestrator') ? 'assistant_action' : 'owner';
        assistantTasks.update(principal, taskId, { workflow_run_id: started.workflow.workflow_run_id, ...(started.workflow.environment_id ? { environment_id: started.workflow.environment_id } : {}), ...(existingTask.status === 'todo' ? { status: 'in_progress' } : {}) }, { actor, triageMode: false });
      }
      return started;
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
      requireOwnerActor('workflow.resume');
      requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted');
      fields(input, ['workflow_run_id', 'current_head_sha', 'current_git_ref', 'allow_head_drift'], ['workflow_run_id']);
      const wfId = text(input.workflow_run_id, 'workflow_run_id', 128);
      const cur = workflowEngine.getRun(principal, wfId);
      // Always probe live workspace git HEAD + branch server-side when workspace+git are mounted (never let client spoof HEAD!).
      const canLiveProbe = Boolean(cur.environment_id && workspaces?.get && git?.for);
      const probed = canLiveProbe
        ? await probeGitContext(principal, cur.environment_id, { workspaces, git, signal })
        : {
          gitRef: input.current_git_ref ? text(input.current_git_ref, 'current_git_ref', 200) : null,
          headSha: input.current_head_sha ? text(input.current_head_sha, 'current_head_sha', 64) : null,
        };
      return workflowEngine.resumeWorkflow(principal, wfId, {
        currentHeadSha: probed.headSha,
        currentGitRef: probed.gitRef,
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
