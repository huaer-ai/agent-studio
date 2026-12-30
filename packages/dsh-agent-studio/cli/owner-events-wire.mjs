// Control-plane snapshot aggregator and event-source wiring for K9 `owner_events` SSE hub.
import { ChannelState, EnvironmentState, HostState } from '../store.mjs';
import {
  PrBindingState, PrReactionService, PreviewWsHub, PreviewService, createPreviewProxy,
  AutopilotService, createWebhookHttpHandler, AutopilotRuleState, AutopilotRunState,
  NotifyService, createMobileApprovalHttp,
} from './extensions-port.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { HIGH_SIGNAL_RUN_EVENTS, createPendingApprovalTracker, createStepEventGate } from './owner-events.mjs';
import { RunLineageStore, createCentralSessionOwnerVerifier } from './run-lineage.mjs';
import { startBackupScheduler } from './ops-audit-rpc.mjs';
import { sharedTerminalManager } from './workspace-terminal.mjs';
import { sharedScriptRunner } from './workspace-scripts.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';
import { attachDirectTurnAutoCheck } from './workspace-autocheck.mjs';
import { attachTriageEventHook } from './triage-event-hook.mjs';
import { attachAssistantProactivePush, createNotifyCommandHost } from './notify-assistant-wire.mjs';
import { MUTATING_RPC_TOPIC } from './audit-hygiene.mjs';
export { MUTATING_RPC_TOPIC };

const makeAgentDispatcher = opts => (({ principal, ...req }) => dispatchAgentRpc('agent.dispatch', req, undefined, principal, {
  coordinator: opts.coordinator, runLineage: opts.runLineage, hosts: opts.hosts, workspaces: opts.workspaces, profiles: opts.profiles, daemons: opts.daemons, store: opts.store, budgetLedger: opts.budgetLedger, projects: opts.projects, dshModelSync: opts.dshModelSync, ensureFreshSubscription: opts.ensureFreshSubscription,
}));

export function createPrReactions(opts = {}) {
  return new PrReactionService({ ...opts, dispatchRun: opts.dispatchRun ?? makeAgentDispatcher(opts) });
}

export function createAutopilotRuntime(opts = {}) {
  const { store, hosts, workspaces, profiles, daemons, coordinator, credentials, budgetLedger, projects, workflowEngine, getCentralOrigin, logger } = opts;
  const budgetGuard = budgetLedger ? { checkAndReserve: o => budgetLedger.createExtensionPort(o?.principal ?? store?.principal).checkAndReserve(o), summarizeAndRecordEvents: o => budgetLedger.createExtensionPort(o?.principal ?? store?.principal).summarizeAndRecordEvents(o) } : null;
  const dispatchRun = opts.dispatchRun ?? (coordinator ? makeAgentDispatcher(opts) : null);
  const assertHostAllowed = projects?.assertWorkspaceHostAllowed ? (p, { environment_id } = {}) => { if (environment_id) projects.assertWorkspaceHostAllowed(p, environment_id, { workspaces, hosts }); } : null;
  const service = new AutopilotService({ store, hosts, workspaces, profiles, daemons, coordinator, credentials, budgetGuard, dispatchRun, assertHostAllowed, workflowEngine, getCentralOrigin, logger });
  const webhook = createWebhookHttpHandler({ autopilotService: service });
  const unsubs = [];
  if (typeof hosts?.onEvent === 'function') {
    unsubs.push(hosts.onEvent(ev => { if (ev?.type === 'removed' && ev.host_id) service.pauseForTargetRemoval({ hostId: ev.host_id }); }));
  }
  if (typeof workspaces?.onEvent === 'function') {
    unsubs.push(workspaces.onEvent(ev => { if (ev?.type === 'removed' && ev.workspace_id) service.pauseForTargetRemoval({ environmentId: ev.workspace_id }); }));
  }
  return {
    service, webhook,
    mount(webServer) {
      service.start();
      const disposeRoute = webhook.mount(webServer);
      return () => { disposeRoute?.(); service.stop(); };
    },
    dispose() {
      for (const fn of unsubs.splice(0)) { try { fn(); } catch { /* ignore */ } }
      service.stop();
    },
  };
}

