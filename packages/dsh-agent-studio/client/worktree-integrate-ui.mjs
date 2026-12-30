// Visual multi-worktree conflict preflight & checkpoint-backed atomic integration panel for Super Agent Workbench.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `wti` / `WTI_`.
import { buildWorktreeConflictPrompt, createRunRetryBar, createSuperAgentLauncherPanel } from './super-agent-launcher-ui.mjs';
import { createAutoCheckConfigPanel, createMissionBoardCard } from './mission-board-ui.mjs';
export { createMissionBoardCard, createRunRetryBar };

function wtiFormatNextSteps(t, resume) {
  if (!resume || typeof resume !== 'object') return [];
  if (typeof t?.saNextSteps === 'function') {
    const unread = Array.isArray(resume.unread_terminal_runs) ? resume.unread_terminal_runs : [];
    const prs = Array.isArray(resume.active_prs) ? resume.active_prs : [];
    const steps = t.saNextSteps({
      approvals: Array.isArray(resume.pending_approvals) ? resume.pending_approvals.length : 0,
      running: Array.isArray(resume.running_runs) ? resume.running_runs.length : 0,
      unreadFailed: unread.filter(r => r?.state === 'failed' || r?.state === 'interrupted').length,
      worktrees: Array.isArray(resume.active_worktrees) ? resume.active_worktrees.length : 0,
      failingPrs: prs.filter(p => p?.ci_state === 'failed' || p?.ci_state === 'failing').length,
    });
    if (Array.isArray(steps) && steps.length > 0) return steps;
  }
  return Array.isArray(resume.recommended_next_steps) ? resume.recommended_next_steps : [];
}

function wtiRenderDiffPatch(h, patch) {
  const lines = String(patch ?? '').split('\n');
  return h('pre', {
    className: 'as-mono',
    'data-testid': 'wti-diff-preview',
    style: {
      margin: '4px 0 0', padding: '6px 8px', maxHeight: '220px', overflow: 'auto',
      borderRadius: '6px', background: 'var(--as-layer)', border: '1px solid var(--as-soft)',
      fontSize: '11px', lineHeight: '1.45', whiteSpace: 'pre',
    },
  }, ...lines.map((line, i) => {
    const color = line.startsWith('+') && !line.startsWith('+++ ')
      ? 'var(--as-ok, #30a46c)'
      : line.startsWith('-') && !line.startsWith('--- ')
        ? 'var(--as-danger, #e5484d)'
        : line.startsWith('@@')
          ? 'var(--as-accent, #3b82f6)'
          : undefined;
    return h('div', { key: i, style: color ? { color } : undefined }, line || ' ');
  }));
}

function wtiDefaultTargetId(workspaces = []) {
  const derivedParents = new Set(workspaces.filter(w => w && w.branch && w.parent_repo_root).map(w => w.parent_repo_root));
  const withDerived = derivedParents.size > 0
    ? workspaces.find(w => w && !w.branch && w.remote_root && derivedParents.has(w.remote_root))
    : null;
  const nonWt = withDerived ?? workspaces.find(w => w && !w.branch);
  return (nonWt ?? workspaces[0])?.workspace_id ?? '';
}

function wtiDefaultSourceIds(workspaces = [], targetId = '') {
  const target = workspaces.find(w => w && w.workspace_id === targetId);
  const derived = workspaces.filter(w => w && w.workspace_id !== targetId && Boolean(w.branch));
  if (derived.length === 0) return [];
  if (target?.remote_root) {
    const matching = derived.filter(w => w.parent_repo_root === target.remote_root);
    if (matching.length > 0) return matching.map(w => w.workspace_id);
  }
  return derived.map(w => w.workspace_id);
}

