// Stage 9 Rich Left-Sidebar Session Status Badges:
// Shows host/sandbox, offline warning, pinned star, live git branch/dirty tooltip, and live/unread run states.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `ssb` / `SSB_` prefix.

export function ssbComputeSessionBadgeState({ sessionId, ws, host, runs = [], historyRuns = [], sessionMeta = null, pendingApprovals = [] }) {
  const hostLabel = host?.name ?? ws?.host_id ?? '';
  const offline = Boolean(
    (host && (host.state !== 'ready' || host.daemon_online === false))
    || (ws && ws.connection?.state && ws.connection.state !== 'connected'),
  );
  const activeRun = runs.find(r => r?.session_id === sessionId && (r.state === 'running' || r.state === 'queued')) ?? null;
  const hasApproval = Boolean(activeRun?.pending_approval_id) || pendingApprovals.some(a => a?.session_id === sessionId);
  const unreadForSession = historyRuns.filter(r => r?.session_id === sessionId && !r.read_at && r.read !== true);
  const tsOf = r => Date.parse(r?.finished_at || r?.updated_at || r?.started_at || '') || 0;
  const allTerminal = [...runs, ...historyRuns].filter(r => r?.session_id === sessionId && r.state !== 'running' && r.state !== 'queued');
  const latestAny = allTerminal.reduce((best, r) => (!best || tsOf(r) > tsOf(best) ? r : best), null);
  const latestUnread = unreadForSession.reduce((best, r) => (!best || tsOf(r) > tsOf(best) ? r : best), null);
  const supersededBySuccess = Boolean(latestAny && latestAny.state === 'completed' && latestUnread && tsOf(latestAny) > tsOf(latestUnread));
  const hasUnreadFailed = Boolean(!supersededBySuccess && latestUnread && (latestUnread.state === 'failed' || latestUnread.state === 'interrupted'));
  const hasUnreadDone = Boolean(!hasUnreadFailed && latestUnread && latestUnread.state === 'completed');
  const pinned = Boolean(sessionMeta?.pinned);
  const branch = sessionMeta?.branch || ws?.worktree?.branch || '';
  const diffAdds = sessionMeta?.diff_additions ?? 0;
  const diffDels = sessionMeta?.diff_deletions ?? 0;
  const dirty = diffAdds > 0 || diffDels > 0;
  return { hostLabel, offline, activeRun, hasApproval, hasUnreadFailed, hasUnreadDone, pinned, branch, diffAdds, diffDels, dirty };
}

