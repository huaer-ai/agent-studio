// v1.5/v1.6 Interactive In-Session Diff Viewer (Unified + Split), Per-File Stage/Unstage/Discard,
// Quick Commit/Push & Undoable Turn Git Checkpoints Drawer.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cd` / `CD_`.
import { cdhRenderDiffExpandBar, cdhRenderSplitDiff, createBranchPanel, createCheckpointsSection } from './cockpit-diff-helpers.mjs';
import { cdrgPickLineOrRange, cdrgRenderCommitBar, cdrgRenderUnifiedDiff } from './cockpit-diff-range.mjs';
import { cdrAnnotateUnifiedLines, cdrDeliverPrompt, cdrFormatReviewPrompt, cdrIsDiffPlumbingHeader, cdrLoadReviewDraft, cdrRenderInlineComments, cdrSaveReviewDraft, createDiffReviewBar, createInlineCommentBox } from './cockpit-diff-review.mjs';
import { cghMergeFileList, cghRenderHunkControls, createCommitHistorySection } from './cockpit-git-history.mjs';
import { createStashPanel } from './git-stash-panel.mjs';

const CD_MAX_DIFF_LINES = 400;

export function createCockpitDiffDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const CheckpointsSection = createCheckpointsSection({ React, call, Button });
  const CommitHistorySection = createCommitHistorySection({ React, call, Button });
  const BranchPanel = createBranchPanel({ React, call, Button });
  const StashPanel = createStashPanel({ React, call, Button });
  const DiffReviewBar = createDiffReviewBar({ React, Button });
  const InlineCommentBox = createInlineCommentBox({ React, Button });

  return function CockpitDiffDrawer({ t, workspaceId, initialDiff, diffSource, refreshTick = 0, onSendPrompt, onOpenPrTab, onChanged, onClose }) {
    const [tab, setTab] = useState('changes');
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [checkpoints, setCheckpoints] = useState([]);
    const [cpLoading, setCpLoading] = useState(false);
    const [branchOpen, setBranchOpen] = useState(false);
    const [stashOpen, setStashOpen] = useState(false);
    const [prBinding, setPrBinding] = useState(null);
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
    const [editingCommentId, setEditingCommentId] = useState(null);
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

    const toggleBranches = () => { const next = !branchOpen; setBranchOpen(next); if (next) { setStashOpen(false); void loadBranches(); } };
    useEffect(() => {
      let gone = false;
      setPrBinding(null);
      if (!workspaceId) return undefined;
      void call('pr.list', { environment_id: workspaceId }).then(res => {
        if (gone) return;
        const list = Array.isArray(res?.bindings) ? res.bindings : (Array.isArray(res) ? res : []);
        const open = list.find(b => b && b.state !== 'closed' && b.state !== 'merged') ?? list[0] ?? null;
        setPrBinding(open);
      }).catch(err => { console.debug?.('pr.list unavailable:', err?.message ?? err); });
      return () => { gone = true; };
    }, [workspaceId, refreshTick]);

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
      setCommentTarget(null); setEditingCommentId(null); setFeedback(null); setError(null);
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

    const saveReviewComment = entry => {
      if (editingCommentId) {
        setReviewComments(prev => prev.map(c => (c.id === editingCommentId ? { ...c, body: entry.body, tag: entry.tag || '' } : c)));
        setEditingCommentId(null); setCommentTarget(null);
        return;
      }
      setReviewComments(prev => {
        const maxId = prev.reduce((m, c) => Math.max(m, Number(/^rc-(\d+)$/.exec(String(c?.id ?? ''))?.[1] ?? 0)), commentSeqRef.current);
        commentSeqRef.current = maxId + 1;
        return [...prev, { id: `rc-${commentSeqRef.current}`, ...entry }];
      });
      setCommentTarget(null);
    };
    const startEditComment = c => {
      setEditingCommentId(c.id);
      setCommentTarget({ path: c.path, line: c.line ?? null, ...(c.endLine ? { endLine: c.endLine } : {}), side: c.side ?? 'new', snippet: c.snippet ?? '' });
    };
    const pickDiffLine = (clicked, shiftKey = false, src = null) => { setEditingCommentId(null); setCommentTarget(prev => cdrgPickLineOrRange(prev, clicked, shiftKey, src)); };
    const removeReviewComment = id => { if (editingCommentId === id) { setEditingCommentId(null); setCommentTarget(null); } setReviewComments(prev => prev.filter(c => c.id !== id)); };
    const sendReviewToAgent = async (mode = 'queue') => {
      const targetWs = workspaceId;
      if (sendingReview || reviewComments.length === 0) return;
      const prompt = cdrFormatReviewPrompt(reviewComments);
      if (!prompt) return;
      setSendingReview(true); setError(null); setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, prompt, t, null, mode);
        if (!aliveRef.current || wsIdRef.current !== targetWs) return;
        setReviewComments([]); setCommentTarget(null); setEditingCommentId(null);
        if (out?.message) setFeedback(out.message);
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWs) setError(err); }
      finally { if (aliveRef.current && wsIdRef.current === targetWs) setSendingReview(false); }
    };
    const submitPrReview = async (event, summaryBody) => {
      if (!prBinding?.binding_id || sendingReview) return false;
      const targetWs = workspaceId;
      setSendingReview(true); setError(null); setFeedback(null);
      try {
        const res = await call('pr.review.submit', {
          binding_id: prBinding.binding_id, event,
          ...(summaryBody ? { body: summaryBody } : {}),
          ...(prBinding.last_head_sha ? { expected_head_sha: prBinding.last_head_sha } : {}),
          comments: reviewComments.map(c => ({
            path: c.path, body: `${c.tag ? `[${String(c.tag).toUpperCase()}] ` : ''}${c.body}`,
            ...(c.line ? { line: c.line } : {}), ...(c.endLine ? { end_line: c.endLine } : {}), ...(c.side ? { side: c.side } : {}),
          })),
        });
        if (!aliveRef.current || wsIdRef.current !== targetWs) return true;
        setReviewComments([]); setCommentTarget(null); setEditingCommentId(null);
        setFeedback(`PR #${prBinding.pr_number} review (${res?.event ?? event}) submitted.`);
        return true;
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWs) setError(err); return false; }
      finally { if (aliveRef.current && wsIdRef.current === targetWs) setSendingReview(false); }
    };
    const jumpToCommentFile = path => { const match = files.find(it => it.path === path); if (match && selectedPath !== match.path) toggleFile(match); };
    const editingItem = editingCommentId ? reviewComments.find(c => c.id === editingCommentId) : null;
    const renderLineComments = list => cdrRenderInlineComments(h, Button, list, removeReviewComment, t, startEditComment);
    const renderComposer = () => h(InlineCommentBox, {
      t, target: commentTarget, initialBody: editingItem?.body ?? '', initialTag: editingItem?.tag ?? '',
      isEditing: Boolean(editingItem), onSave: saveReviewComment,
      onCancel: () => { setCommentTarget(null); setEditingCommentId(null); },
    });
    const makeHunkControls = f => hi => cghRenderHunkControls(h, Button, {
      t, path: f.path, hunkIndex: hi, isStaged: diffScope === 'staged' || (f.staged && !f.unstaged),
      isUntracked: f.untracked, busy, confirmRevertKey: confirmHunkRevert,
      onConfirmRevert: setConfirmHunkRevert, onCancelRevert: () => setConfirmHunkRevert(null),
      onApplyHunk: (p, idx2, act, conf) => { setConfirmHunkRevert(null); void runGitAction(`hunk:${act}:${idx2}`, () => call('git.hunk.apply', { workspace_id: workspaceId, path: p, hunk_index: idx2, action: act, ...(conf ? { confirm: true } : {}) }).then(r => r?.status ?? r)); },
    });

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
        isRepo ? h('button', {
          type: 'button', className: 'as-chip as-topo-linkchip', 'aria-expanded': String(stashOpen),
          onClick: () => { setStashOpen(v => !v); setBranchOpen(false); }, 'data-testid': 'cockpit-stash-toggle',
        }, `Stash ${stashOpen ? '▴' : '▾'}`) : null,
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
        t, comments: reviewComments, sending: sendingReview, prBinding,
        onSend: mode => void sendReviewToAgent(mode), onSubmitPrReview: submitPrReview,
        onRemove: removeReviewComment, onEdit: startEditComment,
        onClear: () => { setReviewComments([]); setCommentTarget(null); setEditingCommentId(null); },
        onJumpFile: jumpToCommentFile,
      }) : null,
      branchOpen && isRepo ? h(BranchPanel, {
        t, workspaceId, branches, loading: branchesLoading, busy, setBusy,
        onSwitched: async st => { setBranchOpen(false); if (st?.repository !== undefined) setStatus(st); else await loadStatus(false); setSelectedPath(null); setFileDiff(null); await onChanged?.(true); },
        onError: setError, onFeedback: setFeedback,
      }) : null,
      stashOpen && isRepo ? h(StashPanel, {
        t, workspaceId, busy, setBusy,
        onMutated: async st => { if (st?.repository !== undefined) setStatus(st); else await loadStatus(false); setSelectedPath(null); setFileDiff(null); await onChanged?.(true); },
        onError: setError, onFeedback: setFeedback,
      }) : null,

      !isRepo ? h('div', { className: 'as-muted' }, t.cockpitNotGitRepo ?? 'Not a Git repository.')
        : tab === 'history'
          ? h(CommitHistorySection, {
              t, workspaceId, onSendPrompt, onError: setError, onFeedback: setFeedback,
              onMutated: async st => { if (st?.repository !== undefined) setStatus(st); else await loadStatus(false); await onChanged?.(true); },
            })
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
                      h(Button, {
                        label: '¶', small: true, variant: 'ghost', title: t.diffFileCommentBtn ?? 'Comment on file', disabled: Boolean(busy),
                        onClick: () => {
                          if (!expanded) toggleFile(f);
                          setEditingCommentId(null);
                          setCommentTarget({ path: f.path, line: null, side: 'file', snippet: '' });
                        },
                        testId: `cockpit-file-comment-${f.path}`,
                      }),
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
                      : shownLines.length === 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                          renderLineComments(reviewComments.filter(c => c.path === f.path && !c.line)),
                          commentTarget && commentTarget.path === f.path && !commentTarget.line ? renderComposer() : null,
                          h('div', { className: 'as-muted', style: { padding: '6px 8px' } }, t.cockpitDiffEmpty ?? 'No text diff available.'))
                      : h(React.Fragment, null,
                          h('div', { className: 'as-muted', style: { fontSize: '11px', marginBottom: '4px' } }, t.diffReviewHint ?? 'Click any diff line to comment (Shift+click for multi-line range).'),
                          diffMode === 'split'
                            ? cdhRenderSplitDiff(h, shownLines, {
                                clipped: linesClipped, truncatedLabel: t.cockpitDiffTruncated ?? '… (diff truncated)',
                                filePath: f.path, comments: reviewComments, activeTarget: commentTarget,
                                onPickLine: pickDiffLine, renderComments: renderLineComments, renderComposer, renderHunkControls: makeHunkControls(f),
                              })
                            : cdrgRenderUnifiedDiff(h, Button, {
                                t, filePath: f.path, annotatedLines, linesClipped, reviewComments, commentTarget,
                                onPickLine: pickDiffLine, renderComments: renderLineComments, renderComposer, renderHunkControls: makeHunkControls(f),
                              }),
                          cdhRenderDiffExpandBar(h, Button, {
                            shownCount: shownLines.length, totalCount: rawLines.length, serverTruncated: fileDiff?.truncated === true, t,
                            onMore: () => setDiffLineLimit(n => n + CD_MAX_DIFF_LINES),
                            onAll: () => setDiffLineLimit(Math.max(rawLines.length, CD_MAX_DIFF_LINES)),
                          }))) : null);
              }))),

      tab === 'changes' && isRepo ? cdrgRenderCommitBar(h, React.Fragment, Button, {
        t, files, stagedFiles, branch, busy, commitMsg, setCommitMsg, commitAmend, setCommitAmend,
        submitCommit, suggestCommit, onOpenPrTab,
        onPull: () => runGitAction('pull', () => call('git.pull', { workspace_id: workspaceId }), t.cockpitPullDone ?? 'Pulled from remote.'),
        onPush: () => runGitAction('push', () => call('git.push', { workspace_id: workspaceId, set_upstream: !branch?.upstream }), t.cockpitPushDone ?? 'Pushed to remote.'),
      }) : null);
  };
}
