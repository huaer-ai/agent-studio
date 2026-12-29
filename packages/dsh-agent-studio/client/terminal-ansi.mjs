// Zero-dependency VT100/ANSI terminal buffer & keyboard sequence encoder (v2.7 + v3.4 + UX-P1-4).
// Supports 16/256/24-bit TrueColor, italic/underline/inverse/strike, Unicode wide CJK/Emoji cells,
// DECSTBM scroll regions, >120-line viewport positioning, alt-screen, bracketed paste & DECCKM.
// Inlined into workspaces-tab.mjs via assets.mjs; all top-level identifiers use `ta` / `TA_` prefix.
import { tgCodePointWidth, tgPutChar, tgViewportOrigin } from './terminal-grid.mjs';

const TA_MAX_LINES = 800;
const TA_MAX_PENDING_ESC = 4096;
const TA_FG_COLORS = Object.freeze({
  30: '#484f58', 31: '#ff7b72', 32: '#3fb950', 33: '#d29922',
  34: '#58a6ff', 35: '#bc8cff', 36: '#39c5cf', 37: '#c9d1d9',
  90: '#6e7681', 91: '#ffa198', 92: '#56d364', 93: '#e3b341',
  94: '#79c0ff', 95: '#d2a8ff', 96: '#56d4dd', 97: '#f0f6fc',
});
const TA_BG_COLORS = Object.freeze({
  40: '#161b22', 41: '#5a1e1c', 42: '#164228', 43: '#4c3810',
  44: '#153257', 45: '#3d2259', 46: '#123e45', 47: '#484f58',
  100: '#30363d', 101: '#8e2d28', 102: '#23663d', 103: '#735617',
  104: '#1f4f88', 105: '#5c3386', 106: '#1b5d66', 107: '#6e7681',
});

