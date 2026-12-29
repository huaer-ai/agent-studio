// Central HTTP & WebSocket Preview Proxy implementing Mode 5A (isolated eTLD+1 domain) and
// Mode 5B (forced response-header CSP sandbox with opaque null Origin, no <iframe sandbox> reliance) (M5-D2, I14).
import { createHash } from 'node:crypto';
import http from 'node:http';
import { PREVIEW_LIMITS, PreviewIsolationMode, PreviewState } from './preview-service.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const UPGRADE_HANDSHAKE_TIMEOUT_MS = 10_000;

export const PREVIEW_PREFIX = '/__agent-studio-preview';
export const MODE_5A_COOKIE_NAME = '__Host-as_preview';
export const MODE_5A_LOCAL_COOKIE_NAME = 'as_preview_local';
export const MODE_5B_CSP = 'sandbox allow-scripts allow-forms allow-downloads';
const PREVIEW_COOKIE_NAMES = new Set([MODE_5A_COOKIE_NAME, MODE_5A_LOCAL_COOKIE_NAME]);
const PREVIEW_COOKIE_NAMES_LOWER = new Set([MODE_5A_COOKIE_NAME.toLowerCase(), MODE_5A_LOCAL_COOKIE_NAME.toLowerCase()]);

function previewCookieName(previewDomain) {
  return previewDomain === 'localhost' ? MODE_5A_LOCAL_COOKIE_NAME : MODE_5A_COOKIE_NAME;
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const ALLOWED_WS_101_HEADERS = new Set([
  'upgrade', 'connection', 'sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions',
]);

function filterMode5ASetCookie(val) {
  const arr = Array.isArray(val) ? val : [val];
  const kept = [];
  for (const raw of arr) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    const eq = s.indexOf('=');
    const cookieName = eq > 0 ? s.slice(0, eq).trim().toLowerCase() : '';
    if (PREVIEW_COOKIE_NAMES_LOWER.has(cookieName)) continue;
    if (/;\s*domain\s*=/i.test(s)) continue;
    kept.push(s);
  }
  return kept.length === 0 ? undefined : (Array.isArray(val) ? kept : kept[0]);
}

function parseCookies(rawHeader) {
  const map = new Map();
  for (const part of String(rawHeader ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !map.has(k)) map.set(k, v);
  }
  return map;
}

function stripCookieNames(rawHeader, names) {
  const kept = [];
  for (const part of String(rawHeader ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k && !names.has(k)) kept.push(part.trim());
  }
  return kept.join('; ');
}

function measureHeadersBytes(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return 0;
  let total = 0;
  for (const s of rawHeaders) total += Buffer.byteLength(String(s), 'utf8') + 2;
  return total;
}

/** Extract { mode, previewId, upstreamPath } from either Mode 5A Host subdomain or Mode 5B path prefix. */
export function resolvePreviewRoute(req, previewDomain) {
  const hostHeader = String(req.headers.host ?? '').trim().toLowerCase().replace(/:\d+$/, '');
  const rawUrl = String(req.url ?? '/');
  if (previewDomain && hostHeader.endsWith(`.${previewDomain}`)) {
    const sub = hostHeader.slice(0, -(previewDomain.length + 1));
    if (/^[a-z2-7]{20,40}$/.test(sub)) {
      return { mode: PreviewIsolationMode.isolatedDomain, previewId: sub, upstreamPath: rawUrl.startsWith('/') ? rawUrl : '/' };
    }
  }
  const m = rawUrl.match(/^\/__agent-studio-preview\/([a-z2-7]{20,40})(\/.*|\?.*)?$/);
  if (m) {
    let rest = m[2] ?? '/';
    if (rest.startsWith('?')) rest = `/${rest}`;
    return { mode: PreviewIsolationMode.cspSandbox, previewId: m[1], upstreamPath: rest || '/' };
  }
  return null;
}

