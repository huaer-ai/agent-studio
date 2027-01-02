// Wave AA1-B: Zero-Dep O(N) Syntax Highlighter & Intra-Line Word-Diff Highlighter for Desktop Diff Viewer.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `cds` / `CDS_` prefix.

const CDS_MAX_LINE_LEN = 600;
const CDS_MAX_WORD_TOKENS = 160;
const CDS_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return', 'try', 'catch', 'finally', 'throw',
  'import', 'export', 'from', 'default', 'as', 'async', 'await', 'function', 'const', 'let', 'var', 'class', 'extends',
  'new', 'this', 'super', 'typeof', 'instanceof', 'void', 'yield', 'in', 'of', 'true', 'false', 'null', 'undefined',
  'fun', 'val', 'object', 'data', 'sealed', 'override', 'private', 'public', 'internal', 'protected', 'when', 'suspend',
  'func', 'package', 'struct', 'interface', 'type', 'defer', 'go', 'chan', 'select', 'range', 'nil', 'map',
  'def', 'elif', 'lambda', 'pass', 'raise', 'with', 'None', 'True', 'False', 'and', 'or', 'not',
  'fn', 'pub', 'mut', 'impl', 'trait', 'enum', 'match', 'use', 'mod', 'crate', 'self', 'Self',
]);
const CDS_HASH_COMMENT = new Set(['py', 'sh', 'yaml', 'toml', 'rb', 'dockerfile']);
const CDS_PLAINTEXT = new Set(['text', 'md', 'txt', 'log']);

export function cdsLangForPath(filePath) {
  const base = String(filePath ?? '').split('/').pop().toLowerCase();
  if (!base) return 'text';
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile') return 'sh';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts'].includes(ext)) return 'js';
  if (['kt', 'kts', 'java', 'scala'].includes(ext)) return 'kt';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rs';
  if (ext === 'py') return 'py';
  if (['json', 'jsonc'].includes(ext)) return 'json';
  if (['yml', 'yaml'].includes(ext)) return 'yaml';
  if (ext === 'toml') return 'toml';
  if (['sh', 'bash', 'zsh'].includes(ext)) return 'sh';
  if (['rb'].includes(ext)) return 'rb';
  if (['css', 'scss', 'less', 'html', 'xml', 'sql', 'c', 'h', 'cpp', 'hpp', 'swift'].includes(ext)) return 'code';
  return 'text';
}

/** Single-pass O(N) non-backtracking syntax tokenizer for one line of code. */
export function cdsTokenizeLine(rawLine, lang) {
  const s = String(rawLine ?? '');
  if (!s || CDS_PLAINTEXT.has(lang) || s.length > CDS_MAX_LINE_LEN) return [{ text: s, kind: 'plain' }];
  const hashComment = CDS_HASH_COMMENT.has(lang);
  const out = [];
  let i = 0;
  let plainStart = 0;
  const flushPlain = end => {
    if (end > plainStart) out.push({ text: s.slice(plainStart, end), kind: 'plain' });
  };

  while (i < s.length) {
    const ch = s[i];
    const next = i + 1 < s.length ? s[i + 1] : '';
    if ((ch === '/' && next === '/') || (hashComment && ch === '#')) {
      flushPlain(i);
      out.push({ text: s.slice(i), kind: 'cmt' });
      return out;
    }
    if (ch === '/' && next === '*') {
      flushPlain(i);
      const end = s.indexOf('*/', i + 2);
      const stop = end >= 0 ? end + 2 : s.length;
      out.push({ text: s.slice(i, stop), kind: 'cmt' });
      i = stop; plainStart = i; continue;
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      if (lang === 'rs' && ch === '\'' && i + 1 < s.length && /[a-zA-Z_]/.test(s[i + 1]) && s[i + 2] !== '\'') {
        i += 1; continue;
      }
      let j = i + 1;
      let closed = false;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === ch) { j += 1; closed = true; break; }
        j += 1;
      }
      if (closed || ch !== '\'') {
        flushPlain(i);
        let look = j;
        while (look < s.length && (s[look] === ' ' || s[look] === '\t')) look += 1;
        const isKey = lang === 'json' && ch === '"' && s[look] === ':';
        out.push({ text: s.slice(i, j), kind: isKey ? 'key' : 'str' });
        i = j; plainStart = i; continue;
      }
    }
    if (ch >= '0' && ch <= '9' && (i === 0 || !/[A-Za-z0-9_$]/.test(s[i - 1]))) {
      let j = i + 1;
      while (j < s.length && /[0-9a-fA-FxXoObB._]/.test(s[j])) j += 1;
      flushPlain(i);
      out.push({ text: s.slice(i, j), kind: 'num' });
      i = j; plainStart = i; continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_$-]/.test(s[j])) j += 1;
      const word = s.slice(i, j);
      if (CDS_KEYWORDS.has(word)) {
        flushPlain(i);
        out.push({ text: word, kind: 'kw' });
        i = j; plainStart = i; continue;
      }
      if (j < s.length && s[j] === '(') {
        flushPlain(i);
        out.push({ text: word, kind: 'fn' });
        i = j; plainStart = i; continue;
      }
      i = j; continue;
    }
    i += 1;
  }
  flushPlain(s.length);
  return out;
}

