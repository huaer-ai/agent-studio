// Control-plane SSE summary snapshot aggregator & mutating RPC publisher (extracted from owner-events-wire.mjs for N2 <= 450).
import { ChannelState, EnvironmentState, HostState } from '../store.mjs';
import { AutopilotRuleState, AutopilotRunState, PrBindingState, redactForgeSecrets } from './extensions-port.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';
import { MUTATING_RPC_TOPIC } from './audit-hygiene.mjs';

function sanitizeLabel(label) {
  if (typeof label !== 'string' || !label) return '';
  return redactForgeSecrets(label).slice(0, 160);
}

/** Build a strictly sanitized control-plane summary snapshot (lightweight in-memory lineage; O(1) SQL counts). */
export function buildStudioEventSnapshot({
  principal, hosts, workspaces, coordinator, daemons, runLineage, prReactions, previews, autopilot,
  assistantTriage, assistantTasks, assistantMemory,
} = {}) {
  const hostList = typeof hosts?.list === 'function' ? hosts.list(principal) : [];
  const wsList = typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: true }) : [];
  const rawRuns = typeof coordinator?.list === 'function' ? coordinator.list(principal) : [];
  const runList = runLineage ? runLineage.decorateRuns(rawRuns, { includeJournal: false }) : rawRuns;

  const hostNameById = new Map();
  let hostsReady = 0, hostsAttention = 0;
  for (const h of hostList) {
    hostNameById.set(h.host_id, h.name);
    const daemonOnline = h.transport === 'daemon'
      ? (typeof daemons?.getClient === 'function' ? Boolean(daemons.getClient(h.host_id)) : h.daemon_online !== false)
      : true;
    if (h.state === HostState.ready && !h.error_code && daemonOnline) hostsReady += 1;
    else hostsAttention += 1;
  }

  const wsById = new Map();
  let wsConnected = 0, wsAttention = 0;
  for (const ws of wsList) {
    wsById.set(ws.workspace_id, ws);
    const connState = ws.connection?.state ?? ChannelState.disconnected;
    if (ws.state === EnvironmentState.ready && !ws.error_code && connState === ChannelState.connected) wsConnected += 1;
    else wsAttention += 1;
  }

  let needsAttention = 0, pendingApprovalsCount = 0, runningCount = 0, completedCount = 0, failedOrInterrupted = 0;
  const pendingApprovals = [];
  const activeRuns = [];
  for (const run of runList) {
    const active = run.state === 'running';
    const hasApproval = active && Boolean(run.pending_approval_id);
    const ws = active ? wsById.get(run.environment_id) : null;
    const safeLabel = sanitizeLabel(run.label);
    if (hasApproval) {
      pendingApprovalsCount += 1;
      const pa = run.pending_approval && typeof run.pending_approval === 'object' ? run.pending_approval : null;
      const safeTool = sanitizeLabel(pa?.tool_name || pa?.tool || '');
      const safeSummary = sanitizeLabel(pa?.summary || pa?.detail_text || pa?.command || '');
      pendingApprovals.push({
        run_id: run.run_id, environment_id: run.environment_id, session_id: run.session_id ?? '',
        ...(run.parent_session_id ? { parent_session_id: run.parent_session_id } : {}),
        ...(safeLabel ? { label: safeLabel } : {}),
        ...(safeTool ? { tool_name: safeTool, tool: safeTool } : {}),
        ...(safeSummary ? { summary: safeSummary } : {}),
        backend: run.backend ?? '', model: run.model ?? '', approval_id: String(run.pending_approval_id),
        workspace_name: ws?.name ?? '', host_name: ws ? (hostNameById.get(ws.host_id) ?? '') : '', updated_at: run.updated_at ?? '',
      });
    }
    if (active && activeRuns.length < 32) {
      const stepName = typeof run.latest_step?.name === 'string' ? run.latest_step.name.trim().slice(0, 48) : '';
      const ds = run.diff_summary;
      const diffAdds = ds ? (Number(ds.additions ?? ds.insertions ?? 0) || 0) : 0;
      const diffDels = ds ? (Number(ds.deletions ?? 0) || 0) : 0;
      activeRuns.push({
        run_id: run.run_id, environment_id: run.environment_id, session_id: run.session_id ?? '',
        ...(run.parent_session_id ? { parent_session_id: run.parent_session_id } : {}),
        ...(safeLabel ? { label: safeLabel } : {}),
        backend: run.backend ?? '', model: run.model ?? '',
        workspace_name: ws?.name ?? '', host_name: ws ? (hostNameById.get(ws.host_id) ?? '') : '',
        ...(hasApproval ? { pending_approval_id: String(run.pending_approval_id) } : {}),
        ...(stepName ? { latest_step_name: stepName } : {}),
        ...(diffAdds > 0 || diffDels > 0 ? { diff_adds: diffAdds, diff_dels: diffDels } : {}),
      });
    }
    if (hasApproval || run.start_uncertain === true || run.state === 'failed' || (active && Boolean(run.error))) needsAttention += 1;
    if (active) runningCount += 1;
    else if (run.state === 'completed') completedCount += 1;
    else if (run.state === 'failed' || run.state === 'interrupted') failedOrInterrupted += 1;
  }

  const prList = typeof prReactions?.list === 'function' ? prReactions.list(principal) : [];
  const prs = { total: prList.length, watching: 0, reacting: 0, awaiting_human: 0, ready_to_merge: 0, paused: 0 };
  for (const b of prList) {
    if (b.state === PrBindingState.watching) prs.watching += 1;
    else if (b.state === PrBindingState.reacting) prs.reacting += 1;
    else if (b.state === PrBindingState.awaitingHuman) prs.awaiting_human += 1;
    else if (b.state === PrBindingState.readyToMerge) prs.ready_to_merge += 1;
    else if (b.state === PrBindingState.paused) prs.paused += 1;
  }

  const previewList = typeof previews?.list === 'function' ? previews.list(principal) : [];
  const apRules = typeof autopilot?.listRules === 'function' ? autopilot.listRules(principal) : [];
  const apRuns = typeof autopilot?.listRuns === 'function' ? autopilot.listRuns(principal, { limit: 100 }) : [];
  const autopilots = {
    enabled: apRules.filter(r => r.state === AutopilotRuleState.enabled).length,
    running: apRuns.filter(r => r.state === AutopilotRunState.queued || r.state === AutopilotRunState.coding || r.state === AutopilotRunState.verifying).length,
    awaiting_human: apRuns.filter(r => r.state === AutopilotRunState.awaitingHuman).length,
  };

  let pendingDrafts = null;
  if (typeof assistantMemory?.countPendingDrafts === 'function') {
    pendingDrafts = assistantMemory.countPendingDrafts(principal);
  } else if (typeof assistantMemory?.list === 'function') {
    pendingDrafts = (assistantMemory.list(principal, { include_archived: false, limit: 100 }) ?? []).filter(e => e && !e.confirmed && !e.archived).length;
  }
  const assistant = {
    ...(assistantTriage?.getAttentionCounts?.(principal) ?? { urgent_triage: 0, action_triage: 0, open_triage: 0, sleeping_checkpoints: 0 }),
    ...(typeof assistantTasks?.getActiveCounts === 'function' ? assistantTasks.getActiveCounts(principal) : {}),
    ...(pendingDrafts !== null ? { pending_memory_drafts: pendingDrafts } : {}),
  };

  return {
    summary: {
      hosts: { total: hostList.length, ready: hostsReady, attention: hostsAttention },
      workspaces: { total: wsList.length, connected: wsConnected, attention: wsAttention },
      runs: { total: runList.length, needs_attention: needsAttention, pending_approvals: pendingApprovalsCount, running: runningCount, completed: completedCount, failed_or_interrupted: failedOrInterrupted },
      prs, previews: { active: previewList.length }, autopilots, assistant,
    },
    pending_approvals: pendingApprovals,
    active_runs: activeRuns,
    active_missions: sharedMissionTracker.list(principal, { includeFinished: false, limit: 12 }),
  };
}

