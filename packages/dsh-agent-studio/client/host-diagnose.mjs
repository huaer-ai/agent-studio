// v1.1 Host Environment & Credential Diagnostics Drawer (`host.diagnose`).
// Inlined into /agent-studio-assets/hosts-tab.mjs via assets.mjs; top-level identifiers use `hd` / `HD_` prefix.

export function createHostDiagnoseDrawer({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function HostDiagnoseDrawer({ t, host, onClose, onQuickSetup, go }) {
    const [report, setReport] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);

    const runDiagnose = async () => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('host.diagnose', { host_id: host.host_id });
        if (alive.current && seqRef.current === seq) setReport(res);
      } catch (err) {
        if (alive.current && seqRef.current === seq) setError(err?.message || err?.code || String(err));
      } finally {
        if (alive.current && seqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      setReport(null);
      setError(null);
      void runDiagnose();
      return () => { alive.current = false; seqRef.current += 1; };
    }, [host.host_id]);

    const findingText = item => {
      const base = t.hostDiagFindings?.[item.code] ?? item.code;
      const refs = Array.isArray(item.refs) && item.refs.length > 0 ? ` (${item.refs.join(', ')})` : '';
      const detail = item.detail ? `: ${item.detail}` : '';
      return `${base}${refs}${detail}`;
    };

    return h('div', {
      className: 'as-note as-diag-box', 'data-testid': 'host-diagnose-drawer',
      onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); onClose?.(); } },
    },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, `🩺 ${t.hostDiagnoseTitle ?? 'Host diagnostics'} · ${host.name}`),
        h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', disabled: loading, onClick: runDiagnose, testId: 'host-diagnose-refresh' }),
        h(Button, { label: t.close ?? '✕', ariaLabel: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'host-diagnose-close' })),
      loading && !report ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…') : null,
      error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', style: { display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': 'host-diagnose-error' },
        h('span', { className: 'as-grow' }, error),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setError(null), testId: 'host-diagnose-error-dismiss' })) : null,
      report ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' } },
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-muted' }, `${t.hostDiagClis ?? 'CLIs'}:`),
          ...(report.clis ?? []).map(c => h('span', {
            key: c.name, className: 'as-chip as-mono', 'data-tone': c.present ? 'ok' : undefined,
            title: c.path ?? '',
          }, `${c.present ? '✓' : '·'} ${c.name}`)),
          ...(report.harnesses ?? []).map(item => h('span', {
            key: `h:${item.id}`, className: 'as-chip as-mono', 'data-tone': item.present ? 'ok' : 'warn',
          }, `${item.present ? '✓' : '!'} harness:${item.id}`))),
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-muted' }, `${t.hostDiagDocker ?? 'Docker'}:`),
          h('span', { className: 'as-chip', 'data-tone': report.docker_ready ? (report.docker_rootless ? 'ok' : 'warn') : 'bad', 'data-testid': 'host-diag-docker' },
            report.docker_ready
              ? (report.docker_rootless ? (t.dockerRootless ?? 'Docker Rootless ✓') : (t.dockerRootful ?? 'Docker Rootful'))
              : (t.hostDiagDockerUnavailable ?? 'Docker unavailable')),
          report.harness_support ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, 'M8 Harness ✓') : null,
          h('span', { className: 'as-muted' }, `${t.hostDiagProfile ?? 'Profile'}:`),
          h('span', { className: 'as-chip', 'data-tone': report.profile && report.profile.missing_credentials?.length === 0 ? 'ok' : 'warn' },
            report.profile ? `${report.profile.name} (${report.profile.providers_count})` : (t.noProfile ?? 'None'))),
        ...(report.findings ?? []).map((item, idx) => h('div', {
          key: `${item.code}:${idx}`, className: 'as-list-row', 'data-testid': `host-diag-finding-${item.code}`,
        },
          h('span', { className: 'as-dot', 'data-tone': item.level }),
          h('span', { className: 'as-grow', style: { fontSize: '12.5px' } }, findingText(item)),
          item.action === 'quick_setup' && onQuickSetup ? h(Button, {
            label: `⚡ ${t.hostDiagFixProfile ?? 'Quick setup'}`, small: true, variant: 'primary',
            onClick: () => onQuickSetup({ hostId: host.host_id }), testId: 'host-diag-fix-quick',
          }) : null,
          item.action === 'edit_profile' && go ? h(Button, {
            label: t.hostDiagFixCreds ?? 'Manage profile', small: true, variant: 'ghost',
            onClick: () => go('profiles'), testId: 'host-diag-fix-profile',
          }) : null))) : null);
  };
}
