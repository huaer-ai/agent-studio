// Workspaces tab components: workspace cards, host directory picker, tag-based host ranking, and onboarding steps.
import { hostAvailability } from './hosts-tab.mjs';

const joinPath = (base, name) => base === '/' ? `/${name}` : `${base}/${name}`;
const FOLDER = 'M1.5 4.5v7.5h13V6h-6L7 4.5z';

const humanKb = kb => {
  if (kb === null || kb === undefined) return null;
  for (const [size, unit] of [[1073741824, 'TB'], [1048576, 'GB'], [1024, 'MB']]) if (kb >= size) return `${(kb / size).toFixed(kb / size >= 10 ? 0 : 1)} ${unit}`;
  return `${kb} KB`;
};

export function createWorkspacesTab({ React, call, Badge, Button, Field, TextInput, Problem, Menu, Icon, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback, useRef } = React;

  function WorkspaceRow({ t, workspace, hostName, run, busy, onDone }) {
    const envState = workspace.state ?? 'ready';
    const isEnvReady = envState === 'ready';
    const state = isEnvReady ? (workspace.connection?.state ?? 'disconnected') : envState;
    const code = isEnvReady ? workspace.connection?.code : workspace.error_code;
    const connected = isEnvReady && state === 'connected';
    const key = name => `${name}:${workspace.workspace_id}`;
    const hint = t.hint[code] ?? (state === 'suspended' ? t.hint.suspended : null);
    const why = connected || t.hint[code] ? undefined : (t.explain[code] ?? t.errors[code]);
    const reconnect = {
      label: t.reconnect, testId: 'workspace-reconnect', disabled: busy === key('reconnect') || state === 'connecting',
      onClick: () => run(key('reconnect'), async () => { await call('workspace.reconnect', { workspace_id: workspace.workspace_id }); await onDone(); }),
    };
    const remove = {
      label: t.remove, danger: true, testId: 'workspace-remove', disabled: busy === key('remove'),
      onClick: () => { if (globalThis.confirm(t.confirmRemoveWorkspace)) run(key('remove'), async () => { await call('workspace.remove', { workspace_id: workspace.workspace_id }); await onDone(); }); },
    };
    const where = `${hostName ?? workspace.host_id}:${workspace.remote_root}`;
    return h('div', { className: 'as-card', 'data-tone': (state === 'suspended' || state === 'failed') ? 'bad' : state === 'unknown' ? 'warn' : undefined, 'data-testid': 'workspace', 'data-workspace': workspace.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, workspace.name), h(Badge, { state, label: `${t.state[state] ?? state}${code ? ` (${code})` : ''}` }),
        h('span', { className: 'as-chip', title: workspace.kind === 'sandbox' ? t.sandboxModeHelp : t.hostModeHelp, 'data-testid': 'workspace-mode', 'data-tone': workspace.kind === 'sandbox' ? 'ok' : undefined }, workspace.kind === 'sandbox' ? t.sandboxMode : t.hostMode),
        h('span', { className: 'as-sub as-grow', title: where }, where),
        h('div', { className: 'as-actions' },
          isEnvReady && !connected ? h(Button, { label: reconnect.label, variant: 'primary', disabled: reconnect.disabled, onClick: reconnect.onClick, testId: reconnect.testId }) : null,
          h(Menu, { label: t.moreActions, testId: 'workspace-menu', items: connected ? [reconnect, remove] : [remove] }))),
      hint || why ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'workspace-note' },
        why ? h('div', null, why) : null,
        hint ? h('div', { className: why ? 'as-muted' : undefined, style: why ? { marginTop: '4px' } : undefined }, hint) : null) : null);
  }

  function DirectoryPicker({ t, picker, browse, use, close }) {
    const entries = picker.entries ?? [];
    return h('div', { className: 'as-card', style: { background: 'transparent' }, 'data-testid': 'directory-picker' },
      h('div', { className: 'as-head' },
        h('code', { className: 'as-mono as-grow', 'data-testid': 'picker-path' }, picker.path ?? '…'),
        h(Button, { label: `↑ ${t.up}`, small: true, disabled: picker.loading || !picker.parent, onClick: () => browse(picker.parent), testId: 'picker-up' }),
        h(Button, { label: t.home, small: true, disabled: picker.loading, onClick: () => browse(picker.home), testId: 'picker-home' })),
      h('label', { className: 'as-muted', style: { display: 'flex', gap: '6px', alignItems: 'center' } },
        h('input', { type: 'checkbox', checked: picker.hidden, onChange: event => browse(picker.path, event.target.checked), 'data-testid': 'picker-hidden' }), t.showHidden),
      picker.error ? h(Problem, { t, error: picker.error, testId: 'picker-error', className: 'as-note' }) : null,
      h('div', { className: 'as-scroll', style: { maxHeight: '240px' } },
        picker.loading && entries.length === 0 ? h('div', { className: 'as-muted', style: { padding: '8px' } }, t.loading)
          : entries.length === 0 && !picker.error ? h('div', { className: 'as-muted', style: { padding: '8px' } }, t.noSubdirectories)
          : entries.map(name => h('button', {
            key: name, type: 'button', className: 'as-list-row as-menu-item', style: { width: '100%', borderRadius: 0 },
            'data-testid': 'dir-entry', 'data-name': name, disabled: picker.loading, onClick: () => browse(joinPath(picker.path, name)),
          }, h('span', { style: { color: 'var(--as-accent)', display: 'inline-flex' } }, h(Icon, { d: FOLDER })), h('span', { className: 'as-name' }, `${name}/`)))),
      picker.truncated ? h('div', { className: 'as-muted' }, t.truncated) : null,
      h('div', { className: 'as-actions' },
        h(Button, { label: t.useDirectory, variant: 'primary', disabled: !picker.path || picker.loading, onClick: () => use(picker.path), testId: 'picker-use' }),
        h(Button, { label: t.close, onClick: close, testId: 'picker-close' })));
  }

  function PickByTag({ t, hosts, selected, requireDocker = false, onUse }) {
    const tags = [...new Set(hosts.filter(host => host.state === 'ready').flatMap(host => host.tags))].sort();
    const [choice, setChoice] = useState(null);
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
    if (tags.length === 0) return null;
    const pick = async tag => {
      setChoice({ tag, loading: true });
      try {
        const result = await call('host.select', { tags: [tag], ...(requireDocker ? { require_docker: true } : {}) });
        if (!alive.current) return;
        setChoice({ tag, result });
        if (result.chosen) onUse(result.chosen);
      } catch (error) { if (alive.current) setChoice({ tag, error }); }
    };
    const facts = resources => [
      resources.cores !== null ? t.cores(resources.cores) : null,
      resources.load1 !== null ? t.loadOne(resources.load1) : null,
      humanKb(resources.memory_available_kb) ? t.memoryFree(humanKb(resources.memory_available_kb)) : null,
      humanKb(resources.disk_free_kb) ? t.diskFree(humanKb(resources.disk_free_kb)) : null,
    ].filter(Boolean).join(' · ');
    const result = choice?.result;
    return h('div', { className: 'as-wide', style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'pick-by-tag' },
      h('div', { className: 'as-head', title: t.pickHelp }, h('span', { className: 'as-muted' }, t.pickByTag),
        ...tags.map(tag => h(Button, { key: tag, label: tag, small: true, pressed: choice?.tag === tag, disabled: choice?.loading === true, onClick: () => pick(tag), testId: 'pick-tag' }))),
      choice ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'pick-result' },
        choice.loading ? h('div', { className: 'as-muted' }, t.loading)
          : choice.error ? h(Problem, { t, error: choice.error, className: 'as-note' })
          : result.candidates.length === 0 ? h('div', { className: 'as-muted' }, t.pickNone)
          : h(React.Fragment, null,
            h('div', { className: 'as-muted' }, t.pickRanked),
            h('div', { className: 'as-scroll', style: { maxHeight: '180px' } }, ...result.candidates.map((candidate, index) => h('div', { key: candidate.host_id, className: 'as-list-row as-pick-row', 'data-testid': 'pick-candidate', 'data-host': candidate.name },
              h('span', { className: 'as-title', style: { fontWeight: 500, whiteSpace: 'nowrap' } }, candidate.name),
              index === 0 ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.pickChosen) : null,
              h('span', { className: 'as-sub as-grow', title: facts(candidate.resources) }, facts(candidate.resources) || '—'),
              h(Button, { label: t.pickUse, small: true, disabled: candidate.host_id === selected, onClick: () => onUse(candidate.host_id), testId: 'pick-use' }))))),
        result && result.excluded.length > 0 ? h('div', { className: 'as-muted' }, `${t.pickSkipped}: ${result.excluded.map(entry => `${entry.name} (${entry.detail ?? entry.reason})`).join(', ')}`) : null) : null);
  }

  function AddWorkspace({ t, hosts, presetHost, run, busy, onDone, onClose, onOpened, go }) {
    const ready = hosts.filter(host => hostAvailability(host) === 'ready');
    const firstReady = ready[0]?.host_id ?? '';
    const [form, setForm] = useState(() => ({ host_id: presetHost ?? firstReady, root: '', name: '', kind: 'host', image: '', browsedRoot: false }));
    const [picker, setPicker] = useState(null);
    const browseSeq = useRef(0);
    const [manualChoice, setManualChoice] = useState(0);
    const set = key => value => setForm(current => ({ ...current, [key]: value }));
    const hostId = form.host_id;
    const selectedHost = hosts.find(host => host.host_id === hostId);
    const hostReady = ready.includes(selectedHost);
    const sandbox = form.kind === 'sandbox';
    const missingDocker = sandbox && hostReady && !selectedHost.docker_ready;
    // Unmount an obsolete tag lookup on a manual choice or a change to its eligible hosts/tags;
    // don't invalidate it for ordinary resource polls or for its own successful choice.
    const eligibleTags = ready.filter(host => !sandbox || host.docker_ready)
      .map(host => JSON.stringify([host.host_id, [...host.tags].sort()])).sort();
    const pickKey = JSON.stringify([manualChoice, form.kind, eligibleTags]);
    const pending = busy === 'open';
    const canOpen = !pending && hostReady && !missingDocker && form.root.trim() !== '' && form.name.trim() !== '';
    // A form opened before the first host poll gets one default, never a rolling fallback.
    useEffect(() => {
      if (!hostId && firstReady) setForm(current => current.host_id ? current : { ...current, host_id: firstReady });
    }, [hostId, firstReady]);
    const closePicker = () => { ++browseSeq.current; setPicker(null); };
    useEffect(() => {
      if (!hostReady) setPicker(null);
      return () => { ++browseSeq.current; };
    }, [hostId, hostReady]);
    const selectHost = id => {
      if (id === hostId) return;
      closePicker();
      setForm(current => ({ ...current, host_id: id, root: current.browsedRoot ? '' : current.root, browsedRoot: false }));
    };
    const browse = async (path, hidden) => {
      if (!hostReady) return;
      const seq = ++browseSeq.current;
      const showHidden = hidden ?? picker?.hidden ?? false;
      setPicker(current => ({ ...current, loading: true, error: null, hidden: showHidden }));
      try {
        const listing = await call('host.browse', { host_id: hostId, ...(path ? { path } : {}), hidden: showHidden });
        if (seq === browseSeq.current) setPicker({ ...listing, loading: false, error: null, hidden: showHidden });
      } catch (failure) {
        if (seq === browseSeq.current) setPicker(current => ({ ...current, loading: false, error: failure, hidden: showHidden }));
      }
    };
    const choose = path => {
      setForm(current => ({ ...current, root: path, browsedRoot: true, name: current.name || path.split('/').filter(Boolean).pop() || 'root' }));
      closePicker();
    };
    const open = () => {
      if (!canOpen) return;
      const name = form.name.trim();
      run('open', async () => {
        await call('workspace.create', {
          host_id: hostId, root: form.root.trim(), name, kind: form.kind,
          ...(sandbox && form.image.trim() ? { image: form.image.trim() } : {}),
        });
        closePicker();
        await onDone();
        onOpened?.(name);
        onClose();
      });
    };
    return h('form', { className: 'as-card', 'data-testid': 'add-workspace', noValidate: true, onSubmit: event => { event.preventDefault(); open(); } },
      h('div', { className: 'as-head' }, h('strong', { className: 'as-title as-grow' }, t.addWorkspace), h(Button, { label: t.cancel, variant: 'ghost', small: true, onClick: onClose, testId: 'add-workspace-close' })),
      ready.length === 0 ? h('div', { className: 'as-head' }, h('span', { className: 'as-muted' }, t.noReadyHost), h(Button, { label: t.goHosts, small: true, onClick: () => go('hosts'), testId: 'go-hosts' })) : null,
      !hostId ? null : h('div', { className: 'as-form' },
        h(Field, { label: t.host }, h('select', { className: 'as-input', value: hostId, onChange: event => { setManualChoice(n => n + 1); selectHost(event.target.value); }, 'data-testid': 'workspace-host' },
          !hostReady ? h('option', { value: hostId, disabled: true }, selectedHost?.name ?? hostId) : null,
          ...ready.map(host => h('option', { key: host.host_id, value: host.host_id }, `${host.name}${host.tags.length ? ` · ${host.tags.join(', ')}` : ''}`)))),
        !hostReady ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'workspace-host-warning' }, t.workspaceHostUnavailable(selectedHost?.name ?? hostId)) : null,
        h(Field, { label: t.environmentKind }, h('select', { className: 'as-input', value: form.kind, onChange: event => set('kind')(event.target.value), 'data-testid': 'workspace-kind' },
          h('option', { value: 'host' }, t.kindHost),
          h('option', { value: 'sandbox', disabled: !hostReady || !selectedHost.docker_ready }, t.kindSandbox))),
        missingDocker ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'workspace-kind-warning' }, t.workspaceSandboxUnavailable) : null,
        sandbox ? h(Field, { label: t.sandboxImage, wide: true }, h(TextInput, { value: form.image, onChange: set('image'), testId: 'workspace-image', placeholder: 'ghcr.io/deepseek-ai/agent-studio-sandbox:latest' })) : null,
        h(PickByTag, { key: pickKey, t, hosts: ready, selected: hostId, requireDocker: sandbox, onUse: selectHost }),
        h(Field, { label: t.root, wide: true }, h('div', { className: 'as-actions', style: { flexWrap: 'nowrap' } },
          h(TextInput, { value: form.root, onChange: root => setForm(current => ({ ...current, root, browsedRoot: false })), testId: 'workspace-root', placeholder: '/home/me/project', autoFocus: true }),
          h(Button, { label: t.browse, disabled: !hostReady, onClick: () => browse(form.root.trim().startsWith('/') ? form.root.trim() : undefined), testId: 'workspace-browse' }))),
        picker && hostReady ? h('div', { className: 'as-wide' }, h(DirectoryPicker, { t, picker, browse, use: choose, close: closePicker })) : null,
        h(Field, { label: t.workspaceName }, h(TextInput, { value: form.name, onChange: set('name'), testId: 'workspace-name' }))),
      !hostId ? null : h('div', { className: 'as-actions' }, h(Button, { label: pending ? t.opening : t.open, variant: 'primary', submit: true, disabled: !canOpen, testId: 'workspace-open' })));
  }

  function Steps({ t, data, go, openForm }) {
    const hostReady = data.hosts.some(host => hostAvailability(host) === 'ready');
    const current = !hostReady ? 1 : data.workspaces.length === 0 ? 2 : 3;
    const action = number => number !== current ? null
      : number === 1 ? (data.hosts.length === 0 ? h(Button, { label: t.registerHost, variant: 'primary', onClick: () => go('hosts', { register: true }), testId: 'steps-register' }) : h(Button, { label: t.goHosts, variant: 'primary', onClick: () => go('hosts'), testId: 'steps-hosts' }))
      : number === 2 ? h(Button, { label: t.openDirectory, variant: 'primary', onClick: openForm, testId: 'steps-open' }) : null;
    return h('div', { className: 'as-card', 'data-testid': 'getting-started' },
      h('strong', null, t.gettingStarted),
      ...[[1, t.step1, t.step1Hint], [2, t.step2, t.step2Hint], [3, t.step3, t.step3Hint]].map(([number, title, hint]) =>
        h('div', { key: number, style: { display: 'flex', gap: '12px', alignItems: 'flex-start', opacity: number > current ? 0.65 : 1 }, 'data-step': String(number), 'data-state': number < current ? 'done' : number === current ? 'current' : 'todo' },
          h('span', { className: 'as-step', 'aria-hidden': true }, number < current ? '✓' : String(number)),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, alignItems: 'flex-start' } }, h('strong', null, title), h('span', { className: 'as-muted' }, hint), action(number)))));
  }

  return function WorkspacesTab({ t, data, hostName, run, busy, load, go, intent, consumeIntent }) {
    const [adding, setAdding] = useState(Boolean(intent?.openDirectory));
    const [preset] = useState(intent?.host_id);
    const [opened, setOpened] = useState(null);
    const [hostFilter, setHostFilter] = useState('');
    const [query, setQuery] = useState('');
    useEffect(() => { if (intent) consumeIntent(); }, []);
    const empty = data.loaded && data.workspaces.length === 0;
    const needle = query.trim().toLowerCase();
    const withWorkspaces = data.hosts.filter(host => data.workspaces.some(workspace => workspace.host_id === host.host_id));
    const filterHosts = withWorkspaces.length > 1, filterText = data.workspaces.length > 8;
    const activeHostFilter = filterHosts && withWorkspaces.some(host => host.host_id === hostFilter) ? hostFilter : '';
    const shown = data.workspaces.filter(workspace => (!activeHostFilter || workspace.host_id === activeHostFilter) && (!needle || `${workspace.name} ${workspace.remote_root}`.toLowerCase().includes(needle)));
    const open = h(Button, { label: t.openDirectory, variant: 'primary', onClick: () => setAdding(true), testId: 'add-workspace-open' });
    const reconcileBtn = !empty ? h(Button, {
      label: busy === 'reconcile' ? t.reconciling : t.reconcile, small: true, disabled: busy === 'reconcile', testId: 'workspace-reconcile',
      onClick: () => run('reconcile', async () => { await call('workspace.reconcile', activeHostFilter ? { host_id: activeHostFilter } : {}); await load(); }),
    }) : null;
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.workspaces, count: data.workspaces.length }, reconcileBtn, adding || empty ? null : open),
      opened ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'opened-note', style: { display: 'flex', gap: '10px', alignItems: 'flex-start' } },
        h('span', { className: 'as-grow' }, t.opened(opened)), h(Button, { label: t.dismiss, small: true, variant: 'ghost', onClick: () => setOpened(null), testId: 'opened-dismiss' })) : null,
      !empty && data.loaded ? h('div', { className: 'as-muted', 'data-testid': 'workspaces-hint' }, t.sidebarHint) : null,
      adding ? h(AddWorkspace, { t, hosts: data.hosts, presetHost: preset, run, busy, onDone: load, onClose: () => setAdding(false), onOpened: setOpened, go }) : null,
      (filterHosts || filterText) && !empty ? h('div', { className: 'as-actions', 'data-testid': 'workspace-filters' },
        filterHosts ? h('select', { className: 'as-input', value: activeHostFilter, onChange: event => setHostFilter(event.target.value), 'data-testid': 'workspace-host-filter', 'aria-label': t.host },
          h('option', { value: '' }, t.allHosts), ...withWorkspaces.map(host => h('option', { key: host.host_id, value: host.host_id }, host.name))) : null,
        filterText ? h('div', { style: { flex: '1 1 200px' } }, h(TextInput, { value: query, onChange: setQuery, testId: 'workspace-search', placeholder: t.searchWorkspaces })) : null) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? (adding ? null : h(Steps, { t, data, go, openForm: () => setAdding(true) }))
        : shown.length === 0 ? h('div', { className: 'as-muted' }, t.noMatches)
        : shown.map(workspace => h(WorkspaceRow, { key: workspace.workspace_id, t, workspace, hostName: hostName(workspace.host_id), run, busy, onDone: load })));
  };
}

