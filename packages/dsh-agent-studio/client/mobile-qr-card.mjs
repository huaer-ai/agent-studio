// Desktop "Native Android App Multi-Channel QR Pairing" card (Wave L + Wave P / Q22).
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
    const [savingChannels, setSavingChannels] = useState(false);
    const [info, setInfo] = useState(null);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [copied, setCopied] = useState(false);
    const [customOrigin, setCustomOrigin] = useState(() => {
      const origin = globalThis.location?.origin;
      return origin && origin !== 'null' ? origin : '';
    });
    const [label, setLabel] = useState(() => globalThis.location?.hostname || 'Agent Studio');
    const [newChLabel, setNewChLabel] = useState('');
    const [newChOrigin, setNewChOrigin] = useState('');
    const [probing, setProbing] = useState(false);
    const [probeMap, setProbeMap] = useState({});
    const [apkInfo, setApkInfo] = useState(null);

    const loadApkMeta = async () => {
      if (typeof globalThis.fetch !== 'function') return;
      try {
        const resp = await globalThis.fetch('/agent-studio/android-release.json', { credentials: 'same-origin', cache: 'no-store' });
        if (!resp.ok) { setApkInfo(null); return; }
        const data = await resp.json();
        setApkInfo(data && data.available ? data : null);
      } catch {
        setApkInfo(null);
      }
    };

    const probeChannels = async list => {
      const targets = Array.isArray(list) ? list : [];
      if (targets.length === 0 || typeof globalThis.fetch !== 'function') return;
      setProbing(true);
      const next = {};
      await Promise.all(targets.map(async ch => {
        const origin = String(ch?.origin ?? '').trim();
        if (!origin) return;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = setTimeout(() => ctrl?.abort(), 3500);
        const t0 = Date.now();
        try {
          await globalThis.fetch(`${origin}/`, { mode: 'no-cors', cache: 'no-store', signal: ctrl?.signal });
          next[origin.toLowerCase()] = { ok: true, ms: Math.max(1, Date.now() - t0) };
        } catch (err) {
          console.warn('mobile-qr-card: channel probe unreachable:', origin, err?.message ?? err);
          next[origin.toLowerCase()] = { ok: false, ms: null };
        } finally {
          clearTimeout(timer);
        }
      }));
      setProbeMap(next);
      setProbing(false);
    };

    const loadQr = async (overrideOrigin = null) => {
      setLoading(true);
      setError(null);
      setNotice(null);
      const nextOrigin = (overrideOrigin !== null ? String(overrideOrigin) : customOrigin).trim();
      if (overrideOrigin !== null) setCustomOrigin(nextOrigin);
      try {
        const payload = {};
        if (nextOrigin) payload.public_origin = nextOrigin;
        if (label.trim()) payload.label = label.trim();
        const res = await call('mobile.pair.info', payload);
        setInfo(res);
        setOpen(true);
        void loadApkMeta();
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    };

    const persistChannels = async nextList => {
      setSavingChannels(true);
      setError(null);
      setNotice(null);
      try {
        await call('mobile.channels.save', { channels: nextList });
        setNotice('多通道入口已保存并同步至配对二维码。');
        await loadQr(customOrigin);
      } catch (err) {
        setError(err);
      } finally {
        setSavingChannels(false);
      }
    };

    const addCustomChannel = async () => {
      const origin = newChOrigin.trim();
      if (!origin) return;
      const chLabel = newChLabel.trim() || origin.replace(/^https?:\/\//i, '').split('/')[0];
      const existing = Array.isArray(info?.custom_channels) ? info.custom_channels : [];
      const next = [...existing.filter(c => c.origin.toLowerCase() !== origin.toLowerCase()), { label: chLabel, origin }];
      setNewChLabel('');
      setNewChOrigin('');
      await persistChannels(next);
    };

    const removeCustomChannel = async targetOrigin => {
      const existing = Array.isArray(info?.custom_channels) ? info.custom_channels : [];
      const next = existing.filter(c => c.origin.toLowerCase() !== String(targetOrigin).toLowerCase());
      await persistChannels(next);
    };

    const hideQr = () => {
      setOpen(false);
      setInfo(null);
      setCopied(false);
      setNotice(null);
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
    const channels = Array.isArray(info?.channels) ? info.channels : [];
    const customChannels = Array.isArray(info?.custom_channels) ? info.custom_channels : [];
    const altCount = Array.isArray(info?.alt_origins) ? info.alt_origins.length : 0;

    return h('div', { className: 'as-card', 'data-testid': 'notify-android-qr-card' },
      h('div', { className: 'as-row' },
        h('strong', null, t.androidPairTitle ?? 'Android 原生客户端扫码配对'),
        h('span', { className: 'as-chip', 'data-tone': 'accent' }, '多通道 · 多服务'),
        h('span', { className: 'as-grow' }),
        !open
          ? h(Button, {
              label: loading ? (t.loading ?? '生成中…') : (t.androidShowQr ?? '显示配对二维码'),
              small: true,
              variant: 'primary',
              disabled: loading,
              onClick: () => void loadQr(),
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
        t.androidPairDesc ?? '本地离线生成 ISO QR 二维码（零第三方中继）。可配置多条访问通道（内网直连 / 公网 HTTPS 反代 / FRP / 自建 VPN），手机扫码一次自动同步全部备用通道并支持多台服务一键切换。'),
      error ? h(Problem, { t, error, testId: 'android-qr-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { marginTop: '8px', fontSize: '12px' }, 'data-testid': 'android-qr-notice' }, notice) : null,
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
                width: 192,
                height: 192,
                role: 'img',
                'aria-label': 'Agent Studio Android Pairing QR Code',
                style: { display: 'block', shapeRendering: 'crispEdges' },
              },
                h('rect', { width: '100%', height: '100%', fill: '#ffffff' }),
                h('path', { d: svg.d, fill: '#0b1020' }))),
            h('div', { style: { flex: '1 1 280px', display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { className: 'as-muted', style: { fontSize: '12px' } },
                `主通道：${info.redacted_url}（QR v${info.qr.version} · ${info.qr.size}×${info.qr.size}${altCount > 0 ? ` · 含 ${altCount} 条备用通道` : ''}）`),
              channels.length > 0
                ? h('div', { className: 'as-chips', 'data-testid': 'android-qr-channels' },
                    ...channels.map(ch => {
                      const active = String(ch.origin).toLowerCase() === String(info.origin).toLowerCase();
                      const probe = probeMap[String(ch.origin).toLowerCase()];
                      const suffix = probe ? (probe.ok ? ` · ${probe.ms}ms` : ' · 超时') : '';
                      return h('button', {
                        key: ch.origin,
                        type: 'button',
                        className: 'as-chip',
                        'data-tone': probe && !probe.ok ? 'bad' : (active ? 'accent' : (ch.is_https ? 'ok' : undefined)),
                        disabled: loading || savingChannels,
                        onClick: () => void loadQr(ch.origin),
                        title: ch.origin,
                      }, `${active ? '● ' : ''}${ch.label}${suffix}`);
                    }))
                : null,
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
                  placeholder: '服务名称（多服务切换显示）',
                  testId: 'android-qr-label',
                })),
              h('div', { className: 'as-row', style: { gap: '8px' } },
                h(Button, {
                  label: loading ? '更新中…' : '更新二维码',
                  small: true,
                  disabled: loading || savingChannels,
                  onClick: () => void loadQr(),
                  testId: 'android-qr-refresh',
                }),
                channels.length > 0
                  ? h(Button, {
                      label: probing ? '检测中…' : '检测连通性',
                      small: true,
                      variant: 'ghost',
                      disabled: probing || loading,
                      onClick: () => void probeChannels(channels),
                      testId: 'android-ch-probe-btn',
                    })
                  : null,
                h(Button, {
                  label: copied ? (t.copied ?? '已复制') : '复制多通道深链',
                  small: true,
                  variant: 'ghost',
                  onClick: copyLink,
                  testId: 'android-qr-copy',
                }),
                apkInfo
                  ? h('a', {
                      href: apkInfo.download_path || '/agent-studio/android.apk',
                      download: apkInfo.filename || 'agent-studio-android.apk',
                      className: 'as-chip',
                      'data-tone': 'ok',
                      'data-testid': 'android-apk-download',
                      style: { textDecoration: 'none', cursor: 'pointer', display: 'inline-flex', alignItems: 'center' },
                      title: `SHA-256: ${String(apkInfo.sha256 || '').slice(0, 16)}…`,
                    }, `下载 APK v${apkInfo.version_name} (${(Number(apkInfo.size_bytes || 0) / 1048576).toFixed(2)} MB)`)
                  : null),
              h('div', {
                style: {
                  borderTop: '1px solid var(--as-border)',
                  paddingTop: '8px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                },
              },
                h('div', { className: 'as-muted', style: { fontSize: '11.5px', fontWeight: 600 } },
                  `自定义备用通道 (${customChannels.length}/8)`),
                ...customChannels.map(ch => h('div', {
                  key: ch.origin,
                  className: 'as-row',
                  style: { gap: '6px', fontSize: '12px' },
                },
                  h('span', { className: 'as-chip' }, ch.label),
                  h('span', { className: 'as-mono as-grow', style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, ch.origin),
                  h(Button, {
                    label: '移除',
                    small: true,
                    variant: 'ghost',
                    disabled: savingChannels,
                    onClick: () => void removeCustomChannel(ch.origin),
                  }))),
                h('div', { className: 'as-row', style: { gap: '6px' } },
                  h(TextInput, {
                    value: newChLabel,
                    onChange: setNewChLabel,
                    placeholder: '通道名（如 公网 HTTPS / 办公内网）',
                    testId: 'android-ch-label-input',
                  }),
                  h(TextInput, {
                    value: newChOrigin,
                    onChange: setNewChOrigin,
                    placeholder: 'https://studio.example.com',
                    testId: 'android-ch-origin-input',
                  }),
                  h(Button, {
                    label: savingChannels ? '保存中…' : '+ 添加通道',
                    small: true,
                    disabled: savingChannels || !newChOrigin.trim(),
                    onClick: () => void addCustomChannel(),
                    testId: 'android-ch-add-btn',
                  })))))
        : null);
  };
}
