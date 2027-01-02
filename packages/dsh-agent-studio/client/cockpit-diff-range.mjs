// Wave Z1-A / AA1-B: Shift+Click Multi-Line Range Selection & Syntax/Word-Diff Unified Renderer.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `cdrg` / `CDRG_` prefix.
import { cdsLangForPath, cdsPairUnifiedWordDiffs, cdsRenderCode } from './cockpit-diff-syntax.mjs';

const CDRG_MAX_SNIPPET_LINES = 12;
const CDRG_MAX_SNIPPET_CHARS = 600;

/**
 * Compute single-line or Shift+Click multi-line range target (same file + same side).
 * Supports both unified annotated lines (`{ lineNo, side, snippet }`) and split rows (`{ leftNo, leftText, rightNo, rightText }`).
 */
export function cdrgPickLineOrRange(prevTarget, clicked, shiftKey = false, linesSource = null) {
  if (!clicked || !clicked.path) return null;
  const canExtend = Boolean(
    shiftKey
    && prevTarget
    && prevTarget.path === clicked.path
    && prevTarget.side === clicked.side
    && prevTarget.side !== 'file'
    && Number.isFinite(Number(prevTarget.line))
    && Number.isFinite(Number(clicked.line)),
  );
  if (!canExtend) {
    return {
      path: clicked.path,
      line: clicked.line ?? null,
      side: clicked.side ?? 'new',
      snippet: String(clicked.snippet ?? '').slice(0, CDRG_MAX_SNIPPET_CHARS),
    };
  }
  const a = Number(prevTarget.line);
  const b = Number(clicked.line);
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  let snippet = String(clicked.snippet ?? '');
  if (Array.isArray(linesSource) && linesSource.length > 0) {
    const collected = [];
    for (const row of linesSource) {
      if (row && typeof row.lineNo === 'number' && row.side === clicked.side) {
        if (row.lineNo >= start && row.lineNo <= end) collected.push(String(row.snippet ?? ''));
      } else if (row && row.type === 'pair') {
        const no = clicked.side === 'old' ? row.leftNo : row.rightNo;
        const txt = clicked.side === 'old' ? row.leftText : row.rightText;
        if (typeof no === 'number' && no >= start && no <= end) collected.push(String(txt ?? ''));
      }
      if (collected.length >= CDRG_MAX_SNIPPET_LINES) break;
    }
    if (collected.length > 0) snippet = collected.join('\n');
  }
  return {
    path: clicked.path,
    line: start,
    ...(end > start ? { endLine: end } : {}),
    side: clicked.side,
    snippet: snippet.slice(0, CDRG_MAX_SNIPPET_CHARS),
  };
}

/** True when a line lies inside the currently selected target range (`line..endLine`). */
export function cdrgIsLineInRange(target, path, side, lineNo) {
  if (!target || target.path !== path || target.side !== side || !target.line || !lineNo) return false;
  const end = target.endLine ?? target.line;
  return lineNo >= target.line && lineNo <= end;
}

/** Render unified diff view with Shift+Click multi-line range selection, syntax + word-diff highlighting & inline edit. */
export function cdrgRenderUnifiedDiff(h, Button, {
  t, filePath, annotatedLines, linesClipped, reviewComments, commentTarget,
  onPickLine, renderComments, renderComposer, renderHunkControls,
}) {
  const fileComments = reviewComments.filter(c => c.path === filePath && !c.line);
  const fileComposerHere = Boolean(commentTarget && commentTarget.path === filePath && !commentTarget.line);
  const lang = cdsLangForPath(filePath);
  const wordDiffs = cdsPairUnifiedWordDiffs(annotatedLines);
  return h('pre', { className: 'as-diff-view as-mono' },
    fileComments.length > 0 ? h('div', { key: 'fc-top' }, renderComments(fileComments)) : null,
    fileComposerHere ? h('div', { key: 'ff-top' }, renderComposer()) : null,
    ...annotatedLines.flatMap(item => {
      const anchorLine = item.lineNo;
      const matchesLine = c => c.path === filePath && (
        ((c.endLine ?? c.line) === anchorLine && c.side === item.side)
        || (item.kind === 'ctx' && c.side === 'old' && item.oldNo && (c.endLine ?? c.line) === item.oldNo)
      );
      const lineComments = item.commentable ? reviewComments.filter(matchesLine) : [];
      const composerHere = Boolean(item.commentable && commentTarget && matchesLine(commentTarget));
      const inRange = item.commentable && cdrgIsLineInRange(commentTarget, filePath, item.side, item.lineNo);
      const prefix = item.kind === 'add' ? '+' : (item.kind === 'del' ? '-' : (item.kind === 'ctx' && item.raw.startsWith(' ') ? ' ' : ''));
      const codeBody = item.commentable && item.kind !== 'meta' && item.kind !== 'hunk'
        ? [prefix, cdsRenderCode(h, item.snippet, lang, wordDiffs.get(item.idx))]
        : (item.raw || ' ');
      const nodes = [h('div', {
        key: `l-${item.idx}`,
        className: 'as-diff-line',
        'data-kind': item.kind,
        'data-commentable': item.commentable ? 'true' : undefined,
        'data-in-range': inRange ? 'true' : undefined,
        'data-testid': item.commentable ? `diff-line-${item.side}-${item.lineNo}` : undefined,
        onClick: item.commentable
          ? ev => onPickLine({ path: filePath, line: item.lineNo, side: item.side, snippet: item.snippet }, Boolean(ev?.shiftKey), annotatedLines)
          : undefined,
      },
        item.commentable ? h('span', { className: 'as-diff-gutter' },
          h('span', { className: 'as-diff-plus', 'aria-hidden': true }, '+'),
          h('span', null, item.side === 'old' ? item.oldNo : item.newNo)) : null,
        h('span', { className: 'as-diff-code' }, codeBody),
        item.kind === 'hunk' && renderHunkControls ? renderHunkControls(item.hunkIndex) : null)];
      if (lineComments.length > 0) {
        nodes.push(h('div', { key: `c-${item.idx}` }, renderComments(lineComments)));
      }
      if (composerHere) {
        nodes.push(h('div', { key: `f-${item.idx}` }, renderComposer()));
      }
      return nodes;
    }),
    linesClipped ? h('div', { className: 'as-diff-line', 'data-kind': 'meta' }, t.cockpitDiffTruncated ?? '… (diff truncated)') : null);
}

