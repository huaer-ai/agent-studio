// Plugin wiring & Owner RPC handlers for DSH Single-Source-of-Truth Model Sync and first-class Code Agents (BYOS).
import { HostState, StudioError, fields, requireThat, text } from '../store.mjs';
import { REMOTE_PROVIDERS } from '../router/remote-adapter.mjs';
import { DshModelSyncService } from './dsh-model-sync.mjs';
import { CodeAgentsService } from './code-agents.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { SubscriptionPoolService } from './subscription-pool.mjs';
import { emptyHostSyncReport } from './plugin-helpers.mjs';

export const CODE_AGENT_RPC_METHODS = Object.freeze([
  'dsh.models.list',
  'dsh.models.sync_toggle',
  'dsh.models.upsert',
  'agents.catalog',
  'agent_auth.status',
  'agent_auth.login_start',
  'agent_auth.login_poll',
  'agent_auth.login_submit',
  'agent_auth.login_cancel',
  'agent_auth.logout',
  'agent_auth.adopt_cluster',
  'agent_auth.refresh_cluster',
  'agent_auth.pool.list',
  'agent_auth.pool.save_slot',
  'agent_auth.pool.activate',
  'agent_auth.pool.failover',
  'agent_auth.pool.remove_slot',
]);

export function createModelSyncAndCodeAgents({
  root, store, ctx, hosts, profiles, daemons, getCredentialProvider, syncBoundHosts, isDisposed = () => false,
}) {
  const emitStudioModelsUpdated = () => {
    if (isDisposed()) return;
    for (const provider of REMOTE_PROVIDERS) {
      try { ctx.emit?.('llm/models-updated', provider); } catch (err) { void err; }
    }
  };
  const syncAllOnlineHosts = () => {
    if (isDisposed()) return Promise.resolve();
    const onlineIds = hosts.list(store?.principal ?? hosts.store?.principal ?? ctx?.principal)
      .filter(h => h.state === HostState.ready && daemons?.getClient?.(h.host_id))
      .map(h => h.host_id);
    return onlineIds.length > 0 ? syncBoundHosts(onlineIds, { reconnect: false }) : Promise.resolve();
  };

  const dshModelSync = new DshModelSyncService({
    root,
    ctx,
    getCredentialProvider,
    logger: ctx.logger,
  });

  const subAuthHub = new SubscriptionAuthHub({
    store: store ?? hosts?.store,
    hosts,
    profiles,
    daemons,
    getCredentialProvider,
    logger: ctx.logger,
    onTokensChanged: () => {
      emitStudioModelsUpdated();
      void syncAllOnlineHosts().catch(err => console.warn('agent-studio: sub token host sync:', err?.message ?? err));
    },
  });

  const subPool = new SubscriptionPoolService({
    store: store ?? hosts?.store,
    subAuthHub,
    onPoolChanged: () => {
      emitStudioModelsUpdated();
      void syncAllOnlineHosts().catch(err => console.warn('agent-studio: sub pool host sync:', err?.message ?? err));
    },
  });
  subAuthHub.setPoolResolvers({
    activeSlotResolver: backend => subPool.getActiveSlotId(backend),
    slotListResolver: backend => subPool.listSlotIds(backend),
  });

  const codeAgents = new CodeAgentsService({
    hosts,
    profiles,
    daemons,
    dshModelSync,
    subAuthHub,
    subPool,
    ctx,
    onAuthChanged: (_backend, hostId) => {
      emitStudioModelsUpdated();
      if (hostId && !isDisposed()) {
        void syncBoundHosts([hostId], { reconnect: false }).catch(err => console.warn('agent-studio: auth host sync:', err?.message ?? err));
      }
    },
  });

  // Live bridge: whenever DSH native Settings -> Models or Credentials change, refresh and hot-sync all online hosts.
  let debounceTimer = null;
  let suppressEventSyncUntil = 0;
  const scheduleSync = () => {
    if (isDisposed() || Date.now() < suppressEventSyncUntil) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (isDisposed()) return;
      void dshModelSync.refresh()
        .then(() => {
          if (isDisposed()) return;
          emitStudioModelsUpdated();
          const onlineIds = hosts.list(hosts.store?.principal ?? ctx?.principal)
            .filter(h => h.state === HostState.ready && daemons?.getClient?.(h.host_id))
            .map(h => h.host_id);
          if (onlineIds.length > 0) return syncBoundHosts(onlineIds, { reconnect: false });
          return undefined;
        })
        .catch(err => ctx.logger?.warn?.('agent-studio: dsh model sync refresh failed: %s', err?.message ?? String(err)));
    }, 250);
    debounceTimer.unref?.();
  };

  const unsubs = [];
  const listen = (event, fn) => {
    if (typeof ctx.on === 'function') {
      const off = ctx.on(event, fn);
      if (typeof off === 'function') unsubs.push(off);
    }
  };
  listen('settings/document-updated', () => scheduleSync());
  listen('credentials/reference-updated', () => scheduleSync());
  listen('credentials/record-updated', () => scheduleSync());
  listen('llm/adapters-updated', () => scheduleSync());
  listen('llm/models-updated', provider => {
    if (typeof provider === 'string' && provider.startsWith('studio:')) return;
    scheduleSync();
  });

  // Initial warm refresh after boot so DSH models (e.g. local3091) are immediately visible to remote Code Agents.
  const initTimer = setTimeout(() => {
    if (!isDisposed()) void dshModelSync.refresh().then(() => emitStudioModelsUpdated()).catch(err => { void err; });
  }, 150);
  initTimer.unref?.();

  const dispose = () => {
    clearTimeout(initTimer);
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    subAuthHub.dispose();
    codeAgents.dispose();
    for (const off of unsubs) { try { off(); } catch (err) { void err; } }
  };

  dshModelSync.suppressNextEventSync = (ms = 600) => { suppressEventSyncUntil = Date.now() + ms; };
  dshModelSync.emitStudioModelsUpdated = emitStudioModelsUpdated;
  const augmentSyncPayload = async (hostId, payload) => {
    const subscriptionTokens = await subAuthHub.buildSyncSubscriptionTokens();
    return dshModelSync.augmentHostSyncPayload(payload, {
      extraLlmGatewayHosts: codeAgents.getManagedSubEgressHosts(hostId),
      extraEgressRules: codeAgents.getManagedSubEgressRules(hostId, payload?.content),
      subscriptionTokens,
    });
  };
  const ensureFreshSubscription = async (hostId, backend) => {
    if (!subAuthHub.hasClusterAuth(backend)) return null;
    const principal = store?.principal ?? hosts.store?.principal ?? ctx?.principal;
    const prevSlot = subPool.getActiveSlotId(backend);
    const activeSlot = await subPool.ensureHealthyActiveSlot(principal, backend) ?? prevSlot;
    subAuthHub.markUsed(backend, activeSlot);
    const before = subAuthHub.getMeta(backend, activeSlot)?.updated_at;
    const wasHydrated = subAuthHub.hydrated;
    await subAuthHub.ensureFreshProjection(backend, activeSlot);
    if (!wasHydrated || activeSlot !== prevSlot || subAuthHub.getMeta(backend, activeSlot)?.updated_at !== before) {
      await syncBoundHosts([hostId], { reconnect: false });
    }
    return { backend, slotId: activeSlot, recordRun: runId => subPool.recordRunSlot(runId, backend, activeSlot) };
  };
  const attachCoordinator = coordinator => {
    const principal = store?.principal ?? hosts.store?.principal ?? ctx?.principal;
    const triggerFailover = (runId, backend, errText) => {
      if (isDisposed() || !runId || !backend || !errText) return;
      void subPool.handleFailedRunEvent(principal, { runId, backend, errorText: errText })
        .catch(err => console.warn('agent-studio: auto 429 failover skipped:', err?.message ?? err));
    };
    if (typeof coordinator?.subscribeAll === 'function') {
      const off = coordinator.subscribeAll((change, view) => {
        if (isDisposed() || !change) return;
        const run = view ?? change.run;
        const detail = change.data ?? change.detail;
        const errText = detail?.error ?? detail?.message ?? detail?.text ?? run?.error ?? '';
        const isFail = (change.kind === 'run_state' && run?.state === 'failed')
          || ((change.kind === 'error' || change.kind === 'stderr') && Boolean(errText))
          || (change.kind === 'exited' && (run?.state === 'failed' || Boolean(errText)));
        if (isFail) triggerFailover(run?.run_id ?? change.run_id, run?.backend ?? change.backend, errText);
      });
      if (typeof off === 'function') unsubs.push(off);
      return;
    }
    // Production wiring fallback (P0-12): AgentRunCoordinator has no subscribeAll; watch DaemonClient events directly.
    if (!daemons) return;
    const hooked = new WeakSet();
    const clientUnsubs = new Map();
    const hookClient = (hostId, client) => {
      if (!client || typeof client.onEvent !== 'function' || hooked.has(client)) return;
      hooked.add(client);
      if (hostId && clientUnsubs.has(hostId)) {
        try { clientUnsubs.get(hostId)(); } catch (err) { console.warn('agent-studio: 429 prev unsub failed:', err?.message ?? err); }
        clientUnsubs.delete(hostId);
      }
      const off = client.onEvent(ev => {
        if (isDisposed() || !ev?.run_id) return;
        if (ev.kind !== 'error' && ev.kind !== 'stderr' && ev.kind !== 'exited') return;
        const errText = ev.data?.error ?? ev.data?.message ?? ev.data?.text ?? '';
        if (!errText) return;
        let run = null;
        try { run = coordinator?.get?.(principal, ev.run_id) ?? null; } catch { run = null; }
        if (run?.backend) triggerFailover(ev.run_id, run.backend, errText);
      });
      if (typeof off === 'function') {
        if (hostId) {
          clientUnsubs.set(hostId, off);
          client.onClose?.(() => { if (clientUnsubs.get(hostId) === off) { clientUnsubs.delete(hostId); off(); } });
        } else {
          unsubs.push(off);
        }
      }
    };
    for (const [hid, client] of daemons.clients?.entries?.() ?? []) hookClient(hid, client);
    if (typeof daemons.onClient === 'function') unsubs.push(daemons.onClient(hookClient));
    unsubs.push(() => {
      for (const fn of clientUnsubs.values()) { try { fn(); } catch (err) { console.warn('agent-studio: 429 unsub failed:', err?.message ?? err); } }
      clientUnsubs.clear();
    });
  };
  const onCredentialsMounted = () => {
    if (isDisposed()) return;
    void subAuthHub.hydrateAll().then(() => {
      if (!isDisposed() && subAuthHub.projections.size > 0) return syncAllOnlineHosts();
      return undefined;
    }).catch(err => console.warn('agent-studio: sub hydrate skipped:', err?.message ?? err));
  };
  return { dshModelSync, codeAgents, subAuthHub, subPool, augmentSyncPayload, ensureFreshSubscription, attachCoordinator, onCredentialsMounted, emitStudioModelsUpdated, dispose };
}

