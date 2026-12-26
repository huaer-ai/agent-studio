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
  :root {
    color-scheme: dark light;
    --bg: #0f172a; --ink: #e2e8f0; --muted: #94a3b8; --card: #1e293b; --border: #334155;
    --pre-bg: #020617; --btn-bg: #334155; --btn-border: #475569; --btn-ink: #f8fafc;
    --chip-bg: #0f172a; --chip-ink: #cbd5e1; --ok-ink: #86efac; --bad-ink: #fca5a5; --warn-ink: #fde047;
    --err-bg: #450a0a66; --err-border: #ef444444; --row-sep: #33415588;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc; --ink: #0f172a; --muted: #475569; --card: #ffffff; --border: #cbd5e1;
      --pre-bg: #f1f5f9; --btn-bg: #f1f5f9; --btn-border: #cbd5e1; --btn-ink: #0f172a;
      --chip-bg: #f8fafc; --chip-ink: #334155; --ok-ink: #15803d; --bad-ink: #b91c1c; --warn-ink: #a16207;
      --err-bg: #fef2f2; --err-border: #fecaca; --row-sep: #e2e8f0;
    }
  }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); padding: 16px; max-width: 640px; margin-inline: auto; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
  h1 { font-size: 18px; margin: 0; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 16px 0 8px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 12px; }
  .meta { font-size: 12px; color: var(--muted); margin-bottom: 8px; }
  pre { background: var(--pre-bg); padding: 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; border: 1px solid var(--border); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
  .hdr-acts { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  button, a.pill { min-height: 36px; border-radius: 10px; border: 1px solid var(--btn-border); background: var(--btn-bg); color: var(--btn-ink); font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; padding: 0 11px; box-sizing: border-box; }
  .row button { flex: 1 1 90px; min-height: 44px; font-size: 15px; }
  button.allow { background: #16a34a; border-color: #22c55e; color: #ffffff; }
  button.deny { background: #dc2626; border-color: #ef4444; color: #ffffff; }
  button:disabled { opacity: 0.5; }
  .muted { color: var(--muted); font-size: 14px; }
  .stat-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 12px; background: var(--chip-bg); border: 1px solid var(--border); color: var(--chip-ink); white-space: nowrap; flex: none; }
  .chip.ok { border-color: #22c55e66; color: var(--ok-ink); }
  .chip.bad { border-color: #ef444466; color: var(--bad-ink); }
  .chip.warn { border-color: #eab30866; color: var(--warn-ink); }
  .run-item { display: flex; flex-direction: column; gap: 4px; padding: 8px 0; border-top: 1px solid var(--row-sep); font-size: 13px; }
  .run-item:first-child { border-top: 0; padding-top: 0; }
  .run-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .run-main { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .run-err { font-size: 11.5px; color: var(--bad-ink); background: var(--err-bg); border: 1px solid var(--err-border); border-radius: 6px; padding: 4px 7px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
</head>
<body>
<header>
  <h1 id="page-title">Studio Approvals</h1>
  <div class="hdr-acts">
    <span id="sse-pill" class="chip" data-testid="mobile-sse-status">…</span>
    <a id="console-link" class="pill" href="/">Console</a>
    <button id="lang-btn" type="button">中文</button>
    <button id="push-btn" type="button">Enable Push</button>
    <button id="refresh-btn" type="button">Refresh</button>
  </div>
</header>
<div id="status" class="muted" role="status" aria-live="polite" style="margin-bottom:12px;">Loading pending approvals…</div>
<main id="list"></main>
<section id="overview"></section>
<script type="module" src="${MOBILE_PWA_PREFIX}/app.mjs"></script>
</body>
</html>`;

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

const COPY = {
  en: {
    title: 'Studio Approvals', console: 'Console', langToggle: '中文', enablePush: 'Enable Push', refresh: 'Refresh',
    loading: 'Loading pending approvals…', allClear: 'All clear — no pending approvals.',
    pendingCount: n => n + ' pending approval(s)', submitted: d => 'Decision submitted (' + d + ').',
    allow: 'Allow', deny: 'Deny', interrupt: 'Interrupt',
    fetchingPreview: 'Fetching reviewed preview…', previewErr: m => 'Unable to load full preview: ' + m,
    pushEnabled: 'WebPush enabled on this device.',
    pushUnsupported: 'WebPush requires HTTPS (or localhost) with Service Worker & PushManager support (on iOS, Add to Home Screen first).',
    pushDenied: 'Notification permission denied.',
    pushErr: m => 'Push error: ' + m, errPrefix: m => 'Error: ' + m, loadErr: m => 'Load error: ' + m,
    sseLive: 'Live', sseConnecting: 'Connecting…', ssePolling: 'Reconnecting · polling', sseExpired: 'Session expired',
    authExpired: 'Session expired — reload or open Console to sign in again.',
    streamUnavail: m => 'Live stream unavailable (polling active): ' + m,
    defaultModel: 'default', decisions: { allow: 'allow', deny: 'deny', interrupt: 'interrupt' },
    rel: (n, u) => n + u,
    fleetTitle: 'Fleet & Recent Activity', hostsOnline: (ok, tot) => ok + '/' + tot + ' hosts online',
    runningRuns: n => n + ' running', failedRuns: n => n + ' failed',
    noRecentRuns: 'No recent agent runs.', desktopTip: 'Open Desktop Console above to start tasks or edit profiles.',
    state: { running: 'running', starting: 'starting', queued: 'queued', completed: 'done', failed: 'failed', interrupted: 'stopped' },
  },
  zh: {
    title: '随身审批 · Studio', console: '桌面端', langToggle: 'EN', enablePush: '开启推送', refresh: '刷新',
    loading: '正在加载待审批任务…', allClear: '全部已清空 — 当前无待审批任务。',
    pendingCount: n => '有 ' + n + ' 项任务等待审批', submitted: d => '已提交裁决（' + d + '）。',
    allow: '批准执行', deny: '拒绝', interrupt: '中止任务',
    fetchingPreview: '正在加载完整命令预览…', previewErr: m => '无法加载完整预览：' + m,
    pushEnabled: '当前设备已启用 WebPush 推送。',
    pushUnsupported: 'WebPush 需要 HTTPS（或 localhost）且浏览器支持 Service Worker 与 PushManager（iOS 需先添加到主屏幕）。',
    pushDenied: '通知权限已被拒绝。',
    pushErr: m => '推送开启失败：' + m, errPrefix: m => '操作失败：' + m, loadErr: m => '加载失败：' + m,
    sseLive: '实时推送', sseConnecting: '连接中…', ssePolling: '重连中 · 轮询', sseExpired: '会话已过期',
    authExpired: '登录会话已过期 — 请刷新页面或点击上方「桌面端」重新认证。',
    streamUnavail: m => '实时推送暂不可用，已切换定时刷新：' + m,
    defaultModel: '默认模型', decisions: { allow: '批准执行', deny: '拒绝', interrupt: '中止任务' },
    rel: (n, u) => n + ({ s: '秒前', m: '分钟前', h: '小时前', d: '天前' }[u] || u),
    fleetTitle: '主机状态与近期运行', hostsOnline: (ok, tot) => '主机在线 ' + ok + '/' + tot,
    runningRuns: n => '运行中 ' + n, failedRuns: n => '失败 ' + n,
    noRecentRuns: '暂无近期运行记录。', desktopTip: '如需新建会话或调整档案，可随时点击上方「桌面端」进入完整控制台。',
    state: { running: '运行中', starting: '启动中', queued: '排队中', completed: '已完成', failed: '失败', interrupted: '已中止' },
  },
};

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

function makeOpId(approvalId) {
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  return 'mobile:' + approvalId + ':' + rnd;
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
  card.querySelectorAll('button').forEach(b => { b.disabled = true; });
  const c = tr();
  try {
    const payload = command === 'interrupt'
      ? { op_id: makeOpId(approvalId), run_id: runId, command: 'interrupt' }
      : { op_id: makeOpId(approvalId), run_id: runId, command: 'approve', approval_id: approvalId, decision };
    await rpc('agent.control', payload);
    const key = decision || command;
    statusEl.textContent = c.submitted((c.decisions && c.decisions[key]) || key);
    await load();
  } catch (err) {
    statusEl.textContent = c.errPrefix(err.message);
    card.querySelectorAll('button').forEach(b => { b.disabled = false; });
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

async function load() {
  applyChromeCopy();
  const c = tr();
  try {
    const [data, hosts, workspaces, hist] = await Promise.all([
      rpc('agent.list', {}),
      rpc('host.list', {}).catch(() => []),
      rpc('workspace.list', {}).catch(() => []),
      rpc('agent.history', { limit: 12 }).catch(() => ({ runs: [] })),
    ]);
    const wsNames = new Map((Array.isArray(workspaces) ? workspaces : []).map(w => [w.workspace_id, w.name]));
    const liveRuns = data?.runs ?? [];
    const pending = liveRuns.filter(r => r.state === 'running' && r.pending_approval_id);
    statusEl.textContent = pending.length ? c.pendingCount(pending.length) : c.allClear;
    listEl.innerHTML = '';
    for (const run of pending) {
      const card = document.createElement('section');
      card.className = 'card';
      card.dataset.testid = 'mobile-approval-card';
      let detailText = c.fetchingPreview;
      try {
        const attached = await rpc('agent.control', { op_id: makeOpId(run.pending_approval_id), run_id: run.run_id, command: 'attach', last_seq: 0 });
        const reqEv = (attached?.events ?? []).slice().reverse().find(e => e.kind === 'approval_request' && (e.approval_id ?? e.data?.approval_id) === run.pending_approval_id);
        detailText = reqEv ? JSON.stringify(reqEv.detail ?? reqEv.data ?? reqEv, null, 2) : ('Approval ID: ' + run.pending_approval_id);
      } catch (e) { detailText = c.previewErr(e.message); }
      const wsLabel = wsNames.get(run.environment_id) || run.environment_id;
      card.innerHTML = '<div class="meta">' + esc(run.backend) + ' · ' + esc(wsLabel) + ' · ' + esc(run.pending_approval_id) + '</div>'
        + '<pre>' + esc(detailText) + '</pre>'
        + '<div class="row">'
        + '<button class="allow" data-act="allow">' + esc(c.allow) + '</button>'
        + '<button class="deny" data-act="deny">' + esc(c.deny) + '</button>'
        + '<button data-act="interrupt">' + esc(c.interrupt) + '</button></div>';
      card.querySelector('[data-act=allow]').onclick = () => decide(run.run_id, run.pending_approval_id, 'approve', 'allow', card);
      card.querySelector('[data-act=deny]').onclick = () => decide(run.run_id, run.pending_approval_id, 'approve', 'deny', card);
      card.querySelector('[data-act=interrupt]').onclick = () => decide(run.run_id, run.pending_approval_id, 'interrupt', null, card);
      listEl.appendChild(card);
    }
    const mergedMap = new Map();
    for (const r of (hist?.runs ?? [])) if (r?.run_id) mergedMap.set(r.run_id, r);
    for (const r of liveRuns) if (r?.run_id) mergedMap.set(r.run_id, { ...(mergedMap.get(r.run_id) || {}), ...r });
    renderOverview(hosts, [...mergedMap.values()], wsNames);
  } catch (err) { statusEl.textContent = c.loadErr(err.message); }
}

langBtn.onclick = () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('agent-studio-pwa-lang', lang); } catch (err) { console.warn('[agent-studio-pwa] lang save skipped', err); }
  void load();
};

pushBtn.onclick = async () => {
  const c = tr();
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error(c.pushUnsupported);
    const reg = await navigator.serviceWorker.register('${MOBILE_PWA_PREFIX}/sw.js', { scope: '${MOBILE_PWA_PREFIX}/' });
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(c.pushDenied);
    const { public_key } = await rpc('notify.vapid_public_key', {});
    const pad = '='.repeat((4 - (public_key.length % 4)) % 4);
    const keyBytes = Uint8Array.from(atob((public_key + pad).replace(/-/g, '+').replace(/_/g, '/')), c0 => c0.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    const json = sub.toJSON();
    await rpc('notify.push.subscribe', { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth_secret: json.keys.auth, label: navigator.platform || 'Mobile' });
    statusEl.textContent = c.pushEnabled;
  } catch (err) { statusEl.textContent = c.pushErr(err.message); }
};

refreshBtn.onclick = () => void load();
applyChromeCopy();
void load();
function setPolling(on) {
  if (on && !pollTimer) pollTimer = setInterval(() => void load(), 5000);
  if (!on && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
let es = null;
function markUnauthorized() {
  if (sseMode === 'unauthorized') return;
  sseMode = 'unauthorized'; setPolling(false);
  if (es) { try { es.close(); } catch (err) { console.warn('[agent-studio-pwa] close skipped', err); } es = null; }
  listEl.innerHTML = ''; statusEl.setAttribute('role', 'alert'); statusEl.textContent = tr().authExpired; renderSsePill();
}
try {
  es = new EventSource('/agent-studio-events');
  const onLive = () => { if (sseMode === 'unauthorized') return; sseMode = 'live'; setPolling(false); renderSsePill(); };
  es.onopen = onLive; es.addEventListener('snapshot', onLive);
  es.addEventListener('change', () => { onLive(); void load(); });
  es.onerror = () => {
    if (sseMode === 'unauthorized') return;
    void fetch('/agent-studio-events', { method: 'HEAD', credentials: 'same-origin' })
      .then(probe => {
        if (probe.status === 401 || probe.status === 403) { markUnauthorized(); return; }
        if (sseMode !== 'unauthorized') { sseMode = 'polling'; setPolling(true); renderSsePill(); }
      })
      .catch(err => {
        console.warn('[agent-studio-pwa] auth probe skipped', err);
        if (sseMode !== 'unauthorized') { sseMode = 'polling'; setPolling(true); renderSsePill(); }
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
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'");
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
