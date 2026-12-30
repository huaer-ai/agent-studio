// Global M1 UI widgets (sidebar approval badge, conversation dock alert bar, session environment bar)
// and live SSE + opt-in desktop notification runtime. Inlined into workspaces-tab.mjs by assets.mjs.
import { createEventStreamController, createApprovalNotifier } from './event-stream.mjs';
import { createCommandPalette } from './command-palette.mjs';
import { createQuickModelSetupModal, createSessionCockpit, createSidebarSessionBadge, openQuickModelSetup } from './session-cockpit.mjs';
import { openSidebarWorkbench } from './sidebar-workbench.mjs';
import { installDshNativeSlots } from './dsh-slots.mjs';
export { openQuickModelSetup };

const EW_NOTIFY_STORAGE_KEY = 'agent-studio-desktop-alerts';
const EW_CHIME_STORAGE_KEY = 'agent-studio-chime';
const EW_TITLE_PREFIX_RE = /^\(\d+\)\s+/;

function ewLoadNotifyPref() {
  try { return globalThis.localStorage?.getItem(EW_NOTIFY_STORAGE_KEY) === '1'; } catch { return false; }
}

function ewSaveNotifyPref(on) {
  try { globalThis.localStorage?.setItem(EW_NOTIFY_STORAGE_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

function ewIsChimeEnabled() {
  try { return globalThis.localStorage?.getItem(EW_CHIME_STORAGE_KEY) === '1'; } catch { return false; }
}

export function ewUpdateTitleBadge(count, doc = globalThis.document) {
  if (!doc || typeof doc.title !== 'string') return;
  const base = doc.title.replace(EW_TITLE_PREFIX_RE, '');
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const next = n > 0 ? `(${n}) ${base}` : base;
  if (doc.title !== next) doc.title = next;
}

function ewPlayChime(kind = 'done') {
  if (!ewIsChimeEnabled()) return;
  try {
    const AC = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (typeof AC !== 'function') return;
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const freqs = kind === 'warn' ? [523.25, 392.0] : [587.33, 880.0];
    osc.frequency.setValueAtTime(freqs[0], ctx.currentTime);
    osc.frequency.setValueAtTime(freqs[1], ctx.currentTime + 0.07);
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.22);
    setTimeout(() => { try { void ctx.close?.(); } catch { /* ignore */ } }, 300);
  } catch (err) { void err; }
}

export function ewBackgroundAlertForChange(payload, isZh) {
  if (!payload || typeof payload !== 'object') return null;
  const topic = String(payload.topic ?? payload.kind ?? payload.entity ?? '').toLowerCase();
  const detail = payload.detail && typeof payload.detail === 'object' ? payload.detail : {};
  const action = String(payload.action ?? '').toLowerCase();
  const state = String(detail.state ?? payload.state ?? payload.status ?? '').toLowerCase();
  const label = String(detail.label || payload.label || payload.resource_id || payload.id || payload.run_id || '');
  const zh = Boolean(isZh);
  if (topic === 'run' && (state === 'completed' || state === 'failed' || action === 'completed' || action === 'failed')) {
    const failed = state === 'failed' || action === 'failed';
    return {
      tone: failed ? 'warn' : 'done',
      title: zh ? (failed ? '代理运行失败' : '代理任务已完成') : (failed ? 'Agent run failed' : 'Agent run completed'),
      body: label,
    };
  }
  const ciState = String(detail.ci_state ?? '').toLowerCase();
  if (topic === 'pr' && (ciState === 'failing' || state === 'failing' || state === 'failed' || action === 'ci_failed' || action === 'failing' || action === 'failed')) {
    return {
      tone: 'warn',
      title: zh ? 'PR CI 检查失败' : 'PR CI checks failed',
      body: String(detail.repo || payload.repo || payload.resource_id || payload.id || ''),
    };
  }
  if (topic === 'autopilot' && (state === 'awaiting_human' || state === 'failed' || action === 'held' || action === 'awaiting_human' || action === 'failed')) {
    return {
      tone: 'warn',
      title: zh ? 'Autopilot 需要人工确认' : 'Autopilot requires attention',
      body: String(detail.ap_run_id || payload.ap_run_id || payload.resource_id || payload.id || ''),
    };
  }
  if (topic === 'assistant' && action === 'triage_ingested' && String(detail.priority ?? '').toLowerCase() === 'urgent' && detail.suppress_alert !== true) {
    return {
      tone: 'warn',
      title: zh ? '个人助手：收到紧急分诊事件' : 'Personal Assistant: urgent triage alert',
      body: String(detail.source_kind || payload.resource_id || ''),
      tab: 'notify',
      intent: { view: 'assistant' },
      resourceId: String(detail.triage_id || payload.resource_id || ''),
    };
  }
  if ((topic === 'assistant' && action === 'park') || (topic === 'workflow' && action === 'workflow_sleeping')) {
    const rid = String(detail.checkpoint_id || detail.workflow_run_id || payload.resource_id || '');
    return {
      tone: 'warn',
      title: zh ? '过夜检查点等待人工审阅' : 'Overnight checkpoint awaiting human review',
      body: rid,
      tab: 'notify',
      intent: { view: 'assistant' },
      resourceId: rid,
    };
  }
  return null;
}

export function createEventRuntime({ isZh, onOpenRuns, onOpenTab, onSnapshot, onChange }) {
  let notifyEnabled = ewLoadNotifyPref();
  let bgUnread = 0;
  let lastApprovalsCount = 0;
  const prefListeners = new Set();
  const notifier = createApprovalNotifier({ onSelect: () => onOpenRuns?.() });

  const syncTitle = () => ewUpdateTitleBadge(lastApprovalsCount + bgUnread);
  const onVis = () => {
    if (globalThis.document && !globalThis.document.hidden && bgUnread > 0) {
      bgUnread = 0;
      syncTitle();
    }
  };
  globalThis.document?.addEventListener?.('visibilitychange', onVis);

  function setNotifyEnabled(next) {
    notifyEnabled = Boolean(next);
    ewSaveNotifyPref(notifyEnabled);
    for (const fn of prefListeners) { try { fn(notifyEnabled); } catch { /* ignore */ } }
  }

  const controller = createEventStreamController({
    onState: next => {
      onSnapshot?.(next);
      if (next.mode === 'unauthorized') {
        notifier.reset();
        lastApprovalsCount = 0; bgUnread = 0; syncTitle();
        return;
      }
      if (next.mode === 'live') {
        const prevCount = lastApprovalsCount;
        lastApprovalsCount = Array.isArray(next.pendingApprovals) ? next.pendingApprovals.length : 0;
        syncTitle();
        if (lastApprovalsCount > prevCount) ewPlayChime('warn');
        const zh = isZh();
        notifier.notify(next.pendingApprovals, {
          enabled: notifyEnabled,
          formatTitle: item => {
            const where = item.workspace_name || item.host_name || item.environment_id || '';
            return zh
              ? `待审批 · ${item.backend || '代理'}${where ? `（${where}）` : ''}`
              : `Approval needed · ${item.backend || 'agent'}${where ? ` (${where})` : ''}`;
          },
          formatBody: item => (zh
            ? `有运行中的代理正在等待你的审批裁决${item.session_id ? `（${item.session_id}）` : ''}。`
            : `A running agent is waiting for your decision${item.session_id ? ` (${item.session_id})` : ''}.`),
        });
      }
    },
    onChange: (payload, next) => {
      const alert = ewBackgroundAlertForChange(payload, isZh?.());
      if (alert) {
        if (globalThis.document?.hidden) {
          bgUnread += 1;
          syncTitle();
          if (notifyEnabled && typeof globalThis.Notification === 'function' && globalThis.Notification.permission === 'granted') {
            try {
              const tagId = alert.resourceId || payload?.resource_id || alert.title;
              const n = new globalThis.Notification(alert.title, { body: alert.body || undefined, tag: `as-bg-${tagId}` });
              n.onclick = () => { try { globalThis.window?.focus?.(); if (alert.tab && onOpenTab) onOpenTab(alert.tab, alert.intent); else onOpenRuns?.(); } catch { /* ignore */ } };
            } catch (err) { void err; }
          }
        }
        ewPlayChime(alert.tone);
      }
      onChange?.('change', { payload, state: next });
    },
    onResync: (payload, next) => onChange?.('resync', { payload, state: next }),
    onAuthRevoked: status => onChange?.('auth_revoked', { status }),
  });

  return {
    start: () => controller.start(),
    stop: () => {
      globalThis.document?.removeEventListener?.('visibilitychange', onVis);
      controller.stop(); notifier.reset();
      lastApprovalsCount = 0; bgUnread = 0; syncTitle();
    },
    getNotifyEnabled: () => notifyEnabled,
    onNotifyChange: fn => { prefListeners.add(fn); return () => prefListeners.delete(fn); },
    async toggleNotify(pendingApprovals = []) {
      const N = globalThis.Notification;
      if (typeof N !== 'function') return 'unsupported';
      if (notifyEnabled && N.permission === 'granted') {
        setNotifyEnabled(false);
        return N.permission;
      }
      let perm = N.permission;
      if (perm === 'default' && typeof N.requestPermission === 'function') {
        try { perm = await N.requestPermission(); } catch { perm = N.permission; }
      }
      if (perm === 'granted') {
        notifier.seed(pendingApprovals);
        setNotifyEnabled(true);
      }
      return perm;
    },
  };
}

/** Build safe navigation/palette actions that respect I5 non-anchor Super Agent targeting & #47 readiness checks. */
export function createStudioPaletteHandlers({ call, readTimeoutMs, getUiWorkspace, getDshWorkspaces, openStudioTab, sessionReady, selectDshModel }) {
  let inFlightStart = null;
  async function runStartSuperAgent({ newThread = false } = {}) {
    const uiWs = getUiWorkspace?.();
    if (!uiWs?.startSession && !uiWs?.openSession && !uiWs?.openWorkspace) { openStudioTab?.('runs'); return null; }
    const dshWs = getDshWorkspaces?.();
    let home = null;
    try {
      home = await call('assistant.home.open', { ...(newThread ? { new_thread: true } : {}) }, { timeoutMs: readTimeoutMs });
    } catch (err) { console.warn('agent-studio: assistant.home.open fallback:', err); }
    if (!newThread && home?.session_id && typeof uiWs?.openSession === 'function') {
      try { await uiWs.openSession(home.session_id); return { sessionId: home.session_id, workspaceId: home.dsh_workspace_id ?? null }; }
      catch (err) { console.warn('agent-studio: reopen resident assistant session fallback:', err); }
    }
    let centralId = home?.dsh_workspace_id || null;
    if (!centralId) {
      let studioDshIds = new Set();
      let workspaceListOk = false;
      try {
        const list = await call('workspace.list', { include_failed: true }, { timeoutMs: readTimeoutMs });
        if (Array.isArray(list)) {
          studioDshIds = new Set(list.map(w => w?.dsh_workspace_id).filter(Boolean));
          workspaceListOk = true;
        }
      } catch (err) { console.warn('agent-studio: workspace.list fallback:', err); }
      if (workspaceListOk) {
        const snapItems = dshWs?.list?.getSnapshot?.()?.items ?? [];
        centralId = snapItems.find(it => it?.workspaceId && !studioDshIds.has(it.workspaceId))?.workspaceId;
      }
      if (!centralId) {
        try {
          const ensured = await call('super_agent.ensure_workspace', {}, { timeoutMs: readTimeoutMs });
          if (ensured?.dsh_workspace_id && !studioDshIds.has(ensured.dsh_workspace_id)) centralId = ensured.dsh_workspace_id;
        } catch (err) { console.warn('agent-studio: ensure_workspace fallback:', err); }
      }
    }
    if (centralId) {
      if (typeof uiWs.openWorkspace === 'function') {
        let targetSel = null;
        if (typeof selectDshModel === 'function') {
          try {
            const snap = await call('dsh.models.list', { refresh: false }, { timeoutMs: readTimeoutMs });
            const prov = (snap?.providers ?? []).find(p => p?.configured && Array.isArray(p.models) && p.models.length > 0 && !String(p.route ?? '').toLowerCase().startsWith('studio:') && String(p.route ?? '').toLowerCase() !== 'studio-harness');
            const firstModel = prov?.models?.[0];
            const modelId = typeof firstModel === 'string' ? firstModel : firstModel?.id;
            if (prov?.route && modelId) targetSel = { provider: prov.route, model: modelId };
          } catch (err) { console.warn('agent-studio: super-agent native model lookup skipped', err); }
        }
        let openedSessionId = null;
        try {
          await uiWs.openWorkspace(centralId, sid => { openedSessionId = sid; }, { agentPreset: 'super-agent' });
        } catch (err) {
          console.warn('agent-studio: super-agent openWorkspace failed, falling back to runs tab', err);
          openStudioTab?.('runs');
          return null;
        }
        if (openedSessionId) {
          if (!newThread) {
            try { await call('assistant.home.bind', { dsh_workspace_id: centralId, session_id: openedSessionId }, { timeoutMs: readTimeoutMs }); }
            catch (err) { console.warn('agent-studio: assistant.home.bind skipped', err); }
          }
          if (targetSel && typeof selectDshModel === 'function') {
            try { await selectDshModel({ sessionId: openedSessionId, ...targetSel }); }
            catch (err) { console.warn('agent-studio: super-agent model select skipped', err); }
          }
        }
        return { sessionId: openedSessionId, workspaceId: centralId };
      }
      uiWs.startSession?.(centralId, { clearPreviousDraft: false, agentPreset: 'super-agent' });
      return { sessionId: null, workspaceId: centralId };
    }
    // Never pass undefined if every known workspace is a Studio anchor (would trigger I5 forbidden-in-workspace-session).
    openStudioTab?.('runs');
    return null;
  }
  return {
    startSuperAgent(opts = {}) {
      if (inFlightStart) return inFlightStart;
      const p = runStartSuperAgent(opts).finally(() => { if (inFlightStart === p) inFlightStart = null; });
      inFlightStart = p;
      return p;
    },
    newSuperAgentThread() { return this.startSuperAgent({ newThread: true }); },
    openTab: (name, nextIntent = null) => openStudioTab?.(name, nextIntent),
    openInbox: () => { if (!openSidebarWorkbench(null, 'inbox')) openStudioTab?.('runs'); },
    openWorkbenchSection: section => { if (!openSidebarWorkbench(null, section)) openStudioTab?.('workspaces'); },
    openRunsBoard: () => openStudioTab?.('runs', { view: 'board' }),
    openSession(sessionId) {
      const uiWs = getUiWorkspace?.();
      if (sessionId && uiWs?.openSession) { void uiWs.openSession(sessionId); return; }
      openStudioTab?.('runs');
    },
    openRun(r) {
      const uiWs = getUiWorkspace?.();
      const dshWs = getDshWorkspaces?.();
      const known = new Set((dshWs?.list?.getSnapshot?.()?.items ?? []).flatMap(it => it?.sessionIds ?? []));
      if (r?.session_id && uiWs?.openSession && (known.size === 0 || known.has(r.session_id))) {
        Promise.resolve(uiWs.openSession(r.session_id)).catch(() => openStudioTab?.('runs'));
      } else {
        openStudioTab?.('runs');
      }
    },
    async openWorkspace(ws) {
      const uiWs = getUiWorkspace?.();
      if (!ws?.workspace_id || !ws?.dsh_workspace_id || !uiWs?.openWorkspace) { openStudioTab?.('workspaces'); return; }
      try {
        const fresh = await call('workspace.get', { workspace_id: ws.workspace_id }, { timeoutMs: readTimeoutMs });
        if (typeof sessionReady === 'function' && !sessionReady(fresh)) { openStudioTab?.('workspaces'); return; }
        await uiWs.openWorkspace(fresh.dsh_workspace_id);
      } catch {
        openStudioTab?.('workspaces');
      }
    },
    openHost: () => openStudioTab?.('hosts'),
  };
}

/** Register M1/v1.0 global sidebar badges, conversation cockpit dock, quick model modal, and Cmd+K palette. */
export function installGlobalWidgets(slots, { React, call, isZh, panelId, readTimeoutMs, pollMs, useGlobalEvents, openRunsPanel, openStudioTab, selectDshModel, forkDshSession, sendDshPrompt, paletteHandlers, getUiWorkspace, getDshWorkspaces }) {
  const h = React.createElement;
  const GlobalPalette = createCommandPalette({ React, call, isZh, readTimeoutMs, handlers: paletteHandlers ?? {} });
  const SessionEnvironment = createSessionCockpit({
    React, call, isZh, readTimeoutMs, pollMs, getUiWorkspace, selectDshModel, forkDshSession, sendDshPrompt, useGlobalEvents, openRunsPanel, openStudioTab,
    openAgentsTab: () => openStudioTab?.('agents'),
    onStartSuperAgent: opts => paletteHandlers?.startSuperAgent?.(opts),
  });
  const SidebarSessionBadge = createSidebarSessionBadge({ React, call, readTimeoutMs, useGlobalEvents, getDshWorkspaces });
  const QuickSetupModal = createQuickModelSetupModal({
    React, call, isZh, readTimeoutMs,
    onConfigured: () => {
      try { globalThis.dispatchEvent?.(new Event('agent-studio:profile-quick-saved')); } catch (err) { void err; }
    },
  });

  function SidebarApprovalBadge() {
    const events = useGlobalEvents();
    const apCount = events.mode === 'unauthorized' ? 0 : (events.pendingApprovals?.length ?? 0);
    const asSum = events.mode === 'unauthorized' ? null : (events.summary?.assistant ?? null);
    const cpCount = Number(asSum?.sleeping_checkpoints) || 0;
    const urgCount = Number(asSum?.urgent_triage) || 0;
    const count = apCount + cpCount + urgCount;
    if (count <= 0) return null;
    const label = isZh()
      ? `${apCount} 待审批 · ${cpCount} 过夜检查点 · ${urgCount} 紧急分诊`
      : `${apCount} approvals · ${cpCount} checkpoints · ${urgCount} urgent triage`;
    return h('span', {
      className: 'as-sidebar-badge', role: 'status', 'aria-label': label, title: label,
      'data-testid': 'studio-sidebar-approvals-badge',
      style: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: '18px', height: '18px',
        padding: '0 5px', borderRadius: '999px', fontSize: '11px', fontWeight: 600, lineHeight: 1,
        background: 'var(--dsw-alias-state-error-primary,#d6453d)', color: '#fff', flex: 'none',
      },
    }, String(count));
  }

  function GlobalApprovalsBar({ sessionId } = {}) {
    const events = useGlobalEvents();
    if (events.mode === 'unauthorized') return null;
    const pending = (events.pendingApprovals ?? []).filter(item => !sessionId || item.session_id !== sessionId);
    if (pending.length === 0) return null;
    const first = pending[0];
    const where = [first?.host_name, first?.workspace_name].filter(Boolean).join(' / ');
    const tr = (zh, en) => (isZh() ? zh : en);
    const text = tr(
      `有 ${pending.length} 个代理任务正在等待审批${where ? `（${where}）` : ''}`,
      `${pending.length} agent task${pending.length === 1 ? '' : 's'} waiting for approval${where ? ` (${where})` : ''}`,
    );
    const accent = 'var(--dsw-alias-state-error-primary,#d6453d)';
    return h('div', {
      role: 'status', 'data-testid': 'studio-global-approvals-bar', style: {
        boxSizing: 'border-box', margin: '0 auto 6px', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))',
        maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: 'calc(13px + var(--dsh-content-font-delta-secondary,0px))',
        lineHeight: 1.4, padding: '5px 14px', borderRadius: 'var(--dsw-radius-md,8px)',
        background: `color-mix(in srgb, ${accent} 12%, transparent)`,
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
      },
    },
      h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: accent, flex: 'none' } }),
      h('span', { style: { flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' } }, text),
      h('button', {
        type: 'button', 'data-testid': 'studio-open-approvals', onClick: openRunsPanel,
        style: {
          font: 'inherit', fontSize: '12px', fontWeight: 600, padding: '2px 10px', borderRadius: '6px',
          border: `1px solid color-mix(in srgb, ${accent} 45%, transparent)`, background: 'transparent',
          color: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap',
        },
      }, tr('查看审批', 'Review approvals')));
  }

  let headCssLink = null;
  if (typeof document !== 'undefined' && document.head && !document.head.querySelector('link[data-agent-studio-css]')) {
    headCssLink = document.createElement('link');
    headCssLink.rel = 'stylesheet';
    headCssLink.href = '/agent-studio-assets/styles.css';
    headCssLink.setAttribute('data-agent-studio-css', '1');
    document.head.appendChild(headCssLink);
  }
  const disposers = [
    () => { if (headCssLink?.parentNode) headCssLink.parentNode.removeChild(headCssLink); },
    slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'agent-studio-approvals', order: 49 }, GlobalApprovalsBar)),
    slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'agent-studio-environment', order: 50 }, SessionEnvironment)),
    slots.inject('sidebar.panellist.trailing', () => slots.register({ name: 'sidebar.panellist.trailing', id: panelId }, SidebarApprovalBadge)),
    slots.inject('sidebar.session.row.trailing', () => slots.register({ name: 'sidebar.session.row.trailing', id: 'agent-studio-session-badge', order: 5 }, SidebarSessionBadge)),
    slots.inject('shell.overlay', () => slots.register({ name: 'shell.overlay', id: 'agent-studio-command-palette' }, GlobalPalette)),
    slots.inject('shell.overlay', () => slots.register({ name: 'shell.overlay', id: 'agent-studio-quick-setup' }, QuickSetupModal)),
    installDshNativeSlots(slots, { React, call, isZh, openStudioTab }),
  ];
  return () => { for (const d of disposers) if (typeof d === 'function') d(); };
}
