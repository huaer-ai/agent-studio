// Real headless Chromium visual screenshot & runtime-error capture for Port Preview (`preview.screenshot`).
// Uses ephemeral loopback HTTP bridge over `previews.openTargetStream` + CDP `Page.captureScreenshot` in RAM
// (zero temp files -> works under strict snap/AppArmor confinement) with airtight Fetch allowlist against SSRF.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, readdirSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StudioError, requireThat, text } from '../store.mjs';
import { sanitizePreviewPath } from './preview-inspect.mjs';
import {
  buildChromiumLaunchConfig, createEphemeralChromiumProfileDir,
  removeEphemeralChromiumProfileDir, startCaptureProxy,
} from './preview-screenshot-proxy.mjs';

export const PREVIEW_SCREENSHOT_VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1280, height: 800, mobile: false }),
  tablet: Object.freeze({ width: 768, height: 1024, mobile: false }),
  mobile: Object.freeze({ width: 390, height: 844, mobile: true }),
});

const MAX_CONCURRENT_CAPTURES = 2;
const MAX_PNG_BYTES = 1500 * 1024;
const CAPTURE_TIMEOUT_MS = 20_000;
const DEVTOOLS_START_TIMEOUT_MS = 12_000;
const NAVIGATE_WAIT_MS = 7_000;
const MAX_CONSOLE_ERRORS = 15;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'authorization',
]);

let activeCaptures = 0;

function isExecutable(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Discover a local Chromium/Chrome executable on the central host (returns null if none installed). */
export function findChromiumBinary(override = process.env.AGENT_STUDIO_CHROMIUM_BIN) {
  if (override && isExecutable(override)) return override;
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const bin of candidates) {
    if (isExecutable(bin)) return bin;
  }
  const pwRoot = join(homedir(), '.cache', 'ms-playwright');
  try {
    const entries = readdirSync(pwRoot).filter(n => n.startsWith('chromium-')).sort().reverse();
    for (const dir of entries.slice(0, 4)) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux-arm64/chrome']) {
        const full = join(pwRoot, dir, rel);
        if (isExecutable(full)) return full;
      }
    }
  } catch { /* playwright cache absent */ }
  return null;
}

/** Strict SSRF allowlist: Chromium may ONLY fetch the ephemeral loopback preview bridge or inline data/blob URLs. */
export function isAllowedCaptureUrl(rawUrl, localPort) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return false;
  if (s === 'about:blank' || s.startsWith('data:') || s.startsWith('blob:')) return true;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && Number(u.port) === Number(localPort);
  } catch {
    return false;
  }
}

