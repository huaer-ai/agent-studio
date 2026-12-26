// v2.9 Zero-SSH Fleet Operations UI: Live Host Telemetry Meters, 1-Click Daemon Upgrade,
// and Sandbox Container Restart / Rebuild Drawer (inlined into hosts-tab.mjs, `fo` / `FO_` prefix).

function foHumanKb(kb) {
  if (kb === null || kb === undefined || !Number.isFinite(Number(kb))) return null;
  const n = Number(kb);
  for (const [size, unit] of [[1073741824, 'TB'], [1048576, 'GB'], [1024, 'MB']]) {
    if (n >= size) return `${(n / size).toFixed(n / size >= 10 ? 0 : 1)} ${unit}`;
  }
  return `${Math.round(n)} KB`;
}

function foMeterTone(pct) {
  if (pct === null || pct === undefined) return 'ok';
  if (pct >= 90) return 'bad';
  if (pct >= 70) return 'warn';
  return 'ok';
}

function foRenderMeter(h, label, pct, detail, testId) {
  const safePct = pct === null || pct === undefined ? 0 : Math.max(0, Math.min(100, Math.round(pct)));
  const tone = foMeterTone(pct);
  return h('div', { className: 'as-meter-item', 'data-testid': testId },
    h('div', { className: 'as-meter-head' },
      h('span', { className: 'as-meter-label' }, label),
      h('span', { className: 'as-mono as-muted', style: { fontSize: '11px' } }, detail)),
    h('div', { className: 'as-meter-track', role: 'progressbar', 'aria-valuenow': safePct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
      h('div', { className: 'as-meter-fill', 'data-tone': tone, style: { width: `${safePct}%` } })));
}

export function createHostTelemetryBar({ React, Button }) {
  const h = React.createElement;

  return function HostTelemetryBar({ t, host, telemetry, loading, upgrading, upgradeNote, onUpgrade, onDismissUpgradeNote }) {
    const renderUpgradeNote = testId => upgradeNote ? h('div', {
      className: 'as-note', 'data-tone': upgradeNote.tone ?? 'ok',
      role: upgradeNote.tone === 'bad' ? 'alert' : 'status',
      style: { marginTop: '4px', display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': testId,
    },
      h('span', { className: 'as-grow' }, upgradeNote.text),
      onDismissUpgradeNote ? h(Button, {
        label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss',
        onClick: onDismissUpgradeNote, testId: `host-upgrade-note-dismiss-${host.name}`,
      }) : null) : null;
    if (!telemetry && !loading) return renderUpgradeNote(`host-upgrade-note-${host.name}`);
    if (!telemetry && loading) {
      return h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': `host-telemetry-loading-${host.name}` },
        t.fleetTelemetryLoading ?? 'Sampling live CPU / RAM / Disk…');
    }
    if (!telemetry.online) return renderUpgradeNote('host-upgrade-note');

    const res = telemetry.resources;
    const cpuDetail = res?.cores != null && res?.load1 != null
      ? `${telemetry.cpu_pct ?? 0}% (${Number(res.load1).toFixed(2)} / ${res.cores}c)`
      : (res?.cores != null ? (t.cores ? t.cores(res.cores) : `${res.cores} cores`) : '—');
    const memDetail = res?.memory_total_kb != null && telemetry.mem_used_kb != null
      ? `${foHumanKb(telemetry.mem_used_kb)} / ${foHumanKb(res.memory_total_kb)} (${telemetry.mem_pct ?? 0}%)`
      : '—';
    const diskText = foHumanKb(telemetry.disk_free_kb);
    const shaShort = telemetry.daemon_sha256 ? telemetry.daemon_sha256.slice(0, 8) : '';
    const verLabel = [telemetry.daemon_version ? `v${telemetry.daemon_version}` : (t.fleetDaemonLabel ?? 'daemon'), shaShort].filter(Boolean).join(' · ');

    return h('div', { className: 'as-telemetry-wrap', 'data-testid': `host-telemetry-${host.name}` },
      h('div', { className: 'as-telemetry-grid' },
        foRenderMeter(h, t.fleetCpuLabel ?? 'CPU', telemetry.cpu_pct, cpuDetail, `host-cpu-${host.name}`),
        foRenderMeter(h, t.fleetRamLabel ?? 'RAM', telemetry.mem_pct, memDetail, `host-ram-${host.name}`),
        h('div', { className: 'as-chips', style: { alignItems: 'center' } },
          diskText ? h('span', { className: 'as-chip as-mono', 'data-testid': `host-disk-${host.name}` }, `💾 ${diskText} ${t.fleetDiskFree ?? 'free'}`) : null,
          telemetry.docker_ready ? h('span', {
            className: 'as-chip as-mono', 'data-tone': telemetry.running_sandboxes > 0 ? 'ok' : undefined,
            'data-testid': `host-sandboxes-count-${host.name}`,
          }, `📦 ${telemetry.running_sandboxes} ${t.fleetSandboxesRunning ?? 'running'}${telemetry.stopped_sandboxes > 0 ? ` · ${telemetry.stopped_sandboxes} ${t.fleetSandboxesStopped ?? 'stopped'}` : ''}`) : null,
          telemetry.update_available
            ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': `host-daemon-outdated-${host.name}` },
                `⬆ ${t.fleetDaemonUpdateAvail ?? 'Daemon update available'} (${verLabel})`)
            : h('span', {
                className: 'as-chip as-mono', 'data-tone': telemetry.up_to_date ? 'ok' : undefined,
                'data-testid': `host-daemon-version-${host.name}`,
              }, telemetry.up_to_date ? `${verLabel} ✓` : verLabel),
          telemetry.update_available && onUpgrade ? h(Button, {
            label: upgrading ? (t.fleetDaemonUpgrading ?? 'Upgrading…') : `⬆ ${t.fleetDaemonUpgradeBtn ?? 'Upgrade daemon'}`,
            small: true, variant: 'primary', disabled: upgrading,
            onClick: () => onUpgrade(false), testId: `host-upgrade-daemon-${host.name}`,
          }) : null)),
      renderUpgradeNote(`host-upgrade-note-${host.name}`));
  };
}

