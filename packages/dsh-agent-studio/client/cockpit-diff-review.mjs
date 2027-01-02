// v2.1 / Wave Z1-A: Multi-Line Range & File-Level Diff Review Comments, Prompt Formatters
// (Diff Review, :ro Verifier, Forge Issues) and Inline Review UI Primitives.
// Inlined into workspaces-tab.mjs via assets.mjs (`cdr` / `CDR_` prefix).

const CDR_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const CDR_META_RE = /^(?:diff --git |index |--- |\+\+\+ |\\ |new file|deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |(?:dis)?similarity index |Binary files )/;
const CDR_PLUMBING_RE = /^(?:diff --git |index |--- |\+\+\+ |new file|deleted file mode |old mode |new mode |(?:dis)?similarity index )/;
const CDR_STORAGE_PREFIX = 'as_diff_review:';

export const CDR_REVIEW_TAGS = Object.freeze([
  { id: 'bug', label: 'Bug', labelZh: '缺陷', tone: 'bad' },
  { id: 'refactor', label: 'Refactor', labelZh: '重构', tone: 'accent' },
  { id: 'test', label: 'Test', labelZh: '测试', tone: 'ok' },
  { id: 'nit', label: 'Nit', labelZh: '细节', tone: '' },
  { id: 'question', label: 'Question', labelZh: '疑问', tone: 'warn' },
]);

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

export function cdrFormatLocBadge(item) {
  if (!item?.line) return 'File';
  const range = item.endLine && item.endLine > item.line ? `L${item.line}-L${item.endLine}` : `L${item.line}`;
  return item.side === 'old' ? `${range}(-)` : range;
}

/** Format collected line/range/file diff comments into a concise, actionable prompt for the coding agent. */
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
      const lineRef = item.line
        ? (item.endLine && item.endLine > item.line ? `L${item.line}-L${item.endLine}${sideTag}` : `L${item.line}${sideTag}`)
        : 'File comment';
      const tagPrefix = item.tag ? `[${String(item.tag).toUpperCase()}] ` : '';
      lines.push(`- **${lineRef}**: ${tagPrefix}${String(item.body).trim()}`);
      const rawSnip = String(item.snippet ?? '').trim();
      if (rawSnip) {
        if (rawSnip.includes('\n')) {
          lines.push('  ```', ...rawSnip.slice(0, 600).split('\n').map(l => `  ${l.replace(/```/g, "'''")}`), '  ```');
        } else {
          lines.push(`  Code: \`${rawSnip.slice(0, 140).replace(/`/g, "'")}\``);
        }
      }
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
export async function cdrDeliverPrompt(sendPrompt, promptText, t, extraBlocks = null, mode = 'queue') {
  const clean = String(promptText ?? '').trim();
  if (!clean) return { ok: false, delivered: 'none' };
  const safeMode = mode === 'steer' ? 'steer' : 'queue';
  if (typeof sendPrompt === 'function') {
    const hasExtra = Array.isArray(extraBlocks) && extraBlocks.length > 0;
    const res = hasExtra
      ? await sendPrompt(clean, safeMode, extraBlocks)
      : (safeMode === 'steer' ? await sendPrompt(clean, 'steer') : await sendPrompt(clean));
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

  return function InlineCommentBox({ t, target, initialBody = '', initialTag = '', isEditing = false, onSave, onCancel }) {
    const zh = /[\u4e00-\u9fff]/.test(String(t?.cockpitChangesTab ?? ''));
    const [text, setText] = useState(initialBody);
    const [tag, setTag] = useState(initialTag);
    const inputRef = useRef(null);
    const prevPathRef = useRef(target?.path);
    useEffect(() => {
      if (prevPathRef.current !== target?.path || isEditing) {
        prevPathRef.current = target?.path;
        setText(initialBody);
        setTag(initialTag);
      }
      inputRef.current?.focus?.();
    }, [target?.path, target?.line, target?.endLine, target?.side, isEditing, initialBody, initialTag]);

    const submit = ev => {
      ev?.preventDefault?.();
      const body = text.trim();
      if (!body) return;
      onSave({ ...target, body, ...(tag ? { tag } : { tag: '' }) });
      setText('');
    };

    const locText = target.line
      ? `${target.path}:${cdrFormatLocBadge(target)}`
      : `${target.path} (${zh ? '文件级批注' : 'File comment'})`;

    return h('form', {
      className: 'as-diff-comment-form', onSubmit: submit, onClick: e => e.stopPropagation(),
      'data-testid': 'diff-line-comment-form',
    },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', fontSize: '11.5px', gap: '6px' } },
        h('span', { className: 'as-mono as-muted' }, locText),
        h('span', { className: 'as-muted' }, '⌘/Ctrl+Enter')),
      h('div', { className: 'as-row', style: { gap: '4px', flexWrap: 'wrap' } },
        ...CDR_REVIEW_TAGS.map(tg => h('button', {
          key: tg.id, type: 'button', className: 'as-diff-tag-chip',
          'data-active': String(tag === tg.id), 'data-tone': tg.tone || undefined,
          onClick: () => setTag(cur => (cur === tg.id ? '' : tg.id)),
          'data-testid': `diff-comment-tag-${tg.id}`,
        }, zh ? tg.labelZh : tg.label))),
      h('textarea', {
        ref: inputRef, className: 'as-input', rows: 2,
        style: { padding: '5px 8px', fontSize: '12px', resize: 'vertical' },
        value: text,
        placeholder: t.diffReviewPlaceholder ?? 'Add review comment (Shift+click another line for range)…',
        onChange: e => setText(e.target.value),
        onKeyDown: e => {
          if (e.key === 'Escape') { e.preventDefault(); onCancel?.(); }
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
        },
        'data-testid': 'diff-line-comment-input',
      }),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: isEditing ? (t.save ?? 'Save') : (t.diffReviewAddBtn ?? 'Add Comment'),
          small: true, variant: 'primary', submit: true,
          disabled: !text.trim(), testId: 'diff-line-comment-save',
        }),
        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: onCancel, testId: 'diff-line-comment-cancel' })));
  };
}

