// Static HTML, Web App Manifest, and Service Worker templates for Mobile Approval PWA (/agent-studio-mobile/*).
import { MOBILE_PWA_PREFIX } from './constants.mjs';

export const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#0f172a"/><path d="M36 88 64 28l28 60h-14l-14-31-14 31z" fill="#38bdf8"/><circle cx="64" cy="84" r="8" fill="#22c55e"/></svg>';

export const MANIFEST_JSON = JSON.stringify({
  name: 'Agent Studio Approvals',
  short_name: 'Studio',
  start_url: `${MOBILE_PWA_PREFIX}/`,
  scope: `${MOBILE_PWA_PREFIX}/`,
  display: 'standalone',
  background_color: '#0f172a',
  theme_color: '#0f172a',
  icons: [
    { src: `${MOBILE_PWA_PREFIX}/icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
    { src: `${MOBILE_PWA_PREFIX}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: `${MOBILE_PWA_PREFIX}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
  ],
}, null, 2);

export const SERVICE_WORKER_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (err) { console.warn('[agent-studio-sw] invalid push payload', err); }
  const isAssistant = data.type === 'urgent_triage' || data.type === 'checkpoint_parked' || data.type === 'morning_digest';
  const title = isAssistant
    ? (data.title || 'Agent Studio Assistant')
    : (data.workspace_name ? ('Approval · ' + data.workspace_name) : 'Agent Studio Approval');
  const body = isAssistant
    ? (data.body || title)
    : ((data.tool_name ? data.tool_name + ' on ' : '') + (data.host_name || 'host'));
  const tag = data.tag || data.approval_id || data.checkpoint_id || data.triage_id || data.run_id || 'agent-studio-approval';
  const rawPath = typeof data.path === 'string' && data.path.startsWith('${MOBILE_PWA_PREFIX}') ? data.path : '${MOBILE_PWA_PREFIX}/';
  event.waitUntil(self.registration.showNotification(title, { body, tag, data: { path: rawPath } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const rawTarget = (event.notification.data && event.notification.data.path) || '${MOBILE_PWA_PREFIX}/';
  const target = typeof rawTarget === 'string' && rawTarget.startsWith('${MOBILE_PWA_PREFIX}') ? rawTarget : '${MOBILE_PWA_PREFIX}/';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.includes('${MOBILE_PWA_PREFIX}')) {
        await c.focus();
        try { if (typeof c.navigate === 'function') await c.navigate(target); } catch (err) { console.warn('[agent-studio-sw] navigate skipped', err); }
        return;
      }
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
<meta name="theme-color" content="#0f172a" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<title>Agent Studio · Mobile Approvals</title>
<link rel="manifest" href="${MOBILE_PWA_PREFIX}/manifest.json" />
<link rel="icon" type="image/svg+xml" href="${MOBILE_PWA_PREFIX}/icon.svg" />
<link rel="apple-touch-icon" sizes="180x180" href="${MOBILE_PWA_PREFIX}/apple-touch-icon.png" />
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
  *, *::before, *::after { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: clip; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); max-width: 640px; margin-inline: auto; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  h1 { font-size: 18px; margin: 0; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 16px 0 8px; }
  .tabs { display: flex; gap: 6px; margin-bottom: 12px; }
  .tab-btn { flex: 1 1 0; min-width: 0; min-height: 38px; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--muted); font-size: 13px; font-weight: 600; cursor: pointer; padding: 4px 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tab-btn[data-active="1"] { color: var(--ink); border-color: #38bdf8; box-shadow: inset 0 0 0 1px #38bdf866; }
  @media (max-width: 460px) { .tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .wf-form { display: flex; flex-direction: column; gap: 4px; }
  .wf-field { width: 100%; max-width: 100%; min-width: 0; min-height: 38px; border-radius: 10px; border: 1px solid var(--border); background: var(--pre-bg); color: var(--ink); padding: 6px 10px; font-size: 14px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 12px; min-width: 0; max-width: 100%; overflow: hidden; overflow-wrap: anywhere; word-break: break-word; }
  .card[data-focused="1"] { border-color: #38bdf8; box-shadow: 0 0 0 2px #38bdf855; }
  .meta { font-size: 12px; color: var(--muted); margin-bottom: 6px; overflow-wrap: anywhere; }
  .ap-head { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 6px; }
  .ap-reason { font-size: 13.5px; line-height: 1.45; margin-bottom: 6px; overflow-wrap: anywhere; word-break: break-word; }
  .ap-raw { margin-top: 6px; font-size: 12px; color: var(--muted); }
  .ap-raw summary { cursor: pointer; user-select: none; }
  pre { background: var(--pre-bg); padding: 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; border: 1px solid var(--border); margin: 6px 0; }
  .tail-pre { max-height: 240px; overflow-y: auto; font-size: 11.5px; line-height: 1.45; }
  .steer-form { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
  .steer-form input { flex: 1 1 180px; min-height: 40px; border-radius: 10px; border: 1px solid var(--border); background: var(--pre-bg); color: var(--ink); padding: 0 10px; font-size: 14px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
  .hdr-acts { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  button, a.pill { min-height: 36px; border-radius: 10px; border: 1px solid var(--btn-border); background: var(--btn-bg); color: var(--btn-ink); font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; padding: 0 11px; box-sizing: border-box; }
  .row button { flex: 1 1 90px; min-height: 44px; font-size: 15px; }
  button.allow { background: #16a34a; border-color: #22c55e; color: #ffffff; }
  button.deny { background: #dc2626; border-color: #ef4444; color: #ffffff; }
  button.warn-confirm { background: #b45309; border-color: #f59e0b; color: #ffffff; }
  button:disabled { opacity: 0.5; }
  .muted { color: var(--muted); font-size: 14px; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
  .stat-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 12px; background: var(--chip-bg); border: 1px solid var(--border); color: var(--chip-ink); white-space: nowrap; flex: none; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .chip.ok { border-color: #22c55e66; color: var(--ok-ink); }
  .chip.bad { border-color: #ef444466; color: var(--bad-ink); }
  .chip.warn { border-color: #eab30866; color: var(--warn-ink); }
  .run-item { display: flex; flex-direction: column; gap: 4px; padding: 8px 6px; border-top: 1px solid var(--row-sep); font-size: 13px; border-radius: 6px; min-width: 0; }
  .run-item:first-child { border-top: 0; padding-top: 2px; }
  .run-clickable { cursor: pointer; }
  .run-clickable[data-selected="1"] { background: #38bdf81a; }
  .run-top { display: flex; align-items: center; justify-content: space-between; gap: 6px 8px; flex-wrap: wrap; min-width: 0; }
  .run-top > strong { min-width: 0; flex: 1 1 160px; overflow-wrap: anywhere; word-break: break-word; }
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
<nav id="mobile-tabs" class="tabs" data-testid="mobile-tabs">
  <button type="button" class="tab-btn" data-tab="approvals" data-active="1" data-testid="mobile-tab-approvals">Approvals</button>
  <button type="button" class="tab-btn" data-tab="assistant" data-active="0" data-testid="mobile-tab-assistant">Assistant</button>
  <button type="button" class="tab-btn" data-tab="workflows" data-active="0" data-testid="mobile-tab-workflows">Workflows</button>
  <button type="button" class="tab-btn" data-tab="runs" data-active="0" data-testid="mobile-tab-runs">Remote Runs</button>
</nav>
<div id="status" class="muted" role="status" aria-live="polite" style="margin-bottom:12px;">Loading pending approvals…</div>
<section id="run-drawer" hidden></section>
<div id="approvals-pane">
  <main id="list"></main>
  <section id="overview"></section>
</div>
<div id="assistant-pane" hidden>
  <section id="assistant-digest"></section>
  <section id="assistant-checkpoints"></section>
  <section id="assistant-triage"></section>
</div>
<div id="workflows-pane" hidden>
  <section id="workflows-start"></section>
  <section id="workflows-list"></section>
</div>
<div id="runs-pane" hidden>
  <section id="runs-list"></section>
</div>
<script type="module" src="${MOBILE_PWA_PREFIX}/app.mjs"></script>
</body>
</html>`;

export const MOBILE_COPY_JS = `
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
    noRecentRuns: 'No recent agent runs.', desktopTip: 'Tap any run to inspect output/diff or steer; open Desktop Console above for full controls.',
    tabApprovals: 'Approvals', tabAssistant: 'Assistant', tabWorkflows: 'Workflows', tabRuns: 'Remote Runs', highRiskTag: 'High Risk', confirmHighRisk: 'Tap again to confirm Allow',
    wfStartTitle: 'Quick-Start Playbook', wfPlaybookLbl: 'Playbook', wfWorkspaceLbl: 'Workspace', wfGoalLbl: 'Goal', wfGoalPh: 'Describe workflow goal…', wfStartBtn: 'Start Workflow',
    wfNeedWorkspace: 'Select a ready workspace for this Playbook.', wfStarted: id => 'Workflow ' + id + ' started.',
    wfRunsTitle: 'Detached Workflows', wfEmpty: 'No workflow runs yet.', wfStages: 'Stages', wfHideStages: 'Hide stages',
    wfReviewGate: 'Review Gate', wfCancel: 'Cancel', wfResumed: id => 'Workflow ' + id + ' resumed.', wfCancelled: id => 'Workflow ' + id + ' cancelled.',
    wfStatus: { queued: 'queued', running: 'running', sleeping_awaiting_human: 'awaiting sign-off', completed: 'done', failed: 'failed', cancelled: 'cancelled', pending: 'pending', skipped: 'skipped' },
    asDigestTitle: 'Morning & Attention Digest', asDigestClear: 'All clear — no open triage or checkpoints.',
    asUrgentCnt: n => n + ' urgent', asActionCnt: n => n + ' action', asCpCnt: n => n + ' checkpoint(s)',
    asPriority: { urgent: 'urgent', action: 'action', info: 'info', noise: 'noise' },
    asCpTitle: 'Overnight Checkpoints', asCpEmpty: 'No sleeping checkpoints.', asCpResume: 'Resume', asCpResumeDrift: 'Confirm HEAD drift & Resume', asCpCancel: 'Cancel', asCpConfirmCancel: 'Confirm Cancel', asCpDriftWarn: 'Git HEAD changed since park — verify before resuming.',
    asCpResumed: id => id + ' resumed.', asCpCancelled: id => id + ' cancelled.',
    asTriageTitle: 'Read-Only Event Triage', asTriageEmpty: 'No open triage items.', asTriagePromote: 'Send to Assistant', asTriageDismiss: 'Dismiss', asFallbackTag: 'regex fallback',
    asTriagePromoted: id => id + ' sent to Assistant.', asTriageDismissed: id => id + ' dismissed.',
    asTriageNeedsSession: 'No live Resident Assistant session yet — open Personal Assistant on Desktop once to initialize it, then retry.',
    rawPayload: 'Raw approval JSON', diffLabel: 'Changed files', diffFiles: n => n + ' file(s)', noDiff: 'No workspace diff summary yet.',
    tailLabel: 'Live output tail', loadingTail: 'Loading run output & diff…', noTail: 'No output events recorded yet.',
    steerPlaceholder: 'Send follow-up instruction to this run…', steerSend: 'Steer', steerSent: 'Follow-up instruction sent.',
    steerBlockedApproval: 'Resolve the pending approval above before sending follow-up input.',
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
    noRecentRuns: '暂无近期运行记录。', desktopTip: '点击任意运行可实时查看输出/Diff 或远程 Steer；如需新建会话或调整档案，可点击上方「桌面端」。',
    tabApprovals: '待审批', tabAssistant: '助手摘要', tabWorkflows: '异步编排', tabRuns: '远程运行', highRiskTag: '高危操作', confirmHighRisk: '再次点击确认批准',
    wfStartTitle: '快捷启动 Playbook', wfPlaybookLbl: '编排模板', wfWorkspaceLbl: '目标工作区', wfGoalLbl: '任务目标', wfGoalPh: '输入本轮编排目标…', wfStartBtn: '启动编排',
    wfNeedWorkspace: '请先为该 Playbook 选择一个就绪工作区。', wfStarted: id => '编排 ' + id + ' 已启动。',
    wfRunsTitle: '异步编排任务', wfEmpty: '暂无异步编排运行记录。', wfStages: '阶段明细', wfHideStages: '收起阶段',
    wfReviewGate: '去审批闸门', wfCancel: '中止', wfResumed: id => '编排 ' + id + ' 已放行继续。', wfCancelled: id => '编排 ' + id + ' 已中止。',
    wfStatus: { queued: '排队中', running: '运行中', sleeping_awaiting_human: '休眠待审', completed: '已完成', failed: '失败', cancelled: '已取消', pending: '待执行', skipped: '已跳过' },
    asDigestTitle: '晨间摘要与注意力队列', asDigestClear: '全部清空 — 暂无待处理分诊或过夜检查点。',
    asUrgentCnt: n => '紧急 ' + n, asActionCnt: n => '待处理 ' + n, asCpCnt: n => '过夜检查点 ' + n,
    asPriority: { urgent: '紧急', action: '待处理', info: '提示', noise: '低优' },
    asCpTitle: '过夜人工检查点', asCpEmpty: '暂无等待恢复的检查点。', asCpResume: '恢复继续', asCpResumeDrift: '确认 HEAD 漂移并恢复', asCpCancel: '取消', asCpConfirmCancel: '再次点击确认取消', asCpDriftWarn: '仓库 HEAD 已变化，请复核后再恢复。',
    asCpResumed: id => id + ' 已恢复继续。', asCpCancelled: id => id + ' 已取消。',
    asTriageTitle: '只读事件分诊队列', asTriageEmpty: '暂无待处理分诊事件。', asTriagePromote: '发给常驻助手', asTriageDismiss: '忽略', asFallbackTag: '规则兜底',
    asTriagePromoted: id => id + ' 已转入常驻助手。', asTriageDismissed: id => id + ' 已忽略。',
    asTriageNeedsSession: '尚无活跃常驻助手会话 — 请先在桌面端打开一次常驻助手初始化会话后再重试。',
    rawPayload: '查看原始审批 JSON', diffLabel: '代码改动摘要', diffFiles: n => n + ' 个改动文件', noDiff: '暂无工作区 Diff 摘要。',
    tailLabel: '实时输出尾部', loadingTail: '正在加载输出与改动摘要…', noTail: '暂无输出事件。',
    steerPlaceholder: '向运行中的 Agent 发送追加指令…', steerSend: '发送指令', steerSent: '已发送追加指令。',
    steerBlockedApproval: '当前任务正等待审批，请先在待审批卡片完成裁决。',
    state: { running: '运行中', starting: '启动中', queued: '排队中', completed: '已完成', failed: '失败', interrupted: '已中止' },
  },
};
`.trim();