/** Render the commit / amend / AI-suggest / pull / push footer bar for CockpitDiffDrawer. */
export function cdrgRenderCommitBar(h, Fragment, Button, {
  t, files, stagedFiles, branch, busy, commitMsg, setCommitMsg, commitAmend, setCommitAmend,
  submitCommit, suggestCommit, onPull, onPush, onOpenPrTab,
}) {
  return h('form', {
    className: 'as-row', style: { marginTop: '6px', flexWrap: 'wrap', gap: '4px' }, onSubmit: submitCommit, 'data-testid': 'cockpit-commit-form',
  },
    files.length > 0 || commitAmend ? h(Fragment, null,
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
        small: true, variant: 'ghost', disabled: Boolean(busy), onClick: suggestCommit, testId: 'cockpit-suggest-commit',
      }),
      h(Button, {
        label: busy === 'commit' ? (t.loading ?? '…') : (commitAmend ? (t.cockpitAmendCommitBtn ?? 'Amend commit') : (stagedFiles.length > 0
          ? (t.cockpitCommitStagedBtn ? t.cockpitCommitStagedBtn(stagedFiles.length) : `Commit (${stagedFiles.length})`)
          : (t.cockpitStageCommitBtn ?? 'Stage & Commit'))),
        small: true, variant: 'primary', submit: true, disabled: Boolean(busy) || !commitMsg.trim(), testId: 'cockpit-commit-btn',
      })) : h(Fragment, null,
        h('label', { className: 'as-row', style: { gap: '3px', fontSize: '11px', cursor: 'pointer', flex: 'none' } },
          h('input', { type: 'checkbox', checked: commitAmend, disabled: Boolean(busy), onChange: e => setCommitAmend(e.target.checked), 'data-testid': 'cockpit-commit-amend' }),
          h('span', null, t.cockpitAmendLabel ?? 'Amend')),
        h('span', { className: 'as-grow' })),
    branch?.behind > 0 ? h(Button, {
      label: busy === 'pull' ? (t.loading ?? '…') : `${t.cockpitPullBtn ?? 'Pull'} ↓${branch.behind}`,
      small: true, disabled: Boolean(busy), onClick: onPull, testId: 'cockpit-pull-btn',
    }) : null,
    (branch?.ahead > 0 || (branch?.head && branch.head !== 'HEAD' && !branch?.upstream)) ? h(Button, {
      label: busy === 'push' ? (t.loading ?? '…') : (branch?.upstream ? `${t.cockpitPushBtn ?? 'Push'} ↑${branch.ahead}` : `${t.cockpitPushBtn ?? 'Push'} -u`),
      small: true, disabled: Boolean(busy), onClick: onPush, testId: 'cockpit-push-btn',
    }) : null,
    onOpenPrTab && branch?.head && branch.head !== 'HEAD' ? h(Button, {
      label: `${t.cockpitOpenPrBtn ?? 'PR →'}`, small: true, variant: 'ghost', disabled: Boolean(busy),
      onClick: onOpenPrTab, testId: 'cockpit-diff-open-pr',
    }) : null);
}