/** Publish a change event after a mutating owner RPC succeeds (skips read-only attach; never throws). */
export function publishMutatingRpcEvent(hub, method, input, value) {
  if (!hub || typeof hub.publish !== 'function') return;
  const topic = MUTATING_RPC_TOPIC.get(String(method));
  if (!topic || (method === 'agent.control' && input?.command === 'attach')) return;
  const resourceId = value?.mission_id ?? value?.run_id ?? value?.run?.run_id ?? value?.ap_run_id ?? value?.rule_id ?? value?.verifier_env_id ?? value?.preview_id ?? value?.binding_id ?? value?.binding?.binding_id ?? value?.workspace_id ?? value?.host_id ?? value?.profile_id ?? value?.backup_id ?? value?.backup?.backup_id ?? value?.channel_id ?? value?.channel?.channel_id ?? value?.sub_id ?? value?.subscription?.sub_id ?? value?.project?.project_id ?? value?.entry?.memory_id ?? value?.item?.triage_id ?? value?.task?.task_id ?? value?.task_id ?? value?.session_id ?? value?.checkpoint?.checkpoint_id ?? value?.playbook?.playbook_id ?? value?.workflow?.workflow_run_id
    ?? input?.mission_id ?? input?.run_id ?? input?.ap_run_id ?? input?.rule_id ?? input?.preview_id ?? input?.binding_id ?? input?.workspace_id ?? input?.host_id ?? input?.profile_id ?? input?.backup_id ?? input?.channel_id ?? input?.sub_id ?? input?.project_id ?? input?.memory_id ?? input?.triage_id ?? input?.task_id ?? input?.session_id ?? input?.checkpoint_id ?? input?.playbook_id ?? input?.workflow_run_id ?? null;
  try {
    const detail = topic === 'run'
      ? (value?.run ?? value)
      : topic === 'assistant'
        ? (value?.checkpoint ?? value?.item ?? value?.task ?? value)
        : value;
    hub.publish({
      topic,
      action: method === 'agent.control' ? String(input?.command ?? 'control') : String(method).split('.').at(-1),
      resource_id: resourceId,
      detail,
    });
    if (method === 'inbox.settle' && Array.isArray(value?.settled_triage_ids) && value.settled_triage_ids.length > 0) {
      hub.publish({ topic: 'assistant', action: 'triage_settled', resource_id: value.settled_triage_ids[0] });
    }
    const cardTriageId = value?.triage_item?.triage_id ?? value?.decision_card?.triage_item?.triage_id ?? null;
    if ((method === 'race.verify' || method === 'race.decision_card') && cardTriageId) {
      hub.publish({ topic: 'assistant', action: 'triage_ingested', resource_id: cardTriageId });
    }
  } catch (err) { console.warn('owner_events publish failed:', err?.message ?? err); }
}