function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** Ephemeral 127.0.0.1 HTTP server tunneling requests strictly through `previews.openTargetStream(session)`. */
async function startEphemeralPreviewBridge(session, previews) {
  const activeSockets = new Set();
  const server = http.createServer(async (req, res) => {
    if (!isLoopbackAddr(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    const ctrl = new AbortController();
    res.on('close', () => ctrl.abort());
    let muxStream;
    try {
      muxStream = await previews.openTargetStream(session, { signal: ctrl.signal });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`preview upstream unavailable: ${err?.message ?? err}`);
      }
      return;
    }
    if (typeof muxStream.setTimeout !== 'function') muxStream.setTimeout = () => muxStream;
    if (typeof muxStream.setNoDelay !== 'function') muxStream.setNoDelay = () => muxStream;
    if (typeof muxStream.setKeepAlive !== 'function') muxStream.setKeepAlive = () => muxStream;
    const upstreamHeaders = {};
    for (const [rawKey, val] of Object.entries(req.headers ?? {})) {
      if (val === undefined) continue;
      const key = rawKey.toLowerCase();
      if (HOP_BY_HOP.has(key)) continue;
      upstreamHeaders[key] = val;
    }
    upstreamHeaders.host = `127.0.0.1:${session.target_port}`;
    upstreamHeaders.connection = 'close';
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => muxStream;
    const proxyReq = http.request({
      agent,
      method: req.method || 'GET',
      path: req.url || '/',
      headers: upstreamHeaders,
      timeout: 7000,
    }, proxyRes => {
      const clean = {};
      for (const [k, v] of Object.entries(proxyRes.headers ?? {})) {
        if (v === undefined) continue;
        const lk = k.toLowerCase();
        if (HOP_BY_HOP.has(lk) || lk === 'set-cookie') continue;
        clean[lk] = v;
      }
      clean.connection = 'close';
      res.writeHead(proxyRes.statusCode ?? 502, clean);
      proxyRes.pipe(res);
    });
    res.on('close', () => { if (!res.writableEnded) { proxyReq.destroy(); muxStream.destroy(); } });
    proxyReq.on('timeout', () => proxyReq.destroy(new Error('preview bridge timeout')));
    proxyReq.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`preview bridge error: ${err?.message ?? err}`);
      } else {
        res.destroy();
      }
    });
    req.pipe(proxyReq);
  });
  server.on('connection', sock => {
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const close = () => new Promise(resolve => {
    for (const sock of activeSockets) { try { sock.destroy(); } catch (e) { void e; } }
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  return { port, close };
}

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const listeners = new Set();
    const failAll = err => {
      for (const [, p] of pending) p.reject(err);
      pending.clear();
    };
    ws.addEventListener('open', () => {
      const send = (method, params = {}, sessionId = undefined) => new Promise((res, rej) => {
        if (ws.readyState !== WebSocket.OPEN) { rej(new Error('CDP socket closed')); return; }
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
      const onEvent = fn => { listeners.add(fn); return () => listeners.delete(fn); };
      const close = () => { try { ws.close(); } catch (e) { void e; } };
      resolve({ send, onEvent, close });
    }, { once: true });
    ws.addEventListener('error', () => {
      const err = new Error('CDP WebSocket connection failed');
      failAll(err);
      reject(err);
    }, { once: true });
    ws.addEventListener('close', () => failAll(new Error('CDP WebSocket closed')));
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP command failed'));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const fn of listeners) {
          try { fn(msg); } catch (e) { void e; }
        }
      }
    });
  });
}

function formatConsoleArg(arg) {
  if (!arg) return '';
  if (typeof arg.value === 'string' || typeof arg.value === 'number' || typeof arg.value === 'boolean') return String(arg.value);
  if (arg.description) return String(arg.description);
  return arg.type ? `[${arg.type}]` : '';
}

