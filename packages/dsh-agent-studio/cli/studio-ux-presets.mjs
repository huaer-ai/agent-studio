// Provider presets, developer Egress rule bundles, and SSRF helpers for v1.0 Visual Configuration Studio.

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

export function isLoopbackOrMetadataHost(rawHost) {
  const h = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '0.0.0.0' || h === '::' || h === '::1' || h.endsWith('.localhost')) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h) || /^169\.254(?:\.\d{1,3}){2}$/.test(h)) return true;
  if (h === '100.100.100.200' || h === 'metadata.google.internal') return true;
  if (h.startsWith('fe80:') || h.startsWith('::ffff:127.') || h.startsWith('::ffff:169.254.')) return true;
  return false;
}

export function isPrivateIpLiteral(rawHost) {
  const h = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (/^10(?:\.\d{1,3}){3}$/.test(h) || /^192\.168(?:\.\d{1,3}){2}$/.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

export function extractPublicEgressDomain(baseURL) {
  let u;
  try { u = new URL(baseURL); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || isLoopbackOrMetadataHost(h) || isPrivateIpLiteral(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return null;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h) ? h : null;
}

export function mergeDirectEgressHosts(existingRules = [], hostsToAllow = []) {
  const rules = Array.isArray(existingRules) ? existingRules.map(r => ({ ...r })) : [];
  const existingMatches = new Set(rules.map(r => String(r?.match ?? '').toLowerCase()));
  const additions = [];
  for (const host of hostsToAllow) {
    const clean = String(host ?? '').trim().toLowerCase();
    if (!clean || existingMatches.has(clean)) continue;
    existingMatches.add(clean);
    additions.push({ match: clean, action: 'direct' });
  }
  if (additions.length === 0) return rules;
  const catchAllIdx = rules.findIndex(r => r?.match === '*');
  if (catchAllIdx >= 0) {
    return [...rules.slice(0, catchAllIdx), ...additions, ...rules.slice(catchAllIdx)];
  }
  return [...rules, ...additions, { match: '*', action: 'deny' }];
}
