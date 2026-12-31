// Hosts tab components: host registration form (#28, #33, #38, #62), host inventory cards (#60, #63), tags, and profile binding.
import { createHostSyncFeedback } from './host-sync-feedback.mjs';
import { createTopologySection, tmLoadPlacementPrefs, tmSavePlacementPrefs } from './topology-map.mjs';
import { createHostDiagnoseDrawer } from './host-diagnose.mjs';
import { createHostTelemetryBar, createSandboxRebuildDrawer } from './fleet-ops-ui.mjs';
import { createOpsAuditPanel } from './ops-audit-panel.mjs';
export { createHostSyncFeedback, tmLoadPlacementPrefs, tmSavePlacementPrefs, createSandboxRebuildDrawer };
export { createFormControls } from './form-controls.mjs';
export { createMuseAssistantChrome, mhBuildScheduledItems, mhExtractAssistantIdentity } from './muse-assistant-hub.mjs';
export { createMuseAssistantDrawer } from './muse-assistant-drawer.mjs';
export { createMulticaSidebar } from './multica-sidebar.mjs';
export { createWorkHubTab } from './multica-work-hub.mjs';

// Registration can remain ready after a reverse connection drops; SSH has no such prerequisite.
// Any non-empty error_code (e.g. host-identity-changed) must surface as failed instead of green ready (#60).
export const hostAvailability = host => {
  if (host.state === 'failed' || host.error_code) return 'failed';
  if (host.state === 'ready' && host.transport === 'daemon' && host.daemon_online === false) return 'disconnected';
  return host.state;
};

const NAME_RULE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALIAS_RULE = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/;
const BOOTSTRAP_FIELDS = new Set(['name', 'alias', 'tags', 'profile_id', 'origin', 'allow_insecure', 'replace_host']);
let nextDraftSeq = 0;

function inspectOrigin(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { loopback: false, insecureNonLoopback: false };
  try {
    const u = new URL(trimmed);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    // Match bootstrap-script's isLoopbackHost; a DNS label like 127.example.test isn't a loopback IP.
    const loopback = h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
    return { loopback, insecureNonLoopback: u.protocol === 'http:' && !loopback };
  } catch {
    return { loopback: false, insecureNonLoopback: false };
  }
}

