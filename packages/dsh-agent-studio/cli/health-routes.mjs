// Lightweight central liveness/readiness probes (/healthz, /readyz) and granular diagnostic flags (Ops-P1-5, DistSys-P1-5).
// Decouples verbose RPC error stack traces (AGENT_STUDIO_VERBOSE_ERRORS=1) from test-only diag.* RPCs (AGENT_STUDIO_DIAG_RPC=1),
// while preserving backward compatibility for AGENT_STUDIO_DIAGNOSTICS=1.

export const OPS_PRUNE_INTERVAL_MS = 10 * 60_000;

export function isVerboseErrorsEnabled(env = process.env) {
  return env?.AGENT_STUDIO_VERBOSE_ERRORS === '1' || env?.AGENT_STUDIO_DIAGNOSTICS === '1';
}

export function isDiagRpcEnabled(env = process.env) {
  return env?.AGENT_STUDIO_DIAG_RPC === '1' || env?.AGENT_STUDIO_DIAGNOSTICS === '1';
}

function sendJson(res, status, payload, headOnly = false) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : JSON.stringify(payload));
}

export function checkStoreReady(store) {
  if (!store?.db) return { ok: false, reason: 'store-unavailable' };
  try {
    const row = store.db.prepare('SELECT 1 AS ok').get();
    return row?.ok === 1 ? { ok: true } : { ok: false, reason: 'store-probe-failed' };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err).slice(0, 120) };
  }
}

/** Register probe-friendly /healthz (liveness) and /readyz (SQLite + non-disposed readiness) endpoints. */
export function installHealthRoutes({ webServer, store, isDisposed = () => false, startedAtMs = Date.now() }) {
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const disposers = [];
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/healthz',
    auth: 'anonymous',
    handler: (req, res) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      if (isDisposed()) {
        sendJson(res, 503, { ok: false, status: 'shutting_down' }, method === 'HEAD');
        return;
      }
      sendJson(res, 200, {
        ok: true,
        status: 'alive',
        uptime_sec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      }, method === 'HEAD');
    },
  }));
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/readyz',
    auth: 'anonymous',
    handler: (req, res) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      if (isDisposed()) {
        sendJson(res, 503, { ok: false, status: 'not_ready', reason: 'disposed' }, method === 'HEAD');
        return;
      }
      const dbCheck = checkStoreReady(store);
      if (!dbCheck.ok) {
        sendJson(res, 503, { ok: false, status: 'not_ready', reason: dbCheck.reason }, method === 'HEAD');
        return;
      }
      sendJson(res, 200, {
        ok: true,
        status: 'ready',
        uptime_sec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      }, method === 'HEAD');
    },
  }));
  return () => {
    for (const dispose of disposers) {
      try { dispose?.(); }
      catch (err) { console.warn('agent-studio: health route dispose failed:', err?.message ?? err); }
    }
  };
}
