// v1.6 / Wave AA1: Split (Side-by-Side) Diff Parser/Renderer (with syntax + word diff) & Turn Checkpoints / Branch Panel.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cdh` / `CDH_`.
import { cdsComputeWordDiff, cdsLangForPath, cdsRenderCode } from './cockpit-diff-syntax.mjs';

const CDH_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function cdhRelTime(iso, t = {}) {
  const ts = iso ? Date.parse(iso) : 0;
  if (!ts || !Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return t.relTimeSec ? t.relTimeSec(sec) : `${sec}s`;
  if (sec < 3600) { const m = Math.floor(sec / 60); return t.relTimeMin ? t.relTimeMin(m) : `${m}m`; }
  if (sec < 86400) { const h = Math.floor(sec / 3600); return t.relTimeHour ? t.relTimeHour(h) : `${h}h`; }
  const d = Math.floor(sec / 86400);
  return t.relTimeDay ? t.relTimeDay(d) : `${d}d`;
}

function cdhClassifyDiffLine(raw) {
  if (raw.startsWith('@@ ')) return 'hunk';
  if (/^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/.test(raw)) return 'meta';
  if (raw.startsWith('+')) return 'add';
  if (raw.startsWith('-')) return 'del';
  return 'ctx';
}

/** Parse unified diff text lines into side-by-side paired rows with old/new line numbers. */
export function cdhParseSplitRows(lines) {
  const arr = Array.isArray(lines) ? lines : [];
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let hunkIdx = -1;
  let dels = [];
  let adds = [];

  const flushChanges = () => {
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i++) {
      const d = dels[i] ?? null;
      const a = adds[i] ?? null;
      rows.push({
        type: 'pair',
        leftNo: d ? d.no : '',
        leftText: d ? d.text : '',
        leftKind: d ? 'del' : 'pad',
        rightNo: a ? a.no : '',
        rightText: a ? a.text : '',
        rightKind: a ? 'add' : 'pad',
      });
    }
    dels = [];
    adds = [];
  };

  for (const line of arr) {
    const hm = CDH_HUNK_RE.exec(line);
    if (hm) {
      flushChanges();
      oldNo = Number(hm[1]);
      newNo = Number(hm[2]);
      hunkIdx += 1;
      rows.push({ type: 'hunk', text: line, hunkIndex: hunkIdx });
      continue;
    }
    if (/^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/.test(line)) {
      flushChanges();
      continue;
    }
    if (line.startsWith('-')) {
      dels.push({ no: oldNo++, text: line.slice(1) });
      continue;
    }
    if (line.startsWith('+')) {
      adds.push({ no: newNo++, text: line.slice(1) });
      continue;
    }
    flushChanges();
    const body = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({
      type: 'pair',
      leftNo: oldNo ? oldNo++ : '',
      leftText: body,
      leftKind: 'ctx',
      rightNo: newNo ? newNo++ : '',
      rightText: body,
      rightKind: 'ctx',
    });
  }
  flushChanges();
  return rows;
}

