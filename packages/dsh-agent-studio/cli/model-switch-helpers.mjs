// Model-validation, route-resolution, and F6 credential-check helpers shared by orchestrator-tools and dispatch.
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { BACKEND_PROTOCOLS } from '../profiles/schema.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { makeRunTargetMismatchError } from '../router/agent-run-helpers.mjs';

export const VALID_BACKENDS = new Set(Object.values(AgentBackend));
export const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;

/**
 * Validate that (backend, model) is protocol-compatible with the host's Profile.model_config.
 * Throws explicit StudioError('incompatible-backend-protocol') when a provider protocol disagrees with the backend,
 * including when no configured provider supports the target backend's allowed protocols (#59).
 */
export function validateBackendModel(profileContent, backend, model) {
  const norm = normalizeBackend(backend);
  if (typeof norm === 'string' && HARNESS_BACKEND_RE.test(norm)) {
    if (typeof model === 'string' && model.length > 0) {
      requireThat(
        model.trim().length > 0 && model === model.trim() && !model.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(model),
        'invalid-model',
        'harness model must be a clean non-empty identifier without leading "-" or control characters',
      );
    }
    return;
  }
  requireThat(VALID_BACKENDS.has(norm), 'invalid-backend', `unsupported backend: ${String(backend)}`);
  const providers = profileContent?.model_config?.providers;
  if (!providers || Object.keys(providers).length === 0) return;

  const allowedProtocols = BACKEND_PROTOCOLS[norm] ?? [];
  const bindings = profileContent?.model_config?.backend_bindings ?? {};
  const explicitBinding = Object.hasOwn(bindings, norm)
    ? bindings[norm]
    : (norm === AgentBackend.claudeCode && Object.hasOwn(bindings, 'claude') ? bindings.claude : undefined);
  if (explicitBinding && typeof explicitBinding.provider === 'string' && Object.hasOwn(providers, explicitBinding.provider)) {
    const prov = providers[explicitBinding.provider];
    if (prov) {
      requireThat(
        allowedProtocols.includes(prov.api),
        'incompatible-backend-protocol',
        `backend ${norm} does not support provider protocol ${prov.api}`,
      );
    }
  }

  const hasAnyCompatibleProvider = Object.values(providers).some(prov => prov && allowedProtocols.includes(prov.api));

  if (typeof model !== 'string' || model.length === 0) {
    requireThat(
      hasAnyCompatibleProvider,
      'incompatible-backend-protocol',
      `profile has no provider compatible with backend ${norm} (allowed: ${allowedProtocols.join(', ')})`,
    );
    return;
  }
  requireThat(model.trim().length > 0 && model === model.trim(), 'invalid-model', 'model must not have leading or trailing whitespace');
  const rawModel = model;
  const slash = rawModel.indexOf('/');
  const hasRoutePrefix = slash > 0;
  const routePrefix = hasRoutePrefix ? rawModel.slice(0, slash) : '';
  const bareModel = hasRoutePrefix ? rawModel.slice(slash + 1) : rawModel;

  // 0) Subscription route prefix "subscription/<model>" or "__sub_<backend>[__<inst>]/<model>" (BYOS OAuth login).
  const isNamedSub = /^__sub_(claude-code|codex|agy)(?:__[a-z0-9][a-z0-9_-]{0,31})?$/.exec(routePrefix);
  if (hasRoutePrefix && (routePrefix === 'subscription' || isNamedSub)) {
    requireThat(bareModel.trim().length > 0 && bareModel === bareModel.trim(), 'invalid-model', 'empty or malformed subscription model id');
    if (isNamedSub) {
      requireThat(isNamedSub[1] === norm, 'incompatible-backend-protocol', `subscription route ${routePrefix} is incompatible with backend ${norm}`);
    } else {
      requireThat(['claude-code', 'codex', 'agy'].includes(norm), 'incompatible-backend-protocol', `backend ${norm} does not use subscription route`);
    }
    return;
  }

  // 0b) OpenCode built-in free provider "opencode/<model>" (preserved alongside managed gateway routes).
  if (norm === AgentBackend.opencode && hasRoutePrefix && routePrefix === 'opencode' && !Object.hasOwn(providers, 'opencode')) {
    requireThat(bareModel.trim().length > 0 && bareModel === bareModel.trim(), 'invalid-model', 'empty or malformed opencode model id');
    return;
  }

  // 1) Known provider route prefix "route/bare" -> require non-empty bare model id & compatible protocol.
  if (hasRoutePrefix && Object.hasOwn(providers, routePrefix)) {
    requireThat(bareModel.trim().length > 0, 'invalid-model', `empty model id for provider route "${routePrefix}"`);
    requireThat(bareModel === bareModel.trim(), 'invalid-model', `malformed whitespace in model id for provider route "${routePrefix}"`);
    const prov = providers[routePrefix];
    requireThat(allowedProtocols.includes(prov.api), 'incompatible-backend-protocol', `backend ${norm} cannot use provider ${routePrefix} (${prov.api})`);
    return;
  }

  // 2) Declared model IDs (including upstream IDs containing "/", e.g. "org/model-v2").
  let matchedIncompatible = null;
  for (const route of Object.keys(providers).sort()) {
    const prov = providers[route];
    const listed = Array.isArray(prov.models) ? prov.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean) : [];
    if (!listed.includes(rawModel)) continue;
    if (allowedProtocols.includes(prov.api)) return;
    if (!matchedIncompatible) matchedIncompatible = { route, api: prov.api };
  }
  if (matchedIncompatible) {
    requireThat(false, 'incompatible-backend-protocol', `model ${rawModel} belongs to provider ${matchedIncompatible.route} (${matchedIncompatible.api}), incompatible with ${norm}`);
  }

  // 3) Unknown "route/..." prefix that is not a declared upstream model ID.
  if (hasRoutePrefix) {
    requireThat(false, 'unknown-model-provider', `unknown model provider route "${routePrefix}"`);
  }

  // 4) Bare model name when profile has providers, none of which support this backend's protocol (#59).
  requireThat(
    hasAnyCompatibleProvider,
    'incompatible-backend-protocol',
    `profile has no provider compatible with backend ${norm} for model ${rawModel}`,
  );
}

