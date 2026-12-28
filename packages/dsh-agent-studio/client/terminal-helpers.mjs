// Power-user helper utilities for CockpitTerminalDrawer (inlined via assets.mjs; `ctm`/`CTM_` prefix).
import { tgSplitSpansAtCursor } from './terminal-grid.mjs';

const CTM_LOCAL_URL_RE = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s"'<>)\]]*)?)/gi;
const CTM_CHAR_W = 7.6;
const CTM_LINE_H = 17;

/** Measure terminal cols/rows from the rendered screen element dimensions. */
export function ctmMeasureGrid(el) {
  if (!el) return { cols: 72, rows: 22 };
  const w = Math.max(200, (el.clientWidth || 540) - 28);
  const h = Math.max(140, (el.clientHeight || 380) - 16);
  return {
    cols: Math.max(40, Math.min(240, Math.floor(w / CTM_CHAR_W))),
    rows: Math.max(10, Math.min(80, Math.floor(h / CTM_LINE_H))),
  };
}

/** Format a terminal output excerpt into a ready-to-send coding-agent prompt. */
export function ctmFormatAgentPrompt(workspace, snippet) {
  const where = `${workspace?.name ?? 'workspace'} (${workspace?.kind === 'sandbox' ? 'sandbox' : 'host'})`;
  return `Here is output from the interactive shell in ${where}:\n\`\`\`\n${String(snippet ?? '').slice(-6000)}\n\`\`\`\nPlease inspect and help resolve any issues shown above.`;
}

/** Count case-insensitive occurrences of query across rendered terminal span lines. */
export function ctmCountSearchMatches(lines, rawQuery) {
  const q = String(rawQuery ?? '').trim().toLowerCase();
  if (!q || !Array.isArray(lines)) return 0;
  let total = 0;
  for (const spans of lines) {
    const full = (spans ?? []).map(s => String(s?.text ?? '')).join('').toLowerCase();
    let idx = 0;
    while ((idx = full.indexOf(q, idx)) !== -1) { total++; idx += q.length; }
  }
  return total;
}