async function runChromiumCapture({ bin, localPort, path, width, height, mobile, fullPage, waitMs, signal }) {
  const proxy = await startCaptureProxy(localPort);
  const userDataDir = createEphemeralChromiumProfileDir();
  const { args, env } = buildChromiumLaunchConfig({ proxyPort: proxy.port, userDataDir, width, height });
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], env });
  let cdp = null;
  let killed = false;
  const killProc = () => {
    if (killed) return;
    killed = true;
    try { proc.kill('SIGTERM'); } catch (e) { void e; }
    const hard = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { void e; } }, 400);
    hard.unref?.();
  };
  const onAbort = () => killProc();
  signal?.addEventListener?.('abort', onAbort, { once: true });

  const overallTimer = setTimeout(() => killProc(), CAPTURE_TIMEOUT_MS);
  overallTimer.unref?.();

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        if (err) reject(err);
        else resolve(val);
      };
      const t = setTimeout(() => done(new Error(`Chromium DevTools startup timed out: ${stderr.slice(-240)}`)), DEVTOOLS_START_TIMEOUT_MS);
      t.unref?.();
      proc.once('error', err => done(err));
      proc.once('exit', code => {
        const hint = /no usable sandbox|zygote/i.test(stderr) ? ' (set AGENT_STUDIO_CHROMIUM_NO_SANDBOX=1 if running inside a restricted container)' : '';
        done(new Error(`Chromium exited (${code})${hint}: ${stderr.slice(-240)}`));
      });
      proc.stderr.on('data', chunk => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8192) stderr = stderr.slice(-4096);
        const m = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
        if (m) done(null, m[1]);
      });
    });

    cdp = await createCdpClient(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sendS = (method, params = {}) => cdp.send(method, params, sessionId);

    const consoleErrors = [];
    let blockedExternal = 0;
    let loadResolve = null;
    const loadPromise = new Promise(res => { loadResolve = res; });

    cdp.onEvent(msg => {
      if (msg.method === 'Target.attachedToTarget') {
        const childId = msg.params?.targetInfo?.targetId;
        const childSid = msg.params?.sessionId;
        if (childId && childId !== targetId) {
          blockedExternal += 1;
          const onTargetErr = err => { if (!killed) console.warn('agent-studio: preview screenshot target cleanup:', err?.message ?? err); };
          void cdp.send('Target.closeTarget', { targetId: childId }).catch(onTargetErr);
          if (childSid) void cdp.send('Target.detachFromTarget', { sessionId: childSid }).catch(onTargetErr);
        }
        return;
      }
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Page.loadEventFired') { loadResolve?.(); return; }
      if (msg.method === 'Fetch.requestPaused') {
        const reqId = msg.params?.requestId;
        const reqUrl = msg.params?.request?.url ?? '';
        const onFetchErr = err => {
          if (!killed) console.warn('agent-studio: preview screenshot fetch handler:', err?.message ?? err);
        };
        if (isAllowedCaptureUrl(reqUrl, localPort)) {
          void sendS('Fetch.continueRequest', { requestId: reqId }).catch(onFetchErr);
        } else {
          blockedExternal += 1;
          void sendS('Fetch.failRequest', { requestId: reqId, errorReason: 'BlockedByClient' }).catch(onFetchErr);
        }
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && consoleErrors.length < MAX_CONSOLE_ERRORS) {
        const kind = msg.params?.type;
        if (kind === 'error' || kind === 'warning') {
          const textMsg = (msg.params?.args ?? []).map(formatConsoleArg).filter(Boolean).join(' ').trim();
          if (textMsg) consoleErrors.push({ kind: kind === 'warning' ? 'warn' : 'console', message: textMsg.slice(0, 320) });
        }
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown' && consoleErrors.length < MAX_CONSOLE_ERRORS) {
        const d = msg.params?.exceptionDetails;
        const textMsg = d?.exception?.description || d?.text || 'Uncaught exception';
        consoleErrors.push({ kind: 'exception', message: String(textMsg).slice(0, 320) });
        return;
      }
      if (msg.method === 'Log.entryAdded' && consoleErrors.length < MAX_CONSOLE_ERRORS) {
        const entry = msg.params?.entry;
        if (entry?.level === 'error' && entry?.text && !String(entry.text).includes('ERR_BLOCKED_BY_CLIENT')) {
          consoleErrors.push({ kind: entry.source || 'log', message: String(entry.text).slice(0, 320) });
        }
      }
    });

    await Promise.all([
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      sendS('Page.enable'),
      sendS('Runtime.enable'),
      sendS('Log.enable'),
      sendS('Fetch.enable', { patterns: [{ urlPattern: '*' }] }),
      sendS('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    ]);

    const targetUrl = `http://127.0.0.1:${localPort}${path}`;
    await sendS('Page.navigate', { url: targetUrl });
    await Promise.race([
      loadPromise,
      new Promise(r => { const t = setTimeout(r, NAVIGATE_WAIT_MS); t.unref?.(); }),
    ]);
    if (waitMs > 0) await new Promise(r => { const t = setTimeout(r, waitMs); t.unref?.(); });

    let dom = { domTitle: '', headings: [], brokenImages: 0, textExcerpt: '' };
    try {
      const ev = await sendS('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => ({
          domTitle: String(document.title || '').slice(0, 160),
          headings: [...document.querySelectorAll('h1,h2,h3')].map(e => (e.textContent || '').trim()).filter(Boolean).slice(0, 6),
          brokenImages: [...document.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth === 0).length,
          textExcerpt: String(document.body?.innerText || '').replace(/\\s+\\n/g, '\\n').trim().slice(0, 1200),
        }))()`,
      });
      if (ev?.result?.value && typeof ev.result.value === 'object') dom = ev.result.value;
    } catch { /* non-HTML document */ }

    let format = 'png';
    let shot = await sendS('Page.captureScreenshot', { format: 'png', ...(fullPage ? { captureBeyondViewport: true } : {}) });
    let bytes = Buffer.byteLength(shot.data || '', 'base64');
    if (bytes > MAX_PNG_BYTES) {
      format = 'jpeg';
      shot = await sendS('Page.captureScreenshot', { format: 'jpeg', quality: 82, ...(fullPage ? { captureBeyondViewport: true } : {}) });
      bytes = Buffer.byteLength(shot.data || '', 'base64');
    }
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return {
      mime_type: mimeType,
      bytes,
      data_url: `data:${mimeType};base64,${shot.data}`,
      dom_title: dom.domTitle || '',
      headings: Array.isArray(dom.headings) ? dom.headings : [],
      broken_images: Number(dom.brokenImages) || 0,
      text_excerpt: dom.textExcerpt || '',
      console_errors: consoleErrors,
      blocked_external_requests: blockedExternal + proxy.getBlockedCount(),
    };
  } finally {
    clearTimeout(overallTimer);
    signal?.removeEventListener?.('abort', onAbort);
    cdp?.close();
    killProc();
    await proxy.close();
    removeEphemeralChromiumProfileDir(userDataDir);
  }
}

/** Capture a real rendered screenshot & headless browser console diagnostics for an active preview session. */
export async function capturePreviewScreenshot(principal, input, { previews, signal, chromiumBin, captureImpl } = {}) {
  requireThat(Boolean(previews), 'preview-unavailable', 'preview service is not mounted');
  const previewId = text(input.preview_id, 'preview_id');
  const path = sanitizePreviewPath(input.path ?? '/');
  const viewportKey = typeof input.viewport === 'string' && PREVIEW_SCREENSHOT_VIEWPORTS[input.viewport] ? input.viewport : 'desktop';
  const preset = PREVIEW_SCREENSHOT_VIEWPORTS[viewportKey];
  const width = Number.isInteger(input.width) ? Math.max(320, Math.min(1920, input.width)) : preset.width;
  const height = Number.isInteger(input.height) ? Math.max(240, Math.min(1440, input.height)) : preset.height;
  const fullPage = input.full_page === true;
  const waitMs = Number.isInteger(input.wait_ms) ? Math.max(0, Math.min(2500, input.wait_ms)) : 350;

  const resolved = previews.resolveForProxy(previewId);
  requireThat(resolved?.status === 200 && resolved.session, 'preview-not-found', resolved?.code ?? 'preview not active');
  const session = resolved.session;
  requireThat(session.principal_id === principal, 'preview-not-found', 'preview not found');

  const bin = chromiumBin !== undefined ? chromiumBin : findChromiumBinary();
  if (!bin && typeof captureImpl !== 'function') {
    return {
      available: false,
      reason: 'chromium-not-found',
      preview_id: previewId,
      workspace_id: session.environment_id,
      target_port: session.target_port,
      path,
      viewport: viewportKey,
      width,
      height,
      captured_at: new Date().toISOString(),
    };
  }

  if (activeCaptures >= MAX_CONCURRENT_CAPTURES) {
    throw new StudioError('preview-screenshot-busy', 'another preview screenshot is already in progress; retry shortly');
  }
  activeCaptures += 1;
  const t0 = Date.now();
  const bridge = await startEphemeralPreviewBridge(session, previews);
  try {
    const runner = typeof captureImpl === 'function' ? captureImpl : runChromiumCapture;
    const shot = await runner({
      bin, localPort: bridge.port, path, width, height, mobile: preset.mobile, fullPage, waitMs, signal,
    });
    return {
      available: true,
      preview_id: previewId,
      workspace_id: session.environment_id,
      target_port: session.target_port,
      path,
      viewport: viewportKey,
      width,
      height,
      ...shot,
      latency_ms: Date.now() - t0,
      captured_at: new Date().toISOString(),
    };
  } finally {
    activeCaptures = Math.max(0, activeCaptures - 1);
    await bridge.close();
  }
}