export function cdhRenderSplitDiff(h, lines, { clipped, truncatedLabel, filePath, comments = [], activeTarget = null, onPickLine, renderComposer, renderComments, renderHunkControls }) {
  const rows = cdhParseSplitRows(lines);
  const lang = cdsLangForPath(filePath);
  const inRange = (side, no) => Boolean(activeTarget && activeTarget.path === filePath && activeTarget.side === side && activeTarget.line && no >= activeTarget.line && no <= (activeTarget.endLine ?? activeTarget.line));
  const fileComments = comments.filter(c => c.path === filePath && !c.line);
  const fileComposerHere = Boolean(activeTarget && activeTarget.path === filePath && !activeTarget.line);
  return h('div', { className: 'as-split-diff as-mono', 'data-testid': 'cockpit-split-diff' },
    fileComments.length > 0 && renderComments ? h('div', { key: 'fc-top' }, renderComments(fileComments)) : null,
    fileComposerHere && renderComposer ? h('div', { key: 'ff-top' }, renderComposer()) : null,
    ...rows.flatMap((row, idx) => {
      if (row.type === 'hunk') {
        return [h('div', { key: `h-${idx}`, className: 'as-split-hunk', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          h('span', { style: { flex: '1 1 auto' } }, row.text),
          renderHunkControls ? renderHunkControls(row.hunkIndex) : null)];
      }
      const leftOk = Boolean(onPickLine && filePath && row.leftNo && row.leftKind !== 'pad');
      const rightOk = Boolean(onPickLine && filePath && row.rightNo && row.rightKind !== 'pad');
      const wd = row.leftKind === 'del' && row.rightKind === 'add' ? cdsComputeWordDiff(row.leftText, row.rightText) : null;
      const leftContent = row.leftKind === 'pad' ? ' ' : (row.leftText ? cdsRenderCode(h, row.leftText, lang, wd ? { mode: 'del', segs: wd.oldSegs } : null) : ' ');
      const rightContent = row.rightKind === 'pad' ? ' ' : (row.rightText ? cdsRenderCode(h, row.rightText, lang, wd ? { mode: 'add', segs: wd.newSegs } : null) : ' ');
      const rowComments = comments.filter(c =>
        c.path === filePath
        && ((c.side === 'old' && (c.endLine ?? c.line) === row.leftNo) || (c.side !== 'old' && c.line && (c.endLine ?? c.line) === row.rightNo)));
      const targetAnchor = activeTarget ? (activeTarget.endLine ?? activeTarget.line) : null;
      const composerHere = activeTarget && activeTarget.path === filePath && targetAnchor
        && ((activeTarget.side === 'old' && targetAnchor === row.leftNo) || (activeTarget.side !== 'old' && targetAnchor === row.rightNo));
      const nodes = [h('div', { key: `r-${idx}`, className: 'as-split-row' },
        h('span', { className: 'as-split-no', 'data-kind': row.leftKind }, row.leftNo),
        h('span', {
          className: 'as-split-cell', 'data-kind': row.leftKind, 'data-commentable': leftOk ? 'true' : undefined,
          'data-in-range': leftOk && inRange('old', row.leftNo) ? 'true' : undefined,
          role: leftOk ? 'button' : undefined, tabIndex: leftOk ? 0 : undefined,
          'data-testid': leftOk ? `diff-split-old-${row.leftNo}` : undefined,
          onClick: leftOk ? ev => onPickLine({ path: filePath, line: row.leftNo, side: 'old', snippet: row.leftText }, Boolean(ev?.shiftKey), rows) : undefined,
          onKeyDown: leftOk ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPickLine({ path: filePath, line: row.leftNo, side: 'old', snippet: row.leftText }, Boolean(e.shiftKey), rows); } } : undefined,
        }, leftContent),
        h('span', { className: 'as-split-no', 'data-kind': row.rightKind }, row.rightNo),
        h('span', {
          className: 'as-split-cell', 'data-kind': row.rightKind, 'data-commentable': rightOk ? 'true' : undefined,
          'data-in-range': rightOk && inRange('new', row.rightNo) ? 'true' : undefined,
          role: rightOk ? 'button' : undefined, tabIndex: rightOk ? 0 : undefined,
          'data-testid': rightOk ? `diff-split-new-${row.rightNo}` : undefined,
          onClick: rightOk ? ev => onPickLine({ path: filePath, line: row.rightNo, side: 'new', snippet: row.rightText }, Boolean(ev?.shiftKey), rows) : undefined,
          onKeyDown: rightOk ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPickLine({ path: filePath, line: row.rightNo, side: 'new', snippet: row.rightText }, Boolean(e.shiftKey), rows); } } : undefined,
        }, rightContent))];
      if (rowComments.length > 0 && renderComments) {
        nodes.push(h('div', { key: `c-${idx}` }, renderComments(rowComments)));
      }
      if (composerHere && renderComposer) {
        nodes.push(h('div', { key: `f-${idx}` }, renderComposer()));
      }
      return nodes;
    }),
    clipped ? h('div', { className: 'as-split-hunk' }, truncatedLabel) : null);
}