export function createSidebarSessionBadge({ React, call, readTimeoutMs, useGlobalEvents, getDshWorkspaces }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  let sharedSnap = { hosts: [], workspaces: [], runs: [], historyRuns: [], sessionsById: new Map(), fetchedAt: 0, lastResyncSeq: 0, inflight: null };
  let pendingSync = null;
  const snapSubs = new Set();

  function fetchSharedFleet({ topicTick = 0, resyncSeq = 0, force = false } = {}) {
    const startedAt = Date.now();
    if (sharedSnap.inflight) {
      if (force || topicTick > (pendingSync?.topicTick ?? 0) || resyncSeq > (pendingSync?.resyncSeq ?? 0)) {
        pendingSync = { topicTick: Math.max(topicTick, pendingSync?.topicTick ?? 0), resyncSeq: Math.max(resyncSeq, pendingSync?.resyncSeq ?? 0), force: force || Boolean(pendingSync?.force) };
      }
      return sharedSnap.inflight;
    }
    const needsSync = force || sharedSnap.fetchedAt === 0 || topicTick > sharedSnap.fetchedAt || resyncSeq > sharedSnap.lastResyncSeq;
    if (!needsSync && startedAt - sharedSnap.fetchedAt < 4000) return Promise.resolve(sharedSnap);
    if (!needsSync && sharedSnap.fetchedAt > 0) return Promise.resolve(sharedSnap);
    const targetResync = Math.max(sharedSnap.lastResyncSeq, resyncSeq);
    sharedSnap.inflight = Promise.all([
      call('host.list', {}, { timeoutMs: readTimeoutMs }).catch(err => { void err; return sharedSnap.hosts; }),
      call('workspace.list', { include_failed: true }, { timeoutMs: readTimeoutMs }).catch(err => { void err; return sharedSnap.workspaces; }),
      call('agent.list', {}, { timeoutMs: readTimeoutMs }).then(v => v?.runs ?? []).catch(err => { void err; return sharedSnap.runs; }),
      call('agent.history', { include_read: false, limit: 60 }, { timeoutMs: readTimeoutMs }).then(v => v?.runs ?? (Array.isArray(v) ? v : [])).catch(err => { void err; return sharedSnap.historyRuns; }),
      call('session.search', { limit: 80 }, { timeoutMs: readTimeoutMs }).then(v => v?.sessions ?? []).catch(err => { void err; return null; }),
    ]).then(([hosts, workspaces, runs, historyRuns, sessions]) => {
      const sessionsById = Array.isArray(sessions)
        ? new Map(sessions.filter(s => s?.session_id).map(s => [s.session_id, s]))
        : sharedSnap.sessionsById;
      sharedSnap = {
        hosts: Array.isArray(hosts) ? hosts : [],
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        runs: Array.isArray(runs) ? runs : [],
        historyRuns: Array.isArray(historyRuns) ? historyRuns : [],
        sessionsById,
        fetchedAt: startedAt,
        lastResyncSeq: targetResync,
        inflight: null,
      };
      for (const fn of snapSubs) {
        try { fn(sharedSnap); } catch (err) { console.warn(err); }
      }
      const nextPending = pendingSync;
      pendingSync = null;
      if (nextPending && (nextPending.force || nextPending.topicTick > startedAt || nextPending.resyncSeq > targetResync)) {
        void fetchSharedFleet(nextPending);
      }
      return sharedSnap;
    });
    return sharedSnap.inflight;
  }

  return function SidebarSessionBadge({ sessionId, useWorkspaces }) {
    const events = useGlobalEvents();
    const [fleet, setFleet] = useState(() => sharedSnap);
    const [, setWsTick] = useState(0);
    // F-P1-1: Call hook unconditionally at component top level before any early return or short-circuit.
    const hookedItems = typeof useWorkspaces === 'function' ? useWorkspaces(s => s?.items) : null;
    const topicTick = events.topicAt
      ? Math.max(events.topicAt.run ?? 0, events.topicAt.workspace ?? 0, events.topicAt.host ?? 0, events.topicAt.mission ?? 0)
      : events.lastEventAt;
    const resyncSeq = events.resyncSeq ?? 0;

    useEffect(() => {
      const listObs = getDshWorkspaces?.()?.list;
      if (typeof listObs?.subscribe !== 'function') return undefined;
      return listObs.subscribe(() => setWsTick(n => n + 1));
    }, []);

    useEffect(() => {
      if (events.mode === 'unauthorized') return undefined;
      const onNext = next => setFleet(next);
      snapSubs.add(onNext);
      if (sharedSnap.fetchedAt > 0) setFleet(sharedSnap);
      const needs = sharedSnap.fetchedAt === 0 || topicTick > sharedSnap.fetchedAt || resyncSeq > sharedSnap.lastResyncSeq;
      if (!needs) {
        return () => { snapSubs.delete(onNext); };
      }
      const timer = setTimeout(() => { void fetchSharedFleet({ topicTick, resyncSeq }); }, sharedSnap.fetchedAt === 0 ? 0 : 180);
      timer.unref?.();
      return () => { clearTimeout(timer); snapSubs.delete(onNext); };
    }, [topicTick, resyncSeq, events.mode]);

    if (!sessionId || events.mode === 'unauthorized') return null;
    const dshItems = getDshWorkspaces?.()?.list?.getSnapshot?.()?.items ?? hookedItems ?? [];
    const ownerId = dshItems.find(it => Array.isArray(it?.sessionIds) && it.sessionIds.includes(sessionId))?.workspaceId;
    if (!ownerId) return null;
    const ws = fleet.workspaces.find(w => w?.dsh_workspace_id === ownerId);
    if (!ws) return null;
    const host = fleet.hosts.find(x => x?.host_id === ws.host_id) ?? null;
    const st = ssbComputeSessionBadgeState({
      sessionId, ws, host, runs: fleet.runs, historyRuns: fleet.historyRuns,
      sessionMeta: fleet.sessionsById?.get?.(sessionId) ?? null,
      pendingApprovals: events.pendingApprovals ?? [],
    });

    const zh = /^zh/i.test(globalThis.navigator?.language ?? '');
    const tr = (zhText, enText) => (zh ? zhText : enText);
    const tipParts = [
      `${ws.kind === 'sandbox' ? tr('沙箱', 'Sandbox') : tr('主机', 'Host')} · ${st.hostLabel}:${ws.remote_root}`,
      st.branch ? `⎇ ${st.branch}` : '',
      st.dirty ? `+${st.diffAdds} -${st.diffDels}` : '',
      st.offline ? tr('离线', 'OFFLINE') : '',
      st.hasApproval ? tr('待审批', 'Approval needed') : st.activeRun ? tr('运行中', 'Running') : st.hasUnreadFailed ? tr('失败（未读）', 'Failed (unread)') : st.hasUnreadDone ? tr('已完成（未读）', 'Completed (unread)') : '',
    ].filter(Boolean);

    return h('span', {
      'data-testid': 'studio-sidebar-session-badge',
      'data-offline': st.offline ? 'true' : undefined,
      title: tipParts.join(' · '),
      'aria-label': tipParts.join(' · '),
      style: {
        display: 'inline-flex', alignItems: 'center', gap: '3px', fontSize: '10.5px', lineHeight: 1.2,
        padding: '1px 5px', borderRadius: '999px', maxWidth: '72px', flex: 'none',
        border: `1px solid ${st.offline ? 'var(--dsw-alias-state-warn-primary,#d19a1e)' : 'var(--dsw-alias-border-l1, rgba(128,128,128,.22))'}`,
        color: 'var(--dsw-alias-label-secondary, inherit)',
      },
    },
      st.pinned ? h('span', { style: { color: '#d19a1e', fontWeight: 700 }, 'data-testid': 'sidebar-badge-pin' }, '★') : null,
      h('span', { 'aria-hidden': true }, st.offline ? '⚠' : (ws.kind === 'sandbox' ? '🔒' : '☁️')),
      st.branch ? h('span', { 'aria-hidden': true, style: { opacity: 0.75 } }, '⎇') : null,
      st.dirty ? h('span', { style: { fontSize: '10px', color: 'var(--dsw-alias-state-success-primary,#2e9d57)' }, 'data-testid': 'sidebar-badge-dirty' }, `+${st.diffAdds}`) : null,
      st.hasApproval ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary,#d6453d)', fontWeight: 700 }, 'data-testid': 'sidebar-badge-approval' }, '!')
        : st.activeRun ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 700 }, 'data-testid': 'sidebar-badge-running' }, '⚡')
        : st.hasUnreadFailed ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary,#d6453d)', fontWeight: 700 }, 'data-testid': 'sidebar-badge-failed' }, '✕')
        : st.hasUnreadDone ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 700 }, 'data-testid': 'sidebar-badge-done' }, '●')
        : null);
  };
}
