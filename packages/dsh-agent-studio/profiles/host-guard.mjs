// IP-literal & hostname SSRF guard for Profile plugin sources and central outbound fetches (aligned with daemon/internal/syncer/net_guard.go).
import { lookup as dnsLookup } from 'node:dns/promises';
import { StudioError } from '../store.mjs';

const LOOPBACK_HOSTNAME = /^(?:localhost|.*\.localhost|metadata|metadata\.google\.internal|.*\.metadata\.google\.internal|metadata\.goog|metadata\.azure\.internal|metadata\.tencentyun\.com|metadata\.packet\.net|metadata\.platformequinix\.com|instance-data|instance-data\..*)$/i;

function parseStrictIPv4(raw) {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let ip = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    ip = ((ip << 8) | n) >>> 0;
  }
  return ip;
}

export function parseIPv6(rawHost) {
  let h = String(rawHost ?? '').toLowerCase().trim();
  const zoneIdx = h.indexOf('%');
  if (zoneIdx >= 0) h = h.slice(0, zoneIdx);
  if (!h || !h.includes(':')) return null;
  let tailGroups = [];
  if (h.includes('.')) {
    const lastColon = h.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseStrictIPv4(h.slice(lastColon + 1));
    if (v4 === null) return null;
    tailGroups = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    h = h.slice(0, lastColon);
    if (h === ':') h = '::';
    else if (h.endsWith(':')) h = `${h}:`;
    else if (!h) return null;
  }
  const dbl = h.split('::');
  if (dbl.length > 2) return null;
  const parsePart = s => {
    if (!s) return [];
    const out = [];
    for (const seg of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parsePart(dbl[0]);
  if (left === null) return null;
  if (dbl.length === 1) {
    const full = [...left, ...tailGroups];
    return full.length === 8 ? full : null;
  }
  const right = parsePart(dbl[1]);
  if (right === null) return null;
  const total = left.length + right.length + tailGroups.length;
  if (total >= 8) return null;
  return [...left, ...new Array(8 - total).fill(0), ...right, ...tailGroups];
}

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
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(h);
  if (bracketed) {
    h = bracketed[1];
  } else {
    const first = h.indexOf(':');
    if (first > 0 && first === h.lastIndexOf(':')) h = h.slice(0, first);
  }
  return h.replace(/\.+$/, '');
}

function isIPv4LoopbackOrMeta(ip) {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  const c = (ip >>> 8) & 0xff;
  const d = ip & 0xff;
  return a === 0 || a === 127 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a >= 224;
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

function isIPv6UnspecifiedOrLoopback(g) {
  return g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1);
}
function isIPv6MappedV4(g) { return g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff; }
function isIPv6CompatV4(g) { return g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0; }
function isIPv6LinkLocal(g) { return (g[0] & 0xffc0) === 0xfe80; }
function isIPv6ULA(g) { return (g[0] & 0xfe00) === 0xfc00; }
function isIPv6Multicast(g) { return (g[0] & 0xff00) === 0xff00; }
function isIPv6Discard(g) { return g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0; }
function isIPv6Nat64(g) {
  return g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001);
}

function isIPv6AwsImds(g) {
  return g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254;
}
function isIPv6SiteLocal(g) { return (g[0] & 0xffc0) === 0xfec0; }
function isIPv6Teredo(g) { return g[0] === 0x2001 && g[1] === 0x0000; }
function isIPv6Documentation(g) { return g[0] === 0x2001 && g[1] === 0x0db8; }
function isIPv6SixToFour(g) { return g[0] === 0x2002; }

function isIPv6LoopbackOrMeta(g) {
  if (isIPv6UnspecifiedOrLoopback(g) || isIPv6LinkLocal(g) || isIPv6SiteLocal(g) || isIPv6AwsImds(g)
    || isIPv6Teredo(g) || isIPv6Documentation(g) || isIPv6SixToFour(g) || isIPv6Multicast(g) || isIPv6Discard(g)) return true;
  if (isIPv6MappedV4(g)) return isIPv4LoopbackOrMeta(((g[6] << 16) | g[7]) >>> 0);
  return isIPv6CompatV4(g) || isIPv6Nat64(g);
}

