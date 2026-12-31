// Mobile-first Authenticated Approval & Remote Control PWA (/agent-studio-mobile/*) & Mode 7B IM Callback HTTP router (M7, I5, I17).
import { IM_CALLBACK_PREFIX, MOBILE_PWA_PREFIX, NOTIFY_LIMITS } from './constants.mjs';
import { ICON_SVG, MANIFEST_JSON, MOBILE_COPY_JS, MOBILE_HTML, SERVICE_WORKER_JS } from './mobile-pwa-assets.mjs';
import { ICON_PNG_180, ICON_PNG_192, ICON_PNG_512 } from './mobile-pwa-icons.mjs';
import { MOBILE_REMOTE_JS } from './mobile-pwa-remote.mjs';
import { MOBILE_ASSISTANT_JS } from './mobile-pwa-assistant.mjs';
import { MOBILE_WORKFLOWS_JS } from './mobile-pwa-workflows.mjs';

const PNG_ICONS = new Map([
  [`${MOBILE_PWA_PREFIX}/icon-192.png`, ICON_PNG_192],
  [`${MOBILE_PWA_PREFIX}/icon-512.png`, ICON_PNG_512],
  [`${MOBILE_PWA_PREFIX}/apple-touch-icon.png`, ICON_PNG_180],
]);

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
let loadWaiters = [];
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

async function rpc(method, payload = {}, timeoutMs = 12000) {
  const rpcId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, '').slice(0, 32);
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch('/agent-studio-rpc/' + method, {
      method: 'POST', credentials: 'same-origin', signal: ctrl?.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    });
  } finally { if (timer) clearTimeout(timer); }
  if (res.status === 401 || res.status === 403) { markUnauthorized(); throw new Error(tr().authExpired); }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!json?.result?.ok) {
    const err = new Error(json?.result?.error?.message || ('RPC failed: ' + res.status));
    const rawCode = String(json?.result?.error?.code || '');
    err.code = rawCode.startsWith('agent-studio/') ? rawCode.slice(13) : rawCode;
    throw err;
  }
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

function scheduleLoad(delayMs = 200) {
  if (sseMode === 'unauthorized') return;
  if (changeDebounce) clearTimeout(changeDebounce);
  changeDebounce = setTimeout(() => { changeDebounce = null; void load(); }, delayMs);
}

