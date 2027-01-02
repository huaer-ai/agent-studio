// v2.0 Global Fleet Attention Inbox Drawer for Right Sidebar Workbench:
// Unified triage across all connected hosts & workspaces (Pending Approvals, Running Tasks,
// Failing/Ready PRs, and Unread Completed Runs) with 1-click session jump & Mark-Read/Settle.
// Strictly preserves #162: approval rows jump to session / Runs review, never approving inline.
// Inlined into workspaces-tab.mjs via assets.mjs (`ibx` / `IBX_` prefix).

const IBX_SYNTHETIC_SESS_RE = /^(?:subagent|pr-fix|autopilot|race|verifier|wf)-/i;
const IBX_CHIME_KEY = 'agent-studio-chime';

export function ibxIsSyntheticSession(sid) {
  return typeof sid === 'string' && IBX_SYNTHETIC_SESS_RE.test(sid.trim());
}

function ibxLoadChime() {
  try { return globalThis.localStorage?.getItem(IBX_CHIME_KEY) === '1'; } catch { return false; }
}

function ibxSaveChime(on) {
  try { globalThis.localStorage?.setItem(IBX_CHIME_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

export function ibxRelativeTime(iso, isZh = false) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const fmt = (n, u) => (isZh ? `${n}${{ s: '秒前', m: '分钟前', h: '小时前', d: '天前' }[u]}` : `${n}${u}`);
  if (sec < 60) return fmt(sec, 's');
  if (sec < 3600) return fmt(Math.floor(sec / 60), 'm');
  if (sec < 86400) return fmt(Math.floor(sec / 3600), 'h');
  return fmt(Math.floor(sec / 86400), 'd');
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

  return function CockpitInboxDrawer({ t, eventTick = 0, refreshTick = 0, onOpenSession, onOpenAssistant, onOpenWorkspace, onOpenRuns, onInspectRun, onOpenPrTab, onCounts, onClose }) {
    const [data, setData] = useState(null);
    const [filter, setFilter] = useState('all');
    const [chimeOn, setChimeOn] = useState(ibxLoadChime);
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState('');
    const [driftByCp, setDriftByCp] = useState({});
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const loadSeqRef = useRef(0);
    const lastTickRef = useRef(eventTick);

    const loadInbox = async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await call('inbox.summary', {});
        if (!alive.current || loadSeqRef.current !== seq) return;
        setData(res ?? null);
        setError(null);
        if (res?.counts) {
          const failedUnread = (Array.isArray(res.unread) ? res.unread : [])
            .filter(u => u?.state === 'failed' || u?.state === 'interrupted').length;
          const urgent = (res.counts.approvals ?? 0) + (res.counts.checkpoints ?? 0) + (res.counts.tasks ?? 0) + (res.counts.triage_urgent ?? 0) + (res.counts.prs ?? 0) + (res.counts.autopilot ?? 0);
          onCounts?.({
            ...res.counts,
            urgent,
            failed_unread: failedUnread,
            actionable: urgent + failedUnread,
          });
        }
      } catch (err) {
        if (alive.current && loadSeqRef.current === seq && !silent) setError(err);
      } finally {
        if (alive.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      void loadInbox(false);
      return () => { alive.current = false; };
    }, []);

    useEffect(() => {
      if (!refreshTick) return;
      void loadInbox(true);
    }, [refreshTick]);

    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick) return undefined;
      const timer = setTimeout(() => { void loadInbox(true); }, 180);
      timer.unref?.();
      return () => clearTimeout(timer);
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

    const releaseAutopilot = async apRunId => {
      if (!apRunId || busyId) return;
      setBusyId(apRunId); setError(null);
      try {
        await call('autopilot.trigger', { ap_run_id: apRunId });
        if (alive.current) await loadInbox(true);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusyId('');
      }
    };

    const handleTriageAction = async (tid, action) => {
      if (!tid || busyId) return;
      setBusyId(tid); setError(null);
      try {
        if (action === 'promote') {
          let res = await call('triage.promote', { triage_id: tid, mode: 'assistant' });
          if (res?.needs_assistant_session && typeof onOpenAssistant === 'function') {
            const opened = await onOpenAssistant();
            if (opened?.sessionId) res = await call('triage.promote', { triage_id: tid, mode: 'assistant' });
          } else if (res?.assistant_home?.session_id && onOpenSession) {
            onOpenSession(res.assistant_home.session_id);
          } else if (res?.queued_to_session && typeof onOpenAssistant === 'function') {
            void onOpenAssistant();
          }
        } else {
          await call('triage.resolve', { triage_id: tid, state: 'dismissed' });
        }
        if (alive.current) await loadInbox(true);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusyId('');
      }
    };

    const resumeCheckpointInline = async (cpId, allowDrift = false) => {
      if (!cpId || busyId) return;
      setBusyId(cpId); setError(null);
      try {
        await call('checkpoint.resume', { checkpoint_id: cpId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        if (alive.current) {
          setDriftByCp(prev => { const next = { ...prev }; delete next[cpId]; return next; });
          await loadInbox(true);
        }
      } catch (err) {
        if (!alive.current) return;
        if (!allowDrift && (err?.code === 'checkpoint-head-drift' || err?.code === 'checkpoint-head-unverified' || err?.code === 'checkpoint-branch-drift')) {
          setDriftByCp(prev => ({ ...prev, [cpId]: err }));
          return;
        }
        setError(err);
      } finally {
        if (alive.current) setBusyId('');
      }
    };

    const jumpToRun = item => {
      if (item.session_id && !ibxIsSyntheticSession(item.session_id) && onOpenSession) {
        onOpenSession(item.session_id);
        return;
      }
      if (item.parent_session_id && !ibxIsSyntheticSession(item.parent_session_id) && onOpenSession) {
        onOpenSession(item.parent_session_id, item.run_id ? { section: 'runs', runId: item.run_id } : undefined);
        return;
      }
      if (item.run_id && onInspectRun) { onInspectRun(item.run_id); return; }
      if (item.dsh_workspace_id && onOpenWorkspace) { onOpenWorkspace({ dsh_workspace_id: item.dsh_workspace_id }); return; }
      onOpenRuns?.();
    };

    const jumpToPr = item => {
      if (item.dsh_workspace_id && onOpenWorkspace) {
        onOpenWorkspace({ dsh_workspace_id: item.dsh_workspace_id }, { section: 'pr' });
        return;
      }
      const safeUrl = typeof item.url === 'string' && /^https?:\/\//i.test(item.url.trim()) ? item.url.trim() : null;
      if (safeUrl) globalThis.window?.open?.(safeUrl, '_blank', 'noopener,noreferrer');
    };

    const counts = data?.counts ?? { approvals: 0, checkpoints: 0, tasks: 0, triage: 0, triage_urgent: 0, running: 0, prs: 0, autopilot: 0, unread: 0, total_attention: 0 };
    const approvals = Array.isArray(data?.approvals) ? data.approvals : [];
    const checkpoints = Array.isArray(data?.checkpoints) ? data.checkpoints : [];
    const taskItems = Array.isArray(data?.tasks) ? data.tasks : [];
    const triageItems = Array.isArray(data?.triage) ? data.triage : [];
    const urgentTriage = triageItems.filter(x => x?.priority === 'urgent');
    const running = Array.isArray(data?.running) ? data.running : [];
    const prs = Array.isArray(data?.prs) ? data.prs : [];
    const autopilotItems = Array.isArray(data?.autopilot) ? data.autopilot : [];
    const unread = Array.isArray(data?.unread) ? data.unread : [];
    const failedUnread = unread.filter(u => u?.state === 'failed' || u?.state === 'interrupted');
    const completedUnreadCount = unread.filter(u => u?.state === 'completed').length;
    const actionableItems = [...approvals, ...checkpoints, ...taskItems, ...urgentTriage, ...autopilotItems, ...prs, ...failedUnread];

    const filters = [
      { id: 'actionable', label: `! ${t.inboxFilterActionable ?? 'Needs action'} (${actionableItems.length})`, warn: actionableItems.length > 0 },
      { id: 'all', label: `${t.inboxFilterAll ?? 'All'} (${approvals.length + checkpoints.length + taskItems.length + triageItems.length + autopilotItems.length + prs.length + running.length + unread.length})` },
      { id: 'approvals', label: `! ${t.inboxFilterApprovals ?? 'Approvals'} (${counts.approvals})`, warn: counts.approvals > 0 },
      ...(checkpoints.length > 0 ? [{ id: 'checkpoints', label: `${t.as1InboxCheckpoints ?? 'Checkpoints'} (${checkpoints.length})`, warn: true }] : []),
      ...(taskItems.length > 0 ? [{ id: 'tasks', label: `${t.as1InboxTasks ?? (typeof t?.inboxTitle === 'string' && /[\u4e00-\u9fff]/.test(t.inboxTitle) ? '待处理目标' : 'Goals')} (${taskItems.length})`, warn: true }] : []),
      ...(triageItems.length > 0 ? [{ id: 'triage', label: `${t.as1InboxTriage ?? 'Triage'} (${triageItems.length})`, warn: urgentTriage.length > 0 }] : []),
      ...(autopilotItems.length > 0 ? [{ id: 'autopilot', label: `${t.autopilot ?? 'Autopilot'} (${autopilotItems.length})`, warn: true }] : []),
      { id: 'prs', label: `${t.inboxFilterPrs ?? 'PRs'} (${counts.prs})`, warn: prs.some(p => p.ci_state === 'failing' || p.ci_state === 'failed') },
      { id: 'running', label: `${t.inboxFilterRunning ?? 'Running'} (${counts.running})` },
      { id: 'unread', label: `✓ ${t.inboxFilterUnread ?? 'Unread'} (${counts.unread})` },
    ];
    const effectiveFilter = filters.some(f => f.id === filter) ? filter : 'all';

    const visible = effectiveFilter === 'actionable' ? actionableItems
      : effectiveFilter === 'approvals' ? approvals
      : effectiveFilter === 'checkpoints' ? checkpoints
      : effectiveFilter === 'tasks' ? taskItems
      : effectiveFilter === 'triage' ? triageItems
      : effectiveFilter === 'autopilot' ? autopilotItems
      : effectiveFilter === 'running' ? running
      : effectiveFilter === 'prs' ? prs
      : effectiveFilter === 'unread' ? unread
      : [...approvals, ...checkpoints, ...taskItems, ...triageItems, ...autopilotItems, ...prs, ...running, ...unread];

    const isZh = typeof t?.inboxTitle === 'string' && /[\u4e00-\u9fff]/.test(t.inboxTitle);
    const completeInboxTask = async taskId => {
      if (busyId) return;
      setBusyId(`task:${taskId}`);
      try { await call('task.update', { task_id: taskId, status: 'done' }); await loadInbox(true); }
      catch (err) { if (alive.current) setError(err); }
      finally { if (alive.current) setBusyId(''); }
    };
    const renderItem = item => {
      const where = [item.host_name, item.workspace_name].filter(Boolean).join(' / ');
      const ago = ibxRelativeTime(item.timestamp, isZh);
      if (item.kind === 'task') {
        const statusTxt = item.status === 'blocked' ? (isZh ? '阻塞' : 'Blocked') : (isZh ? '待你拍板' : 'Needs you');
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': 'warn', 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `${item.title}`),
            h('span', { className: 'as-chip', 'data-tone': 'warn' }, statusTxt),
            ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
          (item.next_step || item.progress_note) ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, String(item.next_step || item.progress_note).slice(0, 140)) : null,
          h('div', { className: 'as-actions' },
            where ? h('span', { className: 'as-chip as-mono', style: { fontSize: '11px' } }, where) : null,
            item.session_id && onOpenSession ? h(Button, { label: isZh ? '打开会话' : 'Session', small: true, variant: 'primary', onClick: () => onOpenSession(item.session_id), testId: `inbox-task-open-${item.task_id}` })
              : (item.dsh_workspace_id && onOpenWorkspace ? h(Button, { label: isZh ? '打开工作区' : 'Workspace', small: true, variant: 'primary', onClick: () => onOpenWorkspace({ dsh_workspace_id: item.dsh_workspace_id }), testId: `inbox-task-ws-${item.task_id}` }) : null),
            h(Button, { label: busyId === `task:${item.task_id}` ? '…' : (isZh ? '✓ 完成' : '✓ Done'), small: true, variant: 'ghost', disabled: Boolean(busyId), onClick: () => void completeInboxTask(item.task_id), testId: `inbox-task-done-${item.task_id}` })));
      }
      if (item.kind === 'checkpoint') {
        const driftErr = driftByCp[item.checkpoint_id] ?? null;
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': 'warn', 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `${item.title}`),
            item.git_ref ? h('code', { className: 'as-chip as-mono', style: { fontSize: '11px' } }, `⎇ ${item.git_ref}`) : null,
            ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
          item.summary ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, String(item.summary).slice(0, 140)) : null,
          driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { fontSize: '11px', marginTop: '4px' } },
            `⚠ ${t.as1DriftWarn ?? 'Git HEAD changed since park — verify before resuming.'}`) : null,
          h('div', { className: 'as-actions' },
            where ? h('span', { className: 'as-chip as-mono', style: { fontSize: '11px' } }, where) : null,
            driftErr
              ? h(Button, {
                  label: busyId === item.checkpoint_id ? '…' : (t.as1ResumeDriftBtn ?? 'Resume anyway (allow HEAD drift)'), small: true, variant: 'danger',
                  disabled: Boolean(busyId), onClick: () => void resumeCheckpointInline(item.checkpoint_id, true), testId: `inbox-cp-resume-drift-${item.checkpoint_id}`,
                })
              : h(Button, {
                  label: busyId === item.checkpoint_id ? '…' : `▶ ${t.as1ResumeBtn ?? 'Resume'}`, small: true, variant: 'primary',
                  disabled: Boolean(busyId), onClick: () => void resumeCheckpointInline(item.checkpoint_id, false), testId: `inbox-cp-resume-${item.checkpoint_id}`,
                })));
      }
      if (item.kind === 'triage') {
        const tone = item.priority === 'urgent' ? 'bad' : (item.priority === 'action' ? 'warn' : 'ok');
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': tone, 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `${item.title}`),
            h('span', { className: 'as-chip', 'data-tone': tone }, t.as1Priorities?.[item.priority] ?? item.priority),
            item.triage_model === 'deterministic-fallback' ? h('span', { className: 'as-chip', 'data-tone': 'warn', style: { fontSize: '10.5px' } }, t.as1FallbackBadge ?? 'regex fallback') : null,
            ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
          item.summary ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, String(item.summary).slice(0, 140)) : null,
          h('div', { className: 'as-actions' },
            where ? h('span', { className: 'as-chip as-mono', style: { fontSize: '11px' } }, where) : null,
            h(Button, {
              label: busyId === item.triage_id ? '…' : (t.as1PromoteAssistantBtn ?? 'Send to Assistant'), small: true, variant: 'primary',
              disabled: Boolean(busyId), onClick: () => void handleTriageAction(item.triage_id, 'promote'), testId: `inbox-triage-promote-${item.triage_id}`,
            }),
            h(Button, {
              label: `✓ ${t.as1DismissBtn ?? 'Dismiss'}`, small: true, variant: 'ghost',
              disabled: Boolean(busyId), onClick: () => void handleTriageAction(item.triage_id, 'dismiss'), testId: `inbox-triage-dismiss-${item.triage_id}`,
            })));
      }
      if (item.kind === 'autopilot') {
        const held = item.state === 'awaiting_human';
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': held ? 'warn' : 'bad', 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `${item.ap_run_id}${item.trigger_kind ? ` · ${t.apTriggers?.[item.trigger_kind] ?? item.trigger_kind}` : ''}`),
            h('span', { className: 'as-chip', 'data-tone': held ? 'warn' : 'bad' }, t.apStates?.[item.state] ?? item.state),
            ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
          item.summary ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, String(item.summary).slice(0, 140)) : null,
          h('div', { className: 'as-actions' },
            where ? h('span', { className: 'as-chip as-mono', style: { fontSize: '11px' } }, where) : null,
            held ? h(Button, {
              label: busyId === item.ap_run_id ? '…' : `▶ ${t.autopilotRelease ?? 'Release'}`, small: true, variant: 'primary',
              disabled: Boolean(busyId), onClick: () => void releaseAutopilot(item.ap_run_id), testId: `inbox-ap-release-${item.ap_run_id}`,
            }) : null,
            item.coder_run_id && onInspectRun ? h(Button, {
              label: t.cockpitInspectBtn ?? 'Logs', small: true, variant: 'ghost',
              onClick: () => onInspectRun(item.coder_run_id), testId: `inbox-open-${item.id}`,
            }) : null));
      }
      if (item.kind === 'pr') {
        const failing = item.ci_state === 'failing' || item.ci_state === 'failed';
        return h('div', { key: item.id, className: 'as-ibx-card', 'data-tone': failing ? 'bad' : 'ok', 'data-testid': `inbox-item-${item.id}` },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } }, `PR #${item.pr_number}${item.repo ? ` · ${item.repo}` : ''}`),
            h('span', { className: 'as-chip', 'data-tone': failing ? 'bad' : 'ok' }, failing ? `CI: ${t.cockpitPrCiStates?.[item.ci_state] ?? item.ci_state}` : (t.cockpitPrStates?.[item.state] ?? item.state)),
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
            `${isApproval ? '! ' : ''}${item.session_title || item.label || item.workspace_name || item.backend || 'agent'}`),
          h('span', { className: 'as-chip', 'data-tone': tone }, isApproval ? (t.inboxFilterApprovals ?? 'Approval') : (t.state?.[item.state] ?? item.state)),
          ago ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, ago) : null),
        // What was asked, or failing that why this run is here — never just "provider · model".
        h('div', { className: 'as-muted', style: { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: item.task || undefined, 'data-testid': `inbox-why-${item.run_id}` },
          item.task || (t.inboxReasons?.[item.reason] ?? '')),
        h('div', { className: 'as-chips as-mono', style: { fontSize: '11px' } },
          where ? h('span', { className: 'as-chip' }, where) : null,
          item.backend ? h('span', { className: 'as-chip' }, `${item.backend}${item.model ? ` · ${item.model.split('/').pop()}` : ''}`) : null,
          usage ? h('span', { className: 'as-chip as-mono' }, `${usage}`) : null,
          (adds > 0 || dels > 0) ? h('span', { className: 'as-chip' },
            h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${adds}`), ' ',
            h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${dels}`)) : null),
        (item.state === 'failed' || item.state === 'interrupted') && item.error
          ? h('div', { className: 'as-mono', style: { fontSize: '11px', color: 'var(--as-danger, #e5484d)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: item.error, 'data-testid': `inbox-err-${item.run_id}` }, `⚠ ${item.error}`)
          : null,
        isApproval ? h('div', { className: 'as-muted', style: { fontSize: '11px' } }, t.inboxApprovalHint ?? 'Full command review required before approval.') : null,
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
      h('div', { className: 'as-head', style: { flexWrap: 'wrap', gap: '6px' } },
        h('strong', { className: 'as-title as-grow' }, `${t.inboxTitle ?? 'Fleet Attention Inbox'}`),
        h(Button, {
          label: chimeOn ? '♪' : '✕', small: true, variant: 'ghost', pressed: chimeOn,
          title: t.inboxChimeToggle ?? 'Toggle subtle sound chime on background alerts',
          ariaLabel: t.inboxChimeToggle ?? 'Toggle subtle sound chime on background alerts',
          onClick: () => { const next = !chimeOn; setChimeOn(next); ibxSaveChime(next); },
          testId: 'inbox-chime-toggle',
        }),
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
        h(Button, { label: t.close ?? 'Close', ariaLabel: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'inbox-close' })),
      h('div', { className: 'as-muted', style: { fontSize: '11px' }, 'data-testid': 'inbox-help' }, t.inboxHelp ?? 'Runs that need you: approvals, failures, failing CI. Settle only marks a run as read.'),
      Number(data?.unread_total) > unread.length ? h('div', { className: 'as-muted', style: { fontSize: '11px' }, 'data-testid': 'inbox-clipped' },
        typeof t.inboxClipped === 'function' ? t.inboxClipped(unread.length, data.unread_total) : `${unread.length}/${data.unread_total}`) : null,
      (counts.approvals > 0 || failedUnread.length > 0 || completedUnreadCount > 0) ? h('div', { className: 'as-muted', style: { fontSize: '11px' }, 'data-testid': 'inbox-breakdown' },
        [
          counts.approvals > 0 ? `${t.inboxFilterApprovals ?? 'Approvals'} ${counts.approvals}` : null,
          failedUnread.length > 0 ? `${t.inboxFailedUnreadShort ?? 'Historical failed unread'} ${failedUnread.length}` : null,
          completedUnreadCount > 0 ? `${t.inboxCompletedUnreadShort ?? 'Completed unread'} ${completedUnreadCount}` : null,
        ].filter(Boolean).join(' · ')) : null,
      h('div', { className: 'as-chips', role: 'tablist', 'data-testid': 'inbox-filters' },
        ...filters.map(f => h('button', {
          key: f.id, type: 'button', role: 'tab', 'aria-selected': String(effectiveFilter === f.id),
          className: 'as-chip', 'data-tone': effectiveFilter === f.id ? 'ok' : (f.warn ? 'bad' : undefined),
          style: { cursor: 'pointer', fontWeight: effectiveFilter === f.id ? 600 : 400 },
          onClick: () => setFilter(f.id), 'data-testid': `inbox-filter-${f.id}`,
        }, f.label))),
      error ? h(Problem, { t, error, testId: 'inbox-error' }) : null,
      loading && !data ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : visible.length === 0 ? h('div', { className: 'as-muted', style: { padding: '8px 2px' }, 'data-testid': 'inbox-empty' },
            effectiveFilter === 'all' ? (t.inboxEmpty ?? 'Inbox zero — no pending approvals, failing PRs, or unread runs across your fleet.')
              : (t.inboxFilterEmpty ?? 'No items in this bucket.'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'inbox-list' },
              ...visible.map(renderItem)));
  };
}