export function cdrRenderInlineComments(h, Button, list, onRemove, t, onEdit = null) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return h('div', { className: 'as-diff-comment-stack', onClick: e => e.stopPropagation() },
    ...list.map(c => {
      const tagMeta = c.tag ? CDR_REVIEW_TAGS.find(x => x.id === c.tag) : null;
      return h('div', { key: c.id, className: 'as-diff-comment-card', 'data-testid': `diff-inline-comment-${c.line ?? 'file'}` },
        h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', padding: '0 5px', flex: 'none' } }, cdrFormatLocBadge(c)),
        tagMeta ? h('span', { className: 'as-chip', 'data-tone': tagMeta.tone || undefined, style: { fontSize: '10px', padding: '0 5px', flex: 'none' } }, tagMeta.label) : null,
        h('span', { className: 'as-grow', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, c.body),
        onEdit ? h(Button, { label: '✎', small: true, variant: 'ghost', title: t?.edit ?? 'Edit', onClick: () => onEdit(c), testId: `diff-inline-comment-edit-${c.id}` }) : null,
        h(Button, { label: '×', small: true, variant: 'ghost', title: t?.diffReviewRemoveBtn ?? 'Remove', onClick: () => onRemove?.(c.id), testId: `diff-inline-comment-del-${c.id}` }));
    }));
}