async function load() {
  if (sseMode === 'unauthorized') return;
  if (loadRunning) { loadQueued = true; return new Promise(resolve => { loadWaiters.push(resolve); }); }
  loadRunning = true;
  const seq = ++loadSeq;
  applyChromeCopy();
  const c = tr();
  try {
    const [data, settled] = await Promise.all([
      rpc('agent.list', {}),
      Promise.allSettled([
        rpc('host.list', {}), rpc('workspace.list', {}), rpc('agent.history', { limit: 12 }),
        rpc('triage.digest', { max_items: 10 }),
        rpc('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 20 }),
        rpc('triage.list', { state: 'open', limit: 20 }),
        rpc('workflow.list', { limit: 30 }), rpc('playbook.list', {}),
      ]),
    ]);
    const pick = (i, fb) => settled[i].status === 'fulfilled' ? settled[i].value : fb;
    const [hosts, workspaces, hist, digestRes, cpRes, triageRes, wfRes, pbRes] = [pick(0, []), pick(1, []), pick(2, { runs: [] }), pick(3, null), pick(4, { checkpoints: [] }), pick(5, { items: [] }), pick(6, { workflows: [] }), pick(7, { playbooks: [] })];
    if (seq !== loadSeq || sseMode === 'unauthorized') return;
    assistantState.digest = digestRes || null;
    assistantState.checkpoints = Array.isArray(cpRes?.checkpoints) ? cpRes.checkpoints : [];
    assistantState.triage = Array.isArray(triageRes?.items) ? triageRes.items : [];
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
    const deep = readDeepLinkParams();
    let matchedApprovalCard = null;
    for (const run of pending) {
      const aid = run.pending_approval_id;
      const wsLabel = wsNames.get(run.environment_id) || run.environment_id;
      let card = existing.get(aid);
      if (!card) {
        card = document.createElement('section');
        card.className = 'card';
        card.dataset.testid = 'mobile-approval-card';
        card.dataset.approvalId = aid;
        card.dataset.runId = run.run_id;
        card.innerHTML = '<div class="meta"></div><div class="ap-body"><pre></pre></div><div class="row">'
          + '<button class="allow" data-act="allow"></button><button class="deny" data-act="deny"></button><button data-act="interrupt"></button></div>';
        card.querySelector('pre').textContent = c.fetchingPreview;
        listEl.appendChild(card);
      }
      if (deep.approvalId && deep.approvalId === aid) {
        card.dataset.focused = '1';
        matchedApprovalCard = card;
      }
      card.querySelector('.meta').textContent = (run.backend || '') + ' · ' + wsLabel + ' · ' + aid;
      const bAllow = card.querySelector('[data-act=allow]');
      const bDeny = card.querySelector('[data-act=deny]');
      const bInt = card.querySelector('[data-act=interrupt]');
      const arming = card.dataset.highRiskArmed === '1';
      bAllow.textContent = arming ? c.confirmHighRisk : c.allow;
      bAllow.className = arming ? 'warn-confirm' : 'allow';
      bDeny.textContent = c.deny; bInt.textContent = c.interrupt;
      bAllow.onclick = () => {
        if (card.dataset.highRisk === '1' && card.dataset.highRiskArmed !== '1') {
          card.dataset.highRiskArmed = '1';
          bAllow.textContent = c.confirmHighRisk;
          bAllow.className = 'warn-confirm';
          return;
        }
        delete card.dataset.highRiskArmed;
        void decide(run.run_id, aid, 'approve', 'allow', card);
      };
      bDeny.onclick = () => decide(run.run_id, aid, 'approve', 'deny', card);
      bInt.onclick = () => decide(run.run_id, aid, 'interrupt', null, card);
      setCardDisabled(card, inFlightApprovals.has(aid));
      if (card.dataset.hydrated !== '1') toHydrate.push({ run, card, body: card.querySelector('.ap-body') });
    }
    const mergedMap = new Map();
    for (const r of (hist?.runs ?? [])) if (r?.run_id) mergedMap.set(r.run_id, r);
    for (const r of liveRuns) if (r?.run_id) mergedMap.set(r.run_id, { ...(mergedMap.get(r.run_id) || {}), ...r });
    const allRuns = [...mergedMap.values()];
    remoteState.runsCache = mergedMap;
    remoteState.wsNames = wsNames;
    syncWorkflowsPane(wfRes, pbRes, workspaces);
    renderTabs(pending.length, allRuns.filter(r => r.state === 'running').length, assistantAttentionCount(), workflowAttentionCount());
    renderOverview(hosts, allRuns, wsNames);
    renderAssistantPane();
    renderRunsPane(allRuns, wsNames);
    if (!remoteState.deepLinkApplied) {
      if (deep.tab === 'assistant' || deep.tab === 'workflows' || deep.tab === 'runs') {
        remoteState.deepLinkApplied = true;
        remoteState.tab = deep.tab;
        renderTabs(pending.length, allRuns.filter(r => r.state === 'running').length, assistantAttentionCount(), workflowAttentionCount());
      } else if (matchedApprovalCard) {
        remoteState.deepLinkApplied = true;
        matchedApprovalCard.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      } else if (deep.runId && mergedMap.has(deep.runId)) {
        remoteState.deepLinkApplied = true;
        void openRemoteRun(deep.runId, { switchTab: true });
      }
    } else if (remoteState.selectedRunId && mergedMap.has(remoteState.selectedRunId)) {
      renderRemoteDrawer();
    }
    await Promise.all(toHydrate.map(async ({ run, card, body }) => {
      try {
        const attached = await rpc('agent.control', { op_id: getStableOpId(run.run_id, run.pending_approval_id, 'attach', ''), run_id: run.run_id, command: 'attach', last_seq: 0 });
        if (seq !== loadSeq || sseMode === 'unauthorized') return;
        const reqEv = (attached?.events ?? []).slice().reverse().find(e => e.kind === 'approval_request' && (e.approval_id ?? e.data?.approval_id) === run.pending_approval_id);
        const fields = extractApprovalFields(reqEv, run.pending_approval_id);
        renderApprovalBody(body, fields, c);
        if (fields.highRisk) card.dataset.highRisk = '1';
        if (reqEv) card.dataset.hydrated = '1';
      } catch (e) {
        if (seq !== loadSeq || sseMode === 'unauthorized') return;
        body.innerHTML = '<pre>' + esc(c.previewErr(e.message)) + '</pre>';
      }
    }));
  } catch (err) {
    if (seq !== loadSeq || sseMode === 'unauthorized') return;
    if (err && (err.status === 401 || err.status === 403 || /HTTP 40[13]/.test(String(err.message || '')))) { markUnauthorized(); return; }
    statusEl.textContent = c.loadErr(err.message);
  } finally {
    loadRunning = false;
    if (loadQueued && sseMode !== 'unauthorized') { loadQueued = false; void load(); }
    else { for (const r of loadWaiters.splice(0)) r(); }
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

refreshBtn.onclick = () => {
  if (sseMode === 'unauthorized') location.reload();
  else {
    void load();
    if (remoteState.selectedRunId) void openRemoteRun(remoteState.selectedRunId, { switchTab: false });
  }
};
const tabsNav = document.getElementById('mobile-tabs');
const initTab = readDeepLinkParams().tab;
if (initTab === 'assistant' || initTab === 'workflows' || initTab === 'runs') { remoteState.tab = initTab; remoteState.deepLinkApplied = true; }
if (tabsNav) {
  tabsNav.querySelectorAll('[data-tab]').forEach(btn => {
    btn.onclick = () => {
      remoteState.deepLinkApplied = true;
      remoteState.tab = btn.dataset.tab || 'approvals';
      const vals = [...remoteState.runsCache.values()];
      renderTabs(vals.filter(r => r.state === 'running' && r.pending_approval_id).length, vals.filter(r => r.state === 'running').length, assistantAttentionCount());
    };
  });
}
applyChromeCopy();
void load();
function setPolling(on) {
  if (on && !pollTimer) pollTimer = setInterval(() => void load(), 5000);
  if (!on && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
let es = null;
function markUnauthorized() {
  if (sseMode === 'unauthorized') return;
  sseMode = 'unauthorized'; loadSeq += 1; loadQueued = false; for (const r of loadWaiters.splice(0)) r(); probeGen += 1; setPolling(false);
  if (changeDebounce) { clearTimeout(changeDebounce); changeDebounce = null; }
  if (actionBannerTimer) { clearTimeout(actionBannerTimer); actionBannerTimer = null; }
  if (es) { try { es.close(); } catch (err) { console.warn('[agent-studio-pwa] close skipped', err); } es = null; }
  remoteState.selectedRunId = '';
  renderRemoteDrawer();
  clearAssistantStateDom(); clearWorkflowsStateDom();
  renderTabs(0, 0, 0, 0);
  const rl = document.getElementById('runs-list'); if (rl) rl.innerHTML = '';
  listEl.innerHTML = ''; overviewEl.innerHTML = '';
  statusEl.setAttribute('role', 'alert'); statusEl.textContent = tr().authExpired; renderSsePill();
}
const RELEVANT_TOPICS = new Set(['run', 'host', 'workspace', 'assistant', 'workflow']);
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
    const chunks = []; let total = 0; let done = false;
    const fail = (msg, status) => { if (done) return; done = true; clearTimeout(timer); reject(Object.assign(new Error(msg), { status })); };
    const timer = setTimeout(() => { req.destroy(); fail('callback read timeout', 408); }, timeoutMs);
    timer.unref?.();
    req.on('data', c => { if (done) return; total += c.length; if (total > maxBytes) { req.destroy(); fail('callback payload too large', 413); return; } chunks.push(c); });
    req.on('aborted', () => fail('callback request aborted', 400));
    req.on('end', () => { if (!done) { done = true; clearTimeout(timer); resolve(Buffer.concat(chunks)); } });
    req.on('error', err => { if (!done) { done = true; clearTimeout(timer); reject(Object.assign(err, { status: 400 })); } });
  });
}

function writeJson(res, status, obj) {
  res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(obj));
}

function sendStatic(req, res, contentType, body, extraHeaders = {}) {
  res.statusCode = 200; res.setHeader('content-type', contentType); res.setHeader('content-length', String(Buffer.byteLength(body)));
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Create Mobile Approval PWA and Mode 7B IM Callback HTTP handlers mounted via `dsh` official `webServer.register` (N4). */
export function createMobileApprovalHttp({ notifyService, admit, rateLimitMax = 60, rateLimitWindowMs = 60_000 }) {
  const rateBuckets = new Map();
  function allowRate(key, nowMs = Date.now()) {
    let b = rateBuckets.get(key);
    if (!b || nowMs - b.windowStart >= rateLimitWindowMs) {
      if (rateBuckets.size > 4096) rateBuckets.clear();
      b = { windowStart: nowMs, count: 0 };
      rateBuckets.set(key, b);
    }
    b.count += 1;
    return b.count <= rateLimitMax;
  }
  function handlePwa(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('allow', 'GET, HEAD'); res.statusCode = 405; res.end('method not allowed'); return; }
    const pathname = String(req.url ?? '').split('?')[0];
    if (pathname === `${MOBILE_PWA_PREFIX}/manifest.json`) return sendStatic(req, res, 'application/manifest+json; charset=utf-8', MANIFEST_JSON, { 'cache-control': 'no-cache' });
    if (pathname === `${MOBILE_PWA_PREFIX}/icon.svg`) return sendStatic(req, res, 'image/svg+xml; charset=utf-8', ICON_SVG, { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
    const pngIcon = PNG_ICONS.get(pathname);
    if (pngIcon) return sendStatic(req, res, 'image/png', pngIcon, { 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
    const verdict = admit?.(req);
    if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict) {
      const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
      res.statusCode = status; res.end(status === 401 ? 'unauthorized' : 'forbidden'); return;
    }
    const base = { 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' };
    if (pathname === `${MOBILE_PWA_PREFIX}/sw.js`) return sendStatic(req, res, 'text/javascript; charset=utf-8', SERVICE_WORKER_JS, { ...base, 'service-worker-allowed': `${MOBILE_PWA_PREFIX}/` });
    if (pathname === `${MOBILE_PWA_PREFIX}/app.mjs`) {
      sendStatic(req, res, 'text/javascript; charset=utf-8', `${MOBILE_COPY_JS}\n${MOBILE_REMOTE_JS}\n${MOBILE_ASSISTANT_JS}\n${MOBILE_WORKFLOWS_JS}\n${MOBILE_APP_JS}`, base);
      return;
    }
    if (pathname !== MOBILE_PWA_PREFIX && pathname !== `${MOBILE_PWA_PREFIX}/` && pathname !== `${MOBILE_PWA_PREFIX}/index.html`) {
      writeJson(res, 404, { ok: false, error: 'not-found' });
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
    const remoteKey = `${req.socket?.remoteAddress ?? 'unknown'}:${m[1]}`;
    if (!allowRate(remoteKey)) { writeJson(res, 429, { ok: false, error: 'rate-limited' }); return; }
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
    const disposers = [
      webServer.register({ kind: 'exact', path: `${MOBILE_PWA_PREFIX}/manifest.json`, auth: 'anonymous', handler: handlePwa }),
      webServer.register({ kind: 'exact', path: `${MOBILE_PWA_PREFIX}/icon.svg`, auth: 'anonymous', handler: handlePwa }),
      ...[...PNG_ICONS.keys()].map(p => webServer.register({ kind: 'exact', path: p, auth: 'anonymous', handler: handlePwa })),
      webServer.register({ kind: 'prefix', path: MOBILE_PWA_PREFIX, handler: handlePwa }),
      webServer.register({ kind: 'prefix', path: IM_CALLBACK_PREFIX, auth: 'anonymous', handler: handleImCallback }),
    ];
    return () => { for (let i = disposers.length - 1; i >= 0; i -= 1) disposers[i]?.(); };
  }

  return { handlePwa, handleImCallback, mount };
}