function ctmHighlightText(h, text, lowerQ, keyPrefix) {
  if (!lowerQ || !text) return [text];
  const lower = text.toLowerCase();
  let pos = 0;
  let idx = lower.indexOf(lowerQ, pos);
  if (idx === -1) return [text];
  const out = [];
  let n = 0;
  while (idx !== -1) {
    if (idx > pos) out.push(text.slice(pos, idx));
    out.push(h('mark', {
      key: `${keyPrefix}-m${n++}`,
      'data-testid': 'terminal-search-hit',
      style: { background: '#f59e0b', color: '#111827', borderRadius: '2px', padding: '0 1px' },
    }, text.slice(idx, idx + lowerQ.length)));
    pos = idx + lowerQ.length;
    idx = lower.indexOf(lowerQ, pos);
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

/** Compact scrollback search bar for CockpitTerminalDrawer. */
export function ctmRenderSearchBar({ React, Button, t, query, setQuery, matchCount, onClose }) {
  const h = React.createElement;
  const hasQ = Boolean(String(query ?? '').trim());
  return h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' }, 'data-testid': 'terminal-search-bar' },
    h('input', {
      type: 'search', className: 'as-input as-mono as-grow', style: { padding: '3px 8px', fontSize: '11.5px', minWidth: 0 },
      value: query, autoFocus: true,
      placeholder: t.terminalSearchPlaceholder ?? 'Search terminal output…',
      onChange: e => setQuery(e.target.value),
      onKeyDown: e => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } },
      'data-testid': 'terminal-search-input',
    }),
    hasQ ? h('span', { className: 'as-chip as-mono', 'data-tone': matchCount > 0 ? 'ok' : 'warn', 'data-testid': 'terminal-search-count' },
      t.terminalSearchMatches ? t.terminalSearchMatches(matchCount) : `${matchCount} matches`) : null,
    h(Button, { label: '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'terminal-search-close' }));
}

/** Render ANSI terminal buffer lines with cross-span clickable localhost preview URLs, visible cursor & search highlights. */
export function ctmRenderTerminalLines({ React, lines, taSpanStyle, t, onOpenPreviewPort, searchQuery = '', cursor = null }) {
  const h = React.createElement;
  const lowerQ = String(searchQuery ?? '').trim().toLowerCase();
  const renderSpans = (spans, keyPrefix) => (onOpenPreviewPort ? ctmLinkifySpans(spans) : spans.map(span => ({ port: null, parts: [{ span, text: span.text }] }))).map((seg, j) => {
    const kids = seg.parts.flatMap((pt, k) => {
      const st = taSpanStyle(pt.span);
      const pieces = ctmHighlightText(h, pt.text, lowerQ, `${keyPrefix}-${j}-${k}`);
      return st ? [h('span', { key: k, style: st }, ...pieces)] : pieces;
    });
    if (!seg.port) return h(React.Fragment, { key: `${keyPrefix}-s${j}` }, ...kids);
    return h('button', {
      key: `${keyPrefix}-p${j}`, type: 'button', 'data-testid': `terminal-port-link-${seg.port}`,
      title: typeof t?.terminalOpenPortTitle === 'function' ? t.terminalOpenPortTitle(seg.port) : `Open :${seg.port} in Preview`,
      style: { background: 'transparent', border: 0, padding: 0, font: 'inherit', color: '#58a6ff', textDecoration: 'underline', cursor: 'pointer' },
      onClick: ev => { ev.stopPropagation(); onOpenPreviewPort(seg.port); },
    }, ...kids);
  });

  return lines.map((spans, idx) => {
    const showCursor = Boolean(cursor && !cursor.hidden && idx === cursor.row);
    if (!showCursor) {
      return h('div', { key: idx, className: 'as-term-line' }, spans.length === 0 ? '\u00A0' : renderSpans(spans, `${idx}`));
    }
    const split = tgSplitSpansAtCursor(spans, cursor.col);
    const curNode = h('span', {
      key: `${idx}-cur`,
      className: 'as-term-cursor',
      'data-focused': String(Boolean(cursor.focused)),
      'data-testid': 'terminal-cursor',
    }, split.cursorCell.text);
    return h('div', { key: idx, className: 'as-term-line' },
      ...(split.before.length > 0 ? renderSpans(split.before, `${idx}b`) : []),
      split.pad ? split.pad : null,
      curNode,
      ...(split.after.length > 0 ? renderSpans(split.after, `${idx}a`) : []));
  });
}

/**
 * Linkify local http(s)://localhost:<port> URLs across ANSI style-span boundaries
 * (e.g. Vite's `\x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m` bold port)
 * while preserving each character's exact ANSI styling.
 * Returns an array of `{ port: number | null, parts: Array<{ span, text }> }`.
 */
export function ctmLinkifySpans(spans) {
  const list = Array.isArray(spans) ? spans : [];
  if (list.length === 0) return [];
  const full = list.map(s => String(s?.text ?? '')).join('');
  if (!full.includes(':')) return list.map(span => ({ port: null, parts: [{ span, text: String(span?.text ?? '') }] }));

  const matches = [];
  CTM_LOCAL_URL_RE.lastIndex = 0;
  let m;
  while ((m = CTM_LOCAL_URL_RE.exec(full)) !== null) {
    const port = Number(m[2]);
    if (port >= 1024 && port <= 65535) matches.push({ start: m.index, end: m.index + m[1].length, port });
  }
  if (matches.length === 0) return list.map(span => ({ port: null, parts: [{ span, text: String(span?.text ?? '') }] }));

  // Build sorted unique split points across [0, full.length].
  const cuts = new Set([0, full.length]);
  for (const hit of matches) { cuts.add(hit.start); cuts.add(hit.end); }
  const boundaries = [...cuts].sort((a, b) => a - b);

  // Precompute span offsets in full string.
  const spanRanges = [];
  let pos = 0;
  for (const span of list) {
    const txt = String(span?.text ?? '');
    spanRanges.push({ span, text: txt, start: pos, end: pos + txt.length });
    pos += txt.length;
  }

  const out = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const segStart = boundaries[i];
    const segEnd = boundaries[i + 1];
    if (segEnd <= segStart) continue;
    const hit = matches.find(h => segStart >= h.start && segEnd <= h.end);
    const parts = [];
    for (const sr of spanRanges) {
      if (sr.end <= segStart || sr.start >= segEnd) continue;
      const from = Math.max(segStart, sr.start) - sr.start;
      const to = Math.min(segEnd, sr.end) - sr.start;
      const slice = sr.text.slice(from, to);
      if (slice) parts.push({ span: sr.span, text: slice });
    }
    if (parts.length > 0) out.push({ port: hit ? hit.port : null, parts });
  }
  return out;
}

/** Copy text to clipboard with automatic HTTP/LAN textarea fallback when navigator.clipboard is unavailable. */
export async function ctmCopyText(text) {
  const value = String(text ?? '');
  if (!value) return false;
  if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
    try {
      await globalThis.navigator.clipboard.writeText(value);
      return true;
    } catch (err) {
      console.debug?.('agent-studio: clipboard.writeText fallback:', err?.message ?? err);
    }
  }
  const doc = globalThis.document;
  if (!doc?.createElement || !doc?.body) return false;
  const ta = doc.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
  doc.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    return typeof doc.execCommand === 'function' ? Boolean(doc.execCommand('copy')) : false;
  } finally {
    doc.body.removeChild(ta);
  }
}

/** Record a submitted quick-command into a deduplicated rolling history buffer (max 30). */
export function ctmPushCmdHistory(history, rawCmd) {
  const cmd = String(rawCmd ?? '').trim();
  if (!cmd) return history;
  const next = history.filter(x => x !== cmd);
  next.push(cmd);
  if (next.length > 30) next.splice(0, next.length - 30);
  return next;
}

/** Step Up (-1) or Down (+1) through quick-command history while preserving any unsent draft. */
export function ctmStepCmdHistory(history, cursor, draft, dir, currentInput) {
  if (!Array.isArray(history) || history.length === 0) return { cursor, draft, value: currentInput };
  if (dir < 0) {
    const nextDraft = cursor === -1 ? currentInput : draft;
    const nextCursor = cursor === -1 ? history.length - 1 : Math.max(0, cursor - 1);
    return { cursor: nextCursor, draft: nextDraft, value: history[nextCursor] };
  }
  if (cursor === -1) return { cursor: -1, draft, value: currentInput };
  if (cursor >= history.length - 1) return { cursor: -1, draft: '', value: draft };
  const nextCursor = cursor + 1;
  return { cursor: nextCursor, draft, value: history[nextCursor] };
}
