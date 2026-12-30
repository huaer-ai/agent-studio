// v1.0/v1.1 Visual Configuration Studio, Live Provider Probe & T3-Style Session Cockpit RPCs.
// Zero plaintext secrets in SQLite (I1, I2); strict SSRF guards on provider probing; zero kernel edits.
import { HostState, StudioError, fields, requireThat, text } from '../store.mjs';
import {
  BACKENDS, BACKEND_PROTOCOLS, MODEL_PROTOCOLS, credentialRef, credentialValue, normalizeContent,
} from '../profiles/profile-service.mjs';
import { assertSafeCentralUrl } from '../profiles/host-guard.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { HARNESS_PRESETS, toWireHarnessSpec } from '../profiles/harness-presets.mjs';
import { emptyHostSyncReport } from './plugin-helpers.mjs';
import {
  DEV_ESSENTIAL_EGRESS_HOSTS, PROVIDER_PRESETS, extractPublicEgressDomain,
  isLoopbackOrMetadataHost, isPrivateIpLiteral, mergeDirectEgressHosts,
  resolveDshTestSecret, resolveSecretString,
} from './studio-ux-presets.mjs';
import { egressMatchForBaseURL } from './dsh-model-sync-helpers.mjs';
import {
  handleHostDiagnose, handleSessionCockpitStatus, handleSessionPolicySet,
} from './studio-ux-cockpit-rpc.mjs';
import { CODE_AGENT_RPC_METHODS, dispatchCodeAgentRpc } from './code-agents-wire.mjs';
import { handoffToWorktree } from './worktree-handoff.mjs';
import {
  adoptRaceCandidate, cleanupParallelRace, getRaceCandidateDiff, listParallelRaces, startParallelRace,
} from './parallel-race.mjs';
import { buildAttentionInboxEnriched, settleInboxItems } from './attention-inbox.mjs';
import {
  getWorkspaceIssue, handleLinkWorkspaceIssue, listWorkspaceIssues, startIssueWorktree,
} from './issue-tracker.mjs';
import {
  listLibraryItems, removeLibraryItem, saveLibraryItem, syncLibraryToWorkspace,
} from './skills-templates.mjs';
import { listSessionPromptQueue, mutateSessionPromptQueue } from './prompt-queue.mjs';
import { buildUsageAnalytics, readUsageBudget, saveUsageBudget } from './usage-analytics.mjs';
import { TERMINAL_RPC_METHODS, dispatchTerminalRpc } from './workspace-terminal.mjs';
import { GIT_PR_EXT_RPC_METHODS, dispatchGitPrExtRpc } from './pr-threads.mjs';
import { FLEET_OPS_RPC_METHODS, dispatchFleetOpsRpc } from './fleet-ops.mjs';
import { SESSION_SEARCH_RPC_METHODS, dispatchSessionSearchRpc } from './session-search.mjs';
import { COLLAB_RPC_METHODS, dispatchCollabRpc } from './collab-rpc.mjs';
export { DEV_ESSENTIAL_EGRESS_HOSTS, PROVIDER_PRESETS };

export const STUDIO_UX_RPC_METHODS = new Set([
  'profile.presets',
  'profile.quick_setup',
  'profile.test_provider',
  'session.cockpit.status',
  'session.policy.set',
  'host.diagnose',
  'worktree.handoff',
  'race.start',
  'race.list',
  'race.diff',
  'race.adopt',
  'race.cleanup',
  'inbox.summary',
  'inbox.settle',
  'issues.list',
  'issues.get',
  'issues.link',
  'issues.start_worktree',
  'skills.list',
  'skills.save',
  'skills.remove',
  'skills.sync_workspace',
  'queue.list',
  'queue.mutate',
  'usage.analytics',
  'usage.budget.get',
  'usage.budget.set',
  ...CODE_AGENT_RPC_METHODS,
  ...TERMINAL_RPC_METHODS,
  ...GIT_PR_EXT_RPC_METHODS,
  ...FLEET_OPS_RPC_METHODS,
  ...SESSION_SEARCH_RPC_METHODS,
  ...COLLAB_RPC_METHODS,
]);
const COLLAB_METHOD_SET = new Set(COLLAB_RPC_METHODS);
const CODE_AGENT_METHOD_SET = new Set(CODE_AGENT_RPC_METHODS);
const TERMINAL_METHOD_SET = new Set(TERMINAL_RPC_METHODS);
const GIT_PR_EXT_METHOD_SET = new Set(GIT_PR_EXT_RPC_METHODS);
const FLEET_OPS_METHOD_SET = new Set(FLEET_OPS_RPC_METHODS);
const SESSION_SEARCH_METHOD_SET = new Set(SESSION_SEARCH_RPC_METHODS);

