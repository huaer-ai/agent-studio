// Inline Port Preview Drawer for WorkspacesTab (Phase B · M5; inlined into /agent-studio-assets/workspaces-tab.mjs).
export function createPreviewDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PreviewDrawer({ t, workspace, onClose }) {
    const [items, setItems] = useState([]);
    const [port, setPort] = useState('3000');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [copiedId, setCopiedId] = useState(null);
    const alive = useRef(true);

    const loadList = async () => {
      setLoading(true);
      try {
        const res = await call('preview.list', { workspace_id: workspace.workspace_id });
        if (alive.current) setItems(Array.isArray(res) ? res : []);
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

    const openPort = async () => {
      if (busy) return;
      setBusy('open');
      setError(null);
      try {
        const created = await call('preview.open', { workspace_id: workspace.workspace_id, port: Number(port) });
        if (!alive.current) return;
        setItems(prev => [created, ...prev.filter(x => x.preview_id !== created.preview_id)]);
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

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }, 'data-testid': 'preview-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.previewTitle ?? 'Port Preview'),
        h(Button, { label: t.refresh ?? 'Refresh', small: true, disabled: loading || Boolean(busy), onClick: loadList, testId: 'preview-refresh' }),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'preview-close-drawer' })),
      error ? h(Problem, { t, error, testId: 'preview-error' }) : null,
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
          onClick: openPort, testId: 'preview-open-submit',
        })),
      hasCspMode ? h('div', { className: 'as-muted', 'data-testid': 'preview-csp-notice' },
        t.previewCspNotice ?? 'Mode 5B (CSP Sandbox · opaque null Origin): cookies & storage are disabled.') : null,
      items.length === 0 && !loading ? h('div', { className: 'as-muted' }, t.previewEmpty ?? 'No active port previews for this workspace.') : null,
      ...items.map(it => h('div', { key: it.preview_id, className: 'as-list-row', 'data-testid': 'preview-item' },
        h('span', { className: 'as-chip as-mono' }, `:${it.target_port}`),
        h('span', { className: 'as-chip', 'data-tone': it.mode === 'isolated_domain' ? 'ok' : 'warn' }, it.mode === 'isolated_domain' ? '5A' : '5B'),
        h('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer', className: 'as-mono as-grow', 'data-testid': 'preview-link' }, it.base_url ?? it.url),
        h(Button, { label: copiedId === it.preview_id ? (t.copied ?? 'Copied') : (t.previewCopyBtn ?? 'Copy URL'), small: true, onClick: () => copyUrl(it), testId: 'preview-copy' }),
        h(Button, { label: t.previewExtendBtn ?? '+30m', small: true, disabled: Boolean(busy), onClick: () => runAction(`ext:${it.preview_id}`, 'preview.extend', { preview_id: it.preview_id, ttl_minutes: 30 }), testId: 'preview-extend' }),
        h(Button, { label: t.close ?? 'Close', small: true, danger: true, disabled: Boolean(busy), onClick: () => runAction(`cls:${it.preview_id}`, 'preview.close', { preview_id: it.preview_id }), testId: 'preview-close' }))));
  };
}
