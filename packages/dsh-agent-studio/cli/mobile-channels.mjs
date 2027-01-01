// Owner-only generic multi-channel access registry for mobile pairing & failover (Wave P).
// Stores ONLY non-secret origin URLs & labels in SQLite `deployment` KV (I1/I2); zero Tailscale coupling.
import { networkInterfaces } from 'node:os';
import { StudioError, fields, requireThat, text } from '../store.mjs';

const CHANNELS_KV_PREFIX = 'mobile_access_channels:';
const MAX_CUSTOM_CHANNELS = 8;
const MAX_ALT_IN_QR = 4;
const SKIP_IFACE_RE = /^(lo|docker\d*|br-|veth|virbr|cni|flannel|kube|tunl|tailscale)/i;

function kvKey(principal) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${CHANNELS_KV_PREFIX}${scope}`;
}

export function normalizeChannelOrigin(raw) {
  const trimmed = String(raw ?? '').trim();
  requireThat(trimmed.length > 0 && trimmed.length <= 256, 'invalid-input', 'channel origin is required (<= 256 chars)');
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new StudioError('invalid-input', `invalid channel origin URL: ${trimmed.slice(0, 80)}`);
  }
  requireThat(
    (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password,
    'invalid-input',
    'channel origin must be http(s) without embedded credentials',
  );
  requireThat(Boolean(u.hostname), 'invalid-input', 'channel origin missing hostname');
  return u.origin;
}

export function readSavedChannels(store, principal) {
  if (!store?.db) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(kvKey(principal));
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      let origin = '';
      try { origin = normalizeChannelOrigin(item.origin); } catch (err) {
        console.warn('agent-studio: ignoring malformed saved channel:', err?.message ?? err);
        continue;
      }
      const key = origin.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const label = typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 40)
        : new URL(origin).hostname;
      out.push({ origin, label, source: 'saved' });
    }
    return out.slice(0, MAX_CUSTOM_CHANNELS);
  } catch (err) {
    console.warn('agent-studio: readSavedChannels fallback:', err?.message ?? err);
    return [];
  }
}

export function saveAccessChannels(principal, input, { store } = {}) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  fields(input ?? {}, ['channels'], ['channels']);
  requireThat(Array.isArray(input.channels), 'invalid-input', 'channels must be an array');
  requireThat(input.channels.length <= MAX_CUSTOM_CHANNELS, 'invalid-input', `at most ${MAX_CUSTOM_CHANNELS} access channels allowed`);

  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < input.channels.length; i += 1) {
    const item = input.channels[i];
    requireThat(item && typeof item === 'object' && !Array.isArray(item), 'invalid-input', `channels[${i}] must be an object`);
    const origin = normalizeChannelOrigin(item.origin ?? item.url);
    const key = origin.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawLabel = item.label !== undefined && item.label !== null ? String(item.label).trim() : '';
    const label = rawLabel ? text(rawLabel, `channels[${i}].label`, 40) : new URL(origin).hostname;
    normalized.push({ origin, label });
  }

  store.db
    .prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(kvKey(principal), JSON.stringify(normalized));
  store?.audit?.(principal, 'mobile.channels.save', 'access_channels', 'saved', { count: normalized.length });
  return { channels: normalized.map(c => ({ ...c, source: 'saved' })) };
}

export function discoverLocalChannels({ loginOrigin = '', interfacesFn = networkInterfaces } = {}) {
  let port = '';
  if (loginOrigin) {
    try {
      const u = new URL(loginOrigin);
      // Do NOT synthesize unreachable `https://<lan-ip>` origins when behind an HTTPS reverse proxy
      // (LAN IPs lack TLS certs for the public hostname; saved custom channels cover HTTPS domains).
      if (u.protocol === 'https:') return [];
      port = u.port;
    } catch (err) {
      console.warn('agent-studio: discoverLocalChannels origin parse skipped:', err?.message ?? err);
    }
  }
  const nics = typeof interfacesFn === 'function' ? interfacesFn() : {};
  const seen = new Set();
  const out = [];
  for (const [iface, addrs] of Object.entries(nics ?? {})) {
    if (!iface || SKIP_IFACE_RE.test(iface)) continue;
    for (const addr of Array.isArray(addrs) ? addrs : []) {
      if (!addr || addr.internal || addr.family !== 'IPv4') continue;
      const ip = String(addr.address ?? '').trim();
      if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      const origin = `http://${ip}${port ? `:${port}` : ''}`;
      const key = origin.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ origin, label: `直连 (${iface})`, source: 'discovered' });
    }
  }
  return out;
}

export function listAccessChannels(principal, { store, loginOrigin = '', currentOrigin = '', interfacesFn = networkInterfaces } = {}) {
  const saved = readSavedChannels(store, principal);
  const merged = [];
  const seen = new Set();
  const pushUnique = entry => {
    if (!entry?.origin) return;
    let origin = '';
    try { origin = normalizeChannelOrigin(entry.origin); } catch (err) {
      console.warn('agent-studio: skipping invalid channel candidate:', err?.message ?? err);
      return;
    }
    const key = origin.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({
      origin,
      label: String(entry.label || new URL(origin).hostname).slice(0, 40),
      source: entry.source || 'discovered',
      is_https: origin.startsWith('https://'),
    });
  };

  for (const c of saved) pushUnique(c);
  if (currentOrigin) pushUnique({ origin: currentOrigin, label: currentOrigin.startsWith('https://') ? '当前 HTTPS 入口' : '当前访问入口', source: 'active' });
  if (loginOrigin) pushUnique({ origin: loginOrigin, label: '默认服务入口', source: 'default' });
  for (const d of discoverLocalChannels({ loginOrigin: loginOrigin || currentOrigin, interfacesFn })) pushUnique(d);

  return {
    channels: merged,
    custom_channels: saved.map(c => ({ origin: c.origin, label: c.label })),
  };
}

export function pickAltOrigins(channels, primaryOrigin, maxCount = MAX_ALT_IN_QR) {
  const primaryKey = String(primaryOrigin ?? '').trim().toLowerCase();
  const alts = [];
  for (const ch of Array.isArray(channels) ? channels : []) {
    const o = String(ch?.origin ?? '').trim();
    if (!o || o.toLowerCase() === primaryKey) continue;
    alts.push(o);
    if (alts.length >= maxCount) break;
  }
  return alts;
}
