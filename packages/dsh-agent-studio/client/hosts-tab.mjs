// Hosts tab components: host registration form, host inventory cards, tags, and profile binding.
// Profile writes commit centrally; the host acknowledgement, not its online badge, is authoritative.
export function createHostSyncFeedback({ React, call, Button }) {
  const h = React.createElement;
  return function useHostSyncFeedback({ t, run, busy, onDone, hostName }) {
    const [report, setReport] = React.useState(null);
    const copy = t.profileSync;
    async function callWithFeedback(method, payload) {
      setReport(null);
      const result = await call(method, payload);
      const refresh = method === 'host.refresh';
      if (!refresh || result?.host_sync) setReport({ hosts: result?.host_sync?.hosts, refresh });
    }
    function retry(entry) {
      return run(`profile-sync:${entry.host_id}`, async () => {
        const result = await call('daemon.sync_profile', { host_id: entry.host_id, reconnect: true });
        const next = result?.host_sync?.hosts?.find(host => host.host_id === entry.host_id);
        if (!next) throw new Error(copy.unreported);
        // Preserve siblings and leave a newer save's report alone.
        setReport(current => current?.hosts?.includes(entry)
          ? { ...current, hosts: current.hosts.map(host => host === entry ? next : host) } : current);
        await onDone();
      });
    }
    if (!report) return { callWithFeedback, feedback: null };
    const { hosts } = report;
    const tone = !Array.isArray(hosts) ? 'warn' : hosts.some(host => host.status === 'failed') ? 'bad'
      : hosts.some(host => host.status !== 'synced') ? 'warn' : hosts.length ? 'ok' : undefined;
    const feedback = h('div', { className: 'as-note', 'data-tone': tone, role: 'status', 'data-testid': 'profile-sync-report' },
      h('strong', null, report.refresh ? copy.onRefresh : copy.centralSaved),
      !Array.isArray(hosts) ? h('div', null, copy.unreported) : !hosts.length ? h('div', null, copy.noHosts) : hosts.map(entry => {
        const { host_id, status, reason, phase, code, message } = entry;
        const detail = [...new Set([reason, phase, code, message].filter(Boolean))].join(' · ');
        const retryable = entry.retryable && entry.retry_method === 'daemon.sync_profile' && status !== 'synced';
        return h('div', { key: host_id, 'data-testid': 'profile-sync-host', 'data-host-id': host_id, 'data-status': status },
          h('div', { className: 'as-head' },
            h('span', null, `${hostName(host_id) || host_id}: ${copy.status[status] ?? copy.unreported}`),
            retryable ? h(Button, { label: copy.retry, small: true, disabled: busy !== null, onClick: () => retry(entry), testId: 'profile-sync-retry' }) : null),
          reason && copy.reasons[reason] ? h('div', null, copy.reasons[reason]) : null,
          detail ? h('div', { className: 'as-mono' }, detail) : null);
      }));
    return { callWithFeedback, feedback };
  };
}

// Registration can remain ready after a reverse connection drops; SSH has no such prerequisite.
export const hostAvailability = host => host.state === 'ready' && host.transport === 'daemon' && host.daemon_online === false
  ? 'disconnected' : host.state;

const NAME_RULE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALIAS_RULE = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/;