export function createWorktreeIntegratePanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect } = React;

  return function WorktreeIntegratePanel({ t, workspaces = [], onSendPrompt, onDone, onClose }) {
    const list = Array.isArray(workspaces) ? workspaces : [];
    const [targetId, setTargetId] = useState(() => wtiDefaultTargetId(list));
    const [sourceIds, setSourceIds] = useState(() => wtiDefaultSourceIds(list, wtiDefaultTargetId(list)));
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [preflight, setPreflight] = useState(null);
    const [applied, setApplied] = useState(null);
    const [openDiffKey, setOpenDiffKey] = useState(null);
    const [resolveSent, setResolveSent] = useState(false);
    const [excludedFiles, setExcludedFiles] = useState(() => new Set());
    const [fileResolutions, setFileResolutions] = useState(() => ({}));
    const [cleanupNote, setCleanupNote] = useState(null);
    const [skippedCleanupIds, setSkippedCleanupIds] = useState([]);
    const [confirmForceCleanup, setConfirmForceCleanup] = useState(false);
    const [showOtherWs, setShowOtherWs] = useState(false);

    useEffect(() => {
      if (!list.some(w => w.workspace_id === targetId)) {
        const nextTarget = wtiDefaultTargetId(list);
        setTargetId(nextTarget);
        setSourceIds(wtiDefaultSourceIds(list, nextTarget));
      }
    }, [list.map(w => w.workspace_id).join(',')]);

    const resetState = () => { setPreflight(null); setApplied(null); setExcludedFiles(new Set()); setFileResolutions({}); setCleanupNote(null); setSkippedCleanupIds([]); setConfirmForceCleanup(false); };
    const toggleSource = id => { resetState(); setSourceIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])); };
    const changeTarget = next => { setTargetId(next); resetState(); setSourceIds(wtiDefaultSourceIds(list, next)); };

    const buildFileSelections = () => {
      if (!preflight?.per_worktree || excludedFiles.size === 0) return undefined;
      const sel = {};
      for (const w of preflight.per_worktree) {
        const kept = (w.files ?? []).filter(p => !excludedFiles.has(`${w.workspace_id}:${p}`));
        sel[w.workspace_id] = kept;
      }
      return sel;
    };

    const toggleFile = (wsId, path) => {
      const key = `${wsId}:${path}`;
      setExcludedFiles(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };

    const runIntegrate = async (dryRun, resolutionsOverride = null) => {
      if (busy || !targetId || sourceIds.length === 0) return;
      setBusy(dryRun ? 'preflight' : 'apply');
      setError(null);
      try {
        const fileSelections = buildFileSelections();
        const activeResolutions = resolutionsOverride ?? fileResolutions;
        const hasRes = activeResolutions && Object.keys(activeResolutions).length > 0;
        const res = await call('workspace.worktree.integrate', {
          target_workspace_id: targetId,
          source_workspace_ids: sourceIds,
          dry_run: dryRun,
          ...(dryRun ? { include_diffs: true } : {}),
          ...(fileSelections ? { file_selections: fileSelections } : {}),
          ...(hasRes ? { file_resolutions: activeResolutions } : {}),
        });
        if (dryRun) {
          setPreflight(res);
          setApplied(null);
          setOpenDiffKey(null);
          setResolveSent(false);
          setCleanupNote(null);
        } else {
          setApplied(res);
          setPreflight(null);
          setExcludedFiles(new Set());
          setFileResolutions({});
          await onDone?.();
        }
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const pickFileResolution = (path, spec) => {
      const next = { ...fileResolutions };
      if (!spec) delete next[path];
      else next[path] = spec;
      setFileResolutions(next);
      void runIntegrate(true, next);
    };

    const cleanupMerged = async () => {
      const ids = (applied?.merged_worktrees ?? []).map(m => m.workspace_id).filter(Boolean);
      if (busy || ids.length === 0) return;
      setBusy('cleanup');
      setError(null);
      setConfirmForceCleanup(false);
      try {
        const res = await call('workspace.worktree.batch_remove', { workspace_ids: ids, dry_run: false });
        const removedCount = Array.isArray(res?.removed) ? res.removed.length : (res?.removed_count ?? 0);
        const skippedList = Array.isArray(res?.skipped) ? res.skipped : [];
        const skippedIds = skippedList.map(s => s?.workspace_id).filter(Boolean);
        setSkippedCleanupIds(skippedIds);
        setCleanupNote(skippedIds.length > 0
          ? (typeof t.saIntegrateCleanupSkipped === 'function' ? t.saIntegrateCleanupSkipped(removedCount, skippedIds.length) : `Removed ${removedCount} clean worktree(s); skipped ${skippedIds.length} dirty/unpushed.`)
          : (typeof t.saIntegrateCleanupDone === 'function' ? t.saIntegrateCleanupDone(removedCount) : `Removed ${removedCount} clean merged worktree(s).`));
        await onDone?.();
      } catch (err) { setError(err); } finally { setBusy(null); }
    };

    const forceCleanupSkipped = async () => {
      if (busy || skippedCleanupIds.length === 0) return;
      setBusy('force-cleanup'); setError(null); setConfirmForceCleanup(false);
      let okCount = 0;
      const remaining = [...skippedCleanupIds];
      try {
        for (const wid of skippedCleanupIds) {
          await call('workspace.worktree.settle', { workspace_id: wid, action: 'discard_and_remove', force_remove: true });
          okCount += 1;
          const idx = remaining.indexOf(wid);
          if (idx >= 0) remaining.splice(idx, 1);
        }
        setSkippedCleanupIds([]);
        setCleanupNote(typeof t.saIntegrateCleanupDone === 'function' ? t.saIntegrateCleanupDone(okCount) : `Removed ${okCount} merged worktree(s).`);
        await onDone?.();
      } catch (err) { setSkippedCleanupIds(remaining); setError(err); } finally { setBusy(null); }
    };

    const candidates = list
      .filter(w => w.workspace_id !== targetId)
      .sort((a, b) => Number(Boolean(b.branch)) - Number(Boolean(a.branch)));
    const derivedCandidates = candidates.filter(w => Boolean(w.branch));
    const otherCandidates = candidates.filter(w => !w.branch);
    const hasDerived = derivedCandidates.length > 0;
    const shownCandidates = (hasDerived && !showOtherWs)
      ? derivedCandidates.concat(otherCandidates.filter(w => sourceIds.includes(w.workspace_id)))
      : candidates;
    const hiddenOtherCount = candidates.length - shownCandidates.length;
    if (list.length < 2) {
      return h('div', { className: 'as-note', style: { marginTop: '6px' }, 'data-testid': 'wti-panel' },
        h('div', { className: 'as-muted' }, t.saIntegrateNeedTwo ?? 'Connect at least 2 workspaces (target + 1 derived worktree) to integrate patches.'));
    }

    return h('div', { className: 'as-card', style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' }, 'data-testid': 'wti-panel' },
      h('div', { className: 'as-head' },
        h('strong', { style: { fontSize: '12px' } }, `🔀 ${t.saIntegrateBtn ?? 'Integrate worktrees'}`),
        h('span', { className: 'as-grow' }),
        onClose ? h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'wti-close' }) : null),
      h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
        h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.saIntegrateTarget ?? 'Target'}:`),
        h('select', {
          className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '12px' },
          value: targetId, onChange: e => changeTarget(e.target.value), 'data-testid': 'wti-target-select',
        }, ...list.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.name}${w.branch ? ` (⎇ ${w.branch})` : ''}`)))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('span', { className: 'as-muted', style: { fontSize: '11.5px' } }, `${t.saIntegrateSources ?? 'Source worktrees'}:`),
        !hasDerived ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'wti-no-derived-hint' },
          t.saIntegrateNoDerived ?? 'No derived worktrees yet. Spawn a worktree (🌿) or launch Quick Orchestrate (🚀) first, or manually check another workspace below.') : null,
        h('div', { className: 'as-chips' },
          ...shownCandidates.map(w => {
            const checked = sourceIds.includes(w.workspace_id);
            const prefix = w.branch ? '🌿 ' : (w.kind === 'sandbox' ? '🔒 ' : '📁 ');
            return h('label', {
              key: w.workspace_id, className: 'as-chip', style: { cursor: 'pointer', gap: '4px' },
              'data-tone': checked ? 'ok' : undefined,
            },
              h('input', { type: 'checkbox', checked, onChange: () => toggleSource(w.workspace_id) }),
              `${prefix}${w.name}${w.branch ? ` · ⎇ ${w.branch}` : ''}`);
          }),
          hasDerived && otherCandidates.length > 0 ? h(Button, {
            label: showOtherWs ? (t.saIntegrateHideOtherWsBtn ?? 'Hide other workspaces') : (t.saIntegrateOtherWsBtn ? t.saIntegrateOtherWsBtn(hiddenOtherCount) : `Other workspaces (+${hiddenOtherCount})`),
            small: true, variant: 'ghost', onClick: () => setShowOtherWs(v => !v), testId: 'wti-toggle-other-ws',
          }) : null)),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: busy === 'preflight' ? '…' : `🔍 ${t.saIntegratePreflight ?? 'Preflight check'}`,
          small: true, disabled: Boolean(busy) || !targetId || sourceIds.length === 0,
          onClick: () => runIntegrate(true), testId: 'wti-preflight-btn',
        }),
        h(Button, {
          label: busy === 'apply' ? '…' : `✓ ${t.saIntegrateApply ?? 'Apply with checkpoint'}`,
          small: true, variant: 'primary',
          disabled: Boolean(busy) || !preflight?.can_apply_cleanly,
          onClick: () => runIntegrate(false), testId: 'wti-apply-btn',
        })),
      error ? h(Problem, { t, error, testId: 'wti-error' }) : null,
      preflight ? h('div', { className: 'as-note', 'data-tone': preflight.can_apply_cleanly ? 'ok' : 'bad', 'data-testid': 'wti-preflight-result' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { style: { flex: '1 1 auto' } }, preflight.can_apply_cleanly
            ? `${typeof t.saIntegrateClean === 'function' ? t.saIntegrateClean(preflight.total_files ?? 0) : `${t.saIntegrateClean ?? 'Ready to apply cleanly'} (${preflight.total_files ?? 0} files)`}${preflight.merge_mode === '3way' ? (t.saIntegrate3WayNote ?? ' (3-way merge)') : ''}`
            : (typeof t.saIntegrateOverlap === 'function' ? t.saIntegrateOverlap((preflight.overlaps ?? []).filter(o => !o.auto_mergeable).length, preflight.conflicts?.length ?? 0) : `${t.saIntegrateOverlap ?? 'Conflicts or overlapping files detected'} (${preflight.overlaps?.length ?? 0} overlaps, ${preflight.conflicts?.length ?? 0} conflicts)`)),
          !preflight.can_apply_cleanly && typeof onSendPrompt === 'function' ? h(Button, {
            label: `🤝 ${t.saIntegrateResolveBtn ?? 'Ask Super Agent to resolve'}`,
            small: true, variant: 'primary',
            onClick: async () => {
              const targetName = list.find(w => w.workspace_id === targetId)?.name ?? targetId;
              const zh = typeof t?.saIntegrateResolveBtn === 'string' && /[\u4e00-\u9fff]/.test(t.saIntegrateResolveBtn);
              setError(null);
              try {
                const res = await onSendPrompt(buildWorktreeConflictPrompt({ preflight, targetName, zh }), 'queue');
                if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to deliver conflict prompt');
                setResolveSent(true);
              } catch (err) { setError(err); }
            },
            testId: 'wti-resolve-conflict-btn',
          }) : null),
        resolveSent ? h('div', { className: 'as-muted', style: { fontSize: '11.5px', marginTop: '3px' }, 'data-testid': 'wti-resolve-sent' },
          t.saIntegrateResolveSent ?? 'Sent conflict details to Super Agent.') : null,
        Array.isArray(preflight.overlaps) && preflight.overlaps.length > 0
          ? h('div', { className: 'as-mono', style: { fontSize: '11px', marginTop: '3px' } },
              preflight.overlaps.slice(0, 6).map(o => `${o.path} (${o.workspace_ids.length}×)`).join(', ')) : null,
        Array.isArray(preflight.per_worktree) && preflight.per_worktree.length > 0
          ? (() => {
              const overlapByPath = new Map((preflight.overlaps ?? []).map(o => [o.path, o]));
              return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '5px' } },
                ...preflight.per_worktree.map(w => {
                  const diffs = Array.isArray(w.file_diffs) ? w.file_diffs : [];
                  return h('div', {
                    key: w.workspace_id,
                    style: { paddingTop: '4px', borderTop: '1px solid var(--as-soft)' },
                    'data-testid': `wti-wt-${w.workspace_id}`,
                  },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', flexWrap: 'wrap' } },
                      h('strong', { className: 'as-mono' }, w.name),
                      w.branch ? h('span', { className: 'as-chip as-mono' }, `⎇ ${w.branch}`) : null,
                      h('span', { className: 'as-muted as-mono' }, `${t.cpFilesCount ? t.cpFilesCount(w.files?.length ?? 0) : `${w.files?.length ?? 0}f`} ${w.check_ok ? '✓' : '✗'}`),
                      w.check_error ? h('span', { style: { color: 'var(--as-danger, #e5484d)' } }, w.check_error) : null),
                    diffs.length === 0
                      ? h('div', { className: 'as-muted', style: { fontSize: '11px', marginTop: '2px' } }, t.saIntegrateNoChanges ?? 'No pending changes')
                      : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '3px' } },
                          ...diffs.map(fd => {
                            const key = `${w.workspace_id}:${fd.path}`;
                            const isOpen = openDiffKey === key;
                            const ov = overlapByPath.get(fd.path) ?? null;
                            const resSpec = fileResolutions?.[fd.path] ?? null;
                            const needsResolve = Boolean((ov && !ov.auto_mergeable) || !w.check_ok);
                            const included = !(excludedFiles?.has?.(key));
                            return h('div', { key },
                              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', minWidth: 0, flexWrap: 'wrap', opacity: included ? 1 : 0.5 } },
                                h('input', {
                                  type: 'checkbox', checked: included,
                                  onChange: () => toggleFile(w.workspace_id, fd.path),
                                  'data-testid': `wti-file-check-${w.workspace_id}-${fd.path}`,
                                }),
                                h('span', { className: 'as-mono as-name', title: fd.path }, fd.path),
                                fd.status === 'untracked' ? h('span', { className: 'as-chip', 'data-tone': 'ok', style: { flex: 'none' } }, t.saIntegrateNewTag ?? 'new') : null,
                                resSpec ? h('span', {
                                  className: 'as-chip', 'data-tone': (resSpec.action === 'keep_target' || resSpec.workspace_id === w.workspace_id) ? 'ok' : undefined,
                                  style: { flex: 'none' }, 'data-testid': `wti-resolved-${w.workspace_id}`,
                                },
                                  resSpec.action === 'keep_target'
                                    ? `✓ ${t.saIntegrateResolvedTarget ?? 'Keeping target'}`
                                    : (resSpec.workspace_id === w.workspace_id ? `✓ ${t.saIntegrateResolvedSource ?? 'Using source'}` : `· ${t.saIntegrateSkippedOther ?? 'Skipped (other source)'}`)) : null,
                                !resSpec && ov ? h('span', {
                                  className: 'as-chip', 'data-tone': ov.auto_mergeable ? 'ok' : 'bad', style: { flex: 'none' },
                                }, ov.auto_mergeable ? (t.saIntegrateAuto3WayTag ?? 'auto-3way') : (t.saIntegrateOverlapTag ?? 'overlap')) : null,
                                needsResolve && !resSpec ? h(React.Fragment, null,
                                  h(Button, {
                                    label: t.saIntegrateUseSourceBtn ?? 'Use source', small: true, variant: 'ghost', disabled: Boolean(busy),
                                    onClick: () => pickFileResolution(fd.path, { action: 'use_source', workspace_id: w.workspace_id }),
                                    testId: `wti-use-source-${w.workspace_id}`,
                                  }),
                                  h(Button, {
                                    label: t.saIntegrateKeepTargetBtn ?? 'Keep target', small: true, variant: 'ghost', disabled: Boolean(busy),
                                    onClick: () => pickFileResolution(fd.path, { action: 'keep_target' }),
                                    testId: `wti-keep-target-${w.workspace_id}`,
                                  })) : null,
                                resSpec ? h(Button, {
                                  label: t.saIntegrateUndoResBtn ?? 'Undo', small: true, variant: 'ghost', disabled: Boolean(busy),
                                  onClick: () => pickFileResolution(fd.path, null),
                                  testId: `wti-undo-res-${w.workspace_id}`,
                                }) : null,
                                h('span', { className: 'as-muted as-mono', style: { flex: 'none', whiteSpace: 'nowrap' } }, `+${fd.additions ?? 0}/-${fd.deletions ?? 0}`),
                                h(Button, {
                                  label: isOpen ? (t.saIntegrateDiffHide ?? 'Hide diff') : (t.saIntegrateDiffShow ?? 'Diff'),
                                  small: true, variant: 'ghost',
                                  onClick: () => setOpenDiffKey(isOpen ? null : key),
                                  testId: `wti-file-diff-btn-${w.workspace_id}`,
                                })),
                              isOpen ? wtiRenderDiffPatch(h, fd.patch) : null);
                          })));
                }));
            })() : null) : null,
      applied ? h('div', { className: 'as-note', 'data-tone': 'ok', 'data-testid': 'wti-applied-result' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { style: { flex: '1 1 auto' } }, typeof t.saIntegrateDone === 'function'
            ? t.saIntegrateDone(applied.applied_files?.length ?? 0, applied.backup_checkpoint?.short_oid ?? '')
            : `${t.saIntegrateDone ?? 'Integrated cleanly'}: ${(applied.applied_files?.length ?? 0)} files${applied.backup_checkpoint?.short_oid ? ` · checkpoint ${applied.backup_checkpoint.short_oid}` : ''}`),
          Array.isArray(applied.merged_worktrees) && applied.merged_worktrees.length > 0 && !cleanupNote ? h(Button, {
            label: busy === 'cleanup' ? '…' : `🧹 ${t.saIntegrateCleanupBtn ?? 'Clean merged worktrees'}`,
            small: true, variant: 'ghost', disabled: Boolean(busy),
            onClick: cleanupMerged, testId: 'wti-cleanup-merged-btn',
          }) : null),
        cleanupNote ? h('div', { className: 'as-row', style: { fontSize: '11.5px', marginTop: '4px', gap: '6px', flexWrap: 'wrap' }, 'data-testid': 'wti-cleanup-done' },
          h('span', { className: 'as-muted as-grow' }, cleanupNote),
          skippedCleanupIds.length > 0 && !confirmForceCleanup ? h(Button, {
            label: t.saIntegrateForceCleanupBtn ? t.saIntegrateForceCleanupBtn(skippedCleanupIds.length) : `Force discard ${skippedCleanupIds.length} merged`,
            small: true, danger: true, disabled: Boolean(busy), onClick: () => setConfirmForceCleanup(true), testId: 'wti-cleanup-force-btn',
          }) : null,
          skippedCleanupIds.length > 0 && confirmForceCleanup ? h(React.Fragment, null,
            h(Button, { label: t.saIntegrateForceCleanupConfirm ? t.saIntegrateForceCleanupConfirm(skippedCleanupIds.length) : `Confirm (${skippedCleanupIds.length})?`, small: true, danger: true, disabled: Boolean(busy), onClick: forceCleanupSkipped, testId: 'wti-cleanup-force-confirm' }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmForceCleanup(false) })) : null) : null) : null);
  };
}

