// Central HTTP & WebSocket Preview Proxy implementing Mode 5A (isolated eTLD+1 domain) and
// Mode 5B (forced response-header CSP sandbox with opaque null Origin, no <iframe sandbox> reliance) (M5-D2, I14).
import http from 'node:http';
import { PREVIEW_LIMITS, PreviewIsolationMode } from './preview-service.mjs';

export const PREVIEW_PREFIX = '/__agent-studio-preview';
export const MODE_5A_COOKIE_NAME = '__Host-as_preview';
export const MODE_5B_CSP = 'sandbox allow-scripts allow-forms allow-downloads';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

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

function stripCookieName(rawHeader, name) {
  const kept = [];
  for (const part of String(rawHeader ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k && k !== name) kept.push(part.trim());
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
      const cleaned = stripCookieName(Array.isArray(val) ? val.join('; ') : val, MODE_5A_COOKIE_NAME);
      if (cleaned) out.cookie = cleaned;
      continue;
    }
    out[key] = val;
  }
  out.host = `127.0.0.1:${targetPort}`;
  return out;
}

/** Build downstream response headers enforcing Mode 5B forced CSP sandbox & Set-Cookie stripping (I14). */
export function sanitizeDownstreamHeaders(respHeaders, { mode }) {
  const out = {};
  for (const [rawKey, val] of Object.entries(respHeaders ?? {})) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (mode === PreviewIsolationMode.cspSandbox) {
      if (key === 'set-cookie' || key === 'content-security-policy' || key === 'content-security-policy-report-only') continue;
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
  const headers = sanitizeDownstreamHeaders({ 'content-type': 'text/plain; charset=utf-8' }, { mode });
  res.writeHead(status, headers);
  res.end(message);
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

    // Mode 5A one-time short-TTL handoff exchange -> sets __Host-as_preview HttpOnly Secure cookie and 302s to /.
    if (route.mode === PreviewIsolationMode.isolatedDomain && route.upstreamPath.startsWith(`${PREVIEW_PREFIX}/auth`)) {
      const parsed = new URL(route.upstreamPath, 'https://preview.local');
      const code = parsed.searchParams.get('code') ?? '';
      const cookieTok = previewService.exchangeHandoffCode(route.previewId, code);
      if (!cookieTok) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('invalid or expired handoff code'); return; }
      res.writeHead(302, {
        'set-cookie': `${MODE_5A_COOKIE_NAME}=${cookieTok}; HttpOnly; Secure; SameSite=Lax; Path=/`,
        location: '/',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }

    // Authenticate caller BEFORE touching target tunnel.
    if (route.mode === PreviewIsolationMode.isolatedDomain) {
      const cookies = parseCookies(req.headers.cookie);
      if (!previewService.verifyCookie(route.previewId, cookies.get(MODE_5A_COOKIE_NAME))) {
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
      const cleanHeaders = sanitizeDownstreamHeaders(proxyRes.headers, { mode: route.mode });
      res.writeHead(proxyRes.statusCode ?? 502, cleanHeaders);
      proxyRes.pipe(res);
    });
    res.on('close', () => { if (!res.writableEnded) { proxyReq.destroy(); muxStream.destroy(); } });
    proxyReq.on('timeout', () => { proxyReq.destroy(new Error('preview stream idle timeout')); });
    proxyReq.on('error', err => {
      if (!res.headersSent) writeMode5BSafeError(res, 502, `preview upstream error: ${err?.message ?? err}`, route.mode);
      else res.destroy();
    });
    req.pipe(proxyReq);
  }

  async function handleUpgrade(req, socket, head) {
    const route = resolvePreviewRoute(req, previewService.previewDomain);
    if (!route) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    if (/[\r\n]/.test(route.upstreamPath) || measureHeadersBytes(req.rawHeaders) > PREVIEW_LIMITS.maxHeaderBytes) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    if (route.mode === PreviewIsolationMode.isolatedDomain) {
      const cookies = parseCookies(req.headers.cookie);
      if (!previewService.verifyCookie(route.previewId, cookies.get(MODE_5A_COOKIE_NAME))) {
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

    let muxStream;
    try {
      muxStream = await previewService.openTargetStream(session);
    } catch (err) {
      void err;
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return;
    }
    session.activeSockets.add(socket);
    const untrack = () => session.activeSockets.delete(socket);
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
    socket.pipe(muxStream);
    muxStream.pipe(socket);
    socket.on('error', () => muxStream.destroy());
    muxStream.on('error', () => socket.destroy());
  }

  function mount(webServer, { listen = process.env.AGENT_STUDIO_PREVIEW_LISTEN } = {}) {
    const disposers = [
      webServer.register({ kind: 'prefix', path: PREVIEW_PREFIX, handler: handleHttp }),
      webServer.registerUpgrade({ path: PREVIEW_PREFIX, auth: 'anonymous', handler: handleUpgrade }),
    ];
    let standalone = null;
    const listenSpec = String(listen ?? '').trim();
    if (listenSpec && previewService.previewDomain) {
      const idx = listenSpec.lastIndexOf(':');
      const host = idx > 0 ? listenSpec.slice(0, idx).replace(/^\[|\]$/g, '') : '127.0.0.1';
      const port = idx > 0 ? Number(listenSpec.slice(idx + 1)) : Number(listenSpec);
      if (Number.isInteger(port) && port >= 0 && port <= 65535) {
        standalone = http.createServer((req, res) => { void handleHttp(req, res); });
        standalone.on('upgrade', (req, socket, head) => { void handleUpgrade(req, socket, head); });
        standalone.listen(port, host);
        disposers.push(() => { standalone?.closeAllConnections?.(); standalone?.close(); });
      }
    }
    return () => { for (const d of disposers) d?.(); };
  }

  return { handleHttp, handleUpgrade, mount };
}
