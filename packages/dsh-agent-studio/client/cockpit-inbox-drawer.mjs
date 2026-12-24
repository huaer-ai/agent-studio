// v2.0 Global Fleet Attention Inbox Drawer for Right Sidebar Workbench:
// Unified triage across all connected hosts & workspaces (Pending Approvals, Running Tasks,
// Failing/Ready PRs, and Unread Completed Runs) with 1-click session jump & Mark-Read/Settle.
// Strictly preserves #162: approval rows jump to session / Runs review, never approving inline.
// Inlined into workspaces-tab.mjs via assets.mjs (`ibx` / `IBX_` prefix).

function ibxRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function ibxUsageLabel(u) {
  if (!u || typeof u !== 'object') return '';
  const tok = ((u.input_tokens ?? 0) + (u.output_tokens ?? 0)) || (u.total_tokens ?? 0);
  const parts = [];
  if (tok > 0) parts.push(tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : `${tok}`);
  if (typeof u.cost_usd === 'number' && u.cost_usd > 0) parts.push(`$${u.cost_usd.toFixed(u.cost_usd < 0.01 ? 4 : 3)}`);
  return parts.join(' · ');
}

export function createCockpitInboxDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitInboxDrawer({ t, eventTick = 0, onOpenSession, onOpenWorkspace, onOpenRuns, onOpenPrTab, onCounts, onClose }) {
    const [data, setData] = useState(null);
    const [filter, setFilter] = useState('all');
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState('');
    const [error, setError] = useState(null);
    const alive = useRef(true);

    const loadInbox = async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await call('inbox.summary', {});
        if (!alive.current) return;
        setData(res ?? null);
        setError(null);
        if (res?.counts) {
          const failedUnread = (Array.isArray(res.unread) ? res.unread : [])
            .filter(u => u?.state === 'failed' || u?.state === 'interrupted').length;
          onCounts?.({
            ...res.counts,
            failed_unread: failedUnread,
            actionable: (res.counts.approvals ?? 0) + (res.counts.prs ?? 0) + failedUnread,
          });
        }
      } catch (err) {
        if (alive.current && !silent) setError(err);
      } finally {
        if (alive.current && !silent) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      void loadInbox(false);
      return () => { alive.current = false; };
    }, []);

    useEffect(() => {
      if (!eventTick) return;
      void loadInbox(true);
    }, [eventTick]);

    const settleOne = async runId => {
      if (!runId || busyId) return;
      setBusyId(runId); setError(null);
      try {
        await call('inbox.settle', { run_ids: [runId] });
        if (alive.current) await loadInbox(true);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusyId('');
      }
    };

    const settleAll = async (completedOnly = false) => {
      if (busyId) return;
      setBusyId(completedOnly ? '__completed__' : '__all__'); setError(null);
      try {
        await call('inbox.settle', completedOnly ? { all_unread: true, completed_only: true } : { all_unread: true });
        if (alive.current) await loadInbox(true);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusyId('');
      }
    };

    const jumpToRun = item => {
      if (item.session_id && onOpenSession) { onOpenSession(item.session_id); return; }
      if (item.dsh_workspace_id && onOpenWorkspace) { onOpenWorkspace({ dsh_workspace_id: item.dsh_workspace_id }); return; }
      onOpenRuns?.();
    };

    const jumpToPr = item => {
      if (item.dsh_workspace_id && onOpenWorkspace) {
        onOpenWorkspace({ dsh_workspace_id: item.dsh_workspace_id });
        onOpenPrTab?.();
        return;
      }
      if (item.url) globalThis.window?.open?.(item.url, '_blank', 'noopener,noreferrer');
    };

    const counts = data?.counts ?? { approvals: 0, running: 0, prs: 0, unread: 0, total_attention: 0 };
    const approvals = Array.isArray(data?.approvals) ? data.approvals : [];
    const running = Array.isArray(data?.running) ? data.running : [];
    const prs = Array.isArray(data?.prs) ? data.prs : [];
    const unread = Array.isArray(data?.unread) ? data.unread : [];
    const failedUnread = unread.filter(u => u?.state === 'failed' || u?.state === 'interrupted');
    const completedUnreadCount = unread.filter(u => u?.state === 'completed').length;
    const actionableItems = [...approvals, ...prs, ...failedUnread];

    const visible = filter === 'actionable' ? actionableItems
      : filter === 'approvals' ? approvals
      : filter === 'running' ? running
      : filter === 'prs' ? prs
      : filter === 'unread' ? unread
      : [...approvals, ...prs, ...running, ...unread];

    const filters = [
      { id: 'actionable', label: `! ${t.inboxFilterActionable ?? 'Needs action'} (${actionableItems.length})`, warn: actionableItems.length > 0 },
      { id: 'all', label: `${t.inboxFilterAll ?? 'All'} (${approvals.length + prs.length + running.length + unread.length})` },
      { id: 'approvals', label: `! ${t.inboxFilterApprovals ?? 'Approvals'} (${counts.approvals})`, warn: counts.approvals > 0 },
      { id: 'prs', label: `🔀 ${t.inboxFilterPrs ?? 'PRs'} (${counts.prs})`, warn: prs.some(p => p.ci_state === 'failing' || p.ci_state === 'failed') },
      { id: 'running', label: `⚡ ${t.inboxFilterRunning ?? 'Running'} (${counts.running})` },
      { id: 'unread', label: `✓ ${t.inboxFilterUnread ?? 'Unread'} (${counts.unread})` },
    ];

    const renderItem = item => {
      const where = [item.host_name, item.workspace_name].filter(Boolean).join(' / ');
      const ago = ibxRelativeTime(item.timestamp);
      if (item.kind === 'pr') {
        const failing = item.ci_state === 'failing' || item.ci_state === 'failed';
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': failing ? 'bad' : 'ok', 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `🔀 PR #${item.pr_number}${item.repo ? ` · ${item.repo}` : ''}`),
            h('span', { className: 'as-chip', 'data-tone': failing ? 'bad' : 'ok' }, failing ? `CI: ${item.ci_state}` : item.state),
            ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
          h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
            h('span', { className: 'as-muted as-mono', style: { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${where}${item.branch ? ` · ⎇ ${item.branch}` : ''}`),
            h(Button, { label: t.inboxInspectPrBtn ?? 'Inspect PR', small: true, variant: failing ? 'primary' : 'ghost', onClick: () => jumpToPr(item), testId: `inbox-open-${item.id}` })));
      }
      const isApproval = item.kind === 'approval';
      const isRunning = item.kind === 'running';
      const isUnread = item.kind === 'unread';
      const tone = isApproval || item.state === 'failed' ? 'bad' : (isRunning ? 'warn' : 'ok');
      const usage = ibxUsageLabel(item.usage_summary);
      const ds = item.diff_summary;
      const adds = ds ? (ds.additions ?? ds.insertions ?? 0) : 0;
      const dels = ds ? (ds.deletions ?? 0) : 0;
      return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': tone, 'data-testid': `inbox-item-${item.id}` },
        h('div', { className: 'as-head' },
          h('strong', { className: 'as-grow', style: { fontSize: '12.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            `${isApproval ? '! ' : isRunning ? '⚡ ' : ''}${item.label || item.backend || 'agent'}${item.model ? ` · ${item.model.split('/').pop()}` : ''}`),
          h('span', { className: 'as-chip', 'data-tone': tone }, isApproval ? (t.inboxFilterApprovals ?? 'Approval') : item.state),
          ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
        h('div', { className: 'as-chips as-mono', style: { fontSize: '11px' } },
          where ? h('span', { className: 'as-chip' }, where) : null,
          usage ? h('span', { className: 'as-chip' }, `🪙 ${usage}`) : null,
          (adds > 0 || dels > 0) ? h('span', { className: 'as-chip' },
            h('span', { style: { color: '#2e9d57' } }, `+${adds}`), ' ',
            h('span', { style: { color: '#d6453d' } }, `-${dels}`)) : null),
        isApproval ? h('div', { className: 'as-muted', style: { fontSize: '11px' } }, t.inboxApprovalHint ?? 'Full command review required before approval (#162).') : null,
        h('div', { className: 'as-actions' },
          h(Button, {
            label: isApproval ? (t.inboxReviewBtn ?? 'Review') : (t.inboxOpenBtn ?? 'Open'),
            small: true, variant: isApproval ? 'primary' : 'ghost',
            onClick: () => jumpToRun(item), testId: `inbox-open-${item.id}`,
          }),
          isUnread ? h(Button, {
            label: busyId === item.run_id ? '…' : `✓ ${t.inboxSettleBtn ?? 'Settle'}`,
            small: true, variant: 'ghost', disabled: Boolean(busyId),
            onClick: () => void settleOne(item.run_id), testId: `inbox-settle-${item.run_id}`,
          }) : null));
    };

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }, 'data-testid': 'cockpit-inbox-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, `📥 ${t.inboxTitle ?? 'Fleet Attention Inbox'}`),
        completedUnreadCount > 0 && failedUnread.length > 0 ? h(Button, {
          label: busyId === '__completed__' ? '…' : (t.inboxClearCompleted ?? 'Clear completed'),
          small: true, variant: 'ghost', disabled: Boolean(busyId),
          onClick: () => void settleAll(true), testId: 'inbox-clear-completed',
        }) : null,
        counts.unread > 0 ? h(Button, {
          label: busyId === '__all__' ? '…' : (t.inboxMarkAllRead ?? 'Mark all read'),
          small: true, variant: 'ghost', disabled: Boolean(busyId),
          onClick: () => void settleAll(false), testId: 'inbox-mark-all-read',
        }) : null,
        h(Button, { label: loading ? '…' : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: loading, onClick: () => void loadInbox(false), testId: 'inbox-refresh' }),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'inbox-close' })),
      h('div', { className: 'as-chips', role: 'tablist', 'data-testid': 'inbox-filters' },
        ...filters.map(f => h('button', {
          key: f.id, type: 'button', role: 'tab', 'aria-selected': String(filter === f.id),
          className: 'as-chip', 'data-tone': filter === f.id ? 'ok' : (f.warn ? 'bad' : undefined),
          style: { cursor: 'pointer', fontWeight: filter === f.id ? 600 : 400 },
          onClick: () => setFilter(f.id), 'data-testid': `inbox-filter-${f.id}`,
        }, f.label))),
      error ? h(Problem, { t, error, testId: 'inbox-error' }) : null,
      loading && !data ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : visible.length === 0 ? h('div', { className: 'as-muted', style: { padding: '8px 2px' }, 'data-testid': 'inbox-empty' },
            filter === 'all' ? (t.inboxEmpty ?? 'Inbox zero — no pending approvals, failing PRs, or unread runs across your fleet.')
              : (t.inboxFilterEmpty ?? 'No items in this bucket.'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'inbox-list' },
              ...visible.map(renderItem)));
  };
}