export function createDiffReviewBar({ React, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function DiffReviewBar({ t, comments, sending, prBinding = null, onSend, onSubmitPrReview = null, onRemove, onEdit, onClear, onJumpFile }) {
    const zh = /[\u4e00-\u9fff]/.test(String(t?.cockpitChangesTab ?? ''));
    const [expanded, setExpanded] = useState(false);
    const [showPreview, setShowPreview] = useState(false);
    const [prReviewOpen, setPrReviewOpen] = useState(false);
    const [prEvent, setPrEvent] = useState('COMMENT');
    const [prSummary, setPrSummary] = useState('');
    const [mode, setMode] = useState('queue');
    const [copied, setCopied] = useState(false);
    const copyTimerRef = useRef(null);
    useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);
    const list = Array.isArray(comments) ? comments : [];
    if (list.length === 0) return null;
    const fileCount = new Set(list.map(c => c.path)).size;

    const copyMd = async () => {
      const md = cdrFormatReviewPrompt(list);
      if (!md || !globalThis.navigator?.clipboard?.writeText) return;
      try {
        await globalThis.navigator.clipboard.writeText(md);
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; setCopied(false); }, 1600);
      } catch (err) { void err; }
    };

    const submitPr = async ev => {
      ev?.preventDefault?.();
      if (!onSubmitPrReview || sending) return;
      const ok = await onSubmitPrReview(prEvent, prSummary.trim());
      if (ok !== false) { setPrReviewOpen(false); setPrSummary(''); }
    };

    return h('div', { className: 'as-diff-review-bar', 'data-testid': 'diff-review-bar' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'as-btn as-btn-small as-btn-ghost',
          onClick: () => setExpanded(v => !v), 'data-testid': 'diff-review-toggle',
        }, `${t.diffReviewCount ? t.diffReviewCount(list.length) : `${list.length} review comment${list.length === 1 ? '' : 's'}`} · ${fileCount}f ${expanded ? '▴' : '▾'}`),
        h('div', { className: 'as-actions', style: { gap: '4px', flexWrap: 'wrap' } },
          h('div', { className: 'as-seg' },
            h(Button, { label: zh ? '排队' : 'Queue', small: true, pressed: mode === 'queue', disabled: sending, onClick: () => setMode('queue'), testId: 'diff-review-mode-queue' }),
            h(Button, { label: zh ? '插队' : 'Steer', small: true, pressed: mode === 'steer', disabled: sending, onClick: () => setMode('steer'), testId: 'diff-review-mode-steer' })),
          h(Button, { label: showPreview ? (zh ? '隐藏预览' : 'Hide MD') : (zh ? '预览' : 'Preview'), small: true, variant: 'ghost', onClick: () => setShowPreview(v => !v), testId: 'diff-review-preview-toggle' }),
          h(Button, { label: copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制 MD' : 'Copy MD'), small: true, variant: 'ghost', onClick: () => void copyMd(), testId: 'diff-review-copy-md' }),
          prBinding && onSubmitPrReview ? h(Button, {
            label: zh ? `提交 PR #${prBinding.pr_number} 评审` : `Submit PR #${prBinding.pr_number}`,
            small: true, variant: 'ghost', pressed: prReviewOpen, disabled: sending,
            onClick: () => setPrReviewOpen(v => !v), testId: 'diff-review-pr-toggle',
          }) : null,
          h(Button, { label: t.diffReviewClearBtn ?? 'Clear', small: true, variant: 'ghost', disabled: sending, onClick: onClear, testId: 'diff-review-clear' }),
          h(Button, {
            label: sending
              ? (t.loading ?? 'Sending…')
              : `${t.diffReviewSendBtn ? t.diffReviewSendBtn(list.length) : `Send ${list.length} to Agent`}`,
            small: true, variant: 'primary', disabled: sending, onClick: () => onSend?.(mode), testId: 'diff-review-send',
          }))),
      prReviewOpen && prBinding ? h('form', { className: 'as-row', style: { gap: '4px', marginTop: '5px', flexWrap: 'wrap' }, onSubmit: submitPr, 'data-testid': 'diff-review-pr-form' },
        h('select', { className: 'as-input', style: { width: '140px', padding: '3px 6px', fontSize: '11.5px' }, value: prEvent, onChange: e => setPrEvent(e.target.value), 'data-testid': 'diff-review-pr-event' },
          h('option', { value: 'COMMENT' }, zh ? '仅评论 (Comment)' : 'Comment'),
          h('option', { value: 'REQUEST_CHANGES' }, zh ? '请求修改 (Request Changes)' : 'Request Changes'),
          h('option', { value: 'APPROVE' }, zh ? '批准 (Approve)' : 'Approve')),
        h('input', {
          className: 'as-input as-grow', style: { padding: '3px 8px', fontSize: '11.5px', minWidth: '140px' },
          value: prSummary, disabled: sending, placeholder: zh ? 'PR 评审总评（可选）…' : 'Review summary (optional)…',
          onChange: e => setPrSummary(e.target.value), 'data-testid': 'diff-review-pr-summary',
        }),
        h(Button, { label: sending ? '…' : (zh ? '发布评审' : 'Post Review'), small: true, variant: 'primary', submit: true, disabled: sending, testId: 'diff-review-pr-submit' })) : null,
      showPreview ? h('pre', { className: 'as-diff-view as-mono', style: { maxHeight: '140px', marginTop: '4px', fontSize: '11px', whiteSpace: 'pre-wrap' }, 'data-testid': 'diff-review-preview' }, cdrFormatReviewPrompt(list)) : null,
      expanded ? h('div', { className: 'as-scroll', style: { maxHeight: '150px', display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
        ...list.map(c => h('div', { key: c.id, className: 'as-list-row', style: { fontSize: '11.5px', minHeight: '26px' } },
          h('button', {
            type: 'button', className: 'as-cockpit-link as-mono', style: { flex: 'none' },
            onClick: () => onJumpFile?.(c.path),
          }, `${c.path}:${cdrFormatLocBadge(c)}`),
          c.tag ? h('span', { className: 'as-chip', style: { fontSize: '9.5px', padding: '0 4px', flex: 'none' } }, c.tag) : null,
          h('span', { className: 'as-name', title: c.body }, c.body),
          onEdit ? h(Button, { label: '✎', small: true, variant: 'ghost', onClick: () => { onJumpFile?.(c.path); onEdit(c); } }) : null,
          h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => onRemove?.(c.id) })))) : null);
  };
}