function cdsSplitWords(str) {
  return String(str ?? '').match(/[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/g) ?? [];
}

/**
 * Compute compact intra-line word-diff segments (`{ text, changed }`) for a paired old/new line.
 * Uses prefix/suffix trimming + bounded middle matching to guarantee O(N) performance in the browser.
 */
export function cdsComputeWordDiff(oldStr, newStr) {
  const a = String(oldStr ?? '');
  const b = String(newStr ?? '');
  if (a === b || a.length > CDS_MAX_LINE_LEN || b.length > CDS_MAX_LINE_LEN) return null;
  const ta = cdsSplitWords(a);
  const tb = cdsSplitWords(b);
  if (ta.length === 0 || tb.length === 0 || ta.length > CDS_MAX_WORD_TOKENS || tb.length > CDS_MAX_WORD_TOKENS) return null;

  let p = 0;
  while (p < ta.length && p < tb.length && ta[p] === tb[p]) p += 1;
  let sa = ta.length - 1;
  let sb = tb.length - 1;
  while (sa >= p && sb >= p && ta[sa] === tb[sb]) { sa -= 1; sb -= 1; }
  if (p === 0 && sa === ta.length - 1 && sb === tb.length - 1) return null; // 100% unrelated lines

  const build = (tokens, endIdx) => {
    const segs = [];
    if (p > 0) segs.push({ text: tokens.slice(0, p).join(''), changed: false });
    if (endIdx >= p) segs.push({ text: tokens.slice(p, endIdx + 1).join(''), changed: true });
    if (endIdx + 1 < tokens.length) segs.push({ text: tokens.slice(endIdx + 1).join(''), changed: false });
    return segs;
  };
  return { oldSegs: build(ta, sa), newSegs: build(tb, sb) };
}

/** Pair consecutive del + add blocks in unified annotated lines to attach intra-line word-diff maps. */
export function cdsPairUnifiedWordDiffs(annotatedLines) {
  const map = new Map();
  const arr = Array.isArray(annotatedLines) ? annotatedLines : [];
  let i = 0;
  while (i < arr.length) {
    if (arr[i]?.kind !== 'del') { i += 1; continue; }
    const dels = [];
    while (i < arr.length && arr[i]?.kind === 'del') dels.push(arr[i++]);
    const adds = [];
    while (i < arr.length && arr[i]?.kind === 'add') adds.push(arr[i++]);
    const pairs = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairs; k += 1) {
      const wd = cdsComputeWordDiff(dels[k].snippet, adds[k].snippet);
      if (wd) {
        map.set(dels[k].idx, { mode: 'del', segs: wd.oldSegs });
        map.set(adds[k].idx, { mode: 'add', segs: wd.newSegs });
      }
    }
  }
  return map;
}

/** Render a syntax-highlighted (and optionally word-diff-highlighted) code fragment as lightweight React spans. */
export function cdsRenderCode(h, text, lang, wordDiff = null) {
  const renderSyn = (chunk, keyPrefix) => {
    const tokens = cdsTokenizeLine(chunk, lang);
    if (tokens.length === 1 && tokens[0].kind === 'plain') return tokens[0].text;
    return tokens.map((tk, idx) => (tk.kind === 'plain'
      ? tk.text
      : h('span', { key: `${keyPrefix}-${idx}`, className: `as-tok-${tk.kind}` }, tk.text)));
  };
  if (wordDiff && Array.isArray(wordDiff.segs) && wordDiff.segs.length > 0) {
    const cls = wordDiff.mode === 'del' ? 'as-wd-del' : 'as-wd-add';
    return wordDiff.segs.map((seg, i) => (seg.changed
      ? h('mark', { key: `w-${i}`, className: cls }, renderSyn(seg.text, `w${i}`))
      : h('span', { key: `u-${i}` }, renderSyn(seg.text, `u${i}`))));
  }
  return renderSyn(text, 't');
}