/**
 * Merge an agent.control(attach) response into UI log state (#4817352396, #4817453279):
 * - `lastSeq` is the replay cursor of events ACTUALLY received (never bumped by a newer live `run.last_seq`),
 *   so events that arrived after the replay batch are never skipped on follow-up/manual attach.
 * - `knownLastSeq` tracks the highest observed `run.last_seq` so `RunRow` knows when more events exist to tail.
 */
export function mergeAttachLogState(prev, res, append = false) {
  const incoming = Array.isArray(res?.events) ? res.events : [];
  const resTruncated = res?.truncated === true;
  const runLastSeq = typeof res?.run?.last_seq === 'number' ? res.run.last_seq : 0;
  const base = append && prev ? prev.events : [];
  const seen = new Set(base.map(e => e?.seq).filter(s => typeof s === 'number'));
  const merged = [...base];
  for (const ev of incoming) {
    if (typeof ev?.seq === 'number') {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
    }
    merged.push(ev);
  }
  merged.sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));
  const maxEvSeq = merged.reduce((m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m), 0);
  const prevCursor = append && prev ? prev.lastSeq : 0;
  const prevKnown = append && prev ? (prev.knownLastSeq ?? 0) : 0;
  return {
    events: merged,
    truncated: (append && prev ? prev.truncated : false) || resTruncated,
    lastSeq: Math.max(prevCursor, maxEvSeq),
    knownLastSeq: Math.max(prevKnown, runLastSeq, maxEvSeq),
  };
}

