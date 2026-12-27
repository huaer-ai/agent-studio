// v2.1 Line-Level Diff Review Comments, Prompt Formatters (Diff Review, :ro Verifier, Forge Issues),
// and Inline Review UI Primitives. Inlined into workspaces-tab.mjs via assets.mjs (`cdr` / `CDR_` prefix).

const CDR_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const CDR_META_RE = /^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/;
const CDR_PLUMBING_RE = /^(?:diff --git |index |--- |\+\+\+ |new file|deleted file mode |old mode |new mode |(?:dis)?similarity index )/;
const CDR_STORAGE_PREFIX = 'as_diff_review:';

export function cdrIsDiffPlumbingHeader(raw) {
  return CDR_PLUMBING_RE.test(String(raw ?? ''));
}

export function cdrLoadReviewDraft(workspaceId) {
  if (!workspaceId) return [];
  try {
    const raw = globalThis.sessionStorage?.getItem?.(`${CDR_STORAGE_PREFIX}${workspaceId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, 50) : [];
  } catch (err) {
    void err;
    return [];
  }
}

export function cdrSaveReviewDraft(workspaceId, comments) {
  if (!workspaceId) return;
  try {
    const key = `${CDR_STORAGE_PREFIX}${workspaceId}`;
    if (!Array.isArray(comments) || comments.length === 0) globalThis.sessionStorage?.removeItem?.(key);
    else globalThis.sessionStorage?.setItem?.(key, JSON.stringify(comments.slice(0, 50)));
  } catch (err) { void err; }
}

/** Annotate unified diff lines with exact old/new line numbers and commentability metadata. */
export function cdrAnnotateUnifiedLines(lines) {
  const arr = Array.isArray(lines) ? lines : [];
  const out = [];
  let oldNo = 0;
  let newNo = 0;
  let hunkIdx = 0;
  for (let idx = 0; idx < arr.length; idx++) {
    const raw = String(arr[idx] ?? '');
    const hm = CDR_HUNK_RE.exec(raw);
    if (hm) {
      oldNo = Number(hm[1]);
      newNo = Number(hm[2]);
      out.push({ idx, raw, kind: 'hunk', hunkIndex: hunkIdx++, oldNo: '', newNo: '', lineNo: null, side: null, snippet: '', commentable: false });
      continue;
    }
    if (CDR_META_RE.test(raw)) {
      out.push({ idx, raw, kind: 'meta', oldNo: '', newNo: '', lineNo: null, side: null, snippet: '', commentable: false });
      continue;
    }
    if (raw.startsWith('+')) {
      const no = newNo > 0 ? newNo++ : idx + 1;
      out.push({ idx, raw, kind: 'add', oldNo: '', newNo: no, lineNo: no, side: 'new', snippet: raw.slice(1), commentable: true });
      continue;
    }
    if (raw.startsWith('-')) {
      const no = oldNo > 0 ? oldNo++ : idx + 1;
      out.push({ idx, raw, kind: 'del', oldNo: no, newNo: '', lineNo: no, side: 'old', snippet: raw.slice(1), commentable: true });
      continue;
    }
    const oNo = oldNo > 0 ? oldNo++ : '';
    const nNo = newNo > 0 ? newNo++ : '';
    const lineNo = nNo || oNo || (idx + 1);
    out.push({
      idx, raw, kind: 'ctx', oldNo: oNo, newNo: nNo, lineNo,
      side: nNo ? 'new' : 'old', snippet: raw.startsWith(' ') ? raw.slice(1) : raw,
      commentable: Boolean(lineNo),
    });
  }
  return out;
}

/** Format collected line-level diff comments into a concise, actionable prompt for the coding agent. */
export function cdrFormatReviewPrompt(comments) {
  const list = Array.isArray(comments) ? comments.filter(c => c && c.path && String(c.body ?? '').trim()) : [];
  if (list.length === 0) return '';
  const byFile = new Map();
  for (const c of list) {
    if (!byFile.has(c.path)) byFile.set(c.path, []);
    byFile.get(c.path).push(c);
  }
  const lines = ['Please address the following inline diff review comments and verify the changes:'];
  for (const [path, items] of byFile.entries()) {
    lines.push('', `### \`${path}\``);
    for (const item of items) {
      const sideTag = item.side === 'old' ? ' (removed line)' : '';
      const lineRef = item.line ? `L${item.line}${sideTag}` : 'file';
      const snip = String(item.snippet ?? '').trim().slice(0, 140);
      lines.push(`- **${lineRef}**: ${String(item.body).trim()}`);
      if (snip) lines.push(`  Code: \`${snip.replace(/`/g, "'")}\``);
    }
  }
  return lines.join('\n').slice(0, 8000);
}

