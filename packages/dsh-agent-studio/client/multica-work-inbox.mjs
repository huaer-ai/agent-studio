// Multica Unified Work Inbox, Compact Project Bar & Task Detail Pure Helpers (Wave H/J).
// Inlined into /agent-studio-assets/hosts-tab.mjs via multica-work-hub.mjs; top-level prefix `mwi` / `md`.

export function mdShortKey(taskId) {
  const raw = String(taskId ?? '').replace(/^task[_-]?/i, '');
  return `T-${raw.slice(0, 6).toUpperCase() || 'NEW'}`;
}
export function mdFmtCost(usd) {
  const n = Number(usd) || 0;
  return n > 0 ? `$${n.toFixed(n < 0.01 ? 4 : 2)}` : '';
}
export function mdFmtDuration(startIso, endIso) {
  const s = Date.parse(startIso || '');
  if (!Number.isFinite(s)) return '';
  const e = Number.isFinite(Date.parse(endIso || '')) ? Date.parse(endIso) : Date.now();
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), rem = sec % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}
export function mdFmtShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso).slice(0, 10) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
export function mdDateInputVal(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || ''));
  return m ? m[1] : '';
}
export function mdIsOverdue(iso, status) {
  if (!iso || status === 'done' || status === 'cancelled') return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts < Date.now() - 86_400_000;
}
export function mdRunTone(state) {
  return state === 'completed' ? 'ok' : (['failed', 'interrupted', 'cancelled'].includes(state) ? 'bad' : (state === 'running' ? 'warn' : undefined));
}
export function mdRunCost(r) {
  return Number(r?.usage_summary?.cost_usd ?? r?.usage?.cost_usd ?? 0) || 0;
}
export function mdRunLabel(r) {
  return r?.label || r?.error || r?.summary || `${r?.backend || 'agent'} · ${String(r?.run_id || '').slice(0, 8)}`;
}
export function mdFormatTraceLine(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const d = ev.data;
  const body = typeof d === 'string' ? d : (d?.text ?? d?.delta ?? d?.error ?? d?.message ?? d?.tool_name ?? d?.summary ?? ev.text ?? ev.summary ?? '');
  const txt = String(body || '').replace(/\s+/g, ' ').trim();
  return txt ? `[${ev.kind || 'ev'}] ${txt.slice(0, 220)}` : '';
}
export function mdCollectWorkflowRunIds(wf) {
  const ids = new Set();
  for (const st of (Array.isArray(wf?.stages) ? wf.stages : [])) {
    if (st?.remote_run_id) ids.add(st.remote_run_id);
    if (st?.run_id) ids.add(st.run_id);
    if (st?.tasks && typeof st.tasks === 'object') {
      for (const tk of Object.values(st.tasks)) {
        if (tk?.remote_run_id) ids.add(tk.remote_run_id);
        if (tk?.run_id) ids.add(tk.run_id);
      }
    }
  }
  return ids;
}

export function mdAppendProgressNote(existing, message, stamp, maxLen = 7800) {
  const cleanMsg = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanMsg) return String(existing ?? '').trim();
  const entry = `[${stamp}] ${cleanMsg}`;
  const parts = String(existing ?? '').split(/\s+·\s+/).map(s => s.trim()).filter(Boolean);
  parts.push(entry);
  while (parts.length > 1 && parts.join(' · ').length > maxLen) {
    parts.shift();
  }
  const joined = parts.join(' · ');
  return joined.length > maxLen ? joined.slice(0, maxLen) : joined;
}

