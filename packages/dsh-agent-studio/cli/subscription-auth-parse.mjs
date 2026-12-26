// Pure parsers, wire projection strippers, and Antigravity egress rule builders for Central Subscription Auth Custody.
// Guarantees refresh_token NEVER leaves Central CredentialStore into SQLite metadata, worker hosts, or sandboxes (I1/I10).
import { createHash } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { resolveBareHostBackendEnv, sanitizeInstance } from './code-agents-auth.mjs';

export const SUB_AUTH_BACKENDS = Object.freeze(['claude-code', 'codex', 'agy']);
export const AGY_EGRESS_DOMAINS = Object.freeze([
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'aicode.googleapis.com',
  'www.googleapis.com',
]);
const INSTALL_ID_RE = /^[a-zA-Z0-9._-]{8,96}$/;

export function normalizeInstallationId(raw) {
  const s = String(raw ?? '').trim();
  return INSTALL_ID_RE.test(s) ? s : '';
}

/** Extract sanitized `http(s)://host:port` origin from `backends.<backend>.env` proxy (never embeds credentials). */
export function extractBackendProxyOrigin(profileContent, backend) {
  const env = resolveBareHostBackendEnv(profileContent, backend);
  const rawProxy = env?.HTTPS_PROXY || env?.HTTP_PROXY || '';
  if (!rawProxy) return '';
  try {
    const u = new URL(rawProxy);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname && !u.username && !u.password) {
      return u.origin;
    }
  } catch (err) { void err; }
  return '';
}

/** Extract sanitized `host:port` display hint matching `extractBackendProxyDisplay` for proxy-consistency checks. */
export function extractBackendProxyHost(profileContent, backend) {
  const origin = extractBackendProxyOrigin(profileContent, backend);
  if (!origin) return '';
  try { return new URL(origin).host || ''; } catch (err) { void err; return ''; }
}

