// Hermetic loopback-only HTTP proxy & hardened Chromium launch builder for preview-screenshot (SEC-P1-1).
// Forces every Chromium network request (including 127.0.0.1 other ports, popups, ServiceWorkers, and WebSockets)
// through an ephemeral proxy that ONLY forwards HTTP to 127.0.0.1:<targetPort> and denies CONNECT/Upgrade/other hosts.
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROXY_HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'authorization',
]);

const CHROMIUM_ENV_ALLOWLIST = [
  'PATH', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE',
];

function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** Strict proxy target validator: only `http://127.0.0.1:<targetPort>/...` is allowed. */
export function isAllowedProxyTarget(rawUrl, targetPort) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || Number(u.port) !== Number(targetPort)) return null;
    if (u.username || u.password) return null;
    return `${u.pathname || '/'}${u.search || ''}`;
  } catch {
    return null;
  }
}

/** Build a minimal, secret-free environment for headless Chromium so host/DSH secrets never leak into renderer. */
export function buildChromiumEnv(userDataDir, sourceEnv = process.env) {
  const out = { HOME: userDataDir, TMPDIR: userDataDir };
  for (const key of CHROMIUM_ENV_ALLOWLIST) {
    const val = sourceEnv?.[key];
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  return out;
}

/** Build hardened Chromium launch args & isolated env; omits `--no-sandbox` unless explicitly opted in. */
export function buildChromiumLaunchConfig({ proxyPort, userDataDir, width, height, env = process.env }) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    ...(env?.AGENT_STUDIO_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--disable-dev-shm-usage',
    '--incognito',
    `--user-data-dir=${userDataDir}`,
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--mute-audio',
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  return { args, env: buildChromiumEnv(userDataDir, env) };
}

export function createEphemeralChromiumProfileDir() {
  return mkdtempSync(join(tmpdir(), 'as-chromium-'), { mode: 0o700 });
}

export function removeEphemeralChromiumProfileDir(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch (err) { void err; }
}

/**
 * Ephemeral 127.0.0.1 HTTP forward proxy allowing ONLY plain HTTP to `127.0.0.1:<targetPort>`.
 * Blocks CONNECT tunnels, WebSocket upgrades, other loopback ports (e.g. DSH :3091), LAN, IMDS, and external hosts.
 */
export async function startCaptureProxy(targetPort) {
  const activeSockets = new Set();
  let blockedCount = 0;

  const server = http.createServer((req, res) => {
    if (!isLoopbackAddr(req.socket?.remoteAddress)) {
      blockedCount += 1;
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('forbidden');
      return;
    }
    const forwardPath = isAllowedProxyTarget(req.url, targetPort);
    if (!forwardPath) {
      blockedCount += 1;
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('blocked by preview capture proxy');
      return;
    }
    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (PROXY_HOP_BY_HOP.has(lk)) continue;
      fwdHeaders[lk] = v;
    }
    fwdHeaders.host = `127.0.0.1:${targetPort}`;
    fwdHeaders.connection = 'close';

    const upReq = http.request({
      hostname: '127.0.0.1',
      port: targetPort,
      method: req.method || 'GET',
      path: forwardPath,
      headers: fwdHeaders,
      timeout: 7000,
    }, upRes => {
      const clean = {};
      for (const [k, v] of Object.entries(upRes.headers ?? {})) {
        if (v === undefined) continue;
        const lk = k.toLowerCase();
        if (PROXY_HOP_BY_HOP.has(lk) || lk === 'set-cookie') continue;
        clean[lk] = v;
      }
      clean.connection = 'close';
      res.writeHead(upRes.statusCode ?? 502, clean);
      upRes.pipe(res);
    });
    res.on('close', () => { if (!res.writableEnded) upReq.destroy(); });
    upReq.on('timeout', () => upReq.destroy(new Error('capture proxy timeout')));
    upReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
        res.end('capture proxy upstream error');
      } else {
        res.destroy();
      }
    });
    req.pipe(upReq);
  });

  server.on('connect', (_req, socket) => {
    blockedCount += 1;
    try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) { void e; }
    socket.destroy();
  });
  server.on('upgrade', (_req, socket) => {
    blockedCount += 1;
    try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) { void e; }
    socket.destroy();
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
  return { port, close, getBlockedCount: () => blockedCount };
}
