// Static HTML, Web App Manifest, and Service Worker templates for Mobile Approval PWA (/agent-studio-mobile/*).
import { MOBILE_PWA_PREFIX } from './constants.mjs';

export const MANIFEST_JSON = JSON.stringify({
  name: 'Agent Studio Approvals',
  short_name: 'Studio',
  start_url: `${MOBILE_PWA_PREFIX}/`,
  scope: `${MOBILE_PWA_PREFIX}/`,
  display: 'standalone',
  background_color: '#0f172a',
  theme_color: '#0f172a',
}, null, 2);

export const SERVICE_WORKER_JS = `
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

export const MOBILE_HTML = `<!doctype html>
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
