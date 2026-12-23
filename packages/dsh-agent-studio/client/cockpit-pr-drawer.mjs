// v1.7 Interactive In-Session PR / CI & Review Reactions Drawer for Session Cockpit.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cpr` / `CPR_`.

function cprBuildCompareUrl(upstreamUrl, branch) {
  if (!upstreamUrl || !branch || branch === 'HEAD') return null;
  const raw = String(upstreamUrl).trim();
  let host = '', repo = '';
  const sshM = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(raw);
  if (sshM) { host = sshM[1]; repo = sshM[2]; }
  else {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        host = u.hostname;
        repo = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
      }
    } catch (err) {
      void err;
    }
  }
  if (!host || !repo) return null;
  if (host.includes('gitlab')) return `https://${host}/${repo}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(branch)}`;
  return `https://${host}/${repo}/compare/${encodeURIComponent(branch)}?expand=1`;
}

function cprPrWebUrl(binding) {
  if (!binding?.host || !binding?.repo || !binding?.pr_number) return null;
  if (binding.provider === 'gitlab') return `https://${binding.host}/${binding.repo}/-/merge_requests/${binding.pr_number}`;
  return `https://${binding.host}/${binding.repo}/pull/${binding.pr_number}`;
}

function cprToneForCi(ci) {
  if (ci === 'passed' || ci === 'success') return 'ok';
  if (ci === 'failed' || ci === 'failure' || ci === 'error') return 'bad';
  if (ci === 'pending' || ci === 'running') return 'warn';
  return undefined;
}

