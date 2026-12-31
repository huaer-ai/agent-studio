// v1.0 T3-Style Interactive Environment Topology Map & Fleet Load-Balancing Policy Card.
// Inlined into hosts-tab.mjs via assets.mjs; top-level helpers use `tm` / `TM_` prefix.

const TM_PREF_AUTO_BALANCE = 'agent-studio-auto-balance';
const TM_PREF_DEFAULT_SANDBOX = 'agent-studio-default-sandbox';

export function tmLoadPlacementPrefs() {
  try {
    const store = globalThis.localStorage;
    return {
      autoBalance: store?.getItem(TM_PREF_AUTO_BALANCE) === '1',
      defaultSandbox: store?.getItem(TM_PREF_DEFAULT_SANDBOX) === '1',
    };
  } catch (err) {
    void err;
    return { autoBalance: false, defaultSandbox: false };
  }
}

export function tmSavePlacementPrefs(patch) {
  const next = { ...tmLoadPlacementPrefs(), ...patch };
  try {
    const store = globalThis.localStorage;
    store?.setItem(TM_PREF_AUTO_BALANCE, next.autoBalance ? '1' : '0');
    store?.setItem(TM_PREF_DEFAULT_SANDBOX, next.defaultSandbox ? '1' : '0');
  } catch (err) {
    void err;
  }
  return next;
}

function tmHumanKb(kb) {
  if (kb === null || kb === undefined || !Number.isFinite(Number(kb))) return null;
  const n = Number(kb);
  for (const [size, unit] of [[1073741824, 'TB'], [1048576, 'GB'], [1024, 'MB']]) {
    if (n >= size) return `${(n / size).toFixed(n / size >= 10 ? 0 : 1)} ${unit}`;
  }
  return `${Math.round(n)} KB`;
}