export function createCheckpointsSection({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useRef } = React;

  return function CheckpointsSection({ t, workspaceId, checkpoints, loading, busy, setBusy, onRestored, onCreated, onError, onFeedback }) {
    const [label, setLabel] = useState('');
    const [confirmId, setConfirmId] = useState(null);
    const [diffOpenId, setDiffOpenId] = useState(null);
    const [cpDiff, setCpDiff] = useState(null);
    const [cpDiffLoading, setCpDiffLoading] = useState(false);
    const cpDiffSeqRef = useRef ? useRef(0) : { current: 0 };
    const list = Array.isArray(checkpoints) ? checkpoints : [];

    const toggleCpDiff = async cp => {
      const seq = ++cpDiffSeqRef.current;
      if (diffOpenId === cp.id) { setDiffOpenId(null); setCpDiff(null); setCpDiffLoading(false); return; }
      setDiffOpenId(cp.id); setCpDiff(null); setCpDiffLoading(true);
      try {
        const res = await call('git.checkpoint.diff', { workspace_id: workspaceId, checkpoint_id: cp.id });
        if (cpDiffSeqRef.current === seq) setCpDiff(res);
      } catch (err) {
        if (cpDiffSeqRef.current === seq) onError?.(err);
      } finally {
        if (cpDiffSeqRef.current === seq) setCpDiffLoading(false);
      }
    };

    const createCp = async ev => {
      ev?.preventDefault?.();
      if (busy || !workspaceId) return;
      setBusy('cp-create');
      onError?.(null);
      onFeedback?.(null);
      try {
        const res = await call('git.checkpoint.create', { workspace_id: workspaceId, ...(label.trim() ? { label: label.trim() } : {}) });
        setLabel('');
        onCreated?.(res?.checkpoints ?? []);
        onFeedback?.(t.cockpitCheckpointSaved ? t.cockpitCheckpointSaved(res?.checkpoint?.short_oid ?? '') : `Checkpoint saved (${res?.checkpoint?.short_oid ?? ''}).`);
      } catch (err) {
        onError?.(err);
      } finally {
        setBusy(null);
      }
    };

    const restoreCp = async cp => {
      if (busy || !workspaceId) return;
      setConfirmId(null);
      setBusy(`cp-restore:${cp.id}`);
      onError?.(null);
      onFeedback?.(null);
      try {
        const res = await call('git.checkpoint.restore', { workspace_id: workspaceId, checkpoint_id: cp.id, confirm: true });
        await onRestored?.(res);
        onFeedback?.(t.cockpitCheckpointRestored ? t.cockpitCheckpointRestored(cp.label) : `Restored "${cp.label}" (auto-backup saved).`);
      } catch (err) {
        onError?.(err);
      } finally {
        setBusy(null);
      }
    };

    return h('div', { className: 'as-cp-box', 'data-testid': 'cockpit-checkpoints-panel' },
      h('form', { className: 'as-row', style: { flexWrap: 'nowrap', marginTop: '4px' }, onSubmit: createCp },
        h('input', {
          className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px' },
          value: label, disabled: Boolean(busy),
          placeholder: t.cockpitCheckpointPlaceholder ?? 'Save snapshot note (optional)…',
          onChange: e => setLabel(e.target.value), 'data-testid': 'cockpit-checkpoint-input',
        }),
        h(Button, {
          label: busy === 'cp-create' ? (t.loading ?? '…') : `+ ${t.cockpitCheckpointSaveBtn ?? 'Save Checkpoint'}`,
          small: true, variant: 'primary', submit: true, disabled: Boolean(busy),
          testId: 'cockpit-checkpoint-save',
        })),
      h('div', { className: 'as-muted', style: { fontSize: '11.5px', margin: '4px 0' } },
        t.cockpitCheckpointHint ?? 'Zero-pollution snapshots (never touches git stash). Restoring auto-saves your current state first.'),
      loading ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : list.length === 0 ? h('div', { className: 'as-muted' }, t.cockpitCheckpointEmpty ?? 'No checkpoints yet. Auto-saved before remote turns, or click Save Checkpoint.')
        : h('div', { className: 'as-scroll', style: { maxHeight: '220px' } },
            ...list.map(cp => {
              const confirming = confirmId === cp.id;
              const showingDiff = diffOpenId === cp.id;
              return h('div', { key: cp.id, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h('div', { className: 'as-list-row', 'data-testid': `cockpit-cp-${cp.id}` },
                  h('span', { className: 'as-chip', 'data-tone': cp.auto ? undefined : 'ok', style: { fontSize: '10.5px', padding: '0 6px' } },
                    cp.auto ? (t.cockpitCheckpointAuto ?? 'Auto') : (t.cockpitCheckpointManual ?? 'Saved')),
                  h('span', { className: 'as-name', title: cp.label }, cp.label),
                  h('span', { className: 'as-muted as-mono', style: { flex: 'none' } },
                    `${cp.short_oid}${cp.dirty ? ` · ${t.cpFilesCount ? t.cpFilesCount(cp.changed_files) : `${cp.changed_files}f`}` : ''}${cp.created_at ? ` · ${cdhRelTime(cp.created_at, t)}` : ''}`),
                  h(Button, {
                    label: showingDiff ? `▾ ${t.cockpitCpDiffBtn ?? 'Diff'}` : (t.cockpitCpDiffBtn ?? 'Diff'), small: true, variant: 'ghost',
                    disabled: Boolean(busy), onClick: () => void toggleCpDiff(cp), testId: `cockpit-cp-diff-${cp.id}`,
                  }),
                  !confirming
                    ? h(Button, {
                        label: `⟲ ${t.cockpitCheckpointRestoreBtn ?? 'Restore'}`, small: true, variant: 'ghost',
                        disabled: Boolean(busy), onClick: () => setConfirmId(cp.id),
                        testId: `cockpit-cp-restore-${cp.id}`,
                      })
                    : h('div', { className: 'as-actions', style: { flex: 'none' } },
                        h(Button, {
                          label: t.cockpitCheckpointRestoreConfirm ?? 'Confirm restore?', small: true, variant: 'primary',
                          disabled: Boolean(busy), onClick: () => restoreCp(cp),
                          testId: `cockpit-cp-confirm-${cp.id}`,
                        }),
                        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmId(null) }))),
                showingDiff ? h('div', { className: 'as-diff-panel', 'data-testid': `cockpit-cp-diff-view-${cp.id}` },
                  cpDiffLoading ? h('div', { className: 'as-muted', style: { padding: '4px 6px' } }, t.loading ?? 'Loading…')
                    : (!cpDiff?.diff_text && !(cpDiff?.added_untracked?.length > 0))
                      ? h('div', { className: 'as-muted', style: { padding: '4px 6px' } }, t.runDiffClean ?? 'No differences from this checkpoint.')
                      : h('pre', { className: 'as-diff-view as-mono', style: { maxHeight: '160px', margin: 0 } },
                          ...(cpDiff?.added_untracked ?? []).map(p => h('div', { key: `u:${p}`, className: 'as-diff-line', 'data-kind': 'del' }, `- [${t.cpUntrackedTag ?? 'untracked'}] ${p}`)),
                          ...String(cpDiff?.diff_text ?? '').split('\n').slice(0, 120).map((line, i) => h('div', {
                            key: `d:${i}`, className: 'as-diff-line',
                            'data-kind': cdhClassifyDiffLine(line),
                          }, line || ' ')))) : null);
            })));
  };
}

