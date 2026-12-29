// Phase 2 Layer 1 Personal Assistant RPC handlers & Orchestrator Tools (Q14, Q16, Q17).
import { fields, requireThat, text } from '../store.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';

export const ASSISTANT_RPC_METHODS = Object.freeze([
  'memory.list',
  'memory.get',
  'memory.put',
  'memory.archive',
  'memory.remove',
  'triage.list',
  'triage.status',
  'triage.ingest',
  'triage.resolve',
  'triage.digest',
  'checkpoint.park',
  'checkpoint.list',
  'checkpoint.get',
  'checkpoint.resume',
  'checkpoint.cancel',
  'session.followup',
]);

export const ASSISTANT_TOOL_NAMES = Object.freeze([
  'studio_memory_list',
  'studio_memory_put',
  'studio_memory_archive',
  'studio_triage_list',
  'studio_triage_digest',
  'studio_triage_resolve',
  'studio_checkpoint_park',
  'studio_checkpoint_list',
  'studio_session_followup',
]);

const ASSISTANT_METHOD_SET = new Set(ASSISTANT_RPC_METHODS);
export const isAssistantRpc = method => ASSISTANT_METHOD_SET.has(method);

async function probeWorkspaceHeadSha(principal, envId, { workspaces, git, signal } = {}) {
  if (!envId || !workspaces?.get || !git?.for) return null;
  try {
    const ws = workspaces.get(principal, envId);
    if (!ws?.anchor_path) return null;
    const st = await git.for(ws.anchor_path).status(signal);
    return st?.branch?.oid ?? null;
  } catch (err) {
    console.warn('agent-studio: checkpoint head probe skipped:', err?.message ?? err);
    return null;
  }
}

function resolveConsistentProjectId(principal, { project_id = null, environment_id = null } = {}, { projects, workspaces } = {}) {
  const explicitId = project_id ? text(project_id, 'project_id', 128) : null;
  const envId = environment_id ? text(environment_id, 'environment_id', 128) : null;
  const envProject = envId && projects?.resolveForWorkspace ? projects.resolveForWorkspace(principal, envId, { workspaces }) : null;
  if (explicitId && projects?.get) {
    const proj = projects.get(principal, explicitId);
    requireThat(proj.state !== 'archived', 'project-archived', `project ${explicitId} is archived`);
    if (envId && envProject?.project_id !== explicitId) {
      projects.assertSameProject(principal, { sourceProjectId: explicitId, targetWorkspaceId: envId, workspaces });
    }
    return explicitId;
  }
  return explicitId ?? envProject?.project_id ?? null;
}

