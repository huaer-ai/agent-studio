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
    if (baseRoot === '/__agent-studio-preview/auth') {
      const out = new URL(base.href);
      if (normalized !== '/') out.searchParams.set('next', target.pathname + target.search + target.hash);
      return /^https?:\/\//i.test(rawBaseUrl) ? out.href : `${out.pathname}${out.search}${out.hash}`;
    }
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

/** Format live preview diagnostics, visual/DOM snapshot, runtime/dev-server errors, viewport context & visual note for the coding agent. */
export function pvfFormatPreviewPrompt({ preview, path = '/', viewport = 'desktop', inspect = null, snapshot = null, clientErrors = [], note = '' } = {}) {
  const port = preview?.target_port ?? inspect?.target_port ?? '';
  const vpLabel = PVF_VP_LABELS[viewport] ?? viewport;
  const lines = [
    `Please inspect and fix the issue observed in the live Preview (port :${port}, route \`${path || '/'}\`, viewport ${vpLabel}):`,
  ];
  if (note && String(note).trim()) {
    lines.push('', `### User Feedback`, String(note).trim());
  }
  if (snapshot) {
    lines.push('', '### Visual / DOM Snapshot');
    if (snapshot.dataUrl) {
      lines.push(`- Headless screenshot captured: ${snapshot.width || '?'}×${snapshot.height || '?'}px (${Math.max(1, Math.round((snapshot.bytes || 0) / 1024))} KB ${snapshot.mimeType || 'image/png'})`);
    }
    if (snapshot.frameSize) lines.push(`- Rendered frame: ${snapshot.frameSize}`);
    if (snapshot.domTitle) lines.push(`- Document title: ${snapshot.domTitle}`);
    if (snapshot.brokenImages > 0) lines.push(`- Broken images: ${snapshot.brokenImages}`);
    if (snapshot.blockedExternal > 0) lines.push(`- Blocked external subresources (isolated render): ${snapshot.blockedExternal}`);
    if (snapshot.headings?.length > 0) lines.push(`- Visible headings: ${snapshot.headings.join(' | ')}`);
    if (snapshot.textExcerpt) lines.push('```text', snapshot.textExcerpt.slice(0, 1200), '```');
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
  const cErrs = [
    ...(Array.isArray(clientErrors) ? clientErrors : []),
    ...(Array.isArray(snapshot?.consoleErrors) ? snapshot.consoleErrors : []),
  ].filter(Boolean);
  if (cErrs.length > 0) {
    lines.push('', '### Browser Runtime / Console Errors');
    for (const e of cErrs.slice(-12)) {
      lines.push(`- [${e.kind || 'error'}] ${String(e.message ?? e).slice(0, 320)}`);
    }
  }
  lines.push('', 'After fixing the root cause, verify the preview route renders cleanly without errors.');
  return lines.join('\n').slice(0, 8000);
}

function pvfCaptureFrameSnapshot(iframeEl, inspect = null) {
  const rect = iframeEl?.getBoundingClientRect?.();
  const snap = {
    frameSize: rect ? `${Math.round(rect.width)}×${Math.round(rect.height)}px` : '',
    domTitle: inspect?.title || '',
    headings: [],
    brokenImages: 0,
    textExcerpt: '',
    capturedAt: new Date().toISOString(),
  };
  try {
    const doc = iframeEl?.contentDocument;
    if (doc?.body) {
      if (doc.title) snap.domTitle = doc.title;
      snap.headings = [...doc.querySelectorAll('h1,h2,h3')].map(el => el.textContent?.trim()).filter(Boolean).slice(0, 6);
      snap.brokenImages = [...doc.querySelectorAll('img')].filter(img => img.complete && img.naturalWidth === 0).length;
      snap.textExcerpt = String(doc.body.innerText ?? '').replace(/\s+\n/g, '\n').trim().slice(0, 1200);
    }
  } catch (err) {
    // Mode 5B opaque CSP sandbox isolates iframe DOM; fall back to server-side preview.inspect metadata.
    void err;
  }
  return snap;
}

function pvfMergeServerSnapshot(frameSnap, shot) {
  if (!shot || shot.available !== true) {
    return { ...frameSnap, serverAvailable: false, serverReason: shot?.reason || null };
  }
  return {
    ...frameSnap,
    serverAvailable: true,
    dataUrl: shot.data_url || '',
    mimeType: shot.mime_type || 'image/png',
    bytes: Number(shot.bytes) || 0,
    width: shot.width || 0,
    height: shot.height || 0,
    frameSize: shot.width && shot.height ? `${shot.width}×${shot.height}px` : frameSnap.frameSize,
    domTitle: shot.dom_title || frameSnap.domTitle,
    headings: Array.isArray(shot.headings) && shot.headings.length > 0 ? shot.headings : frameSnap.headings,
    brokenImages: Number.isFinite(shot.broken_images) ? shot.broken_images : frameSnap.brokenImages,
    textExcerpt: shot.text_excerpt || frameSnap.textExcerpt,
    consoleErrors: Array.isArray(shot.console_errors) ? shot.console_errors : [],
    blockedExternal: Number(shot.blocked_external_requests) || 0,
    latencyMs: Number(shot.latency_ms) || 0,
    capturedAt: shot.captured_at || frameSnap.capturedAt,
  };
}

function pvfKindLabel(t, kind) {
  const k = String(kind ?? 'error').toLowerCase();
  return t?.previewErrKind?.[k] ?? kind ?? 'error';
}

export function createPreviewFeedbackPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function PreviewFeedbackPanel({ t, preview, path, viewport, reloadKey = 0, iframeRef = null, clientErrors = [], onClearClientErrors, onSendPrompt }) {
    const [inspect, setInspect] = useState(null);
    const [snapshot, setSnapshot] = useState(null);
    const [shotExpanded, setShotExpanded] = useState(false);
    const [inspectingMode, setInspectingMode] = useState(null);
    const inspecting = inspectingMode !== null;
    const [note, setNote] = useState('');
    const [sending, setSending] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const navKey = `${preview?.preview_id ?? ''}|${path || '/'}|${reloadKey}`;
    const prevNavRef = useRef(navKey);
    const prevVpRef = useRef(viewport || 'desktop');
    const aliveRef = useRef(true);
    const inspectSeqRef = useRef(0);

    useEffect(() => () => { aliveRef.current = false; inspectSeqRef.current += 1; }, []);

    useEffect(() => {
      if (prevNavRef.current !== navKey) {
        prevNavRef.current = navKey;
        inspectSeqRef.current += 1;
        setInspect(null);
        setSnapshot(null);
        setShotExpanded(false);
        setInspectingMode(null);
        setSending(false);
        setFeedback(null);
        setError(null);
      }
    }, [navKey]);

    useEffect(() => {
      const vp = viewport || 'desktop';
      if (prevVpRef.current !== vp) {
        prevVpRef.current = vp;
        inspectSeqRef.current += 1;
        setSnapshot(null);
        setShotExpanded(false);
        setInspectingMode(null);
      }
    }, [viewport]);

    const runInspect = async (captureVisual = false) => {
      if (inspecting || !preview?.preview_id) return;
      const seq = ++inspectSeqRef.current;
      setInspectingMode(captureVisual ? 'snapshot' : 'inspect');
      setError(null);
      setFeedback(null);
      try {
        const inspectPromise = call('preview.inspect', { preview_id: preview.preview_id, path: path || '/' });
        const shotPromise = captureVisual
          ? call('preview.screenshot', { preview_id: preview.preview_id, path: path || '/', viewport: viewport || 'desktop' }).catch(err => ({
              available: false,
              reason: err?.code || err?.message || 'screenshot-failed',
            }))
          : Promise.resolve(null);
        const [res, shot] = await Promise.all([inspectPromise, shotPromise]);
        if (!aliveRef.current || inspectSeqRef.current !== seq) return;
        setInspect(res ?? null);
        if (captureVisual) {
          const baseSnap = pvfCaptureFrameSnapshot(iframeRef?.current ?? null, res ?? null);
          setSnapshot(pvfMergeServerSnapshot(baseSnap, shot));
          setShotExpanded(false);
        }
      } catch (err) {
        if (aliveRef.current && inspectSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && inspectSeqRef.current === seq) setInspectingMode(null);
      }
    };

    const sendToAgent = async ev => {
      ev?.preventDefault?.();
      if (sending) return;
      const seq = ++inspectSeqRef.current;
      let latestInspect = inspect;
      if (!latestInspect && !note.trim() && clientErrors.length === 0 && preview?.preview_id) {
        setInspectingMode('inspect');
        try {
          latestInspect = await call('preview.inspect', { preview_id: preview.preview_id, path: path || '/' });
          if (!aliveRef.current || inspectSeqRef.current !== seq) return;
          setInspect(latestInspect ?? null);
        } catch (err) {
          if (aliveRef.current && inspectSeqRef.current === seq) { setError(err); setInspectingMode(null); }
          return;
        } finally {
          if (aliveRef.current && inspectSeqRef.current === seq) setInspectingMode(null);
        }
      }
      const prompt = pvfFormatPreviewPrompt({ preview, path, viewport, inspect: latestInspect, snapshot, clientErrors, note });
      if (!prompt) return;
      const imgMatch = typeof snapshot?.dataUrl === 'string'
        ? /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=]+)$/i.exec(snapshot.dataUrl.trim())
        : null;
      const imageBlocks = imgMatch
        ? [{ type: 'image', mediaType: imgMatch[1].toLowerCase(), data: imgMatch[2], name: `preview-${preview?.target_port ?? 'shot'}.${imgMatch[1].toLowerCase().includes('jpeg') ? 'jpg' : imgMatch[1].toLowerCase().split('/')[1]}` }]
        : null;
      setSending(true);
      setError(null);
      setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, prompt, t, imageBlocks);
        if (!aliveRef.current || inspectSeqRef.current !== seq) return;
        if (out?.message) setFeedback(out.message);
        setNote('');
        setSnapshot(null);
      } catch (err) {
        if (aliveRef.current && inspectSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && inspectSeqRef.current === seq) setSending(false);
      }
    };

    const seenErr = new Set();
    const allErrors = [];
    const pushErr = (kind, message) => {
      const m = String(message ?? '').trim();
      if (!m) return;
      const key = `${kind}:${m}`;
      if (seenErr.has(key)) return;
      seenErr.add(key);
      allErrors.push({ kind, message: m });
    };
    if (inspect?.probe_error) pushErr('probe', inspect.probe_error);
    for (const m of (inspect?.detected_errors ?? [])) pushErr('page', m);
    for (const m of (inspect?.server_log_errors ?? [])) pushErr('server', m);
    for (const e of clientErrors) pushErr(e.kind || 'console', e.message || String(e));
    for (const e of (snapshot?.consoleErrors ?? [])) pushErr(e.kind || 'browser', e.message || String(e));
    const hasErrors = allErrors.length > 0;
    const statusTone = inspect ? (inspect.ok && !hasErrors ? 'ok' : 'bad') : (hasErrors ? 'bad' : undefined);

    return h('div', { className: 'as-pv-diag', 'data-testid': 'preview-feedback-panel' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
        h('div', { className: 'as-chips' },
          h(Button, {
            label: inspectingMode === 'inspect' ? (t.loading ?? 'Inspecting…') : `🔍 ${t.previewInspectBtn ?? 'Inspect Errors'}`,
            small: true, disabled: inspecting || sending, onClick: () => void runInspect(false), testId: 'preview-inspect-btn',
          }),
          h(Button, {
            label: inspectingMode === 'snapshot' ? (t.loading ?? 'Capturing…') : `📸 ${t.previewSnapshotBtn ?? 'Snapshot'}`,
            small: true, variant: snapshot ? 'primary' : 'ghost', disabled: inspecting || sending,
            onClick: () => void runInspect(true), testId: 'preview-snapshot-btn',
          }),
          snapshot ? h('span', { className: 'as-chip as-mono', 'data-tone': snapshot.dataUrl ? 'ok' : undefined, 'data-testid': 'preview-snapshot-summary' },
            `${snapshot.dataUrl ? '✓ PNG ' : '✓ DOM '}${snapshot.frameSize || viewport}${snapshot.bytes ? ` · ${Math.max(1, Math.round(snapshot.bytes / 1024))}KB` : ''}${snapshot.brokenImages > 0 ? ` · ${typeof t.previewBrokenImg === 'function' ? t.previewBrokenImg(snapshot.brokenImages) : `${snapshot.brokenImages} broken img`}` : ''}`) : null,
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
          h('span', { className: 'as-chip', 'data-tone': 'bad', style: { fontSize: '9.5px', padding: '0 5px', flex: 'none' } }, pvfKindLabel(t, item.kind)),
          h('span', { className: 'as-grow', style: { wordBreak: 'break-word' } }, item.message)))) : null,

      (() => {
        const safeShotUrl = typeof snapshot?.dataUrl === 'string' && /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(snapshot.dataUrl)
          ? snapshot.dataUrl : null;
        return safeShotUrl ? h('div', { className: 'as-pv-shot-card', 'data-testid': 'preview-screenshot-card' },
          h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
            h('div', { className: 'as-chips' },
              h('span', { className: 'as-chip as-mono', 'data-tone': 'ok' }, `${snapshot.width}×${snapshot.height}`),
              snapshot.latencyMs ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, `${snapshot.latencyMs}ms`) : null,
              snapshot.blockedExternal > 0 ? h('span', { className: 'as-muted', style: { fontSize: '11px' }, title: t.previewShotBlockedExtHint ?? 'External URLs blocked during isolated capture' },
                typeof t.previewBlockedExt === 'function' ? t.previewBlockedExt(snapshot.blockedExternal) : `${snapshot.blockedExternal} ext blocked`) : null),
            h('div', { className: 'as-actions', style: { gap: '4px' } },
              h(Button, {
                label: shotExpanded ? (t.previewShotCollapse ?? 'Compact') : (t.previewShotExpand ?? 'Expand'),
                small: true, variant: 'ghost', onClick: () => setShotExpanded(v => !v), testId: 'preview-screenshot-toggle-size',
              }),
              h('a', {
                href: safeShotUrl,
                download: `preview-${preview?.target_port ?? 'shot'}.${snapshot.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
                className: 'as-btn as-btn-small as-btn-ghost',
                'data-testid': 'preview-screenshot-download',
              }, `⬇ ${snapshot.mimeType === 'image/jpeg' ? 'JPG' : 'PNG'}`),
              h(Button, { label: '✕', small: true, variant: 'ghost', onClick: () => setSnapshot(null), testId: 'preview-screenshot-dismiss' }))),
          h('img', {
            src: safeShotUrl,
            alt: `Preview :${preview?.target_port ?? ''} ${path || '/'}`,
            className: 'as-pv-shot-img',
            style: { maxHeight: shotExpanded ? '520px' : '180px' },
            onClick: () => setShotExpanded(v => !v),
            'data-testid': 'preview-screenshot-img',
          })) : null;
      })(),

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
