// Zero-dependency VT100/ANSI terminal buffer & keyboard sequence encoder (v2.7).
// Inlined into workspaces-tab.mjs via assets.mjs; all top-level identifiers use `ta` / `TA_` prefix.

const TA_MAX_LINES = 800;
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

function taCloneStyle(s) {
  return { fg: s.fg, bg: s.bg, bold: s.bold, dim: s.dim };
}

function taStyleKey(s) {
  return `${s.fg || ''}|${s.bg || ''}|${s.bold ? 1 : 0}|${s.dim ? 1 : 0}`;
}

const TA_LOCAL_URL_RE = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s"'<>)\]]*)?)/gi;
const TA_ANSI_STRIP_RE = /\x1b(?:\[[0-9;?=>]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=><78c])/g;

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

export function taCreateBuffer() {
  return {
    lines: [[]], // array of cell arrays: { ch, fg, bg, bold, dim }
    row: 0,
    col: 0,
    style: { fg: null, bg: null, bold: false, dim: false },
    title: '',
    pendingEsc: '',
    altActive: false,
    savedMain: null,
    savedCursor: null,
  };
}

function taApplySgr(style, rawParams) {
  const parts = rawParams === '' ? [0] : rawParams.split(';').map(v => (v === '' ? 0 : Number(v)));
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i];
    if (!Number.isFinite(code) || code === 0) {
      style.fg = null; style.bg = null; style.bold = false; style.dim = false;
    } else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 22) { style.bold = false; style.dim = false; }
    else if (code === 39) style.fg = null;
    else if (code === 49) style.bg = null;
    else if (TA_FG_COLORS[code]) style.fg = TA_FG_COLORS[code];
    else if (TA_BG_COLORS[code]) style.bg = TA_BG_COLORS[code];
    else if ((code === 38 || code === 48) && parts[i + 1] === 5 && i + 2 < parts.length) {
      const col = taColor256(parts[i + 2]);
      if (code === 38) style.fg = col; else style.bg = col;
      i += 2;
    } else if ((code === 38 || code === 48) && parts[i + 1] === 2 && i + 4 < parts.length) {
      const col = `rgb(${parts[i + 2]},${parts[i + 3]},${parts[i + 4]})`;
      if (code === 38) style.fg = col; else style.bg = col;
      i += 4;
    }
  }
}

function taEnsureLine(buf, r) {
  while (buf.lines.length <= r) buf.lines.push([]);
  if (buf.lines.length > TA_MAX_LINES) {
    const drop = buf.lines.length - TA_MAX_LINES;
    buf.lines.splice(0, drop);
    buf.row = Math.max(0, buf.row - drop);
  }
}