export function createMulticaWorkInbox({ React, Badge, Button, Empty }) {
  const h = React.createElement;

  return function MulticaWorkInbox({
    t, loaded, busy, pendingApprovals = [], checkpoints = [], driftByCp = {},
    inboxTasks = [], inboxTriage = [], inboxPrs = [], inboxAutopilot = [], unreadRuns = [],
    projName, statusLabel, go, openRunSession, onSelectTask,
    onResumeCp, onPromoteTriage, onDismissTriage, onSettleRun,
  }) {
    const total = pendingApprovals.length + checkpoints.length + inboxTasks.length + inboxTriage.length + inboxPrs.length + inboxAutopilot.length + unreadRuns.length;
    return h('div', { className: 'as-section', 'data-testid': 'mc-inbox-view' },
      pendingApprovals.map(a => h('div', { key: a.run_id || a.approval_id, className: 'as-card', 'data-tone': 'bad' },
        h('div', { className: 'as-row' },
          h('span', { className: 'as-dot', 'data-tone': 'bad' }),
          h('strong', null, a.session_title || a.task || a.title || a.tool || a.backend || a.run_id),
          h('span', { className: 'as-chip' }, a.workspace_name || a.environment_id || ''),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.open ?? 'Open', small: true, variant: 'primary', onClick: () => (a.session_id && openRunSession ? openRunSession({ session_id: a.session_id }) : go('runs')) })))),
      checkpoints.map(cp => {
        const driftErr = driftByCp[cp.checkpoint_id] ?? null;
        return h('div', { key: cp.checkpoint_id, className: 'as-card' },
          h('div', { className: 'as-row' },
            h('span', { className: 'as-dot', 'data-tone': 'warn' }),
            h('strong', null, cp.title),
            cp.project_id ? h('span', { className: 'as-chip' }, projName(cp.project_id)) : null,
            h('span', { className: 'as-grow' }),
            h(Button, { label: t.as1ResumeBtn ?? 'Resume', small: true, variant: 'primary', disabled: busy, onClick: () => onResumeCp(cp.checkpoint_id, false) })),
          cp.summary ? h('div', { className: 'as-muted' }, cp.summary) : null,
          driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '6px' } },
            h('div', null, driftErr.message || (t.as1DriftWarn ?? 'HEAD drifted')),
            h(Button, { label: t.as1ResumeDriftBtn ?? 'Resume anyway', small: true, variant: 'danger', disabled: busy, onClick: () => onResumeCp(cp.checkpoint_id, true) })) : null);
      }),
      inboxTasks.map(tk => h('div', { key: tk.task_id, className: 'as-card' },
        h('div', { className: 'as-row' },
          h('span', { className: 'as-dot', 'data-tone': tk.status === 'blocked' ? 'bad' : 'warn' }),
          h('strong', null, tk.title),
          h('span', { className: 'as-chip' }, statusLabel(tk.status)),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.open ?? 'Open', small: true, variant: 'ghost', onClick: () => onSelectTask(tk.task_id) })))),
      inboxTriage.map(item => h('div', { key: item.triage_id, className: 'as-card' },
        h('div', { className: 'as-row' },
          h('strong', null, item.title),
          h('span', { className: 'as-chip as-mono' }, item.source_kind),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.as1PromoteAssistantBtn ?? 'Send to Assistant', small: true, variant: 'primary', disabled: busy, onClick: () => onPromoteTriage(item) }),
          h(Button, { label: t.as1DismissBtn ?? 'Dismiss', small: true, variant: 'ghost', disabled: busy, onClick: () => onDismissTriage(item.triage_id) })),
        item.summary ? h('div', { className: 'as-muted' }, item.summary) : null)),
      inboxPrs.map(pr => h('div', { key: pr.binding_id || pr.pr_number, className: 'as-card' },
        h('div', { className: 'as-row' },
          h('span', { className: 'as-dot', 'data-tone': pr.ci_state === 'failed' || pr.ci_state === 'failing' ? 'bad' : 'warn' }),
          h('strong', null, `PR #${pr.pr_number} · ${pr.title || pr.repo || ''}`),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.open ?? 'Open', small: true, variant: 'ghost', onClick: () => go('workspaces') })))),
      inboxAutopilot.map(ap => h('div', { key: ap.ap_run_id, className: 'as-card' },
        h('div', { className: 'as-row' },
          h('span', { className: 'as-dot', 'data-tone': 'warn' }),
          h('strong', null, `Autopilot · ${ap.rule_name || ap.ap_run_id}`),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.open ?? 'Open', small: true, variant: 'ghost', onClick: () => go('autopilot') })))),
      unreadRuns.map(r => h('div', { key: r.run_id, className: 'as-card' },
        h('div', { className: 'as-row' },
          h(Badge, { state: r.state, label: r.state }),
          h('strong', null, `${r.backend || 'agent'} · ${r.workspace_name || r.environment_id || r.run_id}`),
          h('span', { className: 'as-grow' }),
          r.session_id && openRunSession ? h(Button, { label: t.whHubOpenSession ?? 'Open session', small: true, variant: 'ghost', onClick: () => openRunSession({ session_id: r.session_id }) }) : null,
          h(Button, { label: '✓', small: true, variant: 'ghost', disabled: busy, onClick: () => onSettleRun(r.run_id) })))),
      loaded && total === 0
        ? h(Empty, { text: t.whMuseInboxEmpty ?? 'Inbox is clear.' }) : null);
  };
}