/** Format a :ro Verifier verdict & findings into a targeted fix prompt for the coding agent. */
export function cdrFormatVerifierPrompt(result) {
  if (!result) return '';
  const verdict = String(result.verdict ?? 'needs_human').toUpperCase();
  const lines = [
    `Read-only Verifier (:ro) reported verdict **${verdict}**. Please inspect and fix the issues below:`,
  ];
  if (result.summary) lines.push('', String(result.summary).trim());
  const findings = Array.isArray(result.findings) ? result.findings.filter(Boolean) : [];
  if (findings.length > 0) {
    lines.push('', 'Findings:');
    findings.forEach((f, i) => lines.push(`${i + 1}. ${String(f).trim()}`));
  }
  lines.push('', 'After fixing, run relevant tests and confirm the findings are resolved.');
  return lines.join('\n').slice(0, 8000);
}

/** Format a GitHub / GitLab Issue into a structured implementation prompt for the active chat session. */
export function cdrFormatIssuePrompt(issue) {
  if (!issue?.number) return '';
  const lines = [`Please work on Issue #${issue.number}: ${issue.title || ''}`.trim()];
  if (issue.repo) lines.push(`Repository: ${issue.repo}`);
  if (issue.url) lines.push(`URL: ${issue.url}`);
  if (Array.isArray(issue.labels) && issue.labels.length > 0) lines.push(`Labels: ${issue.labels.join(', ')}`);
  const body = String(issue.body || issue.body_excerpt || '').trim();
  if (body) lines.push('', body.slice(0, 3600));
  lines.push('', `When preparing a PR, include "Closes #${issue.number}".`);
  return lines.join('\n').slice(0, 8000);
}

/** Deliver a formatted prompt into the active DSH session, falling back cleanly to clipboard copy when unavailable. */
export async function cdrDeliverPrompt(sendPrompt, promptText, t, extraBlocks = null) {
  const clean = String(promptText ?? '').trim();
  if (!clean) return { ok: false, delivered: 'none' };
  if (typeof sendPrompt === 'function') {
    const hasExtra = Array.isArray(extraBlocks) && extraBlocks.length > 0;
    const res = hasExtra ? await sendPrompt(clean, 'queue', extraBlocks) : await sendPrompt(clean);
    if (res?.ok !== false) {
      return { ok: true, delivered: 'session', message: t?.diffReviewSent ?? 'Sent directly to active Agent session.' };
    }
    if (res?.reason !== 'unavailable') {
      const msg = res?.error?.message || res?.error || 'Failed to send prompt to session.';
      throw new Error(String(msg));
    }
  }
  if (globalThis.navigator?.clipboard?.writeText) {
    await globalThis.navigator.clipboard.writeText(clean);
    return { ok: true, delivered: 'clipboard', message: t?.diffReviewCopied ?? 'Copied prompt to clipboard (paste into chat to run).' };
  }
  throw new Error(t?.diffReviewSendUnavailable ?? 'Active session prompt delivery is unavailable.');
}

