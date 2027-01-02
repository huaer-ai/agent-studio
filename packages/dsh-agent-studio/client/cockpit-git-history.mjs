// v2.8 / Wave AA1-A: Git Commit DAG Graph Browser, Cherry-pick/Revert & Hunk Controls.
// Inlined into workspaces-tab.mjs via assets.mjs (`cgh` / `CGH_` prefix).
import { gspComputeGraphLanes, gspRenderGraphCell } from './git-stash-panel.mjs';

export function cghMergeFileList(gitStatus, initialDiff) {
  const stats = new Map();
  for (const f of (Array.isArray(initialDiff?.files) ? initialDiff.files : [])) {
    if (f?.path) stats.set(f.path, f);
  }
  if (gitStatus?.repository === true && Array.isArray(gitStatus.entries)) {
    return gitStatus.entries.map(e => {
      const s = stats.get(e.path);
      return {
        path: e.path, kind: e.kind || 'modified', staged: Boolean(e.staged), unstaged: Boolean(e.unstaged),
        untracked: e.kind === 'untracked', additions: s ? (s.additions ?? s.insertions ?? 0) : null,
        deletions: s ? (s.deletions ?? 0) : null, binary: Boolean(s?.binary),
      };
    });
  }
  return (Array.isArray(initialDiff?.files) ? initialDiff.files : []).map(f => ({
    path: f.path, kind: f.status || 'modified', staged: false, unstaged: true,
    untracked: f.status === 'untracked' || f.untracked === true,
    additions: f.additions ?? f.insertions ?? 0, deletions: f.deletions ?? 0, binary: Boolean(f.binary),
  }));
}

function cghClassifyDiffLine(raw) {
  if (raw.startsWith('@@ ')) return 'hunk';
  if (/^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/.test(raw)) return 'meta';
  if (raw.startsWith('+')) return 'add';
  if (raw.startsWith('-')) return 'del';
  return 'ctx';
}

