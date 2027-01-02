// Layer 1 Cross-Workspace Multi-Goal Tasks, Managed Session Creation & Live Super Agent Briefing RPCs (Q14, Q16, I3/I5).
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { isSubagentSession } from './assistant-home.mjs';
import { SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { isSuperAgentSession } from './super-agent-cockpit.mjs';
import { wrapUntrustedTriageItems } from './extensions-port.mjs';
import { handleCreateManagedSession } from './session-managed-rpc.mjs';
import {
  TASK_AUTONOMY_RPC_METHODS, deleteTaskCollab, dispatchTaskAutonomyRpc, loadTaskCollab, reconcileTaskAutonomy,
} from './task-autonomy.mjs';

const STUDIO_GOALS_CONTEXT_NAME = 'studio-assistant-goals';
const STUDIO_GOALS_CONTEXT_ORDER = 235;

export const ASSISTANT_TASK_RPC_METHODS = Object.freeze([
  'task.list',
  'task.get',
  'task.create',
  'task.update',
  'task.remove',
  ...TASK_AUTONOMY_RPC_METHODS,
  'assistant.briefing.get',
  'session.create_managed',
]);

/** Validate and link a newly created PR binding or AgentRun to an AssistantTask while enforcing project boundaries (Q16). */
export function validateTaskArtifactLink(principal, { taskId, environmentId, assistantTasks, projects, workspaces } = {}) {
  if (!taskId) return null;
  requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
  const tid = text(taskId, 'task_id', 128);
  const existing = assistantTasks.get(principal, tid);
  if (existing.project_id && environmentId && projects?.assertSameProject) {
    projects.assertSameProject(principal, { sourceProjectId: existing.project_id, targetWorkspaceId: environmentId, workspaces });
  }
  return existing;
}

export function attachTaskArtifact(principal, { taskId, field, value, environmentId, assistantTasks, projects, workspaces, via = null } = {}) {
  if (!taskId || !value || !assistantTasks) return null;
  const existing = validateTaskArtifactLink(principal, { taskId, environmentId, assistantTasks, projects, workspaces });
  const envProj = environmentId && projects?.resolveForWorkspace ? projects.resolveForWorkspace(principal, environmentId, { workspaces })?.project_id ?? null : null;
  const patch = {
    [field]: value,
    ...(!existing.environment_id && environmentId ? { environment_id: environmentId } : {}),
    ...(!existing.project_id && envProj ? { project_id: envProj } : {}),
  };
  return assistantTasks.update(principal, existing.task_id, patch, {
    actor: (via === 'mcp' || via === 'orchestrator') ? 'assistant_action' : 'owner',
    triageMode: false,
  });
}

export function enrichTasksWithLiveState(principal, tasks, {
  store: depsStore = null, workspaces = null, hosts = null, coordinator = null, runLineage = null, workflowEngine = null, prReactions = null,
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return [];
  const envIds = new Set(list.map(t => t.environment_id).filter(Boolean));
  const wfIds = new Set(list.map(t => t.workflow_run_id).filter(Boolean));
  const prIds = new Set(list.map(t => t.pr_binding_id).filter(Boolean));
  const needRuns = list.some(t => Boolean(t.run_id || t.session_id));

  const wsById = new Map();
  if (envIds.size > 0) {
    if (envIds.size <= 3 && typeof workspaces?.get === 'function') {
      for (const eid of envIds) { try { const w = workspaces.get(principal, eid); if (w) wsById.set(w.workspace_id, w); } catch { /* ignore */ } }
    } else if (typeof workspaces?.list === 'function') {
      for (const w of workspaces.list(principal, { include_failed: true }) ?? []) wsById.set(w.workspace_id, w);
    }
  }
  const hostNameById = new Map();
  const hostIds = new Set([...wsById.values()].map(w => w?.host_id).filter(Boolean));
  if (hostIds.size > 0) {
    if (hostIds.size <= 3 && typeof hosts?.get === 'function') {
      for (const hid of hostIds) { try { const h = hosts.get(principal, hid); if (h) hostNameById.set(h.host_id, h.name || h.host_id); } catch { /* ignore */ } }
    } else if (typeof hosts?.list === 'function') {
      for (const h of hosts.list(principal) ?? []) hostNameById.set(h.host_id, h.name || h.host_id);
    }
  }
  const runById = new Map(), activeRunBySess = new Map();
  if (needRuns && typeof coordinator?.list === 'function') {
    for (const r of coordinator.list(principal) ?? []) {
      runById.set(r.run_id, r);
      if (r?.session_id && r.state === 'running') activeRunBySess.set(r.session_id, r);
    }
  }
  const wfById = new Map();
  if (wfIds.size > 0) {
    if (wfIds.size <= 4 && typeof workflowEngine?.getRun === 'function') {
      for (const wid of wfIds) { try { const w = workflowEngine.getRun(principal, wid); if (w) wfById.set(w.workflow_run_id, w); } catch { /* ignore */ } }
    } else if (typeof workflowEngine?.listRuns === 'function') {
      for (const w of workflowEngine.listRuns(principal, { limit: 60 }) ?? []) wfById.set(w.workflow_run_id, w);
    }
  }
  const prById = new Map();
  if (prIds.size > 0) {
    if (prIds.size <= 4 && typeof prReactions?.get === 'function') {
      for (const pid of prIds) { try { const p = prReactions.get(principal, pid); if (p) prById.set(p.binding_id, p); } catch { /* ignore */ } }
    } else if (typeof prReactions?.list === 'function') {
      for (const p of prReactions.list(principal, { include_closed: true }) ?? []) prById.set(p.binding_id, p);
    }
  }

  return list.map(t => {
    const ws = t.environment_id ? wsById.get(t.environment_id) : null;
    let run = (t.run_id && runById.get(t.run_id)) || (t.session_id && activeRunBySess.get(t.session_id)) || null;
    if (!run && t.run_id && typeof runLineage?.journal?.getRun === 'function') {
      try { run = runLineage.journal.getRun(principal, t.run_id) ?? null; } catch (err) { void err; }
    }
    let wf = t.workflow_run_id ? (wfById.get(t.workflow_run_id) ?? null) : null;
    if (!wf && t.workflow_run_id && typeof workflowEngine?.getRun === 'function') {
      try { wf = workflowEngine.getRun(principal, t.workflow_run_id) ?? null; } catch (err) { void err; }
    }
    const pr = t.pr_binding_id ? prById.get(t.pr_binding_id) : null;
    const connected = Boolean(ws && !ws.tombstone && ws.state === EnvironmentState.ready && !ws.error_code && ws.connection?.state === ChannelState.connected);
    const collab = depsStore ? loadTaskCollab(depsStore, principal, t.task_id) : null;
    const prUrl = pr?.pr_url ?? (pr?.repo && pr?.pr_number ? `https://github.com/${pr.repo}/pull/${pr.pr_number}` : null);
    return {
      ...t, workspace_name: ws?.name ?? null, host_name: ws ? (hostNameById.get(ws.host_id) ?? null) : null,
      dsh_workspace_id: ws?.dsh_workspace_id ?? null, workspace_connected: ws ? connected : null,
      live_run_state: run?.state ?? null, live_pending_approval: Boolean(run?.state === 'running' && run?.pending_approval_id),
      live_workflow_status: wf?.status ?? wf?.workflow_status ?? null, live_pr_state: pr?.state ?? null, live_pr_ci: pr?.ci_state ?? null,
      ...(prUrl ? { pr_url: prUrl } : {}),
      ...(collab?.assignee ? { assignee_label: collab.assignee.label ?? null } : {}),
      ...(collab ? {
        subtask_total: collab.subtasks.length,
        subtask_done: collab.subtasks.filter(s => s.done).length,
        comment_count: collab.comments.length,
      } : {}),
    };
  });
}

function handleAssistantBriefingGet(principal, input, {
  store, assistantTasks, assistantTriage, assistantMemory, workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions, via = null,
} = {}) {
  fields(input ?? {}, ['project_id', 'task_limit', 'triage_limit']);
  const projectId = input?.project_id ? text(input.project_id, 'project_id', 128) : null;
  const taskLimit = Math.max(1, Math.min(30, Number(input?.task_limit) || 12));
  const triageLimit = Math.max(1, Math.min(25, Number(input?.triage_limit) || 10));

  const rawTasks = assistantTasks ? assistantTasks.list(principal, { project_id: projectId, include_closed: false, limit: taskLimit }) : [];
  const tasks = enrichTasksWithLiveState(principal, rawTasks, { store, workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions });
  const triage = assistantTriage ? assistantTriage.listTriage(principal, { project_id: projectId, state: 'open', limit: triageLimit }) : [];
  const allMem = assistantMemory ? assistantMemory.list(principal, { project_id: projectId, include_archived: false, limit: 100 }) : [];
  const unconfirmed = allMem.filter(e => e && !e.confirmed && !e.archived);
  const memoryDrafts = unconfirmed.slice(0, 8);
  const pendingDraftCount = typeof assistantMemory?.countPendingDrafts === 'function'
    ? assistantMemory.countPendingDrafts(principal, { project_id: projectId })
    : unconfirmed.length;
  const checkpoints = assistantTriage ? assistantTriage.listCheckpoints(principal, { project_id: projectId, state: 'sleeping_awaiting_human', limit: 6 }) : [];
  const tCounts = assistantTriage?.getAttentionCounts?.(principal, { project_id: projectId }) ?? { urgent_triage: 0, action_triage: 0, open_triage: 0, sleeping_checkpoints: 0 };
  const taskCounts = assistantTasks?.getActiveCounts?.(principal, { project_id: projectId }) ?? { open_tasks: 0, high_priority: 0, waiting_human: 0, blocked: 0 };
  const isAgentCaller = via === 'mcp' || via === 'orchestrator';
  const wrapped = isAgentCaller ? wrapUntrustedTriageItems(triage, { tag: 'untrusted_triage_briefing' }) : null;

  return {
    tasks,
    ...(isAgentCaller ? { untrusted_triage_envelope: wrapped.envelope } : { triage }),
    memory_drafts: memoryDrafts,
    checkpoints,
    counts: { ...tCounts, ...taskCounts, pending_memory_drafts: pendingDraftCount },
  };
}

export async function dispatchAssistantTaskRpc(method, input, signal, principal, deps = {}) {
  const {
    store, assistantTasks, serverActor = 'owner', requireOwnerActor, resolveConsistentProjectId,
    workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions,
  } = deps;
  const enrichDeps = { store, workspaces, hosts, coordinator, runLineage, workflowEngine, prReactions };
  switch (method) {
    case 'task.list': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['status', 'project_id', 'environment_id', 'include_closed', 'limit']);
      const rows = assistantTasks.list(principal, {
        status: input?.status ? text(input.status, 'status', 32) : null,
        project_id: input?.project_id ? text(input.project_id, 'project_id', 128) : null,
        environment_id: input?.environment_id ? text(input.environment_id, 'environment_id', 128) : null,
        include_closed: input?.include_closed === true,
        limit: input?.limit,
      });
      const reconciled = rows.map(r => (r.status === 'in_progress' && r.run_id
        ? reconcileTaskAutonomy(principal, r, { store, assistantTasks, coordinator, runLineage }).task
        : r));
      return { tasks: enrichTasksWithLiveState(principal, reconciled, enrichDeps) };
    }
    case 'task.get': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['task_id'], ['task_id']);
      const row = assistantTasks.get(principal, text(input.task_id, 'task_id', 128));
      const { task: synced } = reconcileTaskAutonomy(principal, row, { store, assistantTasks, coordinator, runLineage });
      const [enriched] = enrichTasksWithLiveState(principal, [synced], enrichDeps);
      return { task: enriched };
    }
    case 'task.create': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      const projectId = resolveConsistentProjectId(principal, input ?? {});
      const created = assistantTasks.create(principal, {
        ...(input ?? {}),
        ...(projectId ? { project_id: projectId } : {}),
      }, { actor: serverActor, triageMode: false });
      const [enriched] = enrichTasksWithLiveState(principal, [created], enrichDeps);
      return { task: enriched };
    }
    case 'task.update': {
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      requireThat(Boolean(input?.task_id), 'invalid-input', 'task_id is required');
      const tid = text(input.task_id, 'task_id', 128);
      const existing = assistantTasks.get(principal, tid);
      if (serverActor !== 'owner' && existing.project_id && input.project_id !== undefined) {
        const nextPid = input.project_id === null || input.project_id === '' ? null : text(input.project_id, 'project_id', 128);
        requireThat(nextPid === existing.project_id, 'cross-project-forbidden', `non-owner cannot reassign task "${tid}" out of project "${existing.project_id}" (Q16)`);
      }
      const mergedProject = input.project_id !== undefined ? input.project_id : existing.project_id;
      const mergedEnv = input.environment_id !== undefined ? input.environment_id : existing.environment_id;
      const projectId = (input.project_id !== undefined || input.environment_id !== undefined)
        ? resolveConsistentProjectId(principal, { project_id: mergedProject, environment_id: mergedEnv })
        : undefined;
      if (serverActor !== 'owner' && existing.project_id && projectId !== undefined && projectId !== existing.project_id) {
        throw new StudioError('cross-project-forbidden', `non-owner cannot move task "${tid}" across project boundaries (Q16)`);
      }
      const updated = assistantTasks.update(principal, tid, {
        ...input,
        ...(projectId !== undefined ? { project_id: projectId } : {}),
      }, { actor: serverActor, triageMode: false });
      const [enriched] = enrichTasksWithLiveState(principal, [updated], enrichDeps);
      return { task: enriched };
    }
    case 'task.remove': {
      requireOwnerActor('task.remove');
      requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');
      fields(input ?? {}, ['task_id'], ['task_id']);
      const tid = text(input.task_id, 'task_id', 128);
      const removed = assistantTasks.remove(principal, tid, { actor: 'owner', triageMode: false });
      deleteTaskCollab(store, principal, tid);
      return removed;
    }
    case 'task.detail.get':
    case 'task.comment.add':
    case 'task.subtask.mutate':
    case 'task.dispatch':
      return dispatchTaskAutonomyRpc(method, input, signal, principal, {
        ...deps,
        enrichTasksWithLiveState,
        enrichDeps,
      });
    case 'assistant.briefing.get':
      return handleAssistantBriefingGet(principal, input, deps);
    case 'session.create_managed':
      return handleCreateManagedSession(principal, input ?? {}, signal, deps);
    default:
      throw new StudioError('unknown-method', `unknown assistant task method: ${method}`);
  }
}