function extractApprovalPaths(detail) {
  if (!detail || typeof detail !== 'object') return [];
  const raw = detail.file_paths ?? detail.paths
    ?? [detail.path, detail.file_path, detail.args?.path, detail.input?.path, detail.args?.file_path, detail.input?.file_path].filter(Boolean);
  return Array.isArray(raw) ? raw.filter(p => typeof p === 'string' && p.length > 0).slice(0, 20) : [];
}

export function createNotifyRuntime({ ctx, router, store, hosts, workspaces, profiles, daemons, coordinator, runLineage, budgetLedger, projects, assistantTriage, workflowEngine, dshModelSync, ensureFreshSubscription, getSessionPersistence, credentials, getCentralOrigin, getDesktopClientCount, admit, logger, isDisposed = () => false } = {}) {
  let service;
  const commandHost = createNotifyCommandHost({
    ctx, router, store, hosts, workspaces, profiles, daemons, coordinator, runLineage,
    budgetLedger, projects, assistantTriage, dshModelSync, ensureFreshSubscription, getSessionPersistence,
    getNotifyService: () => service, isDisposed, logger,
    buildSnapshot: principal => buildStudioEventSnapshot({ principal, hosts, workspaces, coordinator, daemons, runLineage, assistantTriage }),
  });
  service = new NotifyService({ store, coordinator, credentials, getCentralOrigin, getDesktopClientCount, commandHost, logger });
  const http = createMobileApprovalHttp({ notifyService: service, admit });
  const assistantPush = attachAssistantProactivePush({
    principal: store?.principal, store, assistantTriage, workflowEngine, budgetLedger, notifyService: service, logger, isDisposed,
  });
  const unsubs = [];
  const pendingApprovals = createPendingApprovalTracker();
  const cancelRunApprovals = runId => {
    for (const id of pendingApprovals.drain(runId)) service.cancelPendingApproval(id);
  };

  const dispatchApprovalNotice = ({ runId, envId, approvalId, detail }) => {
    if (!approvalId) return;
    pendingApprovals.add(runId, approvalId);
    const ws = envId ? workspaces?.list?.(store.principal, { include_failed: true })?.find(w => w.workspace_id === envId) : null;
    const host = ws ? hosts?.list?.(store.principal)?.find(h => h.host_id === ws.host_id) : null;
    void service.notifyApproval(store.principal, {
      type: 'approval_required',
      run_id: runId ?? '',
      environment_id: envId ?? '',
      approval_id: String(approvalId),
      workspace_name: ws?.name ?? '',
      host_name: host?.name ?? '',
      tool_name: detail?.tool ?? detail?.tool_name ?? '',
      command: detail?.command ?? detail?.cmd ?? (Array.isArray(detail?.argv) ? detail.argv.join(' ') : ''),
      summary: detail?.summary ?? detail?.command ?? detail?.cmd ?? '',
      preview_truncated: Boolean(detail?.details_truncated || detail?.preview_truncated || detail?.truncated),
      file_paths: extractApprovalPaths(detail),
    }).catch(err => logger?.warn?.('mobile approval notify failed: %s', err?.message ?? err));
  };

  if (typeof coordinator?.subscribeAll === 'function') {
    unsubs.push(coordinator.subscribeAll((change, view) => {
      if (!change) return;
      const run = view ?? change.run;
      const detail = change.data ?? change.detail ?? {};
      const approvalId = detail.approval_id ?? detail.id ?? change.approval_id;
      const runId = run?.run_id ?? change.run_id;
      if (change.kind === 'approval_request' && approvalId) {
        dispatchApprovalNotice({
          runId,
          envId: run?.environment_id ?? change.environment_id,
          approvalId,
          detail,
        });
      } else if (change.kind === 'approval_resolved' && approvalId) {
        pendingApprovals.remove(runId, approvalId);
        service.cancelPendingApproval(approvalId);
      } else if (change.kind === 'exited' && runId) {
        cancelRunApprovals(runId);
      }
    }));
  } else if (daemons) {
    const hookedClients = new WeakSet();
    const clientUnsubs = new Map();
    const hookClient = (hostId, client) => {
      if (!client || typeof client.onEvent !== 'function' || hookedClients.has(client)) return;
      hookedClients.add(client);
      const prev = hostId ? clientUnsubs.get(hostId) : null;
      if (typeof prev === 'function') { try { prev(); } catch { /* ignore */ } }
      const unsub = client.onEvent(ev => {
        if (!ev?.run_id) return;
        if (ev.kind === 'approval_request') {
          const approvalId = ev.data?.approval_id ?? ev.data?.id;
          if (!approvalId) return;
          let runView = null;
          try { runView = coordinator?.get?.(store.principal, ev.run_id) ?? null; } catch { runView = null; }
          if (!runView) return;
          dispatchApprovalNotice({ runId: ev.run_id, envId: runView.environment_id, approvalId, detail: ev.data ?? {} });
        } else if (ev.kind === 'approval_resolved') {
          const approvalId = ev.data?.approval_id ?? ev.data?.id;
          if (approvalId) { pendingApprovals.remove(ev.run_id, approvalId); service.cancelPendingApproval(approvalId); }
        } else if (ev.kind === 'exited') {
          cancelRunApprovals(ev.run_id);
        }
      });
      if (typeof unsub === 'function') {
        if (hostId) {
          clientUnsubs.set(hostId, unsub);
          client.onClose?.(() => { if (clientUnsubs.get(hostId) === unsub) clientUnsubs.delete(hostId); });
        } else {
          unsubs.push(unsub);
        }
      }
    };
    for (const [hostId, client] of daemons.clients?.entries?.() ?? []) hookClient(hostId, client);
    if (typeof daemons.onClient === 'function') unsubs.push(daemons.onClient((hostId, client) => hookClient(hostId, client)));
    unsubs.push(() => {
      for (const fn of clientUnsubs.values()) { try { fn(); } catch { /* ignore */ } }
      clientUnsubs.clear();
    });
  }

  return {
    service, http,
    notifyUrgentTriage: item => assistantPush.notifyUrgentTriage(item),
    onRpc(method, input, value) {
      if (method === 'checkpoint.park' && value?.checkpoint?.checkpoint_id) {
        const cp = value.checkpoint;
        void service.notifyAssistantEvent(store?.principal, {
          type: 'checkpoint_parked',
          dedupe_key: `cp:${cp.checkpoint_id}`,
          checkpoint_id: cp.checkpoint_id,
          title: `Overnight Checkpoint: ${cp.title || cp.checkpoint_id}`,
          summary: cp.summary || 'Checkpoint parked awaiting owner review.',
        }).catch(err => logger?.warn?.('agent-studio: standalone checkpoint notify failed: %s', err?.message ?? err));
        return;
      }
      if (method !== 'agent.control' || !input) return;
      if (input.command === 'approve' && input.approval_id) {
        if (input.run_id) pendingApprovals.remove(input.run_id, input.approval_id);
        service.cancelPendingApproval(input.approval_id);
      } else if (input.command === 'interrupt' && input.run_id) {
        cancelRunApprovals(input.run_id);
      }
    },
    mount(webServer) {
      service.start();
      assistantPush.start();
      const disposeHttp = http.mount(webServer);
      return () => { assistantPush.stop(); disposeHttp?.(); service.dispose(); };
    },
    dispose() {
      assistantPush.stop(); commandHost.dispose?.();
      for (const fn of unsubs.splice(0)) { try { fn(); } catch (err) { logger?.debug?.('notify unsub skipped: %s', err?.message ?? err); } }
      pendingApprovals.clear();
      service.dispose();
    },
  };
}

