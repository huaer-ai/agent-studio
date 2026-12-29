// v2.8 Inline PR/MR Review Threads Panel (Read, Reply, Resolve/Reopen, 1-click Send to Agent).
// Inlined into workspaces-tab.mjs via assets.mjs (`cprt` / `CPRT_` prefix).

export function cprtFormatThreadsPrompt(threads, binding, { includeResolved = false } = {}) {
  const list = (Array.isArray(threads) ? threads : []).filter(th => includeResolved || !th.is_resolved);
  if (list.length === 0) return '';
  const head = list.length === 1
    ? `Please address this review thread on PR #${binding?.pr_number ?? ''}:`
    : `Please address the following ${list.length} unresolved review threads on PR #${binding?.pr_number ?? ''}:`;
  const lines = [head];
  for (const th of list.slice(0, 12)) {
    const loc = th.path ? `${th.path}${th.line ? `:L${th.line}` : ''}` : 'PR thread';
    lines.push('', `### \`${loc}\``);
    if (th.diff_hunk) lines.push('```diff', String(th.diff_hunk).slice(-800), '```');
    for (const c of (th.comments ?? []).slice(-3)) {
      lines.push(`- **@${c.author}**: ${String(c.body ?? '').trim().slice(0, 600)}`);
    }
  }
  return lines.join('\n');
}

