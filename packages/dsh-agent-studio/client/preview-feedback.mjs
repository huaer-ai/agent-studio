// v2.2 Interactive Preview Diagnostics & Feedback-to-Agent Panel (P1-3).
// Works across BOTH Mode 5A and Mode 5B (I14 CSP Sandbox) via `preview.inspect` + safe postMessage listener.
// Inlined into workspaces-tab.mjs via assets.mjs (`pvf` / `PVF_` prefix).
import { cdrDeliverPrompt } from './cockpit-diff-review.mjs';

const PVF_VP_LABELS = Object.freeze({
  desktop: 'Desktop (100%)',
  tablet: 'Tablet (768px)',
  mobile: 'Mobile (390px)',
});

/** Safely combine a preview URL with an edited relative route path while preserving existing query params. */
export function pvfBuildFrameUrl(rawBaseUrl, rawPath = '/') {
  const cleanPath = String(rawPath ?? '/').trim() || '/';
  const normalized = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  if (!rawBaseUrl) return normalized;
  try {
    const base = new URL(rawBaseUrl, globalThis.location?.origin || 'http://127.0.0.1');
    const target = new URL(normalized, base.origin);
    const baseRoot = base.pathname.replace(/\/+$/, '');
    const mergedPath = baseRoot && !target.pathname.startsWith(baseRoot + '/') && target.pathname !== baseRoot
      ? `${baseRoot}${target.pathname}`
      : target.pathname;
    const out = new URL(mergedPath + target.search + target.hash, base.origin);
    for (const [k, v] of base.searchParams.entries()) {
      if (!out.searchParams.has(k)) out.searchParams.set(k, v);
    }
    return /^https?:\/\//i.test(rawBaseUrl) ? out.href : `${out.pathname}${out.search}${out.hash}`;
  } catch (err) {
    console.warn('agent-studio: preview URL join fallback:', err?.message ?? err);
    return rawBaseUrl;
  }
}

/** Format live preview diagnostics, runtime/dev-server errors, viewport context & visual note for the coding agent. */
export function pvfFormatPreviewPrompt({ preview, path = '/', viewport = 'desktop', inspect = null, clientErrors = [], note = '' } = {}) {
  const port = preview?.target_port ?? inspect?.target_port ?? '';
  const vpLabel = PVF_VP_LABELS[viewport] ?? viewport;
  const lines = [
    `Please inspect and fix the issue observed in the live Preview (port :${port}, route \`${path || '/'}\`, viewport ${vpLabel}):`,
  ];
  if (note && String(note).trim()) {
    lines.push('', `### User Feedback`, String(note).trim());
  }
  if (inspect) {
    const statusLine = inspect.http_status
      ? `HTTP ${inspect.http_status} (${inspect.latency_ms ?? 0}ms${inspect.content_type ? `, ${inspect.content_type}` : ''})`
      : (inspect.probe_error || 'unreachable');
    lines.push('', `### Page Probe`, `- Status: ${statusLine}`);
    if (inspect.title) lines.push(`- Title: ${inspect.title}`);
    if (inspect.probe_error) lines.push(`- Probe error: ${inspect.probe_error}`);
    if (Array.isArray(inspect.detected_errors) && inspect.detected_errors.length > 0) {
      lines.push('', '### Detected Page / Build Errors');
      for (const e of inspect.detected_errors) lines.push(`- ${e}`);
    }
    if (Array.isArray(inspect.server_log_errors) && inspect.server_log_errors.length > 0) {
      lines.push('', '### Dev Server Log Errors');
      for (const e of inspect.server_log_errors) lines.push(`- \`${e.replace(/`/g, "'")}\``);
    }
  }
  const cErrs = Array.isArray(clientErrors) ? clientErrors.filter(Boolean) : [];
  if (cErrs.length > 0) {
    lines.push('', '### Browser Runtime / Console Errors');
    for (const e of cErrs.slice(-10)) {
      lines.push(`- [${e.kind || 'error'}] ${String(e.message ?? e).slice(0, 320)}`);
    }
  }
  lines.push('', 'After fixing the root cause, verify the preview route renders cleanly without errors.');
  return lines.join('\n').slice(0, 8000);
}

