// DNS-rebinding-proof central HTTP(S) fetch helper (SEC-P1-5).
// Resolves & validates every target URL via `assertSafeCentralUrl`, then pins the underlying TCP socket
// directly to the validated IP (preserving TLS SNI & certificate verification) and strictly bounds response bytes.
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { StudioError } from '../store.mjs';
import { assertSafeCentralUrl } from './host-guard.mjs';

const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_TAIL_STREAM_BYTES = 16 * 1024 * 1024;

function toHeaders(rawHeaders) {
  const h = new Headers();
  for (const [k, v] of Object.entries(rawHeaders ?? {})) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) h.append(k, String(item));
    } else {
      h.set(k, String(v));
    }
  }
  return h;
}

/** Read a Web Fetch Response body strictly bounded to `maxBytes` (prefix or rolling tail). */
export async function readBoundedResponseText(resp, maxBytes = DEFAULT_MAX_BYTES, { keepTail = false } = {}) {
  if (!resp || resp.status === 304) return { body: '', truncated: false };
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let bufferedBytes = 0;
    let totalRead = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        totalRead += buf.length;
        if (keepTail) {
          chunks.push(buf);
          bufferedBytes += buf.length;
          while (bufferedBytes > Math.max(maxBytes * 2, 1024 * 1024) && chunks.length > 1) {
            bufferedBytes -= chunks.shift().length;
            truncated = true;
          }
          if (totalRead > MAX_TAIL_STREAM_BYTES) {
            truncated = true;
            try { await reader.cancel(); } catch (err) { void err; }
            break;
          }
        } else if (bufferedBytes + buf.length <= maxBytes) {
          chunks.push(buf);
          bufferedBytes += buf.length;
        } else {
          const take = Math.max(0, maxBytes - bufferedBytes);
          if (take > 0) chunks.push(buf.subarray(0, take));
          truncated = true;
          try { await reader.cancel(); } catch (err) { void err; }
          break;
        }
      }
    } finally {
      try { reader.releaseLock(); } catch (err) { void err; }
    }
    const combined = Buffer.concat(chunks);
    if (combined.length > maxBytes) {
      const sliced = keepTail ? combined.subarray(combined.length - maxBytes) : combined.subarray(0, maxBytes);
      return { body: sliced.toString('utf8'), truncated: true };
    }
    return { body: combined.toString('utf8'), truncated };
  }
  const rawBody = typeof resp.text === 'function' ? await resp.text() : '';
  const buf = Buffer.from(rawBody, 'utf8');
  if (buf.length <= maxBytes) return { body: rawBody, truncated: false };
  const sliced = keepTail ? buf.subarray(buf.length - maxBytes) : buf.subarray(0, maxBytes);
  return { body: sliced.toString('utf8'), truncated: true };
}

