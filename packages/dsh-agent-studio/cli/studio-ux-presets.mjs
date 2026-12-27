// Provider presets, developer Egress rule bundles, and SSRF helpers for v1.0 Visual Configuration Studio.
import { isIP } from 'node:net';

export const PROVIDER_PRESETS = Object.freeze({
  anthropic: Object.freeze({
    id: 'anthropic', route: 'anthropic', displayName: 'Anthropic (Claude)',
    api: 'anthropic-messages', baseURL: 'https://api.anthropic.com',
    apiKeyRef: 'AGENT_STUDIO_ANTHROPIC_KEY',
    models: Object.freeze(['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['claude-code', 'opencode', 'agy', 'dsh']),
  }),
  openai: Object.freeze({
    id: 'openai', route: 'openai', displayName: 'OpenAI (GPT / Codex)',
    api: 'openai-responses', baseURL: 'https://api.openai.com/v1',
    apiKeyRef: 'AGENT_STUDIO_OPENAI_KEY',
    models: Object.freeze(['gpt-5-codex', 'gpt-5', 'o3']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['codex', 'opencode', 'agy', 'dsh']),
  }),
  deepseek: Object.freeze({
    id: 'deepseek', route: 'deepseek', displayName: 'DeepSeek (OpenAI API)',
    api: 'openai-completions', baseURL: 'https://api.deepseek.com',
    apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY',
    models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
  'deepseek-claude': Object.freeze({
    id: 'deepseek-claude', route: 'deepseek-claude', displayName: 'DeepSeek (Claude Code 兼容)',
    api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic',
    apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY',
    models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
    reasoningEfforts: Object.freeze([]),
    recommendedBackends: Object.freeze(['claude-code', 'opencode', 'agy', 'dsh']),
  }),
  gemini: Object.freeze({
    id: 'gemini', route: 'gemini', displayName: 'Google Gemini',
    api: 'openai-completions', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyRef: 'AGENT_STUDIO_GEMINI_KEY',
    models: Object.freeze(['gemini-2.5-pro', 'gemini-2.5-flash']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
  openrouter: Object.freeze({
    id: 'openrouter', route: 'openrouter', displayName: 'OpenRouter',
    api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1',
    apiKeyRef: 'AGENT_STUDIO_OPENROUTER_KEY',
    models: Object.freeze(['anthropic/claude-sonnet-4.6', 'openai/gpt-5', 'google/gemini-2.5-pro', 'deepseek/deepseek-r1']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
  xai: Object.freeze({
    id: 'xai', route: 'xai', displayName: 'xAI (Grok)',
    api: 'openai-completions', baseURL: 'https://api.x.ai/v1',
    apiKeyRef: 'AGENT_STUDIO_XAI_KEY',
    models: Object.freeze(['grok-3', 'grok-3-mini']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
  moonshot: Object.freeze({
    id: 'moonshot', route: 'moonshot', displayName: 'Moonshot (Kimi)',
    api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1',
    apiKeyRef: 'AGENT_STUDIO_MOONSHOT_KEY',
    models: Object.freeze(['kimi-k2-0711-preview', 'moonshot-v1-128k']),
    reasoningEfforts: Object.freeze([]),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
  'local-lan': Object.freeze({
    id: 'local-lan', route: 'local-lan', displayName: 'Local / LAN (Ollama · vLLM · One-API)',
    api: 'openai-completions', baseURL: 'http://192.168.1.10:11434/v1',
    apiKeyRef: '',
    allowPrivateGateway: true,
    models: Object.freeze(['qwen2.5-coder:32b', 'deepseek-r1:32b']),
    reasoningEfforts: Object.freeze(['low', 'medium', 'high']),
    recommendedBackends: Object.freeze(['opencode', 'agy', 'dsh']),
  }),
});

export const DEV_ESSENTIAL_EGRESS_HOSTS = Object.freeze([
  'github.com', 'api.github.com', 'codeload.github.com', 'objects.githubusercontent.com',
  'gitlab.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'static.crates.io', 'proxy.golang.org', 'sum.golang.org',
]);

function parseIPv4Octets(h) {
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  return nums.every(n => n >= 0 && n <= 255) ? nums : null;
}

function unwrapMappedIPv4(h) {
  if (!h.startsWith('::ffff:')) return null;
  const tail = h.slice(7);
  const dotted = parseIPv4Octets(tail);
  if (dotted) return dotted;
  const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isLoopbackOrMetadataV4([a, b, c, d]) {
  if (a === 0 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

export function isLoopbackOrMetadataHost(rawHost) {
  const h = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || h === 'localhost' || h === '::' || h === '::1' || h.endsWith('.localhost') || h === 'metadata.google.internal') return true;
  const v4 = parseIPv4Octets(h) ?? unwrapMappedIPv4(h);
  if (v4) return isLoopbackOrMetadataV4(v4);
  if (isIP(h) === 6 && /^fe[89ab][0-9a-f]:/.test(h)) return true;
  return false;
}

export function isPrivateIpLiteral(rawHost) {
  const h = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackOrMetadataHost(h)) return false;
  const v4 = parseIPv4Octets(h) ?? unwrapMappedIPv4(h);
  if (v4) {
    const [a, b] = v4;
    if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return isIP(h) === 6 && /^f[cd][0-9a-f]{2}:/.test(h);
}

export function extractPublicEgressDomain(baseURL) {
  let u;
  try { u = new URL(baseURL); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || isLoopbackOrMetadataHost(h) || isPrivateIpLiteral(h) || isIP(h) !== 0) return null;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h) ? h : null;
}

export function mergeDirectEgressHosts(existingRules = [], hostsToAllow = [], action = 'direct') {
  const rules = Array.isArray(existingRules) ? existingRules.map(r => ({ ...r })) : [];
  const existingMatches = new Set(rules.map(r => String(r?.match ?? '').toLowerCase()));
  const additions = [];
  for (const host of hostsToAllow) {
    const clean = String(host ?? '').trim().toLowerCase();
    if (!clean || existingMatches.has(clean)) continue;
    existingMatches.add(clean);
    additions.push({ match: clean, action });
  }
  if (additions.length === 0) return rules;
  const catchAllIdx = rules.findIndex(r => r?.match === '*');
  if (catchAllIdx >= 0) {
    return [...rules.slice(0, catchAllIdx), ...additions, ...rules.slice(catchAllIdx)];
  }
  return [...rules, ...additions, { match: '*', action: 'deny' }];
}

export async function resolveSecretString(getCredentialProvider, ref) {
  const provider = getCredentialProvider?.();
  if (!provider) return '';
  if (typeof provider.resolve === 'function') {
    const raw = await provider.resolve(ref);
    if (typeof raw === 'string') return raw;
    if (raw && typeof raw.value === 'string') return raw.value;
  }
  if (typeof provider.get === 'function') {
    const val = await provider.get(ref);
    if (typeof val === 'string') return val;
  }
  return '';
}

export async function resolveDshTestSecret(getCredentialProvider, dshEnv, route) {
  const provider = getCredentialProvider?.();
  if (!provider) return '';
  if (dshEnv && /^[A-Z][A-Z0-9_]{1,127}$/.test(dshEnv)) {
    const val = await resolveSecretString(getCredentialProvider, dshEnv);
    if (val) return val;
  }
  if (typeof provider.readRecord === 'function' && route && /^[a-z0-9][a-z0-9-]*$/.test(route)) {
    try {
      const rec = await provider.readRecord(`llm-pi-ai/${route}`);
      if (rec?.kind === 'api-key' && typeof rec.key === 'string' && rec.key.length > 0) return rec.key;
      const tok = rec?.kind === 'grant' ? (rec.payload?.accessToken ?? rec.payload?.access_token ?? rec.payload?.apiKey) : '';
      if (typeof tok === 'string' && tok.length > 0) return tok;
    } catch (err) { void err; }
  }
  return '';
}
