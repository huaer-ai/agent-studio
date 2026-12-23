// Single Source of Truth bridge between DSH native Settings -> Models (`llm-pi-ai`, `llm-deepseek`, `ctx.credentials`)
// and Agent Studio remote hosts / Egress Gateway. Eliminates double configuration while preserving I1/I2/I10.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat, text } from '../store.mjs';
import { BACKEND_PROTOCOLS, MODEL_PROTOCOLS, canonical, credentialValue, digestOf } from '../profiles/schema.mjs';
import { mergeDirectEgressHosts } from './studio-ux-presets.mjs';
import { fingerprintSubscriptionTokens, mergeExplicitEgressRules } from './subscription-auth-parse.mjs';
import {
  CATALOG_DEFAULT_APIS, FORBIDDEN_API_KEY_ENV_RE, POSIX_REF_RE, SENSITIVE_HEADER_NAME_RE,
  SENSITIVE_HEADER_VALUE_RE, SYNC_PREFS_FILE, egressMatchForBaseURL, isPlainObj,
  isSyncableRouteName, isValidHttpUrl, normalizeEffortKeys, normalizeModelsList,
  normalizeProtocol, readByPath, syntheticRefForRoute,
} from './dsh-model-sync-helpers.mjs';

export class DshModelSyncService {
  constructor({ root, ctx, getCredentialProvider, logger } = {}) {
    this.root = root;
    this.ctx = ctx;
    this.getCredentialProvider = getCredentialProvider;
    this.logger = logger;
    this.prefsPath = root ? join(root, SYNC_PREFS_FILE) : null;
    this.prefs = this.#loadPrefs();
    this.cachedProviders = [];
    this.lastRefreshedAt = 0;
  }