export function cghFormatRelTime(raw, t = {}) {
  const s = String(raw ?? '').trim();
  const m = /^(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago$/i.exec(s);
  if (!m) return s;
  const n = Number(m[1]), u = m[2].toLowerCase();
  const fn = u === 'second' ? t.relTimeSec : u === 'minute' ? t.relTimeMin : u === 'hour' ? t.relTimeHour : u === 'day' ? t.relTimeDay : u === 'week' ? t.relTimeWeek : u === 'month' ? t.relTimeMonth : t.relTimeYear;
  return typeof fn === 'function' ? fn(n) : s;
}

/** Render inline hunk action buttons (`+ Stage`, `− Unstage`, `↩ Revert` with 2-click confirm) on a `@@` hunk row. */
export function cghRenderHunkControls(h, Button, {
  t, path, hunkIndex, isStaged, isUntracked, busy, confirmRevertKey,
  onApplyHunk, onConfirmRevert, onCancelRevert,
}) {
  if (isUntracked || typeof hunkIndex !== 'number' || hunkIndex < 0) return null;
  const revKey = `${path}:${hunkIndex}`;
  const confirming = confirmRevertKey === revKey;
  const controls = isStaged
    ? [h(Button, {
        label: `− ${t.gitHunkUnstageBtn ?? 'Unstage'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
        onClick: () => onApplyHunk(path, hunkIndex, 'unstage', false),
        testId: `diff-hunk-unstage-${hunkIndex}`,
      })]
    : [
        h(Button, {
          label: `+ ${t.gitHunkStageBtn ?? 'Stage'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
          onClick: () => onApplyHunk(path, hunkIndex, 'stage', false),
          testId: `diff-hunk-stage-${hunkIndex}`,
        }),
        ...(confirming
          ? [
              h(Button, {
                label: t.gitHunkRevertConfirm ?? 'Revert?', small: true, danger: true, disabled: Boolean(busy),
                onClick: () => onApplyHunk(path, hunkIndex, 'revert', true),
                testId: `diff-hunk-revert-confirm-${hunkIndex}`,
              }),
              h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: onCancelRevert }),
            ]
          : [
              h(Button, {
                label: `↶ ${t.gitHunkRevertBtn ?? 'Revert'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
                onClick: () => onConfirmRevert(revKey),
                testId: `diff-hunk-revert-${hunkIndex}`,
              }),
            ]),
      ];
  return h('span', {
    className: 'as-hunk-actions',
    style: { marginLeft: 'auto', display: 'inline-flex', gap: '4px', alignItems: 'center', flex: 'none' },
    onClick: e => e.stopPropagation(),
  }, ...controls);
}

export function createCommitHistorySection({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CommitHistorySection({ t, workspaceId, onSendPrompt, onMutated, onError, onFeedback }) {
    const [commits, setCommits] = useState([]);
    const [graphEntries, setGraphEntries] = useState([]);
    const [loading, setLoading] = useState(true);
    const [opBusy, setOpBusy] = useState(null);
    const [confirmOp, setConfirmOp] = useState(null);
    const [selectedHash, setSelectedHash] = useState(null);
    const [detail, setDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [filePathFilter, setFilePathFilter] = useState('');
    const [commitFilter, setCommitFilter] = useState('');
    const aliveRef = useRef(true);

    const loadLog = async () => {
      if (!workspaceId) return;
      setLoading(true);
      try {
        const [logRes, graphRes] = await Promise.all([
          call('git.commits', { workspace_id: workspaceId, limit: 30 }),
          call('git.graph', { workspace_id: workspaceId, count: 30 }).catch(err => { console.debug?.('git.graph unavailable:', err?.message ?? err); return null; }),
        ]);
        if (!aliveRef.current) return;
        setCommits(Array.isArray(logRes?.commits) ? logRes.commits : []);
        setGraphEntries(Array.isArray(graphRes?.entries) ? graphRes.entries : []);
      } catch (err) {
        if (aliveRef.current) onError?.(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    const runCommitOp = async (kind, hash) => {
      if (opBusy || !workspaceId || !hash) return;
      setOpBusy(`${kind}:${hash}`); setConfirmOp(null); onError?.(null); onFeedback?.(null);
      try {
        const rpc = kind === 'cherry_pick' ? 'git.cherry_pick' : 'git.revert';
        const res = await call(rpc, { workspace_id: workspaceId, hash });
        if (!aliveRef.current) return;
        onFeedback?.(kind === 'cherry_pick' ? `Cherry-picked ${hash.slice(0, 7)}.` : `Reverted ${hash.slice(0, 7)}.`);
        await loadLog();
        await onMutated?.(res?.status);
      } catch (err) { if (aliveRef.current) onError?.(err); }
      finally { if (aliveRef.current) setOpBusy(null); }
    };

    const loadCommit = async (hash, filePath = '') => {
      if (!workspaceId || !hash) return;
      setDetailLoading(true);
      try {
        const res = await call('git.commit.show', { workspace_id: workspaceId, hash, ...(filePath ? { path: filePath } : {}) });
        if (aliveRef.current) setDetail(res ?? null);
      } catch (err) {
        if (aliveRef.current) onError?.(err);
      } finally {
        if (aliveRef.current) setDetailLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadLog();
      return () => { aliveRef.current = false; };
    }, [workspaceId]);

    const toggleCommit = hash => {
      if (selectedHash === hash) {
        setSelectedHash(null);
        setDetail(null);
        setFilePathFilter('');
        return;
      }
      setSelectedHash(hash);
      setFilePathFilter('');
      setDetail(null);
      void loadCommit(hash, '');
    };

    const sendCommitToAgent = async () => {
      if (!detail || !onSendPrompt) return;
      const snippet = String(detail.diff ?? '').slice(0, 6000);
      const prompt = `Please inspect commit \`${detail.short_hash}\` (${detail.subject}) by ${detail.author}:\n\`\`\`diff\n${snippet}\n\`\`\`\nSummarize key changes and flag any bugs or edge cases.`;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send commit diff');
        if (aliveRef.current) onFeedback?.(t.gitCommitSentAgent ?? 'Sent commit diff to Agent.');
      } catch (err) {
        if (aliveRef.current) onError?.(err);
      }
    };

    if (loading && commits.length === 0) {
      return h('div', { className: 'as-muted', style: { padding: '8px 2px' } }, t.loading ?? 'Loading…');
    }
    if (commits.length === 0) {
      return h('div', { className: 'as-muted', style: { padding: '8px 2px' }, 'data-testid': 'git-history-empty' }, t.gitHistoryEmpty ?? 'No commits yet.');
    }

    const diffLines = detail?.diff ? detail.diff.replace(/\n$/, '').split('\n').slice(0, 320) : [];
    const cq = commitFilter.trim().toLowerCase();
    const visibleCommits = cq
      ? commits.filter(c => String(c.short_hash ?? '').toLowerCase().includes(cq) || String(c.subject ?? '').toLowerCase().includes(cq) || String(c.author ?? '').toLowerCase().includes(cq))
      : commits;
    const laneByHash = new Map();
    if (!cq && graphEntries.length > 0) {
      const layouts = gspComputeGraphLanes(graphEntries);
      graphEntries.forEach((ge, idx) => {
        const k = ge.hashFull || ge.hash;
        if (k) laneByHash.set(k, layouts[idx]);
        if (ge.hash) laneByHash.set(ge.hash, layouts[idx]);
      });
    }
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '4px' }, 'data-testid': 'git-history-list' },
      commits.length >= 6 ? h('input', {
        className: 'as-input', style: { padding: '4px 8px', fontSize: '12px' },
        type: 'search', value: commitFilter, placeholder: t.gitHistoryFilterPlaceholder ?? 'Filter commits by hash, message, or author…',
        onChange: e => setCommitFilter(e.target.value), 'data-testid': 'git-history-filter',
      }) : null,
      visibleCommits.length === 0 ? h('div', { className: 'as-muted', style: { padding: '6px 2px' }, 'data-testid': 'git-history-no-matches' }, t.noMatches ?? 'No matching commits.') : null,
      ...visibleCommits.map(c => {
        const expanded = selectedHash === c.hash;
        const graphLayout = laneByHash.get(c.hash) ?? laneByHash.get(c.short_hash) ?? null;
        return h('div', { key: c.hash, className: 'as-diff-file', 'data-expanded': String(expanded) },
          h('div', {
            className: 'as-list-row as-diff-row',
            style: { alignItems: 'center', gap: '6px' },
            role: 'button', tabIndex: 0, 'aria-expanded': String(expanded),
            'data-testid': `git-commit-${c.short_hash}`,
            onClick: () => toggleCommit(c.hash),
            onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCommit(c.hash); } },
          },
            graphLayout ? gspRenderGraphCell(h, graphLayout) : null,
            h('span', { style: { opacity: 0.7, flex: 'none' } }, expanded ? '▾' : '▸'),
            h('code', { className: 'as-chip as-mono', style: { fontSize: '11px', flex: 'none' } }, c.short_hash),
            ...c.refs.slice(0, 2).map(ref => h('span', {
              key: ref, className: 'as-chip as-mono', 'data-tone': ref.includes('HEAD') ? 'ok' : undefined,
              style: { fontSize: '10px', padding: '0 5px', flex: 'none' },
            }, ref)),
            h('span', { className: 'as-name', style: { fontWeight: 500 }, title: c.subject }, c.subject),
            c.files_changed > 0 ? h('span', { className: 'as-mono', style: { fontSize: '11px', flex: 'none' } },
              h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${c.insertions}`), ' ',
              h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${c.deletions}`)) : null,
            h('span', { className: 'as-muted', style: { fontSize: '11px', flex: 'none' } }, cghFormatRelTime(c.relative_time, t))),
          expanded ? h('div', { className: 'as-diff-panel', 'data-testid': 'git-commit-detail' },
            detailLoading && !detail
              ? h('div', { className: 'as-muted', style: { padding: '6px' } }, t.loading ?? 'Loading…')
              : detail ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '4px' } },
                    h('span', { className: 'as-muted', style: { fontSize: '11.5px' } }, `${detail.author} · ${detail.date.slice(0, 19).replace('T', ' ')}`),
                    h('div', { className: 'as-actions', style: { gap: '4px' } },
                      confirmOp === `cp:${c.hash}`
                        ? h(Button, { label: 'Cherry-pick?', small: true, variant: 'primary', disabled: Boolean(opBusy), onClick: () => void runCommitOp('cherry_pick', c.hash), testId: `git-cherry-pick-confirm-${c.short_hash}` })
                        : h(Button, { label: 'Cherry-pick', small: true, variant: 'ghost', disabled: Boolean(opBusy), onClick: () => setConfirmOp(`cp:${c.hash}`), testId: `git-cherry-pick-${c.short_hash}` }),
                      confirmOp === `rv:${c.hash}`
                        ? h(Button, { label: 'Revert?', small: true, danger: true, disabled: Boolean(opBusy), onClick: () => void runCommitOp('revert', c.hash), testId: `git-revert-confirm-${c.short_hash}` })
                        : h(Button, { label: 'Revert', small: true, variant: 'ghost', disabled: Boolean(opBusy), onClick: () => setConfirmOp(`rv:${c.hash}`), testId: `git-revert-${c.short_hash}` }),
                      onSendPrompt ? h(Button, {
                        label: `${t.gitCommitSendAgentBtn ?? 'Send to Agent'}`, small: true, variant: 'ghost',
                        onClick: () => void sendCommitToAgent(), testId: 'git-commit-send-agent',
                      }) : null)),
                  detail.body ? h('pre', { className: 'as-mono', style: { margin: 0, fontSize: '11.5px', whiteSpace: 'pre-wrap', opacity: 0.85 } }, detail.body) : null,
                  detail.files?.length > 0 ? h('div', { className: 'as-chips' },
                    h('button', {
                      type: 'button', className: 'as-chip', 'data-tone': !filePathFilter ? 'ok' : undefined,
                      style: { cursor: 'pointer', fontSize: '11px' },
                      onClick: () => { setFilePathFilter(''); void loadCommit(c.hash, ''); },
                    }, `${t.gitHistoryAllFiles ?? 'All'} (${detail.files.length})`),
                    ...detail.files.slice(0, 12).map(f => h('button', {
                      key: f.path, type: 'button', className: 'as-chip as-mono',
                      'data-tone': filePathFilter === f.path ? 'ok' : undefined,
                      style: { cursor: 'pointer', fontSize: '11px' },
                      onClick: () => { setFilePathFilter(f.path); void loadCommit(c.hash, f.path); },
                    }, `${f.path} (+${f.additions}/-${f.deletions})`))) : null,
                  diffLines.length > 0 ? h('pre', { className: 'as-diff-view as-mono', style: { maxHeight: '260px' }, 'data-testid': 'git-commit-diff-view' },
                    ...diffLines.map((line, i) => h('div', { key: i, className: 'as-diff-line', 'data-kind': cghClassifyDiffLine(line) },
                      h('span', { className: 'as-diff-code' }, line || ' '))),
                    detail.truncated ? h('div', { className: 'as-diff-line', 'data-kind': 'meta' }, t.cockpitDiffTruncated ?? '… (diff truncated)') : null)
                    : h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.cockpitDiffEmpty ?? 'No text diff available.')) : null) : null);
      }));
  };
}
