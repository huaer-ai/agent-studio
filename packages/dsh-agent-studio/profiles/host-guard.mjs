// IP-literal & hostname SSRF guard for Profile plugin sources (aligned with daemon/internal/syncer/net_guard.go).

const LOOPBACK_HOSTNAME = /^(?:localhost|.*\.localhost)$/i;
const IPV6_LOOPBACK_OR_META = /^\[?(?:::1|::|0:0:0:0:0:0:0:[01]|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:)/i;
const IPV6_NON_PUBLIC = /^\[?(?:::1|::|0:0:0:0:0:0:0:[01]|fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:|ff[0-9a-f]{2}:|::ffff:)/i;

function parseLegacyIPv4Part(part) {
  if (!part) return null;
  let base = 10;
  let digits = part;
  if (/^0x/i.test(part)) {
    base = 16;
    digits = part.slice(2);
    if (!/^[0-9a-f]+$/i.test(digits)) return null;
  } else if (part.length > 1 && part[0] === '0') {
    base = 8;
    digits = part.slice(1);
    if (!/^[0-7]+$/.test(digits)) return null;
  } else if (!/^\d+$/.test(digits)) {
    return null;
  }
  const value = Number.parseInt(digits, base);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseIPv4OrLegacy(rawHost) {
  const h = String(rawHost ?? '').toLowerCase().trim().replace(/\.+$/, '');
  if (!h || /[:/[\]%]/.test(h)) return null;
  const parts = h.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const vals = parts.map(parseLegacyIPv4Part);
  if (vals.some(v => v === null)) return null;
  let ip;
  if (vals.length === 1) {
    if (vals[0] > 0xffffffff) return null;
    ip = vals[0];
  } else if (vals.length === 2) {
    if (vals[0] > 0xff || vals[1] > 0xffffff) return null;
    ip = ((vals[0] << 24) >>> 0) + vals[1];
  } else if (vals.length === 3) {
    if (vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xffff) return null;
    ip = (((vals[0] << 24) | (vals[1] << 16)) >>> 0) + vals[2];
  } else {
    if (vals.some(v => v > 0xff)) return null;
    ip = (((vals[0] << 24) | (vals[1] << 16) | (vals[2] << 8) | vals[3]) >>> 0);
  }
  const canonical = `${(ip >>> 24) & 0xff}.${(ip >>> 16) & 0xff}.${(ip >>> 8) & 0xff}.${ip & 0xff}`;
  return { ip, legacy: h !== canonical };
}

function stripPortNormalized(hostPort) {
  let h = String(hostPort ?? '').toLowerCase().trim();
  const colon = h.lastIndexOf(':');
  if (colon > 0 && !h.slice(colon + 1).includes(']')) h = h.slice(0, colon);
  return h.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isIPv4LoopbackOrMeta(ip) {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
}

function isIPv4NonPublic(ip) {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  const c = (ip >>> 8) & 0xff;
  return isIPv4LoopbackOrMeta(ip)
    || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

export function isPrivateOrLoopbackPluginHost(hostPort) {
  const h = stripPortNormalized(hostPort);
  if (!h || LOOPBACK_HOSTNAME.test(h) || IPV6_NON_PUBLIC.test(h)) return true;
  const parsed = parseIPv4OrLegacy(h);
  if (!parsed) return false;
  return parsed.legacy || isIPv4NonPublic(parsed.ip);
}

export function isLoopbackOrMetadataPluginHost(hostPort) {
  const h = stripPortNormalized(hostPort);
  if (!h || LOOPBACK_HOSTNAME.test(h) || IPV6_LOOPBACK_OR_META.test(h)) return true;
  const parsed = parseIPv4OrLegacy(h);
  if (!parsed) return false;
  return parsed.legacy || isIPv4LoopbackOrMeta(parsed.ip);
}
