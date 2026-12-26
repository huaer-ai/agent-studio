// v2.1 GitHub / GitLab Issues Browser, Manual/Auto Issue Linking & 1-Click Issue-to-Worktree Drawer.
// Mounted as a sub-tab inside CockpitPrDrawer so the 8 top-level Workbench tabs stay 100% unclipped.
// Inlined into workspaces-tab.mjs via assets.mjs (`cid` / `CID_` prefix).
import { cdrDeliverPrompt, cdrFormatIssuePrompt } from './cockpit-diff-review.mjs';

function cidRelTime(iso, t) {
  const ts = iso ? Date.parse(iso) : 0;
  if (!ts || !Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return t?.relTimeSec ? t.relTimeSec(sec) : `${sec}s`;
  if (sec < 3600) { const m = Math.floor(sec / 60); return t?.relTimeMin ? t.relTimeMin(m) : `${m}m`; }
  if (sec < 86400) { const hr = Math.floor(sec / 3600); return t?.relTimeHour ? t.relTimeHour(hr) : `${hr}h`; }
  const d = Math.floor(sec / 86400);
  return t?.relTimeDay ? t.relTimeDay(d) : `${d}d`;
}

export function createCockpitIssuesDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitIssuesDrawer({ t, workspace, refreshTick = 0, onSendPrompt, onSpawnedSession, onChanged }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [stateFilter, setStateFilter] = useState('open');
    const [query, setQuery] = useState('');
    const [expandedNum, setExpandedNum] = useState(null);
    const [manualNum, setManualNum] = useState('');
    const [manualTitle, setManualTitle] = useState('');
    const [busy, setBusy] = useState(null);
    const [createdResult, setCreatedResult] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const loadSeqRef = useRef(0);

    const loadIssues = async (nextState = stateFilter, nextQuery = query) => {
      if (!workspace?.workspace_id) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('issues.list', {
          workspace_id: workspace.workspace_id,
          state: nextState,
          ...(nextQuery.trim() ? { query: nextQuery.trim() } : {}),
          limit: 25,
        });
        if (aliveRef.current && loadSeqRef.current === seq) setData(res ?? null);
      } catch (err) {
        if (aliveRef.current && loadSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setData(null);
      setExpandedNum(null);
      setCreatedResult(null);
      setFeedback(null);
      void loadIssues(stateFilter, query);
      return () => { aliveRef.current = false; loadSeqRef.current += 1; };
    }, [workspace?.workspace_id]);
    useEffect(() => { if (refreshTick) void loadIssues(stateFilter, query); }, [refreshTick]);

    const toggleLink = async issue => {
      if (busy || !workspace?.workspace_id) return;
      const isLinked = data?.linked_issue?.number === issue.number;
      setBusy(`link:${issue.number}`);
      setError(null);
      setFeedback(null);
      try {
        const res = await call('issues.link', isLinked
          ? { workspace_id: workspace.workspace_id, unlink: true }
          : {
              workspace_id: workspace.workspace_id,
              issue_number: issue.number,
              title: issue.title,
              ...(issue.url ? { url: issue.url } : {}),
              ...(issue.provider ? { provider: issue.provider } : {}),
              ...(issue.repo ? { repo: issue.repo } : {}),
              ...(Array.isArray(issue.labels) ? { labels: issue.labels } : {}),
            });
        if (!aliveRef.current) return;
        setData(prev => (prev ? { ...prev, linked_issue: res?.linked_issue ?? null } : prev));
        setFeedback(isLinked
          ? (t.issuesUnlinkedDone ?? 'Issue unlinked from this workspace.')
          : (t.issuesLinkedDone ? t.issuesLinkedDone(issue.number) : `Linked Issue #${issue.number} — PR draft will auto-append Closes #${issue.number}.`));
        await onChanged?.();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitManualLink = async ev => {
      ev?.preventDefault?.();
      const num = Number(manualNum.replace(/^#/, '').trim());
      if (!Number.isInteger(num) || num <= 0 || busy) return;
      setBusy('manual-link');
      setError(null);
      setFeedback(null);
      try {
        const res = await call('issues.link', {
          workspace_id: workspace.workspace_id,
          issue_number: num,
          ...(manualTitle.trim() ? { title: manualTitle.trim() } : {}),
        });
        if (!aliveRef.current) return;
        setManualNum('');
        setManualTitle('');
        setData(prev => ({ ...(prev ?? {}), linked_issue: res?.linked_issue ?? null }));
        setFeedback(t.issuesLinkedDone ? t.issuesLinkedDone(num) : `Linked Issue #${num} — PR draft will auto-append Closes #${num}.`);
        await onChanged?.();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const startWorktreeForIssue = async issue => {
      if (busy || !workspace?.workspace_id) return;
      setBusy(`wt:${issue.number}`);
      setError(null);
      setFeedback(null);
      setCreatedResult(null);
      try {
        const res = await call('issues.start_worktree', {
          workspace_id: workspace.workspace_id,
          issue_number: issue.number,
          issue,
        });
        if (!aliveRef.current) return;
        setCreatedResult(res);
        const hooks = Array.isArray(res?.setup_runs) ? res.setup_runs.length : 0;
        const baseMsg = t.issuesWorktreeCreated
          ? t.issuesWorktreeCreated(issue.number, res?.branch ?? '')
          : `Worktree created on ${res?.branch ?? ''} for Issue #${issue.number} (context pre-injected).`;
        setFeedback(hooks > 0 && t.worktreeSetupHooksRunning ? `${baseMsg} ${t.worktreeSetupHooksRunning(hooks)}.` : baseMsg);
        await onChanged?.();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const sendIssueToAgent = async issue => {
      if (busy) return;
      setBusy(`send:${issue.number}`);
      setError(null);
      setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, cdrFormatIssuePrompt(issue), t);
        if (aliveRef.current && out?.message) setFeedback(out.message);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const issues = Array.isArray(data?.issues) ? data.issues : [];
    const linked = data?.linked_issue ?? null;
    const noRemote = data?.remote_error === 'no-forge-remote';

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'cockpit-issues-drawer' },
      linked ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 8px' }, 'data-testid': 'cockpit-linked-issue-banner' },
        h('span', { className: 'as-mono', style: { fontWeight: 600, flex: 'none' } }, `🔗 #${linked.number}`),
        h('span', { className: 'as-name', title: linked.title }, linked.title),
        h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', flex: 'none' } }, `Closes #${linked.number}`),
        h(Button, {
          label: t.issuesUnlinkBtn ?? 'Unlink', small: true, variant: 'ghost', disabled: Boolean(busy),
          onClick: () => void toggleLink(linked), testId: 'cockpit-issue-unlink',
        })) : null,

      error ? h(Problem, { t, error, testId: 'cockpit-issues-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'cockpit-issues-feedback' },
        h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
          h('span', { className: 'as-grow' }, feedback),
          createdResult?.workspace && onSpawnedSession ? h(Button, {
            label: `${t.openSession ?? 'Open session'} →`, small: true, variant: 'primary',
            onClick: () => onSpawnedSession(createdResult.workspace), testId: 'cockpit-issue-open-worktree',
          }) : null,
          h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setFeedback(null), testId: 'cockpit-issues-feedback-dismiss' }))) : null,

      !noRemote ? h('form', {
        className: 'as-row', style: { flexWrap: 'nowrap', gap: '6px' },
        onSubmit: e => { e.preventDefault(); void loadIssues(stateFilter, query); },
      },
        h('input', {
          className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
          value: query, placeholder: t.issuesSearchPlaceholder ?? 'Search #number, title, or label…',
          onChange: e => setQuery(e.target.value), 'data-testid': 'cockpit-issues-search',
        }),
        h('select', {
          className: 'as-input', style: { width: 'auto', flex: 'none', padding: '4px 6px', fontSize: '12px' },
          value: stateFilter,
          onChange: e => { const s = e.target.value; setStateFilter(s); void loadIssues(s, query); },
          'data-testid': 'cockpit-issues-state',
        },
          h('option', { value: 'open' }, t.issuesStateOpen ?? 'Open'),
          h('option', { value: 'closed' }, t.issuesStateClosed ?? 'Closed'),
          h('option', { value: 'all' }, t.issuesStateAll ?? 'All')),
        h(Button, { label: loading ? '…' : '↻', small: true, variant: 'ghost', submit: true, disabled: loading, title: t.refresh ?? 'Refresh', ariaLabel: t.refresh ?? 'Refresh', testId: 'cockpit-issues-refresh' })) : null,

      data?.repo ? h('div', { className: 'as-row', style: { fontSize: '11.5px', gap: '6px' } },
        h('span', { className: 'as-chip as-mono' }, `${data.provider}: ${data.repo}`),
        !data.token_configured ? h('span', { className: 'as-muted' }, t.issuesPublicModeHint ?? 'Public read mode (set AGENT_STUDIO_GIT_TOKEN for private repos)') : null) : null,

      noRemote ? h('div', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'cockpit-issues-no-remote' },
        h('div', { className: 'as-muted', style: { fontSize: '12px' } },
          t.issuesNoRemoteHint ?? 'No GitHub/GitLab origin remote detected on this workspace. You can still link an Issue # below so PR drafts auto-append Closes #N.'),
        h('form', { className: 'as-row', style: { flexWrap: 'nowrap', gap: '6px' }, onSubmit: submitManualLink },
          h('input', {
            className: 'as-input as-mono', style: { width: '84px', flex: 'none', padding: '4px 8px', fontSize: '12px' },
            value: manualNum, placeholder: '#42', onChange: e => setManualNum(e.target.value), 'data-testid': 'cockpit-issue-manual-num',
          }),
          h('input', {
            className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
            value: manualTitle, placeholder: t.issuesManualTitlePlaceholder ?? 'Optional issue title…',
            onChange: e => setManualTitle(e.target.value), 'data-testid': 'cockpit-issue-manual-title',
          }),
          h(Button, {
            label: busy === 'manual-link' ? '…' : `🔗 ${t.issuesLinkBtn ?? 'Link'}`, small: true, variant: 'primary',
            submit: true, disabled: Boolean(busy) || !/^#?[1-9]\d*$/.test(manualNum.trim()), testId: 'cockpit-issue-manual-submit',
          })))
        : loading && issues.length === 0 ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : issues.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'cockpit-issues-empty' }, t.issuesEmpty ?? 'No matching issues found.')
        : h('div', { className: 'as-scroll', style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '340px' } },
            ...issues.map(it => {
              const isLinked = linked?.number === it.number;
              const expanded = expandedNum === it.number;
              return h('div', { key: it.number, className: 'as-issue-card', 'data-linked': String(isLinked), 'data-testid': `cockpit-issue-${it.number}` },
                h('div', { className: 'as-row', style: { gap: '6px', alignItems: 'flex-start' } },
                  h('span', { className: 'as-dot', 'data-tone': it.state === 'open' ? 'ok' : undefined, style: { marginTop: '5px' } }),
                  h('div', { className: 'as-grow', style: { minWidth: 0 } },
                    h('div', { className: 'as-row', style: { gap: '5px', flexWrap: 'wrap' } },
                      h('strong', { className: 'as-mono', style: { fontSize: '12px' } }, `#${it.number}`),
                      h('button', {
                        type: 'button', className: 'as-cockpit-link',
                        style: { textAlign: 'left', color: 'inherit', fontWeight: 550, padding: '0 2px', whiteSpace: 'normal' },
                        onClick: () => setExpandedNum(expanded ? null : it.number),
                      }, it.title),
                      (/^https?:\/\//i.test(String(it.url ?? '').trim())) ? h('a', { href: String(it.url).trim(), target: '_blank', rel: 'noopener noreferrer', className: 'as-muted', style: { fontSize: '11px' } }, '↗') : null),
                    h('div', { className: 'as-chips', style: { marginTop: '3px' } },
                      ...(it.labels ?? []).slice(0, 4).map(l => h('span', { key: l, className: 'as-chip', style: { fontSize: '10px', padding: '0 6px' } }, l)),
                      it.author ? h('span', { className: 'as-muted', style: { fontSize: '11px' } }, `@${it.author}`) : null,
                      it.updated_at ? h('span', { className: 'as-muted as-mono', style: { fontSize: '10.5px' }, 'data-testid': `issue-reltime-${it.number}` }, cidRelTime(it.updated_at, t)) : null))),
                expanded && (it.body || it.body_excerpt)
                  ? h('div', { className: 'as-ri-prose', style: { fontSize: '11.5px', maxHeight: '110px', overflow: 'auto' } }, it.body || it.body_excerpt)
                  : null,
                h('div', { className: 'as-actions' },
                  h(Button, {
                    label: busy === `wt:${it.number}` ? (t.loading ?? '…') : `🌿 ${t.issuesStartWorktreeBtn ?? 'Start Worktree'}`,
                    small: true, variant: 'primary', disabled: Boolean(busy),
                    onClick: () => void startWorktreeForIssue(it), testId: `issue-start-worktree-${it.number}`,
                  }),
                  h(Button, {
                    label: busy === `send:${it.number}` ? (t.loading ?? '…') : `✨ ${t.issuesSendAgentBtn ?? 'Send to Agent'}`,
                    small: true, disabled: Boolean(busy),
                    onClick: () => void sendIssueToAgent(it), testId: `issue-send-agent-${it.number}`,
                  }),
                  h(Button, {
                    label: isLinked ? `✓ ${t.issuesLinkedBadge ?? 'Linked'}` : `🔗 ${t.issuesLinkBtn ?? 'Link'}`,
                    small: true, variant: 'ghost', disabled: Boolean(busy),
                    onClick: () => void toggleLink(it), testId: `issue-link-${it.number}`,
                  })));
            })));
  };
}
