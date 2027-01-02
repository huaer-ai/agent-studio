// Phase 2 Layer 1 Personal Assistant RPC handlers & Orchestrator Tools (Q14, Q16, Q17).
import { fields, requireThat, text } from '../store.mjs';
import { readDigestSchedule, saveDigestSchedule, wrapUntrustedTriageItems } from './extensions-port.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import {
  ensureResidentAssistantHome, isVerifiedResidentAssistantCaller, promoteTriageItem,
  saveResidentAssistantSession, saveTriageModelOverride,
} from './assistant-home.mjs';
import { configureAssistantPatrol, readAssistantPatrolStatus } from './assistant-patrol.mjs';
import { ASSISTANT_SCHEDULE_RPC_METHODS, dispatchAssistantScheduleRpc } from './assistant-schedule-rpc.mjs';
import { readSuperAgentModelMemory } from './workspace-model-memory.mjs';
import { dispatchCheckpointRpc } from './phase2-checkpoint-rpc.mjs';
import { ASSISTANT_TASK_RPC_METHODS, dispatchAssistantTaskRpc } from './assistant-tasks-rpc.mjs';
import { MOBILE_CHAT_RPC_METHODS, dispatchMobileChatRpc } from './mobile-chat-rpc.mjs';
import { buildDigestWithBudget } from './notify-assistant-wire.mjs';

export const ASSISTANT_RPC_METHODS = Object.freeze([
  'assistant.home.open',
  'assistant.home.bind',
  'assistant.patrol.status',
  'assistant.patrol.set',
  'assistant.digest_schedule.get',
  'assistant.digest_schedule.set',
  ...ASSISTANT_SCHEDULE_RPC_METHODS,
  'memory.list',
  'memory.get',
  'memory.put',
  'memory.confirm',
  'memory.propose',
  'memory.compact',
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
  ...ASSISTANT_TASK_RPC_METHODS,
  ...MOBILE_CHAT_RPC_METHODS,
]);

export const ASSISTANT_TOOL_NAMES = Object.freeze([
  'studio_memory_list',
  'studio_memory_put',
  'studio_memory_propose',
  'studio_memory_archive',
  'studio_triage_list',
  'studio_triage_digest',
  'studio_triage_resolve',
  'studio_checkpoint_park',
  'studio_checkpoint_list',
  'studio_session_followup',
  'studio_session_create',
  'studio_task_create',
  'studio_task_list',
  'studio_task_update',
]);

