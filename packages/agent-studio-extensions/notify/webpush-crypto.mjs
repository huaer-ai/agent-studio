// Pure Node.js zero-dependency RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) WebPush & SSRF Guard (M7, I17, F14).
import {
  createCipheriv, createDecipheriv, createECDH, createHmac, createPrivateKey,
  generateKeyPairSync, randomBytes, sign as cryptoSign,
} from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { StudioError, isPrivateOrLoopbackPluginHost, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';
import { MOBILE_PWA_PREFIX, NOTIFY_LIMITS } from './constants.mjs';

export const toB64Url = buf => Buffer.from(buf).toString('base64url');
export const fromB64Url = str => Buffer.from(String(str ?? ''), 'base64url');

/** Generate a P-256 ECDSA VAPID keypair (RFC 8292). */
export function generateVapidKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = fromB64Url(jwk.x);
  const y = fromB64Url(jwk.y);
  const rawPublic = Buffer.concat([Buffer.from([0x04]), x, y]); // 65-byte uncompressed SEC1 point
  return {
    publicKeyBase64Url: toB64Url(rawPublic),
    privateKeyJwk: jwk,
  };
}

/** Sign an RFC 8292 ES256 VAPID Authorization header (`vapid t=<jwt>, k=<pub>`). */
export function buildVapidAuthHeader({ audience, subject = 'mailto:owner@agent-studio.local', publicKeyBase64Url, privateKeyJwk, nowSec = Math.floor(Date.now() / 1000), ttlSec = 900 }) {
  const header = toB64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = toB64Url(JSON.stringify({ aud: audience, exp: nowSec + ttlSec, sub: subject }));
  const signingInput = `${header}.${payload}`;
  const keyObj = createPrivateKey({ key: privateKeyJwk, format: 'jwk' });
  const sig = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), { key: keyObj, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${toB64Url(sig)}, k=${publicKeyBase64Url}`;
}

function hkdfExtract(salt, ikm) {
  return createHmac('sha256', salt).update(ikm).digest();
}

function hkdfExpand(prk, info, length) {
  // RFC 5869 single-block expand (length <= 32 for RFC 8291).
  return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([0x01])])).digest().subarray(0, length);
}

/**
 * Encrypt a UTF-8 WebPush payload strictly per RFC 8291 (`Content-Encoding: aes128gcm`).
 * Returns binary body: `salt(16) || rs(4) || idlen(1) || as_public(65) || ciphertext || tag(16)`.
 */
export function encryptWebPushPayload({ payloadJson, p256dhBase64Url, authSecretBase64Url }) {
  const plaintext = Buffer.from(typeof payloadJson === 'string' ? payloadJson : JSON.stringify(payloadJson), 'utf8');
  requireThat(plaintext.length <= NOTIFY_LIMITS.maxPushPayloadBytes, 'payload-too-large', 'push payload exceeds 1 KiB minimization limit');
  const uaPublic = fromB64Url(p256dhBase64Url);
  const authSecret = fromB64Url(authSecretBase64Url);
  requireThat(uaPublic.length === 65 && uaPublic[0] === 0x04, 'invalid-input', 'invalid p256dh public key');
  requireThat(authSecret.length === 16, 'invalid-input', 'invalid WebPush auth secret');

  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // 65 bytes uncompressed
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = hkdfExpand(hkdfExtract(authSecret, ecdhSecret), keyInfo, 32);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]); // RFC 8188 final record delimiter
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext, tag]);
}

/** Inverse RFC 8291 decryption helper (for cryptographic round-trip verification in E28). */
export function decryptWebPushPayload({ body, uaPrivateKeyBuf, uaPublicKeyBuf, authSecretBase64Url }) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const idlen = buf.readUInt8(20);
  const asPublic = buf.subarray(21, 21 + idlen);
  const enc = buf.subarray(21 + idlen);
  const ciphertext = enc.subarray(0, enc.length - 16);
  const tag = enc.subarray(enc.length - 16);

  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivateKeyBuf);
  const ecdhSecret = ecdh.computeSecret(asPublic);
  const authSecret = fromB64Url(authSecretBase64Url);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublicKeyBuf, asPublic]);
  const ikm = hkdfExpand(hkdfExtract(authSecret, ecdhSecret), keyInfo, 32);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  requireThat(end >= 0 && padded[end] === 0x02, 'invalid-input', 'invalid RFC 8188 padding delimiter');
  return padded.subarray(0, end).toString('utf8');
}

function isForbiddenIp(rawIp) {
  const ip = String(rawIp ?? '').trim();
  if (!ip) return true;
  if (!net.isIP(ip)) return true;
  return isPrivateOrLoopbackPluginHost(ip);
}

/** Resolve and validate a WebPush/IM webhook endpoint URL against SSRF, returning pinned IP(s) to defeat DNS rebinding. */
export async function resolvePinnedPushEndpoint(rawUrl, { lookup = dnsLookup, skipDnsForTest = false } = {}) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); }
  catch { throw new StudioError('notify-endpoint-forbidden', 'invalid push endpoint URL'); }
  requireThat(u.protocol === 'https:', 'notify-endpoint-forbidden', 'push endpoint must use https://');
  requireThat(!u.username && !u.password, 'notify-endpoint-forbidden', 'push endpoint must not include credentials');
  requireThat(!u.port || u.port === '443', 'notify-endpoint-forbidden', 'push endpoint must use standard port 443');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  requireThat(Boolean(host) && !host.endsWith('.local') && !host.endsWith('.internal') && !isPrivateOrLoopbackPluginHost(host), 'notify-endpoint-forbidden', 'private/local push endpoint forbidden');
  if (net.isIP(host)) {
    requireThat(!isForbiddenIp(host), 'notify-endpoint-forbidden', `forbidden IP push endpoint: ${host}`);
    return { url: u.toString(), pinnedIp: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  if (!skipDnsForTest) {
    let addrs;
    try { addrs = await lookup(host, { all: true, verbatim: true }); }
    catch { throw new StudioError('notify-endpoint-forbidden', `unable to resolve push endpoint host ${host}`); }
    requireThat(Array.isArray(addrs) && addrs.length > 0, 'notify-endpoint-forbidden', 'push endpoint resolved no addresses');
    for (const entry of addrs) {
      requireThat(!isForbiddenIp(entry.address), 'notify-endpoint-forbidden', `push endpoint resolved to private/forbidden IP ${entry.address}`);
    }
    const first = addrs[0];
    return { url: u.toString(), pinnedIp: first.address, family: net.isIPv6(first.address) ? 6 : 4 };
  }
  return { url: u.toString(), pinnedIp: null, family: 0 };
}

/** Validate a WebPush endpoint URL against SSRF (HTTPS-only, public non-private IP only; F14, I17). */
export async function validatePushEndpoint(rawUrl, opts = {}) {
  const { url } = await resolvePinnedPushEndpoint(rawUrl, opts);
  return url;
}

/** Execute an HTTPS POST pinning the TCP connection directly to the validated IP (preserves TLS SNI & Host header, eliminates DNS rebinding TOCTOU). */
export function pinnedHttpsPost({ url, pinnedIp, family, headers, body, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const bareHost = u.hostname.replace(/^\[|\]$/g, '');
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    const req = https.request({
      protocol: u.protocol,
      hostname: bareHost,
      port: u.port ? Number(u.port) : 443,
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      ...(net.isIP(bareHost) === 0 ? { servername: bareHost } : {}),
      headers: { ...headers, 'content-length': String(bodyBuf.length) },
      timeout: timeoutMs,
      ...(pinnedIp ? { lookup: (_host, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        const all = typeof opts === 'object' && opts?.all === true;
        if (all) fn(null, [{ address: pinnedIp, family: family || (net.isIPv6(pinnedIp) ? 6 : 4) }]);
        else fn(null, pinnedIp, family || (net.isIPv6(pinnedIp) ? 6 : 4));
      } } : {}),
    }, res => {
      // Bound response reading strictly (never drain unbounded upstream bodies; EXT-SEC-13); reject redirects.
      const status = res.statusCode ?? 0;
      let drained = 0;
      res.on('data', chunk => {
        drained += chunk.length;
        if (drained > 4096) res.destroy();
      });
      res.on('error', err => { void err; });
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.destroy();
        reject(new StudioError('notify-endpoint-forbidden', `redirect blocked (${status})`));
        return;
      }
      resolve({ status, ok: status >= 200 && status < 300 });
    });
    req.on('timeout', () => { req.destroy(new Error('outbound notify request timed out')); });
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

/**
 * Construct a strictly minimized, zero-secret WebPush notification payload (I17).
 * NEVER includes raw shell commands, diffs, file contents, tokens, or env vars!
 */
export function buildMinimalPushPayload(event = {}) {
  const runId = String(event.run_id ?? '').slice(0, 100);
  const approvalId = String(event.approval_id ?? '').slice(0, 100);
  const qs = new URLSearchParams();
  if (runId) qs.set('run_id', runId);
  if (approvalId) qs.set('approval_id', approvalId);
  const path = `${MOBILE_PWA_PREFIX}/${qs.toString() ? `?${qs.toString()}` : ''}`;
  const clean = s => redactForgeSecrets(stripUnsafeText(String(s ?? ''))).trim();
  const payload = {
    type: String(event.type ?? 'approval_required').slice(0, 40),
    event_id: String(event.event_id ?? '').slice(0, 100),
    run_id: runId,
    approval_id: approvalId,
    workspace_name: clean(event.workspace_name).slice(0, 80),
    host_name: clean(event.host_name).slice(0, 80),
    tool_name: clean(event.tool_name).slice(0, 60),
    ...(event.expires_at ? { expires_at: String(event.expires_at).slice(0, 40) } : {}),
    path,
  };
  return payload;
}

/** Send an encrypted RFC 8291/8292 WebPush notification via IP-pinned HTTPS (eliminates DNS rebinding TOCTOU). */
export async function sendWebPush({ subscription, payload, vapid, fetchImpl = globalThis.fetch, ttlSec = 300, skipDnsForTest }) {
  const skip = skipDnsForTest ?? (fetchImpl !== globalThis.fetch);
  const { url: safeEndpoint, pinnedIp, family } = await resolvePinnedPushEndpoint(subscription.endpoint, { skipDnsForTest: skip });
  const u = new URL(safeEndpoint);
  const authHeader = buildVapidAuthHeader({
    audience: `${u.protocol}//${u.host}`,
    publicKeyBase64Url: vapid.publicKeyBase64Url,
    privateKeyJwk: vapid.privateKeyJwk,
  });
  const encrypted = encryptWebPushPayload({
    payloadJson: JSON.stringify(payload),
    p256dhBase64Url: subscription.p256dh,
    authSecretBase64Url: subscription.auth_secret,
  });
  const headers = {
    Authorization: authHeader,
    TTL: String(ttlSec),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Urgency: 'high',
  };
  if (fetchImpl === globalThis.fetch && pinnedIp) {
    const res = await pinnedHttpsPost({ url: safeEndpoint, pinnedIp, family, headers, body: encrypted });
    return { status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410 };
  }
  const res = await fetchImpl(safeEndpoint, {
    method: 'POST',
    headers,
    body: encrypted,
    redirect: 'error',
  });
  return { status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410 };
}
