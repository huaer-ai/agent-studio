// First-class Code Agent registry (T3 Code ProviderInstance model) + remote Subscription/OAuth Login (BYOS).
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { requireThat, text } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';
import { HARNESS_PRESETS } from '../profiles/harness-presets.mjs';
import {
  AUTH_BACKENDS, CODE_AGENT_SPECS, OPENCODE_BUILTIN_FREE_MODELS, ambientMarkerPaths,
  authDirForHost, authMarkerPaths, buildLoginCommand, extractBackendProxyDisplay,
  ingestLoginOutput, probeHostOpencodeModels, resolveBareHostBackendEnv, sanitizeInstance, shellQuote,
} from './code-agents-auth.mjs';
import { SUB_AUTH_BACKENDS, buildAgySandboxEgressRules } from './subscription-auth-parse.mjs';
export { CODE_AGENT_SPECS };

export class CodeAgentsService {
  static SPECS = CODE_AGENT_SPECS;

  constructor({ hosts, profiles, daemons, dshModelSync, subAuthHub, subPool, ctx, onAuthChanged = () => {} } = {}) {
    this.hosts = hosts; this.profiles = profiles; this.daemons = daemons;
    this.dshModelSync = dshModelSync; this.subAuthHub = subAuthHub ?? null; this.subPool = subPool ?? null; this.ctx = ctx;
    this.onAuthChanged = onAuthChanged;
    this.authCache = new Map(); this.opencodeModelsCache = new Map(); this.flows = new Map();
  }

  #cacheKey(hostId, backend, instance = 'default') { return `${hostId}:${backend}:${instance}`; }
  getCachedAuth(hostId, backend, instance = 'default') { return this.authCache.get(this.#cacheKey(hostId, backend, instance)) ?? null; }
  hasAnySubscriptionAuth(backend) {
    if (this.subAuthHub?.hasClusterAuth?.(backend)) return true;
    for (const [k, st] of this.authCache) if (k.includes(`:${backend}:`) && st?.authenticated === true) return true;
    return false;
  }

  getOpencodeBuiltinModels(hostIds, principal = null) {
    const ids = Array.isArray(hostIds) && hostIds.length > 0 ? hostIds : [...this.opencodeModelsCache.keys()];
    const merged = [], seen = new Set();
    for (const id of ids) for (const m of this.opencodeModelsCache.get(id) ?? []) if (m?.id && !seen.has(m.id)) { seen.add(m.id); merged.push(m); }
    if (merged.length > 0) return merged;
    const allHosts = principal && typeof this.hosts?.list === 'function' ? this.hosts.list(principal) : [];
    const scoped = Array.isArray(hostIds) && hostIds.length > 0 ? allHosts.filter(h => hostIds.includes(h.host_id)) : allHosts;
    return scoped.some(h => typeof h?.tools?.opencode === 'string' && h.tools.opencode.trim()) ? [...OPENCODE_BUILTIN_FREE_MODELS] : [];
  }

  async #probeOpencodeBuiltinModels(hostId, cliPath) {
    const parsed = await probeHostOpencodeModels(this.daemons?.getClient?.(hostId), cliPath);
    if (parsed.length > 0) this.opencodeModelsCache.set(hostId, parsed);
  }

  /** Return explicit `llm_gateway` upstream hosts needed for managed/cluster sandbox subscription proxies on `hostId` (I1). */
  getManagedSubEgressHosts(hostId) {
    const out = [];
    if (this.subAuthHub?.hasClusterAuth?.('claude-code') || this.getCachedAuth(hostId, 'claude-code')?.source === 'managed') out.push('api.anthropic.com');
    if (this.subAuthHub?.hasClusterAuth?.('codex') || this.getCachedAuth(hostId, 'codex')?.source === 'managed') out.push('chatgpt.com', 'api.openai.com');
    return out;
  }

  /** Return explicit Egress rules (direct or host upstream_proxy) for Antigravity short-lived sandbox tokens (I1). */
  getManagedSubEgressRules(_hostId, profileContent) {
    if (!this.subAuthHub?.hasClusterAuth?.('agy')) return [];
    return buildAgySandboxEgressRules(profileContent);
  }

  dispose() {
    for (const flow of this.flows.values()) {
      flow.unsub?.(); flow.unsub = null;
      if (flow.exec_id && (flow.status === 'starting' || flow.status === 'running' || flow.status === 'awaiting_browser')) {
        flow.status = 'cancelled';
        const client = this.daemons?.getClient?.(flow.host_id);
        if (client && !client.closed) {
          (typeof client.execKill === 'function' ? client.execKill(flow.exec_id, 1500) : client.call('exec.kill', { id: flow.exec_id, grace_ms: 1500 })).catch(err => { void err; });
        }
      }
    }
    this.flows.clear();
  }

  /** Return isolated env overrides for bare-host `subscription/<model>` runs without polluting host $HOME. */
  getBareHostAuthEnv(hostRow, backend, instance = 'default') {
    if (!hostRow || !AUTH_BACKENDS.includes(backend)) return null;
    const st = this.getCachedAuth(hostRow.host_id, backend, instance);
    if (!st || !st.authenticated || st.source !== 'managed') return null;
    const authDir = authDirForHost(hostRow, backend, instance);
    if (backend === 'claude-code') return { CLAUDE_CONFIG_DIR: authDir };
    if (backend === 'codex') return { CODEX_HOME: authDir };
    if (backend === 'opencode') return { XDG_DATA_HOME: authDir };
    return null;
  }

  async #probeFileExists(client, path) {
    try {
      const root = posix.dirname(path);
      const st = typeof client.fsLstat === 'function' ? await client.fsLstat(path, root, { root }) : await client.fsStat(path, { root });
      const info = st?.info ?? st;
      return Boolean(info && info.exists !== false && (info.type === 'file' || info.isFile === true));
    } catch (err) { void err; return false; }
  }

