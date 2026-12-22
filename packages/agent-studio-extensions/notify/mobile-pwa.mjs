// Mobile-first Authenticated Approval PWA (/agent-studio-mobile/*) & Mode 7B IM Callback HTTP router (M7, I5, I17).
import { IM_CALLBACK_PREFIX, MOBILE_PWA_PREFIX, NOTIFY_LIMITS } from './constants.mjs';

const MANIFEST_JSON = JSON.stringify({
  name: 'Agent Studio Approvals',
  short_name: 'Studio',
  start_url: `${MOBILE_PWA_PREFIX}/`,
  scope: `${MOBILE_PWA_PREFIX}/`,
  display: 'standalone',
  background_color: '#0f172a',
  theme_color: '#0f172a',
}, null, 2);

const SERVICE_WORKER_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (err) { console.warn('[agent-studio-sw] invalid push payload', err); }
  const title = data.workspace_name ? ('Approval · ' + data.workspace_name) : 'Agent Studio Approval';
  const body = (data.tool_name ? data.tool_name + ' on ' : '') + (data.host_name || 'host');
  const tag = data.approval_id || data.run_id || 'agent-studio-approval';
  event.waitUntil(self.registration.showNotification(title, { body, tag, data: { path: data.path || '${MOBILE_PWA_PREFIX}/' } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.path) || '${MOBILE_PWA_PREFIX}/';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.includes('${MOBILE_PWA_PREFIX}')) { await c.focus(); c.navigate?.(target); return; }
    }
    await self.clients.openWindow(target);
  })());
});
`.trim();

const MOBILE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>Agent Studio · Mobile Approvals</title>
<link rel="manifest" href="${MOBILE_PWA_PREFIX}/manifest.json" />
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; padding: 16px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  h1 { font-size: 18px; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 14px; margin-bottom: 12px; }
  .meta { font-size: 12px; color: #94a3b8; margin-bottom: 8px; }
  pre { background: #020617; padding: 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  button { flex: 1 1 90px; min-height: 44px; border-radius: 10px; border: 1px solid #475569; background: #334155; color: #f8fafc; font-size: 15px; font-weight: 600; }
  button.allow { background: #16a34a; border-color: #22c55e; }
  button.deny { background: #dc2626; border-color: #ef4444; }
  button:disabled { opacity: 0.5; }
  .muted { color: #94a3b8; font-size: 14px; }
</style>
</head>
<body>
<header>
  <h1>Studio Approvals</h1>
  <div style="display:flex;gap:8px;">
    <button id="push-btn" style="flex:0 0 auto;min-height:36px;padding:0 12px;font-size:13px;">Enable Push</button>
    <button id="refresh-btn" style="flex:0 0 auto;min-height:36px;padding:0 12px;font-size:13px;">Refresh</button>
  </div>
</header>
<div id="status" class="muted" style="margin-bottom:12px;">Loading pending approvals…</div>
<main id="list"></main>
<script type="module" src="${MOBILE_PWA_PREFIX}/app.mjs"></script>
</body>
</html>`;

const MOBILE_APP_JS = `
const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
const pushBtn = document.getElementById('push-btn');
const refreshBtn = document.getElementById('refresh-btn');

async function rpc(method, payload = {}) {
  const rpcId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, '').slice(0, 32);
  const res = await fetch('/agent-studio-rpc/' + method, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  });
  const json = await res.json();
  if (!json?.result?.ok) throw new Error(json?.result?.error?.message || ('RPC failed: ' + res.status));
  return json.result.value;
}

function makeOpId(approvalId) {
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  return 'mobile:' + approvalId + ':' + rnd;
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function decide(runId, approvalId, command, decision, card) {
  card.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const payload = command === 'interrupt'
      ? { op_id: makeOpId(approvalId), run_id: runId, command: 'interrupt' }
      : { op_id: makeOpId(approvalId), run_id: runId, command: 'approve', approval_id: approvalId, decision };
    await rpc('agent.control', payload);
    statusEl.textContent = 'Decision submitted (' + (decision || command) + ').';
    await load();
  } catch (err) {
    statusEl.textContent = 'Error: ' + err.message;
    card.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
}

async function load() {
  try {
    const data = await rpc('agent.list', {});
    const pending = (data?.runs ?? []).filter(r => r.state === 'running' && r.pending_approval_id);
    statusEl.textContent = pending.length ? (pending.length + ' pending approval(s)') : 'All clear — no pending approvals.';
    listEl.innerHTML = '';
    for (const run of pending) {
      const card = document.createElement('section');
      card.className = 'card';
      card.dataset.testid = 'mobile-approval-card';
      let detailText = 'Fetching reviewed preview…';
      try {
        const attached = await rpc('agent.control', { op_id: makeOpId(run.pending_approval_id), run_id: run.run_id, command: 'attach', last_seq: 0 });
        const reqEv = (attached?.events ?? []).slice().reverse().find(e => e.kind === 'approval_request' && (e.approval_id ?? e.data?.approval_id) === run.pending_approval_id);
        detailText = reqEv ? JSON.stringify(reqEv.detail ?? reqEv.data ?? reqEv, null, 2) : ('Approval ID: ' + run.pending_approval_id);
      } catch (e) { detailText = 'Unable to load full preview: ' + e.message; }
      card.innerHTML = '<div class="meta">' + esc(run.backend) + ' · ' + esc(run.environment_id) + ' · ' + esc(run.pending_approval_id) + '</div>'
        + '<pre>' + esc(detailText) + '</pre>'
        + '<div class="row">'
        + '<button class="allow" data-act="allow">Allow</button>'
        + '<button class="deny" data-act="deny">Deny</button>'
        + '<button data-act="interrupt">Interrupt</button></div>';
      card.querySelector('[data-act=allow]').onclick = () => decide(run.run_id, run.pending_approval_id, 'approve', 'allow', card);
      card.querySelector('[data-act=deny]').onclick = () => decide(run.run_id, run.pending_approval_id, 'approve', 'deny', card);
      card.querySelector('[data-act=interrupt]').onclick = () => decide(run.run_id, run.pending_approval_id, 'interrupt', null, card);
      listEl.appendChild(card);
    }
  } catch (err) { statusEl.textContent = 'Load error: ' + err.message; }
}

pushBtn.onclick = async () => {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('WebPush not supported in this browser (on iOS, Add to Home Screen first)');
    const reg = await navigator.serviceWorker.register('${MOBILE_PWA_PREFIX}/sw.js', { scope: '${MOBILE_PWA_PREFIX}/' });
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notification permission denied');
    const { public_key } = await rpc('notify.vapid_public_key', {});
    const pad = '='.repeat((4 - (public_key.length % 4)) % 4);
    const keyBytes = Uint8Array.from(atob((public_key + pad).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    const json = sub.toJSON();
    await rpc('notify.push.subscribe', { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth_secret: json.keys.auth, label: navigator.platform || 'Mobile' });
    statusEl.textContent = 'WebPush enabled on this device.';
  } catch (err) { statusEl.textContent = 'Push error: ' + err.message; }
};

refreshBtn.onclick = () => void load();
void load();
try {
  const es = new EventSource('/agent-studio-events');
  es.addEventListener('change', () => void load());
} catch (err) {
  statusEl.textContent = 'Live stream unavailable (use Refresh): ' + (err && err.message ? err.message : String(err));
}
`.trim();

function readBoundedBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      req.destroy();
      reject(Object.assign(new Error('callback read timeout'), { status: 408 }));
    }, timeoutMs);
    timer.unref?.();
    req.on('data', c => {
      if (done) return;
      total += c.length;
      if (total > maxBytes) { done = true; clearTimeout(timer); reject(Object.assign(new Error('callback payload too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; clearTimeout(timer); resolve(Buffer.concat(chunks)); } });
    req.on('error', err => { if (!done) { done = true; clearTimeout(timer); reject(Object.assign(err, { status: 400 })); } });
  });
}

function writeJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

/** Create Mobile Approval PWA and Mode 7B IM Callback HTTP handlers mounted via `dsh` official `webServer.register` (N4). */
export function createMobileApprovalHttp({ notifyService, admit }) {
  function handlePwa(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
    const pathname = String(req.url ?? '').split('?')[0];
    if (pathname === `${MOBILE_PWA_PREFIX}/manifest.json`) {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/manifest+json; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.end(req.method === 'HEAD' ? undefined : MANIFEST_JSON);
      return;
    }
    const verdict = admit?.(req);
    if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict) {
      const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
      res.statusCode = status;
      res.end(status === 401 ? 'unauthorized' : 'forbidden');
      return;
    }
    res.setHeader('cache-control', 'no-cache');
    res.setHeader('x-content-type-options', 'nosniff');
    if (pathname === `${MOBILE_PWA_PREFIX}/sw.js`) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.setHeader('service-worker-allowed', `${MOBILE_PWA_PREFIX}/`);
      res.end(req.method === 'HEAD' ? undefined : SERVICE_WORKER_JS);
      return;
    }
    if (pathname === `${MOBILE_PWA_PREFIX}/app.mjs`) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.end(req.method === 'HEAD' ? undefined : MOBILE_APP_JS);
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.method === 'HEAD' ? undefined : MOBILE_HTML);
  }

  async function handleImCallback(req, res) {
    if (req.method !== 'POST') { writeJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
    const m = String(req.url ?? '').match(/^\/agent-studio\/im-callback\/([a-zA-Z0-9_-]{4,80})(?:\?.*)?$/);
    if (!m) { writeJson(res, 401, { ok: false, error: 'unauthorized' }); return; }
    let rawBody;
    try { rawBody = await readBoundedBody(req, NOTIFY_LIMITS.maxCallbackBodyBytes, NOTIFY_LIMITS.callbackReadTimeoutMs); }
    catch (err) { writeJson(res, err?.status ?? 400, { ok: false, error: err?.message ?? 'bad-request' }); return; }
    try {
      const result = await notifyService.handleImCallback({ channelId: m[1], headers: req.headers, rawBody });
      writeJson(res, result.status, result.body);
    } catch (err) {
      writeJson(res, 500, { ok: false, error: err?.code ?? 'internal' });
    }
  }

  function mount(webServer) {
    const d0 = webServer.register({ kind: 'exact', path: `${MOBILE_PWA_PREFIX}/manifest.json`, auth: 'anonymous', handler: handlePwa });
    const d1 = webServer.register({ kind: 'prefix', path: MOBILE_PWA_PREFIX, handler: handlePwa });
    const d2 = webServer.register({ kind: 'prefix', path: IM_CALLBACK_PREFIX, auth: 'anonymous', handler: handleImCallback });
    return () => { d2?.(); d1?.(); d0?.(); };
  }

  return { handlePwa, handleImCallback, mount };
}
