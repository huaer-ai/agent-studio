// Wave Z1-B: Multi-Workspace Fleet Prompt Broadcast (1 Prompt -> 1..12 Workspaces Simultaneously).
// Persists broadcast metadata in SQLite `deployment` KV (`fleet_broadcasts:<principal>`), enforces
// Project host tags, sandbox backend checks, and atomic BudgetLedger holds (I12/Q16) with zero schema changes.
import { ChannelState, EnvironmentState, StudioError, fields, id, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { resolveBareHostBackendEnv } from './code-agents-auth.mjs';
import { assertSandboxBackendInstalled } from './sandbox-tools-probe.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { saveRunPromptDigest } from './collab-rpc.mjs';
import { hydrateWorktreeSharedCache } from './worktree-cache.mjs';
import { sharedScriptRunner, triggerWorktreeSetupHooks } from './workspace-scripts.mjs';

export const FLEET_BROADCAST_RPC_METHODS = Object.freeze([
  'fleet.broadcast.start',
  'fleet.broadcast.list',
  'fleet.broadcast.cancel',
]);

const BCAST_KV_PREFIX = 'fleet_broadcasts:';
const MAX_BROADCASTS = 20;
const MAX_TARGETS = 12;
const DISPATCH_CONCURRENCY = 4;
const TERMINAL_STATES = new Set(['completed', 'exited', 'failed', 'error', 'interrupted', 'cancelled']);

function bcastKvKey(principal) { return `${BCAST_KV_PREFIX}${principal}`; }

export function loadFleetBroadcasts(store, principal) {
  if (!store?.db || !principal) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(bcastKvKey(principal));
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_BROADCASTS) : [];
  } catch (err) {
    console.warn('agent-studio: loadFleetBroadcasts skipped:', err?.message ?? err);
    return [];
  }
}

function saveFleetBroadcasts(store, principal, list) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  const bounded = (Array.isArray(list) ? list : []).slice(0, MAX_BROADCASTS);
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(bcastKvKey(principal), JSON.stringify(bounded));
  return bounded;
}

function upsertBroadcast(store, principal, record) {
  const write = () => {
    const list = loadFleetBroadcasts(store, principal).filter(b => b?.broadcast_id !== record.broadcast_id);
    list.unshift(record);
    return saveFleetBroadcasts(store, principal, list);
  };
  return typeof store?.transaction === 'function' ? store.transaction(write) : write();
}

function enrichBroadcast(principal, bcast, { coordinator, runLineage, hosts } = {}) {
  const liveRaw = coordinator?.list?.(principal) ?? [];
  const liveDecorated = typeof runLineage?.decorateRuns === 'function' ? runLineage.decorateRuns(liveRaw) : liveRaw;
  const liveById = new Map(liveDecorated.filter(r => r?.run_id).map(r => [r.run_id, r]));
  let running = 0, completed = 0, failed = 0, cancelled = 0, approvals = 0, totalCostUsd = 0;

  const targets = (Array.isArray(bcast.targets) ? bcast.targets : []).map(t => {
    let run = t.run_id ? (liveById.get(t.run_id) ?? null) : null;
    if (!run && t.run_id && typeof runLineage?.journal?.getRun === 'function') {
      try { run = runLineage.journal.getRun(principal, t.run_id) ?? null; } catch (err) { void err; }
    }
    const rawState = t.spawn_error
      ? 'failed'
      : String(run?.state ?? t.state ?? (bcast.cancelled_at ? 'cancelled' : 'unknown')).toLowerCase();
    const pendingApprovalId = rawState === 'running' ? (run?.pending_approval_id ?? null) : null;
    const cost = Number(run?.usage_summary?.cost_usd ?? run?.cost_usd ?? 0) || 0;
    totalCostUsd += cost;
    if (pendingApprovalId) approvals += 1;
    if (rawState === 'running' || rawState === 'starting') running += 1;
    else if (rawState === 'completed' || rawState === 'exited') completed += 1;
    else if (rawState === 'interrupted' || rawState === 'cancelled') cancelled += 1;
    else failed += 1;

    const hostName = t.host_name || (t.host_id && hosts?.get ? (() => { try { return hosts.get(principal, t.host_id)?.name ?? ''; } catch { return ''; } })() : '');
    return {
      ...t,
      host_name: hostName,
      state: rawState,
      pending_approval_id: pendingApprovalId,
      pending_approval: pendingApprovalId ? (run?.pending_approval ?? null) : null,
      usage_summary: run?.usage_summary ?? null,
      diff_summary: run?.diff_summary ?? null,
      exit_code: run?.exit_code ?? null,
      error_code: run?.error_code ?? null,
      error: t.spawn_error ?? run?.error ?? null,
      started_at: run?.started_at ?? t.started_at ?? null,
      finished_at: run?.finished_at ?? null,
    };
  });

  const total = targets.length;
  const status = running > 0
    ? 'running'
    : (cancelled > 0 && completed === 0 && failed === 0 ? 'cancelled' : (failed > 0 ? 'partial_failed' : 'completed'));
  return {
    ...bcast,
    status,
    targets,
    summary: { total, running, completed, failed, cancelled, approvals, total_cost_usd: Number(totalCostUsd.toFixed(6)) },
  };
}