  #resolveHostHome(host) { const m = String(host?.managed_config_dir ?? '').match(/^(\/home\/[^/]+|\/root)\//); return m ? m[1] : ''; }

  async probeHostBackendAuth(principal, hostId, backend, instance = 'default') {
    const inst = sanitizeInstance(instance);
    requireThat(AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported auth backend: ${backend}`);
    const host = this.hosts.get(principal, hostId);
    const cliName = CODE_AGENT_SPECS.find(s => s.id === backend)?.cli_name ?? backend;
    const cliPath = typeof host.tools?.[cliName] === 'string' ? host.tools[cliName] : null;
    const client = this.daemons?.getClient?.(hostId);
    let authDir = '';
    try { authDir = authDirForHost(host, backend, inst); } catch (err) { void err; }
    if (!client || client.closed) {
      return this.getCachedAuth(hostId, backend, inst) ?? {
        host_id: hostId, backend, instance: inst, cli_installed: Boolean(cliPath), cli_path: cliPath,
        daemon_online: false, authenticated: false, source: 'none', sandbox_proxy_ready: false,
      };
    }

    let managedHit = false;
    if (authDir) for (const m of authMarkerPaths(authDir, backend)) if (await this.#probeFileExists(client, m)) { managedHit = true; break; }
    let ambientHit = false;
    if (!managedHit && cliPath) {
      const home = this.#resolveHostHome(host);
      if (home) for (const p of ambientMarkerPaths(home, backend)) if (await this.#probeFileExists(client, p)) { ambientHit = true; break; }
    }
    let info = client.sandboxInfo ?? null;
    if (!info && typeof client.info === 'function') {
      try { info = await client.info(); if (info) client.sandboxInfo = info; } catch (err) { void err; }
    }
    const clusterMeta = this.subAuthHub?.getMeta?.(backend, inst) ?? null;
    const agySandboxReady = Boolean(info?.agy_sandbox_token_support) && backend === 'agy';
    const sandboxProxyReady = (Boolean(info?.subscription_proxy_support) && (backend === 'claude-code' || backend === 'codex')) || agySandboxReady;
    const localSource = managedHit ? 'managed' : (ambientHit ? 'ambient' : 'none');
    const result = {
      host_id: hostId, backend, instance: inst, cli_installed: Boolean(cliPath), cli_path: cliPath,
      daemon_online: true, authenticated: Boolean(clusterMeta) || managedHit || ambientHit,
      source: clusterMeta ? 'cluster' : localSource, local_source: localSource,
      sandbox_proxy_ready: sandboxProxyReady, agy_sandbox_token_support: Boolean(info?.agy_sandbox_token_support),
      ...(clusterMeta ? { cluster_auth: clusterMeta } : {}), checked_at: new Date().toISOString(),
    };
    this.authCache.set(this.#cacheKey(hostId, backend, inst), result);
    return result;
  }

  async probeStatus(principal, { host_id, backend, instance = 'default' } = {}) {
    const inst = sanitizeInstance(instance);
    const targetHosts = host_id ? [this.hosts.get(principal, host_id)] : this.hosts.list(principal).filter(h => h.state === 'ready');
    const targetBackends = backend ? [backend] : ['claude-code', 'codex', 'agy'];
    const items = [];
    for (const h of targetHosts) {
      items.push(...await Promise.all(targetBackends.map(b => this.probeHostBackendAuth(principal, h.host_id, b, inst))));
    }
    return { items };
  }

  #publicFlow(flow) {
    return {
      flow_id: flow.flow_id, host_id: flow.host_id, host_name: flow.host_name, backend: flow.backend,
      instance: flow.instance, status: flow.status, auth_url: flow.auth_url, device_code: flow.device_code,
      instructions: flow.instructions, instructions_key: flow.instructions_key, needs_input: flow.needs_input,
      output_lines: flow.output_lines.slice(-10), error: flow.error, started_at: flow.started_at,
    };
  }

  async startLogin(principal, { host_id, backend, instance = 'default', method } = {}) {
    const inst = sanitizeInstance(instance);
    requireThat(AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported auth backend: ${backend}`);
    const host = this.hosts.get(principal, host_id);
    const client = this.daemons?.getClient?.(host_id);
    requireThat(Boolean(client && !client.closed), 'daemon-offline', `host ${host.name} daemon is offline`);
    const cliName = CODE_AGENT_SPECS.find(s => s.id === backend)?.cli_name ?? backend;
    const cliPath = typeof host.tools?.[cliName] === 'string' ? host.tools[cliName] : null;
    requireThat(Boolean(cliPath), 'cli-not-installed', `${cliName} CLI is not installed on host ${host.name}`);

    const authDir = authDirForHost(host, backend, inst);
    const spec = buildLoginCommand(backend, cliPath, authDir, method);
    let profileBackendEnv = null;
    try {
      const pid = this.profiles?.assigned?.(host_id);
      const prof = pid ? this.profiles?.get?.(principal, pid) : null;
      profileBackendEnv = resolveBareHostBackendEnv(prof?.content, backend);
    } catch (err) { void err; }
    const startEnv = profileBackendEnv ? { ...profileBackendEnv, ...spec.env } : spec.env;
    const flowId = `auth-${randomUUID().slice(0, 12)}`;
    const flow = {
      flow_id: flowId, principal, host_id, host_name: host.name, backend, instance: inst, exec_id: flowId,
      status: 'starting', auth_url: '', device_code: '', instructions: spec.instructions,
      instructions_key: spec.instructions_key ?? '', needs_input: false, output_lines: [],
      error: '', started_at: new Date().toISOString(), unsub: null,
    };
    this.flows.set(flowId, flow);
    if (this.flows.size > 32) {
      const oldestKey = this.flows.keys().next().value;
      if (oldestKey && oldestKey !== flowId) {
        const old = this.flows.get(oldestKey);
        old?.unsub?.();
        if (old?.exec_id && (old.status === 'starting' || old.status === 'running' || old.status === 'awaiting_browser')) {
          const oldClient = this.daemons?.getClient?.(old.host_id);
          if (oldClient && !oldClient.closed) {
            (typeof oldClient.execKill === 'function' ? oldClient.execKill(old.exec_id, 1500) : oldClient.call('exec.kill', { id: old.exec_id, grace_ms: 1500 })).catch(err => { void err; });
          }
        }
        this.flows.delete(oldestKey);
      }
    }

    flow.unsub = client.onNotification('exec.event', ev => {
      const evId = ev?.id ?? ev?.exec_id;
      if (!ev || evId !== flow.exec_id) return;
      if (ev.kind === 'stdout' || ev.kind === 'stderr') {
        const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
        const textOut = b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
        ingestLoginOutput(flow, textOut);
      } else if (ev.kind === 'exit' || ev.kind === 'exited') {
        flow.unsub?.(); flow.unsub = null;
        if (flow.status === 'cancelled') return;
        const code = ev.exit_code ?? ev.data?.exit_code ?? -1;
        if (code === 0) {
          flow.status = 'authorized'; flow.needs_input = false;
          const promote = (this.subAuthHub && SUB_AUTH_BACKENDS.includes(backend))
            ? this.subAuthHub.adoptFromHost(principal, host_id, backend, inst, { deleteManagedHostCopy: true }).catch(err => { void err; })
            : Promise.resolve();
          void promote.then(() => this.probeHostBackendAuth(principal, host_id, backend, inst))
            .then(() => this.onAuthChanged(backend, host_id)).catch(err => { void err; });
        } else {
          flow.status = 'failed';
          flow.error = flow.output_lines.at(-1) || `login exited with code ${String(code)}`;
        }
      }
    });

    const startParams = {
      id: flowId, argv: ['/bin/sh', '-c', spec.command], cwd: '/tmp', env: startEnv,
      ...(spec.pty ? { pty: true, cols: 2048, rows: 32 } : { stdin_pipe: true }),
    };
    try {
      if (typeof client.execStart === 'function') await client.execStart(startParams, { timeoutMs: 15000 });
      else await client.call('exec.start', startParams, { timeoutMs: 15000 });
      if (flow.status === 'starting') flow.status = 'running';
      await new Promise(resolve => { const t = setTimeout(resolve, 1200); t.unref?.(); });
      return this.#publicFlow(flow);
    } catch (err) {
      flow.unsub?.(); flow.unsub = null; flow.status = 'failed'; flow.error = err?.message ?? String(err);
      throw err;
    }
  }