function taColor256(idx) {
  const n = Number(idx);
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n < 8) return TA_FG_COLORS[30 + n];
  if (n < 16) return TA_FG_COLORS[90 + (n - 8)];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const c = n - 16;
  const r = Math.floor(c / 36);
  const g = Math.floor((c % 36) / 6);
  const b = c % 6;
  const scale = v => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${scale(r)},${scale(g)},${scale(b)})`;
}

function taClampByte(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(0, Math.min(255, Math.round(v))) : 0;
}

function taEmptyStyle() {
  return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
}

function taBlankCell() {
  return { ch: ' ', ...taEmptyStyle() };
}

function taStyleKey(s) {
  return `${s.fg || ''}|${s.bg || ''}|${s.bold ? 1 : 0}${s.dim ? 1 : 0}${s.italic ? 1 : 0}${s.underline ? 1 : 0}${s.inverse ? 1 : 0}${s.strike ? 1 : 0}`;
}

const TA_LOCAL_URL_RE = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s"'<>)\]]*)?)/gi;
const TA_ANSI_STRIP_RE = /\x1b(?:\[[0-9;:?=>]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=><78cM])/g;

export function taStripAnsi(raw) {
  return String(raw ?? '').replace(TA_ANSI_STRIP_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '');
}

export function taSplitLocalUrlSegments(text) {
  const str = String(text ?? '');
  if (!str.includes(':')) return [{ text: str, port: null }];
  const out = [];
  let last = 0;
  TA_LOCAL_URL_RE.lastIndex = 0;
  let m;
  while ((m = TA_LOCAL_URL_RE.exec(str)) !== null) {
    if (m.index > last) out.push({ text: str.slice(last, m.index), port: null });
    const port = Number(m[2]);
    out.push({ text: m[1], port: (port >= 1024 && port <= 65535) ? port : null });
    last = m.index + m[1].length;
  }
  if (last < str.length) out.push({ text: str.slice(last), port: null });
  return out.length > 0 ? out : [{ text: str, port: null }];
}

function taNormDim(val, min, max) {
  const n = Number(val);
  return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : null;
}

export function taCreateBuffer(opts = null) {
  return {
    lines: [[]], row: 0, col: 0,
    cols: taNormDim(opts?.cols, 2, 300), rows: taNormDim(opts?.rows, 2, 160),
    autoWrap: true, wrapPending: false, style: taEmptyStyle(), title: '', pendingEsc: '',
    altActive: false, savedMain: null, savedCursor: null, scrollTop: 0, scrollBottom: null,
    bracketedPaste: false, appCursorKeys: false, cursorHidden: false,
  };
}

export function taResize(buf, cols, rows) {
  if (!buf) return buf;
  const c = taNormDim(cols, 2, 300);
  const r = taNormDim(rows, 2, 160);
  if (c !== null) buf.cols = c;
  if (r !== null) buf.rows = r;
  if (buf.cols) {
    if (buf.col >= buf.cols) { buf.col = buf.cols - 1; buf.wrapPending = false; }
    else if (buf.col < buf.cols - 1) buf.wrapPending = false;
  }
  return buf;
}

function taApplyColonColor(style, rawTok) {
  const segs = rawTok.split(':');
  const base = Number(segs[0]);
  if (base !== 38 && base !== 48) return false;
  const kind = Number(segs[1]);
  let col = null;
  if (kind === 5 && segs.length >= 3) {
    col = taColor256(segs[2]);
  } else if (kind === 2) {
    // Support both 38:2:r:g:b and ISO 8613-6 38:2:<colorspace>:r:g:b
    const off = segs.length >= 6 ? 3 : 2;
    if (segs.length >= off + 3) col = `rgb(${taClampByte(segs[off])},${taClampByte(segs[off + 1])},${taClampByte(segs[off + 2])})`;
  }
  if (!col) return false;
  if (base === 38) style.fg = col;
  else style.bg = col;
  return true;
}

function taApplySgr(style, rawParams) {
  const tokens = rawParams === '' ? ['0'] : rawParams.split(';');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.includes(':') && taApplyColonColor(style, tok)) continue;
    const code = tok === '' ? 0 : Number(tok);
    if (!Number.isFinite(code) || code === 0) Object.assign(style, taEmptyStyle());
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 7) style.inverse = true;
    else if (code === 9) style.strike = true;
    else if (code === 22) { style.bold = false; style.dim = false; }
    else if (code === 23) style.italic = false;
    else if (code === 24) style.underline = false;
    else if (code === 27) style.inverse = false;
    else if (code === 29) style.strike = false;
    else if (code === 39) style.fg = null;
    else if (code === 49) style.bg = null;
    else if (TA_FG_COLORS[code]) style.fg = TA_FG_COLORS[code];
    else if (TA_BG_COLORS[code]) style.bg = TA_BG_COLORS[code];
    else if ((code === 38 || code === 48) && Number(tokens[i + 1]) === 5 && i + 2 < tokens.length) {
      const col = taColor256(tokens[i + 2]);
      if (code === 38) style.fg = col; else style.bg = col;
      i += 2;
    } else if ((code === 38 || code === 48) && Number(tokens[i + 1]) === 2 && i + 4 < tokens.length) {
      const col = `rgb(${taClampByte(tokens[i + 2])},${taClampByte(tokens[i + 3])},${taClampByte(tokens[i + 4])})`;
      if (code === 38) style.fg = col; else style.bg = col;
      i += 4;
    }
  }
}

function taEnsureLine(buf, r) {
  const safeR = Math.max(0, Math.trunc(Number(r) || 0));
  if (safeR >= buf.lines.length + TA_MAX_LINES) {
    buf.lines = Array.from({ length: TA_MAX_LINES }, () => []);
    buf.row = TA_MAX_LINES - 1;
    buf.scrollTop = 0;
    if (buf.scrollBottom !== null) buf.scrollBottom = Math.min(buf.scrollBottom, TA_MAX_LINES - 1);
    if (buf.savedCursor) buf.savedCursor = { ...buf.savedCursor, row: Math.min(buf.savedCursor.row, TA_MAX_LINES - 1) };
    return;
  }
  while (buf.lines.length <= safeR) buf.lines.push([]);
  if (buf.lines.length > TA_MAX_LINES) {
    const drop = buf.lines.length - TA_MAX_LINES;
    buf.lines.splice(0, drop);
    buf.row = Math.max(0, Math.min(TA_MAX_LINES - 1, buf.row - drop));
    buf.scrollTop = Math.max(0, buf.scrollTop - drop);
    if (buf.scrollBottom !== null) buf.scrollBottom = Math.max(0, buf.scrollBottom - drop);
    if (buf.savedCursor) buf.savedCursor = { ...buf.savedCursor, row: Math.max(0, buf.savedCursor.row - drop) };
  }
}

function taScrollRegion(buf, top, bot, delta) {
  if (bot <= top) return;
  taEnsureLine(buf, bot);
  const count = Math.min(Math.abs(delta), bot - top + 1);
  if (delta > 0) {
    buf.lines.splice(top, count);
    for (let k = 0; k < count; k += 1) buf.lines.splice(bot - count + 1, 0, []);
  } else if (delta < 0) {
    buf.lines.splice(bot - count + 1, count);
    for (let k = 0; k < count; k += 1) buf.lines.splice(top, 0, []);
  }
}

function taNewLine(buf) {
  if (buf.scrollBottom !== null && buf.row === buf.scrollBottom) taScrollRegion(buf, buf.scrollTop, buf.scrollBottom, 1);
  else { buf.row += 1; taEnsureLine(buf, buf.row); }
}

function taClampCol(buf, col) {
  const c = Math.max(0, col);
  return buf.cols ? Math.min(buf.cols - 1, c) : c;
}

function taPutChar(buf, ch, width = 1) {
  tgPutChar(buf, ch, width, { ensureLine: taEnsureLine, newLine: taNewLine, blankCell: taBlankCell });
}

function taHandleCsi(buf, params, cmd) {
  const clean = params.replace(/^[?>=]/, '');
  const isPrivate = params.startsWith('?');
  const firstNum = Math.min(TA_MAX_LINES, Math.max(1, Math.trunc(Number(clean.split(';')[0] || 1) || 1)));
  if (isPrivate && (cmd === 'h' || cmd === 'l')) {
    const on = cmd === 'h';
    for (const m of clean.split(';')) {
      if (m === '1049' || m === '47' || m === '1047') {
        if (on && !buf.altActive) {
          buf.savedMain = {
            lines: buf.lines, row: buf.row, col: buf.col, wrapPending: buf.wrapPending,
            autoWrap: buf.autoWrap, scrollTop: buf.scrollTop, scrollBottom: buf.scrollBottom,
          };
          buf.lines = [[]]; buf.row = 0; buf.col = 0; buf.wrapPending = false; buf.scrollTop = 0; buf.scrollBottom = null; buf.altActive = true;
        } else if (!on && buf.altActive && buf.savedMain) {
          buf.lines = buf.savedMain.lines; buf.row = buf.savedMain.row; buf.col = buf.savedMain.col;
          buf.wrapPending = Boolean(buf.savedMain.wrapPending); buf.autoWrap = buf.savedMain.autoWrap ?? true;
          buf.scrollTop = buf.savedMain.scrollTop; buf.scrollBottom = buf.savedMain.scrollBottom;
          buf.savedMain = null; buf.altActive = false;
        }
      } else if (m === '7') { buf.autoWrap = on; if (!on) buf.wrapPending = false; }
      else if (m === '2004') buf.bracketedPaste = on;
      else if (m === '1') buf.appCursorKeys = on;
      else if (m === '25') buf.cursorHidden = !on;
    }
    return;
  }
  if (cmd === 'm') { taApplySgr(buf.style, clean); return; }
  if (cmd === 's') { buf.savedCursor = { row: buf.row, col: buf.col, wrapPending: buf.wrapPending }; return; }
  if (cmd === 'u' && buf.savedCursor) {
    buf.row = buf.savedCursor.row; buf.col = taClampCol(buf, buf.savedCursor.col);
    buf.wrapPending = Boolean(buf.savedCursor.wrapPending); taEnsureLine(buf, buf.row); return;
  }
  if (cmd === 'r') {
    const [tStr, bStr] = clean.split(';');
    const top = Number(tStr || 0);
    const bot = Number(bStr || 0);
    const origin = tgViewportOrigin(buf);
    if (top >= 1 && bot > top && bot <= 160) { buf.scrollTop = origin + top - 1; buf.scrollBottom = origin + bot - 1; }
    else { buf.scrollTop = origin; buf.scrollBottom = null; }
    buf.row = origin; buf.col = 0; buf.wrapPending = false; taEnsureLine(buf, buf.row);
    return;
  }
  if (cmd === 'K') {
    buf.wrapPending = false;
    taEnsureLine(buf, buf.row);
    const mode = Number(clean || 0) || 0;
    const line = buf.lines[buf.row];
    if (mode === 0) line.length = Math.min(line.length, buf.col);
    else if (mode === 1) { for (let k = 0; k < Math.min(buf.col, line.length); k += 1) line[k] = taBlankCell(); }
    else if (mode === 2) line.length = 0;
    return;
  }
  if (cmd === 'J') {
    buf.wrapPending = false;
    const mode = Number(clean || 0) || 0;
    const origin = tgViewportOrigin(buf);
    if (mode === 3 || (mode === 2 && origin === 0)) { buf.lines = [[]]; buf.row = 0; buf.col = 0; }
    else if (mode === 2) {
      for (let r = origin; r < buf.lines.length; r += 1) buf.lines[r] = [];
      buf.row = origin; buf.col = 0;
    } else if (mode === 0) {
      taEnsureLine(buf, buf.row);
      buf.lines[buf.row].length = Math.min(buf.lines[buf.row].length, buf.col);
      buf.lines.length = buf.row + 1;
    } else if (mode === 1) {
      taEnsureLine(buf, buf.row);
      for (let r = origin; r < buf.row; r += 1) buf.lines[r] = [];
      for (let k = 0; k <= Math.min(buf.col, buf.lines[buf.row].length - 1); k += 1) buf.lines[buf.row][k] = taBlankCell();
    }
    return;
  }
  if (cmd === 'H' || cmd === 'f') {
    const [rStr, cStr] = clean.split(';');
    const origin = tgViewportOrigin(buf);
    const maxRel = (buf.rows || 160) - 1;
    const r = Math.min(Math.max(1, Number(rStr || 1) || 1) - 1, maxRel);
    const c = taClampCol(buf, Math.max(1, Number(cStr || 1) || 1) - 1);
    buf.wrapPending = false;
    buf.row = origin + r;
    buf.col = c;
    taEnsureLine(buf, buf.row);
    return;
  }
  buf.wrapPending = false;
  if (cmd === 'C') buf.col = taClampCol(buf, buf.col + firstNum);
  else if (cmd === 'D') buf.col = Math.max(0, buf.col - firstNum);
  else if (cmd === 'G') buf.col = taClampCol(buf, firstNum - 1);
  else if (cmd === 'A') { const origin = tgViewportOrigin(buf); buf.row = Math.max(buf.row >= origin ? origin : 0, buf.row - firstNum); }
  else if (cmd === 'B') { const step = Math.min(firstNum, buf.rows || TA_MAX_LINES); buf.row = Math.min(buf.row + step, Math.max(buf.lines.length - 1, 0) + TA_MAX_LINES); taEnsureLine(buf, buf.row); }
  else if (cmd === 'E') { const step = Math.min(firstNum, buf.rows || TA_MAX_LINES); buf.row = Math.min(buf.row + step, Math.max(buf.lines.length - 1, 0) + TA_MAX_LINES); buf.col = 0; taEnsureLine(buf, buf.row); }
  else if (cmd === 'F') { const origin = tgViewportOrigin(buf); buf.row = Math.max(buf.row >= origin ? origin : 0, buf.row - firstNum); buf.col = 0; }
  else if (cmd === 'd') {
    const origin = tgViewportOrigin(buf);
    buf.row = origin + Math.min(Math.max(0, firstNum - 1), (buf.rows || 160) - 1);
    taEnsureLine(buf, buf.row);
  }
  else if (cmd === 'P') { taEnsureLine(buf, buf.row); buf.lines[buf.row].splice(buf.col, firstNum); }
  else if (cmd === '@') {
    taEnsureLine(buf, buf.row);
    const line = buf.lines[buf.row];
    while (line.length < buf.col) line.push(taBlankCell());
    for (let k = 0; k < Math.min(firstNum, 120); k += 1) line.splice(buf.col, 0, taBlankCell());
    if (buf.cols && line.length > buf.cols) line.length = buf.cols;
  } else if (cmd === 'X') {
    taEnsureLine(buf, buf.row);
    const line = buf.lines[buf.row];
    for (let k = 0; k < firstNum && buf.col + k < line.length; k += 1) line[buf.col + k] = taBlankCell();
  } else if (cmd === 'L' || cmd === 'M') {
    const bot = buf.scrollBottom !== null ? buf.scrollBottom : Math.max(buf.lines.length - 1, buf.row);
    if (buf.row >= buf.scrollTop && buf.row <= bot) taScrollRegion(buf, buf.row, bot, cmd === 'M' ? firstNum : -firstNum);
  } else if (cmd === 'S' || cmd === 'T') {
    const bot = buf.scrollBottom !== null ? buf.scrollBottom : Math.max(buf.lines.length - 1, 0);
    taScrollRegion(buf, buf.scrollTop, bot, cmd === 'S' ? firstNum : -firstNum);
  }
}

export function taFeed(buf, rawText) {
  if (!rawText) return buf;
  const input = (buf.pendingEsc || '') + String(rawText);
  buf.pendingEsc = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\x1b') {
      if (i + 1 >= input.length) { buf.pendingEsc = input.slice(i); break; }
      const next = input[i + 1];
      if (next === '[') {
        let j = i + 2;
        const limit = Math.min(input.length, i + TA_MAX_PENDING_ESC);
        while (j < limit && (input.charCodeAt(j) < 0x40 || input.charCodeAt(j) > 0x7e)) j += 1;
        if (j >= input.length) { if (input.length - i <= TA_MAX_PENDING_ESC) buf.pendingEsc = input.slice(i); break; }
        if (j >= limit) { i = j; continue; }
        taHandleCsi(buf, input.slice(i + 2, j), input[j]);
        i = j + 1;
        continue;
      }
      if (next === '7') { buf.savedCursor = { row: buf.row, col: buf.col, wrapPending: buf.wrapPending }; i += 2; continue; }
      if (next === '8' && buf.savedCursor) {
        buf.row = buf.savedCursor.row; buf.col = taClampCol(buf, buf.savedCursor.col);
        buf.wrapPending = Boolean(buf.savedCursor.wrapPending); taEnsureLine(buf, buf.row); i += 2; continue;
      }
      if (next === 'M') {
        buf.wrapPending = false;
        if (buf.scrollBottom !== null && buf.row === buf.scrollTop) taScrollRegion(buf, buf.scrollTop, buf.scrollBottom, -1);
        else buf.row = Math.max(0, buf.row - 1);
        i += 2; continue;
      }
      if (next === ']') {
        let j = i + 2, end = -1, termLen = 1;
        while (j < input.length) {
          if (input[j] === '\x07') { end = j; termLen = 1; break; }
          if (input[j] === '\x1b' && input[j + 1] === '\\') { end = j; termLen = 2; break; }
          j += 1;
        }
        if (end < 0) { if (input.length - i < 512) { buf.pendingEsc = input.slice(i); break; } i += 2; continue; }
        const osc = input.slice(i + 2, end);
        const sep = osc.indexOf(';');
        if (sep > 0) {
          const code = osc.slice(0, sep);
          if (code === '0' || code === '2') buf.title = osc.slice(sep + 1).trim().slice(0, 64);
        }
        i = end + termLen;
        continue;
      }
      i += (next === '(' || next === ')') ? 3 : 2;
      continue;
    }
    if (ch === '\r') { buf.col = 0; buf.wrapPending = false; i += 1; continue; }
    if (ch === '\n') { taNewLine(buf); buf.col = 0; buf.wrapPending = false; i += 1; continue; }
    if (ch === '\b') { buf.wrapPending = false; buf.col = Math.max(0, buf.col - 1); i += 1; continue; }
    if (ch === '\t') {
      buf.wrapPending = false;
      const target = taClampCol(buf, buf.col + (8 - (buf.col % 8)));
      taEnsureLine(buf, buf.row);
      const line = buf.lines[buf.row];
      while (line.length < target) line.push(taBlankCell());
      buf.col = target;
      i += 1; continue;
    }
    if (ch === '\x07' || ch === '\x00') { i += 1; continue; }
    const codeUnit = input.charCodeAt(i);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && i + 1 === input.length) {
      buf.pendingEsc = ch;
      break;
    }
    const cp = input.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    taPutChar(buf, input.slice(i, i + charLen), tgCodePointWidth(cp));
    i += charLen;
  }
  return buf;
}

/** Return current cursor position and DECTCEM visibility for terminal rendering. */
export function taCursorPos(buf) {
  return { row: buf?.row ?? 0, col: buf?.col ?? 0, hidden: Boolean(buf?.cursorHidden) };
}

/** Convert buffered cell lines into compact styled spans per line for fast React rendering. */
export function taRenderSpans(buf) {
  return (buf?.lines ?? [[]]).map(line => {
    const spans = [];
    let cur = null;
    for (const cell of line) {
      const k = taStyleKey(cell);
      if (cur && cur.key === k) {
        cur.text += cell.ch;
      } else {
        cur = {
          key: k, text: cell.ch, fg: cell.fg, bg: cell.bg, bold: cell.bold, dim: cell.dim,
          italic: cell.italic, underline: cell.underline, inverse: cell.inverse, strike: cell.strike,
        };
        spans.push(cur);
      }
    }
    return spans;
  });
}

/** Convert a rendered terminal span into inline CSS styles (supporting inverse video, italic, underline & strikethrough). */
export function taSpanStyle(sp) {
  if (!sp.fg && !sp.bg && !sp.bold && !sp.dim && !sp.italic && !sp.underline && !sp.inverse && !sp.strike) return undefined;
  const fg = sp.inverse ? (sp.bg || '#0d1117') : sp.fg;
  const bg = sp.inverse ? (sp.fg || '#c9d1d9') : sp.bg;
  const deco = [sp.underline ? 'underline' : '', sp.strike ? 'line-through' : ''].filter(Boolean).join(' ');
  return { ...(fg ? { color: fg } : {}), ...(bg ? { backgroundColor: bg } : {}), ...(sp.bold ? { fontWeight: 600 } : {}), ...(sp.dim ? { opacity: 0.7 } : {}), ...(sp.italic ? { fontStyle: 'italic' } : {}), ...(deco ? { textDecoration: deco } : {}) };
}

export function taPlainText(buf, maxLines = 120) {
  const lines = (buf?.lines ?? []).map(line => line.map(c => c.ch).join('').replace(/\s+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-maxLines).join('\n');
}

export function taWrapPaste(rawText, buf = null) {
  const s = String(rawText ?? '');
  if (!s || !buf?.bracketedPaste) return s;
  return `\x1b[200~${s.replace(/\x1b\[20[01]~/g, '')}\x1b[201~`;
}

export function taEncodeKeyEvent(ev, buf = null) {
  if (!ev || ev.isComposing || ev.metaKey) return null;
  const key = ev.key;
  if (!key || key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'CapsLock') return null;
  if (ev.ctrlKey && !ev.altKey) {
    if (key.length !== 1) return null;
    const code = key.toUpperCase().charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCharCode(code - 64);
    return key === '[' ? '\x1b' : key === '\\' ? '\x1c' : key === ']' ? '\x1d' : key === ' ' ? '\x00' : null;
  }
  if (ev.altKey && key.length === 1) return `\x1b${key}`;
  const pfx = buf?.appCursorKeys ? '\x1bO' : '\x1b[';
  const fixed = { Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b', ArrowUp: `${pfx}A`, ArrowDown: `${pfx}B`, ArrowRight: `${pfx}C`, ArrowLeft: `${pfx}D`, Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~' };
  return Object.hasOwn(fixed, key) ? fixed[key] : (key.length === 1 ? key : null);
}
