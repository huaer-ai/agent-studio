// v1.7 Interactive In-Session PR / CI & Review Reactions Drawer (+ v2.1 Issues Browser sub-tab).
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cpr` / `CPR_`.
import { createCockpitIssuesDrawer } from './cockpit-issues-drawer.mjs';
import { createPrThreadsPanel } from './cockpit-pr-threads.mjs';
import { createPrReviewGuidePanel } from './pr-review-guide-panel.mjs';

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
  if (ci === 'passed' || ci === 'passing' || ci === 'success') return 'ok';
  if (ci === 'failed' || ci === 'failing' || ci === 'failure' || ci === 'error') return 'bad';
  if (ci === 'pending' || ci === 'running') return 'warn';
  return undefined;
}

function cprSafeHref(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return /^https?:\/\//i.test(s) ? s : null;
}

export function createCockpitPrDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const CockpitIssuesDrawer = createCockpitIssuesDrawer({ React, call, Button, Problem });
  const PrThreadsPanel = createPrThreadsPanel({ React, call, Button, Problem });
  const PrReviewGuidePanel = createPrReviewGuidePanel({ React, call, Button, Problem });

  return function CockpitPrDrawer({ t, workspace, initialBinding = null, initialSubTab = 'pr', refreshTick = 0, onSendPrompt, onSpawnedSession, onChanged, onClose }) {
    const [subTab, setSubTab] = useState(initialSubTab === 'issues' ? 'issues' : (initialSubTab === 'guide' ? 'guide' : 'pr'));
    const [binding, setBinding] = useState(initialBinding);
    const [events, setEvents] = useState([]);
    const [loading, setLoading] = useState(true);
    const [prInput, setPrInput] = useState('');
    const [busy, setBusy] = useState(null);
    const [confirmUnbind, setConfirmUnbind] = useState(false);
    const [confirmMerge, setConfirmMerge] = useState(false);
    const [mergeMethod, setMergeMethod] = useState('squash');
    const [ciLogs, setCiLogs] = useState(null);
    const [threadsOpen, setThreadsOpen] = useState(false);
    const [createOpen, setCreateOpen] = useState(false);
    const [draftTitle, setDraftTitle] = useState('');
    const [draftBase, setDraftBase] = useState('');
    const [draftBody, setDraftBody] = useState('');
    const [draftPr, setDraftPr] = useState(false);
    const [draftMeta, setDraftMeta] = useState(null);
    const [fallbackUrl, setFallbackUrl] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const prSeqRef = useRef(0);

    const loadPr = async () => {
      if (!workspace?.workspace_id) return;
      const seq = ++prSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const list = await call('pr.list', { workspace_id: workspace.workspace_id });
        if (!aliveRef.current || prSeqRef.current !== seq) return;
        const active = Array.isArray(list) ? (list[0] ?? null) : null;
        setBinding(active);
        if (active?.binding_id) {
          const evs = await call('pr.events', { binding_id: active.binding_id, limit: 15 });
          if (aliveRef.current && prSeqRef.current === seq) setEvents(Array.isArray(evs) ? evs : []);
        } else {
          setEvents([]);
        }
      } catch (err) {
        if (aliveRef.current && prSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && prSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setBinding(null);
      setEvents([]);
      setCreateOpen(false);
      setCiLogs(null);
      setThreadsOpen(false);
      setConfirmMerge(false);
      setConfirmUnbind(false);
      setFeedback(null);
      setFallbackUrl(null);
      setDraftMeta(null);
      void loadPr();
      return () => { aliveRef.current = false; prSeqRef.current += 1; };
    }, [workspace?.workspace_id]);
    useEffect(() => { if (refreshTick) void loadPr(); }, [refreshTick]);

    const runAction = async (key, method, payload, okMsg) => {
      if (busy) return false;
      setBusy(key);
      setError(null);
      setFeedback(null);
      try {
        await call(method, payload);
        if (!aliveRef.current) return true;
        if (okMsg) setFeedback(okMsg);
        await loadPr();
        await onChanged?.();
        return true;
      } catch (err) {
        if (aliveRef.current) setError(err);
        return false;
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
      const ok = await runAction('bind', 'pr.bind', payload, t.cockpitPrBoundDone ?? 'PR bound to this workspace.');
      if (ok && aliveRef.current) setPrInput('');
    };

    const loadDraft = async () => {
      if (busy || !workspace?.workspace_id) return;
      setBusy('draft'); setError(null); setFallbackUrl(null);
      try {
        const res = await call('pr.draft', { workspace_id: workspace.workspace_id });
        if (!aliveRef.current) return;
        setCreateOpen(true);
        setDraftMeta(res && typeof res === 'object' ? { branch: res.branch || '', hasRemote: !('repo' in res) || Boolean(res.repo || res.compare_url) } : null);
        if (res?.title) setDraftTitle(res.title);
        if (res?.base) setDraftBase(res.base);
        if (res?.body) setDraftBody(res.body);
        if (res?.compare_url) setFallbackUrl(res.compare_url);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitCreatePr = async ev => {
      ev?.preventDefault?.();
      if (busy || !draftTitle.trim()) return;
      setBusy('create'); setError(null); setFeedback(null); setFallbackUrl(null);
      try {
        const res = await call('pr.create', {
          workspace_id: workspace.workspace_id,
          title: draftTitle.trim(),
          ...(draftBase.trim() ? { base: draftBase.trim() } : {}),
          body: draftBody,
          draft: draftPr,
          push: true,
        });
        if (!aliveRef.current) return;
        if (res?.created) {
          setCreateOpen(false); setDraftTitle(''); setDraftBody('');
          setFeedback(t.cockpitPrCreatedDone ? t.cockpitPrCreatedDone(res.pr_number) : `PR #${res.pr_number} created and bound.`);
          await loadPr();
          await onChanged?.();
        } else if (res?.needs_token) {
          if (res.compare_url) setFallbackUrl(res.compare_url);
          setFeedback(t.cockpitPrTokenFallback ?? 'Branch pushed. Configure AGENT_STUDIO_GIT_TOKEN to create PRs via API, or open the pre-filled link below.');
        }
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const loadCiLogs = async () => {
      if (busy || !binding?.binding_id) return;
      setBusy('logs'); setError(null);
      try {
        const res = await call('pr.ci_logs', { binding_id: binding.binding_id });
        if (aliveRef.current) setCiLogs(res);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitMerge = async () => {
      if (busy || !binding?.binding_id || !binding?.last_head_sha) return;
      setConfirmMerge(false);
      await runAction('merge', 'pr.merge', {
        binding_id: binding.binding_id,
        expected_head_sha: binding.last_head_sha,
        method: mergeMethod,
        confirm: true,
      }, t.cockpitPrMergedDone ?? 'Pull request merged.');
    };

    const prUrl = cprPrWebUrl(binding);
    const compareUrl = cprBuildCompareUrl(workspace?.worktree?.upstream_url, workspace?.worktree?.branch);
    const maxRounds = binding?.auto_policy?.max_auto_rounds ?? binding?.max_auto_rounds ?? 3;
    const usedRounds = binding?.auto_rounds_used ?? 0;
    const exhausted = usedRounds >= maxRounds;
    const draftSameBranch = Boolean(draftMeta?.branch && draftBase.trim() && draftMeta.branch === draftBase.trim());
    const draftNoRemote = draftMeta?.hasRemote === false;
    const draftWarn = draftNoRemote
      ? (t.cockpitPrNoRemoteWarn ?? 'No GitHub/GitLab origin remote detected. Add a remote before pushing or creating a PR.')
      : draftSameBranch
        ? (typeof t.cockpitPrSameBranchWarn === 'function' ? t.cockpitPrSameBranchWarn(draftMeta.branch) : `Currently on base branch "${draftMeta.branch}". Switch to a feature branch before creating a PR.`)
        : null;

    return h('div', { className: 'as-note', style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'cockpit-pr-drawer' },
      h('div', { className: 'as-head' },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.cockpitPrDrawerTitle ?? 'PR and Issues' },
          h(Button, {
            label: binding ? `#${binding.pr_number}` : `${t.cockpitPrSubTabPr ?? 'Pull Request'}`,
            small: true, pressed: subTab === 'pr', onClick: () => setSubTab('pr'), testId: 'cockpit-pr-subtab-pr',
          }),
          h(Button, {
            label: `${t.cockpitPrSubTabGuide ?? 'Review Guide'}`,
            small: true, pressed: subTab === 'guide', onClick: () => setSubTab('guide'), testId: 'cockpit-pr-subtab-guide',
          }),
          h(Button, {
            label: `${t.cockpitPrSubTabIssues ?? 'Issues'}`,
            small: true, pressed: subTab === 'issues', onClick: () => setSubTab('issues'), testId: 'cockpit-pr-subtab-issues',
          })),
        h('span', { className: 'as-grow' }),
        subTab === 'pr' && binding && cprSafeHref(prUrl) ? h('a', {
          href: cprSafeHref(prUrl), target: '_blank', rel: 'noopener noreferrer', className: 'as-chip as-mono', 'data-testid': 'cockpit-pr-link',
        }, `PR #${binding.pr_number} ↗`) : null,
        subTab === 'pr' ? h(Button, { label: loading ? (t.loading ?? '…') : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: loading || Boolean(busy), onClick: loadPr, testId: 'cockpit-pr-refresh' }) : null,
        h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'cockpit-pr-close' })),

      subTab === 'issues'
        ? h(CockpitIssuesDrawer, { t, workspace, refreshTick, onSendPrompt, onSpawnedSession, onChanged })
        : subTab === 'guide'
          ? h(PrReviewGuidePanel, { t, workspace, base: draftBase || '', onSendPrompt })
          : h(React.Fragment, null,
      error ? h(Problem, { t, error, testId: 'cockpit-pr-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'cockpit-pr-feedback' },
        h('span', { className: 'as-grow' }, feedback),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setFeedback(null), testId: 'cockpit-pr-feedback-dismiss' })) : null,

      !binding
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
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
              })),
            h('div', { className: 'as-actions' },
              h(Button, {
                label: busy === 'draft' ? (t.loading ?? '…') : `${t.cockpitPrDraftBtn ?? 'Draft & Create PR'}`,
                small: true, disabled: Boolean(busy), onClick: () => void loadDraft(), testId: 'cockpit-pr-draft',
              }),
              cprSafeHref(fallbackUrl || compareUrl) ? h('a', {
                href: cprSafeHref(fallbackUrl || compareUrl), target: '_blank', rel: 'noopener noreferrer',
                className: 'as-btn as-btn-small as-btn-ghost', 'data-testid': 'cockpit-pr-fallback-link',
              }, `${t.cockpitPrCreateLink ?? 'Open in Browser'} ↗`) : null),
            createOpen ? h('form', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, onSubmit: submitCreatePr, 'data-testid': 'cockpit-pr-create-form' },
              draftWarn ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { fontSize: '11.5px' }, 'data-testid': 'cockpit-pr-draft-warn' }, draftWarn) : null,
              h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' } },
                h('input', {
                  className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
                  value: draftTitle, placeholder: t.cockpitPrTitlePlaceholder ?? 'PR title…',
                  onChange: e => setDraftTitle(e.target.value), 'data-testid': 'cockpit-pr-title-input',
                }),
                h('input', {
                  className: 'as-input as-mono', style: { width: '110px', flex: 'none', padding: '4px 8px', fontSize: '12px' },
                  value: draftBase, placeholder: 'main',
                  onChange: e => setDraftBase(e.target.value), 'data-testid': 'cockpit-pr-base-input',
                })),
              h('textarea', {
                className: 'as-input as-mono', rows: 4, style: { padding: '6px 8px', fontSize: '11.5px', resize: 'vertical' },
                value: draftBody, placeholder: t.cockpitPrBodyPlaceholder ?? 'Summary of changes…',
                onChange: e => setDraftBody(e.target.value), 'data-testid': 'cockpit-pr-body-input',
              }),
              h('div', { className: 'as-actions' },
                h('label', { className: 'as-row', style: { gap: '4px', fontSize: '11.5px', cursor: 'pointer', flex: 'none' } },
                  h('input', { type: 'checkbox', checked: draftPr, onChange: e => setDraftPr(e.target.checked), 'data-testid': 'cockpit-pr-draft-checkbox' }),
                  h('span', null, t.cockpitPrDraftOnly ?? 'Draft PR')),
                h(Button, {
                  label: busy === 'create' ? (t.loading ?? '…') : (t.cockpitPrCreateSubmit ?? 'Push & Create PR'),
                  small: true, variant: 'primary', submit: true, disabled: Boolean(busy) || !draftTitle.trim() || Boolean(draftWarn),
                  testId: 'cockpit-pr-create',
                }),
                h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setCreateOpen(false) }))) : null)
        : h(React.Fragment, null,
            h('div', { className: 'as-chips' },
              h('span', { className: 'as-chip as-mono' }, `${binding.repo} · ${binding.branch}`),
              h('span', { className: 'as-chip', 'data-tone': binding.state === 'ready_to_merge' ? 'ok' : (binding.state === 'awaiting_human' ? 'bad' : 'warn') }, t.cockpitPrStates?.[binding.state] ?? binding.state),
              h('span', { className: 'as-chip', 'data-tone': cprToneForCi(binding.ci_state), 'data-testid': 'cockpit-pr-ci' }, `CI: ${t.cockpitPrCiStates?.[binding.ci_state] ?? binding.ci_state ?? (t.state?.unknown ?? 'Unknown')}`),
              binding.review_state && binding.review_state !== 'none'
                ? h('span', { className: 'as-chip', 'data-tone': binding.review_state === 'approved' ? 'ok' : 'warn', 'data-testid': 'cockpit-pr-review-state' }, `${t.prReviewPrefix ?? 'Review'}: ${t.prReviewStates?.[binding.review_state] ?? binding.review_state}`) : null,
              h('span', { className: 'as-chip as-mono', 'data-testid': 'cockpit-pr-auto-rounds' }, t.prAutoRounds ? t.prAutoRounds(usedRounds, maxRounds) : `Auto ${usedRounds}/${maxRounds}`)),

            h('div', { className: 'as-actions' },
              h(Button, {
                label: `${t.cockpitPrFixBtn ?? 'Fix CI / Reviews'}`, small: true, variant: 'primary', disabled: Boolean(busy),
                onClick: () => runAction('fix', 'pr.trigger_fix', { binding_id: binding.binding_id }, t.cockpitPrFixQueued ?? 'Fix reaction triggered.'),
                testId: 'cockpit-pr-fix',
              }),
              h(Button, {
                label: busy === 'logs' ? (t.loading ?? '…') : `${t.cockpitPrLogsBtn ?? 'CI Logs'}`, small: true, disabled: Boolean(busy),
                onClick: () => void loadCiLogs(), testId: 'cockpit-pr-ci-logs',
              }),
              h(Button, {
                label: `${t.prThreadsTitle ?? 'Review Threads'}`, small: true, pressed: threadsOpen, disabled: Boolean(busy),
                onClick: () => setThreadsOpen(v => !v), testId: 'cockpit-pr-threads-toggle',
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
              binding.last_head_sha && !confirmMerge
                ? h(Button, { label: `${t.cockpitPrMergeBtn ?? 'Merge'}`, small: true, disabled: Boolean(busy), onClick: () => setConfirmMerge(true), testId: 'cockpit-pr-merge' })
                : null,
              confirmMerge ? h(React.Fragment, null,
                h('select', {
                  className: 'as-input', style: { width: 'auto', padding: '2px 6px', fontSize: '11.5px' },
                  value: mergeMethod, onChange: e => setMergeMethod(e.target.value), 'data-testid': 'cockpit-pr-merge-method',
                },
                  h('option', { value: 'squash' }, t.prMergeMethods?.squash ?? 'Squash'),
                  h('option', { value: 'merge' }, t.prMergeMethods?.merge ?? 'Merge'),
                  h('option', { value: 'rebase' }, t.prMergeMethods?.rebase ?? 'Rebase')),
                h(Button, { label: t.cockpitPrMergeConfirm ?? 'Confirm Merge?', small: true, variant: 'primary', disabled: Boolean(busy), onClick: () => void submitMerge(), testId: 'cockpit-pr-merge-confirm' }),
                h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmMerge(false) })) : null,
              !confirmUnbind
                ? h(Button, { label: t.cockpitPrUnbindBtn ?? 'Unbind', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy), onClick: () => setConfirmUnbind(true), testId: 'cockpit-pr-unbind' })
                : h(React.Fragment, null,
                    h(Button, { label: t.cockpitPrUnbindConfirm ?? 'Unbind PR?', small: true, danger: true, disabled: Boolean(busy), onClick: () => { setConfirmUnbind(false); void runAction('unbind', 'pr.unbind', { binding_id: binding.binding_id }, t.cockpitPrUnboundDone ?? 'PR unbound.'); }, testId: 'cockpit-pr-unbind-confirm' }),
                    h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmUnbind(false) }))),

            threadsOpen ? h(PrThreadsPanel, {
              t, binding, onSendPrompt, onFeedback: setFeedback, onClose: () => setThreadsOpen(false),
            }) : null,

            ciLogs ? h('div', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'cockpit-pr-logs-panel' },
              h('div', { className: 'as-row', style: { justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: '12px' } }, `${t.cockpitPrLogsBtn ?? 'CI Logs'} · ${t.cockpitPrCiStates?.[ciLogs.ci_state] ?? ciLogs.ci_state ?? (t.state?.unknown ?? 'Unknown')}`),
                h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Close', ariaLabel: t.close ?? 'Close', onClick: () => setCiLogs(null) })),
              ciLogs.failed_checks?.length > 0
                ? ciLogs.failed_checks.map(chk => h('details', { key: chk.source_id, open: true, className: 'as-ri-tool', 'data-tone': 'bad' },
                    h('summary', { className: 'as-ri-tool-head' },
                      h('span', { className: 'as-ri-tool-badge', 'data-tone': 'bad' }, '✕'),
                      h('strong', { className: 'as-mono' }, chk.name),
                      h('span', { className: 'as-muted as-grow' }, chk.conclusion),
                      onSendPrompt ? h(Button, {
                        label: `${t.cockpitPrFixCheckBtn ?? 'Fix'}`, small: true, variant: 'ghost',
                        testId: `cockpit-pr-fix-check-${chk.source_id}`,
                        onClick: async e => {
                          e.preventDefault(); e.stopPropagation();
                          const msg = `Please investigate and fix failing CI check "${chk.name}" (${chk.conclusion || 'failure'}) on PR #${binding.pr_number}:\n${chk.summary ? `${chk.summary}\n` : ''}${chk.log_tail ? `\n\`\`\`\n${chk.log_tail}\n\`\`\`` : ''}`;
                          try {
                            const res = await onSendPrompt(msg, 'queue');
                            if (aliveRef.current && res?.ok !== false) setFeedback(typeof t.cockpitPrCiSent === 'function' ? t.cockpitPrCiSent(chk.name) : `Sent CI check "${chk.name}" to Agent.`);
                          } catch (err) { if (aliveRef.current) setError(err); }
                        },
                      }) : null),
                    chk.summary ? h('div', { className: 'as-muted', style: { padding: '2px 8px 4px', fontSize: '11.5px' } }, chk.summary) : null,
                    chk.log_tail ? h('pre', { className: 'as-ri-tool-out as-mono', 'data-testid': 'cockpit-pr-log-tail' }, chk.log_tail) : null))
                : h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.cockpitPrNoFailedChecks ?? 'No failing CI checks on current HEAD.')) : null,

            events.length > 0 ? h('div', { className: 'as-scroll', style: { maxHeight: '160px' }, 'data-testid': 'cockpit-pr-events' },
              ...events.map(ev => h('div', { key: ev.event_id ?? `${ev.event_kind}-${ev.source_id}`, className: 'as-list-row', style: { fontSize: '12px' } },
                h('span', { className: 'as-chip', 'data-tone': ev.disposition === 'dispatched' ? 'ok' : (ev.disposition === 'held_for_human' || ev.disposition === 'failed' ? 'bad' : undefined), style: { fontSize: '10.5px', padding: '0 6px' }, title: ev.disposition }, t.prEventDispositions?.[ev.disposition] ?? ev.disposition),
                h('strong', { title: ev.event_kind }, t.prEventKinds?.[ev.event_kind] ?? ev.event_kind),
                ev.actor_login ? h('span', { className: 'as-muted' }, `@${ev.actor_login}`) : null,
                h('span', { className: 'as-name as-muted' }, ev.summary?.title || ev.summary?.check_name || ev.summary?.preview || ev.source_id))))
              : h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.cockpitPrNoEvents ?? 'No CI or review events recorded yet.'))));
  };
}
