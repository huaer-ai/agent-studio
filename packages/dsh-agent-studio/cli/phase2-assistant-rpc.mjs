// Phase 2 Layer 1 Personal Assistant RPC handlers & Orchestrator Tools (Q14, Q16, Q17).
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { readDigestSchedule, saveDigestSchedule } from '../../agent-studio-extensions/index.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import {
  ensureResidentAssistantHome, isVerifiedResidentAssistantCaller, promoteTriageItem,
  saveResidentAssistantSession, saveTriageModelOverride,
} from './assistant-home.mjs';
import { resolveSessionWorkspaceAndProject } from './budget-ledger.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { saveRunPromptDigest } from './collab-rpc.mjs';

export const ASSISTANT_RPC_METHODS = Object.freeze([
  'assistant.home.open',
  'assistant.home.bind',
  'assistant.digest_schedule.get',
  'assistant.digest_schedule.set',
  'memory.list',
  'memory.get',
  'memory.put',
  'memory.archive',
  'memory.remove',
  'triage.list',
  'triage.status',
  'triage.config.set',
  'triage.ingest',
  'triage.resolve',
  'triage.promote',
  'triage.digest',
  'triage.digest.push',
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

const CHECKPOINT_BACKENDS = Object.freeze(['codex', 'claude-code', 'opencode', 'agy']);

async function resolveCheckpointDispatchTarget(principal, envId, { workspaces, profiles, dshModelSync } = {}) {
  let backend = 'codex';
  let model = undefined;
  let hostId = null;
  if (!workspaces?.get) return { backend, model, hostId };
  const ws = workspaces.get(principal, envId);
  hostId = ws?.host_id ?? null;
  if (!hostId || (!profiles?.assignedForExecution && !dshModelSync)) return { backend, model, hostId };
  try {
    const baseProf = profiles?.assignedForExecution?.(principal, hostId)?.content ?? null;
    if (dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
      await dshModelSync.refresh().catch(err => console.warn('agent-studio: checkpoint dshModelSync refresh skipped:', err?.message ?? err));
    }
    const prof = mergeDshModelsIntoProfile(baseProf, dshModelSync) ?? baseProf;
    const bindings = prof?.model_config?.backend_bindings;
    if (bindings && typeof bindings === 'object') {
      const bound = CHECKPOINT_BACKENDS.find(b => Object.hasOwn(bindings, b) && bindings[b]?.provider);
      if (bound) backend = bound;
    }
    model = resolveDefaultBackendModel(prof, backend);
    if (!model) {
      for (const cand of CHECKPOINT_BACKENDS) {
        const m = resolveDefaultBackendModel(prof, cand);
        if (m) { backend = cand; model = m; break; }
      }
    }
  } catch (err) {
    console.warn('agent-studio: checkpoint backend resolution fallback:', err?.message ?? err);
  }
  return { backend, model, hostId };
}

export async function dispatchAssistantRpc(method, input, signal, principal, {
  ctx, router, store, hosts, workspaces, profiles, git, projects, budgetLedger, assistantMemory, assistantTriage, workflowEngine, coordinator, runLineage, notify, dshModelSync, ensureFreshSubscription, getTriageStatus, getSessionPersistence, via = null,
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
    case 'assistant.home.open': {
      fields(input, ['new_thread']);
      return ensureResidentAssistantHome(principal, {
        ctx, workspaces, store, getSessionPersistence, forceNewSession: input.new_thread === true,
      });
    }
    case 'assistant.home.bind': {
      requireOwnerActor('assistant.home.bind');
      fields(input, ['dsh_workspace_id', 'session_id']);
      return saveResidentAssistantSession(store, principal, input, { ctx, workspaces });
    }
    case 'assistant.digest_schedule.get': {
      fields(input, []);
      return { schedule: readDigestSchedule(store, principal) };
    }
    case 'assistant.digest_schedule.set': {
      requireOwnerActor('assistant.digest_schedule.set');
      return { schedule: saveDigestSchedule(store, principal, input ?? {}) };
    }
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
    case 'triage.config.set': {
      requireOwnerActor('triage.config.set');
      const override = saveTriageModelOverride(store, principal, input ?? {}, { ctx });
      const status = typeof getTriageStatus === 'function' ? await getTriageStatus(signal) : { configured: Boolean(override), override };
      return { override, status: { ...status, last_runner_error: assistantTriage?.getLastRunnerError?.() ?? null } };
    }
    case 'triage.promote': {
      requireOwnerActor('triage.promote');
      return promoteTriageItem(principal, input ?? {}, {
        ctx, router, store, workspaces, projects, assistantTriage, workflowEngine,
        getSessionPersistence, deliverFollowup: deliverSessionFollowup, signal,
      });
    }
    case 'triage.digest.push': {
      requireOwnerActor('triage.digest.push');
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      requireThat(Boolean(notify && typeof notify.notifyAssistantEvent === 'function'), 'notify-unavailable', 'notification service is not mounted');
      fields(input, ['project_id']);
      const projectId = input.project_id ? text(input.project_id, 'project_id', 128) : null;
      const ledgerSpend = budgetLedger?.getLedgerSpend?.(principal, { project_id: projectId });
      const remoteSpend = budgetLedger?.getRemoteRunSpend?.(principal, { project_id: projectId });
      const budgetSummary = (ledgerSpend || remoteSpend)
        ? { today_usd: Math.round(((ledgerSpend?.today_usd ?? 0) + (remoteSpend?.today_usd ?? 0)) * 1e6) / 1e6 }
        : null;
      const digest = assistantTriage.buildMorningDigest(principal, { project_id: projectId, maxItems: 10, budgetSummary });
      const delivered = await notify.notifyAssistantEvent(principal, {
        type: 'morning_digest',
        dedupe_key: `digest-manual:${Date.now()}`,
        title: 'Studio Morning Digest',
        summary: digest.headline,
      });
      return { digest, ...delivered };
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
      requireThat(
        input?.workflow_run_id === undefined || input?.workflow_run_id === null || input?.workflow_run_id === '',
        'workflow-checkpoint-internal',
        'workflow_run_id is reserved for internal WorkflowEngine checkpoints and cannot be set via checkpoint.park',
      );
      let resolvedProject = resolveConsistentProjectId(principal, input ?? {}, { projects, workspaces });
      const nativeSid = input?.native_session_id ? text(input.native_session_id, 'native_session_id', 160) : null;
      if (nativeSid) {
        if (serverActor !== 'owner') {
          requireThat(Boolean(router && workspaces), 'central-session-relay-forbidden', 'cannot verify checkpoint native_session_id boundary without router and workspaces');
        }
        if (router && workspaces) {
          const sessInfo = await resolveSessionWorkspaceAndProject(
            { ctx, router, workspaces, projects, principal, sessionPersistence: getSessionPersistence },
            nativeSid,
          );
          requireThat(
            Boolean(sessInfo.workspace),
            'central-session-relay-forbidden',
            `checkpoint native_session_id "${nativeSid}" must belong to a managed workspace session (cannot target central host, I3)`,
          );
          if (resolvedProject && sessInfo.projectId !== resolvedProject) {
            throw new StudioError('cross-project-forbidden', `checkpoint native_session_id "${nativeSid}" is outside project "${resolvedProject}" boundary (Q16)`);
          }
          if (!resolvedProject && sessInfo.projectId) resolvedProject = sessInfo.projectId;
        }
      }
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
        const wf = workflowEngine.getRun(principal, existing.workflow_run_id);
        requireThat(
          wf.checkpoint_id === cpId && wf.status === 'sleeping_awaiting_human',
          'checkpoint-workflow-mismatch',
          `checkpoint ${cpId} is not the active sleeping checkpoint for workflow ${existing.workflow_run_id}`,
        );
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
            if (router && workspaces) {
              const sessInfo = await resolveSessionWorkspaceAndProject(
                { ctx, router, workspaces, projects, principal, sessionPersistence: getSessionPersistence },
                cp.native_session_id,
              );
              requireThat(
                Boolean(sessInfo.workspace),
                'central-session-relay-forbidden',
                `checkpoint native_session_id "${cp.native_session_id}" must belong to a managed workspace session (cannot target central host, I3)`,
              );
              if (cp.project_id && sessInfo.projectId !== cp.project_id) {
                throw new StudioError('cross-project-forbidden', `checkpoint native_session_id "${cp.native_session_id}" is outside project "${cp.project_id}" boundary (Q16)`);
              }
            }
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
            projects?.assertWorkspaceHostAllowed?.(principal, cp.environment_id, { workspaces, hosts });
            const { backend, model, hostId } = await resolveCheckpointDispatchTarget(principal, cp.environment_id, { workspaces, profiles, dshModelSync });
            let subBinding = null;
            const modelStr = String(model ?? '');
            const usesSub = modelStr.startsWith('subscription/') || modelStr.startsWith('subscription:')
              || (['agy', 'claude-code', 'codex'].includes(backend) && (!modelStr || !modelStr.includes('/')));
            if (typeof ensureFreshSubscription === 'function' && hostId && usesSub) {
              subBinding = (await ensureFreshSubscription(hostId, backend)) ?? null;
            }
            const opId = `hcp-resume:${cp.checkpoint_id}`;
            const sessionId = `hcp-${cp.checkpoint_id}`;
            const run = await coordinator.dispatchAgentRun(principal, {
              op_id: opId,
              environment_id: cp.environment_id,
              session_id: sessionId,
              backend,
              ...(model ? { model } : {}),
              prompt,
              label: `checkpoint:${cp.checkpoint_id}`,
            });
            if (run?.run_id) subBinding?.recordRun?.(run.run_id);
            runLineage?.recordDispatched?.(principal, run, { label: `checkpoint:${cp.checkpoint_id}` });
            if (run?.run_id) saveRunPromptDigest(store ?? runLineage?.store, principal, run.run_id, prompt);
            if (run?.run_id && hold?.attachRun) {
              retainHold?.();
              hold.attachRun(run.run_id);
            }
            return { mode: 'agent_dispatch', run_id: run?.run_id ?? null, environment_id: cp.environment_id, backend };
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
        const wf = workflowEngine.getRun(principal, existing.workflow_run_id);
        requireThat(
          wf.checkpoint_id === cpId,
          'checkpoint-workflow-mismatch',
          `checkpoint ${cpId} is not owned by workflow ${existing.workflow_run_id}`,
        );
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
      fields(input, ['target_session_id', 'message', 'caller_session_id', 'project_id'], ['target_session_id', 'message']);
      const callerSid = input.caller_session_id ? text(input.caller_session_id, 'caller_session_id', 160) : null;
      const explicitProject = input.project_id ? text(input.project_id, 'project_id', 128) : null;
      const isResident = serverActor !== 'owner'
        && via !== 'mcp'
        && isVerifiedResidentAssistantCaller({ ctx, store, principal, callerSessionId: callerSid });
      return deliverSessionFollowup({
        ctx, router, workspaces, projects, store, principal,
        sessionPersistence: getSessionPersistence,
        callerSessionId: callerSid,
        callerIsResidentAssistant: isResident,
        projectId: explicitProject,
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