function taPutChar(buf, ch) {
  taEnsureLine(buf, buf.row);
  const line = buf.lines[buf.row];
  while (line.length < buf.col) line.push({ ch: ' ', fg: null, bg: null, bold: false, dim: false });
  line[buf.col] = { ch, ...taCloneStyle(buf.style) };
  buf.col += 1;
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
        // CSI sequence: ESC [ <params> <final byte 0x40..0x7e>
        let j = i + 2;
        while (j < input.length && (input.charCodeAt(j) < 0x40 || input.charCodeAt(j) > 0x7e)) j += 1;
        if (j >= input.length) { buf.pendingEsc = input.slice(i); break; }
        const params = input.slice(i + 2, j);
        const cmd = input[j];
        const clean = params.replace(/^[?>=]/, '');
        const isPrivate = params.startsWith('?');
        const firstNum = Math.max(1, Number(clean.split(';')[0] || 1) || 1);
        if (isPrivate && (cmd === 'h' || cmd === 'l')) {
          const modes = clean.split(';');
          if (modes.some(m => m === '1049' || m === '47' || m === '1047')) {
            if (cmd === 'h' && !buf.altActive) {
              buf.savedMain = { lines: buf.lines, row: buf.row, col: buf.col };
              buf.lines = [[]]; buf.row = 0; buf.col = 0; buf.altActive = true;
            } else if (cmd === 'l' && buf.altActive && buf.savedMain) {
              buf.lines = buf.savedMain.lines; buf.row = buf.savedMain.row; buf.col = buf.savedMain.col;
              buf.savedMain = null; buf.altActive = false;
            }
          }
        } else if (cmd === 'm') taApplySgr(buf.style, clean);
        else if (cmd === 's') buf.savedCursor = { row: buf.row, col: buf.col };
        else if (cmd === 'u' && buf.savedCursor) { buf.row = buf.savedCursor.row; buf.col = buf.savedCursor.col; taEnsureLine(buf, buf.row); }
        else if (cmd === 'K') {
          taEnsureLine(buf, buf.row);
          const mode = Number(clean || 0) || 0;
          const line = buf.lines[buf.row];
          if (mode === 0) line.length = Math.min(line.length, buf.col);
          else if (mode === 1) { for (let k = 0; k < Math.min(buf.col, line.length); k += 1) line[k] = { ch: ' ', fg: null, bg: null, bold: false, dim: false }; }
          else if (mode === 2) line.length = 0;
        } else if (cmd === 'J') {
          const mode = Number(clean || 0) || 0;
          if (mode === 2 || mode === 3) { buf.lines = [[]]; buf.row = 0; buf.col = 0; }
          else if (mode === 0) {
            taEnsureLine(buf, buf.row);
            buf.lines[buf.row].length = Math.min(buf.lines[buf.row].length, buf.col);
            buf.lines.length = buf.row + 1;
          }
        } else if (cmd === 'H' || cmd === 'f') {
          const [rStr, cStr] = clean.split(';');
          const r = Math.max(1, Number(rStr || 1) || 1) - 1;
          const c = Math.max(1, Number(cStr || 1) || 1) - 1;
          if (buf.altActive || buf.lines.length <= 80) {
            buf.row = Math.min(r, 120);
            buf.col = c;
            taEnsureLine(buf, buf.row);
          } else {
            buf.col = c;
          }
        } else if (cmd === 'C') buf.col += firstNum;
        else if (cmd === 'D') buf.col = Math.max(0, buf.col - firstNum);
        else if (cmd === 'G') buf.col = Math.max(0, firstNum - 1);
        else if (cmd === 'A') buf.row = Math.max(0, buf.row - firstNum);
        else if (cmd === 'B') { buf.row += firstNum; taEnsureLine(buf, buf.row); }
        else if (cmd === 'P') {
          taEnsureLine(buf, buf.row);
          buf.lines[buf.row].splice(buf.col, firstNum);
        }
        i = j + 1;
        continue;
      }
      if (next === '7') { buf.savedCursor = { row: buf.row, col: buf.col }; i += 2; continue; }
      if (next === '8' && buf.savedCursor) { buf.row = buf.savedCursor.row; buf.col = buf.savedCursor.col; taEnsureLine(buf, buf.row); i += 2; continue; }
      if (next === ']') {
        // OSC sequence terminated by BEL (\x07) or ST (\x1b\\)
        let j = i + 2;
        let end = -1;
        let termLen = 1;
        while (j < input.length) {
          if (input[j] === '\x07') { end = j; termLen = 1; break; }
          if (input[j] === '\x1b' && input[j + 1] === '\\') { end = j; termLen = 2; break; }
          j += 1;
        }
        if (end < 0) {
          if (input.length - i < 512) { buf.pendingEsc = input.slice(i); break; }
          i += 2;
          continue;
        }
        const osc = input.slice(i + 2, end);
        const sep = osc.indexOf(';');
        if (sep > 0) {
          const code = osc.slice(0, sep);
          if (code === '0' || code === '2') buf.title = osc.slice(sep + 1).trim().slice(0, 64);
        }
        i = end + termLen;
        continue;
      }
      // 2-byte ESC sequence (e.g. ESC =, ESC >, ESC ( B)
      i += (next === '(' || next === ')') ? 3 : 2;
      continue;
    }
    if (ch === '\r') { buf.col = 0; i += 1; continue; }
    if (ch === '\n') { buf.row += 1; buf.col = 0; taEnsureLine(buf, buf.row); i += 1; continue; }
    if (ch === '\b') { buf.col = Math.max(0, buf.col - 1); i += 1; continue; }
    if (ch === '\t') {
      const spaces = 8 - (buf.col % 8);
      for (let s = 0; s < spaces; s += 1) taPutChar(buf, ' ');
      i += 1;
      continue;
    }
    if (ch === '\x07' || ch === '\x00') { i += 1; continue; }
    taPutChar(buf, ch);
    i += 1;
  }
  return buf;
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
        cur = { key: k, text: cell.ch, fg: cell.fg, bg: cell.bg, bold: cell.bold, dim: cell.dim };
        spans.push(cur);
      }
    }
    return spans;
  });
}

export function taPlainText(buf, maxLines = 120) {
  const lines = (buf?.lines ?? []).map(line => line.map(c => c.ch).join('').replace(/\s+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-maxLines).join('\n');
}

/** Encode a browser KeyboardEvent into a VT100/xterm byte string (returns null when key should be ignored). */
export function taEncodeKeyEvent(ev) {
  if (!ev || ev.isComposing) return null;
  const key = ev.key;
  if (!key || key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'CapsLock') return null;
  if (ev.metaKey) return null;
  if (ev.ctrlKey && !ev.altKey) {
    if (key.length === 1) {
      const upper = key.toUpperCase();
      const code = upper.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCharCode(code - 64);
      if (key === '[') return '\x1b';
      if (key === '\\') return '\x1c';
      if (key === ']') return '\x1d';
      if (key === ' ') return '\x00';
    }
    return null;
  }
  if (ev.altKey && key.length === 1) return `\x1b${key}`;
  switch (key) {
    case 'Enter': return '\r';
    case 'Backspace': return '\x7f';
    case 'Tab': return '\t';
    case 'Escape': return '\x1b';
    case 'ArrowUp': return '\x1b[A';
    case 'ArrowDown': return '\x1b[B';
    case 'ArrowRight': return '\x1b[C';
    case 'ArrowLeft': return '\x1b[D';
    case 'Home': return '\x1b[H';
    case 'End': return '\x1b[F';
    case 'Delete': return '\x1b[3~';
    case 'PageUp': return '\x1b[5~';
    case 'PageDown': return '\x1b[6~';
    default:
      return key.length === 1 ? key : null;
  }
}