export function createHostsTab({ React, useFormOpener, call, parseTags, Badge, Button, Field, TextInput, Menu, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useRef = init => ({ current: init }) } = React;

  function RegisterHost({ t, hosts, workspaces = [], profiles = [], openHere, onDone, onClose, onRegisterSync, run, busy, draft, setDraft }) {
    const empty = {
      name: '', alias: '', tags: '', node: '', installRoot: '',
      claude: '', codex: '', agy: '', opencode: '',
      origin: globalThis.location?.origin ?? '', profile_id: '', allow_insecure: false, replace_host: false,
    };
    const initialDraft = { seq: 0, mode: 'bash', form: empty, boot: null, bootStale: false, copyStatus: 'idle' };
    const normalizeDraft = raw => ({
      ...initialDraft,
      ...(raw ?? {}),
      form: { ...empty, ...(raw?.form ?? {}) },
    });
    const [localState, setLocalState] = useState(initialDraft);
    const cur = normalizeDraft(draft ?? localState);
    const updateDraft = updater => {
      if (setDraft) setDraft(prev => updater(normalizeDraft(prev)));
      else setLocalState(prev => updater(normalizeDraft(prev)));
    };
    const { mode, form, boot, bootStale, copyStatus } = cur;
    const aliveRef = useRef(true);
    const localSeqRef = useRef(cur.seq);
    const localModeRef = useRef(mode);
    localSeqRef.current = cur.seq;
    localModeRef.current = mode;
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

    const name = form.name.trim(), alias = form.alias.trim();
    const nameBad = name !== '' && !NAME_RULE.test(name), aliasBad = alias !== '' && !ALIAS_RULE.test(alias);
    const pending = busy === 'register' || busy === 'bootstrap';

    const set = key => value => {
      const invalidatesBoot = BOOTSTRAP_FIELDS.has(key);
      const nextSeq = invalidatesBoot ? ++nextDraftSeq : null;
      if (nextSeq !== null) localSeqRef.current = nextSeq;
      updateDraft(prev => ({
        ...prev,
        ...(nextSeq !== null ? { seq: nextSeq } : {}),
        // Plaintext consent is scoped to the address shown; replace consent is scoped to the host name shown (#91, #173).
        form: { ...prev.form, [key]: value, ...(key === 'origin' ? { allow_insecure: false } : {}), ...(key === 'name' ? { replace_host: false } : {}) },
        ...(invalidatesBoot ? { boot: null, bootStale: Boolean(prev.boot) || prev.bootStale, copyStatus: 'idle' } : {}),
      }));
    };
    const switchMode = nextMode => {
      if (pending) return;
      const gen = ++nextDraftSeq;
      localSeqRef.current = gen;
      localModeRef.current = nextMode;
      updateDraft(prev => ({ ...prev, seq: gen, mode: nextMode, boot: null, bootStale: false, copyStatus: 'idle' }));
    };

    const originInfo = mode === 'bash' ? inspectOrigin(form.origin) : { loopback: false, insecureNonLoopback: false };
    const allowPlaintext = originInfo.insecureNonLoopback && form.allow_insecure === true;
    const existingHost = mode === 'bash' && name ? hosts.find(host => host.name === name) : undefined;
    const existingWorkspaces = existingHost ? workspaces.filter(ws => ws.host_id === existingHost.host_id).length : 0;
    const allowReplace = Boolean(existingHost) && form.replace_host === true;
    const missing = !name ? t.missingField(t.name) : mode === 'ssh' && !alias ? t.missingField(t.alias) : null;
    const valid = !pending && name !== '' && !nameBad && !aliasBad;
    const readySsh = valid && alias !== '';
    const readyBash = valid && (!originInfo.insecureNonLoopback || allowPlaintext) && (!existingHost || allowReplace);

    const submit = () => {
      if (mode === 'bash') {
        if (!readyBash) return;
        const gen = ++nextDraftSeq;
        localSeqRef.current = gen;
        updateDraft(prev => ({ ...prev, seq: gen }));
        run('bootstrap', async () => {
          const res = await call('host.bootstrap_token', {
            name,
            ...(alias ? { alias } : {}),
            tags: parseTags(form.tags),
            ...(form.profile_id ? { profile_id: form.profile_id } : {}),
            ...(form.origin.trim() ? { origin: form.origin.trim() } : {}),
            ...(allowPlaintext ? { allow_insecure: true } : {}),
            ...(allowReplace ? { replace_host: true } : {}),
          });
          const registration = { name, previousId: existingHost?.host_id, replaceHost: allowReplace };
          // #195: fence against draft-level seq & mode so stale slow bootstrap replies never clobber edits/SSH mode across tab switches.
          updateDraft(prev => (prev.seq !== gen || prev.mode !== 'bash')
            ? prev
            : { ...prev, registration, boot: res, bootStale: false, copyStatus: 'idle' });
        });
        return;
      }
      if (!readySsh) return;
      const gen = ++nextDraftSeq;
      localSeqRef.current = gen;
      localModeRef.current = 'ssh';
      updateDraft(prev => ({ ...prev, seq: gen }));
      run('register', async () => {
        const executables = {
          ...(form.claude.trim() ? { claude: form.claude.trim() } : {}),
          ...(form.codex.trim() ? { codex: form.codex.trim() } : {}),
          ...(form.agy.trim() ? { agy: form.agy.trim() } : {}),
          ...(form.opencode.trim() ? { opencode: form.opencode.trim() } : {}),
        };
        const registered = await call('host.register', {
          name, alias, tags: parseTags(form.tags),
          ...(form.profile_id ? { profile_id: form.profile_id } : {}),
          ...(form.node.trim() ? { node: form.node.trim() } : {}),
          ...(form.installRoot.trim() ? { install_root: form.installRoot.trim() } : {}),
          ...(Object.keys(executables).length > 0 ? { executables } : {}),
        });
        if (registered?.host_sync) onRegisterSync?.(registered.host_sync);
        await onDone();
        updateDraft(prev => (prev.seq !== gen || prev.mode !== 'ssh'
          ? prev
          : { ...initialDraft, seq: ++nextDraftSeq, adding: false }));
        if (aliveRef.current && localSeqRef.current === gen && localModeRef.current === 'ssh') onClose();
      });
    };

    const deadline = new Date(boot?.expires_at).getTime();
    const [expiredAt, markExpired] = useState(null);
    const expired = Boolean(boot) && (expiredAt === deadline || !(deadline > Date.now()));
    useEffect(() => {
      if (!Number.isFinite(deadline) || expired) return;
      const timer = setTimeout(() => markExpired(deadline), Math.max(0, deadline - Date.now()));
      timer?.unref?.();
      return () => clearTimeout(timer);
    }, [deadline, expired]);

    const copyCmd = async () => {
      // Background tabs can delay the expiry timer. Recheck at the point of use.
      if (!boot?.command || expired || !(deadline > Date.now())) return;
      const gen = cur.seq;
      const clipboard = globalThis.navigator?.clipboard;
      if (typeof clipboard?.writeText !== 'function') { updateDraft(prev => (prev.seq === gen && prev.mode === 'bash' ? { ...prev, copyStatus: 'manual' } : prev)); return; }
      try {
        await clipboard.writeText(boot.command);
        updateDraft(prev => (prev.seq === gen && prev.mode === 'bash' ? { ...prev, copyStatus: 'copied' } : prev));
      } catch {
        updateDraft(prev => (prev.seq === gen && prev.mode === 'bash' ? { ...prev, copyStatus: 'manual' } : prev));
      }
    };

    // #137/#173: another tab can issue a command with the same name. Match the exact registration_id receipt (and reject previous host ID unless replaceHost was confirmed).
    const connected = mode === 'bash' && boot?.registration_id && cur.registration?.name === name && hosts.find(host =>
      host.registration_id === boot.registration_id && host.name === name && (cur.registration.replaceHost || host.host_id !== cur.registration.previousId) &&
      host.transport === 'daemon' && host.daemon_online === true && hostAvailability(host) === 'ready');
    if (connected) {
      const finish = () => { updateDraft(() => initialDraft); onClose(); };
      return h('div', { className: 'as-note as-actions', 'data-tone': 'ok', role: 'status', 'data-testid': 'register-connected' },
        h('span', { className: 'as-grow' }, t.hostConnected(connected.name)),
        h(Button, { label: t.openHere, variant: 'primary', testId: 'register-open-directory', onClick: () => { finish(); openHere(connected.host_id); } }),
        h(Button, { label: t.dismiss, variant: 'ghost', small: true, onClick: finish, testId: 'register-host-close' }));
    }
    return h('form', { className: 'as-card', 'data-testid': 'register-host', noValidate: true, onSubmit: event => { event.preventDefault(); submit(); } },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.registerHost),
        h(Button, { label: t.modeBash, small: true, disabled: pending, pressed: mode === 'bash', onClick: () => switchMode('bash'), testId: 'register-mode-bash' }),
        h(Button, { label: t.modeSsh, small: true, disabled: pending, pressed: mode === 'ssh', onClick: () => switchMode('ssh'), testId: 'register-mode-ssh' }),
        h(Button, { label: t.cancel, variant: 'ghost', small: true, onClick: onClose, testId: 'register-host-close' })),
      h('div', { className: 'as-muted' }, mode === 'bash' ? t.bootstrapHint : t.registerHint),
      h('fieldset', { disabled: pending, style: { border: 0, padding: 0, margin: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { className: 'as-form' },
          h(Field, { label: t.requiredLabel(t.name), help: nameBad ? t.errors['invalid-host-name'] : t.nameRule, invalid: nameBad }, h(TextInput, { required: true, value: form.name, onChange: set('name'), testId: 'host-name', placeholder: 'build-server', autoFocus: true })),
          h(Field, { label: mode === 'bash' ? t.bootstrapAliasOptional : t.requiredLabel(t.alias), help: aliasBad ? t.errors['invalid-ssh-alias'] : mode === 'bash' ? t.bootstrapAliasHelp : t.aliasHelp, invalid: aliasBad }, h(TextInput, { required: mode === 'ssh', value: form.alias, onChange: set('alias'), testId: 'host-alias', placeholder: mode === 'bash' ? 'user@host.example' : 'my-server' })),
          h(Field, { label: t.tags, help: t.tagsHelp }, h(TextInput, { value: form.tags, onChange: set('tags'), testId: 'host-tags', placeholder: 'linux, gpu' })),
          h(Field, { label: t.profileOf, help: t.profileOptional }, h('select', { className: 'as-input', value: form.profile_id, onChange: event => set('profile_id')(event.target.value), 'data-testid': mode === 'bash' ? 'bootstrap-profile' : 'ssh-profile', 'aria-label': t.profileOf },
            h('option', { value: '' }, t.noProfile), ...profiles.map(item => h('option', { key: item.profile_id, value: item.profile_id }, item.name)))),
          mode === 'bash' ? h(Field, { label: t.bootstrapOrigin, wide: true }, h(TextInput, { value: form.origin, onChange: set('origin'), testId: 'bootstrap-origin', placeholder: 'https://dsh.example.com' })) : null),
        existingHost && t.bootstrapReplaceWarn ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'bootstrap-replace-warning' },
          h('div', null, t.bootstrapReplaceWarn(existingHost.name, existingHost.host_id, existingHost.identity ? existingHost.identity.slice(0, 12) : '—', existingWorkspaces)),
          h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '6px' } },
            h('input', { type: 'checkbox', checked: Boolean(form.replace_host), onChange: event => set('replace_host')(event.target.checked), 'data-testid': 'bootstrap-replace-host' }),
            t.bootstrapReplaceHost(existingHost.name))) : null,
        originInfo.loopback && t.bootstrapLoopbackWarn ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'bootstrap-loopback-warning' }, t.bootstrapLoopbackWarn) : null,
        originInfo.insecureNonLoopback && t.bootstrapInsecureWarn ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'bootstrap-insecure-warning' },
          h('div', null, t.bootstrapInsecureWarn),
          h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '6px' } },
            h('input', { type: 'checkbox', checked: Boolean(form.allow_insecure), onChange: event => set('allow_insecure')(event.target.checked), 'data-testid': 'bootstrap-allow-insecure' }),
            t.bootstrapAllowInsecure)) : null,
        mode === 'ssh' ? h('details', null, h('summary', { className: 'as-muted', style: { cursor: 'pointer' } }, t.advanced),
          h('div', { className: 'as-form', style: { marginTop: '10px' } },
            h(Field, { label: t.nodePath }, h(TextInput, { value: form.node, onChange: set('node'), placeholder: '/usr/bin/node' })),
            h(Field, { label: t.installRoot }, h(TextInput, { value: form.installRoot, onChange: set('installRoot'), placeholder: '$HOME/.agent-studio/helper' })),
            h(Field, { label: t.claudePath }, h(TextInput, { value: form.claude, onChange: set('claude'), testId: 'host-claude', placeholder: '/home/me/.local/bin/claude' })),
            h(Field, { label: t.codexPath }, h(TextInput, { value: form.codex, onChange: set('codex'), testId: 'host-codex', placeholder: '/home/me/.nvm/versions/node/v22/bin/codex' })),
            h(Field, { label: t.agyPath ?? 'Agy path (optional)' }, h(TextInput, { value: form.agy, onChange: set('agy'), testId: 'host-agy', placeholder: '/usr/local/bin/agy' })),
            h(Field, { label: t.opencodePath ?? 'OpenCode path (optional)' }, h(TextInput, { value: form.opencode, onChange: set('opencode'), testId: 'host-opencode', placeholder: '/usr/local/bin/opencode' })))) : null),
      missing ? h('span', { className: 'as-muted', role: 'status', 'data-testid': 'register-host-required' }, missing) : null,
      mode === 'bash' && bootStale && !boot && t.bootstrapChanged ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'bootstrap-stale-hint' }, t.bootstrapChanged) : null,
      mode === 'bash' && boot ? h('div', { className: 'as-note', 'data-tone': expired ? 'warn' : 'ok', 'data-testid': 'bootstrap-command-box' },
        expired ? h('div', { role: 'status', 'data-testid': 'bootstrap-expired' }, t.bootstrapExpired)
          : h('code', { className: 'as-mono', style: { display: 'block', maxHeight: '8em', overflowY: 'auto', wordBreak: 'break-all', userSelect: 'all' }, 'data-testid': 'bootstrap-command' }, boot.command),
        !expired ? h('div', { className: 'as-muted', style: { marginTop: '6px' } }, t.bootstrapExpires(`${new Date(deadline).toLocaleString()} ${t.bootstrapLocal}`), ' ', t.bootstrapVerify) : null,
        !expired && copyStatus === 'manual' ? h('div', { role: 'status', 'data-testid': 'bootstrap-copy-hint' }, t.copyManually) : null,
        h('div', { className: 'as-actions', style: { marginTop: '8px' } },
          h(Button, { label: !expired && copyStatus === 'copied' ? t.copied : t.copyCommand, disabled: expired || pending, small: true, variant: 'primary', onClick: copyCmd, testId: 'bootstrap-copy' }),
          h(Button, { label: t.refreshNow, small: true, onClick: () => onDone(), testId: 'bootstrap-refresh' }))) : null,
      pending ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'registering' }, mode === 'bash' ? t.generating : t.registering) : null,
      h('div', { className: 'as-actions' }, h(Button, { label: mode === 'bash' ? (boot ? t.bootstrapRegenerate : t.generateCommand) : t.register, variant: 'primary', submit: true, disabled: mode === 'bash' ? !readyBash : !readySsh, testId: mode === 'bash' ? 'host-bootstrap-generate' : 'host-register' })));
  }

  const useHostSyncFeedback = createHostSyncFeedback({ React, call, Button });
  const TopologySection = createTopologySection({ React, call, Button, hostAvailability });
  const HostDiagnoseDrawer = createHostDiagnoseDrawer({ React, call, Button });
  const HostTelemetryBar = createHostTelemetryBar({ React, Button });
  const OpsAuditPanel = createOpsAuditPanel({ React, call, Button });

  function HostRow({ t, host, workspaces, profiles, checks, telemetry, telemetryLoading, onRefreshTelemetry, run, busy, onDone, go, openHere, onQuickSetup }) {
    const [editing, setEditing] = useState(false);
    const [diagOpen, setDiagOpen] = useState(false);
    const [upgrading, setUpgrading] = useState(false);
    const [upgradeNote, setUpgradeNote] = useState(null);
    const [tags, setTags] = useState(host.tags.join(', '));
    const { callWithFeedback, feedback } = useHostSyncFeedback({ t, run, busy, onDone, hostName: id => id === host.host_id ? host.name : id });
    const mine = workspaces.filter(workspace => workspace.host_id === host.host_id).length;
    const key = name => `${name}:${host.host_id}`;
    const availability = hostAvailability(host);
    // #60: Any non-empty error_code surfaces alert/error guidance (even if state stayed ready on older records).
    const failed = host.state === 'failed' || Boolean(host.error_code);
    const persistenceLabel = t.persistence?.[host.persistence_mode];
    const facts = [host.alias, host.hostname, host.platform, host.arch, host.node?.version ? `node ${host.node.version}` : null].filter(Boolean).join(' · ');
    const profile = profiles.find(item => item.profile_id === host.profile_id);
    const missing = host.profile_id ? (checks[host.profile_id]?.credentials ?? []).filter(entry => !entry.configured).length : 0;
    const runDaemonUpgrade = async (force = false) => {
      if (upgrading) return;
      if (force && !globalThis.confirm(t.fleetConfirmDaemonUpgrade ? t.fleetConfirmDaemonUpgrade(host.name) : `Upgrade/restart daemon on ${host.name}?`)) return;
      setUpgrading(true);
      setUpgradeNote({ tone: 'warn', text: t.fleetDaemonUpgrading ?? 'Streaming verified binary & restarting host daemon…' });
      try {
        const res = await call('host.daemon.upgrade', { host_id: host.host_id, ...(force ? { force: true } : {}) });
        if (res?.already_up_to_date) {
          setUpgradeNote({ tone: 'ok', text: t.fleetDaemonAlreadyCurrent ?? 'Host daemon is already up to date.' });
        } else if (res?.reconnecting) {
          setUpgradeNote({ tone: 'warn', text: t.fleetDaemonReconnecting ?? 'Daemon restarted and is reconnecting…' });
        } else {
          const sha8 = (res?.sha256 ?? '').slice(0, 8);
          setUpgradeNote({ tone: 'ok', text: t.fleetDaemonUpgraded ? t.fleetDaemonUpgraded(sha8, res?.reconnect_ms ?? 0) : `Daemon upgraded (${sha8}) & reconnected.` });
        }
        await onDone();
        await onRefreshTelemetry?.();
      } catch (err) {
        setUpgradeNote({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        setUpgrading(false);
      }
    };
    const profileControl = h('div', { className: 'as-actions' },
      h('span', { className: 'as-muted' }, t.profileOf),
      h('select', {
        className: 'as-input', value: host.profile_id ?? '', disabled: busy !== null, title: t.profilesApply,
        'aria-label': t.profileOf, 'data-testid': 'host-profile',
        onChange: event => run(key('profile'), async () => { await callWithFeedback('host.profile', { host_id: host.host_id, profile_id: event.target.value || null }); await onDone(); }),
      },
      h('option', { value: '' }, t.noProfile), ...profiles.map(item => h('option', { key: item.profile_id, value: item.profile_id }, item.name))));
    const menuItems = [
      ...(availability === 'ready' ? [{
        label: `⬆ ${t.fleetDaemonUpgradeMenu ?? 'Upgrade / Restart daemon'}`, testId: 'host-upgrade-daemon-menu', disabled: upgrading || busy !== null,
        onClick: () => void runDaemonUpgrade(true),
      }] : []),
      {
        label: t.remove, danger: true, testId: 'host-remove', disabled: busy === key('remove'),
        onClick: () => { if (globalThis.confirm(t.confirmRemoveHost(host.name))) run(key('remove'), async () => { await call('host.remove', { host_id: host.host_id }); await onDone(); }); },
      },
    ];
    // B4: only offer offline retirement when the host daemon is genuinely offline (never for an online host with e.g. host-profile-sync-failed).
    if (mine > 0 && host.daemon_online === false && t.retireOfflineHost) {
      menuItems.push({
        label: t.retireOfflineHost, danger: true, testId: 'host-retire-offline', disabled: busy === key('retire'),
        onClick: () => { if (globalThis.confirm(t.confirmRetireOfflineHost(host.name, mine))) run(key('retire'), async () => { await call('host.remove', { host_id: host.host_id, retire_offline_host: true }); await onDone(); }); },
      });
    }
    return h('div', { className: 'as-card', 'data-tone': failed ? 'bad' : undefined, 'data-testid': 'host', 'data-host': host.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, host.name), h(Badge, { state: availability, label: t.state[availability] ?? availability }),
        persistenceLabel ? h('span', { className: 'as-chip as-persistence', title: host.persistence_mode, 'data-testid': 'host-persistence-label' }, persistenceLabel) : null,
        h('span', { className: 'as-sub as-grow', title: facts }, facts),
        h('div', { className: 'as-actions' },
          h(Button, { label: `🩺 ${t.hostDiagnoseBtn ?? 'Diagnose'}`, small: true, variant: 'ghost', pressed: diagOpen, disabled: host.state === 'registering', onClick: () => setDiagOpen(v => !v), testId: 'host-diagnose' }),
          h(Button, { label: t.refresh, small: true, disabled: busy !== null || host.state === 'registering', onClick: () => run(key('refresh'), async () => { await callWithFeedback('host.refresh', { host_id: host.host_id }); await onDone(); }), testId: 'host-refresh' }),
          h(Menu, { label: t.moreActions, testId: 'host-menu', items: menuItems }))),
      host.generation || host.persistence_mode ? h('details', { className: 'as-muted' }, h('summary', null, t.details),
        host.generation ? h('div', { className: 'as-mono', 'data-testid': 'host-generation' }, t.hostGeneration(host.generation)) : null,
        host.persistence_mode ? h('code', { 'data-testid': 'host-persistence' }, host.persistence_mode === 'systemd-user-linger' ? 'systemd+linger' : host.persistence_mode) : null) : null,
      feedback,
      failed ? h(React.Fragment, null,
        h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'host-failure' },
          h('div', null, t.explain[host.error_code] ?? t.errors?.[host.error_code] ?? t.explain.default),
          host.error_code ? h('div', { className: 'as-mono', style: { marginTop: '4px' }, 'data-testid': 'host-error-code' }, host.error_code) : null,
          h('div', { className: 'as-muted', style: { marginTop: '4px' } }, host.error_code === 'host-identity-changed' && t.hostIdentityRebootstrap ? t.hostIdentityRebootstrap : t.hostErrorNext)),
        // #60: Keep profile binding editable on failed hosts so operators can fix bad profiles before refreshing.
        profiles.length > 0 ? h('div', { className: 'as-head' }, h('span', { className: 'as-grow' }), profileControl) : null)
        : h(React.Fragment, null,
          h('div', { className: 'as-chips' },
            ...(editing ? [
              h('form', {
                key: 'edit', className: 'as-actions', style: { flex: '1 1 260px' },
                onSubmit: ev => {
                  ev.preventDefault();
                  if (busy !== null) return;
                  void run(key('tags'), async () => { await call('host.tags', { host_id: host.host_id, tags: parseTags(tags) }); setEditing(false); await onDone(); });
                },
                onKeyDown: ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); setTags(host.tags.join(', ')); setEditing(false); } },
              },
                h(TextInput, { value: tags, onChange: setTags, testId: 'tags-input', ariaLabel: t.tags, placeholder: 'linux, gpu', autoFocus: true }),
                h(Button, { label: t.saveTags, variant: 'primary', small: true, submit: true, disabled: busy !== null, testId: 'tags-save' }),
                h(Button, { label: t.cancel, small: true, testId: 'tags-cancel', onClick: () => { setTags(host.tags.join(', ')); setEditing(false); } })),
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
            ...['claude', 'codex', 'opencode', 'agy'].filter(k => Boolean(host.tools?.[k])).map(k => h('span', { key: k, className: 'as-chip as-mono' }, k)),
            host.tools?.rg ? h('span', { className: 'as-muted' }, 'rg') : null,
            host.tools?.git ? h('span', { className: 'as-muted' }, 'git') : null,
            host.daemon_sha256 ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'host-daemon' }, t.daemonReady) : null,
            host.transport === 'daemon' ? h('span', { className: 'as-chip', 'data-tone': host.daemon_online ? 'ok' : 'warn', 'data-testid': 'host-ws' }, host.daemon_online ? t.daemonOnline : t.daemonOffline) : null,
            host.docker_ready ? h('span', { className: 'as-chip', 'data-tone': host.docker_rootless ? 'ok' : 'warn', 'data-testid': 'host-docker' }, host.docker_rootless ? t.dockerRootless : t.dockerRootful) : null,
            host.state === 'ready' ? h(Button, { label: t.openHere, disabled: availability !== 'ready', small: true, variant: 'ghost', onClick: () => openHere(host.host_id), testId: 'host-open-directory' }) : null,
            !host.profile_id && onQuickSetup ? h(Button, { label: `⚡ ${t.hostQuickSetupBtn ?? 'Quick setup models'}`, small: true, variant: 'primary', onClick: () => onQuickSetup({ hostId: host.host_id }), testId: 'host-quick-setup' }) : null,
            h('span', { className: 'as-grow' }),
            profileControl),
          h(HostTelemetryBar, { t, host, telemetry, loading: telemetryLoading, upgrading, upgradeNote, onUpgrade: runDaemonUpgrade, onDismissUpgradeNote: () => setUpgradeNote(null) })),
      diagOpen ? h(HostDiagnoseDrawer, { t, host, onClose: () => setDiagOpen(false), onQuickSetup, go }) : null);
  }

  return function HostsTab({ t, data, run, busy, load, go, intent, consumeIntent, openHere, openSession, onQuickSetup, hostDraft, setHostDraft }) {
    const hasActiveDraft = Boolean(hostDraft?.boot || hostDraft?.adding);
    const [addingLocal, setAddingLocal] = useState(Boolean(intent?.register) || hasActiveDraft);
    const [viewMode, setViewMode] = useState('split');
    const [telemetryByHost, setTelemetryByHost] = useState({});
    const [telemetryLoading, setTelemetryLoading] = useState(false);
    const [telemetryErr, setTelemetryErr] = useState(null);
    const aliveRef = useRef(true);
    const adding = setHostDraft ? Boolean(hostDraft?.adding ?? addingLocal) : addingLocal;
    const setAdding = next => {
      setAddingLocal(next);
      if (setHostDraft) setHostDraft(prev => ({ ...(prev ?? {}), adding: next }));
    };
    const [regSync, setRegSync] = useState(null);
    const refreshTelemetry = async () => {
      if (!data.loaded || data.hosts.length === 0) return;
      setTelemetryLoading(true);
      setTelemetryErr(null);
      try {
        const res = await call('fleet.telemetry', {});
        if (aliveRef.current && res?.hosts) setTelemetryByHost(res.hosts);
      } catch (err) {
        if (aliveRef.current) setTelemetryErr(err?.message || String(err));
      }
      finally { if (aliveRef.current) setTelemetryLoading(false); }
    };
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
    useEffect(() => { if (data.loaded && data.hosts.length > 0) void refreshTelemetry(); }, [data.loaded, data.hosts.length]);
    useEffect(() => { if (intent) { if (intent.register) setAdding(true); consumeIntent?.(); } }, [intent]);
    const opener = useFormOpener?.(adding);
    const open = h(Button, { buttonRef: opener, label: t.registerHost, variant: 'primary', onClick: () => setAdding(true), testId: 'register-host-open' });
    const empty = data.loaded && data.hosts.length === 0;
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.hosts, count: data.hosts.length },
        data.hosts.length > 0 ? h(Button, {
          label: telemetryLoading ? '…' : `📊 ${t.fleetTelemetryRefreshBtn ?? 'Telemetry'}`,
          small: true, variant: 'ghost', disabled: telemetryLoading,
          onClick: () => void refreshTelemetry(), testId: 'fleet-telemetry-refresh',
        }) : null,
        adding || empty ? null : open),
      telemetryErr ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'fleet-telemetry-err', style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        h('span', { className: 'as-grow' }, telemetryErr),
        h(Button, { label: t.dismiss ?? 'Dismiss', small: true, variant: 'ghost', onClick: () => setTelemetryErr(null) })) : null,
      regSync && !regSync.all_synced ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'register-sync-note', style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 'as-grow' }, `${t.profileSync?.centralSaved ?? ''} (${(regSync.hosts ?? []).map(e => {
          const label = data.hosts.find(item => item.host_id === e.host_id)?.name || e.host_id;
          const status = t.profileSync?.status?.[e.status] ?? t.profileSync?.unreported ?? e.status;
          return `${label}: ${status}`;
        }).join(', ')})`),
        h(Button, { label: t.dismiss, small: true, variant: 'ghost', onClick: () => setRegSync(null), testId: 'register-sync-dismiss' })) : null,
      adding ? h(RegisterHost, { t, hosts: data.hosts, workspaces: data.workspaces, profiles: data.profiles, openHere, run, busy, onDone: load, onClose: () => setAdding(false), onRegisterSync: setRegSync, draft: hostDraft, setDraft: setHostDraft }) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? (adding ? null : h(Empty, { text: t.noHosts }, open))
        : h(React.Fragment, null,
          h(TopologySection, { t, data, telemetryByHost, viewMode, setViewMode, go, openHere, openSession }),
          ...(viewMode === 'map' ? [] : data.hosts.map(host => h(HostRow, {
            key: host.host_id, t, host, workspaces: data.workspaces, profiles: data.profiles, checks: data.checks,
            telemetry: telemetryByHost[host.host_id] ?? null, telemetryLoading, onRefreshTelemetry: refreshTelemetry,
            run, busy, onDone: load, go, openHere, onQuickSetup,
          })))),
      data.loaded ? h(OpsAuditPanel, { t }) : null);
  };
}