  pollLogin(principal, { host_id, flow_id } = {}) {
    const id = typeof principal === 'string' && host_id === undefined && flow_id === undefined ? principal : flow_id;
    const flow = this.flows.get(text(id, 'flow_id', 64));
    requireThat(Boolean(flow), 'not-found', `auth flow ${id} not found`);
    if (flow_id !== undefined) {
      requireThat(flow.principal === principal, 'forbidden', 'auth flow belongs to another principal');
      if (host_id) requireThat(flow.host_id === host_id, 'invalid-input', 'flow_id does not belong to host_id');
    }
    return this.#publicFlow(flow);
  }

  async submitLogin(principal, { host_id, flow_id, input }) {
    const flow = this.flows.get(text(flow_id, 'flow_id', 64));
    requireThat(Boolean(flow), 'not-found', `auth flow ${flow_id} not found`);
    requireThat(flow.principal === principal, 'forbidden', 'auth flow belongs to another principal');
    requireThat(flow.host_id === host_id, 'invalid-input', 'flow_id does not belong to host_id');
    requireThat(Boolean(flow.exec_id), 'invalid-state', 'login process is not running');
    const client = this.daemons?.getClient?.(host_id);
    requireThat(Boolean(client && !client.closed), 'daemon-offline', 'host daemon is offline');
    const val = String(input ?? '');
    const payload = { id: flow.exec_id, data_b64: Buffer.from(val.endsWith('\n') ? val : `${val}\n`, 'utf8').toString('base64'), eof: false };
    if (typeof client.execStdin === 'function') await client.execStdin(payload);
    else await client.call('exec.stdin', payload);
    flow.needs_input = false;
    return this.#publicFlow(flow);
  }