export function createPreviewRuntime({ store, hosts, workspaces, daemons, daemonHub, previewDomain, getCentralOrigin, admit, logger } = {}) {
  const wsHub = new PreviewWsHub({ store, daemonHub, logger });
  const service = new PreviewService({ store, workspaces, daemons, daemonHub, wsHub, previewDomain, getCentralOrigin });
  const proxy = createPreviewProxy({ previewService: service, admit });
  const unsubs = [];
  if (typeof workspaces?.onEvent === 'function') {
    unsubs.push(workspaces.onEvent(ev => {
      if (!ev?.workspace_id) return;
      if (ev.type === 'removed') {
        service.revokeEnvironment(ev.workspace_id, ev.code ?? ev.type, { closeBridge: true });
      } else if (ev.type === 'connection' && ev.state === ChannelState.suspended) {
        service.revokeEnvironment(ev.workspace_id, ev.code ?? ev.type, { closeBridge: false });
      }
    }));
  }
  if (typeof hosts?.onEvent === 'function') {
    unsubs.push(hosts.onEvent(ev => {
      if (!ev?.host_id) return;
      if (ev.type === 'lost' || ev.type === 'generation' || ev.type === 'removed') {
        service.revokeHost(ev.host_id, ev.code ?? ev.type);
      }
    }));
  }
  return {
    wsHub, service, proxy,
    mount(webServer) {
      const d1 = wsHub.mount(webServer);
      const d2 = proxy.mount(webServer);
      return () => { d2?.(); d1?.(); };
    },
    dispose() {
      for (const fn of unsubs.splice(0)) { try { fn(); } catch { /* ignore */ } }
      service.dispose();
    },
  };
}