export async function dispatchAssistantRpc(method, input, signal, principal, {
  ctx, router, store, workspaces, git, projects, budgetLedger, assistantMemory, assistantTriage, workflowEngine, coordinator, runLineage, getTriageStatus, getSessionPersistence, via = null,
} = {}) {
  const serverActor = (via === 'orchestrator' || via === 'mcp') ? 'assistant_action' : 'owner';
  const requireOwnerActor = opName => {
    requireThat(
      serverActor === 'owner',
      'owner-only-governance',
      `${opName} requires direct human owner confirmation (cannot be triggered via ${via || 'agent'})`,
    );
  };
  switch (method) {
    case 'memory.list': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['project_id', 'scope', 'category', 'query', 'include_archived', 'limit']);
      return {
        entries: assistantMemory.list(principal, {
          project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
          scope: input.scope ? text(input.scope, 'scope', 32) : null,
          category: input.category ? text(input.category, 'category', 32) : null,
          query: input.query ? String(input.query).slice(0, 200) : '',
          include_archived: input.include_archived === true,
          limit: input.limit,
        }),
      };
    }
    case 'memory.get': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['memory_id'], ['memory_id']);
      return { entry: assistantMemory.get(principal, text(input.memory_id, 'memory_id', 128)) };
    }
    case 'memory.put': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      return { entry: assistantMemory.put(principal, input, { actor: serverActor, triageMode: false }) };
    }
    case 'memory.archive': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['memory_id'], ['memory_id']);
      return { entry: assistantMemory.archive(principal, text(input.memory_id, 'memory_id', 128), { actor: serverActor, triageMode: false }) };
    }
    case 'memory.remove': {
      requireOwnerActor('memory.remove');
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['memory_id'], ['memory_id']);
      return assistantMemory.remove(principal, text(input.memory_id, 'memory_id', 128), { actor: 'owner', triageMode: false });
    }
    case 'triage.status': {
      fields(input, []);
      const bridgeStatus = typeof getTriageStatus === 'function'
        ? await getTriageStatus(signal)
        : {
          slot_id: 'studio-triage',
          bound: false,
          configured: false,
          degraded_to_regex: true,
          provider: null,
          model: null,
          route: null,
          error_code: 'triage-unavailable',
          error_message: 'dsh-auxiliary-model studio-triage bridge is not mounted',
        };
      return {
        ...bridgeStatus,
        last_runner_error: assistantTriage?.getLastRunnerError?.() ?? null,
      };
    }
    case 'triage.list': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'state', 'priority', 'limit']);
      return {
        items: assistantTriage.listTriage(principal, {
          project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
          state: input.state ? text(input.state, 'state', 32) : 'open',
          priority: input.priority ? text(input.priority, 'priority', 32) : null,
          limit: input.limit,
        }),
      };
    }
    case 'triage.ingest': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      const resolvedProject = resolveConsistentProjectId(principal, input ?? {}, { projects, workspaces });
      return assistantTriage.ingestEvent(principal, { ...input, ...(resolvedProject ? { project_id: resolvedProject } : {}) }, { signal });
    }
    case 'triage.resolve': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['triage_id', 'state'], ['triage_id']);
      return { item: assistantTriage.resolveTriage(principal, text(input.triage_id, 'triage_id', 128), input.state ? text(input.state, 'state', 32) : 'dismissed') };
    }
    case 'triage.digest': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'max_items']);
      const projectId = input.project_id ? text(input.project_id, 'project_id', 128) : null;
      const ledgerSpend = budgetLedger?.getLedgerSpend?.(principal, { project_id: projectId });
      const remoteSpend = budgetLedger?.getRemoteRunSpend?.(principal, { project_id: projectId });
      const budgetSummary = (ledgerSpend || remoteSpend)
        ? { today_usd: Math.round(((ledgerSpend?.today_usd ?? 0) + (remoteSpend?.today_usd ?? 0)) * 1e6) / 1e6 }
        : null;
      return assistantTriage.buildMorningDigest(principal, { project_id: projectId, maxItems: input.max_items, budgetSummary });
    }
    case 'checkpoint.park': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      const resolvedProject = resolveConsistentProjectId(principal, input ?? {}, { projects, workspaces });
      return { checkpoint: assistantTriage.parkCheckpoint(principal, { ...input, ...(resolvedProject ? { project_id: resolvedProject } : {}) }) };
    }
    case 'checkpoint.list': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'state', 'limit']);
      return {
        checkpoints: assistantTriage.listCheckpoints(principal, {
          project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
          state: input.state ? text(input.state, 'state', 32) : 'sleeping_awaiting_human',
          limit: input.limit,
        }),
      };
    }
    case 'checkpoint.get': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id'], ['checkpoint_id']);
      return { checkpoint: assistantTriage.getCheckpoint(principal, text(input.checkpoint_id, 'checkpoint_id', 128)) };
    }
    case 'checkpoint.resume': {
      requireOwnerActor('checkpoint.resume');
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id', 'current_head_sha', 'allow_head_drift'], ['checkpoint_id']);
      const cpId = text(input.checkpoint_id, 'checkpoint_id', 128);
      const existing = assistantTriage.getCheckpoint(principal, cpId);
      // Always probe live workspace git HEAD server-side when workspace+git are mounted (never let client spoof HEAD!).
      const canLiveProbe = Boolean(existing.environment_id && workspaces?.get && git?.for);
      const currentHeadSha = canLiveProbe
        ? await probeWorkspaceHeadSha(principal, existing.environment_id, { workspaces, git, signal })
        : (input.current_head_sha ? text(input.current_head_sha, 'current_head_sha', 64) : null);
      // Workflow-owned checkpoints MUST resume through WorkflowEngine so checkpoint + workflow stay atomically in sync.
      if (existing.workflow_run_id) {
        requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted for workflow-owned checkpoint');
        const wfRes = await workflowEngine.resumeWorkflow(principal, existing.workflow_run_id, {
          currentHeadSha,
          allow_head_drift: input.allow_head_drift === true,
        });
        return {
          checkpoint: assistantTriage.getCheckpoint(principal, cpId),
          workflow: wfRes.workflow,
          delegated_to_workflow: true,
        };
      }
      return assistantTriage.resumeCheckpoint(principal, cpId, {
        currentHeadSha,
        allow_head_drift: input.allow_head_drift === true,
        budgetGuard: budgetLedger?.createExtensionPort?.(principal) ?? null,
        onResume: async (cp, { hold, retainHold } = {}) => {
          const prompt = cp.resume_prompt || `Resuming checkpoint: ${cp.title}`;
          const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
          if (cp.native_session_id && controller && typeof controller.resolveAgent === 'function') {
            const relayed = await deliverSessionFollowup({
              ctx, router, workspaces, projects, store, principal,
              sessionPersistence: getSessionPersistence,
              targetSessionId: cp.native_session_id,
              message: prompt,
              actor: 'owner',
              signal,
            });
            return { mode: 'session_followup', ...relayed };
          }
          if (cp.environment_id && cp.resume_prompt && coordinator && typeof coordinator.dispatchAgentRun === 'function') {
            const opId = `hcp-resume:${cp.checkpoint_id}`;
            const sessionId = `hcp-${cp.checkpoint_id}`;
            const run = await coordinator.dispatchAgentRun(principal, {
              op_id: opId,
              environment_id: cp.environment_id,
              session_id: sessionId,
              backend: 'codex',
              prompt,
              label: `checkpoint:${cp.checkpoint_id}`,
            });
            runLineage?.recordDispatched?.(principal, run, { label: `checkpoint:${cp.checkpoint_id}` });
            if (run?.run_id && hold?.attachRun) {
              retainHold?.();
              hold.attachRun(run.run_id);
            }
            return { mode: 'agent_dispatch', run_id: run?.run_id ?? null, environment_id: cp.environment_id };
          }
          return { mode: 'acknowledged' };
        },
      });
    }
    case 'checkpoint.cancel': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id'], ['checkpoint_id']);
      const cpId = text(input.checkpoint_id, 'checkpoint_id', 128);
      const existing = assistantTriage.getCheckpoint(principal, cpId);
      if (existing.workflow_run_id && workflowEngine) {
        const wfRes = await workflowEngine.cancelWorkflow(principal, existing.workflow_run_id);
        return {
          checkpoint: assistantTriage.getCheckpoint(principal, cpId),
          workflow: wfRes.workflow,
          delegated_to_workflow: true,
        };
      }
      return { checkpoint: assistantTriage.cancelCheckpoint(principal, cpId) };
    }
    case 'session.followup': {
      fields(input, ['target_session_id', 'message', 'caller_session_id'], ['target_session_id', 'message']);
      return deliverSessionFollowup({
        ctx, router, workspaces, projects, store, principal,
        sessionPersistence: getSessionPersistence,
        callerSessionId: input.caller_session_id ? text(input.caller_session_id, 'caller_session_id', 160) : null,
        targetSessionId: input.target_session_id,
        message: input.message,
        actor: serverActor,
        signal,
      });
    }
    default:
      return undefined;
  }
}
