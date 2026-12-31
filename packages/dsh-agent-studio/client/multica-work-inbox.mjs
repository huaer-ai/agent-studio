// Multica Unified Work Inbox View (deduped inbox.summary buckets + HEAD-drift recovery).
// Inlined into /agent-studio-assets/hosts-tab.mjs via multica-work-hub.mjs; top-level prefix `mwi` / `MWI_`.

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