export function createPrThreadsPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PrThreadsPanel({ t, binding, onSendPrompt, onFeedback, onClose }) {
    const [data, setData] = useState(null);
    const [includeResolved, setIncludeResolved] = useState(false);
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState('');
    const [replyDrafts, setReplyDrafts] = useState({});
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const loadSeqRef = useRef(0);

    const loadThreads = async (showResolved = includeResolved) => {
      if (!binding?.binding_id) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('pr.threads', { binding_id: binding.binding_id, include_resolved: showResolved });
        if (aliveRef.current && loadSeqRef.current === seq) setData(res ?? null);
      } catch (err) {
        if (aliveRef.current && loadSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setReplyDrafts({});
      void loadThreads(includeResolved);
      return () => { aliveRef.current = false; loadSeqRef.current += 1; };
    }, [binding?.binding_id, includeResolved]);

    const submitReply = async (ev, threadId) => {
      ev?.preventDefault?.();
      const body = String(replyDrafts[threadId] ?? '').trim();
      if (!body || busyId) return;
      setBusyId(`reply:${threadId}`);
      setError(null);
      try {
        await call('pr.thread.reply', { binding_id: binding.binding_id, thread_id: threadId, body });
        if (!aliveRef.current) return;
        setReplyDrafts(prev => ({ ...prev, [threadId]: '' }));
        onFeedback?.(t.prThreadReplied ?? 'Reply posted to review thread.');
        await loadThreads(includeResolved);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusyId('');
      }
    };

    const toggleResolve = async (threadId, nextResolved) => {
      if (busyId) return;
      setBusyId(`resolve:${threadId}`);
      setError(null);
      try {
        await call('pr.thread.resolve', { binding_id: binding.binding_id, thread_id: threadId, resolved: nextResolved });
        if (!aliveRef.current) return;
        onFeedback?.(nextResolved ? (t.prThreadResolved ?? 'Thread resolved.') : (t.prThreadReopened ?? 'Thread reopened.'));
        await loadThreads(includeResolved);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusyId('');
      }
    };

    const sendSingleThread = async th => {
      if (!onSendPrompt || !th) return;
      const prompt = cprtFormatThreadsPrompt([th], binding, { includeResolved: true });
      if (!prompt) return;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send review thread');
        if (aliveRef.current) onFeedback?.(t.prThreadSentOne ?? `Sent review thread (${th.path || th.id}) to Agent.`);
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    const sendAllUnresolved = async () => {
      if (!onSendPrompt || !data?.threads) return;
      const prompt = cprtFormatThreadsPrompt(data.threads, binding);
      if (!prompt) return;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send review threads');
        if (aliveRef.current) onFeedback?.(t.prThreadsSentAgent ?? 'Sent unresolved review threads to Agent.');
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    const threads = Array.isArray(data?.threads) ? data.threads : [];
    const unresolvedCount = data?.unresolved_count ?? threads.filter(th => !th.is_resolved).length;

    return h('div', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'cockpit-pr-threads-panel' },
      h('div', { className: 'as-head', style: { flexWrap: 'wrap', gap: '4px' } },
        h('strong', { style: { fontSize: '12px' }, className: 'as-grow' },
          `💬 ${t.prThreadsTitle ?? 'Review Threads'}${data ? ` (${unresolvedCount} / ${data.total_count})` : ''}`),
        h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox', checked: includeResolved,
            onChange: e => setIncludeResolved(e.target.checked),
            'data-testid': 'pr-threads-show-resolved',
          }),
          t.prThreadsShowResolved ?? 'Show resolved'),
        onSendPrompt && unresolvedCount > 0 ? h(Button, {
          label: `✨ ${t.prThreadsSendAgentBtn ?? 'Send to Agent'}`, small: true, variant: 'primary',
          onClick: () => void sendAllUnresolved(), testId: 'pr-threads-send-agent',
        }) : null,
        h(Button, { label: loading ? '…' : '↻', small: true, variant: 'ghost', disabled: loading, title: t.refresh ?? 'Refresh', ariaLabel: t.refresh ?? 'Refresh', onClick: () => void loadThreads(includeResolved), testId: 'pr-threads-refresh' }),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Close', ariaLabel: t.close ?? 'Close', onClick: onClose, testId: 'pr-threads-close' })),

      error ? h(Problem, { t, error, testId: 'pr-threads-error' }) : null,

      loading && !data
        ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.loading ?? 'Loading…')
        : data?.needs_token
          ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'pr-threads-needs-token' },
              t.prThreadsNeedsToken ?? 'Configure AGENT_STUDIO_GIT_TOKEN to read, reply to, and resolve inline PR review threads.')
          : threads.length === 0
            ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'pr-threads-empty' },
                t.prThreadsEmpty ?? 'No unresolved review threads on this PR.')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'pr-threads-list' },
                ...threads.map(th => h('div', {
                  key: th.id, className: 'as-ibx-card', 'data-tone': th.is_resolved ? 'ok' : 'warn',
                  'data-testid': `pr-thread-${th.id}`,
                },
                  h('div', { className: 'as-head', style: { gap: '6px' } },
                    h('code', { className: 'as-mono as-grow', style: { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      `${th.path || 'PR'}${th.line ? `:L${th.line}` : ''}`),
                    th.is_outdated ? h('span', { className: 'as-chip', style: { fontSize: '10px' }, 'data-testid': `pr-thread-outdated-${th.id}` }, t.prThreadOutdated ?? 'Outdated') : null,
                    h('span', { className: 'as-chip', 'data-tone': th.is_resolved ? 'ok' : 'warn', style: { fontSize: '10px' } },
                      th.is_resolved ? (t.prThreadStateResolved ?? 'Resolved') : (t.prThreadStateOpen ?? 'Open')),
                    onSendPrompt && !th.is_resolved ? h(Button, {
                      label: `✨ ${t.cockpitPrFixCheckBtn ?? 'Fix'}`, small: true, variant: 'ghost',
                      disabled: Boolean(busyId), onClick: () => void sendSingleThread(th),
                      testId: `pr-thread-send-${th.id}`,
                    }) : null,
                    h(Button, {
                      label: busyId === `resolve:${th.id}` ? '…' : (th.is_resolved ? (t.prThreadReopenBtn ?? 'Reopen') : (t.prThreadResolveBtn ?? 'Resolve')),
                      small: true, variant: 'ghost', disabled: Boolean(busyId),
                      onClick: () => void toggleResolve(th.id, !th.is_resolved),
                      testId: `pr-thread-resolve-${th.id}`,
                    })),
                  th.diff_hunk ? h('details', { style: { fontSize: '11px' }, 'data-testid': `pr-thread-hunk-${th.id}` },
                    h('summary', { className: 'as-muted', style: { cursor: 'pointer' } }, t.prThreadCodeContext ?? 'Code context (diff hunk)'),
                    h('pre', { className: 'as-ri-tool-out as-mono', style: { maxHeight: '140px', marginTop: '4px', overflow: 'auto' } }, th.diff_hunk)) : null,
                  ...(th.comments ?? []).map(c => h('div', { key: c.id, style: { fontSize: '12px', borderTop: '1px solid var(--as-soft)', paddingTop: '4px' } },
                    h('strong', { className: 'as-mono', style: { fontSize: '11px' } }, `@${c.author}`),
                    h('div', { style: { whiteSpace: 'pre-wrap', marginTop: '2px', overflowWrap: 'anywhere' } }, c.body))),
                  h('form', { className: 'as-row', style: { gap: '4px', flexWrap: 'nowrap', marginTop: '2px' }, onSubmit: ev => void submitReply(ev, th.id) },
                    h('input', {
                      className: 'as-input as-grow', style: { padding: '3px 7px', fontSize: '11.5px', minWidth: 0 },
                      value: replyDrafts[th.id] ?? '', disabled: Boolean(busyId),
                      placeholder: t.prThreadReplyPlaceholder ?? 'Reply to thread…',
                      onChange: e => setReplyDrafts(prev => ({ ...prev, [th.id]: e.target.value })),
                      'data-testid': `pr-thread-reply-input-${th.id}`,
                    }),
                    h(Button, {
                      label: busyId === `reply:${th.id}` ? '…' : (t.prThreadReplyBtn ?? 'Reply'),
                      small: true, submit: true, disabled: Boolean(busyId) || !String(replyDrafts[th.id] ?? '').trim(),
                      testId: `pr-thread-reply-submit-${th.id}`,
                    }))))));
  };
}