export function createBranchPanel({ React, call, Button }) {
  const h = React.createElement;
  const { useState } = React;

  return function BranchPanel({ t, workspaceId, branches, loading, busy, setBusy, onSwitched, onError, onFeedback }) {
    const [newName, setNewName] = useState('');
    const [filter, setFilter] = useState('');
    const [confirmDel, setConfirmDel] = useState(null);
    const all = Array.isArray(branches) ? branches : [];
    const localList = all.filter(b => !b.remote);
    const localNames = new Set(localList.map(b => b.name));
    const remoteList = all.filter(b => b.remote && !localNames.has(String(b.name).replace(/^[^/]+\//, '')));
    const list = [...localList, ...remoteList];
    const fq = filter.trim().toLowerCase();
    const visible = fq ? list.filter(b => String(b.name ?? '').toLowerCase().includes(fq) || String(b.commit ?? '').toLowerCase().includes(fq)) : list;

    const deleteBranch = async branch => {
      if (!branch || busy || !workspaceId) return;
      setBusy(`del-branch:${branch}`); onError?.(null); onFeedback?.(null);
      try {
        await call('git.branch.delete', { workspace_id: workspaceId, branch });
        setConfirmDel(null);
        onFeedback?.(`Deleted branch ${branch}.`);
        await onSwitched?.(null);
      } catch (err) { onError?.(err); }
      finally { setBusy(null); }
    };

    const switchTo = async (branch, create = false, track = false) => {
      const clean = String(branch ?? '').trim();
      if (!clean || busy || !workspaceId) return;
      setBusy(`branch:${clean}`);
      onError?.(null);
      onFeedback?.(null);
      try {
        const st = await call('git.switch', { workspace_id: workspaceId, branch: clean, ...(create ? { create: true } : {}), ...(track ? { track: true } : {}) });
        if (create) setNewName('');
        onFeedback?.(t.cockpitBranchSwitched ? t.cockpitBranchSwitched(clean) : `Switched to branch ${clean}.`);
        await onSwitched?.(st);
      } catch (err) {
        onError?.(err);
      } finally {
        setBusy(null);
      }
    };

    return h('div', { className: 'as-branch-panel', 'data-testid': 'cockpit-branch-panel' },
      h('form', { className: 'as-row', style: { flexWrap: 'nowrap', marginBottom: '5px' }, onSubmit: e => { e.preventDefault(); void switchTo(newName, true); } },
        h('input', {
          className: 'as-input as-grow as-mono', style: { padding: '3px 8px', fontSize: '12px' },
          value: newName, disabled: Boolean(busy),
          placeholder: t.cockpitNewBranchPlaceholder ?? 'New branch name (e.g. feat/fix-ui)…',
          onChange: e => setNewName(e.target.value), 'data-testid': 'cockpit-new-branch-input',
        }),
        h(Button, {
          label: `+ ${t.cockpitCreateBranchBtn ?? 'Create'}`, small: true, variant: 'primary', submit: true,
          disabled: Boolean(busy) || !newName.trim(), testId: 'cockpit-create-branch-btn',
        })),
      list.length >= 5 ? h('input', {
        className: 'as-input', style: { padding: '3px 8px', fontSize: '12px', marginBottom: '5px', width: '100%' },
        type: 'search', value: filter, placeholder: t.branchFilterPlaceholder ?? 'Filter branches…',
        onChange: e => setFilter(e.target.value), 'data-testid': 'cockpit-branch-filter',
      }) : null,
      loading ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : list.length === 0 ? h('div', { className: 'as-muted' }, t.cockpitNoBranches ?? 'No local branches.')
        : visible.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'cockpit-branch-no-matches' }, t.noMatches ?? 'No matching branches.')
        : h('div', { className: 'as-scroll', style: { maxHeight: '160px' } },
            ...visible.map(b => h('div', { key: `${b.remote ? 'r:' : ''}${b.name}`, className: 'as-list-row as-mono', style: { minHeight: '28px', fontSize: '12px' }, 'data-testid': `cockpit-branch-${b.name}` },
              h('span', { style: { flex: 'none', color: b.current ? 'var(--as-ok)' : 'var(--as-muted)' } }, b.current ? '✓' : (b.remote ? '☁' : '⎇')),
              h('span', { className: 'as-name', style: b.current ? { fontWeight: 600 } : undefined }, b.name),
              b.remote ? h('span', { className: 'as-chip', style: { fontSize: '10px', padding: '0 5px' } }, t.branchRemoteTag ?? 'remote') : null,
              b.commit ? h('span', { className: 'as-muted' }, b.commit) : null,
              !b.current ? h('div', { className: 'as-actions', style: { flex: 'none', gap: '3px' } },
                h(Button, {
                  label: b.remote ? (t.cockpitCheckoutRemoteBtn ?? 'Checkout') : (t.cockpitSwitchBranchBtn ?? 'Switch'),
                  small: true, variant: 'ghost', disabled: Boolean(busy),
                  onClick: () => switchTo(b.name, false, Boolean(b.remote)), testId: `cockpit-switch-${b.name}`,
                }),
                !b.remote ? (confirmDel === b.name
                  ? h(Button, { label: 'Del?', small: true, danger: true, disabled: Boolean(busy), onClick: () => void deleteBranch(b.name), testId: `cockpit-del-branch-confirm-${b.name}` })
                  : h(Button, { label: '×', small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => setConfirmDel(b.name), testId: `cockpit-del-branch-${b.name}` })) : null)
                : h('span', { className: 'as-chip', 'data-tone': 'ok', style: { fontSize: '10px', padding: '0 6px' } }, t.cockpitCurrentBranch ?? 'Current')))));
  };
}

/** Wave V1: Progressive diff expansion bar replacing the hard 400-line ceiling. */
export function cdhRenderDiffExpandBar(h, Button, { shownCount, totalCount, serverTruncated, t, onMore, onAll }) {
  const remaining = Math.max(0, totalCount - shownCount);
  if (remaining === 0 && !serverTruncated) return null;
  const isZh = /[\u4e00-\u9fff]/.test(String(t?.cockpitChangesTab ?? ''));
  return h('div', { className: 'as-row', style: { gap: '6px', padding: '6px 8px', alignItems: 'center', flexWrap: 'wrap' }, 'data-testid': 'cockpit-diff-expand-bar' },
    remaining > 0 ? h('span', { className: 'as-muted', style: { fontSize: '11.5px' } },
      isZh ? `已显示 ${shownCount}/${totalCount} 行（剩余 ${remaining} 行）` : `Showing ${shownCount}/${totalCount} lines (${remaining} remaining)`) : null,
    remaining > 0 ? h(Button, {
      label: isZh ? '+400 行' : '+400 lines', small: true, variant: 'ghost',
      onClick: onMore, testId: 'cockpit-diff-show-more',
    }) : null,
    remaining > 0 ? h(Button, {
      label: isZh ? `展开全部 (${totalCount} 行)` : `Show all (${totalCount})`, small: true, variant: 'ghost',
      onClick: onAll, testId: 'cockpit-diff-show-all',
    }) : null,
    serverTruncated ? h('span', { className: 'as-muted', style: { fontSize: '11px' } }, t?.cockpitDiffTruncated ?? '… (512 KiB server cap reached)') : null);
}
