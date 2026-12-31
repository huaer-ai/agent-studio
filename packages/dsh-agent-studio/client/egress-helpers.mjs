// Pure Egress Gateway hostname & profile quick-allow helpers shared by profiles-tab.mjs and egress-denied-card.mjs.
// Inlined into profiles-tab.mjs and workspaces-tab.mjs via assets.mjs; top-level identifiers use `ed` / `ED_` prefix.

const ED_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ED_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ED_RESERVED_SUFFIXES = Object.freeze(['.local', '.internal', '.localhost', '.arpa', '.localdomain']);

export function edIsSafePublicHostname(raw) {
  const host = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253 || host === 'agent-studio.egress' || host.includes(':') || ED_IPV4_RE.test(host)) {
    return false;
  }
  if (!ED_HOST_RE.test(host)) return false;
  return !ED_RESERVED_SUFFIXES.some(sfx => host.endsWith(sfx));
}

export function edCanQuickAllow(entry) {
  return Boolean(entry && entry.reason === 'denied' && edIsSafePublicHostname(entry.host));
}

export function edValidateProxyUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const u = new URL(text);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null;
    return text;
  } catch (err) {
    void err;
    return null;
  }
}

export function edDetectProfileProxy(content) {
  const rules = Array.isArray(content?.egress_rules) ? content.egress_rules : [];
  for (const r of rules) {
    if (r?.action !== 'upstream_proxy') continue;
    const valid = edValidateProxyUrl(r.upstream);
    if (valid) return { upstream: valid, credential_ref: typeof r.credential_ref === 'string' && r.credential_ref.trim() ? r.credential_ref.trim() : '' };
  }
  const backends = content?.backends ?? {};
  for (const b of ['agy', 'opencode', 'claude-code', 'codex']) {
    const env = backends?.[b]?.env ?? {};
    const cand = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '';
    const valid = edValidateProxyUrl(cand);
    if (valid) return { upstream: valid, credential_ref: '' };
  }
  return null;
}

export function edApplyEgressRule(content, rawHost, action, upstream = '', credentialRef = '') {
  const host = String(rawHost ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!edIsSafePublicHostname(host)) throw new Error(`Unsafe or invalid hostname: ${rawHost}`);
  if (action !== 'direct' && action !== 'upstream_proxy') throw new Error(`Unsupported egress quick-allow action: ${action}`);
  const cleanUpstream = action === 'upstream_proxy' ? edValidateProxyUrl(upstream) : null;
  if (action === 'upstream_proxy' && !cleanUpstream) throw new Error('Invalid upstream proxy URL (expected http://host:port without embedded credentials)');
  const nextDoc = structuredClone(content && typeof content === 'object' ? content : {});
  const existing = Array.isArray(nextDoc.egress_rules) ? nextDoc.egress_rules.map(r => ({ ...r })) : [];
  const nextRule = action === 'upstream_proxy'
    ? { match: host, action: 'upstream_proxy', upstream: cleanUpstream, ...(credentialRef ? { credential_ref: credentialRef } : {}) }
    : { match: host, action: 'direct' };
  const filtered = existing.filter(r => String(r?.match ?? '').trim().toLowerCase().replace(/\.+$/, '') !== host);
  const starIdx = filtered.findIndex(r => String(r?.match ?? '').trim() === '*');
  if (starIdx >= 0) filtered.splice(starIdx, 0, nextRule);
  else filtered.push(nextRule, { match: '*', action: 'deny' });
  nextDoc.egress_rules = filtered;
  return nextDoc;
}

export function edCollectProfileDenied(profile, hosts = [], egressMap = {}) {
  if (!profile?.profile_id) return [];
  const hostIds = new Set(Array.isArray(profile.hosts) ? profile.hosts : []);
  for (const host of hosts) if (host?.profile_id === profile.profile_id && host.host_id) hostIds.add(host.host_id);
  const merged = new Map();
  for (const hid of hostIds) {
    const list = egressMap?.[hid]?.recent_denied;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!edCanQuickAllow(item)) continue;
      const key = String(item.host).trim().toLowerCase();
      const prev = merged.get(key);
      if (!prev) merged.set(key, { ...item, host: key, count: Number(item.count || 1) });
      else {
        prev.count += Number(item.count || 1);
        if (String(item.timestamp || '') > String(prev.timestamp || '')) prev.timestamp = item.timestamp;
      }
    }
  }
  return [...merged.values()].sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}