  async cancelLogin(principal, { host_id, flow_id }) {
    const flow = this.flows.get(text(flow_id, 'flow_id', 64));
    if (!flow) return { cancelled: true };
    requireThat(flow.principal === principal, 'forbidden', 'auth flow belongs to another principal');
    if (host_id) requireThat(flow.host_id === host_id, 'invalid-input', 'flow_id does not belong to host_id');
    flow.status = 'cancelled'; flow.unsub?.(); flow.unsub = null;
    if (flow.exec_id) {
      const client = this.daemons?.getClient?.(flow.host_id);
      if (client && !client.closed) {
        try {
          if (typeof client.execKill === 'function') await client.execKill(flow.exec_id, 1500);
          else await client.call('exec.kill', { id: flow.exec_id, grace_ms: 1500 });
        } catch (err) { void err; }
      }
    }
    return this.#publicFlow(flow);
  }

  async logout(principal, { host_id, backend, instance = 'default' }) {
    const inst = sanitizeInstance(instance);
    requireThat(AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported auth backend: ${backend}`);
    if (this.subAuthHub?.hasClusterAuth?.(backend, inst)) await this.subAuthHub.revoke(backend, inst);
    const host = this.hosts.get(principal, host_id);
    const client = this.daemons?.getClient?.(host_id);
    requireThat(Boolean(client && !client.closed), 'daemon-offline', `host ${host.name} daemon is offline`);
    const authDir = authDirForHost(host, backend, inst);
    if (typeof client.fsRemove === 'function') {
      try { await client.fsRemove(authDir, true, { root: posix.dirname(authDir), timeoutMs: 10000 }); }
      catch (err) { if (!/ENOENT|not-found|no such file/i.test(String(err?.message ?? ''))) throw err; }
    } else {
      await client.call('exec.start', { id: `logout-${randomUUID().slice(0, 8)}`, argv: ['/bin/sh', '-c', `rm -rf ${shellQuote(authDir)}`], cwd: '/tmp' }, { timeoutMs: 10000 });
      await new Promise(r => { const t = setTimeout(r, 250); t.unref?.(); });
    }
    const status = await this.probeHostBackendAuth(principal, host_id, backend, inst);
    this.onAuthChanged(backend, host_id);
    return status;
  }

  /** Build the unified T3 Code-style Code Agents catalog across DSH native + remote Code Agents + M8 Harnesses. */
  async buildCatalog(principal, { host_id, probe_auth = false } = {}) {
    if (this.dshModelSync && this.dshModelSync.lastRefreshedAt === 0) await this.dshModelSync.refresh();
    const dshSnap = this.dshModelSync?.getSnapshot?.() ?? { auto_sync: true, providers: [], dsh_settings_writable: false };
    const allHosts = this.hosts.list(principal).filter(h => h.state !== 'removed');
    const scopedHosts = host_id ? allHosts.filter(h => h.host_id === host_id) : allHosts;
    for (const h of scopedHosts) {
      if (this.daemons?.getClient?.(h.host_id) && (probe_auth || !this.authCache.has(`${h.host_id}:agy:default`))) {
        const probeTasks = ['claude-code', 'codex', 'agy'].map(b =>
          this.probeHostBackendAuth(principal, h.host_id, b).catch(err => console.warn('code-agents: auth probe skipped:', err?.message ?? err)));
        if (typeof h.tools?.opencode === 'string' && (probe_auth || !this.opencodeModelsCache.has(h.host_id))) {
          const ocTask = this.#probeOpencodeBuiltinModels(h.host_id, h.tools.opencode)
            .catch(err => console.warn('code-agents: opencode builtin probe skipped:', err?.message ?? err));
          if (probe_auth) probeTasks.push(ocTask);
        }
        await Promise.all(probeTasks);
      }
    }

    const profileProviders = new Map(), harnesses = new Map(), hostProfiles = new Map();
    for (const h of scopedHosts) {
      const pid = this.profiles.assigned(h.host_id);
      if (!pid) continue;
      let prof;
      try { prof = this.profiles.get(principal, pid); } catch (err) { void err; continue; }
      if (prof?.content) hostProfiles.set(h.host_id, prof.content);
      for (const [route, spec] of Object.entries(prof?.content?.model_config?.providers ?? {})) {
        if (!profileProviders.has(route)) profileProviders.set(route, { route, ...spec });
      }
      for (const [hid, hspec] of Object.entries(prof?.content?.harnesses ?? {})) {
        if (!harnesses.has(hid)) harnesses.set(hid, { id: hid, ...hspec });
      }
    }

    const agents = [];
    for (const spec of CODE_AGENT_SPECS) {
      const models = [], seen = new Set();
      const pushModel = item => { const k = `${item.dsh_provider}:${item.id}`; if (!seen.has(k)) { seen.add(k); models.push(item); } };
      const clusterMeta = spec.supports_subscription ? (this.subAuthHub?.getMeta?.(spec.id) ?? null) : null;
      const clusterDead = Boolean(clusterMeta?.expired && (!clusterMeta.has_refresh || clusterMeta.last_refresh_error));
      const clusterUsable = Boolean(clusterMeta && !clusterDead);
      const tokenState = !clusterMeta ? 'none' : clusterDead ? 'expired' : clusterMeta.expired ? 'refreshable' : 'valid';
      const hostStatus = scopedHosts.map(h => {
        const cliPath = spec.cli_name ? (typeof h.tools?.[spec.cli_name] === 'string' ? h.tools[spec.cli_name] : null) : 'central';
        const auth = spec.supports_subscription ? this.getCachedAuth(h.host_id, spec.id) : null;
        const proxyHint = extractBackendProxyDisplay(hostProfiles.get(h.host_id), spec.id);
        const dcInfo = this.daemons?.getClient?.(h.host_id)?.sandboxInfo;
        const agySb = Boolean(auth?.agy_sandbox_token_support ?? dcInfo?.agy_sandbox_token_support);
        const sbReady = Boolean(auth?.sandbox_proxy_ready) || (spec.id === 'agy' && agySb);
        const subSrc = clusterMeta ? 'cluster' : (auth?.source ?? 'none');
        return {
          host_id: h.host_id, host_name: h.name, daemon_online: Boolean(this.daemons?.getClient?.(h.host_id)),
          cli_installed: spec.id === 'dsh' ? true : Boolean(cliPath), cli_path: cliPath,
          subscription_authenticated: Boolean(clusterUsable || auth?.authenticated), subscription_source: subSrc,
          ...(clusterMeta ? { token_expired: Boolean(clusterMeta.expired), token_state: tokenState } : {}),
          local_adoptable: Boolean(!clusterMeta && auth?.authenticated && (auth.local_source === 'ambient' || auth.local_source === 'managed' || auth.source === 'ambient' || auth.source === 'managed')),
          sandbox_proxy_ready: sbReady, agy_sandbox_token_support: agySb, ...(proxyHint ? { proxy_hint: proxyHint } : {}),
        };
      });
      const anySubscription = clusterUsable || hostStatus.some(hs => hs.subscription_authenticated);
      const anyCli = spec.id === 'dsh' || hostStatus.some(hs => hs.cli_installed);

      if (spec.id === 'dsh') {
        for (const p of dshSnap.providers) {
          for (const m of p.models) {
            pushModel({
              id: m.id, qualified_id: `${p.route}/${m.id}`, label: m.name || m.id, route: p.route,
              provider_label: p.displayName || p.route, dsh_provider: p.route, dsh_model: m.id,
              source: 'dsh', configured: p.configured,
              ...(Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
              reasoningEfforts: m.reasoningEfforts?.length ? m.reasoningEfforts : p.reasoningEfforts,
            });
          }
        }
      } else {
        if (spec.supports_subscription && anySubscription) {
          for (const sm of spec.subscription_models) {
            pushModel({
              id: `subscription/${sm.id}`, qualified_id: `subscription/${sm.id}`, label: sm.name, route: 'subscription',
              provider_label: spec.subscription_label, dsh_provider: spec.dsh_provider, dsh_model: `subscription/${sm.id}`,
              source: 'subscription', configured: true,
              ...(Number.isInteger(sm.contextWindow) && sm.contextWindow > 0 ? { contextWindow: sm.contextWindow } : {}),
              reasoningEfforts: sm.reasoningEfforts,
            });
          }
        }
        for (const p of dshSnap.providers) {
          if (!p.sync_enabled || !spec.protocols.includes(p.api)) continue;
          for (const m of p.models) {
            pushModel({
              id: `${p.route}/${m.id}`, qualified_id: `${p.route}/${m.id}`, label: m.name || m.id, route: p.route,
              provider_label: p.displayName || p.route, dsh_provider: spec.dsh_provider, dsh_model: `${p.route}/${m.id}`,
              source: 'dsh', configured: p.configured,
              ...(Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
              reasoningEfforts: m.reasoningEfforts?.length ? m.reasoningEfforts : p.reasoningEfforts,
            });
          }
        }
        for (const [route, p] of profileProviders) {
          if (!spec.protocols.includes(p.api)) continue;
          for (const rawM of (p.models ?? [])) {
            const mid = typeof rawM === 'string' ? rawM : rawM?.id;
            if (!mid) continue;
            pushModel({
              id: `${route}/${mid}`, qualified_id: `${route}/${mid}`, label: (typeof rawM === 'object' && rawM?.name) ? rawM.name : mid,
              route, provider_label: p.displayName || route, dsh_provider: spec.dsh_provider, dsh_model: `${route}/${mid}`,
              source: 'profile', configured: true,
              ...(rawM && typeof rawM === 'object' && Number.isInteger(rawM.contextWindow) && rawM.contextWindow > 0 ? { contextWindow: rawM.contextWindow } : {}),
              reasoningEfforts: Array.isArray(p.reasoningEfforts) && p.reasoningEfforts.length ? p.reasoningEfforts : ['low', 'medium', 'high'],
            });
          }
        }
        if (spec.id === 'opencode') {
          for (const bm of this.getOpencodeBuiltinModels(scopedHosts.map(h => h.host_id), principal)) {
            pushModel({
              id: bm.id, qualified_id: bm.id, label: bm.name || bm.id, route: 'opencode',
              provider_label: 'OpenCode Free', dsh_provider: spec.dsh_provider, dsh_model: bm.id,
              source: 'builtin', configured: true,
              ...(Number.isInteger(bm.contextWindow) && bm.contextWindow > 0 ? { contextWindow: bm.contextWindow } : {}),
              reasoningEfforts: bm.reasoningEfforts,
            });
          }
        }
      }
      const hasConfiguredModel = models.some(m => m.configured !== false);
      agents.push({
        id: spec.id, name: spec.name, name_en: spec.name_en, icon: spec.icon, dsh_provider: spec.dsh_provider,
        cli_name: spec.cli_name, protocols: spec.protocols, supports_subscription: spec.supports_subscription,
        headless_login_supported: spec.headless_login_supported === true,
        subscription_label: spec.subscription_label, subscription_label_en: spec.subscription_label_en,
        ...(clusterMeta ? { cluster_auth: clusterMeta, token_expired: Boolean(clusterMeta.expired), token_state: tokenState } : {}),
        ...(this.subPool && spec.supports_subscription ? { subscription_pool: this.subPool.describeBackend(spec.id) } : {}),
        cli_installed: anyCli, subscription_authenticated: anySubscription,
        ready: anyCli && (anySubscription || hasConfiguredModel), models, hosts: hostStatus,
      });
    }

    for (const [hid, hspec] of harnesses) {
      const preset = HARNESS_PRESETS[hid], exe = hspec.executable || preset?.executable || hid;
      const hostStatus = scopedHosts.map(h => ({
        host_id: h.host_id, host_name: h.name, daemon_online: Boolean(this.daemons?.getClient?.(h.host_id)),
        cli_installed: Boolean(h.tools?.[exe]), cli_path: typeof h.tools?.[exe] === 'string' ? h.tools[exe] : null,
        subscription_authenticated: false, subscription_source: 'none',
      }));
      const models = dshSnap.providers.filter(p => p.sync_enabled).flatMap(p => p.models.map(m => ({
        id: `${p.route}/${m.id}`, qualified_id: `${p.route}/${m.id}`, label: m.name || m.id, route: p.route,
        provider_label: p.displayName || p.route, dsh_provider: 'studio:harness', dsh_model: `${hid}::${p.route}/${m.id}`,
        source: 'dsh', configured: p.configured, reasoningEfforts: m.reasoningEfforts?.length ? m.reasoningEfforts : p.reasoningEfforts,
      })));
      if (models.length === 0) {
        models.push({
          id: 'default', qualified_id: 'default', label: 'Default', route: hid,
          provider_label: preset?.name || hid, dsh_provider: 'studio:harness', dsh_model: `${hid}::default`,
          source: 'builtin', configured: true, reasoningEfforts: [],
        });
      }
      agents.push({
        id: `harness:${hid}`, name: preset?.name || hid, name_en: preset?.name || hid, icon: '⚙', dsh_provider: 'studio:harness',
        cli_name: exe, protocols: BACKEND_PROTOCOLS.opencode, supports_subscription: false, subscription_label: null,
        cli_installed: hostStatus.some(hs => hs.cli_installed), subscription_authenticated: false,
        ready: hostStatus.some(hs => hs.cli_installed), models, hosts: hostStatus,
      });
    }
    return { dsh_models: dshSnap, agents };
  }
}