/** Build upstream request headers with strict credential stripping (I10, I14). */
export function sanitizeUpstreamHeaders(reqHeaders, { mode, targetPort, isUpgrade = false }) {
  const out = {};
  for (const [rawKey, val] of Object.entries(reqHeaders ?? {})) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!isUpgrade && HOP_BY_HOP.has(key)) continue;
    if (key === 'authorization' || key === 'proxy-authorization') continue;
    if (key === 'cookie') {
      if (mode === PreviewIsolationMode.cspSandbox) continue; // Mode 5B unconditionally strips ALL cookies
      const cleaned = stripCookieNames(Array.isArray(val) ? val.join('; ') : val, PREVIEW_COOKIE_NAMES);
      if (cleaned) out.cookie = cleaned;
      continue;
    }
    out[key] = val;
  }
  out.host = `127.0.0.1:${targetPort}`;
  return out;
}

const MODE_5B_BLOCKED_RESPONSE_HEADERS = new Set([
  'set-cookie', 'content-security-policy', 'content-security-policy-report-only',
  'clear-site-data', 'report-to', 'nel', 'reporting-endpoints', 'strict-transport-security',
  'accept-ch', 'critical-ch', 'service-worker-allowed', 'origin-agent-cluster',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'permissions-policy', 'feature-policy', 'referrer-policy', 'x-content-type-options',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-expose-headers',
]);

/** Build downstream response headers enforcing Mode 5B forced CSP sandbox & origin-wide header stripping (I14). */
export function sanitizeDownstreamHeaders(respHeaders, { mode }) {
  const out = {};
  for (const [rawKey, val] of Object.entries(respHeaders ?? {})) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (mode === PreviewIsolationMode.cspSandbox) {
      if (MODE_5B_BLOCKED_RESPONSE_HEADERS.has(key)) continue;
    } else if (key === 'set-cookie') {
      const safe = filterMode5ASetCookie(val);
      if (safe !== undefined) out[key] = safe;
      continue;
    }
    out[key] = val;
  }
  if (mode === PreviewIsolationMode.cspSandbox) {
    // Unconditionally overwrite security headers on EVERY 2xx/3xx/4xx/5xx response (no allow-same-origin!).
    out['content-security-policy'] = MODE_5B_CSP;
    out['referrer-policy'] = 'no-referrer';
    out['x-content-type-options'] = 'nosniff';
    out['cross-origin-resource-policy'] = 'same-origin';
  }
  return out;
}

function writeMode5BSafeError(res, status, message, mode) {
  if (res.destroyed || res.writableEnded) return;
  const headers = sanitizeDownstreamHeaders({ 'content-type': 'text/plain; charset=utf-8' }, { mode });
  res.writeHead(status, headers);
  res.end(message);
}

function isAllowedUpgradeOrigin(req, route, previewDomain) {
  const rawOrigin = String(req.headers.origin ?? '').trim();
  if (!rawOrigin) return true;
  if (route.mode === PreviewIsolationMode.isolatedDomain) {
    if (previewDomain === 'localhost') {
      try {
        const u = new URL(rawOrigin);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        if (u.hostname.toLowerCase() !== `${route.previewId}.localhost`) return false;
        const reqHost = String(req.headers.host ?? '').trim().toLowerCase();
        return !reqHost || u.host.toLowerCase() === reqHost;
      } catch { return false; }
    }
    return rawOrigin.toLowerCase() === `https://${route.previewId}.${previewDomain}`;
  }
  if (rawOrigin === 'null') return true;
  const host = String(req.headers.host ?? '').trim().toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(rawOrigin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === host;
  } catch { return false; }
}

/**
 * Create HTTP and WebSocket Upgrade handlers for the central Preview Proxy (Mode 5A & Mode 5B).
 * Mounts cleanly on dsh's official `webServer.register` / `webServer.registerUpgrade` (N4).
 */
