// Unicode code-point display width, wide-cell grid writes, viewport origin & cursor span splitting (UX-P1-4).
// Inlined into workspaces-tab.mjs via assets.mjs; all top-level identifiers use `tg` / `TG_` prefix.

/** Return terminal display column width (0 combining/control, 2 CJK/fullwidth/emoji, 1 otherwise). */
export function tgCodePointWidth(cp) {
  if (!Number.isInteger(cp) || cp < 0) return 0;
  if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks & zero-width format characters
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  ) return 0;
  // East Asian Wide / Fullwidth / CJK / Hangul / Emoji blocks
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a || cp === 0x231b || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1fbff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Compute the top row index of the visible viewport inside scrollback (0 in alt-screen). */
export function tgViewportOrigin(buf) {
  if (!buf || buf.altActive) return 0;
  const rows = buf.rows || 24;
  return Math.max(0, (buf.lines?.length ?? 1) - rows);
}

/** Clear half of an existing wide cell if an overwrite splits it. */
export function tgClearSplitWide(line, col, blankCell) {
  if (!line || col < 0 || col >= line.length) return;
  const cur = line[col];
  if (cur?.wideCont && col > 0) {
    line[col - 1] = blankCell();
    line[col] = blankCell();
  } else if (cur?.wide === 2 && col + 1 < line.length && line[col + 1]?.wideCont) {
    line[col + 1] = blankCell();
  }
}

/** Append a zero-width combining code point to the preceding base cell on the current line. */
export function tgAppendCombining(line, col, glyph) {
  if (!line || col <= 0) return;
  let target = Math.min(col - 1, line.length - 1);
  if (target > 0 && line[target]?.wideCont) target -= 1;
  if (target >= 0 && line[target] && line[target].ch) {
    line[target] = { ...line[target], ch: line[target].ch + glyph };
  }
}

/** Place one Unicode glyph (width 0/1/2) into the terminal grid, handling wide-char wrap & splits. */
export function tgPutChar(buf, ch, width, { ensureLine, newLine, blankCell }) {
  if (width === 0) {
    ensureLine(buf, buf.row);
    tgAppendCombining(buf.lines[buf.row], buf.col, ch);
    return;
  }
  const w = width === 2 ? 2 : 1;
  if (buf.wrapPending || (w === 2 && buf.cols && buf.col >= buf.cols - 1)) {
    buf.wrapPending = false;
    if (buf.autoWrap) {
      if (w === 2 && buf.cols && buf.col === buf.cols - 1) {
        ensureLine(buf, buf.row);
        const curLine = buf.lines[buf.row];
        while (curLine.length <= buf.col) curLine.push(blankCell());
        curLine[buf.col] = blankCell();
      }
      newLine(buf);
      buf.col = 0;
    } else if (w === 2 && buf.cols && buf.col >= buf.cols - 1) {
      return;
    }
  }
  ensureLine(buf, buf.row);
  const line = buf.lines[buf.row];
  while (line.length < buf.col) line.push(blankCell());
  tgClearSplitWide(line, buf.col, blankCell);
  if (w === 2) tgClearSplitWide(line, buf.col + 1, blankCell);
  line[buf.col] = w === 2 ? { ch, ...buf.style, wide: 2 } : { ch, ...buf.style };
  if (w === 2) line[buf.col + 1] = { ch: '', ...buf.style, wideCont: true };
  if (buf.cols && buf.col + w >= buf.cols) {
    buf.col = buf.cols - 1;
    if (buf.autoWrap) buf.wrapPending = true;
  } else {
    buf.col += w;
  }
}

/**
 * Split a line's rendered ANSI spans around `targetCol` (in terminal display columns)
 * so the renderer can highlight the exact character cell (including width-2 CJK/Emoji) under the cursor.
 * Returns `{ before, pad, cursorCell, after }`.
 */
export function tgSplitSpansAtCursor(spans, targetCol) {
  const list = Array.isArray(spans) ? spans : [];
  const want = Math.max(0, Math.floor(Number(targetCol) || 0));
  const before = [];
  const after = [];
  let cursorCell = null;
  let col = 0;

  for (const span of list) {
    const text = String(span?.text ?? '');
    if (cursorCell) {
      if (text) after.push(span);
      continue;
    }
    let i = 0;
    while (i < text.length) {
      const cp = text.codePointAt(i);
      const len = cp > 0xffff ? 2 : 1;
      let end = i + len;
      while (end < text.length) {
        const nextCp = text.codePointAt(end);
        if (tgCodePointWidth(nextCp) !== 0) break;
        end += nextCp > 0xffff ? 2 : 1;
      }
      const w = Math.max(1, tgCodePointWidth(cp));
      if (want >= col && want < col + w) {
        const pre = text.slice(0, i);
        const post = text.slice(end);
        if (pre) before.push({ ...span, text: pre });
        cursorCell = { span, text: text.slice(i, end) };
        if (post) after.push({ ...span, text: post });
        col += w;
        break;
      }
      col += w;
      i = end;
    }
    if (!cursorCell && text) before.push(span);
  }

  if (!cursorCell) {
    const padCount = Math.max(0, want - col);
    return {
      before,
      pad: padCount > 0 ? ' '.repeat(padCount) : '',
      cursorCell: { span: null, text: '\u00A0' },
      after: [],
    };
  }
  return { before, pad: '', cursorCell, after };
}