export function createSandboxRebuildDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function SandboxRebuildDrawer({ t, workspace, destroyed = false, onDone, onClose }) {
    const [info, setInfo] = useState(null);
    const [image, setImage] = useState('');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState('');
    const [force, setForce] = useState(false);
    const [confirmRebuild, setConfirmRebuild] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const reqSeqRef = useRef(0);
    const wsIdRef = useRef(workspace.workspace_id);
    wsIdRef.current = workspace.workspace_id;

    useEffect(() => {
      aliveRef.current = true;
      const seq = ++reqSeqRef.current;
      const targetWsId = workspace.workspace_id;
      setLoading(true);
      setInfo(null);
      setImage('');
      setForce(false);
      setConfirmRebuild(false);
      setFeedback(null);
      setError(null);
      void call('workspace.sandbox.inspect_image', { workspace_id: targetWsId })
        .then(res => {
          if (!aliveRef.current || reqSeqRef.current !== seq) return;
          setInfo(res ?? null);
          setImage(res?.suggested_image ?? '');
        })
        .catch(err => { if (aliveRef.current && reqSeqRef.current === seq) setError(err); })
        .finally(() => { if (aliveRef.current && reqSeqRef.current === seq) setLoading(false); });
      return () => { aliveRef.current = false; reqSeqRef.current += 1; };
    }, [workspace.workspace_id]);

    const doRestart = async () => {
      if (busy) return;
      const targetWsId = workspace.workspace_id;
      setConfirmRebuild(false);
      setBusy('restart');
      setError(null);
      setFeedback(null);
      try {
        const res = await call('workspace.sandbox.restart', { workspace_id: targetWsId, ...(force ? { force: true } : {}) });
        if (!aliveRef.current || wsIdRef.current !== targetWsId) return;
        setFeedback(t.sandboxRestartDone ? t.sandboxRestartDone(res?.container_id?.slice(0, 12) ?? '') : `Container restarted (${res?.container_id?.slice(0, 12) ?? ''}).`);
        await onDone?.();
      } catch (err) {
        if (aliveRef.current && wsIdRef.current === targetWsId) setError(err);
      } finally {
        if (aliveRef.current && wsIdRef.current === targetWsId) setBusy('');
      }
    };

    const doRebuild = async ev => {
      ev?.preventDefault?.();
      if (busy) return;
      const img = image.trim();
      if (!img) return;
      if (!confirmRebuild) { setConfirmRebuild(true); return; }
      const targetWsId = workspace.workspace_id;
      setConfirmRebuild(false);
      setBusy('rebuild');
      setError(null);
      setFeedback(null);
      try {
        const res = await call('workspace.sandbox.rebuild', {
          workspace_id: targetWsId, image: img, confirm: true, ...(force ? { force: true } : {}),
        });
        if (!aliveRef.current) return;
        setFeedback(t.sandboxRebuildDone
          ? t.sandboxRebuildDone(res?.container_id?.slice(0, 12) ?? '', res?.image ?? img)
          : `Container rebuilt (${res?.container_id?.slice(0, 12) ?? ''}) with ${res?.image ?? img}.`);
        await onDone?.();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy('');
      }
    };

    return h('div', {
      className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px' },
      'data-testid': 'sandbox-ops-drawer',
      onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); if (confirmRebuild) setConfirmRebuild(false); else onClose?.(); } },
    },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow', style: { fontSize: '12.5px' } },
          `🛠 ${t.sandboxOpsTitle ?? 'Sandbox container lifecycle'} · ${workspace.name}`),
        h(Button, { label: t.close ?? '✕', ariaLabel: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'sandbox-ops-close' })),
      h('div', { className: 'as-muted', style: { fontSize: '12px' } },
        t.sandboxOpsPreservesNote
          ? t.sandboxOpsPreservesNote(workspace.remote_root)
          : `Host files in ${workspace.remote_root} and existing chat sessions are preserved.`),
      loading ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.loading ?? 'Loading…') : null,
      error ? h(Problem, { t, error, testId: 'sandbox-ops-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': 'sandbox-ops-feedback' },
        h('span', { className: 'as-grow' }, feedback),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setFeedback(null), testId: 'sandbox-ops-feedback-dismiss' })) : null,
      h('form', { className: 'as-row', style: { gap: '6px', flexWrap: 'wrap', alignItems: 'center' }, onSubmit: doRebuild },
        h('input', {
          className: 'as-input as-mono as-grow', style: { minWidth: '220px' },
          value: image, disabled: Boolean(busy),
          'aria-label': t.sandboxOpsTitle ?? 'Sandbox container image',
          placeholder: t.sandboxImagePlaceholder ?? 'agent-studio-sandbox:local',
          onChange: e => { setImage(e.target.value); setConfirmRebuild(false); },
          'data-testid': 'sandbox-rebuild-image-input',
        }),
        !destroyed ? h(Button, {
          label: busy === 'restart' ? (t.sandboxRestarting ?? 'Restarting…') : `↻ ${t.sandboxRestartBtn ?? 'Restart container'}`,
          small: true, disabled: Boolean(busy) || !workspace.container_id,
          onClick: () => void doRestart(), testId: 'sandbox-ops-restart',
        }) : null,
        !confirmRebuild
          ? h(Button, {
              label: busy === 'rebuild' ? (t.sandboxRebuilding ?? 'Rebuilding…') : `🛠 ${t.sandboxRebuildBtn ?? 'Rebuild container'}`,
              small: true, variant: 'primary', submit: true,
              disabled: Boolean(busy) || !image.trim(), testId: 'sandbox-ops-rebuild',
            })
          : h(React.Fragment, null,
              h(Button, {
                label: busy === 'rebuild' ? (t.sandboxRebuilding ?? 'Rebuilding…') : (t.sandboxConfirmRebuildBtn ?? 'Confirm rebuild?'),
                small: true, danger: true, submit: true,
                disabled: Boolean(busy) || !image.trim(), testId: 'sandbox-ops-rebuild-confirm',
              }),
              h(Button, {
                label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', disabled: Boolean(busy),
                onClick: () => setConfirmRebuild(false), testId: 'sandbox-ops-rebuild-cancel',
              }))),
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px' } },
        h('div', { className: 'as-chips' },
          info?.current_image ? h('span', { className: 'as-chip as-mono', 'data-testid': 'sandbox-current-image' }, `${t.sandboxCurrentImage ?? 'Current'}: ${info.current_image}`) : null,
          info?.profile_image && info.profile_image !== info.current_image ? h('button', {
            type: 'button', className: 'as-chip as-mono', style: { cursor: 'pointer' },
            onClick: () => { setImage(info.profile_image); setConfirmRebuild(false); },
          }, `${t.sandboxProfileImage ?? 'Profile'}: ${info.profile_image}`) : null),
        h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: force, onChange: e => { setForce(e.target.checked); setConfirmRebuild(false); }, 'data-testid': 'sandbox-ops-force' }),
          t.sandboxForceStopRuns ?? 'Force stop active runs')));
  };
}