async function runBounded(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function startFleetBroadcast(principal, input, signal, deps) {
  const {
    store, workspaces, hosts, profiles, daemons, codeAgents, projects, dshModelSync,
    coordinator, runLineage, budgetLedger, router, ensureFreshSubscription,
  } = deps;
  fields(input ?? {}, ['op_id', 'prompt', 'workspace_ids', 'backend', 'model', 'reasoning_effort', 'label', 'isolate_worktree', 'base_ref'], ['prompt', 'workspace_ids', 'backend']);

  const opId = input.op_id ? text(input.op_id, 'op_id', 160).trim() : '';
  if (opId) {
    const existing = loadFleetBroadcasts(store, principal).find(b => b?.op_id === opId);
    if (existing) return { ...enrichBroadcast(principal, existing, { coordinator, runLineage, hosts }), idempotent_replay: true };
  }

  const prompt = text(input.prompt, 'prompt', 8000).trim();
  requireThat(prompt.length > 0, 'invalid-input', 'broadcast prompt cannot be empty');
  const backend = text(input.backend, 'backend', 64).trim();
  const requestedModel = input.model ? text(input.model, 'model', 160).trim() : '';
  const reasoningEffort = input.reasoning_effort ? text(input.reasoning_effort, 'reasoning_effort', 32).trim() : '';
  const label = input.label ? text(input.label, 'label', 120).trim() : prompt.split('\n')[0].slice(0, 72);
  const isolateWorktree = input.isolate_worktree === true;
  const baseRef = input.base_ref ? text(input.base_ref, 'base_ref', 120).trim() : '';
  requireThat(Array.isArray(input.workspace_ids) && input.workspace_ids.length >= 1 && input.workspace_ids.length <= MAX_TARGETS,
    'invalid-input', `workspace_ids must contain 1..${MAX_TARGETS} workspace IDs`);
  requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'), 'coordinator-unavailable', 'agent run coordinator is unavailable');

  const wsIds = [...new Set(input.workspace_ids.map(w => text(w, 'workspace_id', 128)))];
  const resolved = [];
  for (const wsId of wsIds) {
    const ws = workspaces.get(principal, wsId);
    requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
      'environment-unavailable', `workspace "${ws.name}" must be connected before broadcast`);
    projects?.assertWorkspaceHostAllowed?.(principal, wsId, { workspaces, hosts });
    if (ws.kind === 'sandbox' && ws.container_id && daemons) {
      const daemonClient = daemons.getClient?.(ws.host_id);
      await assertSandboxBackendInstalled({ daemonClient, containerId: ws.container_id, image: ws.image || ws.name, backend });
    }
    const hostRow = hosts?.get ? hosts.get(principal, ws.host_id) : null;
    resolved.push({ ws, hostRow });
  }

  const broadcastId = id('bcast');
  const holds = new Map();
  if (budgetLedger?.createExtensionPort) {
    const port = budgetLedger.createExtensionPort(principal);
    try {
      for (const { ws } of resolved) {
        const h = port.checkAndReserve({ environment_id: ws.workspace_id, source: 'fleet_broadcast', ref_id: `${broadcastId}:${ws.workspace_id}` });
        if (h) holds.set(ws.workspace_id, h);
      }
    } catch (err) {
      for (const h of holds.values()) h?.release?.();
      throw err;
    }
  }

  if (!requestedModel && dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
    await dshModelSync.refresh().catch(err => console.warn('fleet.broadcast dshModelSync refresh skipped:', err?.message ?? err));
  }

  const targets = await runBounded(resolved, DISPATCH_CONCURRENCY, async ({ ws, hostRow }) => {
    const hold = holds.get(ws.workspace_id) ?? null;
    let holdAttached = false;
    let targetWs = ws;
    let branch = null;
    try {
      if (isolateWorktree && typeof workspaces.create === 'function') {
        branch = `bcast/${broadcastId.slice(-6)}-${ws.workspace_id.slice(-4)}`;
        targetWs = await workspaces.create(principal, {
          host_id: ws.host_id,
          name: `${ws.name} · ${branch}`,
          kind: ws.kind,
          ...(ws.kind === 'sandbox' && ws.image ? { image: ws.image } : {}),
          worktree: { source_workspace_id: ws.workspace_id, branch, ...(baseRef ? { base_ref: baseRef } : {}) },
        }, { signal });
        await hydrateWorktreeSharedCache(principal, targetWs, { store, workspaces, router, daemons, signal });
        void triggerWorktreeSetupHooks(principal, targetWs, { store, workspaces, router, runner: deps.scriptRunner ?? sharedScriptRunner })
          .catch(err => console.warn('fleet.broadcast setup hook skipped:', err?.message ?? err));
      }

      const harness = resolveDispatchHarness(principal, { backend, environment_id: targetWs.workspace_id }, { workspaces, profiles, daemons });
      let modelPick = requestedModel;
      if (!modelPick && !harness && (profiles?.assignedForExecution || dshModelSync)) {
        try {
          const baseProf = targetWs.host_id ? profiles?.assignedForExecution?.(principal, targetWs.host_id)?.content : null;
          const prof = mergeDshModelsIntoProfile(baseProf, dshModelSync) ?? baseProf;
          modelPick = resolveDefaultBackendModel(prof, backend) || '';
        } catch (err) { void err; }
      }
      const dInfo = daemons?.getClient?.(targetWs.host_id)?.sandboxInfo ?? null;
      const envTarget = {
        kind: targetWs.kind ?? 'host',
        sandbox_subscription_proxy: Boolean(dInfo?.subscription_proxy_support),
        agy_sandbox_token_support: Boolean(dInfo?.agy_sandbox_token_support),
        subscriptionEnv: b => codeAgents?.getBareHostAuthEnv?.(hostRow, b),
        backendEnv: targetWs.kind === 'sandbox' ? undefined : (b => {
          try { return resolveBareHostBackendEnv(profiles?.assignedForExecution?.(principal, targetWs.host_id)?.content, b); }
          catch { return null; }
        }),
      };
      const { effectiveModel, dispatchEnv, isSubscription } = resolveSubscriptionModelDispatch(modelPick, backend, envTarget);
      const usesSubRoute = isSubscription || (['agy', 'claude-code', 'codex'].includes(backend) && (!effectiveModel || !String(effectiveModel).includes('/')));
      const subBinding = (!harness && usesSubRoute && typeof ensureFreshSubscription === 'function')
        ? await ensureFreshSubscription(targetWs.host_id, backend)
        : null;

      const sessionId = `bcast:${broadcastId}:${targetWs.workspace_id}`;
      const runOpId = `bcast:${broadcastId}:${ws.workspace_id}`;
      const meta = { label: `Broadcast: ${label.slice(0, 48)}` };
      const onRunRegistered = runId => {
        if (hold?.attachRun) { hold.attachRun(runId); holdAttached = true; }
        subBinding?.recordRun?.(runId);
        runLineage?.recordDispatched?.(principal, {
          run_id: runId, environment_id: targetWs.workspace_id, session_id: sessionId, backend, model: effectiveModel, state: RunState.running, last_seq: 0,
        }, meta);
      };
      const doDispatch = () => coordinator.dispatchAgentRun(principal, {
        op_id: runOpId, environment_id: targetWs.workspace_id, session_id: sessionId, backend,
        ...(harness ? { harness } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(dispatchEnv ? { env: dispatchEnv } : {}),
        onRunRegistered,
        prompt,
      });
      const run = runLineage?.withDispatchMeta ? await runLineage.withDispatchMeta(meta, doDispatch) : await doDispatch();
      const runId = run?.run_id ?? run?.id ?? null;
      if (runId && !holdAttached && hold?.attachRun) { hold.attachRun(runId); holdAttached = true; }
      if (runId) {
        subBinding?.recordRun?.(runId);
        saveRunPromptDigest(store ?? runLineage?.store, principal, runId, prompt);
        runLineage?.recordDispatched?.(principal, run, meta);
      }
      return {
        workspace_id: ws.workspace_id, workspace_name: ws.name, host_id: ws.host_id, host_name: hostRow?.name ?? '',
        target_workspace_id: targetWs.workspace_id, branch, run_id: runId, session_id: sessionId,
        state: run?.state ?? RunState.running, spawn_error: null, started_at: new Date().toISOString(),
      };
    } catch (err) {
      if (!holdAttached) hold?.release?.();
      return {
        workspace_id: ws.workspace_id, workspace_name: ws.name, host_id: ws.host_id, host_name: hostRow?.name ?? '',
        target_workspace_id: targetWs?.workspace_id ?? ws.workspace_id, branch, run_id: null, session_id: null,
        state: 'failed', spawn_error: err?.message ?? String(err), started_at: new Date().toISOString(),
      };
    }
  });

  const record = {
    broadcast_id: broadcastId,
    ...(opId ? { op_id: opId } : {}),
    label, prompt: prompt.slice(0, 2000), backend, model: requestedModel,
    isolate_worktree: isolateWorktree,
    created_at: new Date().toISOString(),
    cancelled_at: null,
    targets,
  };
  upsertBroadcast(store, principal, record);
  store?.audit?.(principal, 'fleet.broadcast.start', broadcastId, 'started', {
    backend, targets: targets.length, isolate_worktree: isolateWorktree,
    dispatched: targets.filter(t => t.run_id).length, failed: targets.filter(t => t.spawn_error).length,
  });
  return { ...enrichBroadcast(principal, record, { coordinator, runLineage, hosts }), idempotent_replay: false };
}

export async function dispatchFleetBroadcastRpc(method, input, signal, principal, deps = {}) {
  const { store, coordinator, runLineage, hosts } = deps;
  if (method === 'fleet.broadcast.start') return startFleetBroadcast(principal, input, signal, deps);
  if (method === 'fleet.broadcast.list') {
    fields(input ?? {}, ['limit']);
    const limit = input?.limit === undefined ? 10 : Math.max(1, Math.min(MAX_BROADCASTS, Math.round(Number(input.limit) || 10)));
    const list = loadFleetBroadcasts(store, principal).slice(0, limit);
    return { broadcasts: list.map(b => enrichBroadcast(principal, b, { coordinator, runLineage, hosts })) };
  }
  if (method === 'fleet.broadcast.cancel') {
    fields(input ?? {}, ['broadcast_id'], ['broadcast_id']);
    const broadcastId = text(input.broadcast_id, 'broadcast_id', 128);
    const list = loadFleetBroadcasts(store, principal);
    const hit = list.find(b => b?.broadcast_id === broadcastId);
    requireThat(Boolean(hit), 'not-found', `broadcast "${broadcastId}" not found`);
    const cancelledRunIds = [];
    for (const t of hit.targets ?? []) {
      if (!t.run_id) continue;
      const live = coordinator?.list?.(principal)?.find(r => r?.run_id === t.run_id);
      if (live && TERMINAL_STATES.has(String(live.state ?? '').toLowerCase())) continue;
      try {
        await coordinator?.controlAgentRun?.(principal, {
          run_id: t.run_id, command: 'interrupt', op_id: `bcast-cancel:${broadcastId}:${t.run_id}`,
        });
        cancelledRunIds.push(t.run_id);
      } catch (err) {
        console.warn('fleet.broadcast cancel target skipped:', err?.message ?? err);
      }
    }
    hit.cancelled_at = new Date().toISOString();
    upsertBroadcast(store, principal, hit);
    store?.audit?.(principal, 'fleet.broadcast.cancel', broadcastId, 'cancelled', { cancelled_runs: cancelledRunIds.length });
    return { broadcast_id: broadcastId, cancelled_run_ids: cancelledRunIds };
  }
  throw new StudioError('unknown-method', `unknown fleet broadcast method: ${method}`);
}