export function createTopologySection({ React, call, Button, hostAvailability }) {
  const h = React.createElement;
  const { useState } = React;

  return function TopologySection({ t, data, telemetryByHost = {}, viewMode, setViewMode, go, openHere, openSession }) {
    const [query, setQuery] = useState('');
    const [zoom, setZoom] = useState(100);
    const [probing, setProbing] = useState(false);
    const [resourcesByHost, setResourcesByHost] = useState({});
    const [probeNote, setProbeNote] = useState(null);
    const [policyOpen, setPolicyOpen] = useState(false);
    const [prefs, setPrefs] = useState(() => tmLoadPlacementPrefs());

    const hosts = data?.hosts ?? [];
    const workspaces = data?.workspaces ?? [];
    const profiles = data?.profiles ?? [];
    const runs = data?.runs ?? [];
    const egressMap = data?.egress ?? {};
    const needle = query.trim().toLowerCase();

    const activeEnvIds = new Set(
      runs.filter(r => r?.state === 'running' || r?.state === 'queued').map(r => r?.environment_id).filter(Boolean),
    );

    const filteredHosts = hosts.filter(host => {
      if (!needle) return true;
      const myWs = workspaces.filter(w => w.host_id === host.host_id);
      const hay = [
        host.name, host.alias, host.hostname, host.arch, host.platform,
        ...(host.tags ?? []),
        ...myWs.map(w => `${w.name} ${w.remote_root} ${w.worktree?.branch ?? ''}`),
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(needle);
    });

    const probeResources = async () => {
      if (probing) return;
      setProbing(true); setProbeNote(null);
      try {
        const res = await call('host.select', { tags: [] });
        const next = {};
        for (const c of res?.candidates ?? []) {
          if (c?.host_id && c?.resources) next[c.host_id] = { ...c.resources, best: c.host_id === res.chosen };
        }
        setResourcesByHost(next);
        if (res?.chosen) {
          const winner = hosts.find(x => x.host_id === res.chosen)?.name ?? res.chosen;
          setProbeNote({ tone: 'ok', text: t.autoBalancePicked ? t.autoBalancePicked(winner, 'CPU / RAM') : `Best host: ${winner}` });
        }
      } catch (err) {
        setProbeNote({ tone: 'bad', text: err?.message ?? String(err) });
      } finally {
        setProbing(false);
      }
    };

    const togglePref = key => {
      const next = tmSavePlacementPrefs({ [key]: !prefs[key] });
      setPrefs(next);
    };

    const activeRunsCount = runs.filter(r => r?.state === 'running').length;
    const readyHostsCount = hosts.filter(x => hostAvailability(x) === 'ready').length;

    return h('div', { className: 'as-topo-wrap', 'data-testid': 'studio-topology-section' },
      h('div', { className: 'as-head as-topo-toolbar' },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.topoViewModeAria ?? 'View mode' },
          ...[['split', t.topoViewSplit ?? 'Map + List'], ['map', t.topoViewMap ?? 'Map'], ['list', t.topoViewList ?? 'List']].map(([id, label]) =>
            h(Button, { key: id, label, small: true, pressed: viewMode === id, onClick: () => setViewMode(id), testId: `topo-view-${id}` }))),
        viewMode !== 'list' ? h('input', {
          className: 'as-input as-topo-search', value: query,
          'aria-label': t.topoSearchPlaceholder ?? 'Search machines, arch, or workspaces',
          placeholder: t.topoSearchPlaceholder ?? 'Search machines, arch, or workspaces…',
          onChange: e => setQuery(e.target.value),
          onKeyDown: e => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } },
          'data-testid': 'topo-search',
        }) : null,
        h('span', { className: 'as-grow' }),
        viewMode !== 'list' && hosts.length > 0 ? h(Button, {
          label: probing ? (t.topoProbing ?? 'Probing…') : `${t.topoProbeBtn ?? 'Measure load'}`,
          small: true, disabled: probing, onClick: probeResources, testId: 'topo-probe-btn',
        }) : null),

      probeNote && viewMode !== 'list' ? h('div', {
        className: 'as-note', 'data-tone': probeNote.tone === 'bad' ? 'bad' : 'ok',
        role: probeNote.tone === 'bad' ? 'alert' : 'status',
        style: { display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': 'topo-probe-note',
      },
        h('span', { className: 'as-grow' }, probeNote.text),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setProbeNote(null), testId: 'topo-probe-dismiss' })) : null,

      viewMode !== 'list' ? h('div', { className: 'as-topo-canvas', 'data-testid': 'studio-topology-map' },
        h('div', { className: 'as-topo-stage', style: zoom === 100 ? undefined : { transform: `scale(${zoom / 100})`, transformOrigin: 'top left' } },
          h('div', { className: 'as-topo-central' },
            h('div', { className: 'as-topo-node as-topo-node-central', 'data-testid': 'topo-central-node' },
              h('div', { className: 'as-head' },
                h('span', { className: 'as-dot', 'data-tone': readyHostsCount > 0 ? 'ok' : 'warn' }),
                h('strong', { className: 'as-title' }, t.topoCentralTitle ?? 'This server (Central dsh)')),
              h('div', { className: 'as-muted' }, `${readyHostsCount}/${hosts.length} ${t.hosts} · ${workspaces.length} ${t.workspaces}`),
              activeRunsCount > 0 ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, `${activeRunsCount} ${t.runsGroupRunning ?? 'Running'}`) : null)),

          h('div', { className: 'as-topo-branches' },
            ...filteredHosts.map(host => {
              const avail = hostAvailability(host);
              const myWs = workspaces.filter(w => w.host_id === host.host_id);
              const hostActive = myWs.some(w => activeEnvIds.has(w.workspace_id));
              const wireTone = avail !== 'ready' ? 'offline' : hostActive ? 'active' : 'ready';
              const transportLabel = host.transport === 'daemon' ? (t.topoTransportWs ?? 'Reverse WS') : 'SSH';
              const prof = profiles.find(p => p.profile_id === host.profile_id);
              const eg = egressMap[host.host_id];
              const res = resourcesByHost[host.host_id] ?? telemetryByHost?.[host.host_id]?.resources ?? null;
              const cliTools = ['claude', 'codex', 'opencode', 'agy'].filter(k => Boolean(host.tools?.[k]));
              const loadPct = res?.cores && res?.load1 !== null ? Math.min(100, Math.round((Number(res.load1) / Math.max(1, Number(res.cores))) * 100)) : null;

              return h('div', { key: host.host_id, className: 'as-topo-branch', 'data-wire': wireTone, 'data-testid': `topo-branch-${host.name}` },
                h('div', { className: 'as-topo-wire', 'data-wire': wireTone },
                  h('svg', { className: 'as-topo-svg', viewBox: '0 0 84 44', preserveAspectRatio: 'none', 'aria-hidden': true },
                    h('path', { d: 'M 0 22 C 34 22, 50 22, 84 22', fill: 'none', strokeWidth: '2' })),
                  h('span', { className: 'as-topo-wire-pill', 'data-wire': wireTone }, transportLabel)),

                h('div', { className: 'as-topo-node as-topo-node-host', 'data-tone': avail === 'failed' ? 'bad' : avail !== 'ready' ? 'warn' : undefined },
                  h('div', { className: 'as-head' },
                    h('span', { className: 'as-dot', 'data-tone': avail === 'ready' ? 'ok' : avail === 'failed' ? 'bad' : 'warn' }),
                    h('strong', { className: 'as-title' }, host.name),
                    host.arch ? h('span', { className: 'as-chip as-mono' }, host.arch) : null,
                    res?.best ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.pickChosen ? `★ ${t.pickChosen}` : '★ Best') : null,
                    h('span', { className: 'as-grow' }),
                    avail === 'ready' && openHere ? h(Button, { label: `+ ${t.openHere}`, small: true, variant: 'ghost', onClick: () => openHere(host.host_id) }) : null),
                  h('div', { className: 'as-chips' },
                    host.docker_ready ? h('span', { className: 'as-chip', 'data-tone': host.docker_rootless ? 'ok' : 'warn' }, host.docker_rootless ? 'Rootless Docker' : 'Docker') : null,
                    prof ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, `${prof.name}`)
                      : h('button', { type: 'button', className: 'as-chip as-topo-linkchip', 'data-tone': 'warn', onClick: () => go?.('profiles') }, `${t.setUpModels ?? 'Set up models'}`),
                    eg ? ((eg.denied_count ?? 0) > 0 && go
                      ? h('button', {
                          type: 'button', className: 'as-chip as-mono as-topo-linkchip', 'data-tone': 'warn',
                          'data-testid': `topo-egress-denied-${host.name}`,
                          title: (() => {
                            const blocked = (Array.isArray(eg.recent_denied) ? eg.recent_denied : []).map(x => x.host).filter(Boolean).slice(0, 4);
                            return t.egressTopoDeniedTooltip ? t.egressTopoDeniedTooltip(blocked) : `Blocked: ${blocked.join(', ') || eg.denied_count}`;
                          })(),
                          onClick: () => go('runs'),
                        }, `⇄ ${eg.proxied_count ?? 0} / ⊘ ${eg.denied_count ?? 0}`)
                      : h('span', { className: 'as-chip as-mono' }, `⇄ ${eg.proxied_count ?? 0} / ⊘ ${eg.denied_count ?? 0}`)) : null,
                    ...cliTools.map(tool => h('span', { key: tool, className: 'as-chip as-mono' }, tool))),
                  res ? h('div', { className: 'as-topo-meter-box', 'data-testid': `topo-resources-${host.name}` },
                    h('div', { className: 'as-muted as-mono' }, [
                      res.cores !== null ? (t.cores ? t.cores(res.cores) : `${res.cores} cores`) : null,
                      res.load1 !== null ? (t.loadOne ? t.loadOne(res.load1) : `load ${res.load1}`) : null,
                      tmHumanKb(res.memory_available_kb) ? (t.topoRamFree ? t.topoRamFree(tmHumanKb(res.memory_available_kb)) : `RAM ${tmHumanKb(res.memory_available_kb)}`) : null,
                      tmHumanKb(res.disk_free_kb) ? (t.topoDiskFree ? t.topoDiskFree(tmHumanKb(res.disk_free_kb)) : `Disk ${tmHumanKb(res.disk_free_kb)}`) : null,
                    ].filter(Boolean).join(' · ')),
                    loadPct !== null ? h('div', { className: 'as-meter' },
                      h('div', { className: 'as-meter-fill', 'data-tone': loadPct > 85 ? 'bad' : loadPct > 60 ? 'warn' : 'ok', style: { width: `${Math.max(6, loadPct)}%` } })) : null) : null),

                myWs.length > 0 ? h('div', { className: 'as-topo-ws-col' },
                  ...myWs.map(ws => {
                    const wsOk = ws.state === 'ready' && ws.connection?.state === 'connected';
                    const running = activeEnvIds.has(ws.workspace_id);
                    return h('button', {
                      key: ws.workspace_id, type: 'button',
                      className: `as-topo-ws-pill${ws.kind === 'sandbox' ? ' is-sandbox' : ''}`,
                      disabled: !wsOk || !openSession,
                      title: `${ws.name} (${ws.remote_root})`,
                      onClick: () => {
                        if (wsOk && openSession) {
                          Promise.resolve(openSession(ws)).catch(err => setProbeNote({ tone: 'bad', text: err?.message ?? String(err) }));
                        }
                      },
                      'data-testid': `topo-ws-${ws.name}`,
                    },
                      h('span', { className: 'as-dot', 'data-tone': running ? 'ok' : wsOk ? 'ok' : 'warn' }),
                      h('span', { className: 'as-mono as-muted', style: { fontSize: '10.5px' } }, ws.kind === 'sandbox' ? 'SBX' : 'DIR'),
                      h('span', { className: 'as-name' }, ws.name),
                      ws.worktree?.branch ? h('span', { className: 'as-muted as-mono' }, `⎇ ${ws.worktree.branch}`) : null,
                      running ? h('span', { className: 'as-dot as-pulse', 'data-tone': 'ok' }) : null);
                  })) : null);
            }))),

        h('div', { className: 'as-topo-footer' },
          h('div', { className: 'as-chips as-muted' },
            h('span', { className: 'as-topo-legend' }, h('i', { 'data-wire': 'active' }), t.topoLegendActive ?? 'In use'),
            h('span', { className: 'as-topo-legend' }, h('i', { 'data-wire': 'ready' }), t.topoLegendReady ?? 'Ready'),
            h('span', { className: 'as-topo-legend' }, h('i', { 'data-wire': 'offline' }), t.topoLegendOffline ?? 'Offline'),
            h('span', { className: 'as-topo-legend' }, 'SBX · ', t.topoLegendSandbox ?? 'Sandbox (--network none)')),
          h('div', { className: 'as-actions' },
            h(Button, { label: '−', title: t.topoZoomOut ?? 'Zoom out', ariaLabel: t.topoZoomOut ?? 'Zoom out', small: true, variant: 'ghost', disabled: zoom <= 75, onClick: () => setZoom(z => Math.max(75, z - 15)), testId: 'topo-zoom-out' }),
            h('span', { className: 'as-muted as-mono' }, `${zoom}%`),
            h(Button, { label: '+', title: t.topoZoomIn ?? 'Zoom in', ariaLabel: t.topoZoomIn ?? 'Zoom in', small: true, variant: 'ghost', disabled: zoom >= 115, onClick: () => setZoom(z => Math.min(115, z + 15)), testId: 'topo-zoom-in' }),
            zoom !== 100 ? h(Button, { label: '100%', title: t.topoZoomReset ?? 'Reset zoom', ariaLabel: t.topoZoomReset ?? 'Reset zoom', small: true, variant: 'ghost', onClick: () => setZoom(100), testId: 'topo-zoom-reset' }) : null))) : null,

      h('div', { className: 'as-card as-policy-card', 'data-testid': 'topo-load-balance-card' },
        h('div', { className: 'as-head' },
          h('button', {
            type: 'button', className: 'as-policy-toggle as-grow', 'aria-expanded': String(policyOpen),
            onClick: () => setPolicyOpen(v => !v), 'data-testid': 'topo-policy-toggle',
          },
            h('strong', null, `${policyOpen ? '▾' : '▸'} ⚖️ ${t.topoLoadBalanceTitle ?? 'Load balancing & default placement'}`)),
          h('span', { className: 'as-chip', 'data-tone': prefs.autoBalance ? 'ok' : undefined, 'data-testid': 'topo-auto-lb-chip' },
            prefs.autoBalance ? (t.topoAutoLbOn ?? 'Auto LB: ON') : (t.topoAutoLbOff ?? 'Auto LB: OFF'))),
        policyOpen ? h('div', { className: 'as-section', style: { gap: '8px', paddingTop: '4px' } },
          h('label', { className: 'as-row', style: { cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: prefs.autoBalance, onChange: () => togglePref('autoBalance'), 'data-testid': 'topo-pref-auto-balance' }),
            h('span', null, t.topoAutoBalanceToggle ?? 'Auto-select best host by free CPU & memory')),
          h('label', { className: 'as-row', style: { cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: prefs.defaultSandbox, onChange: () => togglePref('defaultSandbox'), 'data-testid': 'topo-pref-default-sandbox' }),
            h('span', null, t.topoDefaultSandboxToggle ?? 'Default new workspaces to isolated Docker sandbox (--network none)'))) : null));
  };
}