/**
 * Mount DSH 0.4 `ctx.systemPrompt.context` injecting active cross-workspace goals ONLY into
 * Resident Personal Assistant / Super Agent sessions (`interpolate: false` so literal `{{...}}` never throws).
 */
export function installAssistantGoalsContext(ctx, {
  assistantTasks, store, principal, maxItems = 8, maxChars = 1600, logger = null,
} = {}) {
  if (!ctx || typeof ctx.inject !== 'function' || !assistantTasks) return { dispose() {} };
  let disposed = false;
  let fork = null;
  try {
    fork = ctx.inject(['systemPrompt'], scope => {
      if (disposed || typeof scope?.systemPrompt?.context !== 'function') return;
      const disposeCtx = scope.systemPrompt.context({
        name: STUDIO_GOALS_CONTEXT_NAME,
        order: STUDIO_GOALS_CONTEXT_ORDER,
        interpolate: false,
        text: assemblyCtx => {
          if (disposed) return '';
          try {
            const session = assemblyCtx?.session;
            if (!session || isSubagentSession(session)) return '';
            // Strictly inject Goal Board ONLY into verified `super-agent` preset sessions (never plain central shell with bash/write, Q16/I3).
            const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
            const livePreset = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session) : null;
            const isVerifiedSa = livePreset
              ? livePreset === SUPER_AGENT_PRESET_ID
              : ((session.header?.agentPreset ?? session.agentPreset) === SUPER_AGENT_PRESET_ID || isSuperAgentSession(ctx, session.id, ''));
            if (!isVerifiedSa) return '';
            return assistantTasks.formatContext(principal, { maxItems, maxChars }) || '';
          } catch (err) {
            logger?.warn?.('agent-studio: studio-assistant-goals context render skipped: %s', err?.message ?? err);
            return '';
          }
        },
      });
      if (typeof scope.effect === 'function' && typeof disposeCtx === 'function') {
        scope.effect(() => disposeCtx);
      }
    });
  } catch (err) {
    logger?.debug?.('agent-studio: optional systemPrompt goals injection skipped: %s', err?.message ?? err);
  }
  return {
    dispose() {
      disposed = true;
      try { fork?.dispose?.(); } catch (err) { logger?.debug?.('agent-studio: goals context dispose skipped: %s', err?.message ?? err); }
      fork = null;
    },
  };
}