export const isStudioUxRpc = method => STUDIO_UX_RPC_METHODS.has(method);

async function handleTestProvider(principal, input, signal, { profiles, getCredentialProvider, fetchImpl = globalThis.fetch }) {
  fields(input, ['profile_id', 'route', 'api', 'baseURL', 'apiKeyRef', 'api_key', 'dsh_api_key_env', 'allow_private_gateway'], []);
  let api = input.api;
  let baseURL = input.baseURL;
  let keyRef = input.apiKeyRef;
  if (input.profile_id !== undefined && input.route !== undefined) {
    const prof = profiles.get(principal, text(input.profile_id, 'profile_id'));
    const spec = prof.content?.model_config?.providers?.[text(input.route, 'route', 128)];
    requireThat(Boolean(spec), 'unknown-model-provider', `provider "${input.route}" not found in profile`);
    api = api ?? spec.api;
    baseURL = baseURL ?? spec.baseURL;
    keyRef = keyRef ?? spec.apiKeyRef;
  }
  requireThat(typeof api === 'string' && MODEL_PROTOCOLS.includes(api), 'invalid-input', 'unsupported model protocol');
  requireThat(typeof baseURL === 'string' && baseURL.trim().length > 0, 'missing-field', 'baseURL');
  let parsed;
  try { parsed = new URL(baseURL.trim()); }
  catch { throw new StudioError('invalid-input', 'baseURL must be a valid HTTP(S) URL'); }
  requireThat(parsed.protocol === 'https:' || parsed.protocol === 'http:', 'invalid-input', 'baseURL must use https or http');
  requireThat(!parsed.username && !parsed.password, 'secret-in-plain-value', 'baseURL must not embed credentials');
  requireThat(!isLoopbackOrMetadataHost(parsed.hostname), 'egress-ssrf-blocked', 'probing loopback or cloud metadata endpoints from central dsh is forbidden');
  if (input.allow_private_gateway !== true) {
    requireThat(parsed.protocol === 'https:' && !isPrivateIpLiteral(parsed.hostname), 'egress-ssrf-blocked', 'public provider probe requires HTTPS and non-private host (enable allow_private_gateway for trusted LAN gateways)');
  }
  await assertSafeCentralUrl(parsed.href, {
    allowPrivate: input.allow_private_gateway === true,
    allowHttp: input.allow_private_gateway === true,
    skipDns: fetchImpl !== globalThis.fetch,
    code: 'egress-ssrf-blocked',
  });
  requireThat(!/^https?:\/\/models\.example\.com(?:\/|$)/i.test(parsed.href), 'invalid-input', 'replace sample endpoint models.example.com with a real provider URL');

  let secret = '';
  let credentialConfigured = false;
  if (typeof input.api_key === 'string' && input.api_key.trim().length > 0) {
    secret = credentialValue(input.api_key.trim());
    credentialConfigured = true;
  } else if (keyRef) {
    const cleanRef = credentialRef(keyRef);
    secret = await resolveSecretString(getCredentialProvider, cleanRef);
    credentialConfigured = secret.length > 0;
  } else if (input.dsh_api_key_env || input.route) {
    const dshEnv = input.dsh_api_key_env ? text(input.dsh_api_key_env, 'dsh_api_key_env', 128).trim() : '';
    const dshRoute = input.route ? text(input.route, 'route', 128).trim() : '';
    if (dshEnv) requireThat(/^[A-Z][A-Z0-9_]{1,127}$/.test(dshEnv), 'invalid-credential-ref', 'dsh_api_key_env must be a valid POSIX env var');
    secret = await resolveDshTestSecret(getCredentialProvider, dshEnv, dshRoute);
    credentialConfigured = secret.length > 0;
  }

  const trimmedBase = parsed.href.replace(/\/+$/, '');
  const probeUrl = api === 'anthropic-messages' && !trimmedBase.endsWith('/v1')
    ? `${trimmedBase}/v1/models`
    : `${trimmedBase}/models`;
  const headers = { accept: 'application/json' };
  if (secret) {
    if (api === 'anthropic-messages') {
      headers['x-api-key'] = secret;
      headers['anthropic-version'] = '2023-06-01';
    } else if (api === 'google-generative-ai') {
      headers['x-goog-api-key'] = secret;
    } else {
      headers.authorization = `Bearer ${secret}`;
    }
  }

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), 8000);
  timer.unref?.();
  const t0 = Date.now();
  try {
    const res = await pinnedCentralFetch(probeUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: ctrl.signal,
      timeoutMs: 8000,
      maxBytes: 256 * 1024,
      allowPrivate: input.allow_private_gateway === true,
      allowHttp: input.allow_private_gateway === true,
      code: 'egress-ssrf-blocked',
      fetchImpl,
    });
    const latency_ms = Date.now() - t0;
    const rawText = await res.text();
    let discovered = [];
    try {
      const body = JSON.parse(rawText);
      const arr = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
      discovered = arr
        .map(m => (typeof m === 'string' ? m : (m?.id ?? m?.name ?? '')))
        .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 200)
        .map(id => id.replace(/^models\//, ''))
        .slice(0, 60);
    } catch (parseErr) {
      void parseErr;
    }
    return {
      ok: res.ok,
      status: res.status,
      latency_ms,
      credential_configured: credentialConfigured,
      discovered_models: [...new Set(discovered)],
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latency_ms: Date.now() - t0,
      credential_configured: credentialConfigured,
      discovered_models: [],
      error: err?.name === 'AbortError' ? 'timeout (8s)' : String(err?.message ?? 'connection failed').slice(0, 200),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

async function handleQuickSetup(principal, input, { hosts, profiles, getCredentialProvider, syncHosts, store }) {
  fields(input, [
    'profile_id', 'profile_name', 'preset_id', 'route', 'display_name', 'api', 'baseURL',
    'apiKeyRef', 'api_key', 'models', 'default_model', 'reasoning_effort', 'backends',
    'harnesses', 'auto_egress', 'allow_private_gateway', 'dev_egress', 'git_hosts', 'git_token',
    'sandbox_image', 'bind_mode', 'bind_host_ids',
  ], []);

  const preset = input.preset_id ? PROVIDER_PRESETS[text(input.preset_id, 'preset_id', 64)] : null;
  if (input.preset_id) requireThat(Boolean(preset), 'invalid-input', `unknown provider preset: ${input.preset_id}`);

  const route = text(input.route ?? preset?.route ?? 'primary', 'route', 64);
  const api = text(input.api ?? preset?.api ?? 'openai-completions', 'api', 64);
  requireThat(MODEL_PROTOCOLS.includes(api), 'invalid-profile', `unsupported model api: ${api}`);
  const baseURL = text(input.baseURL ?? preset?.baseURL ?? '', 'baseURL', 512).trim();
  requireThat(baseURL.length > 0, 'missing-field', 'baseURL');
  const hasApiKey = typeof input.api_key === 'string' && input.api_key.trim().length > 0;
  const rawKeyRef = input.apiKeyRef !== undefined
    ? String(input.apiKeyRef).trim()
    : (preset ? (preset.apiKeyRef ?? '') : `AGENT_STUDIO_${route.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_KEY`);
  const keyRef = rawKeyRef
    ? credentialRef(rawKeyRef)
    : (hasApiKey ? credentialRef(`AGENT_STUDIO_${route.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_KEY`) : '');

  const rawModels = Array.isArray(input.models) && input.models.length > 0
    ? input.models.map(m => text(m, 'models[]', 200).trim()).filter(Boolean)
    : [...(preset?.models ?? [])];
  requireThat(rawModels.length > 0, 'missing-field', 'models');
  const defaultModel = input.default_model ? text(input.default_model, 'default_model', 200).trim() : rawModels[0];
  const models = rawModels.includes(defaultModel) ? rawModels : [defaultModel, ...rawModels];
  const effort = input.reasoning_effort ? text(input.reasoning_effort, 'reasoning_effort', 64).trim() : '';

  // 1. Write secrets ONLY to DSH CredentialStore (never into SQLite profile JSON — I1, I2).
  const writtenRefs = [];
  if (typeof input.api_key === 'string' && input.api_key.trim().length > 0) {
    const credStore = getCredentialProvider?.();
    requireThat(credStore !== undefined, 'credentials-unavailable', 'central dsh credential store is not mounted');
    await credStore.set(keyRef, credentialValue(input.api_key.trim()));
    store.audit(principal, 'credential.set', keyRef, 'done', { via: 'profile.quick_setup' });
    writtenRefs.push(keyRef);
  }
  const gitRef = 'AGENT_STUDIO_GIT_TOKEN';
  if (typeof input.git_token === 'string' && input.git_token.trim().length > 0) {
    const credStore = getCredentialProvider?.();
    requireThat(credStore !== undefined, 'credentials-unavailable', 'central dsh credential store is not mounted');
    await credStore.set(gitRef, credentialValue(input.git_token.trim()));
    store.audit(principal, 'credential.set', gitRef, 'done', { via: 'profile.quick_setup' });
    writtenRefs.push(gitRef);
  }

  // 2. Merge into existing profile or create/apply target profile cleanly.
  let existing = null;
  if (input.profile_id) {
    existing = profiles.get(principal, text(input.profile_id, 'profile_id'));
  } else {
    const targetName = text(input.profile_name ?? 'default', 'profile_name', 100).trim() || 'default';
    existing = profiles.list(principal).find(p => p.name === targetName) ?? null;
  }

  const base = existing?.content ? structuredClone(existing.content) : { backends: {} };
  const providersMap = { ...(base.model_config?.providers ?? {}) };
  const efforts = preset?.reasoningEfforts?.length ? [...preset.reasoningEfforts] : ['low', 'medium', 'high'];
  providersMap[route] = {
    api,
    baseURL,
    ...(keyRef ? { apiKeyRef: keyRef } : {}),
    ...(input.display_name || preset?.displayName ? { displayName: text(input.display_name ?? preset.displayName, 'display_name', 120) } : {}),
    models,
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
  };

  const wantedBackends = Array.isArray(input.backends) && input.backends.length > 0
    ? input.backends.filter(b => BACKENDS.includes(b))
    : (preset?.recommendedBackends ?? BACKENDS).filter(b => BACKENDS.includes(b));
  const compatibleBackends = wantedBackends.filter(b => BACKEND_PROTOCOLS[b]?.includes(api));
  const bindingsMap = { ...(base.model_config?.backend_bindings ?? {}) };
  for (const b of compatibleBackends) {
    bindingsMap[b] = {
      provider: route,
      model: defaultModel,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }
  base.model_config = {
    providers: providersMap,
    ...(Object.keys(bindingsMap).length > 0 ? { backend_bindings: bindingsMap } : {}),
  };

  if (Array.isArray(input.harnesses) && input.harnesses.length > 0) {
    const nextHarnesses = { ...(base.harnesses ?? {}) };
    for (const hid of input.harnesses) {
      const presetH = HARNESS_PRESETS[hid];
      if (presetH && !nextHarnesses[hid]) {
        const { id: _ignore, ...spec } = toWireHarnessSpec(hid, presetH);
        nextHarnesses[hid] = spec;
      }
    }
    if (Object.keys(nextHarnesses).length > 0) base.harnesses = nextHarnesses;
  }

  const llmGatewayHosts = [];
  const egressDomains = [];
  if (input.auto_egress !== false) {
    const providerMatch = input.allow_private_gateway === true
      ? egressMatchForBaseURL(baseURL)
      : extractPublicEgressDomain(baseURL);
    if (providerMatch) {
      if (isPrivateIpLiteral(providerMatch)) llmGatewayHosts.push(providerMatch);
      else egressDomains.push(providerMatch);
    }
  }
  if (input.dev_egress === true) egressDomains.push(...DEV_ESSENTIAL_EGRESS_HOSTS);

  if (Array.isArray(input.git_hosts) && input.git_hosts.length > 0) {
    const cleanHosts = input.git_hosts.map(h => text(h, 'git_hosts[]', 200).trim().toLowerCase()).filter(Boolean);
    if (cleanHosts.length > 0) {
      base.git = {
        hosts: [...new Set([...(base.git?.hosts ?? []), ...cleanHosts])],
        credentials: { token: base.git?.credentials?.token ?? gitRef },
      };
      egressDomains.push(...cleanHosts);
    }
  }
  if (llmGatewayHosts.length > 0) {
    base.egress_rules = mergeDirectEgressHosts(base.egress_rules, llmGatewayHosts, 'llm_gateway');
  }
  if (egressDomains.length > 0) {
    base.egress_rules = mergeDirectEgressHosts(base.egress_rules, egressDomains);
  }
  if (typeof input.sandbox_image === 'string' && input.sandbox_image.trim().length > 0) {
    base.sandbox_spec = { ...(base.sandbox_spec ?? {}), image: text(input.sandbox_image.trim(), 'sandbox_image', 300) };
  }

  const normalized = normalizeContent(base);
  const saved = existing
    ? profiles.update(principal, existing.profile_id, { content: normalized })
    : profiles.create(principal, { name: text(input.profile_name ?? 'default', 'profile_name', 100).trim() || 'default', content: normalized });

  // 3. Bind requested hosts & immediately sync Egress Gateway + backend configs.
  const allHosts = hosts.list(principal).filter(h => h.state !== HostState.removed);
  const bindMode = input.bind_mode ?? (Array.isArray(input.bind_host_ids) ? 'explicit' : 'unbound');
  let targetHostIds = [];
  if (bindMode === 'all') {
    targetHostIds = allHosts.map(h => h.host_id);
  } else if (bindMode === 'explicit' && Array.isArray(input.bind_host_ids)) {
    const validSet = new Set(allHosts.map(h => h.host_id));
    targetHostIds = input.bind_host_ids.map(id => text(id, 'bind_host_ids[]')).filter(id => validSet.has(id));
  } else if (bindMode === 'unbound') {
    targetHostIds = allHosts.filter(h => !profiles.assigned(h.host_id)).map(h => h.host_id);
  }
  for (const hid of targetHostIds) {
    await profiles.assign(principal, hid, saved.profile_id);
  }
  const syncIds = [...new Set([...(saved.hosts ?? []), ...targetHostIds])];
  const host_sync = syncIds.length > 0 && typeof syncHosts === 'function'
    ? await syncHosts(syncIds, { reconnect: true, principal })
    : emptyHostSyncReport();

  return {
    profile: profiles.get(principal, saved.profile_id),
    route,
    api_key_ref: keyRef || null,
    written_credentials: writtenRefs,
    compatible_backends: compatibleBackends,
    bound_host_ids: syncIds,
    host_sync,
  };
}

export async function dispatchStudioUxRpc(method, input, signal, principal, deps) {
  if (CODE_AGENT_METHOD_SET.has(method)) {
    return dispatchCodeAgentRpc(method, input, principal, deps);
  }
  switch (method) {
    case 'profile.presets':
      fields(input, []);
      return {
        providers: Object.values(PROVIDER_PRESETS),
        dev_egress_hosts: [...DEV_ESSENTIAL_EGRESS_HOSTS],
        harnesses: Object.values(HARNESS_PRESETS),
      };
    case 'profile.quick_setup':
      return handleQuickSetup(principal, input, deps);
    case 'profile.test_provider':
      return handleTestProvider(principal, input, signal, deps);
    case 'session.cockpit.status':
      return handleSessionCockpitStatus(principal, input, signal, deps);
    case 'session.policy.set':
      return handleSessionPolicySet(principal, input, deps);
    case 'host.diagnose':
      return handleHostDiagnose(principal, input, deps);
    case 'worktree.handoff':
      fields(input, ['workspace_id', 'branch', 'base_ref', 'transfer_changes', 'clean_source', 'session_id', 'note'], ['workspace_id']);
      return handoffToWorktree(principal, input, { ...deps, signal });
    case 'race.start':
      fields(input, ['workspace_id', 'prompt', 'candidates', 'base_ref', 'session_id'], ['workspace_id', 'prompt', 'candidates']);
      return startParallelRace(principal, input, { ...deps, signal });
    case 'race.list':
      fields(input, ['workspace_id'], ['workspace_id']);
      return listParallelRaces(principal, input, { ...deps, signal });
    case 'race.diff':
      fields(input, ['workspace_id', 'race_id', 'candidate_id'], ['workspace_id', 'race_id', 'candidate_id']);
      return getRaceCandidateDiff(principal, input, { ...deps, signal });
    case 'race.adopt':
      fields(input, ['workspace_id', 'race_id', 'candidate_id', 'cleanup_losers', 'confirm'], ['workspace_id', 'race_id', 'candidate_id']);
      return adoptRaceCandidate(principal, input, { ...deps, signal });
    case 'race.cleanup':
      fields(input, ['workspace_id', 'race_id'], ['workspace_id', 'race_id']);
      return cleanupParallelRace(principal, input, deps);
    case 'inbox.summary':
      fields(input, ['host_id', 'workspace_id'], []);
      return buildAttentionInboxEnriched(principal, input, deps);
    case 'inbox.settle':
      fields(input, ['run_ids', 'triage_ids', 'all_unread', 'completed_only'], []);
      return settleInboxItems(principal, input, deps);
    case 'issues.list':
      fields(input, ['workspace_id', 'state', 'query', 'limit'], ['workspace_id']);
      return listWorkspaceIssues(principal, input, { ...deps, signal });
    case 'issues.get':
      fields(input, ['workspace_id', 'issue_number'], ['workspace_id', 'issue_number']);
      return getWorkspaceIssue(principal, input, { ...deps, signal });
    case 'issues.link':
      fields(input, ['workspace_id', 'issue_number', 'title', 'url', 'provider', 'repo', 'labels', 'unlink'], ['workspace_id']);
      return handleLinkWorkspaceIssue(principal, input, deps);
    case 'issues.start_worktree':
      fields(input, ['workspace_id', 'issue_number', 'issue', 'branch', 'base_ref'], ['workspace_id']);
      return startIssueWorktree(principal, input, { ...deps, signal });
    case 'skills.list':
      fields(input, ['kind', 'workspace_id'], []);
      return listLibraryItems(principal, input, deps);
    case 'skills.save':
      fields(input, ['id', 'slug', 'name', 'kind', 'description', 'content', 'tags', 'auto_sync'], ['name', 'content']);
      return saveLibraryItem(principal, input, deps);
    case 'skills.remove':
      fields(input, ['id'], ['id']);
      return removeLibraryItem(principal, input, deps);
    case 'skills.sync_workspace':
      fields(input, ['workspace_id', 'ids', 'include_claude_commands'], ['workspace_id']);
      return syncLibraryToWorkspace(principal, input, { ...deps, signal });
    case 'queue.list':
      fields(input, ['session_id'], ['session_id']);
      return listSessionPromptQueue(principal, input, deps);
    case 'queue.mutate':
      fields(input, ['session_id', 'action', 'item_id', 'text', 'mode', 'direction'], ['session_id', 'action']);
      return mutateSessionPromptQueue(principal, input, deps);
    case 'usage.analytics':
      fields(input, ['days', 'workspace_id', 'host_id', 'project_id'], []);
      return buildUsageAnalytics(principal, input, deps);
    case 'usage.budget.get':
      fields(input, [], []);
      return { budget: readUsageBudget(deps.store, principal) };
    case 'usage.budget.set':
      fields(input, ['daily_usd', 'monthly_usd', 'hard_daily_usd', 'hard_monthly_usd', 'enforce_hard_limit'], []);
      return saveUsageBudget(principal, input, deps);
    default:
      if (TERMINAL_METHOD_SET.has(method)) return dispatchTerminalRpc(method, input, principal, deps);
      if (GIT_PR_EXT_METHOD_SET.has(method)) return dispatchGitPrExtRpc(method, input, signal, principal, deps);
      if (FLEET_OPS_METHOD_SET.has(method)) return dispatchFleetOpsRpc(method, input, principal, deps);
      if (SESSION_SEARCH_METHOD_SET.has(method)) return dispatchSessionSearchRpc(method, input, principal, deps);
      if (COLLAB_METHOD_SET.has(method)) return dispatchCollabRpc(method, input, signal, principal, deps);
      throw new StudioError('unknown-method');
  }
}