export function createSuperAgentFleetCard({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;
  const WorktreeIntegratePanel = createWorktreeIntegratePanel({ React, call, Button, Problem });
  const SuperAgentLauncherPanel = createSuperAgentLauncherPanel({ React, Button });
  const MissionBoardCard = createMissionBoardCard({ React, call, Button, Problem });
  const AutoCheckConfigPanel = createAutoCheckConfigPanel({ React, call, Button, Problem });

  return function SuperAgentFleetCard({ t, fleet, resume, runScope, onScopeChange, onOpenWorkspace, onSendPrompt, onRefresh }) {
    const [activeTool, setActiveTool] = useState(null); // 'integrate' | 'launcher' | 'autocheck' | null
    const [markingRead, setMarkingRead] = useState(false);
    const [markErr, setMarkErr] = useState(null);
    if (!fleet) return null;
    const wsList = Array.isArray(fleet.workspaces) ? fleet.workspaces : [];
    const nextSteps = wtiFormatNextSteps(t, resume);
    const unreadIds = (Array.isArray(resume?.unread_terminal_runs) ? resume.unread_terminal_runs : []).map(r => r?.run_id).filter(Boolean);
    const canIntegrate = wsList.length >= 2;
    const fleetRunCount = Array.isArray(resume?.recent_runs) ? resume.recent_runs.length : null;
    const estCost = Number(fleet.fleet_estimated_cost_usd ?? 0) || 0;
    const repCost = Number(fleet.fleet_cost_usd ?? 0) || 0;
    const hardCap = fleet.hard_cost_usd === undefined ? 25 : Number(fleet.hard_cost_usd);
    const budgetText = `$${repCost.toFixed(2)}${estCost >= 0.005 ? (typeof t.saBudgetEstSuffix === 'function' ? t.saBudgetEstSuffix(estCost) : ` +~$${estCost.toFixed(2)} est`) : ''}${hardCap > 0 ? ` / $${hardCap}` : ''}`;
    const budgetTip = estCost > 0
      ? (typeof t.saCostEstimatedTotalTip === 'function' ? t.saCostEstimatedTotalTip(repCost, estCost) : `Reported $${repCost.toFixed(3)} + est ~$${estCost.toFixed(3)}`)
      : undefined;

    const markAllUnread = async () => {
      if (markingRead || unreadIds.length === 0) return;
      setMarkingRead(true); setMarkErr(null);
      try { await call('inbox.settle', { run_ids: unreadIds }); await onRefresh?.(); }
      catch (err) { setMarkErr(err); } finally { setMarkingRead(false); }
    };

    const triggerResume = () => {
      if (typeof onSendPrompt !== 'function') return;
      void onSendPrompt(t.saResumePrompt ?? 'Please call studio_super_agent_resume to inspect active/unread runs, pending approvals, and derived worktrees, summarize current progress, and continue or propose next steps.', 'queue');
    };

    return h(React.Fragment, null,
      h('div', { className: 'as-card', style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' }, 'data-testid': 'wb-super-agent-fleet' },
        h('div', { className: 'as-head', style: { gap: '6px', flexWrap: 'wrap' } },
          h('div', { className: 'as-seg', role: 'group', 'aria-label': t.saScopeFleet ?? 'Scope' },
            h(Button, { label: t.saScopeSession ?? 'Session', small: true, pressed: runScope === 'session', onClick: () => onScopeChange('session'), testId: 'sa-scope-session' }),
            h(Button, { label: `${t.saScopeFleet ?? 'Fleet'}${fleetRunCount !== null ? ` (${fleetRunCount})` : ''}`, small: true, pressed: runScope === 'fleet', onClick: () => onScopeChange('fleet'), testId: 'sa-scope-fleet' })),
          h('span', { className: 'as-grow' }),
          typeof onSendPrompt === 'function' ? h(Button, { label: `🚀 ${t.saLaunchBtn ?? 'Orchestrate'}`, small: true, variant: activeTool === 'launcher' ? 'primary' : 'ghost', onClick: () => setActiveTool(v => (v === 'launcher' ? null : 'launcher')), testId: 'sa-toggle-launcher' }) : null,
          canIntegrate ? h(Button, { label: `🔀 ${t.saIntegrateBtn ?? 'Integrate'}`, small: true, variant: activeTool === 'integrate' ? 'primary' : 'ghost', onClick: () => setActiveTool(v => (v === 'integrate' ? null : 'integrate')), testId: 'sa-toggle-integrate' }) : null,
          wsList.length > 0 ? h(Button, { label: `⚡ ${t.acToggleBtn ?? 'Auto-Check'}`, small: true, variant: activeTool === 'autocheck' ? 'primary' : 'ghost', onClick: () => setActiveTool(v => (v === 'autocheck' ? null : 'autocheck')), testId: 'sa-toggle-autocheck' }) : null,
          typeof onSendPrompt === 'function' && nextSteps.length > 0 ? h(Button, { label: `↻ ${t.saResumeBtn ?? 'Resume pending'}`, small: true, variant: 'ghost', onClick: triggerResume, testId: 'sa-resume-prompt-btn' }) : null),
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-chip', 'data-tone': fleet.hosts_ready > 0 ? 'ok' : 'warn' }, t.cockpitSuperAgentHosts ? t.cockpitSuperAgentHosts(fleet.hosts_ready, fleet.hosts_total) : `${fleet.hosts_ready}/${fleet.hosts_total} hosts`),
          h('span', { className: 'as-chip' }, t.cockpitSuperAgentWorkspaces ? t.cockpitSuperAgentWorkspaces(fleet.workspaces_connected, fleet.sandboxes_connected) : `${fleet.workspaces_connected} envs`),
          h('span', { className: 'as-chip as-mono' }, t.cockpitSuperAgentSlots ? t.cockpitSuperAgentSlots(fleet.active_runs, fleet.max_concurrent_runs) : `Slots ${fleet.active_runs}/${fleet.max_concurrent_runs}`),
          h('span', { className: 'as-chip as-mono', title: budgetTip, 'data-tone': fleet.hard_budget_reached ? 'bad' : (fleet.soft_budget_reached ? 'warn' : undefined) }, budgetText)),
        wsList.length > 0 ? h('div', { className: 'as-chips' },
          ...wsList.map(w => h('button', {
            key: w.workspace_id, type: 'button', className: 'as-btn as-btn-small as-btn-ghost',
            title: `${w.host_name ? `${w.host_name} / ` : ''}${w.name}${w.branch ? ` (${w.branch})` : ''}`,
            disabled: !w.dsh_workspace_id || !onOpenWorkspace, onClick: () => onOpenWorkspace?.(w),
          }, `${w.kind === 'sandbox' ? '🔒 ' : '📁 '}${w.name}${w.branch ? ` · ⎇ ${w.branch}` : ''}`))) : null,
        nextSteps.length > 0 ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { className: 'as-muted', style: { fontSize: '11.5px', flex: '1 1 auto' }, 'data-testid': 'sa-next-steps' }, nextSteps.slice(0, 2).join(' · ')),
          unreadIds.length > 0 ? h(Button, { label: markingRead ? '…' : `✓ ${t.saMarkAllReadBtn ?? 'Mark read'}`, small: true, variant: 'ghost', disabled: markingRead, onClick: markAllUnread, testId: 'sa-mark-read-btn' }) : null) : null,
        markErr ? h(Problem, { t, error: markErr, testId: 'sa-mark-read-error' }) : null),
      activeTool === 'launcher' ? h(SuperAgentLauncherPanel, { t, workspaces: wsList, onSendPrompt, onClose: () => setActiveTool(null) }) : null,
      activeTool === 'integrate' ? h(WorktreeIntegratePanel, { t, workspaces: wsList, onSendPrompt, onDone: onRefresh, onClose: () => setActiveTool(null) }) : null,
      activeTool === 'autocheck' ? h(AutoCheckConfigPanel, { t, workspaces: wsList, onClose: () => setActiveTool(null) }) : null,
      Array.isArray(resume?.missions) && resume.missions.length > 0 ? h(MissionBoardCard, { t, missions: resume.missions, onRefresh }) : null);
  };
}