export function createRunsTab({ React, call, Badge, Button, TextInput, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  function RunRow({ t, entry, sessionTargetId, run, busy, onDone }) {
    const [logState, setLogState] = useState(null);
    const [model, setModel] = useState(entry.model ?? '');
    const [effort, setEffort] = useState(entry.reasoning_effort ?? '');
    const [switchResult, setSwitchResult] = useState(null);
    const lastAutoKey = useRef('');
    const openGenRef = useRef(0);
    const active = entry.state === 'running';
    const isSessionTarget = active && sessionTargetId === entry.run_id;
    const act = (tag, payload) => run(`${tag}:${entry.run_id}`, async () => {
      await call('agent.control', { run_id: entry.run_id, ...payload });
      await onDone();
    });
    const fetchLogs = (fromSeq, append) => {
      const gen = openGenRef.current;
      return run(`attach:${entry.run_id}`, async () => {
        const res = await call('agent.control', { run_id: entry.run_id, command: 'attach', last_seq: fromSeq });
        if (openGenRef.current !== gen) return;
        setLogState(prev => (append && prev === null ? null : mergeAttachLogState(prev, res, append)));
      });
    };
    const toggleLogs = () => {
      openGenRef.current += 1;
      lastAutoKey.current = '';
      if (logState !== null) { setLogState(null); return; }
      fetchLogs(0, false);
    };
    useEffect(() => {
      if (logState === null) return;
      const targetSeq = Math.max(typeof entry.last_seq === 'number' ? entry.last_seq : 0, logState.knownLastSeq ?? 0);
      const key = `${logState.lastSeq}:${targetSeq}`;
      if (targetSeq > logState.lastSeq && lastAutoKey.current !== key && busy !== `attach:${entry.run_id}`) {
        lastAutoKey.current = key;
        fetchLogs(logState.lastSeq, true);
      }
    }, [entry.last_seq, logState, busy]);
    const doSwitch = () => {
      if (!model.trim()) return;
      run(`switch:${entry.run_id}`, async () => {
        const res = await call('session.switch_model', {
          session_id: entry.session_id, expected_run_id: entry.run_id, backend: entry.backend, model: model.trim(),
          ...(effort.trim() ? { reasoning_effort: effort.trim() } : {}),
        });
        setSwitchResult(res ?? null);
        await onDone();
      });
    };
    const switchTone = switchResult && (switchResult.mode !== 'switched' || switchResult.unapplied_reasoning_effort) && switchResult.mode !== 'configured' ? 'warn' : 'ok';
    return h('div', { className: 'as-card', 'data-testid': 'agent-run', 'data-run-id': entry.run_id },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, `${entry.backend} · ${entry.model || 'default'}`),
        h(Badge, { state: entry.state, label: t.state[entry.state] ?? entry.state }),
        isSessionTarget ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'run-session-target' }, t.runSessionTarget) : null,
        h('span', { className: 'as-chip' }, t.seqLabel(entry.last_seq ?? 0)),
        h('span', { className: 'as-sub as-grow as-mono' }, `${entry.environment_id} / ${entry.session_id}`),
        h('div', { className: 'as-actions' },
          h(Button, { label: logState !== null ? t.runHideLogs : t.runAttach, small: true, onClick: toggleLogs, testId: 'run-logs' }),
          active ? h(Button, { label: t.runInterrupt, small: true, disabled: busy === `interrupt:${entry.run_id}`, onClick: () => act('interrupt', { command: 'interrupt' }), testId: 'run-interrupt' }) : null)),
      entry.pending_approval_id ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'run-approval' },
        h('div', null, t.pendingApproval(entry.pending_approval_id)),
        h('div', { className: 'as-actions', style: { marginTop: '6px' } },
          h(Button, { label: t.runApprove, small: true, variant: 'primary', onClick: () => act('approve', { command: 'approve', approval_id: entry.pending_approval_id, decision: 'allow' }), testId: 'run-approve' }),
          h(Button, { label: t.runDeny, small: true, onClick: () => act('deny', { command: 'approve', approval_id: entry.pending_approval_id, decision: 'deny' }), testId: 'run-deny' }))) : null,
      isSessionTarget ? h('div', { className: 'as-actions' },
        h('div', { style: { flex: '1 1 180px' } }, h(TextInput, { value: model, onChange: setModel, placeholder: t.modelPlaceholder, testId: 'run-model-input' })),
        h('div', { style: { flex: '0 1 140px' } }, h(TextInput, { value: effort, onChange: setEffort, placeholder: t.effortPlaceholder, testId: 'run-effort-input' })),
        h(Button, { label: t.switchModel, small: true, disabled: !model.trim() || busy === `switch:${entry.run_id}`, onClick: doSwitch, testId: 'run-switch-model' }))
        : active && sessionTargetId ? h('div', { className: 'as-muted', 'data-testid': 'run-switch-superseded' }, t.runOlderInSession(sessionTargetId)) : null,
      switchResult ? h('div', { className: 'as-note', 'data-tone': switchTone, 'data-testid': 'run-switch-result', 'data-mode': switchResult.mode ?? '' },
        t.switchOutcome ? t.switchOutcome(switchResult) : `${switchResult.mode}: ${switchResult.model ?? ''}`) : null,
      logState !== null ? h('div', { className: 'as-section', style: { gap: '6px' }, 'data-testid': 'run-log-panel' },
        logState.truncated ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'run-log-truncated' }, t.runLogsTruncated) : null,
        h('div', { className: 'as-actions' },
          h('span', { className: 'as-muted as-grow', 'data-testid': 'run-log-cursor' }, t.runLogsCursor(logState.lastSeq)),
          h(Button, { label: t.runLogsRefresh(logState.lastSeq), small: true, disabled: busy === `attach:${entry.run_id}`, onClick: () => fetchLogs(logState.lastSeq, true), testId: 'run-log-refresh' })),
        h('pre', { className: 'as-mono as-scroll', style: { maxHeight: '180px', fontSize: '11px', margin: 0, whiteSpace: 'pre-wrap' }, 'data-testid': 'run-log-output' },
          logState.events.map(ev => `#${ev.seq} [${ev.kind}] ${ev.data?.text ?? ev.data?.delta ?? JSON.stringify(ev.data ?? {})}`).join('\n') || '—')) : null);
  }

  return function RunsTab({ t, data, hostName, run, busy, load }) {
    const runs = data.runs ?? [];
    const gateways = Object.entries(data.egress ?? {});
    const staleRuns = data.stale?.runs === true;
    const staleEgress = data.stale?.egress ?? {};
    const targetBySession = new Map();
    for (const entry of runs) if (entry.state === 'running' && entry.session_id) targetBySession.set(entry.session_id, entry.run_id);
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.egressTitle, count: gateways.length }),
      gateways.length === 0
        ? (Object.keys(staleEgress).length > 0
          ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress)
          : h('div', { className: 'as-muted' }, t.noEgress))
        : gateways.map(([hostId, st]) => h('div', { key: hostId, className: 'as-card', 'data-testid': 'egress-card' },
          h('div', { className: 'as-head' },
            h('span', { className: 'as-title' }, hostName(hostId) ?? hostId),
            h(Badge, { state: st.listening ? 'connected' : 'suspended', label: st.listening ? t.state.connected : t.state.disconnected }),
            staleEgress[hostId] ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress) : null,
            h('span', { className: 'as-chip' }, t.egressRules(st.rules_count ?? 0)),
            h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.egressProxied(st.proxied_count ?? 0)),
            h('span', { className: 'as-chip', 'data-tone': (st.denied_count ?? 0) > 0 ? 'warn' : undefined }, t.egressDenied(st.denied_count ?? 0)),
            h('span', { className: 'as-sub as-grow as-mono' }, st.socket_path ?? '')))),
      h(SectionHead, { title: t.runs, count: runs.length }),
      staleRuns ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'runs-stale' }, t.staleRuns) : null,
      runs.length === 0 ? h(Empty, { text: t.noRuns })
        : runs.map(entry => h(RunRow, { key: entry.run_id, t, entry, sessionTargetId: targetBySession.get(entry.session_id) ?? null, run, busy, onDone: load })));
  };
}