export function resolveModelRoute(profileContent, backend, model) {
  const providers = profileContent?.model_config?.providers ?? {};
  const names = Object.keys(providers).sort();
  if (names.length === 0) return '';
  if (typeof model === 'string' && /^(?:subscription|__sub_(?:claude-code|codex|agy)(?:__[a-z0-9][a-z0-9_-]{0,31})?)\//.test(model)) {
    return model.slice(0, model.indexOf('/'));
  }
  if (typeof model === 'string' && model.includes('/')) {
    const slash = model.indexOf('/');
    const route = model.slice(0, slash);
    if (route && Object.hasOwn(providers, route)) return route;
  }
  const allowed = BACKEND_PROTOCOLS[backend] ?? [];
  if (typeof model === 'string' && model.length > 0) {
    for (const route of names) {
      const prov = providers[route];
      if (!allowed.includes(prov.api)) continue;
      const listed = Array.isArray(prov.models)
        ? prov.models.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
        : [];
      if (listed.includes(model)) return route;
    }
  }
  const bindings = profileContent?.model_config?.backend_bindings ?? {};
  const bound = Object.hasOwn(bindings, backend)
    ? bindings[backend]
    : (backend === AgentBackend.claudeCode && Object.hasOwn(bindings, 'claude') ? bindings.claude : undefined);
  if ((!model || model.length === 0) && bound?.provider && Object.hasOwn(providers, bound.provider)) return bound.provider;
  return '';
}

const PROFILE_MODEL_AUTO_BACKENDS = new Set([AgentBackend.claudeCode, AgentBackend.codex, AgentBackend.opencode]);

/**
 * Resolve a host profile's default `<route>/<model>` when a caller dispatches a coding backend
 * (`claude-code`, `codex`, `opencode`) without specifying an explicit `model`.
 * Prevents CLI built-in defaults (e.g. Codex `gpt-5.6-sol`) from failing against custom Egress Gateway routes.
 */
