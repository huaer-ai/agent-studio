// Inline Port Preview Drawer with Embedded Responsive Viewport Frame & Live Diagnostics Feedback (Phase B · M5 + v1.7 + v2.2; inlined into /agent-studio-assets/workspaces-tab.mjs).
import { createPreviewFeedbackPanel, pvfBuildFrameUrl } from './preview-feedback.mjs';
import { ctmCopyText } from './terminal-helpers.mjs';

function pvFormatTtlMin(expiresAt) {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 60000)) : null;
}

const PV_VIEWPORTS = Object.freeze([
  ['desktop', 'Desktop', '100%'],
  ['tablet', 'Tablet', '768px'],
  ['mobile', 'Mobile', '390px'],
]);

const pvSafeHref = raw => { const s = typeof raw === 'string' ? raw.trim() : ''; return (/^https?:\/\//i.test(s) || (s.startsWith('/') && !s.startsWith('//'))) ? s : null; };
export function createPreviewDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const PreviewFeedbackPanel = createPreviewFeedbackPanel({ React, call, Button, Problem });

  return function PreviewDrawer({ t, workspace, initialPort = null, refreshTick = 0, onSendPrompt, onClose }) {
    const [items, setItems] = useState([]);
    const [detectedPorts, setDetectedPorts] = useState([]);
    const [showAllPorts, setShowAllPorts] = useState(false);
    const [port, setPort] = useState(() => (initialPort ? String(initialPort) : '3000'));
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [copiedId, setCopiedId] = useState(null);
    const [notice, setNotice] = useState(null);
    const [embedId, setEmbedId] = useState(null);
    const [viewport, setViewport] = useState('desktop');
    const [routeInput, setRouteInput] = useState('/');
    const [activeRoute, setActiveRoute] = useState('/');
    const [clientErrors, setClientErrors] = useState([]);
    const [reloadKey, setReloadKey] = useState(0);
    const alive = useRef(true);
    const loadSeqRef = useRef(0);
    const wsIdRef = useRef(workspace.workspace_id);
    wsIdRef.current = workspace.workspace_id;
    const iframeRef = useRef(null);
    const autoOpenedPortRef = useRef(null);
    const authedPreviewsRef = useRef(new Set());
    const handoffUrlsRef = useRef(new Map());

    const mergeHandoffUrls = list => {
      const liveIds = new Set(list.map(x => x?.preview_id).filter(Boolean));
      for (const pid of [...handoffUrlsRef.current.keys()]) {
        if (!liveIds.has(pid)) handoffUrlsRef.current.delete(pid);
      }
      return list.map(it => {
        if (!it?.preview_id || authedPreviewsRef.current.has(it.preview_id)) return it;
        const saved = handoffUrlsRef.current.get(it.preview_id);
        return (saved && it.url === it.base_url) ? { ...it, url: saved } : it;
      });
    };

    const markHandoffConsumed = previewId => {
      if (!previewId) return;
      authedPreviewsRef.current.add(previewId);
      handoffUrlsRef.current.delete(previewId);
      setItems(prev => prev.map(x => (x.preview_id === previewId && x.base_url && x.url !== x.base_url ? { ...x, url: x.base_url } : x)));
    };

    const loadList = async () => {
      const seq = ++loadSeqRef.current;
      const targetWsId = workspace.workspace_id;
      setLoading(true);
      try {
        const [res, portRes] = await Promise.all([
          call('preview.list', { workspace_id: targetWsId }),
          call('workspace.ports', { workspace_id: targetWsId }).catch(err => {
            if (err?.code !== 'unknown-method') console.warn('agent-studio: workspace.ports skipped:', err?.message ?? err);
            return null;
          }),
        ]);
        const list = Array.isArray(res) ? res : [];
        if (alive.current && loadSeqRef.current === seq && wsIdRef.current === targetWsId) {
          setItems(mergeHandoffUrls(list));
          if (Array.isArray(portRes?.ports)) setDetectedPorts(portRes.ports);
        }
        return list;
      } catch (err) {
        if (alive.current && loadSeqRef.current === seq) setError(err);
        return [];
      } finally {
        if (alive.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      handoffUrlsRef.current.clear();
      setItems([]); setDetectedPorts([]); setEmbedId(null); setBusy(null); setError(null); setNotice(null);
      const p = Number(initialPort);
      const wantAuto = Number.isInteger(p) && p >= 1024 && p <= 65535;
      if (wantAuto) setPort(String(p));
      const seq = loadSeqRef.current + 1;
      void loadList().then(list => {
        if (!alive.current || loadSeqRef.current !== seq || !wantAuto) return;
        const key = `${workspace.workspace_id}:${p}`;
        if (autoOpenedPortRef.current === key) return;
        autoOpenedPortRef.current = key;
        const existing = list.find(x => Number(x?.target_port) === p);
        if (existing?.preview_id) selectEmbed(existing.preview_id);
        else void openPort(p, { autoEmbed: true });
      });
      return () => { alive.current = false; loadSeqRef.current += 1; };
    }, [workspace.workspace_id, initialPort]);
    useEffect(() => { if (refreshTick) void loadList(); }, [refreshTick]);

    useEffect(() => {
      if (!embedId || typeof globalThis.addEventListener !== 'function') return undefined;
      const onMessage = ev => {
        if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) return;
        const d = ev.data;
        if (!d || d.type !== 'agent-studio:preview-error' || !d.message) return;
        setClientErrors(prev => [...prev.slice(-19), { kind: String(d.kind || 'error').slice(0, 24), message: String(d.message).slice(0, 320) }]);
      };
      globalThis.addEventListener('message', onMessage);
      return () => globalThis.removeEventListener('message', onMessage);
    }, [embedId]);

    const attachSameOriginErrorHooks = () => {
      try {
        const win = iframeRef.current?.contentWindow;
        if (!win || !win.addEventListener) return;
        win.addEventListener('error', e => {
          const msg = e?.message || e?.error?.message || 'Uncaught script error';
          setClientErrors(prev => [...prev.slice(-19), { kind: 'error', message: String(msg).slice(0, 320) }]);
        });
        win.addEventListener('unhandledrejection', e => {
          const msg = e?.reason?.message || String(e?.reason ?? 'Unhandled promise rejection');
          setClientErrors(prev => [...prev.slice(-19), { kind: 'rejection', message: String(msg).slice(0, 320) }]);
        });
      } catch (err) {
        if (err?.name !== 'SecurityError') console.warn('agent-studio: preview iframe hook skipped:', err?.message ?? err);
      }
    };

    const selectEmbed = nextId => {
      const resolved = typeof nextId === 'function' ? nextId(embedId) : nextId;
      setEmbedId(resolved);
      if (resolved !== embedId) {
        setRouteInput('/');
        setActiveRoute('/');
        setClientErrors([]);
      }
    };

    const openPort = async (overridePort = null, { autoEmbed = true } = {}) => {
      if (busy) return;
      const targetPort = Number(overridePort ?? port);
      if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
        setError(new Error(t.previewPortRangeErr ?? 'Port must be an integer between 1024 and 65535.'));
        return;
      }
      const targetWsId = workspace.workspace_id;
      setPort(String(targetPort));
      setBusy('open');
      setError(null);
      try {
        const created = await call('preview.open', { workspace_id: targetWsId, port: targetPort });
        if (!alive.current || wsIdRef.current !== targetWsId) return;
        loadSeqRef.current += 1;
        if (created?.preview_id && created.url && created.base_url && created.url !== created.base_url) {
          handoffUrlsRef.current.set(created.preview_id, created.url);
          authedPreviewsRef.current.delete(created.preview_id);
        }
        setItems(prev => [created, ...prev.filter(x => x.preview_id !== created.preview_id)]);
        if (autoEmbed && created?.preview_id) selectEmbed(created.preview_id);
      } catch (err) {
        if (alive.current && wsIdRef.current === targetWsId) setError(err);
      } finally {
        if (alive.current && wsIdRef.current === targetWsId) setBusy(null);
      }
    };

    const runAction = async (key, method, payload, okMsg = null) => {
      if (busy) return;
      const targetWsId = workspace.workspace_id;
      setBusy(key);
      setError(null);
      setNotice(null);
      try {
        await call(method, payload);
        if (alive.current && wsIdRef.current === targetWsId) {
          await loadList();
          if (alive.current && wsIdRef.current === targetWsId && okMsg) {
            setNotice(okMsg);
            setTimeout(() => { if (alive.current && wsIdRef.current === targetWsId) setNotice(null); }, 2000);
          }
        }
      } catch (err) {
        if (alive.current && wsIdRef.current === targetWsId) setError(err);
      } finally {
        if (alive.current && wsIdRef.current === targetWsId) setBusy(null);
      }
    };

    const copyUrl = async (item) => {
      if (await ctmCopyText(item.url) && alive.current) {
        setCopiedId(item.preview_id);
        setTimeout(() => { if (alive.current) setCopiedId(null); }, 1500);
      }
    };

    const hasCspMode = items.some(it => it.mode === 'csp_sandbox');
    const QUICK_PORTS = ['3000', '5173', '8000', '8080'];
    const namedPorts = detectedPorts.filter(dp => dp.from_script || dp.process);
    const primaryPorts = namedPorts.length > 0 ? namedPorts.slice(0, 6) : detectedPorts.slice(0, 6);
    const shownPorts = showAllPorts ? detectedPorts : primaryPorts;
    const hiddenPortCount = detectedPorts.length - shownPorts.length;

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }, 'data-testid': 'preview-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.previewTitle ?? 'Port Preview'),
        h(Button, { label: t.refresh ?? 'Refresh', small: true, disabled: loading || Boolean(busy), onClick: loadList, testId: 'preview-refresh' }),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'preview-close-drawer' })),
      error ? h(Problem, { t, error, testId: 'preview-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'preview-notice' }, notice) : null,
      detectedPorts.length > 0 ? h('div', { className: 'as-row', style: { gap: '5px', flexWrap: 'wrap' }, 'data-testid': 'preview-detected-ports' },
        h('span', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.previewDetectedLabel ?? 'Listening:'),
        ...shownPorts.map(dp => h(Button, {
          key: dp.port, small: true,
          label: `● :${dp.port}${dp.process ? ` ${dp.process}` : ''}`,
          disabled: Boolean(busy),
          title: t.previewDetectedHint ?? 'Click to open & embed preview immediately',
          onClick: () => void openPort(dp.port, { autoEmbed: true }),
          testId: `preview-detected-${dp.port}`,
        })),
        hiddenPortCount > 0 ? h(Button, {
          label: `+${hiddenPortCount}`, small: true, variant: 'ghost',
          onClick: () => setShowAllPorts(true), testId: 'preview-ports-more',
        }) : showAllPorts && detectedPorts.length > primaryPorts.length ? h(Button, {
          label: '−', small: true, variant: 'ghost',
          onClick: () => setShowAllPorts(false), testId: 'preview-ports-less',
        }) : null) : null,
      h('div', { className: 'as-actions' },
        h('input', {
          className: 'as-input as-mono', style: { maxWidth: '140px' }, type: 'number', min: 1024, max: 65535, value: port,
          placeholder: t.previewPortPlaceholder ?? 'Port (1024-65535)', onChange: e => setPort(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter' && port.trim() && !busy) { e.preventDefault(); void openPort(null, { autoEmbed: true }); } },
          'data-testid': 'preview-port-input',
        }),
        ...QUICK_PORTS.map(p => h(Button, {
          key: p, label: `:${p}`, small: true, variant: 'ghost', pressed: port === p,
          onClick: () => setPort(p), testId: `preview-preset-${p}`,
        })),
        h(Button, {
          label: busy === 'open' ? (t.loading ?? 'Opening…') : (t.previewOpenBtn ?? 'Open preview'),
          small: true, variant: 'primary', disabled: Boolean(busy) || !port.trim(),
          onClick: () => void openPort(null, { autoEmbed: true }), testId: 'preview-open-submit',
        })),
      hasCspMode ? h('div', { className: 'as-muted', 'data-testid': 'preview-csp-notice' },
        t.previewCspNotice ?? 'Mode 5B (CSP Sandbox · opaque null Origin): cookies & storage are disabled.') : null,
      items.length === 0 && !loading ? h('div', { className: 'as-muted' }, t.previewEmpty ?? 'No active port previews for this workspace.') : null,
      ...items.map(it => {
        const isEmbedded = embedId === it.preview_id;
        const ttlMin = pvFormatTtlMin(it.expires_at);
        return h('div', { key: it.preview_id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'as-list-row', 'data-testid': 'preview-item' },
            h('span', { className: 'as-chip as-mono' }, `:${it.target_port}`),
            h('span', { className: 'as-chip', 'data-tone': it.mode === 'isolated_domain' ? 'ok' : 'warn' }, it.mode === 'isolated_domain' ? '5A' : '5B'),
            ttlMin !== null ? h('span', { className: 'as-chip as-mono', 'data-tone': ttlMin <= 5 ? 'warn' : undefined, 'data-testid': `preview-ttl-${it.preview_id}` },
              t.previewTtlRemaining ? t.previewTtlRemaining(ttlMin) : `${ttlMin}m left`) : null,
            pvSafeHref(it.url) ? h('a', {
              href: pvSafeHref(it.url), target: '_blank', rel: 'noopener noreferrer', className: 'as-mono as-grow',
              style: { color: 'var(--as-accent)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
              title: it.base_url ?? it.url, 'data-testid': 'preview-link',
              onClick: () => { if (it.mode === 'isolated_domain' && handoffUrlsRef.current.has(it.preview_id)) setTimeout(() => { if (alive.current) markHandoffConsumed(it.preview_id); }, 0); },
            }, it.base_url ?? it.url) : h('span', { className: 'as-mono as-grow' }, it.base_url ?? it.url),
            h(Button, {
              label: isEmbedded ? (t.previewEmbedHide ?? 'Hide') : `${t.previewEmbedBtn ?? 'Embed'}`,
              small: true, variant: isEmbedded ? 'primary' : 'ghost',
              onClick: () => selectEmbed(cur => (cur === it.preview_id ? null : it.preview_id)),
              testId: 'preview-embed-toggle',
            }),
            h(Button, { label: copiedId === it.preview_id ? (t.copied ?? 'Copied') : (t.previewCopyBtn ?? 'Copy URL'), small: true, onClick: () => copyUrl(it), testId: 'preview-copy' }),
            h(Button, { label: t.previewExtendBtn ?? '+30m', small: true, disabled: Boolean(busy), onClick: () => runAction(`ext:${it.preview_id}`, 'preview.extend', { preview_id: it.preview_id, ttl_minutes: 30 }, t.previewExtendedMsg ?? 'Extended preview by 30m.'), testId: 'preview-extend' }),
            h(Button, { label: t.close ?? 'Close', small: true, danger: true, disabled: Boolean(busy), onClick: () => { if (isEmbedded) setEmbedId(null); handoffUrlsRef.current.delete(it.preview_id); authedPreviewsRef.current.delete(it.preview_id); void runAction(`cls:${it.preview_id}`, 'preview.close', { preview_id: it.preview_id }); }, testId: 'preview-close' })),
          isEmbedded ? h('div', { className: 'as-preview-embed', 'data-testid': 'preview-embed-box' },
            h('div', { className: 'as-row', style: { justifyContent: 'space-between', marginBottom: '6px', gap: '6px' } },
              h('div', { className: 'as-seg' },
                ...PV_VIEWPORTS.map(([id, icon]) => h(Button, {
                  key: id, label: `${icon} ${id === 'desktop' ? (t.previewVpDesktop ?? 'Desktop') : id === 'tablet' ? (t.previewVpTablet ?? 'Tablet') : (t.previewVpMobile ?? 'Mobile')}`,
                  small: true, pressed: viewport === id, onClick: () => setViewport(id), testId: `preview-vp-${id}`,
                }))),
              h('form', {
                className: 'as-row as-grow', style: { flexWrap: 'nowrap', gap: '4px', minWidth: '120px' },
                onSubmit: e => { e.preventDefault(); const clean = routeInput.trim() || '/'; const norm = clean.startsWith('/') ? clean : `/${clean}`; setRouteInput(norm); setActiveRoute(norm); setClientErrors([]); setReloadKey(k => k + 1); },
              },
                h('input', {
                  className: 'as-input as-mono as-grow', style: { padding: '2px 7px', fontSize: '11.5px', minWidth: 0 },
                  value: routeInput, placeholder: '/path', onChange: e => setRouteInput(e.target.value), 'data-testid': 'preview-route-input',
                })),
              h('div', { className: 'as-actions' },
                h(Button, { label: `↻ ${t.refresh ?? 'Reload'}`, small: true, variant: 'ghost', onClick: () => { setClientErrors([]); setReloadKey(k => k + 1); }, testId: 'preview-embed-reload' }),
                (() => {
                  const navBase = it.mode === 'isolated_domain' && authedPreviewsRef.current.has(it.preview_id) ? (it.base_url ?? it.url) : it.url;
                  const extHref = pvSafeHref(pvfBuildFrameUrl(navBase, activeRoute));
                  return extHref ? h('a', {
                    href: extHref, target: '_blank', rel: 'noopener noreferrer', className: 'as-btn as-btn-small as-btn-ghost',
                    onClick: () => { if (it.mode === 'isolated_domain' && handoffUrlsRef.current.has(it.preview_id)) setTimeout(() => { if (alive.current) markHandoffConsumed(it.preview_id); }, 0); },
                  }, '↗') : null;
                })())),
            h('div', { className: 'as-preview-stage' },
              (() => {
                const frameBase = it.mode === 'isolated_domain' && authedPreviewsRef.current.has(it.preview_id) ? (it.base_url ?? it.url) : it.url;
                const safeFrameSrc = pvSafeHref(pvfBuildFrameUrl(frameBase, activeRoute));
                if (!safeFrameSrc) return h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert' }, t.previewUnsafeUrl ?? 'Blocked unsafe preview URL.');
                return h('iframe', {
                  ref: iframeRef,
                  key: `${it.preview_id}:${activeRoute}:${reloadKey}`,
                  src: safeFrameSrc,
                  title: `Preview :${it.target_port}`,
                  className: 'as-preview-iframe',
                  style: { width: PV_VIEWPORTS.find(v => v[0] === viewport)?.[2] ?? '100%' },
                  sandbox: it.mode === 'isolated_domain'
                    ? 'allow-scripts allow-forms allow-same-origin allow-popups'
                    : 'allow-scripts allow-forms allow-downloads',
                  onLoad: () => {
                    if (it.mode === 'isolated_domain') markHandoffConsumed(it.preview_id);
                    attachSameOriginErrorHooks();
                  },
                  'data-testid': 'preview-embed-frame',
                });
              })()),
            h(PreviewFeedbackPanel, {
              t, preview: it, path: activeRoute, viewport, reloadKey, iframeRef, clientErrors,
              onClearClientErrors: () => setClientErrors([]), onSendPrompt,
            })) : null);
      }));
  };
}