  #loadPrefs() {
    const defaults = { auto_sync: true, disabled_routes: [] };
    if (!this.prefsPath || !existsSync(this.prefsPath)) return defaults;
    try {
      const parsed = JSON.parse(readFileSync(this.prefsPath, 'utf8'));
      return {
        auto_sync: parsed?.auto_sync !== false,
        disabled_routes: Array.isArray(parsed?.disabled_routes)
          ? [...new Set(parsed.disabled_routes.map(r => String(r ?? '').trim()).filter(Boolean))]
          : [],
      };
    } catch (err) {
      this.logger?.warn?.('agent-studio: failed to read %s: %s', SYNC_PREFS_FILE, err?.message ?? String(err));
      return defaults;
    }
  }

  #savePrefs() {
    if (!this.prefsPath) return;
    const tmp = `${this.prefsPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.prefs, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.prefsPath);
  }

  isRouteSyncEnabled(route) {
    return this.prefs.auto_sync && !this.prefs.disabled_routes.includes(route);
  }

  setSyncPref({ auto_sync, route, enabled } = {}) {
    if (auto_sync !== undefined) {
      requireThat(typeof auto_sync === 'boolean', 'invalid-input', 'auto_sync must be a boolean');
      this.prefs.auto_sync = auto_sync;
    }
    if (route !== undefined) {
      const clean = text(route, 'route', 64).trim();
      requireThat(typeof enabled === 'boolean', 'invalid-input', 'enabled must be a boolean');
      const set = new Set(this.prefs.disabled_routes);
      if (enabled) set.delete(clean);
      else set.add(clean);
      this.prefs.disabled_routes = [...set].sort();
    }
    this.#savePrefs();
    return this.getPrefs();
  }

  getPrefs() {
    return { auto_sync: this.prefs.auto_sync, disabled_routes: [...this.prefs.disabled_routes] };
  }

  #settingsService() {
    try { return this.ctx?.get?.('settings') ?? this.ctx?.settings; }
    catch (err) { void err; return undefined; }
  }

  #llmService() {
    try { return this.ctx?.get?.('llm') ?? this.ctx?.llm; }
    catch (err) { void err; return undefined; }
  }

  async #describeSettingsNs(ns) {
    const settings = this.#settingsService();
    if (!settings || typeof settings.describe !== 'function') return null;
    try {
      // Real DSH SettingsForms.describe() returns SettingsDescriptor[]; mocks may accept (ns) and return one descriptor.
      const res = settings.describe.length >= 1 ? await settings.describe(ns) : await settings.describe();
      if (Array.isArray(res)) return res.find(d => d?.ns === ns) ?? null;
      if (res && typeof res === 'object' && (!res.ns || res.ns === ns)) return res;
      const all = await settings.describe();
      return Array.isArray(all) ? (all.find(d => d?.ns === ns) ?? null) : null;
    } catch (err) { void err; return null; }
  }

  async #describeCredentialStatus(route, apiKeyEnv) {
    const creds = this.getCredentialProvider?.();
    if (!creds) return { configured: false, via: null };
    if (apiKeyEnv && POSIX_REF_RE.test(apiKeyEnv)) {
      try {
        const info = await creds.describe(apiKeyEnv);
        if (info?.configured) return { configured: true, via: 'ref', ref: apiKeyEnv };
      } catch (err) { void err; }
    }
    if (typeof creds.describeRecord === 'function' && /^[a-z0-9][a-z0-9-]*$/.test(route)) {
      try {
        const rec = await creds.describeRecord(`llm-pi-ai/${route}`);
        if (rec?.configured) return { configured: true, via: 'record', key: `llm-pi-ai/${route}` };
      } catch (err) { void err; }
    }
    return { configured: !apiKeyEnv, via: apiKeyEnv ? null : 'keyless' };
  }

  async #resolveDshSecretInMemory(entry) {
    const creds = this.getCredentialProvider?.();
    if (!creds) return '';
    if (entry.apiKeyEnv && POSIX_REF_RE.test(entry.apiKeyEnv)) {
      try {
        const hit = await creds.resolve(entry.apiKeyEnv);
        const val = typeof hit === 'string' ? hit : hit?.value;
        if (typeof val === 'string' && val.length > 0) return val;
      } catch (err) { void err; }
    }
    if (typeof creds.readRecord === 'function' && /^[a-z0-9][a-z0-9-]*$/.test(entry.route)) {
      try {
        const rec = await creds.readRecord(`llm-pi-ai/${entry.route}`);
        if (rec?.kind === 'api-key' && typeof rec.key === 'string' && rec.key.length > 0) return rec.key;
        const tok = rec?.kind === 'grant' ? (rec.payload?.accessToken ?? rec.payload?.access_token ?? rec.payload?.apiKey) : '';
        if (typeof tok === 'string' && tok.length > 0) return tok;
      } catch (err) { void err; }
    }
    return '';
  }

  /** Refresh live DSH native model providers from `ctx.llm` + `ctx.settings` + `ctx.credentials` (metadata only). */
  async refresh() {
    const llm = this.#llmService();
    const out = new Map();
    const nsCache = new Map();
    const loadNs = async ns => {
      if (!ns) return null;
      if (!nsCache.has(ns)) nsCache.set(ns, await this.#describeSettingsNs(ns));
      return nsCache.get(ns);
    };

    const liveProviders = typeof llm?.listProviders === 'function' ? (llm.listProviders() ?? []) : [];
    const liveIds = new Set(liveProviders.map(p => p?.id).filter(Boolean));
    const configurable = typeof llm?.listConfigurableProviders === 'function' ? (llm.listConfigurableProviders() ?? []) : [];

    const piDesc = await loadNs('llm-pi-ai');
    const piDict = isPlainObj(piDesc?.value?.providers) ? piDesc.value.providers : {};
    for (const [route, prof] of Object.entries(piDict)) {
      if (!isSyncableRouteName(route) || !isPlainObj(prof)) continue;
      out.set(route, { route, settingsNs: 'llm-pi-ai', settingsPath: ['providers', route], rawProfile: prof, active: liveIds.has(route) });
    }

    for (const entry of configurable) {
      const route = entry?.provider;
      if (!isSyncableRouteName(route)) continue;
      const isLive = liveIds.has(route);
      const nsDesc = entry.settingsNs ? await loadNs(entry.settingsNs) : null;
      const rawProfile = nsDesc ? readByPath(nsDesc.value, entry.settingsPath) : undefined;
      if (!isLive && !isPlainObj(rawProfile)) continue;
      if (out.has(route) && !isPlainObj(rawProfile)) continue;
      out.set(route, {
        route, displayName: entry.displayName, defaultBaseURL: entry.defaultBaseURL,
        settingsNs: entry.settingsNs || '', settingsPath: Array.isArray(entry.settingsPath) ? entry.settingsPath : [],
        rawProfile: isPlainObj(rawProfile) ? rawProfile : {}, active: isLive, error: entry.error,
      });
    }

    for (const p of liveProviders) {
      const route = p?.id;
      if (!isSyncableRouteName(route) || out.has(route)) continue;
      out.set(route, { route, displayName: p.name ?? route, settingsNs: '', settingsPath: [], rawProfile: {}, active: true });
    }

    const hydrated = [];
    for (const item of out.values()) {
      let liveModels = [];
      if (item.active && typeof llm?.listModels === 'function') {
        try { liveModels = await llm.listModels(item.route) ?? []; }
        catch (err) { void err; liveModels = []; }
      }
      const raw = item.rawProfile ?? {};
      const api = normalizeProtocol(raw.api, item.route);
      const baseURL = String(raw.baseURL ?? item.defaultBaseURL ?? CATALOG_DEFAULT_APIS[item.route]?.baseURL ?? '').trim();
      const apiKeyEnv = typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim()
        ? raw.apiKeyEnv.trim()
        : (item.route === 'deepseek-official' || item.route === 'deepseek' ? 'DEEPSEEK_API_KEY' : '');
      const models = normalizeModelsList(raw.models, liveModels);
      if (models.length === 0 && !item.active) continue;
      const cred = await this.#describeCredentialStatus(item.route, apiKeyEnv);
      const routable = isValidHttpUrl(baseURL) && models.length > 0;
      const efforts = normalizeEffortKeys(raw.reasoningEfforts);
      const plainHeaders = isPlainObj(raw.headers)
        ? Object.fromEntries(Object.entries(raw.headers).filter(([k, v]) => typeof v === 'string' && !SENSITIVE_HEADER_NAME_RE.test(k) && !SENSITIVE_HEADER_VALUE_RE.test(v)))
        : undefined;
      hydrated.push({
        route: item.route,
        displayName: String(raw.displayName ?? item.displayName ?? item.route),
        api, baseURL, apiKeyEnv,
        configured: cred.configured, auth_via: cred.via, active: item.active, routable,
        sync_enabled: routable && this.isRouteSyncEnabled(item.route),
        source_ns: item.settingsNs || 'dsh',
        models,
        reasoningEfforts: efforts.length > 0 ? efforts : ['low', 'medium', 'high'],
        ...(plainHeaders && Object.keys(plainHeaders).length > 0 ? { headers: plainHeaders } : {}),
        ...(item.error ? { error: item.error } : {}),
      });
    }

    this.cachedProviders = hydrated;
    this.lastRefreshedAt = Date.now();
    return this.getSnapshot();
  }

  getSnapshot() {
    const settings = this.#settingsService();
    return {
      auto_sync: this.prefs.auto_sync,
      disabled_routes: [...this.prefs.disabled_routes],
      dsh_settings_writable: Boolean(settings && typeof settings.mutate === 'function'),
      providers: this.cachedProviders.map(p => ({ ...p, sync_enabled: p.routable && this.isRouteSyncEnabled(p.route) })),
    };
  }

  getCachedProviders() {
    return this.cachedProviders.map(p => ({ ...p, sync_enabled: p.routable && this.isRouteSyncEnabled(p.route) }));
  }

  listSyncedModelsForBackend(backend) {
    const allowed = BACKEND_PROTOCOLS[backend] ?? [];
    if (allowed.length === 0) return [];
    const items = [];
    for (const p of this.cachedProviders) {
      if (!p.routable || !this.isRouteSyncEnabled(p.route) || !allowed.includes(p.api)) continue;
      for (const m of p.models) {
        items.push({
          id: `${p.route}/${m.id}`,
          name: `${p.displayName || p.route} · ${m.name || m.id}`,
          route: p.route, model_id: m.id, api: p.api, source: 'dsh', configured: p.configured,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          reasoningEfforts: m.reasoningEfforts?.length ? m.reasoningEfforts : p.reasoningEfforts,
        });
      }
    }
    return items;
  }

  /** Write/update a provider directly in DSH's native `llm-pi-ai` settings + `ctx.credentials` (Single Source of Truth). */
  async upsertProvider(input = {}) {
    const settings = this.#settingsService();
    requireThat(settings && typeof settings.describe === 'function' && typeof settings.mutate === 'function',
      'dsh-settings-unavailable', 'central dsh settings service is not mounted');
    const route = text(input.route, 'route', 64).trim();
    requireThat(isSyncableRouteName(route), 'invalid-input', `invalid provider route "${route}"`);
    const api = text(input.api, 'api', 64).trim();
    requireThat(MODEL_PROTOCOLS.includes(api), 'invalid-input', `unsupported protocol "${api}"`);
    const baseURL = text(input.baseURL, 'baseURL', 512).trim();
    requireThat(isValidHttpUrl(baseURL), 'invalid-input', 'baseURL must be a valid http(s) URL without embedded credentials');
    const models = normalizeModelsList(Array.isArray(input.models) ? input.models : []);
    requireThat(models.length > 0, 'missing-field', 'at least one model is required');

    const hasKey = typeof input.api_key === 'string' && input.api_key.trim().length > 0;
    let apiKeyEnv = typeof input.apiKeyEnv === 'string' ? input.apiKeyEnv.trim() : '';
    if (hasKey && !apiKeyEnv) apiKeyEnv = `${route.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
    if (apiKeyEnv) {
      requireThat(POSIX_REF_RE.test(apiKeyEnv) && !FORBIDDEN_API_KEY_ENV_RE.test(apiKeyEnv), 'invalid-credential-ref', 'apiKeyEnv must be a safe POSIX identifier like OPENAI_API_KEY');
    }
    if (hasKey) {
      const creds = this.getCredentialProvider?.();
      requireThat(creds !== undefined, 'credentials-unavailable', 'central dsh credential store is not mounted');
      await creds.set(apiKeyEnv, credentialValue(input.api_key.trim()));
    }

    const piDesc = await this.#describeSettingsNs('llm-pi-ai');
    requireThat(piDesc !== null && piDesc !== undefined, 'dsh-settings-unavailable', 'dsh llm-pi-ai settings namespace is not mounted');
    const efforts = normalizeEffortKeys(input.reasoningEfforts);
    const effortMap = efforts.length > 0 ? Object.fromEntries(efforts.map(k => [k, k === 'off' ? null : k])) : undefined;
    const profileObj = {
      api, baseURL,
      ...(input.displayName ? { displayName: text(input.displayName, 'displayName', 120).trim() } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(Number.isInteger(input.defaultContextWindow) && input.defaultContextWindow > 0 ? { defaultContextWindow: input.defaultContextWindow } : {}),
      ...(Number.isInteger(input.defaultMaxTokens) && input.defaultMaxTokens > 0 ? { defaultMaxTokens: input.defaultMaxTokens } : {}),
      models: models.map(m => ({
        id: m.id,
        ...(m.name && m.name !== m.id ? { name: m.name } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
        ...(m.reasoningEfforts?.length ? { reasoningEfforts: Object.fromEntries(m.reasoningEfforts.map(k => [k, k === 'off' ? null : k])) }
          : (effortMap ? { reasoningEfforts: effortMap } : {})),
      })),
    };
    await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', route], value: profileObj }], piDesc.revision);
    if (this.prefs.disabled_routes.includes(route)) this.setSyncPref({ route, enabled: true });
    await this.refresh();
    return { route, apiKeyEnv: apiKeyEnv || null, models: models.map(m => m.id), written_to_dsh: true };
  }

  /** Merge DSH-synced model routes + in-memory credentials + cluster subscription tokens into `daemon.sync_profile`. */
  async augmentHostSyncPayload(basePayload, { extraLlmGatewayHosts = [], extraEgressRules = [], subscriptionTokens = null } = {}) {
    if (this.lastRefreshedAt === 0) await this.refresh();
    const synced = this.cachedProviders.filter(p => p.routable && this.isRouteSyncEnabled(p.route));
    const subHosts = Array.isArray(extraLlmGatewayHosts) ? extraLlmGatewayHosts.filter(Boolean) : [];
    const extraRules = Array.isArray(extraEgressRules) ? extraEgressRules.filter(r => r && typeof r.match === 'string' && r.match.trim()) : [];
    const hasSubToksObj = subscriptionTokens !== null && typeof subscriptionTokens === 'object';
    const subTokFp = hasSubToksObj ? fingerprintSubscriptionTokens(subscriptionTokens) : '';
    if (synced.length === 0 && subHosts.length === 0 && extraRules.length === 0 && !hasSubToksObj) return basePayload;

    const content = structuredClone(basePayload?.content && isPlainObj(basePayload.content) ? basePayload.content : { backends: {} });
    if (!isPlainObj(content.backends)) content.backends = {};
    const providers = { ...(content.model_config?.providers ?? {}) };
    const bindings = { ...(content.model_config?.backend_bindings ?? {}) };
    const resolvedSecrets = { ...(basePayload?.resolved_secrets ?? {}) };
    const egressHosts = [...subHosts];
    const digestRoutes = [];
    let addedAny = subHosts.length > 0 || extraRules.length > 0 || hasSubToksObj;

    for (const p of synced) {
      if (Object.hasOwn(providers, p.route)) continue;
      const secretVal = await this.#resolveDshSecretInMemory(p);
      const wireRef = secretVal ? syntheticRefForRoute(p.route) : '';
      if (wireRef && secretVal) resolvedSecrets[wireRef] = secretVal;
      providers[p.route] = {
        api: p.api, baseURL: p.baseURL,
        ...(wireRef ? { apiKeyRef: wireRef } : {}),
        ...(p.displayName ? { displayName: p.displayName } : {}),
        ...(p.headers ? { headers: p.headers } : {}),
        models: p.models.map(m => ({
          id: m.id, ...(m.name ? { name: m.name } : {}),
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
          ...(m.reasoningEfforts?.length ? { reasoningEfforts: m.reasoningEfforts } : {}),
        })),
        ...(p.reasoningEfforts?.length ? { reasoningEfforts: p.reasoningEfforts } : {}),
      };
      const hostMatch = egressMatchForBaseURL(p.baseURL);
      if (hostMatch) egressHosts.push(hostMatch);
      digestRoutes.push({
        route: p.route, api: p.api, baseURL: p.baseURL, displayName: p.displayName ?? '',
        hasKey: Boolean(wireRef), headers: p.headers ?? null,
        reasoningEfforts: p.reasoningEfforts ?? [], models: p.models.map(m => m.id),
      });
      addedAny = true;
    }

    if (!addedAny) return basePayload;
    if (Object.keys(providers).length > 0 || Object.keys(bindings).length > 0) {
      content.model_config = { providers, ...(Object.keys(bindings).length > 0 ? { backend_bindings: bindings } : {}) };
    }
    if (egressHosts.length > 0) content.egress_rules = mergeDirectEgressHosts(content.egress_rules, egressHosts, 'llm_gateway');
    if (extraRules.length > 0) content.egress_rules = mergeExplicitEgressRules(content.egress_rules, extraRules);
    const mergedDigest = digestOf(canonical({
      base: basePayload?.digest ?? 'empty',
      dsh_routes: digestRoutes,
      egress_hosts: egressHosts,
      extra_rules: extraRules.map(r => `${r.match}|${r.action}|${r.upstream ?? ''}`),
      sub_tok_fp: subTokFp,
    }));
    return {
      profile_id: basePayload?.profile_id || 'dsh-synced',
      digest: mergedDigest,
      content,
      resolved_secrets: resolvedSecrets,
      ...(hasSubToksObj ? { subscription_tokens: subscriptionTokens } : {}),
    };
  }
}