const ASSISTANT_METHOD_SET = new Set(ASSISTANT_RPC_METHODS);
export const isAssistantRpc = method => ASSISTANT_METHOD_SET.has(method);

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
  ctx, router, store, hosts, workspaces, profiles, daemons, git, projects, budgetLedger, assistantMemory, assistantTriage, assistantTasks, workflowEngine, coordinator, runLineage, sessionDefaults, notify, prReactions, dshModelSync, codeAgents, ensureFreshSubscription, getTriageStatus, semanticRunner, getSessionPersistence, via = null,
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
      const home = await ensureResidentAssistantHome(principal, {
        ctx, workspaces, store, getSessionPersistence, forceNewSession: input.new_thread === true,
      });
      const remembered = readSuperAgentModelMemory(store, principal);
      return { ...home, ...(remembered ? { remembered_model: remembered } : {}) };
    }
    case 'assistant.home.bind': {
      requireOwnerActor('assistant.home.bind');
      fields(input, ['dsh_workspace_id', 'session_id']);
      return saveResidentAssistantSession(store, principal, input, { ctx, workspaces, sessionPersistence: getSessionPersistence });
    }
    case 'assistant.patrol.status': {
      fields(input, []);
      return { patrol: await readAssistantPatrolStatus(principal, { ctx, store }) };
    }
    case 'assistant.patrol.set': {
      requireOwnerActor('assistant.patrol.set');
      return { patrol: await configureAssistantPatrol(principal, input ?? {}, { ctx, store, workspaces, getSessionPersistence }) };
    }
    case 'assistant.digest_schedule.get': {
      fields(input, []);
      return { schedule: readDigestSchedule(store, principal) };
    }
    case 'assistant.digest_schedule.set': {
      requireOwnerActor('assistant.digest_schedule.set');
      return { schedule: saveDigestSchedule(store, principal, input ?? {}) };
    }
    case 'assistant.schedule.list':
    case 'assistant.schedule.create':
    case 'assistant.schedule.update':
    case 'assistant.schedule.delete':
      return dispatchAssistantScheduleRpc(method, input, principal, {
        ctx, store, workspaces, getSessionPersistence, requireOwnerActor,
      });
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
        ...(typeof assistantMemory.getAssistantIdentity === 'function' ? { identity: assistantMemory.getAssistantIdentity(principal) } : {}),
      };
    }
    case 'memory.get': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['memory_id'], ['memory_id']);
      return { entry: assistantMemory.get(principal, text(input.memory_id, 'memory_id', 128)) };
    }
    case 'memory.put': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      if (input?.project_id && typeof projects?.get === 'function') projects.get(principal, text(input.project_id, 'project_id', 128));
      return { entry: assistantMemory.put(principal, input, { actor: serverActor, triageMode: false }) };
    }
    case 'memory.confirm': {
      requireOwnerActor('memory.confirm');
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['memory_id'], ['memory_id']);
      return { entry: assistantMemory.confirm(principal, text(input.memory_id, 'memory_id', 128), { actor: 'owner', triageMode: false }) };
    }
    case 'memory.propose': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      if (input?.project_id && typeof projects?.get === 'function') projects.get(principal, text(input.project_id, 'project_id', 128));
      return assistantMemory.proposeFromText(principal, input ?? {}, { actor: serverActor, triageMode: false });
    }
    case 'memory.compact': {
      requireThat(Boolean(assistantMemory), 'assistant-memory-unavailable', 'assistant memory service is not mounted');
      fields(input, ['project_id', 'dry_run']);
      const dryRun = input.dry_run !== false;
      if (!dryRun) requireOwnerActor('memory.compact');
      return assistantMemory.compact(principal, {
        project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
        dry_run: dryRun,
      }, { actor: serverActor, triageMode: false });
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
      assistantTriage?.clearLastRunnerError?.();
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
      const digest = buildDigestWithBudget(principal, { assistantTriage, budgetLedger, workflowEngine, prReactions, coordinator, project_id: projectId, maxItems: 10 });
      const delivered = await notify.notifyAssistantEvent(principal, {
        type: 'morning_digest', dedupe_key: `digest-manual:${Date.now()}`, title: 'Studio Morning Digest', summary: digest.headline,
      });
      return { digest, ...delivered };
    }
    case 'triage.list': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'state', 'priority', 'limit']);
      const items = assistantTriage.listTriage(principal, {
        project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
        state: input.state ? text(input.state, 'state', 32) : 'open',
        priority: input.priority ? text(input.priority, 'priority', 32) : null,
        limit: input.limit,
      });
      const wrapped = wrapUntrustedTriageItems(items, { tag: 'untrusted_triage_list' });
      if (via === 'mcp' || via === 'orchestrator') {
        return { count: items.length, untrusted_envelope: wrapped.envelope };
      }
      return { items, envelope_nonce: wrapped.nonce, untrusted_envelope: wrapped.envelope };
    }
    case 'triage.ingest': {
      requireOwnerActor('triage.ingest');
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      const resolvedProject = resolveConsistentProjectId(principal, input ?? {}, { projects, workspaces });
      return assistantTriage.ingestEvent(principal, { ...input, ...(resolvedProject ? { project_id: resolvedProject } : {}) }, { signal });
    }
    case 'triage.resolve': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['triage_id', 'state'], ['triage_id']);
      const nextState = input.state ? text(input.state, 'state', 32) : 'dismissed';
      if (nextState === 'promoted') requireOwnerActor('triage.resolve(promoted)');
      return { item: assistantTriage.resolveTriage(principal, text(input.triage_id, 'triage_id', 128), nextState) };
    }
    case 'triage.digest': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'max_items']);
      const projectId = input.project_id ? text(input.project_id, 'project_id', 128) : null;
      const digest = buildDigestWithBudget(principal, { assistantTriage, budgetLedger, workflowEngine, prReactions, coordinator, project_id: projectId, maxItems: input.max_items });
      if (via === 'mcp' || via === 'orchestrator') {
        const { triage: _rawTriage, items: _rawItems, envelope_nonce: _nonce, ...safeDigest } = digest;
        return safeDigest;
      }
      return digest;
    }
    case 'checkpoint.park':
    case 'checkpoint.list':
    case 'checkpoint.get':
    case 'checkpoint.resume':
    case 'checkpoint.cancel':
      return dispatchCheckpointRpc(method, input, signal, principal, {
        ctx, router, store, hosts, workspaces, profiles, daemons, git, projects, budgetLedger,
        assistantTriage, workflowEngine, coordinator, runLineage, dshModelSync, ensureFreshSubscription,
        getSessionPersistence, serverActor, requireOwnerActor, resolveConsistentProjectId,
      });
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
    case 'task.list':
    case 'task.get':
    case 'task.create':
    case 'task.update':
    case 'task.remove':
    case 'task.detail.get':
    case 'task.comment.add':
    case 'task.subtask.mutate':
    case 'task.dispatch':
    case 'assistant.briefing.get':
    case 'session.create_managed': {
      const callerSid = input?.caller_session_id ? text(input.caller_session_id, 'caller_session_id', 160) : null;
      const isResident = serverActor !== 'owner'
        && via !== 'mcp'
        && isVerifiedResidentAssistantCaller({ ctx, store, principal, callerSessionId: callerSid });
      return dispatchAssistantTaskRpc(method, input, signal, principal, {
        ctx, router, store, hosts, workspaces, profiles, daemons, projects, budgetLedger, assistantMemory, assistantTriage, assistantTasks,
        workflowEngine, coordinator, runLineage, prReactions, sessionDefaults, dshModelSync, codeAgents, ensureFreshSubscription, getSessionPersistence,
        serverActor, requireOwnerActor, resolveConsistentProjectId: (p, inp) => resolveConsistentProjectId(p, inp, { projects, workspaces }),
        isResidentCaller: isResident, callerSessionId: callerSid, via,
      });
    }
    case 'session.chat.history':
    case 'session.chat.send':
    case 'session.chat.cancel':
    case 'session.chat.image':
    case 'session.fork':
    case 'session.models.available':
    case 'mobile.pair.info':
    case 'mobile.channels.list':
    case 'mobile.channels.save':
    case 'pr.review_guide':
      return dispatchMobileChatRpc(method, input, signal, principal, {
        ctx, router, store, hosts, workspaces, profiles, git, projects, budgetLedger, assistantTasks,
        coordinator, runLineage, sessionDefaults, dshModelSync, semanticRunner, getSessionPersistence, via,
      });
    default:
      return undefined;
  }
}