function pinnedNodeRequest({ url, pinnedIp, method, headers, body, signal, timeoutMs, maxBytes, keepTail, redirect }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const rawHost = url.hostname.replace(/^\[|\]$/g, '');
    const ipTarget = pinnedIp || rawHost;
    const family = isIP(ipTarget) || 4;
    const pinnedLookup = (_hostname, opts, cb) => {
      if (typeof opts === 'function') { opts(null, ipTarget, family); return; }
      if (opts?.all) cb(null, [{ address: ipTarget, family }]);
      else cb(null, ipTarget, family);
    };
    const reqHeaders = { ...headers, host: url.host };
    const bodyBuf = body === undefined || body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = String(bodyBuf.length);
    }
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const req = mod.request({
      protocol: url.protocol,
      hostname: rawHost,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: `${url.pathname || '/'}${url.search || ''}`,
      method,
      headers: reqHeaders,
      lookup: pinnedLookup,
      ...(isHttps && !isIP(rawHost) ? { servername: rawHost } : {}),
      timeout: timeoutMs,
    }, res => {
      const status = res.statusCode ?? 0;
      const respHeaders = toHeaders(res.headers);
      if (redirect === 'error' && [301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        done(new StudioError('forge-redirect-blocked', `unexpected redirect (${status})`));
        return;
      }
      if (status === 304) {
        res.resume();
        done(null, { ok: false, status, headers: respHeaders, text: async () => '', bodyText: '', truncated: false });
        return;
      }
      const chunks = [];
      let bufferedBytes = 0;
      let totalRead = 0;
      let truncated = false;
      const finish = () => {
        const combined = Buffer.concat(chunks);
        const finalBuf = combined.length > maxBytes
          ? (keepTail ? combined.subarray(combined.length - maxBytes) : combined.subarray(0, maxBytes))
          : combined;
        if (combined.length > maxBytes) truncated = true;
        const bodyText = finalBuf.toString('utf8');
        done(null, {
          ok: status >= 200 && status < 300,
          status,
          headers: respHeaders,
          text: async () => bodyText,
          bodyText,
          truncated,
        });
      };
      res.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalRead += buf.length;
        if (keepTail) {
          chunks.push(buf);
          bufferedBytes += buf.length;
          while (bufferedBytes > Math.max(maxBytes * 2, 1024 * 1024) && chunks.length > 1) {
            bufferedBytes -= chunks.shift().length;
            truncated = true;
          }
          if (totalRead > MAX_TAIL_STREAM_BYTES) {
            truncated = true;
            res.destroy();
            finish();
          }
        } else if (bufferedBytes + buf.length <= maxBytes) {
          chunks.push(buf);
          bufferedBytes += buf.length;
        } else {
          const take = Math.max(0, maxBytes - bufferedBytes);
          if (take > 0) chunks.push(buf.subarray(0, take));
          truncated = true;
          res.destroy();
          finish();
        }
      });
      res.on('end', finish);
      res.on('error', err => { if (truncated) finish(); else done(err); });
    });
    const onAbort = () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      req.destroy(err);
      done(err);
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    req.on('timeout', () => {
      const err = new Error('request timed out');
      err.name = 'AbortError';
      req.destroy(err);
      done(err);
    });
    req.on('error', err => done(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Perform a DNS-pinned, SSRF-guarded, response-size-bounded HTTP(S) request from central control plane.
 * When a custom `fetchImpl` is injected by tests, validates URL policy and delegates with bounded reading.
 */
export async function pinnedCentralFetch(rawUrl, {
  method = 'GET',
  headers = {},
  body,
  signal,
  timeoutMs = 15_000,
  maxBytes = DEFAULT_MAX_BYTES,
  keepTail = false,
  redirect = 'manual',
  allowPrivate = false,
  allowHttp = false,
  code = 'forge-egress-denied',
  lookupFn,
  fetchImpl = globalThis.fetch,
} = {}) {
  const isMockFetch = fetchImpl !== globalThis.fetch;
  const { url, resolvedIps } = await assertSafeCentralUrl(rawUrl, {
    allowPrivate,
    allowHttp,
    skipDns: isMockFetch && !lookupFn,
    code,
    ...(lookupFn ? { lookupFn } : {}),
  });
  if (isMockFetch) {
    const resp = await fetchImpl(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect,
      signal,
    });
    if (redirect === 'error' && [301, 302, 303, 307, 308].includes(resp.status)) {
      throw new StudioError('forge-redirect-blocked', `unexpected redirect (${resp.status})`);
    }
    const { body: bodyText, truncated } = await readBoundedResponseText(resp, maxBytes, { keepTail });
    return {
      ok: typeof resp.ok === 'boolean' ? resp.ok : (resp.status >= 200 && resp.status < 300),
      status: resp.status,
      headers: resp.headers ?? new Headers(),
      text: async () => bodyText,
      bodyText,
      truncated,
    };
  }
  const pinnedIp = resolvedIps[0] || url.hostname.replace(/^\[|\]$/g, '');
  return pinnedNodeRequest({
    url, pinnedIp, method, headers, body, signal, timeoutMs, maxBytes, keepTail, redirect,
  });
}
