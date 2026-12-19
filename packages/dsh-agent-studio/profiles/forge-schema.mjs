// Profile `forge` schema validation, credential ref extraction & backup shape guard (M4-D1/D2, I2, I10).
import { fields, requireThat } from '../store.mjs';
import { isLoopbackOrMetadataPluginHost, isPrivateOrLoopbackPluginHost } from './host-guard.mjs';
import { GIT_HOST, canonicalHttpsHost } from './profile-helpers.mjs';

const FORGE_PROVIDERS = new Set(['github', 'gitlab']);
const FORGE_API_ROUTES = new Set(['host_egress', 'central_direct']);
const REVIEWER_LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}(?:\[bot\])?$/;
const MAX_FORGE_HOSTS = 16;
const MAX_TRUSTED_REVIEWERS = 32;
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function normalizeApiBase(raw, provider, label) {
  requireThat(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 512, 'invalid-profile', `${label} must be a non-empty https:// URL`);
  const trimmed = raw.trim();
  let u;
  try { u = new URL(trimmed); } catch {
    requireThat(false, 'invalid-profile', `${label} is not a valid URL`);
  }
  requireThat(u.protocol === 'https:', 'invalid-profile', `${label} must use https://`);
  requireThat(!u.username && !u.password, 'secret-in-plain-value', `${label} must not embed credentials; use token_ref`);
  requireThat(!u.search && !u.hash, 'invalid-profile', `${label} must not include query string or fragment`);
  const host = canonicalHttpsHost(u.host, label);
  requireThat(GIT_HOST.test(host), 'invalid-profile', `${label} host "${host}" is not a valid hostname`);
  if (provider === 'github') {
    requireThat(!isPrivateOrLoopbackPluginHost(host), 'invalid-profile', `${label} host "${host}" must not target loopback or private IP literals`);
  } else {
    requireThat(!isLoopbackOrMetadataPluginHost(host), 'invalid-profile', `${label} host "${host}" must not target loopback or metadata IP literals`);
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  return `https://${host}${cleanPath}`;
}

export function normalizeForge(raw, { credentialRef }) {
  fields(raw, ['hosts'], []);
  const hosts = raw.hosts ?? {};
  requireThat(isPlainObj(hosts), 'invalid-profile', 'forge.hosts must be an object');
  const keys = Object.keys(hosts);
  requireThat(keys.length <= MAX_FORGE_HOSTS, 'invalid-profile', `forge.hosts cannot exceed ${MAX_FORGE_HOSTS} entries`);
  const outHosts = {};
  for (const rawHost of keys) {
    const cleanHost = canonicalHttpsHost(rawHost, `forge.hosts.${rawHost}`);
    requireThat(GIT_HOST.test(cleanHost), 'invalid-profile', `forge host "${rawHost}" is invalid`);
    requireThat(!Object.hasOwn(outHosts, cleanHost), 'invalid-profile', `duplicate forge host: ${cleanHost}`);
    const spec = hosts[rawHost];
    fields(spec, ['provider', 'api_base', 'token_ref', 'api_route', 'trusted_reviewers'], ['provider']);
    const provider = typeof spec.provider === 'string' ? spec.provider.trim().toLowerCase() : '';
    requireThat(FORGE_PROVIDERS.has(provider), 'invalid-profile', `forge.hosts.${cleanHost}.provider must be github or gitlab`);
    if (provider === 'github') {
      requireThat(!isPrivateOrLoopbackPluginHost(cleanHost), 'invalid-profile', `forge.hosts.${cleanHost} must not target loopback or private IP literals`);
    } else {
      requireThat(!isLoopbackOrMetadataPluginHost(cleanHost), 'invalid-profile', `forge.hosts.${cleanHost} must not target loopback or metadata IP literals`);
    }
    const entry = { provider };
    if (spec.api_base !== undefined) entry.api_base = normalizeApiBase(spec.api_base, provider, `forge.hosts.${cleanHost}.api_base`);
    if (spec.token_ref !== undefined) entry.token_ref = credentialRef(spec.token_ref);
    if (spec.api_route !== undefined) {
      const route = typeof spec.api_route === 'string' ? spec.api_route.trim() : '';
      requireThat(FORGE_API_ROUTES.has(route), 'invalid-profile', `forge.hosts.${cleanHost}.api_route must be host_egress or central_direct`);
      entry.api_route = route;
    }
    if (spec.trusted_reviewers !== undefined) {
      requireThat(Array.isArray(spec.trusted_reviewers) && spec.trusted_reviewers.length <= MAX_TRUSTED_REVIEWERS, 'invalid-profile', `forge.hosts.${cleanHost}.trusted_reviewers must be an array of at most ${MAX_TRUSTED_REVIEWERS} logins`);
      const normalized = [];
      for (const login of spec.trusted_reviewers) {
        requireThat(typeof login === 'string', 'invalid-profile', `forge.hosts.${cleanHost}.trusted_reviewers entries must be strings`);
        const clean = login.trim().toLowerCase();
        requireThat(REVIEWER_LOGIN.test(clean), 'invalid-profile', `invalid trusted_reviewer login "${login.slice(0, 64)}"`);
        normalized.push(clean);
      }
      entry.trusted_reviewers = [...new Set(normalized)].sort();
    }
    outHosts[cleanHost] = entry;
  }
  return { hosts: outHosts };
}

export function collectForgeCredentialRefs(content) {
  const refs = [];
  if (!isPlainObj(content?.forge?.hosts)) return refs;
  for (const [host, spec] of Object.entries(content.forge.hosts)) {
    if (isPlainObj(spec) && typeof spec.token_ref === 'string' && spec.token_ref) {
      refs.push({ backend: `forge:${host}`, variable: 'token_ref', ref: spec.token_ref });
    }
  }
  return refs;
}

export function validateStoredForgeShape(parsed, descriptor, fail) {
  if (parsed.forge === undefined) return;
  if (!isPlainObj(parsed.forge)) fail('backup-corrupt', `${descriptor} forge must be an object`);
  if (parsed.forge.hosts !== undefined) {
    if (!isPlainObj(parsed.forge.hosts)) fail('backup-corrupt', `${descriptor} forge.hosts must be an object`);
    for (const [host, spec] of Object.entries(parsed.forge.hosts)) {
      if (!isPlainObj(spec)) fail('backup-corrupt', `${descriptor} forge.hosts.${host} must be an object`);
      if (spec.trusted_reviewers !== undefined && (!Array.isArray(spec.trusted_reviewers) || spec.trusted_reviewers.some(r => typeof r !== 'string'))) {
        fail('backup-corrupt', `${descriptor} forge.hosts.${host}.trusted_reviewers must be an array of strings`);
      }
    }
  }
}