function isIPv6NonPublic(g) {
  if (isIPv6UnspecifiedOrLoopback(g) || isIPv6LinkLocal(g) || isIPv6SiteLocal(g) || isIPv6ULA(g)
    || isIPv6Teredo(g) || isIPv6Documentation(g) || isIPv6SixToFour(g) || isIPv6Multicast(g) || isIPv6Discard(g)) return true;
  if (isIPv6MappedV4(g)) return isIPv4NonPublic(((g[6] << 16) | g[7]) >>> 0);
  return isIPv6CompatV4(g) || isIPv6Nat64(g);
}

export function isPrivateOrLoopbackPluginHost(hostPort) {
  const h = stripPortNormalized(hostPort);
  if (!h || LOOPBACK_HOSTNAME.test(h)) return true;
  if (/[:[\]]/.test(h)) {
    const v6 = parseIPv6(h);
    return v6 === null ? true : isIPv6NonPublic(v6);
  }
  const parsed = parseIPv4OrLegacy(h);
  if (!parsed) return false;
  return parsed.legacy || isIPv4NonPublic(parsed.ip);
}

export function isLoopbackOrMetadataPluginHost(hostPort) {
  const h = stripPortNormalized(hostPort);
  if (!h || LOOPBACK_HOSTNAME.test(h)) return true;
  if (/[:[\]]/.test(h)) {
    const v6 = parseIPv6(h);
    return v6 === null ? true : isIPv6LoopbackOrMeta(v6);
  }
  const parsed = parseIPv4OrLegacy(h);
  if (!parsed) return false;
  return parsed.legacy || isIPv4LoopbackOrMeta(parsed.ip);
}

function isIpLiteralHost(rawHost) {
  const h = stripPortNormalized(rawHost);
  if (!h) return false;
  if (/[:[\]]/.test(h)) return parseIPv6(h) !== null;
  return parseIPv4OrLegacy(h) !== null;
}

/**
 * Validate a central control-plane outbound HTTP(S) URL against SSRF, including DNS resolution checks.
 * Rejects loopback, link-local/IMDS, multicast, legacy/compat IPv6, and (unless allowPrivate) RFC1918/ULA.
 */
export async function assertSafeCentralUrl(rawUrl, {
  allowPrivate = false,
  allowHttp = false,
  skipDns = false,
  code = 'forge-egress-denied',
  lookupFn = dnsLookup,
} = {}) {
  let parsed;
  try { parsed = new URL(String(rawUrl ?? '').trim()); }
  catch { throw new StudioError(code, 'invalid target URL'); }
  const protoOk = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  if (!protoOk) throw new StudioError(code, allowHttp ? 'HTTP(S) URL required' : 'HTTPS required');
  if (parsed.username || parsed.password) throw new StudioError('secret-in-plain-value', 'target URL must not embed credentials');
  const host = parsed.hostname;
  if (isLoopbackOrMetadataPluginHost(host)) {
    throw new StudioError(code, `loopback or cloud metadata host forbidden: ${host}`);
  }
  if (!allowPrivate && isPrivateOrLoopbackPluginHost(host)) {
    throw new StudioError(code, `private or loopback host forbidden: ${host}`);
  }
  let resolvedIps = [];
  if (!skipDns && !isIpLiteralHost(host)) {
    let records;
    try {
      records = await lookupFn(host, { all: true, verbatim: true });
    } catch {
      throw new StudioError(code, `DNS resolution failed for host: ${host}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new StudioError(code, `DNS returned no addresses for host: ${host}`);
    }
    resolvedIps = records.map(r => String(r?.address ?? '').trim()).filter(Boolean);
    if (resolvedIps.length === 0) throw new StudioError(code, `DNS returned no valid addresses for host: ${host}`);
    for (const ip of resolvedIps) {
      if (isLoopbackOrMetadataPluginHost(ip)) {
        throw new StudioError(code, `host ${host} resolves to forbidden loopback/metadata IP`);
      }
      if (!allowPrivate && isPrivateOrLoopbackPluginHost(ip)) {
        throw new StudioError(code, `host ${host} resolves to forbidden private IP`);
      }
    }
  }
  return { url: parsed, resolvedIps };
}