export function resolveDefaultBackendModel(profileContent, backend) {
  const norm = normalizeBackend(backend);
  if (!PROFILE_MODEL_AUTO_BACKENDS.has(norm)) return undefined;
  const providers = profileContent?.model_config?.providers;
  if (!providers || typeof providers !== 'object') return undefined;
  const allowed = BACKEND_PROTOCOLS[norm] ?? [];
  const firstModelOf = prov => {
    if (!Array.isArray(prov?.models)) return '';
    for (const item of prov.models) {
      const id = typeof item === 'string' ? item.trim() : (typeof item?.id === 'string' ? item.id.trim() : '');
      if (id) return id;
    }
    return '';
  };
  const bindings = profileContent?.model_config?.backend_bindings ?? {};
  const bound = Object.hasOwn(bindings, norm)
    ? bindings[norm]
    : (norm === AgentBackend.claudeCode && Object.hasOwn(bindings, 'claude') ? bindings.claude : undefined);
  if (bound?.provider && Object.hasOwn(providers, bound.provider)) {
    const prov = providers[bound.provider];
    if (prov && allowed.includes(prov.api)) {
      const m = (typeof bound.model === 'string' ? bound.model.trim() : '') || firstModelOf(prov);
      if (m) return m.includes('/') ? m : `${bound.provider}/${m}`;
    }
  }
  for (const route of Object.keys(providers).sort()) {
    const prov = providers[route];
    if (!prov || !allowed.includes(prov.api)) continue;
    const m = firstModelOf(prov);
    if (m) return m.includes('/') ? m : `${route}/${m}`;
  }
  return undefined;
}

/** Verify F6 credential presence for the resolved model provider route before switching or saving defaults (#59). */
export async function checkRouteCredential(profileContent, backend, model, checkCredentialConfigured) {
  if (typeof model === 'string' && model.startsWith('subscription/')) return;
  if (typeof checkCredentialConfigured !== 'function' || !profileContent?.model_config?.providers) return;
  const providers = profileContent.model_config.providers;
  const norm = normalizeBackend(backend);
  if (norm === AgentBackend.opencode && typeof model === 'string' && model.startsWith('opencode/') && !Object.hasOwn(providers, 'opencode')) return;
  let route = resolveModelRoute(profileContent, norm, model);
  if (!route) {
    const allowed = BACKEND_PROTOCOLS[norm] ?? [];
    const compatible = Object.keys(providers).sort().filter(r => allowed.includes(providers[r]?.api));
    if (compatible.length === 1) {
      route = compatible[0];
    } else if (compatible.length > 1) {
      const bindings = profileContent?.model_config?.backend_bindings ?? {};
      const explicitBinding = Object.hasOwn(bindings, norm)
        ? bindings[norm]
        : (norm === AgentBackend.claudeCode && Object.hasOwn(bindings, 'claude') ? bindings.claude : undefined);
      const boundRoute = typeof explicitBinding?.provider === 'string'
        && Object.hasOwn(providers, explicitBinding.provider)
        && compatible.includes(explicitBinding.provider)
        ? explicitBinding.provider
        : '';
      if (boundRoute) {
        const boundRef = providers[boundRoute]?.apiKeyRef;
        if (!boundRef || await checkCredentialConfigured(boundRef)) return;
      }
      const missing = [];
      for (const r of compatible) {
        if (r === boundRoute) {
          missing.push(`${r}:${providers[r].apiKeyRef}`);
          continue;
        }
        const ref = providers[r]?.apiKeyRef;
        if (!ref || await checkCredentialConfigured(ref)) return;
        missing.push(`${r}:${ref}`);
      }
      throw new StudioError(
        'credential-not-configured',
        `no compatible provider for backend "${norm}" has a configured credential (${missing.join(', ')})`,
      );
    }
  }
  const apiKeyRef = route && Object.hasOwn(providers, route) ? providers[route]?.apiKeyRef : undefined;
  if (!apiKeyRef) return;
  const configured = await checkCredentialConfigured(apiKeyRef);
  if (!configured) {
    throw new StudioError('credential-not-configured', `provider "${route}" requires credential ${apiKeyRef}, which is not configured`);
  }
}

export function assertExpectedRun(principal, session_id, expected_run_id, active, { store, backend, model }) {
  if (expected_run_id === undefined) return;
  const activeId = active?.id ?? null;
  if (activeId === expected_run_id) return;
  store.audit(principal, 'session.switch_model', session_id, 'target_mismatch', { expected_run_id, active_run_id: activeId, backend, model });
  throw makeRunTargetMismatchError(session_id, expected_run_id, activeId);
}

/** Find the most recent historical run for a session so cross-backend switches between turns still return fork_required (#59). */
export function latestHistoricalSessionRun(coordinator, principal, session_id) {
  if (typeof coordinator?.list !== 'function') return undefined;
  const runs = coordinator.list(principal, { session_id });
  return Array.isArray(runs) && runs.length > 0 ? runs.at(-1) : undefined;
}
