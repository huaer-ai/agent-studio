// Inline Port Preview Drawer with Embedded Responsive Viewport Frame (Phase B · M5 + v1.7; inlined into /agent-studio-assets/workspaces-tab.mjs).
const PV_VIEWPORTS = Object.freeze([
  ['desktop', '🖥️', '100%'],
  ['tablet', '▭', '768px'],
  ['mobile', '📱', '390px'],
]);

export function createPreviewDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PreviewDrawer({ t, workspace, initialPort = null, onClose }) {
    const [items, setItems] = useState([]);
    const [detectedPorts, setDetectedPorts] = useState([]);
    const [showAllPorts, setShowAllPorts] = useState(false);
    const [port, setPort] = useState(() => (initialPort ? String(initialPort) : '3000'));
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [copiedId, setCopiedId] = useState(null);
    const [embedId, setEmbedId] = useState(null);
    const [viewport, setViewport] = useState('desktop');
    const [reloadKey, setReloadKey] = useState(0);
    const alive = useRef(true);

    const loadList = async () => {
      setLoading(true);
      try {
        const [res, portRes] = await Promise.all([
          call('preview.list', { workspace_id: workspace.workspace_id }),
          call('workspace.ports', { workspace_id: workspace.workspace_id }).catch(err => {
            if (err?.code !== 'unknown-method') console.warn('agent-studio: workspace.ports skipped:', err?.message ?? err);
            return null;
          }),
        ]);
        if (alive.current) {
          setItems(Array.isArray(res) ? res : []);
          if (Array.isArray(portRes?.ports)) setDetectedPorts(portRes.ports);
        }
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      void loadList();
      return () => { alive.current = false; };
    }, [workspace.workspace_id]);

    useEffect(() => {
      if (initialPort) setPort(String(initialPort));
    }, [initialPort]);

    const openPort = async (overridePort = null, { autoEmbed = false } = {}) => {
      if (busy) return;
      const targetPort = Number(overridePort ?? port);
      if (!Number.isInteger(targetPort) || targetPort < 1024) return;
      setPort(String(targetPort));
      setBusy('open');
      setError(null);
      try {
        const created = await call('preview.open', { workspace_id: workspace.workspace_id, port: targetPort });
        if (!alive.current) return;
        setItems(prev => [created, ...prev.filter(x => x.preview_id !== created.preview_id)]);
        if (autoEmbed && created?.preview_id) setEmbedId(created.preview_id);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(null);
      }
    };

    const runAction = async (key, method, payload) => {
      if (busy) return;
      setBusy(key);
      setError(null);
      try {
        await call(method, payload);
        if (alive.current) await loadList();
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(null);
      }
    };

    const copyUrl = async (item) => {
      try {
        await globalThis.navigator?.clipboard?.writeText?.(item.url);
        if (alive.current) { setCopiedId(item.preview_id); setTimeout(() => { if (alive.current) setCopiedId(null); }, 1500); }
      } catch (err) { void err; }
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
          placeholder: t.previewPortPlaceholder ?? 'Port (1024-65535)', onChange: e => setPort(e.target.value), 'data-testid': 'preview-port-input',
        }),
        ...QUICK_PORTS.map(p => h(Button, {
          key: p, label: `:${p}`, small: true, variant: 'ghost', pressed: port === p,
          onClick: () => setPort(p), testId: `preview-preset-${p}`,
        })),
        h(Button, {
          label: busy === 'open' ? (t.loading ?? 'Opening…') : (t.previewOpenBtn ?? 'Open preview'),
          small: true, variant: 'primary', disabled: Boolean(busy) || !port.trim(),
          onClick: () => void openPort(null, { autoEmbed: false }), testId: 'preview-open-submit',
        })),
      hasCspMode ? h('div', { className: 'as-muted', 'data-testid': 'preview-csp-notice' },
        t.previewCspNotice ?? 'Mode 5B (CSP Sandbox · opaque null Origin): cookies & storage are disabled.') : null,
      items.length === 0 && !loading ? h('div', { className: 'as-muted' }, t.previewEmpty ?? 'No active port previews for this workspace.') : null,
      ...items.map(it => {
        const isEmbedded = embedId === it.preview_id;
        return h('div', { key: it.preview_id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'as-list-row', 'data-testid': 'preview-item' },
            h('span', { className: 'as-chip as-mono' }, `:${it.target_port}`),
            h('span', { className: 'as-chip', 'data-tone': it.mode === 'isolated_domain' ? 'ok' : 'warn' }, it.mode === 'isolated_domain' ? '5A' : '5B'),
            h('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer', className: 'as-mono as-grow', 'data-testid': 'preview-link' }, it.base_url ?? it.url),
            h(Button, {
              label: isEmbedded ? (t.previewEmbedHide ?? 'Hide') : `👁 ${t.previewEmbedBtn ?? 'Embed'}`,
              small: true, variant: isEmbedded ? 'primary' : 'ghost',
              onClick: () => setEmbedId(cur => (cur === it.preview_id ? null : it.preview_id)),
              testId: 'preview-embed-toggle',
            }),
            h(Button, { label: copiedId === it.preview_id ? (t.copied ?? 'Copied') : (t.previewCopyBtn ?? 'Copy URL'), small: true, onClick: () => copyUrl(it), testId: 'preview-copy' }),
            h(Button, { label: t.previewExtendBtn ?? '+30m', small: true, disabled: Boolean(busy), onClick: () => runAction(`ext:${it.preview_id}`, 'preview.extend', { preview_id: it.preview_id, ttl_minutes: 30 }), testId: 'preview-extend' }),
            h(Button, { label: t.close ?? 'Close', small: true, danger: true, disabled: Boolean(busy), onClick: () => { if (isEmbedded) setEmbedId(null); void runAction(`cls:${it.preview_id}`, 'preview.close', { preview_id: it.preview_id }); }, testId: 'preview-close' })),
          isEmbedded ? h('div', { className: 'as-preview-embed', 'data-testid': 'preview-embed-box' },
            h('div', { className: 'as-row', style: { justifyContent: 'space-between', marginBottom: '6px' } },
              h('div', { className: 'as-seg' },
                ...PV_VIEWPORTS.map(([id, icon, width]) => h(Button, {
                  key: id, label: `${icon} ${id === 'desktop' ? (t.previewVpDesktop ?? 'Desktop') : id === 'tablet' ? (t.previewVpTablet ?? 'Tablet') : (t.previewVpMobile ?? 'Mobile')}`,
                  small: true, pressed: viewport === id, onClick: () => setViewport(id), testId: `preview-vp-${id}`,
                }))),
              h('div', { className: 'as-actions' },
                h(Button, { label: `↻ ${t.refresh ?? 'Reload'}`, small: true, variant: 'ghost', onClick: () => setReloadKey(k => k + 1), testId: 'preview-embed-reload' }),
                h('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer', className: 'as-btn as-btn-small as-btn-ghost' }, '↗'))),
            h('div', { className: 'as-preview-stage' },
              h('iframe', {
                key: `${it.preview_id}:${reloadKey}`,
                src: it.url,
                title: `Preview :${it.target_port}`,
                className: 'as-preview-iframe',
                style: { width: PV_VIEWPORTS.find(v => v[0] === viewport)?.[2] ?? '100%' },
                sandbox: it.mode === 'isolated_domain'
                  ? 'allow-scripts allow-forms allow-same-origin allow-popups'
                  : 'allow-scripts allow-forms allow-downloads',
                'data-testid': 'preview-embed-frame',
              }))) : null);
      }));
  };
}
