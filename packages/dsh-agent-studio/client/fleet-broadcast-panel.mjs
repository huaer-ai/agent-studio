// Wave Z1-B: Multi-Workspace Fleet Prompt Broadcast Panel (Launcher + Live Matrix + Inline Approvals).
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `fb` / `FB_` prefix.

const FB_BACKENDS = Object.freeze([
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'agy', label: 'Antigravity' },
]);

function fbStatusTone(status) {
  if (status === 'completed' || status === 'exited') return 'ok';
  if (status === 'running' || status === 'starting') return 'accent';
  if (status === 'failed' || status === 'partial_failed' || status === 'error') return 'bad';
  return 'warn';
}

function fbStatusLabel(t, status) {
  if (status === 'running' || status === 'starting') return t.fbStatusRunning ?? 'Running';
  if (status === 'completed' || status === 'exited') return t.fbStatusCompleted ?? 'Completed';
  if (status === 'partial_failed') return t.fbStatusPartialFailed ?? 'Partial failure';
  if (status === 'cancelled' || status === 'interrupted') return t.fbStatusCancelled ?? 'Cancelled';
  return status || 'unknown';
}

export function createFleetBroadcastPanel({ React, call, Badge, Button, Problem, Empty }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function FleetBroadcastPanel({ t, workspaces = [], hostName, openSession, onRefreshWorkspaces = null }) {
    const connected = workspaces.filter(w => w && w.state === 'ready' && w.connection?.state === 'connected');
    const [selectedIds, setSelectedIds] = useState([]);
    const [hostFilter, setHostFilter] = useState('');
    const [prompt, setPrompt] = useState('');
    const [backend, setBackend] = useState('claude-code');
    const [backendOpts, setBackendOpts] = useState(FB_BACKENDS);
    const [model, setModel] = useState('');
    const [label, setLabel] = useState('');
    const [isolateWorktree, setIsolateWorktree] = useState(false);
    const [broadcasts, setBroadcasts] = useState([]);
    const [loading, setLoading] = useState(true);
    const [submitting, setSubmitting] = useState(false);
    const [busyKey, setBusyKey] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const reqSeqRef = useRef(0);
    const opNonceRef = useRef(0);

    const loadBroadcasts = async (silent = false) => {
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await call('fleet.broadcast.list', { limit: 12 });
        if (aliveRef.current && seq === reqSeqRef.current) {
          setBroadcasts(Array.isArray(res?.broadcasts) ? res.broadcasts : []);
        }
      } catch (err) {
        if (aliveRef.current && seq === reqSeqRef.current && !silent) setError(err);
      } finally {
        if (aliveRef.current && seq === reqSeqRef.current && !silent) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadBroadcasts(false);
      void call('harness.list', {}).then(res => {
        if (!aliveRef.current) return;
        const extra = (Array.isArray(res?.harnesses) ? res.harnesses : [])
          .filter(x => x?.id)
          .map(x => ({ id: x.id.startsWith('harness:') ? x.id : `harness:${x.id}`, label: x.name || x.id }));
        if (extra.length > 0) setBackendOpts([...FB_BACKENDS, ...extra]);
      }).catch(err => { console.debug?.('harness.list unavailable:', err?.message ?? err); });
      return () => { aliveRef.current = false; };
    }, []);

    const hasRunning = broadcasts.some(b => b?.status === 'running');
    useEffect(() => {
      if (!hasRunning) return undefined;
      const timer = setInterval(() => { void loadBroadcasts(true); }, 4000);
      return () => clearInterval(timer);
    }, [hasRunning]);

    const hostIds = [...new Set(connected.map(w => w.host_id).filter(Boolean))];
    const shownWs = hostFilter ? connected.filter(w => w.host_id === hostFilter) : connected;
    const shownIdSet = new Set(shownWs.map(w => w.workspace_id));
    const activeSelected = selectedIds.filter(id => shownIdSet.has(id));

    const toggleWs = id => setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id].slice(0, 12)));

    const submitBroadcast = async ev => {
      ev?.preventDefault?.();
      if (submitting || activeSelected.length === 0 || !prompt.trim()) return;
      setSubmitting(true); setError(null);
      const opId = `fb:${Date.now()}:${++opNonceRef.current}`;
      try {
        await call('fleet.broadcast.start', {
          op_id: opId,
          prompt: prompt.trim(),
          workspace_ids: activeSelected,
          backend,
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(label.trim() ? { label: label.trim() } : {}),
          isolate_worktree: isolateWorktree,
        });
        if (!aliveRef.current) return;
        setPrompt(''); setLabel('');
        await loadBroadcasts(true);
        if (isolateWorktree && typeof onRefreshWorkspaces === 'function') void onRefreshWorkspaces();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setSubmitting(false);
      }
    };

    const cancelBroadcast = async broadcastId => {
      if (busyKey) return;
      setBusyKey(`cancel:${broadcastId}`); setError(null);
      try {
        await call('fleet.broadcast.cancel', { broadcast_id: broadcastId });
        await loadBroadcasts(true);
      } catch (err) { if (aliveRef.current) setError(err); }
      finally { if (aliveRef.current) setBusyKey(null); }
    };

    const decideApproval = async (runId, approvalId, decision) => {
      if (busyKey) return;
      setBusyKey(`ap:${runId}:${approvalId}`); setError(null);
      try {
        await call('agent.control', {
          op_id: `bcast-ap:${runId}:${approvalId}:${decision}`,
          run_id: runId, command: 'approve', approval_id: approvalId, decision,
        });
        await loadBroadcasts(true);
      } catch (err) { if (aliveRef.current) setError(err); }
      finally { if (aliveRef.current) setBusyKey(null); }
    };

    return h('div', { className: 'as-section', 'data-testid': 'fleet-broadcast-panel' },
      h('div', { className: 'as-head' },
        h('div', null,
          h('strong', null, t.fbTitle ?? 'Fleet Prompt Broadcast'),
          h('div', { className: 'as-muted', style: { fontSize: '12px', marginTop: '2px' } }, t.fbSubtitle ?? '')),
        h('span', { className: 'as-grow' }),
        h(Button, { label: loading ? '…' : '↻', small: true, variant: 'ghost', disabled: loading, onClick: () => void loadBroadcasts(false), testId: 'fb-refresh' })),

      error ? h(Problem, { t, error, testId: 'fb-error' }) : null,

      // Multi-workspace launcher card
      h('form', { className: 'as-card', style: { gap: '8px' }, onSubmit: submitBroadcast, 'data-testid': 'fb-form' },
        connected.length === 0
          ? h('div', { className: 'as-muted', 'data-testid': 'fb-no-connected' }, t.fbNoConnected ?? 'No connected workspaces.')
          : h(React.Fragment, null,
              h('div', { className: 'as-row', style: { gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                h('strong', { style: { fontSize: '12px' } }, t.fbSelectedCount ? t.fbSelectedCount(activeSelected.length) : `${activeSelected.length} selected`),
                hostIds.length > 1 ? h('select', {
                  className: 'as-input', style: { width: 'auto', padding: '3px 8px', fontSize: '12px' },
                  value: hostFilter, onChange: e => setHostFilter(e.target.value), 'data-testid': 'fb-host-filter',
                }, h('option', { value: '' }, t.allHosts ?? 'All hosts'), ...hostIds.map(hid => h('option', { key: hid, value: hid }, hostName ? hostName(hid) : hid))) : null,
                h(Button, { label: t.fbSelectAll ?? 'Select all', small: true, variant: 'ghost', onClick: () => setSelectedIds(shownWs.slice(0, 12).map(w => w.workspace_id)), testId: 'fb-select-all' }),
                activeSelected.length > 0 ? h(Button, { label: t.fbClearSelection ?? 'Clear', small: true, variant: 'ghost', onClick: () => setSelectedIds([]), testId: 'fb-clear-sel' }) : null),
              h('div', { className: 'as-bcast-grid', 'data-testid': 'fb-ws-grid' },
                ...shownWs.map(ws => {
                  const checked = activeSelected.includes(ws.workspace_id);
                  return h('label', {
                    key: ws.workspace_id, className: 'as-bcast-ws-item', 'data-selected': String(checked),
                    'data-testid': `fb-ws-${ws.workspace_id}`,
                  },
                    h('input', { type: 'checkbox', checked, onChange: () => toggleWs(ws.workspace_id) }),
                    h('span', { className: 'as-name', title: ws.remote_root }, ws.name),
                    h('span', { className: 'as-muted', style: { fontSize: '11px', flex: 'none' } }, hostName ? hostName(ws.host_id) : ws.host_id),
                    ws.kind === 'sandbox' ? h('span', { className: 'as-chip', style: { fontSize: '10px', padding: '0 5px' } }, 'Sandbox') : null);
                }))),

        h('textarea', {
          className: 'as-input', rows: 3, value: prompt, disabled: submitting || connected.length === 0,
          placeholder: t.fbPromptPlaceholder ?? 'Broadcast prompt…',
          onChange: e => setPrompt(e.target.value),
          onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void submitBroadcast(e); },
          'data-testid': 'fb-prompt',
        }),
        h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('select', { className: 'as-input', style: { width: '160px' }, value: backend, onChange: e => setBackend(e.target.value), 'data-testid': 'fb-backend' },
            ...backendOpts.map(b => h('option', { key: b.id, value: b.id }, b.label))),
          h('input', { className: 'as-input', style: { width: '160px' }, value: model, placeholder: t.fbModelPlaceholder ?? 'Model (optional)', onChange: e => setModel(e.target.value), 'data-testid': 'fb-model' }),
          h('input', { className: 'as-input as-grow', style: { minWidth: '140px' }, value: label, placeholder: t.fbLabelPlaceholder ?? 'Label (optional)', onChange: e => setLabel(e.target.value), 'data-testid': 'fb-label' })),
        h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
          h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: isolateWorktree, onChange: e => setIsolateWorktree(e.target.checked), 'data-testid': 'fb-isolate-worktree' }),
            t.fbIsolateWorktree ?? 'Isolate each target in a fresh worktree'),
          h(Button, {
            label: submitting ? (t.fbStarting ?? 'Dispatching…') : (t.fbStartBtn ? t.fbStartBtn(activeSelected.length) : `Run on ${activeSelected.length}`),
            variant: 'primary', small: true, submit: true,
            disabled: submitting || activeSelected.length === 0 || !prompt.trim(),
            testId: 'fb-submit',
          }))),

      // Broadcast History & Live Matrix
      h('strong', { style: { fontSize: '13px', marginTop: '4px' } }, `${t.fbHistoryTitle ?? 'Recent broadcasts'} (${broadcasts.length})`),
      !loading && broadcasts.length === 0
        ? h(Empty, { text: t.fbEmptyHistory ?? 'No fleet broadcasts yet.' })
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            ...broadcasts.map(b => {
              const sum = b.summary ?? { total: 0, completed: 0, running: 0, failed: 0, approvals: 0, total_cost_usd: 0 };
              const doneCount = sum.completed + sum.failed + (sum.cancelled ?? 0);
              const pct = sum.total > 0 ? Math.round((doneCount / sum.total) * 100) : 0;
              return h('div', { key: b.broadcast_id, className: 'as-card', style: { gap: '6px' }, 'data-testid': `fb-card-${b.broadcast_id}` },
                h('div', { className: 'as-row', style: { gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                  h(Badge, { tone: fbStatusTone(b.status), label: fbStatusLabel(t, b.status) }),
                  h('strong', { className: 'as-grow', style: { fontSize: '13px' } }, b.label || b.prompt),
                  h('span', { className: 'as-mono as-muted', style: { fontSize: '11.5px' } }, `${doneCount}/${sum.total} · ${b.backend}${sum.total_cost_usd > 0 ? ` · $${sum.total_cost_usd.toFixed(4)}` : ''}`),
                  sum.approvals > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.fbApprovalsCount ? t.fbApprovalsCount(sum.approvals) : `${sum.approvals} approval`) : null,
                  b.status === 'running' ? h(Button, {
                    label: t.fbStopAll ?? 'Stop all', small: true, danger: true, disabled: busyKey === `cancel:${b.broadcast_id}`,
                    onClick: () => void cancelBroadcast(b.broadcast_id), testId: `fb-cancel-${b.broadcast_id}`,
                  }) : null),
                h('div', { className: 'as-bcast-progress' }, h('div', { className: 'as-bcast-progress-fill', style: { width: `${pct}%` } })),
                ...(b.targets ?? []).map(tg => {
                  const ds = tg.diff_summary;
                  const cost = Number(tg.usage_summary?.cost_usd ?? 0);
                  const wsObj = workspaces.find(w => w.workspace_id === (tg.target_workspace_id || tg.workspace_id));
                  return h('div', { key: `${b.broadcast_id}:${tg.workspace_id}`, className: 'as-list-row', style: { fontSize: '12px', flexWrap: 'wrap' }, 'data-testid': `fb-target-${tg.workspace_id}` },
                    h('span', { className: 'as-chip', 'data-tone': fbStatusTone(tg.state), style: { fontSize: '10.5px', padding: '0 6px' } }, tg.state),
                    h('strong', { style: { fontSize: '12px' } }, tg.workspace_name),
                    tg.host_name ? h('span', { className: 'as-muted', style: { fontSize: '11px' } }, tg.host_name) : null,
                    tg.branch ? h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', padding: '0 5px' } }, tg.branch) : null,
                    ds ? h('span', { className: 'as-mono', style: { fontSize: '11px' } },
                      h('span', { style: { color: 'var(--as-ok)' } }, `+${ds.additions ?? ds.insertions ?? 0}`), ' ',
                      h('span', { style: { color: 'var(--as-danger)' } }, `-${ds.deletions ?? 0}`)) : null,
                    cost > 0 ? h('span', { className: 'as-mono as-muted', style: { fontSize: '11px' } }, `$${cost.toFixed(4)}`) : null,
                    tg.error ? h('span', { style: { color: 'var(--as-danger)', fontSize: '11px' } }, String(tg.error).slice(0, 100)) : null,
                    h('span', { className: 'as-grow' }),
                    tg.pending_approval_id ? h('div', { className: 'as-actions' },
                      h(Button, { label: t.fbAllow ?? 'Allow', small: true, variant: 'primary', disabled: Boolean(busyKey), onClick: () => void decideApproval(tg.run_id, tg.pending_approval_id, 'allow'), testId: `fb-allow-${tg.run_id}` }),
                      h(Button, { label: t.fbDeny ?? 'Deny', small: true, danger: true, disabled: Boolean(busyKey), onClick: () => void decideApproval(tg.run_id, tg.pending_approval_id, 'deny'), testId: `fb-deny-${tg.run_id}` })) : null,
                    wsObj && openSession ? h(Button, { label: t.openSession ?? 'Open', small: true, variant: 'ghost', onClick: () => openSession(wsObj) }) : null);
                }));
            })));
  };
}