export function createRunLineage({ coordinator, workspaces, store, daemons, ctx, getSessionPersistence } = {}) {
  const lineage = new RunLineageStore({
    coordinator, workspaces, store,
    verifySessionOwner: createCentralSessionOwnerVerifier({ store, ctx, getSessionPersistence }),
  });
  lineage.journal?.start?.();
  const stopBackupScheduler = startBackupScheduler({ store, logger: ctx?.logger });
  const unhook = lineage.hookDaemons(daemons);
  const origDispose = lineage.dispose.bind(lineage);
  lineage.dispose = () => { stopBackupScheduler(); sharedScriptRunner.dispose(); unhook(); origDispose(); };
  return lineage;
}

/** Build a strictly sanitized control-plane summary snapshot (lightweight in-memory lineage; zero SQLite scan storm). */
export function buildStudioEventSnapshot({ principal, hosts, workspaces, coordinator, daemons, runLineage, prReactions, previews, autopilot, assistantTriage, assistantTasks, assistantMemory } = {}) {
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
    if (hasApproval) {
      pendingApprovalsCount += 1;
      pendingApprovals.push({
        run_id: run.run_id, environment_id: run.environment_id, session_id: run.session_id ?? '',
        ...(run.parent_session_id ? { parent_session_id: run.parent_session_id } : {}),
        ...(run.label ? { label: run.label } : {}),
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
        ...(run.label ? { label: run.label } : {}),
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

  const pendingDrafts = assistantMemory?.list ? (assistantMemory.list(principal, { include_archived: false, limit: 100 }) ?? []).filter(e => e && !e.confirmed && !e.archived).length : null;
  const assistant = { ...(assistantTriage?.getAttentionCounts?.(principal) ?? { urgent_triage: 0, action_triage: 0, open_triage: 0, sleeping_checkpoints: 0 }), ...(assistantTasks?.getActiveCounts ? assistantTasks.getActiveCounts(principal) : {}), ...(pendingDrafts !== null ? { pending_memory_drafts: pendingDrafts } : {}) };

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

/** Wire hosts, workspaces, coordinator (or daemon client fallback), prReactions, previews, and autopilot into an OwnerEventHub. */
export function wireOwnerEvents({ ctx, principal, store, router, hosts, workspaces, coordinator, runLineage, daemons, prReactions, previews, autopilot, assistantTriage, projects, workflowEngine, notifyRuntime, hub, logger, isDisposed = () => false }) {
  const unsubs = [];
  if (typeof ctx?.on === 'function') unsubs.push(ctx.on('agent-preset/selected', (sid, preset) => { if (!isDisposed()) hub.publish({ topic: 'assistant', action: 'session_preset_changed', resource_id: sid ?? null, detail: { session_id: sid ?? null, agent_preset: preset ?? null } }); }));
  if (store) sharedMissionTracker.bindStore(store);
  if (workspaces && router && store) unsubs.push(attachDirectTurnAutoCheck({ principal, workspaces, router, store, coordinator, daemons, hub, isDisposed }));
  if (assistantTriage) unsubs.push(attachTriageEventHook({ principal, assistantTriage, projects, workspaces, coordinator, runLineage, prReactions, autopilot, workflowEngine, hub, onUrgentTriage: item => notifyRuntime?.notifyUrgentTriage?.(item), logger, isDisposed }));
  if (typeof workflowEngine?.onEvent === 'function') {
    unsubs.push(workflowEngine.onEvent(ev => {
      if (!isDisposed()) hub.publish({ topic: 'workflow', action: ev?.type ?? 'updated', resource_id: ev?.workflow_run_id ?? null, detail: ev });
    }));
  }
  unsubs.push(sharedMissionTracker.onChange(ev => { if (!isDisposed()) hub.publish({ topic: 'mission', action: ev?.action ?? 'updated', resource_id: ev?.mission?.mission_id ?? null }); }));
  if (typeof autopilot?.onEvent === 'function') {
    unsubs.push(autopilot.onEvent(ev => {
      if (!isDisposed()) hub.publish({ topic: 'autopilot', action: ev?.type ?? 'updated', resource_id: ev?.ap_run_id ?? ev?.rule_id ?? ev?.verifier_env_id ?? null, detail: ev?.run ?? ev });
    }));
  }
  if (typeof previews?.onEvent === 'function') {
    unsubs.push(previews.onEvent(ev => {
      if (!isDisposed()) hub.publish({ topic: 'preview', action: ev?.type ?? 'updated', resource_id: ev?.preview_id ?? ev?.environment_id ?? null, detail: ev?.preview ?? ev });
    }));
  }
  if (typeof prReactions?.onEvent === 'function') {
    unsubs.push(prReactions.onEvent(ev => {
      if (!isDisposed()) hub.publish({ topic: 'pr', action: ev?.type ?? 'updated', resource_id: ev?.binding_id ?? null, detail: ev?.binding ?? ev });
    }));
    prReactions.start?.();
    unsubs.push(() => { prReactions.stop?.(); });
  }
  if (typeof hosts?.onEvent === 'function') {
    unsubs.push(hosts.onEvent(ev => {
      if (isDisposed()) return;
      const type = String(ev?.type ?? 'changed');
      if (type.startsWith('search-') || (type === 'lost' && ev?.code === 'channel-disconnected')) return;
      hub.publish({ topic: 'host', action: type, resource_id: ev?.host_id ?? null, detail: ev });
    }));
  }
  if (typeof workspaces?.onEvent === 'function') {
    unsubs.push(workspaces.onEvent(ev => {
      if (ev?.workspace_id && (ev.type === 'removed' || (ev.type === 'connection' && ev.state === ChannelState.suspended))) {
        sharedTerminalManager.closeWorkspace(ev.workspace_id); sharedScriptRunner.stopWorkspace(ev.workspace_id);
        if (ev.type === 'removed') { coordinator?.pruneWorkspace?.(ev.workspace_id); runLineage?.pruneWorkspace?.(ev.workspace_id); prReactions?.closeForEnvironment?.(ev.workspace_id, 'workspace-removed'); }
      }
      if (!isDisposed()) hub.publish({ topic: 'workspace', action: ev?.type ?? 'changed', resource_id: ev?.workspace_id ?? null, detail: ev });
    }));
  }
  const stepGate = createStepEventGate();
  const allowRunKind = (kind, runId) => stepGate.classify(kind, runId);
  const publishRunChange = (mode, payload) => {
    if (mode === 'coalesce' && typeof hub.publishCoalesced === 'function') hub.publishCoalesced(payload, 150);
    else hub.publish(payload);
  };
  if (typeof coordinator?.subscribeAll === 'function') {
    unsubs.push(coordinator.subscribeAll((change, view) => {
      if (isDisposed() || !change) return;
      const run = view ?? change.run;
      const runId = run?.run_id ?? change.run_id ?? change.environment_id ?? null;
      const mode = (!change.type || change.type === 'event') ? allowRunKind(change.kind, runId) : 'immediate';
      if (!mode) return;
      publishRunChange(mode, { topic: 'run', action: change.kind ?? 'updated', resource_id: runId, detail: run });
    }));
  } else if (daemons) {
    const hookedClients = new WeakSet();
    const clientUnsubs = new Map();
    const hookClient = (hostId, client) => {
      if (!client || typeof client.onEvent !== 'function' || hookedClients.has(client)) return;
      hookedClients.add(client);
      const prevUnsub = hostId ? clientUnsubs.get(hostId) : null;
      if (typeof prevUnsub === 'function') { try { prevUnsub(); } catch { /* ignore */ } }
      const unsub = client.onEvent(ev => {
        if (isDisposed()) return;
        const mode = allowRunKind(ev?.kind, ev?.run_id);
        if (!mode) return;
        queueMicrotask(() => {
          if (isDisposed()) return;
          let view;
          try { view = ev?.run_id ? coordinator?.get?.(principal, ev.run_id) : undefined; } catch { view = undefined; }
          publishRunChange(mode, { topic: 'run', action: ev.kind, resource_id: ev?.run_id ?? null, detail: view });
        });
      });
      if (typeof unsub === 'function') {
        if (hostId) {
          clientUnsubs.set(hostId, unsub);
          client.onClose?.(() => { if (clientUnsubs.get(hostId) === unsub) clientUnsubs.delete(hostId); });
        } else unsubs.push(unsub);
      }
    };
    for (const [hostId, client] of daemons.clients?.entries?.() ?? []) hookClient(hostId, client);
    if (typeof daemons.onClient === 'function') unsubs.push(daemons.onClient((hostId, client) => hookClient(hostId, client)));
    unsubs.push(() => {
      for (const fn of clientUnsubs.values()) { try { fn(); } catch { /* ignore */ } }
      clientUnsubs.clear();
    });
  }
  return () => { for (const fn of unsubs.splice(0)) { try { fn(); } catch { /* ignore */ } } };
}

/** Publish a change event after a mutating owner RPC succeeds (skips read-only attach; never throws). */
export function publishMutatingRpcEvent(hub, method, input, value) {
  if (!hub || typeof hub.publish !== 'function') return;
  const topic = MUTATING_RPC_TOPIC.get(String(method));
  if (!topic || (method === 'agent.control' && input?.command === 'attach')) return;
  const resourceId = value?.mission_id ?? value?.run_id ?? value?.run?.run_id ?? value?.ap_run_id ?? value?.rule_id ?? value?.verifier_env_id ?? value?.preview_id ?? value?.binding_id ?? value?.binding?.binding_id ?? value?.workspace_id ?? value?.host_id ?? value?.profile_id ?? value?.backup_id ?? value?.backup?.backup_id ?? value?.channel_id ?? value?.channel?.channel_id ?? value?.sub_id ?? value?.subscription?.sub_id ?? value?.project?.project_id ?? value?.entry?.memory_id ?? value?.item?.triage_id ?? value?.task?.task_id ?? value?.checkpoint?.checkpoint_id ?? value?.playbook?.playbook_id ?? value?.workflow?.workflow_run_id
    ?? input?.mission_id ?? input?.run_id ?? input?.ap_run_id ?? input?.rule_id ?? input?.preview_id ?? input?.binding_id ?? input?.workspace_id ?? input?.host_id ?? input?.profile_id ?? input?.backup_id ?? input?.channel_id ?? input?.sub_id ?? input?.project_id ?? input?.memory_id ?? input?.triage_id ?? input?.task_id ?? input?.checkpoint_id ?? input?.playbook_id ?? input?.workflow_run_id ?? null;
  try {
    hub.publish({
      topic,
      action: method === 'agent.control' ? String(input?.command ?? 'control') : String(method).split('.').at(-1),
      resource_id: resourceId,
      detail: topic === 'run' ? (value?.run ?? value) : topic === 'assistant' ? (value?.checkpoint ?? value?.item ?? value) : value,
    });
    if (method === 'inbox.settle' && Array.isArray(value?.settled_triage_ids) && value.settled_triage_ids.length > 0) {
      hub.publish({ topic: 'assistant', action: 'triage_settled', resource_id: value.settled_triage_ids[0] });
    }
  } catch (err) { console.warn('owner_events publish failed:', err?.message ?? err); }
}