export function createInlineCommentBox({ React, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function InlineCommentBox({ t, target, onSave, onCancel }) {
    const [text, setText] = useState('');
    const inputRef = useRef(null);
    useEffect(() => { inputRef.current?.focus?.(); }, [target?.path, target?.line, target?.side]);

    const submit = ev => {
      ev?.preventDefault?.();
      const body = text.trim();
      if (!body) return;
      onSave({ ...target, body });
      setText('');
    };

    return h('form', {
      className: 'as-diff-comment-form', onSubmit: submit, onClick: e => e.stopPropagation(),
      'data-testid': 'diff-line-comment-form',
    },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', fontSize: '11.5px' } },
        h('span', { className: 'as-mono as-muted' }, `${target.path}:${target.line}${target.side === 'old' ? ' (-)' : ''}`),
        h('span', { className: 'as-muted' }, '⌘/Ctrl+Enter')),
      h('textarea', {
        ref: inputRef, className: 'as-input', rows: 2,
        style: { padding: '5px 8px', fontSize: '12px', resize: 'vertical' },
        value: text,
        placeholder: t.diffReviewPlaceholder ?? 'Add review comment for this line…',
        onChange: e => setText(e.target.value),
        onKeyDown: e => {
          if (e.key === 'Escape') { e.preventDefault(); onCancel?.(); }
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
        },
        'data-testid': 'diff-line-comment-input',
      }),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: t.diffReviewAddBtn ?? 'Add Comment', small: true, variant: 'primary', submit: true,
          disabled: !text.trim(), testId: 'diff-line-comment-save',
        }),
        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: onCancel, testId: 'diff-line-comment-cancel' })));
  };
}

export function cdrRenderInlineComments(h, Button, list, onRemove, t) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return h('div', { className: 'as-diff-comment-stack', onClick: e => e.stopPropagation() },
    ...list.map(c => h('div', { key: c.id, className: 'as-diff-comment-card', 'data-testid': `diff-inline-comment-${c.line}` },
      h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', padding: '0 5px', flex: 'none' } }, `L${c.line}`),
      h('span', { className: 'as-grow', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, c.body),
      h(Button, { label: '×', small: true, variant: 'ghost', title: t?.diffReviewRemoveBtn ?? 'Remove', onClick: () => onRemove?.(c.id), testId: `diff-inline-comment-del-${c.id}` }))));
}

export function createDiffReviewBar({ React, Button }) {
  const h = React.createElement;
  const { useState } = React;

  return function DiffReviewBar({ t, comments, sending, onSend, onRemove, onClear, onJumpFile }) {
    const [expanded, setExpanded] = useState(false);
    const list = Array.isArray(comments) ? comments : [];
    if (list.length === 0) return null;

    return h('div', { className: 'as-diff-review-bar', 'data-testid': 'diff-review-bar' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
        h('button', {
          type: 'button', className: 'as-btn as-btn-small as-btn-ghost',
          onClick: () => setExpanded(v => !v), 'data-testid': 'diff-review-toggle',
        }, `💬 ${t.diffReviewCount ? t.diffReviewCount(list.length) : `${list.length} review comment${list.length === 1 ? '' : 's'}`} ${expanded ? '▴' : '▾'}`),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.diffReviewClearBtn ?? 'Clear', small: true, variant: 'ghost', disabled: sending, onClick: onClear, testId: 'diff-review-clear' }),
          h(Button, {
            label: sending
              ? (t.loading ?? 'Sending…')
              : `✨ ${t.diffReviewSendBtn ? t.diffReviewSendBtn(list.length) : `Send ${list.length} to Agent`}`,
            small: true, variant: 'primary', disabled: sending, onClick: onSend, testId: 'diff-review-send',
          }))),
      expanded ? h('div', { className: 'as-scroll', style: { maxHeight: '140px', display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
        ...list.map(c => h('div', { key: c.id, className: 'as-list-row', style: { fontSize: '11.5px', minHeight: '26px' } },
          h('button', {
            type: 'button', className: 'as-cockpit-link as-mono', style: { flex: 'none' },
            onClick: () => onJumpFile?.(c.path),
          }, `${c.path}:${c.line}`),
          h('span', { className: 'as-name', title: c.body }, c.body),
          h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => onRemove?.(c.id) })))) : null);
  };
}