export function createPreviewFeedbackPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function PreviewFeedbackPanel({ t, preview, path, viewport, clientErrors = [], onClearClientErrors, onSendPrompt }) {
    const [inspect, setInspect] = useState(null);
    const [inspecting, setInspecting] = useState(false);
    const [note, setNote] = useState('');
    const [sending, setSending] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);

    const runInspect = async () => {
      if (inspecting || !preview?.preview_id) return;
      setInspecting(true);
      setError(null);
      setFeedback(null);
      try {
        const res = await call('preview.inspect', { preview_id: preview.preview_id, path: path || '/' });
        setInspect(res ?? null);
      } catch (err) {
        setError(err);
      } finally {
        setInspecting(false);
      }
    };

    const sendToAgent = async ev => {
      ev?.preventDefault?.();
      if (sending) return;
      let latestInspect = inspect;
      if (!latestInspect && !note.trim() && clientErrors.length === 0 && preview?.preview_id) {
        setInspecting(true);
        try {
          latestInspect = await call('preview.inspect', { preview_id: preview.preview_id, path: path || '/' });
          setInspect(latestInspect ?? null);
        } catch (err) {
          setError(err);
          setInspecting(false);
          return;
        } finally {
          setInspecting(false);
        }
      }
      const prompt = pvfFormatPreviewPrompt({ preview, path, viewport, inspect: latestInspect, clientErrors, note });
      if (!prompt) return;
      setSending(true);
      setError(null);
      setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, prompt, t);
        if (out?.message) setFeedback(out.message);
        setNote('');
      } catch (err) {
        setError(err);
      } finally {
        setSending(false);
      }
    };

    const allErrors = [
      ...(inspect?.probe_error ? [{ kind: 'probe', message: inspect.probe_error }] : []),
      ...((inspect?.detected_errors ?? []).map(m => ({ kind: 'page', message: m }))),
      ...((inspect?.server_log_errors ?? []).map(m => ({ kind: 'server', message: m }))),
      ...clientErrors.map(e => ({ kind: e.kind || 'console', message: e.message || String(e) })),
    ];
    const hasErrors = allErrors.length > 0;
    const statusTone = inspect ? (inspect.ok && !hasErrors ? 'ok' : 'bad') : (hasErrors ? 'bad' : undefined);

    return h('div', { className: 'as-pv-diag', 'data-testid': 'preview-feedback-panel' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
        h('div', { className: 'as-chips' },
          h(Button, {
            label: inspecting ? (t.loading ?? 'Inspecting…') : `🔍 ${t.previewInspectBtn ?? 'Inspect Errors'}`,
            small: true, disabled: inspecting || sending, onClick: () => void runInspect(), testId: 'preview-inspect-btn',
          }),
          inspect ? h('span', { className: 'as-chip as-mono', 'data-tone': statusTone, 'data-testid': 'preview-inspect-status' },
            inspect.http_status ? `HTTP ${inspect.http_status} · ${inspect.latency_ms}ms` : (t.previewUnreachable ?? 'Unreachable')) : null,
          inspect?.title ? h('span', { className: 'as-muted', style: { fontSize: '11.5px', maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: inspect.title }, inspect.title) : null,
          hasErrors ? h('span', { className: 'as-chip', 'data-tone': 'bad', 'data-testid': 'preview-error-count' },
            t.previewErrorCount ? t.previewErrorCount(allErrors.length) : `${allErrors.length} error${allErrors.length === 1 ? '' : 's'}`) : null),
        clientErrors.length > 0 && onClearClientErrors
          ? h(Button, { label: t.diffReviewClearBtn ?? 'Clear', small: true, variant: 'ghost', onClick: onClearClientErrors })
          : null),

      error ? h(Problem, { t, error, testId: 'preview-inspect-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'preview-feedback-sent' }, feedback) : null,

      hasErrors ? h('div', { className: 'as-pv-errors as-mono', 'data-testid': 'preview-error-list' },
        ...allErrors.slice(0, 8).map((item, idx) => h('div', { key: idx, className: 'as-pv-err-row' },
          h('span', { className: 'as-chip', 'data-tone': 'bad', style: { fontSize: '9.5px', padding: '0 5px', flex: 'none' } }, item.kind),
          h('span', { className: 'as-grow', style: { wordBreak: 'break-word' } }, item.message)))) : null,

      h('form', { className: 'as-row', style: { flexWrap: 'nowrap', gap: '6px' }, onSubmit: sendToAgent },
        h('input', {
          className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
          value: note, disabled: sending,
          placeholder: t.previewFeedbackPlaceholder ?? 'Describe a UI / runtime issue to fix (viewport & errors auto-attached)…',
          onChange: e => setNote(e.target.value), 'data-testid': 'preview-feedback-input',
        }),
        h(Button, {
          label: sending ? (t.loading ?? 'Sending…') : `✨ ${t.previewSendAgentBtn ?? 'Send to Agent'}`,
          small: true, variant: hasErrors || note.trim() ? 'primary' : undefined,
          submit: true, disabled: sending || inspecting, testId: 'preview-send-to-agent',
        })));
  };
}
