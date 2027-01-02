// v1.5/v1.6 Interactive In-Session Diff Viewer (Unified + Split), Per-File Stage/Unstage/Discard,
// Quick Commit/Push & Undoable Turn Git Checkpoints Drawer.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cd` / `CD_`.
import { cdhRenderDiffExpandBar, cdhRenderSplitDiff, createBranchPanel, createCheckpointsSection } from './cockpit-diff-helpers.mjs';
import { cdrAnnotateUnifiedLines, cdrDeliverPrompt, cdrFormatReviewPrompt, cdrIsDiffPlumbingHeader, cdrLoadReviewDraft, cdrRenderInlineComments, cdrSaveReviewDraft, createDiffReviewBar, createInlineCommentBox } from './cockpit-diff-review.mjs';
import { cghMergeFileList, cghRenderHunkControls, createCommitHistorySection } from './cockpit-git-history.mjs';

const CD_MAX_DIFF_LINES = 400;

export function createCockpitDiffDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const CheckpointsSection = createCheckpointsSection({ React, call, Button });
  const CommitHistorySection = createCommitHistorySection({ React, call, Button });
  const BranchPanel = createBranchPanel({ React, call, Button });
  const DiffReviewBar = createDiffReviewBar({ React, Button });
  const InlineCommentBox = createInlineCommentBox({ React, Button });

  return function CockpitDiffDrawer({ t, workspaceId, initialDiff, diffSource, refreshTick = 0, onSendPrompt, onOpenPrTab, onChanged, onClose }) {
    const [tab, setTab] = useState('changes');
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [checkpoints, setCheckpoints] = useState([]);
    const [cpLoading, setCpLoading] = useState(false);
    const [branchOpen, setBranchOpen] = useState(false);
    const [branches, setBranches] = useState([]);
    const [branchesLoading, setBranchesLoading] = useState(false);
    const [busy, setBusy] = useState(null);
    const [selectedPath, setSelectedPath] = useState(null);
    const [diffScope, setDiffScope] = useState('unstaged');
    const [diffMode, setDiffMode] = useState('unified');
    const [fileFilter, setFileFilter] = useState('');
    const [fileDiff, setFileDiff] = useState(null);
    const [diffLineLimit, setDiffLineLimit] = useState(CD_MAX_DIFF_LINES);
    const [diffLoading, setDiffLoading] = useState(false);
    const [confirmDiscard, setConfirmDiscard] = useState(null);
    const [confirmHunkRevert, setConfirmHunkRevert] = useState(null);
    const [commitMsg, setCommitMsg] = useState('');
    const [commitAmend, setCommitAmend] = useState(false);
    const [reviewState, setReviewState] = useState(() => ({ wsId: workspaceId, comments: cdrLoadReviewDraft(workspaceId) }));
    const reviewComments = reviewState.wsId === workspaceId ? reviewState.comments : [];
    const setReviewComments = next => setReviewState(prev => {
      const cur = prev.wsId === workspaceId ? prev.comments : [];
      return { wsId: workspaceId, comments: typeof next === 'function' ? next(cur) : next };
    });
    const [commentTarget, setCommentTarget] = useState(null);
    const [sendingReview, setSendingReview] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const wsIdRef = useRef(workspaceId);
    wsIdRef.current = workspaceId;
    const diffSeqRef = useRef(0), statusSeqRef = useRef(0), cpSeqRef = useRef(0), branchSeqRef = useRef(0), commentSeqRef = useRef(0);

    const loadCheckpoints = async () => {
      if (!workspaceId) return;
      const seq = ++cpSeqRef.current;
      setCpLoading(true);
      try {
        const res = await call('git.checkpoint.list', { workspace_id: workspaceId });
        if (aliveRef.current && cpSeqRef.current === seq && Array.isArray(res?.checkpoints)) setCheckpoints(res.checkpoints);
      } catch (err) { void err; }
      finally { if (aliveRef.current && cpSeqRef.current === seq) setCpLoading(false); }
    };

    const loadBranches = async () => {
      if (!workspaceId) return;
      const seq = ++branchSeqRef.current;
      setBranchesLoading(true);
      try {
        const res = await call('git.branches', { workspace_id: workspaceId });
        if (aliveRef.current && branchSeqRef.current === seq && Array.isArray(res?.branches)) setBranches(res.branches);
      } catch (err) { if (aliveRef.current && branchSeqRef.current === seq) setError(err); }
      finally { if (aliveRef.current && branchSeqRef.current === seq) setBranchesLoading(false); }
    };

    const toggleBranches = () => { const next = !branchOpen; setBranchOpen(next); if (next) void loadBranches(); };

    const suggestCommit = async () => {
      const targetWs = workspaceId;
      if (busy || !targetWs) return;
      setBusy('suggest'); setError(null);
      try {
        const res = await call('git.suggest_commit', { workspace_id: targetWs });
        if (aliveRef.current && wsIdRef.current === targetWs && res?.message) setCommitMsg(res.message);
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWs) setError(err); }
      finally { if (aliveRef.current && wsIdRef.current === targetWs) setBusy(null); }
    };

    const loadStatus = async (notifyParent = false) => {
      if (!workspaceId) return null;
      const seq = ++statusSeqRef.current;
      setLoading(true); setError(null);
      try {
        const res = await call('git.status', { workspace_id: workspaceId });
        if (!aliveRef.current || statusSeqRef.current !== seq) return null;
        setStatus(res);
        const initCount = initialDiff?.total_files ?? initialDiff?.files?.length ?? 0;
        const staleCount = res?.repository === true && Array.isArray(res.entries) && (res.entries.length !== initCount || (res.entries.length > 0 && diffSource !== 'workspace'));
        if (notifyParent || staleCount) await onChanged?.(true);
        return res;
      } catch (err) { if (aliveRef.current && statusSeqRef.current === seq) setError(err); return null; }
      finally { if (aliveRef.current && statusSeqRef.current === seq) setLoading(false); }
    };

    const loadFileDiff = async (entry, scope) => {
      if (!workspaceId || !entry) return;
      const seq = ++diffSeqRef.current;
      const useStaged = scope === 'staged' || (entry.staged && !entry.unstaged && !entry.untracked);
      setDiffLoading(true); setError(null);
      try {
        const res = await call('git.diff', { workspace_id: workspaceId, path: entry.path, staged: useStaged, untracked: !useStaged && entry.untracked });
        if (aliveRef.current && diffSeqRef.current === seq) setFileDiff(res);
      } catch (err) { if (aliveRef.current && diffSeqRef.current === seq) setError(err); }
      finally { if (aliveRef.current && diffSeqRef.current === seq) setDiffLoading(false); }
    };

    useEffect(() => {
      aliveRef.current = true;
      diffSeqRef.current += 1; branchSeqRef.current += 1;
      setBusy(null); setSendingReview(false);
      setStatus(null); setSelectedPath(null); setFileDiff(null); setCheckpoints([]); setBranches([]);
      setBranchOpen(false); setCommitMsg(''); setCommitAmend(false); setConfirmDiscard(null); setConfirmHunkRevert(null);
      setCommentTarget(null); setFeedback(null); setError(null);
      setReviewState({ wsId: workspaceId, comments: cdrLoadReviewDraft(workspaceId) });
      void loadStatus(false); void loadCheckpoints();
      return () => { aliveRef.current = false; };
    }, [workspaceId]);
    useEffect(() => { if (refreshTick) { void loadStatus(false); void loadCheckpoints(); } }, [refreshTick]);
    useEffect(() => {
      if (reviewState.wsId !== workspaceId) return;
      cdrSaveReviewDraft(workspaceId, reviewState.comments);
    }, [workspaceId, reviewState]);

    const files = cghMergeFileList(status, initialDiff);
    const filterQ = fileFilter.trim().toLowerCase();
    const visibleFiles = filterQ ? files.filter(f => f.path.toLowerCase().includes(filterQ)) : files;
    const stagedFiles = files.filter(f => f.staged);
    const unstagedFiles = files.filter(f => f.unstaged || f.untracked);
    const branch = status?.branch ?? null;
    const isRepo = status ? status.repository !== false : true;

    const toggleFile = entry => {
      if (selectedPath === entry.path) { setSelectedPath(null); setFileDiff(null); return; }
      const nextScope = entry.unstaged || entry.untracked ? 'unstaged' : 'staged';
      setSelectedPath(entry.path); setDiffScope(nextScope); setFileDiff(null); setDiffLineLimit(CD_MAX_DIFF_LINES);
      void loadFileDiff(entry, nextScope);
    };

    const runGitAction = async (key, fn, okMsg) => {
      const targetWs = workspaceId;
      if (busy || !targetWs) return;
      setBusy(key); setError(null); setFeedback(null);
      try {
        const res = await fn();
        if (!aliveRef.current || wsIdRef.current !== targetWs) return;
        const latestStatus = (res && typeof res.repository === 'boolean') ? res : await loadStatus(false);
        if (!aliveRef.current || wsIdRef.current !== targetWs) return;
        if (res && typeof res.repository === 'boolean') setStatus(res);
        if (selectedPath) {
          const updated = cghMergeFileList(latestStatus ?? status, initialDiff).find(f => f.path === selectedPath);
          if (updated) {
            const nextScope = diffScope === 'staged' ? (updated.staged ? 'staged' : 'unstaged') : (updated.unstaged || updated.untracked ? 'unstaged' : 'staged');
            if (nextScope !== diffScope) setDiffScope(nextScope);
            void loadFileDiff(updated, nextScope);
          } else { setSelectedPath(null); setFileDiff(null); }
        }
        if (okMsg) setFeedback(typeof okMsg === 'function' ? okMsg(res) : okMsg);
        await onChanged?.(true);
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWs) setError(err); }
      finally { if (aliveRef.current && wsIdRef.current === targetWs) setBusy(null); }
    };

    const submitCommit = async ev => {
      ev?.preventDefault?.();
      const targetWs = workspaceId;
      const msg = commitMsg.trim();
      if (!msg || busy || (files.length === 0 && !commitAmend)) return;
      await runGitAction('commit', async () => {
        if (stagedFiles.length === 0 && unstagedFiles.length > 0) {
          await call('git.stage', { workspace_id: targetWs, paths: unstagedFiles.map(f => f.path) });
        }
        const res = await call('git.commit', { workspace_id: targetWs, message: msg, ...(commitAmend ? { amend: true } : {}) });
        if (aliveRef.current && wsIdRef.current === targetWs) { setCommitMsg(''); setCommitAmend(false); }
        return res;
      }, res => { const sha = String(res?.commit?.hash ?? '').slice(0, 7); return t.cockpitCommitDone ? t.cockpitCommitDone(sha) : `Committed ${sha}.`; });
    };

    const rawLines = typeof fileDiff?.text === 'string' && fileDiff.text.length > 0 ? fileDiff.text.replace(/\n$/, '').split('\n') : [];
    const shownLines = rawLines.slice(0, diffLineLimit);
    const annotatedLines = diffMode === 'unified' ? cdrAnnotateUnifiedLines(shownLines).filter(it => !(it.kind === 'meta' && cdrIsDiffPlumbingHeader(it.raw))) : [];
    const linesClipped = rawLines.length > diffLineLimit || fileDiff?.truncated === true;

    const addReviewComment = entry => {
      setReviewComments(prev => {
        const maxExisting = prev.reduce((m, c) => {
          const n = Number(/^rc-(\d+)$/.exec(String(c?.id ?? ''))?.[1] ?? 0);
          return n > m ? n : m;
        }, commentSeqRef.current);
        commentSeqRef.current = maxExisting + 1;
        return [...prev, { id: `rc-${commentSeqRef.current}`, ...entry }];
      });
      setCommentTarget(null);
    };
    const removeReviewComment = id => setReviewComments(prev => prev.filter(c => c.id !== id));
    const sendReviewToAgent = async () => {
      const targetWs = workspaceId;
      if (sendingReview || reviewComments.length === 0) return;
      const prompt = cdrFormatReviewPrompt(reviewComments);
      if (!prompt) return;
      setSendingReview(true); setError(null); setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, prompt, t);
        if (!aliveRef.current || wsIdRef.current !== targetWs) return;
        setReviewComments([]); setCommentTarget(null);
        if (out?.message) setFeedback(out.message);
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWs) setError(err); }
      finally { if (aliveRef.current && wsIdRef.current === targetWs) setSendingReview(false); }
    };
    const jumpToCommentFile = path => {
      const match = files.find(it => it.path === path);
      if (!match) return;
      if (selectedPath !== match.path) toggleFile(match);
    };

    return h('div', { className: 'as-note as-diff-drawer', style: { marginTop: '6px' }, 'data-testid': 'cockpit-diff-drawer' },
      h('div', { className: 'as-head' },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.cockpitChangesTab ?? 'Diff views' },
          h(Button, {
            label: `${t.cockpitChangesTab ?? 'Changes'} (${files.length})`, small: true, pressed: tab === 'changes',
            onClick: () => setTab('changes'), testId: 'cockpit-diff-tab-changes',
          }),
          h(Button, {
            label: `${t.gitHistoryTab ?? 'History'}`, small: true, pressed: tab === 'history',
            onClick: () => setTab('history'), testId: 'cockpit-diff-tab-history',
          }),
          h(Button, {
            label: `⟲ ${t.cockpitCheckpointsTab ?? 'Checkpoints'}${checkpoints.length > 0 ? ` (${checkpoints.length})` : ''}`, small: true,
            pressed: tab === 'checkpoints', onClick: () => { setTab('checkpoints'); void loadCheckpoints(); },
            testId: 'cockpit-diff-tab-checkpoints',
          })),
        h('span', { className: 'as-grow' }),
        branch?.head ? h('button', {
          type: 'button', className: 'as-chip as-mono as-topo-linkchip', 'aria-expanded': String(branchOpen),
          onClick: toggleBranches, 'data-testid': 'cockpit-branch-toggle',
        }, `⎇ ${branch.head} ${branchOpen ? '▴' : '▾'}`) : null,
        branch && (branch.ahead > 0 || branch.behind > 0)
          ? h('span', { className: 'as-chip as-mono', 'data-tone': branch.ahead > 0 ? 'ok' : 'warn' },
              `${branch.ahead > 0 ? `↑${branch.ahead}` : ''}${branch.ahead > 0 && branch.behind > 0 ? ' ' : ''}${branch.behind > 0 ? `↓${branch.behind}` : ''}`) : null,
        diffSource && tab === 'changes' ? h('span', { className: 'as-chip' }, diffSource === 'workspace' ? (t.cockpitDiffWorkspace ?? 'Live git') : (t.cockpitDiffRun ?? 'Run diff')) : null,
        tab === 'changes' && unstagedFiles.length > 0 && isRepo ? h(Button, {
          label: t.cockpitStageAllBtn ?? 'Stage all', small: true, disabled: Boolean(busy),
          onClick: () => runGitAction('stage-all', () => call('git.stage', { workspace_id: workspaceId, paths: unstagedFiles.map(f => f.path) })),
          testId: 'cockpit-stage-all',
        }) : null,
        tab === 'changes' && isRepo ? h(Button, {
          label: busy === 'fetch' ? (t.loading ?? '…') : `⇣ ${t.cockpitFetchBtn ?? 'Fetch'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
          onClick: () => runGitAction('fetch', () => call('git.fetch', { workspace_id: workspaceId }), t.cockpitFetchDone ?? 'Fetched remote refs.'),
          testId: 'cockpit-fetch-btn',
        }) : null,
        h(Button, {
          label: loading ? '…' : '↻', small: true, variant: 'ghost', title: t.refresh ?? 'Refresh',
          disabled: loading || Boolean(busy), onClick: () => { void loadStatus(true); void loadCheckpoints(); }, testId: 'cockpit-diff-refresh',
        }),
        onClose ? h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'cockpit-diff-close' }) : null),

      error ? h(Problem, { t, error, testId: 'cockpit-diff-error' }) : null,
      feedback ? h('div', { className: 'as-note as-row', 'data-tone': 'ok', role: 'status', 'data-testid': 'cockpit-diff-feedback' }, h('span', { className: 'as-grow' }, feedback), h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setFeedback(null), testId: 'cockpit-diff-feedback-dismiss' })) : null,
      tab === 'changes' ? h(DiffReviewBar, {
        t, comments: reviewComments, sending: sendingReview,
        onSend: () => void sendReviewToAgent(),
        onRemove: removeReviewComment,
        onClear: () => { setReviewComments([]); setCommentTarget(null); },
        onJumpFile: jumpToCommentFile,
      }) : null,
      branchOpen && isRepo ? h(BranchPanel, {
        t, workspaceId, branches, loading: branchesLoading, busy, setBusy,
        onSwitched: async st => {
          setBranchOpen(false);
          if (st?.repository !== undefined) setStatus(st); else await loadStatus(false);
          setSelectedPath(null); setFileDiff(null);
          await onChanged?.(true);
        },
        onError: setError, onFeedback: setFeedback,
      }) : null,

      !isRepo ? h('div', { className: 'as-muted' }, t.cockpitNotGitRepo ?? 'Not a Git repository.')
        : tab === 'history'
          ? h(CommitHistorySection, { t, workspaceId, onSendPrompt, onError: setError, onFeedback: setFeedback })
        : tab === 'checkpoints'
          ? h(CheckpointsSection, {
              t, workspaceId, checkpoints, loading: cpLoading, busy, setBusy,
              onCreated: next => { if (Array.isArray(next)) setCheckpoints(next); },
              onRestored: async res => {
                if (res?.status) setStatus(res.status);
                if (Array.isArray(res?.checkpoints)) setCheckpoints(res.checkpoints);
                setSelectedPath(null);
                setFileDiff(null);
                await onChanged?.(true);
              },
              onError: setError, onFeedback: setFeedback,
            })
        : files.length === 0 ? h('div', { className: 'as-muted' }, t.runDiffClean ?? 'Working tree is clean.')
        : h(React.Fragment, null,
            files.length >= 4 ? h('input', {
              className: 'as-input', style: { padding: '4px 8px', fontSize: '12px', marginTop: '4px' },
              value: fileFilter, placeholder: t.cockpitDiffFilterPlaceholder ?? 'Filter changed files…',
              onChange: e => setFileFilter(e.target.value), 'data-testid': 'cockpit-diff-filter',
            }) : null,
            h('div', { className: 'as-scroll', style: { maxHeight: '300px', marginTop: '4px' } },
              ...visibleFiles.map(f => {
                const expanded = selectedPath === f.path;
                const discarding = confirmDiscard === f.path;
                const badge = f.untracked ? '?' : (f.staged && f.unstaged ? 'S·M' : (f.staged ? 'S' : 'M'));
                return h('div', { key: f.path, className: 'as-diff-file', 'data-expanded': String(expanded) },
                  h('div', {
                    className: 'as-list-row as-mono as-diff-row', 'data-testid': `cockpit-diff-file-${f.path}`,
                    role: 'button', tabIndex: 0, 'aria-expanded': String(expanded),
                    onClick: () => toggleFile(f),
                    onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFile(f); } },
                  },
                    h('span', { style: { flex: 'none', opacity: 0.7 } }, expanded ? '▾' : '▸'),
                    h('span', { className: 'as-chip', 'data-tone': f.staged && !f.unstaged ? 'ok' : 'warn', style: { fontSize: '10.5px', padding: '0 6px' } }, badge),
                    h('span', { className: 'as-name', title: f.path }, f.path),
                    reviewComments.some(c => c.path === f.path)
                      ? h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', padding: '0 5px', flex: 'none' } }, `${reviewComments.filter(c => c.path === f.path).length}`)
                      : null,
                    f.binary ? h('span', { className: 'as-muted' }, 'bin')
                      : (f.untracked && !f.additions && !f.deletions) ? h('span', { className: 'as-muted', style: { flex: 'none', fontSize: '11px' } }, t.cockpitUntrackedBadge ?? 'new')
                      : (f.additions !== null || f.deletions !== null) ? h('span', { style: { flex: 'none' } },
                          h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${f.additions ?? 0}`), ' ',
                          h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${f.deletions ?? 0}`)) : null,
                    h('div', { className: 'as-actions', style: { flex: 'none' }, onClick: e => e.stopPropagation() },
                      (f.unstaged || f.untracked) ? h(Button, {
                        label: '+', small: true, variant: 'ghost', title: t.cockpitStageBtn ?? 'Stage', disabled: Boolean(busy),
                        onClick: () => runGitAction(`stage:${f.path}`, () => call('git.stage', { workspace_id: workspaceId, paths: [f.path] })),
                        testId: `cockpit-stage-${f.path}`,
                      }) : null,
                      f.staged ? h(Button, {
                        label: '−', small: true, variant: 'ghost', title: t.cockpitUnstageBtn ?? 'Unstage', disabled: Boolean(busy),
                        onClick: () => runGitAction(`unstage:${f.path}`, () => call('git.unstage', { workspace_id: workspaceId, paths: [f.path] })),
                        testId: `cockpit-unstage-${f.path}`,
                      }) : null,
                      (f.unstaged || f.untracked) && !discarding ? h(Button, {
                        label: '↶', small: true, variant: 'ghost', title: t.cockpitDiscardBtn ?? 'Discard', disabled: Boolean(busy),
                        onClick: () => setConfirmDiscard(f.path), testId: `cockpit-discard-${f.path}`,
                      }) : null,
                      discarding ? h(React.Fragment, null,
                        h(Button, {
                          label: t.cockpitDiscardConfirm ?? 'Discard?', small: true, danger: true, disabled: Boolean(busy),
                          onClick: () => { setConfirmDiscard(null); void runGitAction(`discard:${f.path}`, () => call('git.discard', { workspace_id: workspaceId, paths: [f.path], confirm: true }), t.cockpitDiscardDone ?? 'Discarded.'); },
                          testId: `cockpit-discard-confirm-${f.path}`,
                        }),
                        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmDiscard(null) })) : null)),
                  expanded ? h('div', { className: 'as-diff-panel', 'data-testid': 'cockpit-diff-viewer' },
                    h('div', { className: 'as-row', style: { marginBottom: '4px', justifyContent: 'space-between' } },
                      f.staged && f.unstaged ? h('div', { className: 'as-row', style: { gap: '4px' } },
                        h(Button, { label: t.cockpitDiffUnstaged ?? 'Unstaged', small: true, pressed: diffScope === 'unstaged', onClick: () => { setDiffScope('unstaged'); void loadFileDiff(f, 'unstaged'); } }),
                        h(Button, { label: t.cockpitDiffStaged ?? 'Staged', small: true, pressed: diffScope === 'staged', onClick: () => { setDiffScope('staged'); void loadFileDiff(f, 'staged'); } })) : h('span', null),
                      h('div', { className: 'as-seg' },
                        h(Button, { label: t.cockpitDiffUnified ?? 'Unified', small: true, pressed: diffMode === 'unified', onClick: () => setDiffMode('unified'), testId: 'cockpit-diff-mode-unified' }),
                        h(Button, { label: t.cockpitDiffSplit ?? 'Split', small: true, pressed: diffMode === 'split', onClick: () => setDiffMode('split'), testId: 'cockpit-diff-mode-split' }))),
                    diffLoading ? h('div', { className: 'as-muted', style: { padding: '6px 8px' } }, t.loading ?? 'Loading…')
                      : shownLines.length === 0 ? h('div', { className: 'as-muted', style: { padding: '6px 8px' } }, t.cockpitDiffEmpty ?? 'No text diff available.')
                      : h(React.Fragment, null,
                          h('div', { className: 'as-muted', style: { fontSize: '11px', marginBottom: '4px' } }, t.diffReviewHint ?? 'Click any diff line to add an inline review comment.'),
                          diffMode === 'split'
                            ? cdhRenderSplitDiff(h, shownLines, {
                                clipped: linesClipped, truncatedLabel: t.cockpitDiffTruncated ?? '… (diff truncated)',
                                filePath: f.path, comments: reviewComments, activeTarget: commentTarget,
                                onPickLine: setCommentTarget,
                                renderComments: list => cdrRenderInlineComments(h, Button, list, removeReviewComment, t),
                                renderComposer: () => h(InlineCommentBox, { t, target: commentTarget, onSave: addReviewComment, onCancel: () => setCommentTarget(null) }),
                                renderHunkControls: hi => cghRenderHunkControls(h, Button, {
                                  t, path: f.path, hunkIndex: hi, isStaged: diffScope === 'staged' || (f.staged && !f.unstaged),
                                  isUntracked: f.untracked, busy, confirmRevertKey: confirmHunkRevert,
                                  onConfirmRevert: setConfirmHunkRevert, onCancelRevert: () => setConfirmHunkRevert(null),
                                  onApplyHunk: (p, idx2, act, conf) => { setConfirmHunkRevert(null); void runGitAction(`hunk:${act}:${idx2}`, () => call('git.hunk.apply', { workspace_id: workspaceId, path: p, hunk_index: idx2, action: act, ...(conf ? { confirm: true } : {}) }).then(r => r?.status ?? r)); },
                                }),
                              })
                            : h('pre', { className: 'as-diff-view as-mono' },
                                ...annotatedLines.flatMap(item => {
                                  const lineComments = item.commentable
                                    ? reviewComments.filter(c => c.path === f.path && c.line === item.lineNo && c.side === item.side)
                                    : [];
                                  const composerHere = Boolean(item.commentable && commentTarget && commentTarget.path === f.path && commentTarget.line === item.lineNo && commentTarget.side === item.side);
                                  const nodes = [h('div', {
                                    key: `l-${item.idx}`, className: 'as-diff-line', 'data-kind': item.kind,
                                    'data-commentable': item.commentable ? 'true' : undefined,
                                    'data-testid': item.commentable ? `diff-line-${item.side}-${item.lineNo}` : undefined,
                                    onClick: item.commentable ? () => setCommentTarget({ path: f.path, line: item.lineNo, side: item.side, snippet: item.snippet }) : undefined,
                                  },
                                    item.commentable ? h('span', { className: 'as-diff-gutter' },
                                      h('span', { className: 'as-diff-plus', 'aria-hidden': true }, '+'),
                                      h('span', null, item.side === 'old' ? item.oldNo : item.newNo)) : null,
                                    h('span', { className: 'as-diff-code' }, item.raw || ' '),
                                    item.kind === 'hunk' ? cghRenderHunkControls(h, Button, {
                                      t, path: f.path, hunkIndex: item.hunkIndex, isStaged: diffScope === 'staged' || (f.staged && !f.unstaged),
                                      isUntracked: f.untracked, busy, confirmRevertKey: confirmHunkRevert,
                                      onConfirmRevert: setConfirmHunkRevert, onCancelRevert: () => setConfirmHunkRevert(null),
                                      onApplyHunk: (p, hi, act, conf) => { setConfirmHunkRevert(null); void runGitAction(`hunk:${act}:${hi}`, () => call('git.hunk.apply', { workspace_id: workspaceId, path: p, hunk_index: hi, action: act, ...(conf ? { confirm: true } : {}) }).then(r => r?.status ?? r)); },
                                    }) : null)];
                                  if (lineComments.length > 0) {
                                    nodes.push(h('div', { key: `c-${item.idx}` }, cdrRenderInlineComments(h, Button, lineComments, removeReviewComment, t)));
                                  }
                                  if (composerHere) {
                                    nodes.push(h(InlineCommentBox, { key: `f-${item.idx}`, t, target: commentTarget, onSave: addReviewComment, onCancel: () => setCommentTarget(null) }));
                                  }
                                  return nodes;
                                }),
                                linesClipped ? h('div', { className: 'as-diff-line', 'data-kind': 'meta' }, t.cockpitDiffTruncated ?? '… (diff truncated)') : null),
                          cdhRenderDiffExpandBar(h, Button, {
                            shownCount: shownLines.length, totalCount: rawLines.length, serverTruncated: fileDiff?.truncated === true, t,
                            onMore: () => setDiffLineLimit(n => n + CD_MAX_DIFF_LINES),
                            onAll: () => setDiffLineLimit(Math.max(rawLines.length, CD_MAX_DIFF_LINES)),
                          }))) : null);
              }))),

      tab === 'changes' && isRepo ? h('form', {
        className: 'as-row', style: { marginTop: '6px', flexWrap: 'wrap', gap: '4px' }, onSubmit: submitCommit, 'data-testid': 'cockpit-commit-form',
      },
        files.length > 0 || commitAmend ? h(React.Fragment, null,
          h('input', {
            className: 'as-input as-grow', style: { minWidth: '140px' }, value: commitMsg, disabled: Boolean(busy),
            placeholder: t.cockpitCommitPlaceholder ?? 'Commit message…',
            onChange: e => setCommitMsg(e.target.value), 'data-testid': 'cockpit-commit-input',
          }),
          h('label', { className: 'as-row', style: { gap: '3px', fontSize: '11px', cursor: 'pointer', flex: 'none' } },
            h('input', { type: 'checkbox', checked: commitAmend, disabled: Boolean(busy), onChange: e => setCommitAmend(e.target.checked), 'data-testid': 'cockpit-commit-amend' }),
            h('span', null, t.cockpitAmendLabel ?? 'Amend')),
          h(Button, {
            label: busy === 'suggest' ? (t.loading ?? '…') : `${t.cockpitSuggestCommitBtn ?? 'Suggest'}`,
            small: true, variant: 'ghost', disabled: Boolean(busy),
            onClick: suggestCommit, testId: 'cockpit-suggest-commit',
          }),
          h(Button, {
            label: busy === 'commit' ? (t.loading ?? '…') : (commitAmend ? (t.cockpitAmendCommitBtn ?? 'Amend commit') : (stagedFiles.length > 0
              ? (t.cockpitCommitStagedBtn ? t.cockpitCommitStagedBtn(stagedFiles.length) : `Commit (${stagedFiles.length})`)
              : (t.cockpitStageCommitBtn ?? 'Stage & Commit'))),
            small: true, variant: 'primary', submit: true, disabled: Boolean(busy) || !commitMsg.trim(),
            testId: 'cockpit-commit-btn',
          })) : h(React.Fragment, null,
            h('label', { className: 'as-row', style: { gap: '3px', fontSize: '11px', cursor: 'pointer', flex: 'none' } },
              h('input', { type: 'checkbox', checked: commitAmend, disabled: Boolean(busy), onChange: e => setCommitAmend(e.target.checked), 'data-testid': 'cockpit-commit-amend' }),
              h('span', null, t.cockpitAmendLabel ?? 'Amend')),
            h('span', { className: 'as-grow' })),
        branch?.behind > 0 ? h(Button, {
          label: busy === 'pull' ? (t.loading ?? '…') : `${t.cockpitPullBtn ?? 'Pull'} ↓${branch.behind}`,
          small: true, disabled: Boolean(busy),
          onClick: () => runGitAction('pull', () => call('git.pull', { workspace_id: workspaceId }), t.cockpitPullDone ?? 'Pulled from remote.'),
          testId: 'cockpit-pull-btn',
        }) : null,
        (branch?.ahead > 0 || (branch?.head && branch.head !== 'HEAD' && !branch?.upstream)) ? h(Button, {
          label: busy === 'push' ? (t.loading ?? '…') : (branch?.upstream ? `${t.cockpitPushBtn ?? 'Push'} ↑${branch.ahead}` : `${t.cockpitPushBtn ?? 'Push'} -u`),
          small: true, disabled: Boolean(busy),
          onClick: () => runGitAction('push', () => call('git.push', { workspace_id: workspaceId, set_upstream: !branch?.upstream }), t.cockpitPushDone ?? 'Pushed to remote.'),
          testId: 'cockpit-push-btn',
        }) : null,
        onOpenPrTab && branch?.head && branch.head !== 'HEAD' ? h(Button, {
          label: `${t.cockpitOpenPrBtn ?? 'PR →'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
          onClick: onOpenPrTab, testId: 'cockpit-diff-open-pr',
        }) : null) : null);
  };
}
