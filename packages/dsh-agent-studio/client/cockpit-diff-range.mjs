// Wave Z1-A: Shift+Click Multi-Line Range Selection & Unified Diff Renderer for CockpitDiffDrawer.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `cdrg` / `CDRG_` prefix.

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

/** Render unified diff view with Shift+Click multi-line range selection, file-level comments & inline edit. */
export function cdrgRenderUnifiedDiff(h, Button, {
  t, filePath, annotatedLines, linesClipped, reviewComments, commentTarget,
  onPickLine, renderComments, renderComposer, renderHunkControls,
}) {
  const fileComments = reviewComments.filter(c => c.path === filePath && !c.line);
  const fileComposerHere = Boolean(commentTarget && commentTarget.path === filePath && !commentTarget.line);
  return h('pre', { className: 'as-diff-view as-mono' },
    fileComments.length > 0 ? h('div', { key: 'fc-top' }, renderComments(fileComments)) : null,
    fileComposerHere ? h('div', { key: 'ff-top' }, renderComposer()) : null,
    ...annotatedLines.flatMap(item => {
      const anchorLine = item.lineNo;
      const lineComments = item.commentable
        ? reviewComments.filter(c => c.path === filePath && (c.endLine ?? c.line) === anchorLine && c.side === item.side)
        : [];
      const targetAnchor = commentTarget ? (commentTarget.endLine ?? commentTarget.line) : null;
      const composerHere = Boolean(item.commentable && commentTarget && commentTarget.path === filePath && targetAnchor === anchorLine && commentTarget.side === item.side);
      const inRange = item.commentable && cdrgIsLineInRange(commentTarget, filePath, item.side, item.lineNo);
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
        h('span', { className: 'as-diff-code' }, item.raw || ' '),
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
