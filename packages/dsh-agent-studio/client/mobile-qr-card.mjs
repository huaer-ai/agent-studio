// Desktop "Native Android App QR Pairing" card (Wave L / Q22).
// Inlined into /agent-studio-assets/profiles-tab.mjs via assets.mjs; top-level identifiers use `mqr` prefix.

function mqrBuildSvgPath(rows, quiet = 4) {
  if (!Array.isArray(rows) || rows.length === 0) return { viewBox: '0 0 1 1', d: '' };
  const n = rows.length;
  const total = n + quiet * 2;
  const parts = [];
  for (let r = 0; r < n; r += 1) {
    const row = String(rows[r] ?? '');
    for (let c = 0; c < n; c += 1) {
      if (row[c] === '1') parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return { viewBox: `0 0 ${total} ${total}`, d: parts.join('') };
}

export function createMobileQrCard({ React, call, Button, TextInput, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function MobileQrCard({ t, onCopy }) {
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [info, setInfo] = useState(null);
    const [error, setError] = useState(null);
    const [copied, setCopied] = useState(false);
    const [customOrigin, setCustomOrigin] = useState(() => {
      const origin = globalThis.location?.origin;
      return origin && origin !== 'null' ? origin : '';
    });
    const [label, setLabel] = useState(() => globalThis.location?.hostname || 'Agent Studio');

    const loadQr = async () => {
      setLoading(true);
      setError(null);
      try {
        const payload = {};
        if (customOrigin.trim()) payload.public_origin = customOrigin.trim();
        if (label.trim()) payload.label = label.trim();
        const res = await call('mobile.pair.info', payload);
        setInfo(res);
        setOpen(true);
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    };

    const hideQr = () => {
      setOpen(false);
      setInfo(null);
      setCopied(false);
    };

    const copyLink = async () => {
      if (!info?.deep_link) return;
      const ok = typeof onCopy === 'function' ? await onCopy(info.deep_link) : false;
      if (ok) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    };

    const svg = info?.qr?.rows ? mqrBuildSvgPath(info.qr.rows) : null;

    return h('div', { className: 'as-card', 'data-testid': 'notify-android-qr-card' },
      h('div', { className: 'as-row' },
        h('strong', null, t.androidPairTitle ?? 'Android 原生客户端扫码配对'),
        h('span', { className: 'as-chip', 'data-tone': 'accent' }, 'Kotlin + Compose'),
        h('span', { className: 'as-grow' }),
        !open
          ? h(Button, {
              label: loading ? (t.loading ?? '生成中…') : (t.androidShowQr ?? '显示配对二维码'),
              small: true,
              variant: 'primary',
              disabled: loading,
              onClick: loadQr,
              testId: 'android-qr-reveal',
            })
          : h(Button, {
              label: t.androidHideQr ?? '隐藏二维码',
              small: true,
              variant: 'ghost',
              onClick: hideQr,
              testId: 'android-qr-hide',
            })),
      h('div', { className: 'as-muted', style: { marginTop: '6px' } },
        t.androidPairDesc ?? '本地离线生成 ISO QR 二维码（零第三方中继、无 GMS 依赖）。打开 Agent Studio Android 客户端扫描即可完成 Keystore 加密配对。'),
      error ? h(Problem, { t, error, testId: 'android-qr-error', className: 'as-banner' }) : null,
      open && info && svg
        ? h('div', { style: { marginTop: '12px', display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-start' } },
            h('div', {
              'data-testid': 'android-qr-svg-wrap',
              style: {
                background: '#ffffff',
                padding: '10px',
                borderRadius: '10px',
                border: '1px solid var(--as-border)',
                lineHeight: 0,
                flex: 'none',
              },
            },
              h('svg', {
                viewBox: svg.viewBox,
                width: 184,
                height: 184,
                role: 'img',
                'aria-label': 'Agent Studio Android Pairing QR Code',
                style: { display: 'block', shapeRendering: 'crispEdges' },
              },
                h('rect', { width: '100%', height: '100%', fill: '#ffffff' }),
                h('path', { d: svg.d, fill: '#0b1020' }))),
            h('div', { style: { flex: '1 1 240px', display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { className: 'as-muted', style: { fontSize: '12px' } },
                `配对目标：${info.redacted_url}（QR v${info.qr.version} · ${info.qr.size}×${info.qr.size}）`),
              h('div', { className: 'as-row', style: { gap: '8px' } },
                h(TextInput, {
                  value: customOrigin,
                  onChange: setCustomOrigin,
                  placeholder: 'http://10.x.x.x:3091 或 https://your-domain',
                  testId: 'android-qr-origin',
                }),
                h(TextInput, {
                  value: label,
                  onChange: setLabel,
                  placeholder: '控制台名称',
                  testId: 'android-qr-label',
                })),
              h('div', { className: 'as-row', style: { gap: '8px' } },
                h(Button, {
                  label: loading ? '更新中…' : '更新二维码',
                  small: true,
                  disabled: loading,
                  onClick: loadQr,
                  testId: 'android-qr-refresh',
                }),
                h(Button, {
                  label: copied ? (t.copied ?? '已复制') : '复制深链 (agentstudio://pair)',
                  small: true,
                  variant: 'ghost',
                  onClick: copyLink,
                  testId: 'android-qr-copy',
                }))))
        : null);
  };
}