export function createMulticaProjectBar({ React, Button }) {
  const h = React.createElement;
  const { useState } = React;

  return function MulticaProjectBar({
    t, activeProject, budget, scopedWorkspaces = [], unboundForProject = [], projectSessions = [],
    bindWsId, setBindWsId, busy, onBindWorkspace, openSession, openRunSession, relAge,
  }) {
    const [showSessions, setShowSessions] = useState(false);
    return h('div', { className: 'as-mc-project-bar', 'data-testid': 'mc-project-header' },
      h('div', { className: 'as-mc-project-strip' },
        budget ? h('span', { className: 'as-chip as-mono', 'data-testid': 'mc-project-budget' },
          t.whHubBudgetLabel ? t.whHubBudgetLabel((Number(budget.today_usd) || 0).toFixed(2), (Number(budget.month_usd) || 0).toFixed(2)) : `$${(Number(budget.today_usd) || 0).toFixed(2)}`) : null,
        activeProject?.budget?.daily_usd > 0 ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11.5px' } }, `/ $${activeProject.budget.daily_usd}`) : null,
        h('span', { className: 'as-muted', style: { fontSize: '12px' } }, `${t.whHubProjectWorkspaces ?? 'Workspaces'} ${scopedWorkspaces.length}`),
        ...scopedWorkspaces.map(w => {
          const conn = w.state === 'ready' && w.connection?.state === 'connected';
          return h('button', {
            key: w.workspace_id, type: 'button', className: 'as-mc-ws-pill', 'data-testid': `mc-ws-pill-${w.workspace_id}`,
            disabled: !conn || !openSession, onClick: () => openSession?.(w),
          }, h('span', { className: 'as-dot', 'data-tone': conn ? 'ok' : 'warn' }), h('span', null, w.name), h('span', { className: 'as-muted', style: { fontSize: '11px' } }, '↗'));
        }),
        scopedWorkspaces.length === 0 ? h('span', { className: 'as-muted', style: { fontSize: '12px' } }, t.whHubNoWorkspacesBound) : null,
        h('button', {
          type: 'button', className: 'as-mc-ws-pill', 'data-testid': 'mc-project-sessions-toggle',
          'aria-expanded': String(showSessions), onClick: () => setShowSessions(v => !v),
        },
          h('span', null, `${t.whHubProjectSessions ?? 'Sessions'} (${projectSessions.length})`),
          h('span', { className: 'as-muted', style: { fontSize: '11px' } }, showSessions ? '▾' : '›')),
        h('span', { className: 'as-grow' }),
        activeProject && unboundForProject.length > 0 ? h('div', { className: 'as-row', style: { gap: '4px' } },
          h('select', { className: 'as-input', style: { fontSize: '11.5px', padding: '2px 6px' }, value: bindWsId, onChange: e => setBindWsId(e.target.value), 'data-testid': 'mc-bind-ws-select' },
            h('option', { value: '' }, `${t.whHubBindWorkspace ?? 'Bind workspace'}…`),
            ...unboundForProject.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, w.name))),
          h(Button, { label: '+', small: true, disabled: busy || !bindWsId, onClick: onBindWorkspace, testId: 'mc-bind-ws-btn' })) : null),
      showSessions ? h('div', { className: 'as-mc-sessions-list', 'data-testid': 'mc-project-sessions-list' },
        projectSessions.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12px', padding: '4px 6px' } }, t.whHubNoSessions ?? 'No sessions in this project yet.')
          : projectSessions.map(s => h('button', {
              key: s.session_id, type: 'button', className: 'as-mc-session-row', 'data-testid': `mc-proj-sess-${s.session_id}`,
              onClick: () => openRunSession?.({ session_id: s.session_id }),
            },
              h('span', { className: 'as-dot', 'data-tone': s.pending_approval ? 'bad' : (s.run_state === 'running' ? 'warn' : (s.workspace_id ? 'ok' : undefined)) }),
              h('span', { className: 'as-mc-log-text' }, s.title || s.session_id),
              s.workspace_name ? h('span', { className: 'as-kb-tag' }, s.workspace_name) : null,
              s.updated_at && relAge ? h('span', { className: 'as-muted', style: { fontSize: '11px', flex: 'none' } }, relAge(s.updated_at)) : null,
              h('span', { className: 'as-muted', style: { fontSize: '11px', flex: 'none' } }, '↗')))) : null);
  };
}
