// Pure helpers & constants for DSH Single-Source-of-Truth Model Sync (`dsh-model-sync.mjs`).
import { createHash } from 'node:crypto';
import { MODEL_PROTOCOLS, PROVIDER_ROUTE } from '../profiles/schema.mjs';
import { extractPublicEgressDomain, isLoopbackOrMetadataHost, isPrivateIpLiteral } from './studio-ux-presets.mjs';

export const SYNC_PREFS_FILE = 'dsh-model-sync.json';
export const POSIX_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const FORBIDDEN_API_KEY_ENV_RE = /^(?:PATH|HOME|USER|LOGNAME|SHELL|IFS|LD_|DYLD_|NODE_|PYTHON|PERL|RUBY|GIT_|SSH_|DSH_|DOCKER_|CLAUDE_CONFIG_DIR|CLAUDE_SETTINGS_PATH|CODEX_HOME|OPENCODE_CONFIG|XDG_|AGENT_STUDIO_ROOT|AGENT_STUDIO_SSH_MODULES|AGENT_STUDIO_TOKEN|AGENT_STUDIO_HOST_)/i;
export const SENSITIVE_HEADER_NAME_RE = /authorization|api[-_]?key|token|secret|cookie|auth|passw|cred|private[-_]?key|sig|session/i;
export const SENSITIVE_HEADER_VALUE_RE = /(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|xox[abprs]-|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|Bearer\s+\S{8,})/i;
const DSH_SYNC_REF_PREFIX = 'AGENT_STUDIO_DSH_SYNC_';

export const CATALOG_DEFAULT_APIS = Object.freeze({
  anthropic: { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com' },
  openai: { api: 'openai-responses', baseURL: 'https://api.openai.com/v1' },
  'openai-codex': { api: 'openai-responses', baseURL: 'https://api.openai.com/v1' },
  deepseek: { api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic' },
  'deepseek-official': { api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic' },
  google: { api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta' },
  openrouter: { api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1' },
  xai: { api: 'openai-completions', baseURL: 'https://api.x.ai/v1' },
  moonshotai: { api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1' },
  groq: { api: 'openai-completions', baseURL: 'https://api.groq.com/openai/v1' },
  mistral: { api: 'openai-completions', baseURL: 'https://api.mistral.ai/v1' },
});

export const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function syntheticRefForRoute(route) {
  const raw = String(route ?? '');
  const stem = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'ROUTE';
  const hash8 = createHash('sha256').update(raw).digest('hex').slice(0, 8).toUpperCase();
  return `${DSH_SYNC_REF_PREFIX}${stem.slice(0, 76)}_${hash8}`;
}

export function normalizeEffortKeys(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map(v => String(v ?? '').trim()).filter(Boolean))];
  if (isPlainObj(raw)) return [...new Set(Object.keys(raw).map(k => k.trim()).filter(Boolean))];
  return [];
}

export function normalizeModelsList(rawModels, fallbackModels = []) {
  const src = Array.isArray(rawModels) && rawModels.length > 0 ? rawModels : fallbackModels;
  const seen = new Set();
  const out = [];
  for (const item of src) {
    const id = typeof item === 'string' ? item.trim() : (isPlainObj(item) && typeof item.id === 'string' ? item.id.trim() : '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const obj = isPlainObj(item) ? item : {};
    const efforts = normalizeEffortKeys(obj.reasoningEfforts ?? obj.reasoning?.efforts);
    out.push({
      id,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
      ...(Number.isInteger(obj.contextWindow) && obj.contextWindow > 0 ? { contextWindow: obj.contextWindow } : {}),
      ...(Number.isInteger(obj.maxTokens) && obj.maxTokens > 0 ? { maxTokens: obj.maxTokens } : {}),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    });
  }
  return out;
}

export function readByPath(obj, path) {
  let cur = obj;
  for (const seg of path ?? []) {
    if (!isPlainObj(cur) && !Array.isArray(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function normalizeProtocol(rawApi, route) {
  if (typeof rawApi === 'string' && MODEL_PROTOCOLS.includes(rawApi)) return rawApi;
  if (rawApi === 'openai-codex-responses') return 'openai-responses';
  if (rawApi === 'google-gemini-cli' || rawApi === 'google-vertex') return 'google-generative-ai';
  return CATALOG_DEFAULT_APIS[route]?.api ?? 'openai-completions';
}

export function isValidHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.length > 0 && !u.username && !u.password;
  } catch (err) {
    void err;
    return false;
  }
}

export function egressMatchForBaseURL(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    const host = u.hostname.toLowerCase();
    if (!host || isLoopbackOrMetadataHost(host)) return null;
    if (isPrivateIpLiteral(host)) return host;
    return extractPublicEgressDomain(rawUrl);
  } catch (err) {
    void err;
    return null;
  }
}

export function isSyncableRouteName(route) {
  return typeof route === 'string' && PROVIDER_ROUTE.test(route) && !route.startsWith('studio:');
}

export function mergeDshModelsIntoProfile(baseContent, dshModelSync) {
  const synced = dshModelSync?.getCachedProviders?.().filter(p => p.routable && p.sync_enabled) ?? [];
  if (synced.length === 0) return baseContent;
  const base = baseContent ? structuredClone(baseContent) : { backends: {} };
  const mergedProviders = { ...(base.model_config?.providers ?? {}) };
  for (const p of synced) {
    if (!Object.hasOwn(mergedProviders, p.route)) {
      mergedProviders[p.route] = { api: p.api, baseURL: p.baseURL, models: p.models, reasoningEfforts: p.reasoningEfforts };
    }
  }
  base.model_config = { ...(base.model_config ?? {}), providers: mergedProviders };
  return base;
}

/** Return a read-through ProfileService view whose `assignedForExecution` merges synced DSH model pool providers. */
export function withDshModelSyncProfiles(profiles, dshModelSync) {
  if (!profiles || !dshModelSync || typeof profiles.assignedForExecution !== 'function') return profiles;
  return new Proxy(profiles, {
    get(target, prop, receiver) {
      if (prop === 'assignedForExecution') {
        return (principal, hostId) => {
          const base = target.assignedForExecution(principal, hostId);
          const merged = mergeDshModelsIntoProfile(base?.content, dshModelSync);
          return merged ? { ...(base ?? {}), content: merged } : base;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}
