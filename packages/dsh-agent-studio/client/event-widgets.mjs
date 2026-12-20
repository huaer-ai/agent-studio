// Global M1 UI widgets (sidebar approval badge, conversation dock alert bar, session environment bar)
// and live SSE + opt-in desktop notification runtime. Inlined into workspaces-tab.mjs by assets.mjs.
import { createEventStreamController, createApprovalNotifier } from './event-stream.mjs';
import { createCommandPalette } from './command-palette.mjs';

const EW_NOTIFY_STORAGE_KEY = 'agent-studio-desktop-alerts';

function ewLoadNotifyPref() {
  try { return globalThis.localStorage?.getItem(EW_NOTIFY_STORAGE_KEY) === '1'; } catch { return false; }
}

function ewSaveNotifyPref(on) {
  try { globalThis.localStorage?.setItem(EW_NOTIFY_STORAGE_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

export function createEventRuntime({ isZh, onOpenRuns, onSnapshot, onChange }) {
  let notifyEnabled = ewLoadNotifyPref();
  const prefListeners = new Set();
  const notifier = createApprovalNotifier({ onSelect: () => onOpenRuns?.() });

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
        return;
      }
      if (next.mode === 'live') {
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
    onChange: (payload, next) => onChange?.('change', { payload, state: next }),
    onResync: (payload, next) => onChange?.('resync', { payload, state: next }),
    onAuthRevoked: status => onChange?.('auth_revoked', { status }),
  });

  return {
    start: () => controller.start(),
    stop: () => { controller.stop(); notifier.reset(); },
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
export function createStudioPaletteHandlers({ call, readTimeoutMs, getUiWorkspace, getDshWorkspaces, openStudioTab, sessionReady }) {
  return {
    async startSuperAgent() {
      const uiWs = getUiWorkspace?.();
      if (!uiWs?.startSession) { openStudioTab?.('runs'); return; }
      const dshWs = getDshWorkspaces?.();
      let studioDshIds = new Set();
      try {
        const list = await call('workspace.list', { include_failed: true }, { timeoutMs: readTimeoutMs });
        if (Array.isArray(list)) studioDshIds = new Set(list.map(w => w?.dsh_workspace_id).filter(Boolean));
      } catch { /* proceed with best available dsh workspace snapshot */ }
      const snapItems = dshWs?.list?.getSnapshot?.()?.items ?? [];
      let centralId = snapItems.find(it => it?.workspaceId && !studioDshIds.has(it.workspaceId))?.workspaceId;
      if (!centralId && typeof dshWs?.initializeDefault === 'function') {
        try {
          const init = await dshWs.initializeDefault();
          const candidate = init?.workspaceId ?? (typeof init === 'string' ? init : null);
          if (candidate && !studioDshIds.has(candidate)) centralId = candidate;
        } catch { /* fall back below */ }
      }
      if (centralId) {
        uiWs.startSession(centralId, { clearPreviousDraft: false, agentPreset: 'super-agent' });
        return;
      }
      // Never pass undefined if every known workspace is a Studio anchor (would trigger I5 forbidden-in-workspace-session).
      if (snapItems.length === 0) {
        openStudioTab?.('runs');
        return;
      }
      openStudioTab?.('runs');
    },
    openTab: (name, nextIntent = null) => openStudioTab?.(name, nextIntent),
    openRunsBoard: () => openStudioTab?.('runs', { view: 'board' }),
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

/** Register M1 global sidebar badge, conversation docks, and root shell.overlay Cmd+K palette. */
export function installGlobalWidgets(slots, { React, call, isZh, panelId, readTimeoutMs, pollMs, useGlobalEvents, openRunsPanel, paletteHandlers }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  const GlobalPalette = createCommandPalette({ React, call, isZh, readTimeoutMs, handlers: paletteHandlers ?? {} });

  // S3/S5: show the execution target in the conversation, not just in Hosts.
  // A disconnected control channel says nothing about whether the job exited.
  function SessionEnvironment({ sessionId }) {
    const [snapshot, setSnapshot] = useState(null);
    useEffect(() => {
      if (!sessionId) return;
      const ctrl = new AbortController();
      let timer, pending = false, stopped = false;
      async function refresh() {
        if (stopped || pending || document.hidden) return;
        clearTimeout(timer); pending = true;
        try {
          const target = await call('session.environment.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs });
          if (ctrl.signal.aborted) return;
          stopped = !target || target.removed;
          setSnapshot({ sessionId, target });
        } catch (error) {
          if (ctrl.signal.aborted) return;
          stopped = ['http-401', 'http-403', 'unauthorized'].includes(error.code);
          setSnapshot(prev => (!stopped && prev?.sessionId === sessionId ? { ...prev, unknown: true } : null));
        } finally {
          pending = false;
          if (!stopped && !ctrl.signal.aborted) timer = setTimeout(refresh, pollMs);
        }
      }
      document.addEventListener('visibilitychange', refresh);
      void refresh();
      return () => { ctrl.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
    }, [sessionId]);
    const target = snapshot?.sessionId === sessionId ? snapshot?.target : null;
    if (!target) return null;
    const tr = (zh, en) => (isZh() ? zh : en);
    const kind = target.kind === 'sandbox' ? tr('沙箱', 'Sandbox') : tr('远程目录', 'Remote folder');
    const location = `${kind} · ${target.host} / ${target.name}`;
    const ok = !snapshot.unknown && target.connected;
    const status = snapshot.unknown ? tr('连接状态未知', 'Connection unknown')
      : target.removed ? tr('工作区已移除', 'Workspace removed')
      : ok ? tr('已连接', 'Connected') : target.offline ? tr('主机离线', 'Host offline') : tr('工作区不可用', 'Workspace unavailable');
    const hint = ok ? null : !snapshot.unknown && target.offline
      ? tr('暂时无法发起新操作。已有任务可能仍在运行，重连后请先核对结果，勿重复发送。', 'New operations are blocked. Your task may still be running. Check the result after reconnecting before you retry.')
      : tr('请到「主机 → 工作区」检查后再继续。', 'Check Hosts → Workspaces before continuing.');
    const accent = ok ? 'var(--dsw-alias-state-success-primary,#2e9d57)' : 'var(--dsw-alias-state-warn-primary,#d19a1e)';
    return h('div', {
      role: 'status', 'data-testid': 'session-environment', style: {
        boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))',
        maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: 'calc(13px + var(--dsh-content-font-delta-secondary,0px))',
        lineHeight: 1.5, padding: '5px 14px', borderRadius: 'var(--dsw-radius-md,8px)',
        background: ok ? undefined : `color-mix(in srgb, ${accent} 12%, transparent)`, overflowWrap: 'anywhere',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
        h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: accent, flex: 'none' } }),
        h('strong', { style: { flex: 'none', fontWeight: 550 } }, status),
        target.removed ? null : h('bdi', { title: location, style: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, location)),
      hint ? h('div', { style: { paddingInlineStart: 14 } }, hint) : null);
  }

  function SidebarApprovalBadge() {
    const events = useGlobalEvents();
    const count = events.mode === 'unauthorized' ? 0 : (events.pendingApprovals?.length ?? 0);
    if (count <= 0) return null;
    const label = isZh() ? `${count} 项待审批` : `${count} pending approval${count === 1 ? '' : 's'}`;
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

  const disposers = [
    slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'agent-studio-approvals', order: 49 }, GlobalApprovalsBar)),
    slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'agent-studio-environment', order: 50 }, SessionEnvironment)),
    slots.inject('sidebar.panellist.trailing', () => slots.register({ name: 'sidebar.panellist.trailing', id: panelId }, SidebarApprovalBadge)),
    slots.inject('shell.overlay', () => slots.register({ name: 'shell.overlay', id: 'agent-studio-command-palette' }, GlobalPalette)),
  ];
  return () => { for (const d of disposers) if (typeof d === 'function') d(); };
}