export async function dispatchCodeAgentRpc(method, input, principal, {
  hosts, daemons, dshModelSync, codeAgents, syncHosts, store,
}) {
  const syncOnlineHosts = async () => {
    const ids = hosts.list(principal)
      .filter(h => h.state === HostState.ready && daemons?.getClient?.(h.host_id))
      .map(h => h.host_id);
    if (ids.length === 0 || typeof syncHosts !== 'function') return emptyHostSyncReport();
    return syncHosts(ids, { reconnect: false, principal });
  };

  switch (method) {
    case 'dsh.models.list': {
      fields(input, ['refresh'], []);
      requireThat(dshModelSync !== undefined && dshModelSync !== null, 'dsh-model-sync-unavailable');
      const snap = input.refresh !== false ? await dshModelSync.refresh() : dshModelSync.getSnapshot();
      const allHosts = hosts.list(principal).filter(h => h.state === HostState.ready);
      const onlineHosts = allHosts.filter(h => Boolean(daemons?.getClient?.(h.host_id)));
      return { ...snap, total_hosts: allHosts.length, online_hosts: onlineHosts.length };
    }
    case 'dsh.models.sync_toggle': {
      fields(input, ['auto_sync', 'route', 'enabled', 'sync_now'], []);
      requireThat(dshModelSync !== undefined && dshModelSync !== null, 'dsh-model-sync-unavailable');
      if (input.auto_sync !== undefined || input.route !== undefined) {
        dshModelSync.setSyncPref({ auto_sync: input.auto_sync, route: input.route, enabled: input.enabled });
      }
      const snap = await dshModelSync.refresh();
      dshModelSync.emitStudioModelsUpdated?.();
      const host_sync = input.sync_now !== false ? await syncOnlineHosts() : emptyHostSyncReport();
      store?.audit?.(principal, 'dsh.models.sync_toggle', input.route ?? 'global', 'done', { auto_sync: snap.auto_sync });
      return { ...snap, host_sync };
    }
    case 'dsh.models.upsert': {
      fields(input, [
        'route', 'displayName', 'api', 'baseURL', 'apiKeyEnv', 'api_key',
        'models', 'reasoningEfforts', 'defaultContextWindow', 'defaultMaxTokens', 'sync_hosts',
      ], ['route', 'api', 'baseURL', 'models']);
      requireThat(dshModelSync !== undefined && dshModelSync !== null, 'dsh-model-sync-unavailable');
      dshModelSync.suppressNextEventSync?.(800);
      const saved = await dshModelSync.upsertProvider(input);
      dshModelSync.emitStudioModelsUpdated?.();
      const host_sync = input.sync_hosts !== false ? await syncOnlineHosts() : emptyHostSyncReport();
      store?.audit?.(principal, 'dsh.models.upsert', saved.route, 'done', { api: input.api, models: saved.models.length });
      return { ...saved, dsh_models: dshModelSync.getSnapshot(), host_sync };
    }
    case 'agents.catalog': {
      fields(input, ['host_id', 'probe_auth'], []);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      return codeAgents.buildCatalog(principal, {
        ...(input.host_id ? { host_id: text(input.host_id, 'host_id') } : {}),
        probe_auth: input.probe_auth === true,
      });
    }
    case 'agent_auth.status': {
      fields(input, ['host_id', 'backend', 'instance'], []);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      return codeAgents.probeStatus(principal, {
        ...(input.host_id ? { host_id: text(input.host_id, 'host_id') } : {}),
        ...(input.backend ? { backend: text(input.backend, 'backend', 32) } : {}),
        ...(input.instance ? { instance: text(input.instance, 'instance', 32) } : {}),
      });
    }
    case 'agent_auth.login_start': {
      fields(input, ['host_id', 'backend', 'instance', 'method'], ['host_id', 'backend']);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      const res = await codeAgents.startLogin(principal, {
        host_id: text(input.host_id, 'host_id'),
        backend: text(input.backend, 'backend', 32),
        ...(input.instance ? { instance: text(input.instance, 'instance', 32) } : {}),
        ...(input.method ? { method: text(input.method, 'method', 32) } : {}),
      });
      store?.audit?.(principal, 'agent_auth.login_start', `${input.host_id}:${input.backend}`, res.status, {});
      return res;
    }
    case 'agent_auth.login_poll': {
      fields(input, ['host_id', 'flow_id'], ['flow_id']);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      return codeAgents.pollLogin(principal, {
        ...(input.host_id ? { host_id: text(input.host_id, 'host_id') } : {}),
        flow_id: text(input.flow_id, 'flow_id', 64),
      });
    }
    case 'agent_auth.login_submit': {
      fields(input, ['host_id', 'flow_id', 'input'], ['host_id', 'flow_id', 'input']);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      return codeAgents.submitLogin(principal, {
        host_id: text(input.host_id, 'host_id'),
        flow_id: text(input.flow_id, 'flow_id', 64),
        input: String(input.input ?? ''),
      });
    }
    case 'agent_auth.login_cancel': {
      fields(input, ['host_id', 'flow_id'], ['flow_id']);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      return codeAgents.cancelLogin(principal, {
        ...(input.host_id ? { host_id: text(input.host_id, 'host_id') } : {}),
        flow_id: text(input.flow_id, 'flow_id', 64),
      });
    }
    case 'agent_auth.logout': {
      fields(input, ['host_id', 'backend', 'instance'], ['host_id', 'backend']);
      requireThat(codeAgents !== undefined && codeAgents !== null, 'code-agents-unavailable');
      const res = await codeAgents.logout(principal, {
        host_id: text(input.host_id, 'host_id'),
        backend: text(input.backend, 'backend', 32),
        ...(input.instance ? { instance: text(input.instance, 'instance', 32) } : {}),
      });
      store?.audit?.(principal, 'agent_auth.logout', `${input.host_id}:${input.backend}`, 'done', {});
      return res;
    }
    case 'agent_auth.adopt_cluster': {
      fields(input, ['host_id', 'backend', 'instance'], ['host_id', 'backend']);
      const hub = codeAgents?.subAuthHub;
      requireThat(hub !== undefined && hub !== null, 'sub-auth-hub-unavailable');
      const hostId = text(input.host_id, 'host_id');
      const backend = text(input.backend, 'backend', 32);
      const instance = input.instance ? text(input.instance, 'instance', 32) : 'default';
      const adopted = await hub.adoptFromHost(principal, hostId, backend, instance, { deleteManagedHostCopy: false });
      const host_sync = await syncOnlineHosts();
      await codeAgents.probeHostBackendAuth(principal, hostId, backend, instance).catch(err => { void err; });
      store?.audit?.(principal, 'agent_auth.adopt_cluster', `${hostId}:${backend}`, 'done', { source: adopted.source_kind });
      return { ...adopted, host_sync };
    }
    case 'agent_auth.refresh_cluster': {
      fields(input, ['backend', 'instance', 'force'], ['backend']);
      const hub = codeAgents?.subAuthHub;
      requireThat(hub !== undefined && hub !== null, 'sub-auth-hub-unavailable');
      const backend = text(input.backend, 'backend', 32);
      const instance = input.instance ? text(input.instance, 'instance', 32) : 'default';
      await hub.ensureFreshProjection(backend, instance, { force: input.force !== false });
      const host_sync = await syncOnlineHosts();
      store?.audit?.(principal, 'agent_auth.refresh_cluster', `${backend}:${instance}`, 'done', {});
      return { refreshed: true, backend, instance, meta: hub.getMeta(backend, instance), host_sync };
    }
    case 'agent_auth.pool.list': {
      fields(input, ['backend'], []);
      const pool = codeAgents?.subPool;
      requireThat(Boolean(pool), 'sub-pool-unavailable', 'subscription account pool is not mounted');
      return input.backend
        ? { pool: pool.describeBackend(text(input.backend, 'backend', 32)) }
        : { pools: pool.listAll() };
    }
    case 'agent_auth.pool.save_slot': {
      fields(input, ['backend', 'slot_id', 'label', 'host_id', 'source_instance', 'activate'], ['backend']);
      const pool = codeAgents?.subPool;
      requireThat(Boolean(pool), 'sub-pool-unavailable', 'subscription account pool is not mounted');
      const saved = await pool.saveSlot(principal, input);
      const host_sync = await syncOnlineHosts();
      return { ...saved, host_sync };
    }
    case 'agent_auth.pool.activate': {
      fields(input, ['backend', 'slot_id', 'clear_cooldown'], ['backend', 'slot_id']);
      const pool = codeAgents?.subPool;
      requireThat(Boolean(pool), 'sub-pool-unavailable', 'subscription account pool is not mounted');
      const res = await pool.activateSlot(principal, input);
      const host_sync = await syncOnlineHosts();
      return { ...res, host_sync };
    }
    case 'agent_auth.pool.failover': {
      fields(input, ['backend', 'slot_id', 'reason', 'cooldown_sec', 'clear_cooldown'], ['backend']);
      const pool = codeAgents?.subPool;
      requireThat(Boolean(pool), 'sub-pool-unavailable', 'subscription account pool is not mounted');
      const res = await pool.failoverOnRateLimit(principal, input);
      const host_sync = res?.failed_over ? await syncOnlineHosts() : emptyHostSyncReport();
      return { ...res, host_sync };
    }
    case 'agent_auth.pool.remove_slot': {
      fields(input, ['backend', 'slot_id'], ['backend', 'slot_id']);
      const pool = codeAgents?.subPool;
      requireThat(Boolean(pool), 'sub-pool-unavailable', 'subscription account pool is not mounted');
      const res = await pool.removeSlot(principal, input);
      const host_sync = await syncOnlineHosts();
      return { ...res, host_sync };
    }
    default:
      throw new StudioError('unknown-method');
  }
}
