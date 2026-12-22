// Plugin wiring & Owner RPC handlers for DSH Single-Source-of-Truth Model Sync and first-class Code Agents (BYOS).
import { HostState, StudioError, fields, requireThat, text } from '../store.mjs';
import { REMOTE_PROVIDERS } from '../router/remote-adapter.mjs';
import { DshModelSyncService } from './dsh-model-sync.mjs';
import { CodeAgentsService } from './code-agents.mjs';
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
]);

export function createModelSyncAndCodeAgents({
  root, ctx, hosts, profiles, daemons, getCredentialProvider, syncBoundHosts, isDisposed,
}) {
  const emitStudioModelsUpdated = () => {
    if (isDisposed()) return;
    for (const provider of REMOTE_PROVIDERS) {
      try { ctx.emit?.('llm/models-updated', provider); } catch (err) { void err; }
    }
  };

  const dshModelSync = new DshModelSyncService({
    root,
    ctx,
    getCredentialProvider,
    logger: ctx.logger,
  });

  const codeAgents = new CodeAgentsService({
    hosts,
    profiles,
    daemons,
    dshModelSync,
    ctx,
    onAuthChanged: (_backend, hostId) => {
      emitStudioModelsUpdated();
      if (hostId && !isDisposed()) {
        void syncBoundHosts([hostId], { reconnect: false }).catch(err => { void err; });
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
    codeAgents.dispose();
    for (const off of unsubs) { try { off(); } catch (err) { void err; } }
  };

  dshModelSync.suppressNextEventSync = (ms = 600) => { suppressEventSyncUntil = Date.now() + ms; };
  dshModelSync.emitStudioModelsUpdated = emitStudioModelsUpdated;
  return { dshModelSync, codeAgents, emitStudioModelsUpdated, dispose };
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
    default:
      throw new StudioError('unknown-method');
  }
}