export function createPreviewProxy({ previewService, admit }) {
  async function handleHttp(req, res) {
    const route = resolvePreviewRoute(req, previewService.previewDomain);
    if (!route) { res.statusCode = 404; res.end('preview not found'); return; }
    if (measureHeadersBytes(req.rawHeaders) > PREVIEW_LIMITS.maxHeaderBytes) {
      writeMode5BSafeError(res, 431, 'request headers exceed 32 KiB limit', route.mode);
      return;
    }

    // Mode 5A one-time short-TTL handoff exchange -> sets host-only preview cookie and 302s to safe relative target.
    if (route.mode === PreviewIsolationMode.isolatedDomain && route.upstreamPath.startsWith(`${PREVIEW_PREFIX}/auth`)) {
      const parsed = new URL(route.upstreamPath, 'https://preview.local');
      const code = parsed.searchParams.get('code') ?? '';
      const rawNext = parsed.searchParams.get('next') ?? '/';
      const nextLoc = (rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.includes('\\') && !/[\r\n]/.test(rawNext)) ? rawNext : '/';
      const cookieTok = previewService.exchangeHandoffCode(route.previewId, code);
      if (!cookieTok) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('invalid or expired handoff code'); return; }
      const isLocal = previewService.previewDomain === 'localhost';
      const setCookie = isLocal
        ? `${MODE_5A_LOCAL_COOKIE_NAME}=${cookieTok}; HttpOnly; SameSite=Lax; Path=/`
        : `${MODE_5A_COOKIE_NAME}=${cookieTok}; HttpOnly; Secure; SameSite=Lax; Path=/`;
      res.writeHead(302, {
        'set-cookie': setCookie,
        location: nextLoc,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }

    // Authenticate caller BEFORE touching target tunnel.
    if (route.mode === PreviewIsolationMode.isolatedDomain) {
      const cookies = parseCookies(req.headers.cookie);
      const cookieName = previewCookieName(previewService.previewDomain);
      if (!previewService.verifyCookie(route.previewId, cookies.get(cookieName))) {
        res.writeHead(401, { 'content-type': 'text/plain' }); res.end('preview authentication required'); return;
      }
    } else {
      const verdict = admit?.(req);
      if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict) {
        const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
        writeMode5BSafeError(res, status, status === 401 ? 'unauthorized' : 'forbidden', route.mode);
        return;
      }
    }

    const resolved = previewService.resolveForProxy(route.previewId);
    if (resolved.status !== 200) {
      writeMode5BSafeError(res, resolved.status, resolved.code ?? 'preview closed', route.mode);
      return;
    }
    const { session } = resolved;
    const ctrl = new AbortController();
    res.on('close', () => ctrl.abort());

    let muxStream;
    try {
      muxStream = await previewService.openTargetStream(session, { signal: ctrl.signal });
    } catch (err) {
      const status = err?.code === 'preview-quota-exceeded' ? 429
        : err?.code === 'preview-closed' ? 410
        : err?.code === 'preview-port-forbidden' ? 403 : 503;
      writeMode5BSafeError(res, status, err?.message ?? 'preview target unavailable', route.mode);
      return;
    }
    if (res.destroyed || ctrl.signal.aborted) {
      try { muxStream.destroy(); } catch { /* ignore */ }
      return;
    }

    const upstreamHeaders = sanitizeUpstreamHeaders(req.headers, { mode: route.mode, targetPort: session.target_port });
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => muxStream;
    const proxyReq = http.request({
      agent,
      method: req.method,
      path: route.upstreamPath,
      headers: upstreamHeaders,
      timeout: PREVIEW_LIMITS.streamIdleMs,
    }, proxyRes => {
      if (res.destroyed || res.writableEnded) { proxyRes.destroy(); return; }
      proxyRes.on('error', () => { if (!res.destroyed) res.destroy(); });
      const cleanHeaders = sanitizeDownstreamHeaders(proxyRes.headers, { mode: route.mode });
      res.writeHead(proxyRes.statusCode ?? 502, cleanHeaders);
      proxyRes.pipe(res);
    });
    res.on('close', () => { if (!res.writableEnded) { proxyReq.destroy(); muxStream.destroy(); } });
    proxyReq.on('timeout', () => { proxyReq.destroy(new Error('preview stream idle timeout')); });
    proxyReq.on('error', err => {
      if (!res.headersSent) writeMode5BSafeError(res, 502, `preview upstream error: ${err?.message ?? err}`, route.mode);
      else if (!res.destroyed) res.destroy();
    });
    req.pipe(proxyReq);
  }

  function sanitizeUpgradeResponseHeaders(rawHead, mode, expectedAccept) {
    const text = rawHead.toString('latin1');
    const lines = text.split('\r\n');
    const statusLine = lines[0] ?? '';
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
    const rejectResp = code => {
      const cleanErr = sanitizeDownstreamHeaders({ 'content-type': 'text/plain; charset=utf-8' }, { mode });
      let resp = `HTTP/1.1 ${code} Upgrade Rejected\r\n`;
      for (const [k, v] of Object.entries(cleanErr)) resp += `${k}: ${v}\r\n`;
      resp += 'connection: close\r\n\r\n';
      return { ok: false, raw: resp };
    };
    if (statusCode !== 101) return rejectResp(statusCode >= 400 && statusCode <= 599 ? statusCode : 502);
    let out = 'HTTP/1.1 101 Switching Protocols\r\n';
    let hasUpgradeWs = false, hasConnUpgrade = false, acceptVal = '';
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      if (!ALLOWED_WS_101_HEADERS.has(k)) continue;
      const v = line.slice(idx + 1).trim().replace(/[\r\n]+/g, ' ');
      if (k === 'upgrade' && v.toLowerCase() === 'websocket') hasUpgradeWs = true;
      if (k === 'connection' && /\bupgrade\b/i.test(v)) hasConnUpgrade = true;
      if (k === 'sec-websocket-accept') acceptVal = v;
      out += `${k}: ${v}\r\n`;
    }
    if (!hasUpgradeWs || !hasConnUpgrade || (expectedAccept && acceptVal !== expectedAccept)) {
      return rejectResp(502);
    }
    out += '\r\n';
    return { ok: true, raw: out };
  }

  async function handleUpgrade(req, socket, head) {
    const route = resolvePreviewRoute(req, previewService.previewDomain);
    if (!route) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    if (/[\r\n]/.test(route.upstreamPath) || measureHeadersBytes(req.rawHeaders) > PREVIEW_LIMITS.maxHeaderBytes) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    const wsKey = String(req.headers['sec-websocket-key'] ?? '').trim();
    if (String(req.headers.upgrade ?? '').trim().toLowerCase() !== 'websocket' || !WS_KEY_RE.test(wsKey)) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    if (!isAllowedUpgradeOrigin(req, route, previewService.previewDomain)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    if (route.mode === PreviewIsolationMode.isolatedDomain) {
      const cookies = parseCookies(req.headers.cookie);
      const cookieName = previewCookieName(previewService.previewDomain);
      if (!previewService.verifyCookie(route.previewId, cookies.get(cookieName))) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
      }
    } else {
      const verdict = admit?.(req);
      if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
      }
    }
    const resolved = previewService.resolveForProxy(route.previewId);
    if (resolved.status !== 200) { socket.end(`HTTP/1.1 ${resolved.status} Gone\r\n\r\n`); socket.destroy(); return; }
    const { session } = resolved;

    const ctrl = new AbortController();
    const onSocketEarlyClose = () => ctrl.abort();
    socket.once('close', onSocketEarlyClose);
    let muxStream;
    try {
      muxStream = await previewService.openTargetStream(session, { signal: ctrl.signal });
    } catch (err) {
      socket.off('close', onSocketEarlyClose);
      const status = err?.code === 'preview-quota-exceeded' ? 429 : err?.code === 'preview-closed' ? 410 : 503;
      if (!socket.destroyed) { socket.end(`HTTP/1.1 ${status} Unavailable\r\n\r\n`); socket.destroy(); }
      return;
    }
    socket.off('close', onSocketEarlyClose);
    if (socket.destroyed || session.state !== PreviewState.active) {
      try { muxStream.destroy(); } catch { /* ignore */ }
      return;
    }
    // Track browser upgrade socket separately from muxStream so activeSockets quota is never double-counted (EXT-REL-11).
    if (!session.upgradeSockets) session.upgradeSockets = new Set();
    session.upgradeSockets.add(socket);
    const untrack = () => session.upgradeSockets.delete(socket);
    socket.once('close', untrack);
    socket.once('error', untrack);

    const headers = sanitizeUpstreamHeaders(req.headers, { mode: route.mode, targetPort: session.target_port, isUpgrade: true });
    let rawReq = `GET ${route.upstreamPath} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) { for (const item of v) rawReq += `${k}: ${String(item).replace(/[\r\n]+/g, ' ')}\r\n`; }
      else rawReq += `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}\r\n`;
    }
    rawReq += '\r\n';
    muxStream.write(rawReq);
    if (head && head.length > 0) muxStream.write(head);

    let headerBuf = Buffer.alloc(0);
    let handshakeDone = false;
    const clearHandshakeTimer = () => { if (hsTimer !== null) { clearTimeout(hsTimer); hsTimer = null; } };
    let hsTimer = setTimeout(() => {
      if (handshakeDone) return;
      handshakeDone = true;
      muxStream.off('data', onUpstreamData);
      if (!socket.destroyed) socket.end('HTTP/1.1 504 Gateway Timeout\r\nconnection: close\r\n\r\n');
      socket.destroy();
      muxStream.destroy();
    }, UPGRADE_HANDSHAKE_TIMEOUT_MS);
    hsTimer.unref?.();
    const onUpstreamData = chunk => {
      if (handshakeDone) return;
      headerBuf = Buffer.concat([headerBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const sepIdx = headerBuf.indexOf('\r\n\r\n');
      if (sepIdx < 0) {
        if (headerBuf.length > PREVIEW_LIMITS.maxHeaderBytes) {
          handshakeDone = true; clearHandshakeTimer(); muxStream.off('data', onUpstreamData);
          if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
          socket.destroy(); muxStream.destroy();
        }
        return;
      }
      handshakeDone = true; clearHandshakeTimer(); muxStream.off('data', onUpstreamData);
      const clean = sanitizeUpgradeResponseHeaders(headerBuf.subarray(0, sepIdx), route.mode, expectedAccept);
      const rest = headerBuf.subarray(sepIdx + 4);
      if (!clean.ok) {
        if (!socket.destroyed) socket.end(clean.raw);
        socket.destroy(); muxStream.destroy(); return;
      }
      if (!socket.destroyed) {
        socket.write(clean.raw);
        if (rest.length > 0) socket.write(rest);
        socket.pipe(muxStream); muxStream.pipe(socket);
      } else muxStream.destroy();
    };
    muxStream.on('data', onUpstreamData);
    socket.on('error', () => { clearHandshakeTimer(); if (!muxStream.destroyed) muxStream.destroy(); });
    muxStream.on('error', () => { clearHandshakeTimer(); if (!socket.destroyed) socket.destroy(); });
    muxStream.once('close', () => { clearHandshakeTimer(); if (!socket.destroyed) socket.destroy(); });
    socket.once('close', () => { clearHandshakeTimer(); if (!muxStream.destroyed) muxStream.destroy(); });
  }

  function mount(webServer, { listen = process.env.AGENT_STUDIO_PREVIEW_LISTEN } = {}) {
    const disposers = [
      webServer.register({ kind: 'prefix', path: PREVIEW_PREFIX, handler: handleHttp }),
      webServer.registerUpgrade({ path: PREVIEW_PREFIX, auth: 'anonymous', handler: handleUpgrade }),
    ];
    let standalone = null;
    const rawListen = String(listen ?? '').trim();
    const listenSpec = rawListen || (previewService.previewDomain === 'localhost' ? '127.0.0.1:0' : '');
    if (listenSpec && previewService.previewDomain) {
      const idx = listenSpec.lastIndexOf(':');
      const host = idx > 0 ? listenSpec.slice(0, idx).replace(/^\[|\]$/g, '') : '127.0.0.1';
      const port = idx > 0 ? Number(listenSpec.slice(idx + 1)) : Number(listenSpec);
      if (Number.isInteger(port) && port >= 0 && port <= 65535) {
        standalone = http.createServer((req, res) => { void handleHttp(req, res); });
        standalone.on('upgrade', (req, socket, head) => { void handleUpgrade(req, socket, head); });
        standalone.on('listening', () => {
          const addr = standalone.address();
          if (addr && typeof addr === 'object' && addr.port) previewService.setLocalPort?.(addr.port);
        });
        standalone.on('error', err => { console.warn('agent-studio preview listener error:', err?.message ?? err); });
        standalone.listen(port, host);
        disposers.push(() => { standalone?.closeAllConnections?.(); standalone?.close(); });
      }
    }
    return () => { for (const d of disposers) d?.(); };
  }

  return { handleHttp, handleUpgrade, mount };
}