export function createHostsTab({ React, call, parseTags, Badge, Button, Field, TextInput, Menu, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect } = React;

  function RegisterHost({ t, profiles = [], onDone, onClose, run, busy }) {
    const empty = { name: '', alias: '', tags: '', node: '', installRoot: '', claude: '', codex: '', origin: globalThis.location?.origin ?? '', profile_id: '' };
    const [mode, setMode] = useState('ssh');
    const [form, setForm] = useState(empty);
    const [boot, setBoot] = useState(null);
    const [copyStatus, setCopyStatus] = useState('idle');
    const set = key => value => setForm(current => ({ ...current, [key]: value }));
    const name = form.name.trim(), alias = form.alias.trim();
    const nameBad = name !== '' && !NAME_RULE.test(name), aliasBad = alias !== '' && !ALIAS_RULE.test(alias);
    const pending = busy === 'register' || busy === 'bootstrap';
    const readySsh = !pending && name !== '' && alias !== '' && !nameBad && !aliasBad;
    const readyBash = !pending && name !== '' && !nameBad && !aliasBad;
    const submit = () => {
      if (mode === 'bash') {
        if (!readyBash) return;
        run('bootstrap', async () => {
          const res = await call('host.bootstrap_token', {
            name,
            ...(alias ? { alias } : {}),
            tags: parseTags(form.tags),
            ...(form.profile_id ? { profile_id: form.profile_id } : {}),
            ...(form.origin.trim() ? { origin: form.origin.trim() } : {}),
          });
          setBoot(res);
          setCopyStatus('idle');
        });
        return;
      }
      if (!readySsh) return;
      run('register', async () => {
        const executables = { ...(form.claude.trim() ? { claude: form.claude.trim() } : {}), ...(form.codex.trim() ? { codex: form.codex.trim() } : {}) };
        await call('host.register', {
          name, alias, tags: parseTags(form.tags),
          ...(form.node.trim() ? { node: form.node.trim() } : {}),
          ...(form.installRoot.trim() ? { install_root: form.installRoot.trim() } : {}),
          ...(Object.keys(executables).length > 0 ? { executables } : {}),
        });
        setForm(empty);
        await onDone();
        onClose();
      });
    };
    const copyCmd = async () => {
      if (!boot?.command) return;
      const clipboard = globalThis.navigator?.clipboard;
      if (typeof clipboard?.writeText !== 'function') { setCopyStatus('manual'); return; }
      try { await clipboard.writeText(boot.command); setCopyStatus('copied'); }
      catch { setCopyStatus('manual'); }
    };
    return h('form', { className: 'as-card', 'data-testid': 'register-host', noValidate: true, onSubmit: event => { event.preventDefault(); submit(); } },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.registerHost),
        h(Button, { label: t.modeBash, small: true, pressed: mode === 'bash', onClick: () => setMode('bash'), testId: 'register-mode-bash' }),
        h(Button, { label: t.modeSsh, small: true, pressed: mode === 'ssh', onClick: () => { setMode('ssh'); setBoot(null); }, testId: 'register-mode-ssh' }),
        h(Button, { label: t.cancel, variant: 'ghost', small: true, onClick: onClose, testId: 'register-host-close' })),
      h('div', { className: 'as-muted' }, mode === 'bash' ? t.bootstrapHint : `${t.step1Hint} ${t.registerHint}`),
      h('fieldset', { disabled: pending, style: { border: 0, padding: 0, margin: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { className: 'as-form' },
          h(Field, { label: t.name, help: nameBad ? t.errors['invalid-host-name'] : t.nameRule, invalid: nameBad }, h(TextInput, { value: form.name, onChange: set('name'), testId: 'host-name', placeholder: 'build-server', autoFocus: true })),
          h(Field, { label: mode === 'bash' ? t.bootstrapAliasOptional : t.alias, help: aliasBad ? t.errors['invalid-ssh-alias'] : t.aliasHelp, invalid: aliasBad }, h(TextInput, { value: form.alias, onChange: set('alias'), testId: 'host-alias', placeholder: mode === 'bash' ? 'ubuntu@10.147.18.30' : 'my-server' })),
          h(Field, { label: t.tags, help: t.tagsHelp }, h(TextInput, { value: form.tags, onChange: set('tags'), testId: 'host-tags', placeholder: 'linux, gpu' })),
          mode === 'bash' ? h(Field, { label: t.profileOf }, h('select', { className: 'as-input', value: form.profile_id, onChange: event => set('profile_id')(event.target.value), 'data-testid': 'bootstrap-profile' },
            h('option', { value: '' }, t.noProfile), ...profiles.map(item => h('option', { key: item.profile_id, value: item.profile_id }, item.name)))) : null,
          mode === 'bash' ? h(Field, { label: t.bootstrapOrigin, wide: true }, h(TextInput, { value: form.origin, onChange: set('origin'), testId: 'bootstrap-origin', placeholder: 'http://10.147.18.30:8787' })) : null),
        mode === 'ssh' ? h('details', null, h('summary', { className: 'as-muted', style: { cursor: 'pointer' } }, t.advanced),
          h('div', { className: 'as-form', style: { marginTop: '10px' } },
            h(Field, { label: t.nodePath }, h(TextInput, { value: form.node, onChange: set('node'), placeholder: '/usr/bin/node' })),
            h(Field, { label: t.installRoot }, h(TextInput, { value: form.installRoot, onChange: set('installRoot'), placeholder: '$HOME/.agent-studio/helper' })),
            h(Field, { label: t.claudePath }, h(TextInput, { value: form.claude, onChange: set('claude'), testId: 'host-claude', placeholder: '/home/me/.local/bin/claude' })),
            h(Field, { label: t.codexPath }, h(TextInput, { value: form.codex, onChange: set('codex'), testId: 'host-codex', placeholder: '/home/me/.nvm/versions/node/v22/bin/codex' })))) : null),
      boot ? h('div', { className: 'as-note', 'data-tone': 'ok', 'data-testid': 'bootstrap-command-box' },
        h('code', { className: 'as-mono', style: { display: 'block', wordBreak: 'break-all', userSelect: 'all' }, 'data-testid': 'bootstrap-command' }, boot.command),
        h('div', { className: 'as-muted', style: { marginTop: '6px' } }, t.bootstrapExpires(boot.expires_at)),
        copyStatus === 'manual' ? h('div', { role: 'status', 'data-testid': 'bootstrap-copy-hint' }, t.copyManually) : null,
        h('div', { className: 'as-actions', style: { marginTop: '8px' } },
          h(Button, { label: copyStatus === 'copied' ? t.copied : t.copyCommand, small: true, variant: 'primary', onClick: copyCmd, testId: 'bootstrap-copy' }),
          h(Button, { label: t.refreshNow, small: true, onClick: () => onDone(), testId: 'bootstrap-refresh' }))) : null,
      pending ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'registering' }, mode === 'bash' ? t.generating : t.registering) : null,
      h('div', { className: 'as-actions' }, h(Button, { label: mode === 'bash' ? t.generateCommand : t.register, variant: 'primary', submit: true, disabled: mode === 'bash' ? !readyBash : !readySsh, testId: mode === 'bash' ? 'host-bootstrap-generate' : 'host-register' })));
  }

  const useHostSyncFeedback = createHostSyncFeedback({ React, call, Button });

  function HostRow({ t, host, workspaces, profiles, checks, run, busy, onDone, go, openHere }) {
    const [editing, setEditing] = useState(false);
    const [tags, setTags] = useState(host.tags.join(', '));
    const { callWithFeedback, feedback } = useHostSyncFeedback({ t, run, busy, onDone, hostName: id => id === host.host_id ? host.name : id });
    const mine = workspaces.filter(workspace => workspace.host_id === host.host_id).length;
    const key = name => `${name}:${host.host_id}`;
    const availability = hostAvailability(host);
    const failed = host.state === 'failed';
    const facts = [host.alias, host.hostname, host.platform, host.arch, host.node?.version ? `node ${host.node.version}` : null].filter(Boolean).join(' · ');
    const profile = profiles.find(item => item.profile_id === host.profile_id);
    const missing = host.profile_id ? (checks[host.profile_id]?.credentials ?? []).filter(entry => !entry.configured).length : 0;
    return h('div', { className: 'as-card', 'data-tone': failed ? 'bad' : undefined, 'data-testid': 'host', 'data-host': host.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, host.name), h(Badge, { state: availability, label: t.state[availability] ?? availability }),
        h('span', { className: 'as-sub as-grow', title: facts }, facts),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.refresh, small: true, disabled: busy !== null, onClick: () => run(key('refresh'), async () => { await callWithFeedback('host.refresh', { host_id: host.host_id }); await onDone(); }), testId: 'host-refresh' }),
          h(Menu, {
            label: t.moreActions, testId: 'host-menu', items: [{
              label: t.remove, danger: true, testId: 'host-remove', disabled: busy === key('remove'),
              onClick: () => { if (globalThis.confirm(t.confirmRemoveHost)) run(key('remove'), async () => { await call('host.remove', { host_id: host.host_id }); await onDone(); }); },
            }],
          }))),
      feedback,
      failed ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'host-failure' },
        h('div', null, t.explain[host.error_code] ?? t.explain.default),
        host.error_code ? h('div', { className: 'as-mono', style: { marginTop: '4px' }, 'data-testid': 'host-error-code' }, host.error_code) : null,
        h('div', { className: 'as-muted', style: { marginTop: '4px' } }, t.hostErrorNext))
        : h(React.Fragment, null,
          h('div', { className: 'as-chips' },
            ...(editing ? [
              h('div', { key: 'edit', className: 'as-actions', style: { flex: '1 1 260px' } },
                h(TextInput, { value: tags, onChange: setTags, testId: 'tags-input', placeholder: 'linux, gpu', autoFocus: true }),
                h(Button, { label: t.saveTags, variant: 'primary', small: true, testId: 'tags-save', onClick: () => run(key('tags'), async () => { await call('host.tags', { host_id: host.host_id, tags: parseTags(tags) }); setEditing(false); await onDone(); }) }),
                h(Button, { label: t.cancel, small: true, onClick: () => { setTags(host.tags.join(', ')); setEditing(false); } })),
            ] : [
              ...host.tags.map(tag => h('span', { key: tag, className: 'as-chip', 'data-testid': 'tag' }, tag)),
              host.tags.length === 0 ? h('span', { key: 'none', className: 'as-muted' }, t.noTags) : null,
              h(Button, { key: 'edit', label: t.editTags, small: true, variant: 'ghost', onClick: () => { setTags(host.tags.join(', ')); setEditing(true); }, testId: 'tags-edit' }),
            ])),
          missing > 0 ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'host-profile-warning' },
            h('div', null, t.profileNeeds(profile?.name ?? '', missing)),
            h('div', { className: 'as-actions', style: { marginTop: '6px' } }, h(Button, { label: t.setCredentials, small: true, onClick: () => go('profiles'), testId: 'host-set-credentials' }))) : null,
          h('div', { className: 'as-head' },
            h('span', { className: 'as-muted' }, `${t.workspaces}: ${mine}`),
            host.tools?.rg ? h('span', { className: 'as-muted' }, 'rg') : null,
            host.tools?.git ? h('span', { className: 'as-muted' }, 'git') : null,
            host.daemon_sha256 ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'host-daemon' }, t.daemonReady) : null,
            host.transport === 'daemon' ? h('span', { className: 'as-chip', 'data-tone': host.daemon_online ? 'ok' : 'warn', 'data-testid': 'host-ws' }, host.daemon_online ? t.daemonOnline : t.daemonOffline) : null,
            host.docker_ready ? h('span', { className: 'as-chip', 'data-tone': host.docker_rootless ? 'ok' : 'warn', 'data-testid': 'host-docker' }, host.docker_rootless ? t.dockerRootless : t.dockerRootful) : null,
            host.state === 'ready' ? h(Button, { label: t.openHere, disabled: availability !== 'ready', small: true, variant: 'ghost', onClick: () => openHere(host.host_id), testId: 'host-open-directory' }) : null,
            h('span', { className: 'as-grow' }),
            h('label', { className: 'as-actions' }, h('span', { className: 'as-muted' }, t.profileOf),
              h('select', {
                className: 'as-input', value: host.profile_id ?? '', disabled: busy !== null, title: t.profilesApply, 'data-testid': 'host-profile',
                onChange: event => run(key('profile'), async () => { await callWithFeedback('host.profile', { host_id: host.host_id, profile_id: event.target.value || null }); await onDone(); }),
              },
              h('option', { value: '' }, t.noProfile), ...profiles.map(item => h('option', { key: item.profile_id, value: item.profile_id }, item.name)))))));
  }

  return function HostsTab({ t, data, run, busy, load, go, intent, consumeIntent, openHere }) {
    const [adding, setAdding] = useState(Boolean(intent?.register));
    useEffect(() => { if (intent) consumeIntent(); }, []);
    const open = h(Button, { label: t.registerHost, variant: 'primary', onClick: () => setAdding(true), testId: 'register-host-open' });
    const empty = data.loaded && data.hosts.length === 0;
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.hosts, count: data.hosts.length }, adding || empty ? null : open),
      adding ? h(RegisterHost, { t, profiles: data.profiles, run, busy, onDone: load, onClose: () => setAdding(false) }) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? (adding ? null : h(Empty, { text: t.noHosts }, open))
        : data.hosts.map(host => h(HostRow, { key: host.host_id, t, host, workspaces: data.workspaces, profiles: data.profiles, checks: data.checks, run, busy, onDone: load, go, openHere })));
  };
}
