// Mobile-first Authenticated Approval PWA (/agent-studio-mobile/*) & Mode 7B IM Callback HTTP router (M7, I5, I17).
import { IM_CALLBACK_PREFIX, MOBILE_PWA_PREFIX, NOTIFY_LIMITS } from './constants.mjs';
import { ICON_SVG, MANIFEST_JSON, MOBILE_COPY_JS, MOBILE_HTML, SERVICE_WORKER_JS } from './mobile-pwa-assets.mjs';

const MOBILE_APP_JS = `
const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
const overviewEl = document.getElementById('overview');
const titleEl = document.getElementById('page-title');
const consoleLink = document.getElementById('console-link');
const langBtn = document.getElementById('lang-btn');
const pushBtn = document.getElementById('push-btn');
const refreshBtn = document.getElementById('refresh-btn');
const ssePill = document.getElementById('sse-pill');
let sseMode = 'connecting';
let pollTimer = null;
let loadSeq = 0;
let loadRunning = false;
let loadQueued = false;
let changeDebounce = null;
let probeGen = 0;
let lastActionMsg = '';
let lastActionUntil = 0;
let actionBannerTimer = null;
const inFlightApprovals = new Map();
const stableOpIds = new Map();

function renderSsePill() {
  if (!ssePill) return;
  const c = tr();
  ssePill.className = 'chip' + (sseMode === 'live' ? ' ok' : sseMode === 'unauthorized' ? ' bad' : sseMode === 'polling' ? ' warn' : '');
  ssePill.dataset.mode = sseMode;
  ssePill.textContent = sseMode === 'live' ? ('● ' + c.sseLive) : sseMode === 'unauthorized' ? ('✕ ' + c.sseExpired) : sseMode === 'polling' ? ('↻ ' + c.ssePolling) : c.sseConnecting;
}

function detectLang() {
  try {
    const q = new URLSearchParams(location.search).get('lang');
    if (q === 'zh' || q === 'en') return q;
    const saved = localStorage.getItem('agent-studio-pwa-lang');
    if (saved === 'zh' || saved === 'en') return saved;
  } catch (err) { console.warn('[agent-studio-pwa] lang read skipped', err); }
  return String(navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
let lang = detectLang();
const tr = () => COPY[lang] || COPY.en;

function applyChromeCopy() {
  const c = tr();
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = lang === 'zh' ? 'Agent Studio · 移动随身审批' : 'Agent Studio · Mobile Approvals';
  titleEl.textContent = c.title;
  consoleLink.textContent = c.console;
  langBtn.textContent = c.langToggle;
  pushBtn.textContent = c.enablePush;
  refreshBtn.textContent = c.refresh;
  renderSsePill();
}

async function rpc(method, payload = {}) {
  const rpcId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, '').slice(0, 32);
  const res = await fetch('/agent-studio-rpc/' + method, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  });
  if (res.status === 401 || res.status === 403) { markUnauthorized(); throw new Error(tr().authExpired); }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!json?.result?.ok) throw new Error(json?.result?.error?.message || ('RPC failed: ' + res.status));
  return json.result.value;
}

function getStableOpId(runId, approvalId, command, decision) {
  const k = runId + ':' + approvalId + ':' + command + ':' + (decision || '');
  let id = stableOpIds.get(k);
  if (!id) {
    const rnd = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
    id = 'mobile:' + approvalId + ':' + rnd;
    stableOpIds.set(k, id);
  }
  return id;
}

function setCardDisabled(card, disabled) {
  if (!card) return;
  card.querySelectorAll('button').forEach(b => { b.disabled = disabled; });
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function relTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const fmt = tr().rel || ((n, u) => n + u);
  if (sec < 60) return fmt(sec, 's');
  if (sec < 3600) return fmt(Math.floor(sec / 60), 'm');
  if (sec < 86400) return fmt(Math.floor(sec / 3600), 'h');
  return fmt(Math.floor(sec / 86400), 'd');
}

async function decide(runId, approvalId, command, decision, card) {
  if (inFlightApprovals.has(approvalId)) return;
  const opId = getStableOpId(runId, approvalId, command, decision);
  inFlightApprovals.set(approvalId, opId);
  setCardDisabled(card, true);
  const c = tr();
  try {
    const payload = command === 'interrupt'
      ? { op_id: opId, run_id: runId, command: 'interrupt' }
      : { op_id: opId, run_id: runId, command: 'approve', approval_id: approvalId, decision };
    await rpc('agent.control', payload);
    const key = decision || command;
    lastActionMsg = c.submitted((c.decisions && c.decisions[key]) || key);
    lastActionUntil = Date.now() + 4000;
    if (actionBannerTimer) clearTimeout(actionBannerTimer);
    actionBannerTimer = setTimeout(() => { actionBannerTimer = null; lastActionMsg = ''; lastActionUntil = 0; if (sseMode !== 'unauthorized') void load(); }, 4100);
    statusEl.textContent = lastActionMsg;
    inFlightApprovals.delete(approvalId);
    for (const k of [...stableOpIds.keys()]) if (k.includes(':' + approvalId + ':')) stableOpIds.delete(k);
    await load();
  } catch (err) {
    inFlightApprovals.delete(approvalId);
    if (sseMode !== 'unauthorized') statusEl.textContent = c.errPrefix(err.message);
    setCardDisabled(card, false);
  }
}

function renderOverview(hosts, runs, wsNames) {
  const c = tr();
  const hostList = Array.isArray(hosts) ? hosts : [];
  const onlineHosts = hostList.filter(h => h && h.state === 'ready' && !h.error_code && h.daemon_online !== false).length;
  const runList = Array.isArray(runs) ? runs : [];
  const runningCount = runList.filter(r => r.state === 'running').length;
  const failedCount = runList.filter(r => r.state === 'failed').length;
  const recent = runList.slice().sort((a, b) => String(b.updated_at || b.started_at || '').localeCompare(String(a.updated_at || a.started_at || ''))).slice(0, 6);
  const rowsHtml = recent.length
    ? recent.map(r => {
        const tone = r.state === 'failed' ? 'bad' : (r.state === 'running' ? 'warn' : 'ok');
        const mod = r.model ? String(r.model).split('/').pop() : c.defaultModel;
        const wsLbl = wsNames.get(r.environment_id);
        const stLbl = (c.state && c.state[r.state]) || r.state || '';
        const errLine = r.state === 'failed' && r.error
          ? '<div class="run-err" title="' + esc(r.error) + '">⚠ ' + esc(String(r.error).slice(0, 140)) + '</div>'
          : '';
        return '<div class="run-item"><div class="run-top"><div class="run-main"><strong>' + esc(r.backend || 'agent') + '</strong> <span class="muted">· ' + esc(mod) + (wsLbl ? ' · ' + esc(wsLbl) : '') + '</span></div>'
          + '<span class="chip ' + tone + '">' + esc(stLbl) + '</span>'
          + '<span class="muted" style="font-size:12px;flex:none;">' + esc(relTime(r.finished_at || r.updated_at || r.started_at)) + '</span></div>' + errLine + '</div>';
      }).join('')
    : '<div class="muted">' + esc(c.noRecentRuns) + '</div>';
  overviewEl.innerHTML = '<h2>' + esc(c.fleetTitle) + '</h2>'
    + '<div class="card" data-testid="mobile-overview-card">'
    + '<div class="stat-row">'
    + (hostList.length ? '<span class="chip ' + (onlineHosts === hostList.length ? 'ok' : 'warn') + '">' + esc(c.hostsOnline(onlineHosts, hostList.length)) + '</span>' : '')
    + (runningCount > 0 ? '<span class="chip warn">' + esc(c.runningRuns(runningCount)) + '</span>' : '')
    + (failedCount > 0 ? '<span class="chip bad">' + esc(c.failedRuns(failedCount)) + '</span>' : '')
    + '</div>' + rowsHtml
    + '<div class="muted" style="font-size:12px;margin-top:10px;">' + esc(c.desktopTip) + '</div></div>';
}

function scheduleLoad(delayMs = 200) {
  if (sseMode === 'unauthorized') return;
  if (changeDebounce) clearTimeout(changeDebounce);
  changeDebounce = setTimeout(() => { changeDebounce = null; void load(); }, delayMs);
}

async function waitForActiveSw(reg) {
  if (reg?.active?.state === 'activated') return reg;
  const sw = reg?.installing || reg?.waiting || reg?.active;
  if (!sw || typeof sw.addEventListener !== 'function') return reg;
  await new Promise((resolve, reject) => {
    const done = () => {
      if (sw.state === 'activated') { sw.removeEventListener?.('statechange', done); resolve(); }
      else if (sw.state === 'redundant') { sw.removeEventListener?.('statechange', done); reject(new Error('Service worker failed to activate')); }
    };
    sw.addEventListener('statechange', done);
    done();
  });
  return reg;
}

async function load() {
  if (sseMode === 'unauthorized') return;
  if (loadRunning) { loadQueued = true; return; }
  loadRunning = true;
  const seq = ++loadSeq;
  applyChromeCopy();
  const c = tr();
  try {
    const [data, hosts, workspaces, hist] = await Promise.all([
      rpc('agent.list', {}),
      rpc('host.list', {}).catch(() => []),
      rpc('workspace.list', {}).catch(() => []),
      rpc('agent.history', { limit: 12 }).catch(() => ({ runs: [] })),
    ]);
    if (seq !== loadSeq || sseMode === 'unauthorized') return;
    const wsNames = new Map((Array.isArray(workspaces) ? workspaces : []).map(w => [w.workspace_id, w.name]));
    const liveRuns = data?.runs ?? [];
    const pending = liveRuns.filter(r => r.state === 'running' && r.pending_approval_id);
    const baseStatus = pending.length ? c.pendingCount(pending.length) : c.allClear;
    const keepBanner = lastActionMsg && Date.now() < lastActionUntil;
    statusEl.textContent = keepBanner ? (lastActionMsg + ' · ' + baseStatus) : baseStatus;
    const existing = new Map();
    for (const el of [...listEl.children]) if (el.dataset?.approvalId) existing.set(el.dataset.approvalId, el);
    const activeIds = new Set(pending.map(r => r.pending_approval_id));
    for (const [aid, el] of existing) if (!activeIds.has(aid)) el.remove();
    const toHydrate = [];
    for (const run of pending) {
      const aid = run.pending_approval_id;
      const wsLabel = wsNames.get(run.environment_id) || run.environment_id;
      let card = existing.get(aid);
      if (!card) {
        card = document.createElement('section');
        card.className = 'card';
        card.dataset.testid = 'mobile-approval-card';
        card.dataset.approvalId = aid;
        card.innerHTML = '<div class="meta"></div><pre></pre><div class="row">'
          + '<button class="allow" data-act="allow"></button><button class="deny" data-act="deny"></button><button data-act="interrupt"></button></div>';
        card.querySelector('pre').textContent = c.fetchingPreview;
        listEl.appendChild(card);
      }
      card.querySelector('.meta').textContent = (run.backend || '') + ' · ' + wsLabel + ' · ' + aid;
      const bAllow = card.querySelector('[data-act=allow]');
      const bDeny = card.querySelector('[data-act=deny]');
      const bInt = card.querySelector('[data-act=interrupt]');
      bAllow.textContent = c.allow; bDeny.textContent = c.deny; bInt.textContent = c.interrupt;
      bAllow.onclick = () => decide(run.run_id, aid, 'approve', 'allow', card);
      bDeny.onclick = () => decide(run.run_id, aid, 'approve', 'deny', card);
      bInt.onclick = () => decide(run.run_id, aid, 'interrupt', null, card);
      setCardDisabled(card, inFlightApprovals.has(aid));
      if (card.dataset.hydrated !== '1') toHydrate.push({ run, card, pre: card.querySelector('pre') });
    }
    const mergedMap = new Map();
    for (const r of (hist?.runs ?? [])) if (r?.run_id) mergedMap.set(r.run_id, r);
    for (const r of liveRuns) if (r?.run_id) mergedMap.set(r.run_id, { ...(mergedMap.get(r.run_id) || {}), ...r });
    renderOverview(hosts, [...mergedMap.values()], wsNames);
    await Promise.all(toHydrate.map(async ({ run, card, pre }) => {
      try {
        const attached = await rpc('agent.control', { op_id: getStableOpId(run.run_id, run.pending_approval_id, 'attach', ''), run_id: run.run_id, command: 'attach', last_seq: 0 });
        if (seq !== loadSeq || sseMode === 'unauthorized') return;
        const reqEv = (attached?.events ?? []).slice().reverse().find(e => e.kind === 'approval_request' && (e.approval_id ?? e.data?.approval_id) === run.pending_approval_id);
        pre.textContent = reqEv ? JSON.stringify(reqEv.detail ?? reqEv.data ?? reqEv, null, 2) : ('Approval ID: ' + run.pending_approval_id);
        card.dataset.hydrated = '1';
      } catch (e) {
        if (seq !== loadSeq || sseMode === 'unauthorized') return;
        pre.textContent = c.previewErr(e.message);
      }
    }));
  } catch (err) {
    if (seq !== loadSeq || sseMode === 'unauthorized') return;
    if (err && (err.status === 401 || err.status === 403 || /HTTP 40[13]/.test(String(err.message || '')))) { markUnauthorized(); return; }
    statusEl.textContent = c.loadErr(err.message);
  } finally {
    loadRunning = false;
    if (loadQueued && sseMode !== 'unauthorized') { loadQueued = false; void load(); }
  }
}

langBtn.onclick = () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('agent-studio-pwa-lang', lang); } catch (err) { console.warn('[agent-studio-pwa] lang save skipped', err); }
  applyChromeCopy();
  if (sseMode === 'unauthorized') statusEl.textContent = tr().authExpired;
  else void load();
};

pushBtn.onclick = async () => {
  if (pushBtn.disabled) return;
  const c = tr();
  pushBtn.disabled = true;
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error(c.pushUnsupported);
    const reg = await waitForActiveSw(await navigator.serviceWorker.register('${MOBILE_PWA_PREFIX}/sw.js', { scope: '${MOBILE_PWA_PREFIX}/' }));
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(c.pushDenied);
    const { public_key } = await rpc('notify.vapid_public_key', {});
    if (typeof public_key !== 'string' || !public_key.trim()) throw new Error('Missing VAPID public key');
    const pad = '='.repeat((4 - (public_key.length % 4)) % 4);
    const keyBytes = Uint8Array.from(atob((public_key + pad).replace(/-/g, '+').replace(/_/g, '/')), c0 => c0.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    const json = sub?.toJSON?.() || {};
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error('Incomplete PushSubscription keys');
    await rpc('notify.push.subscribe', { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth_secret: json.keys.auth, label: navigator.platform || 'Mobile' });
    statusEl.textContent = c.pushEnabled;
  } catch (err) { if (sseMode !== 'unauthorized') statusEl.textContent = c.pushErr(err.message); } finally { pushBtn.disabled = false; }
};

refreshBtn.onclick = () => { if (sseMode === 'unauthorized') location.reload(); else void load(); };
applyChromeCopy();
void load();
function setPolling(on) {
  if (on && !pollTimer) pollTimer = setInterval(() => void load(), 5000);
  if (!on && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
let es = null;
function markUnauthorized() {
  if (sseMode === 'unauthorized') return;
  sseMode = 'unauthorized'; loadSeq += 1; loadQueued = false; probeGen += 1; setPolling(false);
  if (changeDebounce) { clearTimeout(changeDebounce); changeDebounce = null; }
  if (actionBannerTimer) { clearTimeout(actionBannerTimer); actionBannerTimer = null; }
  if (es) { try { es.close(); } catch (err) { console.warn('[agent-studio-pwa] close skipped', err); } es = null; }
  listEl.innerHTML = ''; overviewEl.innerHTML = '';
  statusEl.setAttribute('role', 'alert'); statusEl.textContent = tr().authExpired; renderSsePill();
}
const RELEVANT_TOPICS = new Set(['run', 'host', 'workspace']);
try {
  es = new EventSource('/agent-studio-events');
  const onLive = () => { if (sseMode === 'unauthorized') return; probeGen += 1; sseMode = 'live'; setPolling(false); renderSsePill(); };
  es.onopen = onLive; es.addEventListener('snapshot', onLive);
  es.addEventListener('resync_required', () => { onLive(); scheduleLoad(100); });
  es.addEventListener('change', ev => {
    onLive();
    try {
      const p = ev && ev.data ? JSON.parse(ev.data) : null;
      if (p && p.topic && !RELEVANT_TOPICS.has(String(p.topic))) return;
    } catch (err) { console.warn('[agent-studio-pwa] change parse fallback', err); }
    scheduleLoad(200);
  });
  es.onerror = () => {
    if (sseMode === 'unauthorized') return;
    const gen = ++probeGen;
    void fetch('/agent-studio-events', { method: 'HEAD', credentials: 'same-origin' })
      .then(probe => {
        if (gen !== probeGen || sseMode === 'live' || sseMode === 'unauthorized') return;
        if (probe.status === 401 || probe.status === 403) { markUnauthorized(); return; }
        sseMode = 'polling'; setPolling(true); renderSsePill();
      })
      .catch(err => {
        console.warn('[agent-studio-pwa] auth probe skipped', err);
        if (gen !== probeGen || sseMode === 'live' || sseMode === 'unauthorized') return;
        sseMode = 'polling'; setPolling(true); renderSsePill();
      });
  };
} catch (err) {
  sseMode = 'polling'; setPolling(true); renderSsePill();
  statusEl.textContent = tr().streamUnavail(err && err.message ? err.message : String(err));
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
      if (total > maxBytes) { done = true; clearTimeout(timer); req.destroy(); reject(Object.assign(new Error('callback payload too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('aborted', () => { if (!done) { done = true; clearTimeout(timer); reject(Object.assign(new Error('callback request aborted'), { status: 400 })); } });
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

function sendStatic(req, res, contentType, body, extraHeaders = {}) {
  res.statusCode = 200;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Create Mobile Approval PWA and Mode 7B IM Callback HTTP handlers mounted via `dsh` official `webServer.register` (N4). */
export function createMobileApprovalHttp({ notifyService, admit }) {
  function handlePwa(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      res.statusCode = 405;
      res.end('method not allowed');
      return;
    }
    const pathname = String(req.url ?? '').split('?')[0];
    if (pathname === `${MOBILE_PWA_PREFIX}/manifest.json`) {
      sendStatic(req, res, 'application/manifest+json; charset=utf-8', MANIFEST_JSON, { 'cache-control': 'no-cache' });
      return;
    }
    if (pathname === `${MOBILE_PWA_PREFIX}/icon.svg`) {
      sendStatic(req, res, 'image/svg+xml; charset=utf-8', ICON_SVG, { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
      return;
    }
    const verdict = admit?.(req);
    if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict) {
      const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
      res.statusCode = status;
      res.end(status === 401 ? 'unauthorized' : 'forbidden');
      return;
    }
    const base = { 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' };
    if (pathname === `${MOBILE_PWA_PREFIX}/sw.js`) {
      sendStatic(req, res, 'text/javascript; charset=utf-8', SERVICE_WORKER_JS, { ...base, 'service-worker-allowed': `${MOBILE_PWA_PREFIX}/` });
      return;
    }
    if (pathname === `${MOBILE_PWA_PREFIX}/app.mjs`) {
      sendStatic(req, res, 'text/javascript; charset=utf-8', `${MOBILE_COPY_JS}\n${MOBILE_APP_JS}`, base);
      return;
    }
    sendStatic(req, res, 'text/html; charset=utf-8', MOBILE_HTML, {
      ...base,
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    });
  }

  async function handleImCallback(req, res) {
    if (req.method !== 'POST') { res.setHeader('allow', 'POST'); writeJson(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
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
    const d0i = webServer.register({ kind: 'exact', path: `${MOBILE_PWA_PREFIX}/icon.svg`, auth: 'anonymous', handler: handlePwa });
    const d1 = webServer.register({ kind: 'prefix', path: MOBILE_PWA_PREFIX, handler: handlePwa });
    const d2 = webServer.register({ kind: 'prefix', path: IM_CALLBACK_PREFIX, auth: 'anonymous', handler: handleImCallback });
    return () => { d2?.(); d1?.(); d0i?.(); d0?.(); };
  }

  return { handlePwa, handleImCallback, mount };
}
