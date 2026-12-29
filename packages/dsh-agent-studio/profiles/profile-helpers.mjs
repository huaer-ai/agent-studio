// Helper functions for ProfileService & schema: catalog diffing, credential resolution, and git plugin URL parsing.
import { requireThat } from '../store.mjs';
import { parseImageRegistry, parseRegistryServer } from './registry.mjs';
import { collectForgeCredentialRefs } from './forge-schema.mjs';

const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const GIT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;

export function collectCatalogChanges(changed, before, after) {
  const prev = before?.model_config?.providers ?? {};
  const next = after?.model_config?.providers ?? {};
  for (const route of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const a = prev[route], b = next[route];
    if (a?.api === b?.api && JSON.stringify(a?.models) === JSON.stringify(b?.models)) continue;
    for (const spec of [a, b]) if (Array.isArray(spec?.models) && spec.models.length) changed.add(spec.api);
  }
  return changed;
}

/** Collect every catalog protocol exposed by either profile when a host's bound profile ID changes. */
export function collectAssignmentCatalogChanges(before, after) {
  const protocols = new Set();
  collectCatalogChanges(protocols, before, null);
  collectCatalogChanges(protocols, null, after);
  return protocols;
}

export function canonicalHttpsHost(raw, label = 'host') {
  const lower = String(raw ?? '').trim().toLowerCase();
  const colon = lower.lastIndexOf(':');
  if (colon === -1) return lower;
  const hostPart = lower.slice(0, colon);
  const portNum = Number(lower.slice(colon + 1));
  requireThat(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535, 'invalid-profile', `${label} has invalid port in "${raw}"`);
  return portNum === 443 ? hostPart : `${hostPart}:${portNum}`;
}

export function normalizeGitRepoPath(raw, label, sourceKind = '') {
  requireThat(typeof raw === 'string', 'invalid-profile', `${label} must be a string`);
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/');
  requireThat(
    parts.length >= 2 && parts.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !/[\s?#:\\@%]/.test(seg)),
    'invalid-profile',
    `${label} must be a valid owner/repo path`,
  );
  if (sourceKind === 'github') {
    requireThat(parts.length === 2, 'invalid-profile', `${label} must be an owner/repo path for github`);
  } else if (sourceKind === 'gitlab') {
    requireThat(!parts.includes('-'), 'invalid-profile', `${label} must be a repository path, not a GitLab web UI URL`);
  }
  return parts.join('/');
}

export function parseGitHubOrGitLabSourceURL(raw, label, sourceKind) {
  requireThat(typeof raw === 'string' && /^https:\/\//i.test(raw.trim()), 'invalid-profile', `${label} must be an https://<host>/<owner>/<repo>[.git] URL`);
  const trimmed = raw.trim();
  const pathStart = trimmed.indexOf('/', 8);
  requireThat(pathStart > 8, 'invalid-profile', `${label} must include /<owner>/<repo> path`);
  requireThat(!/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed.slice(pathStart)), 'invalid-profile', `${label} must not contain dot path segments`);
  let u;
  try { u = new URL(trimmed); } catch {
    requireThat(false, 'invalid-profile', `${label} is not a valid https URL`);
  }
  requireThat(u.protocol === 'https:', 'invalid-profile', `${label} must use https://`);
  requireThat(!u.username && !u.password, 'secret-in-plain-value', `${label} must not embed credentials; use credential_ref`);
  requireThat(!u.search && !u.hash, 'invalid-profile', `${label} must not include query string or fragment`);
  const host = canonicalHttpsHost(u.host);
  requireThat(GIT_HOST.test(host), 'invalid-profile', `${label} host "${host}" is not a valid git host`);
  const repo = normalizeGitRepoPath(u.pathname, label, sourceKind);
  return { host, repo };
}

export function collectCredentialRefs(content) {
  const entries = [];
  if (!isPlainObj(content)) return entries;
  const pushRef = (backend, variable, ref) => { if (typeof ref === 'string' && ref) entries.push({ backend, variable, ref }); };
  const pushCredMap = (prefix, map) => {
    if (!isPlainObj(map)) return;
    for (const [name, item] of Object.entries(map)) {
      if (!isPlainObj(item) || !isPlainObj(item.credentials)) continue;
      for (const [v, ref] of Object.entries(item.credentials)) pushRef(prefix ? `${prefix}${name}` : name, v, ref);
    }
  };
  pushCredMap('', content.backends);
  pushCredMap('harness:', content.harnesses);
  if (isPlainObj(content.git) && isPlainObj(content.git.credentials)) pushRef('git', 'token', content.git.credentials.token);
  if (isPlainObj(content.model_config) && isPlainObj(content.model_config.providers)) {
    for (const [route, provider] of Object.entries(content.model_config.providers)) {
      if (isPlainObj(provider)) pushRef(`model:${route}`, 'apiKeyRef', provider.apiKeyRef);
    }
  }
  pushCredMap('mcp:', content.mcp_servers);
  if (Array.isArray(content.egress_rules)) {
    for (const [i, rule] of content.egress_rules.entries()) if (isPlainObj(rule)) pushRef(`egress:${i}`, 'credential_ref', rule.credential_ref);
  }
  if (Array.isArray(content.plugins)) {
    for (const plugin of content.plugins) if (isPlainObj(plugin)) pushRef(`plugin:${plugin.name ?? 'unnamed'}`, 'credential_ref', plugin.credential_ref);
  }
  if (isPlainObj(content.sandbox_spec)) pushRef('sandbox', 'registry_credential_ref', content.sandbox_spec.registry_credential_ref);
  for (const item of collectForgeCredentialRefs(content)) entries.push(item);
  if (Array.isArray(content.secrets)) for (const ref of content.secrets) pushRef('secret', ref, ref);
  return entries;
}

/** Resolve every declared AGENT_STUDIO_* ref in a Profile into memory only (shared by DaemonDeployer & sandbox registry login). */
export async function resolveAllProfileSecrets(provider, content) {
  if (!provider || !content) return {};
  const refs = new Set(collectCredentialRefs(content).map(item => item.ref));
  const out = {};
  for (const ref of refs) {
    try { const hit = await provider.resolve(ref); if (hit?.value) out[ref] = hit.value; }
    catch (err) { console.warn(`credential resolve failed for ${ref}:`, err?.message ?? err); }
  }
  return out;
}

/** Resolve optional private registry credentials strictly for the Profile's bound registry host. */
export async function resolveBoundRegistryAuth(execProfile, provider, image) {
  if (!execProfile) return undefined;
  const spec = execProfile.content?.sandbox_spec;
  const ref = spec?.registry_credential_ref;
  if (!ref) return undefined;
  const bound = spec.registry_server ? parseRegistryServer(spec.registry_server) : parseImageRegistry(spec.image);
  const target = parseImageRegistry(image || spec.image);
  if (!bound || !target || target.canonical !== bound.canonical) return undefined;
  requireThat(provider !== undefined, 'credentials-unavailable', 'credential provider required for private registry');
  const hit = await provider.resolve(ref);
  requireThat(Boolean(hit?.value), 'credential-not-configured', `registry credential ${ref} is not set`);
  const raw = String(hit.value);
  const sep = raw.indexOf(':');
  return { server: target.authKey, username: sep > 0 ? raw.slice(0, sep) : 'token', password: sep > 0 ? raw.slice(sep + 1) : raw };
}