export function subCredRef(backend, instance = 'default') {
  const inst = sanitizeInstance(instance);
  requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported cluster subscription backend: ${backend}`);
  const b = backend.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const i = inst.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `AGENT_STUDIO_SUB_AUTH_${b}_${i}`;
}

export function subMetaKey(backend, instance = 'default') {
  return `sub_auth_meta:${backend}:${sanitizeInstance(instance)}`;
}

export function parseJwtClaims(token) {
  if (typeof token !== 'string') return {};
  const parts = token.split('.');
  if (parts.length !== 3) return {};
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (err) {
    void err;
    return {};
  }
}

function normalizeEpochSec(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1_000_000_000_000 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return normalizeEpochSec(num);
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return 0;
}

export function parseRawSubscriptionAuth(backend, rawInput) {
  requireThat(SUB_AUTH_BACKENDS.includes(backend), 'invalid-backend', `unsupported subscription backend: ${backend}`);
  let doc = rawInput;
  if (typeof rawInput === 'string') {
    try { doc = JSON.parse(rawInput); }
    catch { throw new StudioError('invalid-subscription-auth', `${backend} auth file is not valid JSON`); }
  }
  if (!doc || typeof doc !== 'object') {
    throw new StudioError('invalid-subscription-auth', `${backend} auth payload must be a JSON object`);
  }

  if (backend === 'claude-code') {
    const oa = doc.claudeAiOauth && typeof doc.claudeAiOauth === 'object' ? doc.claudeAiOauth : doc;
    const accessToken = String(oa.accessToken ?? oa.access_token ?? oa.oauth_token ?? '').trim();
    requireThat(accessToken.length > 0, 'subscription-auth-missing', 'claude-code auth file contains no accessToken');
    const refreshToken = String(oa.refreshToken ?? oa.refresh_token ?? '').trim();
    const expiresAt = normalizeEpochSec(oa.expiresAt ?? oa.expires_at ?? doc.expiresAt);
    const scopes = Array.isArray(oa.scopes) ? oa.scopes.filter(s => typeof s === 'string') : undefined;
    return {
      backend,
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expires_at: expiresAt,
      account_id: '',
      email: String(oa.email ?? doc.email ?? '').trim(),
      auth_method: 'claude-oauth',
      ...(scopes ? { scopes } : {}),
    };
  }

  if (backend === 'codex') {
    const toks = doc.tokens && typeof doc.tokens === 'object' ? doc.tokens : doc;
    const accessToken = String(toks.access_token ?? doc.OPENAI_API_KEY ?? '').trim();
    requireThat(accessToken.length > 0, 'subscription-auth-missing', 'codex auth.json contains no access_token');
    const refreshToken = String(toks.refresh_token ?? '').trim();
    const claims = parseJwtClaims(accessToken);
    const idClaims = parseJwtClaims(String(toks.id_token ?? ''));
    const expiresAt = normalizeEpochSec(toks.expires_at ?? claims.exp);
    const accountId = String(toks.account_id ?? claims['https://api.openai.com/auth']?.chatgpt_account_id ?? '').trim();
    const email = String(idClaims.email ?? claims.email ?? '').trim();
    return {
      backend,
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expires_at: expiresAt,
      account_id: accountId,
      email,
      auth_method: toks.access_token ? 'chatgpt-oauth' : 'openai-api-key',
    };
  }

  // backend === 'agy'
  const tokObj = doc.token && typeof doc.token === 'object' ? doc.token : doc;
  const accessToken = String(tokObj.access_token ?? '').trim();
  requireThat(accessToken.length > 0, 'subscription-auth-missing', 'agy antigravity-oauth-token contains no access_token');
  const refreshToken = String(tokObj.refresh_token ?? '').trim();
  const expiresAt = normalizeEpochSec(tokObj.expiry ?? tokObj.expires_at ?? tokObj.expiry_date);
  return {
    backend,
    access_token: accessToken,
    token_type: String(tokObj.token_type ?? 'Bearer').trim() || 'Bearer',
    refresh_token: refreshToken,
    expires_at: expiresAt,
    account_id: '',
    email: String(doc.id_token_email ?? doc.email ?? '').trim(),
    auth_method: String(doc.auth_method ?? 'oauth-personal').trim() || 'oauth-personal',
  };
}

/** Build the wire-safe short-lived projection pushed to hosts via profile.sync (NEVER contains refresh_token!). */
export function toWireProjection(rec) {
  if (!rec || typeof rec.access_token !== 'string' || !rec.access_token.trim()) return null;
  const out = {
    access_token: rec.access_token.trim(),
    token_type: (typeof rec.token_type === 'string' && rec.token_type.trim()) ? rec.token_type.trim() : 'Bearer',
  };
  if (typeof rec.expires_at === 'number' && Number.isFinite(rec.expires_at) && rec.expires_at > 0) {
    out.expires_at = Math.floor(rec.expires_at);
  }
  if (typeof rec.account_id === 'string' && rec.account_id.trim()) out.account_id = rec.account_id.trim();
  if (typeof rec.email === 'string' && rec.email.trim()) out.email = rec.email.trim();
  if (typeof rec.auth_method === 'string' && rec.auth_method.trim()) out.auth_method = rec.auth_method.trim();
  return out;
}

/** Compute a non-secret digest fingerprint for a subscription_tokens map so sync digests rotate without leaking secrets. */
export function fingerprintSubscriptionTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return '';
  const keys = Object.keys(tokens).sort();
  if (keys.length === 0) return '';
  const h = createHash('sha256');
  for (const k of keys) {
    const t = tokens[k];
    if (!t?.access_token) continue;
    h.update(`${k}|${t.expires_at ?? 0}|${t.account_id ?? ''}|${t.email ?? ''}|`);
    h.update(createHash('sha256').update(String(t.access_token)).digest('hex').slice(0, 16));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 24);
}

/** Build Egress Gateway rules for Google Antigravity inference domains, honoring host's HTTP(S) proxy if configured. */
export function buildAgySandboxEgressRules(profileContent) {
  const upstream = extractBackendProxyOrigin(profileContent, 'agy');
  return AGY_EGRESS_DOMAINS.map(match => (
    upstream ? { match, action: 'upstream_proxy', upstream } : { match, action: 'direct' }
  ));
}

/** Merge explicit EgressRule objects ahead of catch-all `*` without overriding explicit user rules. */
export function mergeExplicitEgressRules(existingRules = [], extraRules = []) {
  const rules = Array.isArray(existingRules) ? existingRules.map(r => ({ ...r })) : [];
  if (!Array.isArray(extraRules) || extraRules.length === 0) return rules;
  const existingMatches = new Set(rules.map(r => String(r?.match ?? '').toLowerCase()));
  const additions = [];
  for (const r of extraRules) {
    const clean = String(r?.match ?? '').trim().toLowerCase();
    if (!clean || existingMatches.has(clean)) continue;
    existingMatches.add(clean);
    additions.push({ match: clean, action: r.action || 'direct', ...(r.upstream ? { upstream: r.upstream } : {}) });
  }
  if (additions.length === 0) return rules;
  const catchAllIdx = rules.findIndex(r => r?.match === '*');
  if (catchAllIdx >= 0) {
    return [...rules.slice(0, catchAllIdx), ...additions, ...rules.slice(catchAllIdx)];
  }
  return [...rules, ...additions, { match: '*', action: 'deny' }];
}

export const OPENAI_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const ANTHROPIC_OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
export const ANTHROPIC_CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

export function buildOAuthRefreshRequest(backend, refreshToken) {
  if (backend === 'codex') {
    return {
      url: OPENAI_OAUTH_TOKEN_URL,
      contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: OPENAI_CODEX_CLIENT_ID, refresh_token: refreshToken }).toString(),
    };
  }
  requireThat(backend === 'claude-code', 'invalid-backend', `unsupported HTTP OAuth refresh backend: ${backend}`);
  return {
    url: ANTHROPIC_OAUTH_TOKEN_URL,
    contentType: 'application/json',
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: ANTHROPIC_CLAUDE_CLIENT_ID, refresh_token: refreshToken }),
  };
}

export function parseOAuthRefreshResponse(backend, data, rec, nowSec = () => Math.floor(Date.now() / 1000)) {
  const accessToken = String(data?.access_token ?? '').trim();
  requireThat(accessToken.length > 0, 'subscription-refresh-failed', `${backend} refresh response missing access_token`);
  if (backend === 'codex') {
    const claims = parseJwtClaims(accessToken);
    const expiresAt = typeof claims.exp === 'number' && claims.exp > 0
      ? claims.exp
      : (typeof data.expires_in === 'number' ? nowSec() + Math.floor(data.expires_in) : rec.expires_at);
    return {
      access_token: accessToken,
      refresh_token: String(data?.refresh_token ?? '').trim() || rec.refresh_token,
      expires_at: expiresAt,
      account_id: String(claims['https://api.openai.com/auth']?.chatgpt_account_id ?? rec.account_id ?? '').trim(),
    };
  }
  const expiresAt = typeof data?.expires_in === 'number' && data.expires_in > 0 ? nowSec() + Math.floor(data.expires_in) : rec.expires_at;
  return { access_token: accessToken, refresh_token: String(data?.refresh_token ?? '').trim() || rec.refresh_token, expires_at: expiresAt };
}

export async function refreshCodexOAuthToken(rec, { fetchImpl = globalThis.fetch, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
  requireThat(typeof fetchImpl === 'function', 'fetch-unavailable', 'HTTPS fetch is unavailable for codex token refresh');
  const req = buildOAuthRefreshRequest('codex', rec.refresh_token);
  const resp = await fetchImpl(req.url, {
    method: 'POST', headers: { 'content-type': req.contentType }, body: req.body, signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status} from OpenAI OAuth token endpoint`);
    err.httpStatus = resp.status;
    if (resp.status >= 400 && resp.status < 500) err.oauthRejected = true;
    throw err;
  }
  return parseOAuthRefreshResponse('codex', await resp.json(), rec, nowSec);
}

export async function refreshClaudeOAuthToken(rec, { fetchImpl = globalThis.fetch, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
  requireThat(typeof fetchImpl === 'function', 'fetch-unavailable', 'HTTPS fetch is unavailable for claude-code token refresh');
  const req = buildOAuthRefreshRequest('claude-code', rec.refresh_token);
  const resp = await fetchImpl(req.url, {
    method: 'POST', headers: { 'content-type': req.contentType }, body: req.body, signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status} from Anthropic OAuth token endpoint`);
    err.httpStatus = resp.status;
    if (resp.status >= 400 && resp.status < 500) err.oauthRejected = true;
    throw err;
  }
  return parseOAuthRefreshResponse('claude-code', await resp.json(), rec, nowSec);
}