export function createCockpitPrDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitPrDrawer({ t, workspace, initialBinding = null, onChanged, onClose }) {
    const [binding, setBinding] = useState(initialBinding);
    const [events, setEvents] = useState([]);
    const [loading, setLoading] = useState(true);
    const [prInput, setPrInput] = useState('');
    const [busy, setBusy] = useState(null);
    const [confirmUnbind, setConfirmUnbind] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);

    const loadPr = async () => {
      if (!workspace?.workspace_id) return;
      setLoading(true);
      setError(null);
      try {
        const list = await call('pr.list', { workspace_id: workspace.workspace_id });
        if (!aliveRef.current) return;
        const active = Array.isArray(list) ? (list[0] ?? null) : null;
        setBinding(active);
        if (active?.binding_id) {
          const evs = await call('pr.events', { binding_id: active.binding_id, limit: 15 });
          if (aliveRef.current) setEvents(Array.isArray(evs) ? evs : []);
        } else {
          setEvents([]);
        }
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadPr();
      return () => { aliveRef.current = false; };
    }, [workspace?.workspace_id]);

    const runAction = async (key, method, payload, okMsg) => {
      if (busy) return;
      setBusy(key);
      setError(null);
      setFeedback(null);
      try {
        await call(method, payload);
        if (!aliveRef.current) return;
        if (okMsg) setFeedback(okMsg);
        await loadPr();
        await onChanged?.();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitBind = async ev => {
      ev?.preventDefault?.();
      const raw = prInput.trim();
      const payload = { workspace_id: workspace.workspace_id };
      if (/^https?:\/\//i.test(raw)) payload.pr_url = raw;
      else if (/^#?\d+$/.test(raw)) payload.pr_number = Number(raw.replace(/^#/, ''));
      else if (workspace?.worktree?.branch) payload.branch = workspace.worktree.branch;
      await runAction('bind', 'pr.bind', payload, t.cockpitPrBoundDone ?? 'PR bound to this workspace.');
      setPrInput('');
    };

    const prUrl = cprPrWebUrl(binding);
    const compareUrl = cprBuildCompareUrl(workspace?.worktree?.upstream_url, workspace?.worktree?.branch);
    const maxRounds = binding?.auto_policy?.max_auto_rounds ?? binding?.max_auto_rounds ?? 3;
    const usedRounds = binding?.auto_rounds_used ?? 0;
    const exhausted = usedRounds >= maxRounds;

    return h('div', { className: 'as-note', style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'cockpit-pr-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, t.cockpitPrDrawerTitle ?? 'Pull Request & CI Reactions'),
        binding && prUrl ? h('a', {
          href: prUrl, target: '_blank', rel: 'noopener noreferrer', className: 'as-chip as-mono', 'data-testid': 'cockpit-pr-link',
        }, `PR #${binding.pr_number} ↗`) : null,
        h(Button, { label: loading ? (t.loading ?? '…') : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: loading || Boolean(busy), onClick: loadPr, testId: 'cockpit-pr-refresh' }),
        h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'cockpit-pr-close' })),

      error ? h(Problem, { t, error, testId: 'cockpit-pr-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'cockpit-pr-feedback' }, feedback) : null,

      !binding
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { className: 'as-muted' }, t.cockpitPrUnboundHint ?? 'Bind an open GitHub PR or GitLab MR to track CI checks, review comments, and trigger 1-click fixes.'),
            h('form', { className: 'as-row', style: { flexWrap: 'nowrap' }, onSubmit: submitBind },
              h('input', {
                className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px' },
                value: prInput, disabled: Boolean(busy),
                placeholder: t.cockpitPrBindPlaceholder ?? 'PR URL or #number (leave blank to auto-detect)…',
                onChange: e => setPrInput(e.target.value), 'data-testid': 'cockpit-pr-input',
              }),
              h(Button, {
                label: busy === 'bind' ? (t.loading ?? '…') : (t.cockpitPrBindBtn ?? 'Bind PR'),
                small: true, variant: 'primary', submit: true, disabled: Boolean(busy), testId: 'cockpit-pr-bind',
              }),
              compareUrl ? h('a', {
                href: compareUrl, target: '_blank', rel: 'noopener noreferrer', className: 'as-btn as-btn-small',
              }, `${t.cockpitPrCreateLink ?? 'Create PR'} ↗`) : null))
        : h(React.Fragment, null,
            h('div', { className: 'as-chips' },
              h('span', { className: 'as-chip as-mono' }, `${binding.repo} · ${binding.branch}`),
              h('span', { className: 'as-chip', 'data-tone': binding.state === 'ready_to_merge' ? 'ok' : (binding.state === 'awaiting_human' ? 'bad' : 'warn') }, binding.state),
              h('span', { className: 'as-chip', 'data-tone': cprToneForCi(binding.ci_state), 'data-testid': 'cockpit-pr-ci' }, `CI: ${binding.ci_state ?? 'unknown'}`),
              binding.review_state && binding.review_state !== 'none'
                ? h('span', { className: 'as-chip', 'data-tone': binding.review_state === 'approved' ? 'ok' : 'warn' }, `Review: ${binding.review_state}`) : null,
              h('span', { className: 'as-chip as-mono' }, `Auto ${usedRounds}/${maxRounds}`)),

            h('div', { className: 'as-actions' },
              h(Button, {
                label: `🔧 ${t.cockpitPrFixBtn ?? 'Fix CI / Reviews'}`, small: true, variant: 'primary', disabled: Boolean(busy),
                onClick: () => runAction('fix', 'pr.trigger_fix', { binding_id: binding.binding_id }, t.cockpitPrFixQueued ?? 'Fix reaction triggered.'),
                testId: 'cockpit-pr-fix',
              }),
              h(Button, {
                label: `⟳ ${t.cockpitPrSyncBtn ?? 'Sync CI'}`, small: true, disabled: Boolean(busy),
                onClick: () => runAction('sync', 'pr.sync_now', { binding_id: binding.binding_id }, t.cockpitPrSynced ?? 'PR/CI status synced.'),
                testId: 'cockpit-pr-sync',
              }),
              binding.state === 'paused'
                ? h(Button, { label: `▶ ${t.autopilotResume ?? 'Resume'}`, small: true, disabled: Boolean(busy), onClick: () => runAction('resume', 'pr.resume', { binding_id: binding.binding_id }), testId: 'cockpit-pr-resume' })
                : h(Button, { label: `⏸ ${t.autopilotPause ?? 'Pause'}`, small: true, disabled: Boolean(busy), onClick: () => runAction('pause', 'pr.pause', { binding_id: binding.binding_id }), testId: 'cockpit-pr-pause' }),
              exhausted ? h(Button, { label: `↻ ${t.cockpitPrResetBudget ?? 'Reset rounds'}`, small: true, disabled: Boolean(busy), onClick: () => runAction('reset', 'pr.reset_budget', { binding_id: binding.binding_id }) }) : null,
              !confirmUnbind
                ? h(Button, { label: t.cockpitPrUnbindBtn ?? 'Unbind', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy), onClick: () => setConfirmUnbind(true), testId: 'cockpit-pr-unbind' })
                : h(React.Fragment, null,
                    h(Button, { label: t.cockpitPrUnbindConfirm ?? 'Unbind PR?', small: true, danger: true, disabled: Boolean(busy), onClick: () => { setConfirmUnbind(false); void runAction('unbind', 'pr.unbind', { binding_id: binding.binding_id }, t.cockpitPrUnboundDone ?? 'PR unbound.'); }, testId: 'cockpit-pr-unbind-confirm' }),
                    h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmUnbind(false) }))),

            events.length > 0 ? h('div', { className: 'as-scroll', style: { maxHeight: '160px' }, 'data-testid': 'cockpit-pr-events' },
              ...events.map(ev => h('div', { key: ev.event_id ?? `${ev.event_kind}-${ev.source_id}`, className: 'as-list-row', style: { fontSize: '12px' } },
                h('span', { className: 'as-chip', 'data-tone': ev.disposition === 'dispatched' ? 'ok' : (ev.disposition === 'held_for_human' || ev.disposition === 'failed' ? 'bad' : undefined), style: { fontSize: '10.5px', padding: '0 6px' } }, ev.disposition),
                h('strong', { className: 'as-mono' }, ev.event_kind),
                ev.actor_login ? h('span', { className: 'as-muted' }, `@${ev.actor_login}`) : null,
                h('span', { className: 'as-name as-muted' }, ev.summary?.title || ev.summary?.check_name || ev.summary?.preview || ev.source_id))))
              : h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.cockpitPrNoEvents ?? 'No CI or review events recorded yet.')));
  };
}