// SC-15. A registry change redraws the mounted Better Sidebar header, not the file or CodeMirror.
// We deliberately don't request a reload, read the draft, or take over Save/Ctrl+S.
export function watchEditorGeneration({sidebar, seat, call, isZh, page=globalThis, intervalMs=3000}) {
  if (!sidebar?.registerTabAction || !seat?.mounted?.getSnapshot) return () => {};
  const label=()=>isZh()?'环境已变更 · 请复制草稿':'Environment changed · Copy draft';
  const scopes=new Map();
  let remove, disposed=false;
  function active() {
    const mounted=seat.mounted.getSnapshot(), ids=new Set();
    if (!mounted) return ids;
    // Inventory sessionId is the seat; a file resource can belong to another session.
    // Match Better Sidebar's content scope, which its action and its Save both receive.
    const tabs=seat.openTabs?.getSnapshot();
    if (!tabs) return ids.add(mounted);
    for(const tab of tabs) {
      if (tab.sessionId!==mounted || !['editor','files'].includes(tab.kind)) continue;
      const scoped=tab.kind==='editor' && /^dsh-resource:\/\/file\/session\/([^/]+)\//.exec(tab.contentId);
      try {ids.add(scoped?decodeURIComponent(scoped[1]):mounted);} catch { /* invalid resource address */ }
    }
    return ids;
  }
  function redraw() {
    remove?.();remove=undefined;
    const stale=new Map([...scopes].filter(([,scope])=>scope.pair).map(([id,scope])=>[id,scope.pair]));
    if (!stale.size) return;
    remove=sidebar.registerTabAction({id:'agent-studio:stale-editor',label,order:-50,
      when:tab=>stale.has(tab.sessionId) && tab.tabType==='editor' && !tab.isDir && !!tab.path,
      run:tab=>{
        const pair=stale.get(tab.sessionId);
        if (!pair) return;
        tab.fail(isZh()
          ? `世代 ${pair}。旧会话不能保存到此沙箱。请先在编辑器中选中并复制草稿，不要刷新。然后在「主机 → 工作区」打开可用沙箱，在新会话中粘贴。`
          : `Generation ${pair}. This session can no longer save to this sandbox. Select and copy the draft in the editor before refreshing. Open a ready sandbox in Hosts → Workspaces and paste into a new session.`);
      },
    });
  }
  async function poll(id,scope) {
    if (scope.request) return;
    const ctrl=new AbortController(); scope.request=ctrl;
    try {
      const state=await call('editor.status',{session_id:id},{signal:ctrl.signal,timeoutMs:5000});
      if (ctrl.signal.aborted || disposed || scopes.get(id)!==scope) return;
      const pair=!state.changed?undefined:state.bound_generation===null?String(state.generation):`${state.bound_generation} → ${state.generation}`;
      if (scope.pair!==pair) {scope.pair=pair;redraw();}
    } catch (error) {
      // A timeout isn't evidence of a generation change (nor that a previously stale buffer is now safe).
      if (!ctrl.signal.aborted && !['timeout','network','aborted'].includes(error?.code)) console.warn('agent-studio: editor status unavailable',error);
    } finally {scope.request=undefined;}
  }
  function check() {
    if (disposed) return;
    const ids=active();let changed=false;
    for (const [id,scope] of scopes) if (!ids.has(id)) {
      scope.request?.abort();scopes.delete(id);if (scope.pair) changed=true;
    }
    if (changed) redraw();
    if (page.document?.hidden) return;
    return Promise.all([...ids].map(id=>{
      if (!scopes.has(id)) scopes.set(id,{});
      return poll(id,scopes.get(id));
    }));
  }
  const subs=[seat.mounted.subscribe(check),seat.openTabs?.subscribe(check)];
  const timer=page.setInterval(check,intervalMs);
  page.addEventListener('focus',check);page.document?.addEventListener('visibilitychange',check);
  void check();
  return ()=>{
    disposed=true;for(const scope of scopes.values()) scope.request?.abort();scopes.clear();
    page.clearInterval(timer);subs.forEach(off=>off?.());remove?.();
    page.removeEventListener('focus',check);page.document?.removeEventListener('visibilitychange',check);
  };
}
