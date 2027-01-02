// Workspaces tab components: workspace cards, direct session entry (#47), host directory picker, tag-based host ranking, and onboarding steps.
import { hostAvailability, tmLoadPlacementPrefs, createSandboxRebuildDrawer } from './hosts-tab.mjs';
import { createWorktreePruneBar, createWorktreeSettleDrawer, createWorktreeSpawnDrawer } from './worktree-ui.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createVerifierDrawer } from './verifier-ui.mjs';
import { createDirectoryPicker, createDockerImagePicker, createPickByTag, woDeriveRepoName, woValidateGitUrl } from './workspace-onboarding-helpers.mjs';
import { createProjectsPanel } from './projects-panel.mjs';
import { createFleetBroadcastPanel } from './fleet-broadcast-panel.mjs';
export { watchEditorGeneration } from './editor-warning.mjs';
export { installAgentCardBadges, formatAgentCardBadge } from './sidebar-agent-badge.mjs';
export { watchSidebarResize } from './sidebar-resize.mjs';
export { installModelSetup } from './model-setup.mjs';
export { installWorkspaceHeaderAction } from './workspace-header-action.mjs';
export { installRemoteToolNodes } from './remote-tool-nodes.mjs';
export { createSessionFolder, createSessionEnvironmentRow } from './session-folder.mjs';
export { createRunsTab, mergeAttachLogState, classifyRunBucket } from './runs-tab.mjs';
export { createEventStreamController, createApprovalNotifier } from './event-stream.mjs';
export { buildPaletteCommands, filterPaletteCommands, triggerCommandPalette } from './command-palette.mjs';
export { installSidebarWorkbench, openSidebarWorkbench, hasSidebarWorkbench, wbSetTerminalDemoted, WB_TAB_ID, WB_TAB_KIND } from './sidebar-workbench.mjs';
export { createEventRuntime, createStudioPaletteHandlers, installGlobalWidgets, openQuickModelSetup } from './event-widgets.mjs';

// The persistent Environment can remain ready while its runtime channel is suspended.
export const sessionReady = workspace => workspace?.state === 'ready' && workspace.connection?.state === 'connected' && Boolean(workspace.dsh_workspace_id);

const joinPath = (base, name) => base === '/' ? `/${name}` : `${base}/${name}`;
// Match validateWorkspaceCreate: collapse separators, never resolve dot segments or expand ~.
const canonicalRoot = value => value.replace(/\/{2,}/g, '/').replace(/\/$/, '') || (value.startsWith('/') ? '/' : '');
const directoryName = value => canonicalRoot(value).split('/').pop() || (value.startsWith('/') ? 'root' : '');
function rootIssue(t, root) {
  if (!root) return t.missingField(t.root);
  if (!root.startsWith('/') || /\/(?:\.|\.\.)(?:\/|$)/.test(root)) return t.rootRule;
  if (root.length > 4096 || /[\u0000-\u001f]/.test(root) || root !== root.trim()) return t.rootCharacters;
  return null;
}
const FOLDER = 'M1.5 4.5v7.5h13V6h-6L7 4.5z';

const humanKb = kb => {
  if (kb === null || kb === undefined) return null;
  for (const [size, unit] of [[1073741824, 'TB'], [1048576, 'GB'], [1024, 'MB']]) if (kb >= size) return `${(kb / size).toFixed(kb / size >= 10 ? 0 : 1)} ${unit}`;
  return `${kb} KB`;
};

export function createWorkspacesTab({ React, useFormOpener, call, Badge, Button, Field, TextInput, Problem, Menu, Icon, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const FallbackEmpty = Empty ?? (({ text }) => h('div', { className: 'as-empty' }, text));
  const ProjectsPanel = createProjectsPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty: FallbackEmpty, SectionHead });
  const FleetBroadcastPanel = createFleetBroadcastPanel({ React, call, Badge, Button, Problem, Empty: FallbackEmpty });
  const WorktreeSettleDrawer = createWorktreeSettleDrawer({ React, call, Button, Problem });
  const WorktreePruneBar = createWorktreePruneBar({ React, call, Button, Problem });
  const WorktreeSpawnDrawer = createWorktreeSpawnDrawer({ React, call, Button, Problem });
  const PreviewDrawer = createPreviewDrawer({ React, call, Button, Problem });
  const VerifierDrawer = createVerifierDrawer({ React, call, Button, Problem });
  const SandboxRebuildDrawer = createSandboxRebuildDrawer({ React, call, Button, Problem });
  const DirectoryPicker = createDirectoryPicker({ React, call, Button, Problem, Icon, FOLDER, joinPath });
  const DockerImagePicker = createDockerImagePicker({ React, call, Button });
  const PickByTag = createPickByTag({ React, call, Button, Problem, hostAvailability, humanKb });

  function WorkspaceRow({ t, workspace, hostName, run, busy, onDone, openSession, onboarding }) {
    const [settleOpen, setSettleOpen] = useState(false);
    const [spawnOpen, setSpawnOpen] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [verifierOpen, setVerifierOpen] = useState(false);
    const [sandboxOpsOpen, setSandboxOpsOpen] = useState(false);
    const envState = workspace.state ?? 'ready';
    const isEnvReady = envState === 'ready';
    const code = workspace.error_code ?? (isEnvReady ? workspace.connection?.code : undefined);
    const destroyed = code === 'container-destroyed-externally';
    const state = !isEnvReady ? envState : destroyed ? 'suspended' : (workspace.connection?.state ?? 'disconnected');
    const connected = isEnvReady && state === 'connected';
    const key = name => `${name}:${workspace.workspace_id}`;
    const hint = t.hint[code] ?? (state === 'suspended' ? t.hint.suspended : null);
    const why = connected || t.hint[code] ? undefined : (t.explain[code] ?? t.errors[code]);
    const showFailClosed = !isEnvReady && (envState === 'failed' || envState === 'unknown');
    const reconnect = {
      label: t.reconnect, testId: 'workspace-reconnect', disabled: busy === key('reconnect') || state === 'connecting',
      onClick: () => run(key('reconnect'), async () => { await call('workspace.reconnect', { workspace_id: workspace.workspace_id }); await onDone(); }),
    };
    const remove = {
      label: t.remove, danger: true, testId: 'workspace-remove', disabled: busy === key('remove'),
      onClick: () => { if (globalThis.confirm(t.confirmRemoveWorkspace(workspace.name, where))) run(key('remove'), async () => { await call('workspace.remove', { workspace_id: workspace.workspace_id }); await onDone(); }); },
    };
    const forceRemove = workspace.worktree ? {
      label: t.worktreeForceRemove ?? 'Force remove (discard worktree)', danger: true, testId: 'workspace-force-remove', disabled: busy === key('remove'),
      onClick: () => { if (globalThis.confirm(t.confirmRemoveWorkspace(workspace.name, where))) run(key('remove'), async () => { await call('workspace.remove', { workspace_id: workspace.workspace_id, force: true }); await onDone(); }); },
    } : null;
    const canManageSandbox = workspace.kind === 'sandbox' && isEnvReady && !destroyed && code !== 'unsafe-sandbox-root' && Boolean(workspace.container_id);
    const sandboxRestart = canManageSandbox ? {
      label: `↻ ${t.sandboxRestartBtn ?? 'Restart container'}`, testId: 'workspace-sandbox-restart', disabled: busy === key('sb-restart'),
      onClick: () => run(key('sb-restart'), async () => { await call('workspace.sandbox.restart', { workspace_id: workspace.workspace_id }); await onDone(); }),
    } : null;
    const sandboxRebuild = canManageSandbox ? {
      label: `${t.sandboxRebuildMenu ?? 'Container lifecycle / Rebuild…'}`, testId: 'workspace-sandbox-ops',
      onClick: () => setSandboxOpsOpen(v => !v),
    } : null;
    const where = `${hostName ?? workspace.host_id}:${workspace.remote_root}`;
    const canOpenDirect = Boolean(openSession && isEnvReady && workspace.dsh_workspace_id);
    const menuItems = [
      ...(connected ? [reconnect] : []),
      ...(sandboxRestart ? [sandboxRestart] : []),
      ...(sandboxRebuild ? [sandboxRebuild] : []),
      remove,
      ...(forceRemove ? [forceRemove] : []),
    ];
    return h('div', { className: 'as-card', 'data-tone': (state === 'suspended' || state === 'failed') ? 'bad' : state === 'unknown' ? 'warn' : undefined, 'data-testid': 'workspace', 'data-workspace': workspace.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, workspace.name), h(Badge, { state, label: `${t.state[state] ?? state}${code ? ` (${code})` : ''}` }),
        h('span', { className: 'as-chip', title: workspace.kind === 'sandbox' ? t.sandboxModeHelp : t.hostModeHelp, 'data-testid': 'workspace-mode', 'data-tone': workspace.kind === 'sandbox' ? 'ok' : undefined }, workspace.kind === 'sandbox' ? t.sandboxMode : t.hostMode),
        workspace.worktree?.branch ? h('span', { className: 'as-chip as-mono', title: workspace.worktree.parent_repo_root ?? '', 'data-testid': 'workspace-worktree-branch' }, `⎇ ${workspace.worktree.branch}`) : null,
        workspace.container_id ? h('span', { className: 'as-chip as-mono', title: workspace.container_id, 'data-testid': 'workspace-container-id' }, t.containerIdLabel ? t.containerIdLabel(workspace.container_id) : workspace.container_id.slice(0, 12)) : null,
        h('span', { className: 'as-sub as-grow', title: where }, where),
        h('div', { className: 'as-actions' },
          connected ? h(Button, {
            label: `${t.worktreeSpawn ?? 'New worktree'}`, small: true, pressed: spawnOpen,
            onClick: () => setSpawnOpen(v => !v), testId: 'workspace-worktree-spawn',
          }) : null,
          connected ? h(Button, {
            label: t.preview ?? 'Preview', small: true, pressed: previewOpen,
            onClick: () => setPreviewOpen(v => !v), testId: 'workspace-preview',
          }) : null,
          connected && workspace.kind === 'sandbox' ? h(Button, {
            label: t.verifyRo ?? 'Verify :ro', small: true, pressed: verifierOpen,
            onClick: () => setVerifierOpen(v => !v), testId: 'workspace-verify-ro',
          }) : null,
          workspace.worktree ? h(Button, {
            label: t.worktreeSettle ?? 'Settle', small: true, pressed: settleOpen,
            onClick: () => setSettleOpen(v => !v), testId: 'workspace-worktree-settle',
          }) : null,
          canOpenDirect ? h(Button, {
            label: t.openSession, variant: connected && !onboarding ? 'primary' : undefined, small: true,
            disabled: busy !== null || !sessionReady(workspace),
            ariaLabel: t.openSessionAria ? t.openSessionAria(workspace.name, where) : `${t.openSession} ${workspace.name} (${where})`,
            title: `${workspace.name} — ${where}`,
            onClick: () => run(key('open-session'), () => openSession(workspace)),
            testId: 'workspace-open-session',
          }) : null,
          isEnvReady && !connected && !destroyed && code !== 'unsafe-sandbox-root' ? h(Button, { label: reconnect.label, variant: 'primary', disabled: reconnect.disabled, onClick: reconnect.onClick, testId: reconnect.testId }) : null,
          h(Menu, { label: t.moreActions, testId: 'workspace-menu', items: menuItems }))),
      spawnOpen && connected ? h(WorktreeSpawnDrawer, { t, workspace, onDone, openSession, onClose: () => setSpawnOpen(false) }) : null,
      previewOpen && connected ? h(PreviewDrawer, { t, workspace, onClose: () => setPreviewOpen(false) }) : null,
      verifierOpen && connected && workspace.kind === 'sandbox' ? h(VerifierDrawer, { t, workspace, onClose: () => setVerifierOpen(false) }) : null,
      sandboxOpsOpen && canManageSandbox ? h(SandboxRebuildDrawer, { t, workspace, onDone, onClose: () => setSandboxOpsOpen(false) }) : null,
      settleOpen && workspace.worktree ? h(WorktreeSettleDrawer, { t, workspace, onDone, onClose: () => setSettleOpen(false) }) : null,
      (hint || why || showFailClosed) ? h('div', { className: 'as-note', 'data-tone': showFailClosed ? 'bad' : 'warn', 'data-testid': 'workspace-note' },
        why ? h('div', null, why) : null,
        hint ? h('div', { className: why ? 'as-muted' : undefined, style: why ? { marginTop: '4px' } : undefined }, hint) : null,
        showFailClosed && t.failClosedNote ? h('div', { className: 'as-muted', style: { marginTop: (why || hint) ? '4px' : undefined }, 'data-testid': 'workspace-fail-closed' }, t.failClosedNote) : null) : null);
  }

  function AddWorkspace({ t, hosts, profiles, workspaces, presetHost, draft, onDraft, run, busy, onDone, onClose, onOpened, go }) {
    const ready = hosts.filter(host => hostAvailability(host) === 'ready');
    const firstReady = ready[0]?.host_id ?? '';
    const prefs = tmLoadPlacementPrefs();
    const [form, setForm] = useState(() => {
      const host_id = presetHost ?? draft?.host_id ?? firstReady;
      const initHost = hosts.find(host => host.host_id === host_id);
      const defaultKind = prefs.defaultSandbox && initHost?.docker_ready ? 'sandbox' : 'host';
      if (!draft) return { host_id, root: '', name: '', kind: defaultKind, image: '', browsedRoot: false };
      // Opening a different host explicitly must never carry the previous host's path across.
      const generation = hosts.find(host => host.host_id === host_id)?.generation;
      if (host_id !== draft.host_id || (draft.browsedRoot && draft.browsedGeneration !== generation)) {
        return { ...draft, host_id, root: '', name: draft.customName ? draft.name : '', browsedRoot: false };
      }
      return draft;
    });
    // Save only input values, not pending requests, picker results or the host's profile defaults.
    useEffect(() => { onDraft?.(form); }, [form, onDraft]);
    const [picker, setPicker] = useState(null);
    const browseSeq = useRef(0);
    const [manualChoice, setManualChoice] = useState(0);
    const set = key => value => setForm(current => ({ ...current, [key]: value }));
    const hostId = form.host_id;
    const selectedHost = hosts.find(host => host.host_id === hostId);
    const hostReady = ready.includes(selectedHost);
    const hostGeneration = selectedHost?.generation ?? null;
    const sandbox = form.kind === 'sandbox';
    const missingDocker = sandbox && hostReady && !selectedHost.docker_ready;
    const rootfulDocker = sandbox && hostReady && selectedHost.docker_ready && selectedHost.docker_rootless === false;
    // Unmount an obsolete tag lookup on a manual choice or a change to its eligible hosts/tags;
    // don't invalidate it for ordinary resource polls or for its own successful choice.
    const eligibleTags = ready.filter(host => !sandbox || host.docker_ready)
      .map(host => JSON.stringify([host.host_id, [...host.tags].sort()])).sort();
    const pickKey = JSON.stringify([manualChoice, form.kind, eligibleTags]);
    const pending = busy === 'open';
    const profile = profiles?.find(item => item.profile_id === selectedHost?.profile_id);
    const image = profile?.content?.sandbox_spec?.image;
    const defaultImage = typeof image === 'string' ? image.trim() : '';
    const missingImage = sandbox && !defaultImage && !form.image.trim();
    const cloneMode = form.sourceMode === 'clone';
    const cloneUrl = (form.cloneUrl ?? '').trim();
    const cloneUrlErr = cloneMode ? woValidateGitUrl(cloneUrl) : null;
    const cloneParent = canonicalRoot(form.cloneParent ?? '');
    const cloneParentErr = cloneMode && cloneParent ? rootIssue(t, cloneParent) : null;
    const staleRoot = !cloneMode && form.browsedRoot && form.browsedGeneration !== selectedHost?.generation;
    const root = canonicalRoot(form.root);
    const invalidPath = cloneMode ? null : rootIssue(t, root);
    const duplicate = !cloneMode && !invalidPath && !form.worktree && workspaces.some(ws => ws.host_id === hostId && ws.remote_root && canonicalRoot(ws.remote_root) === root);
    const pathProblem = cloneMode ? (cloneUrlErr === 'invalid' ? (t.cloneUrlInvalid ?? 'Enter a valid https://, http://, ssh://, or git@host:org/repo URL.') : cloneParentErr) : (invalidPath || (duplicate ? t.errors['workspace-already-exists'] : null));
    const name = form.name.trim();
    const badName = name.length > 100 || /[\u0000-\u001f]/.test(form.name);
    const missing = cloneMode
      ? (!cloneUrl ? t.missingField(t.cloneUrlLabel ?? 'Git Repository URL') : !name ? t.missingField(t.workspaceName) : null)
      : (staleRoot || !root ? t.missingField(t.root) : !name ? t.missingField(t.workspaceName) : null);
    const issue = !hostReady ? t.workspaceHostUnavailable(selectedHost?.name ?? hostId)
      : missingDocker ? t.workspaceSandboxUnavailable : missingImage ? t.sandboxImageHint
      : pathProblem || (badName ? t.errors['invalid-workspace-name'] : missing);
    const canOpen = !pending && hostReady && !missingDocker && !missingImage && !staleRoot && !pathProblem && !duplicate && !badName && name !== '' && (cloneMode ? !cloneUrlErr : invalidPath === null);
    // A form opened before the first host poll gets one default, never a rolling fallback.
    useEffect(() => {
      if (!hostId && firstReady) setForm(current => current.host_id ? current : { ...current, host_id: firstReady });
    }, [hostId, firstReady]);
    const closePicker = () => { ++browseSeq.current; setPicker(null); };
    useEffect(() => {
      setPicker(null);
      return () => { ++browseSeq.current; };
    }, [hostId, hostReady, hostGeneration]);
    // #29: A browsed directory belongs to one host generation, even across missing polls or tab changes.
    useEffect(() => {
      if (staleRoot) setForm(current => ({ ...current, root: '', name: current.customName ? current.name : '', browsedRoot: false }));
    }, [staleRoot]);
    const selectHost = id => {
      if (id === hostId) return;
      closePicker();
      setForm(current => ({ ...current, host_id: id, root: current.browsedRoot ? '' : current.root,
        name: current.browsedRoot && !current.customName ? '' : current.name, browsedRoot: false }));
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
    const changeRoot = (path, browsedRoot) => {
      setForm(current => ({ ...current, root: path, browsedRoot, browsedGeneration: selectedHost?.generation,
        name: current.customName ? current.name : directoryName(path) }));
      closePicker();
    };
    const open = () => {
      if (!canOpen) return;
      run('open', async () => {
        let targetRoot = root;
        if (cloneMode) {
          const cloned = await call('host.git.clone', {
            host_id: hostId, repo_url: cloneUrl, folder_name: name,
            ...(cloneParent ? { parent_dir: cloneParent } : {}),
            ...(form.cloneBranch?.trim() ? { branch: form.cloneBranch.trim() } : {}),
            ...(form.cloneShallow ? { shallow: true } : {}),
          });
          targetRoot = cloned.path;
        }
        const wtBranch = typeof form.worktreeBranch === 'string' ? form.worktreeBranch.trim() : '';
        const wtBase = typeof form.worktreeBase === 'string' ? form.worktreeBase.trim() : '';
        const created = await call('workspace.create', {
          host_id: hostId, root: targetRoot, name, kind: form.kind,
          ...(sandbox && form.image.trim() ? { image: form.image.trim() } : {}),
          ...(form.worktree ? { worktree: { ...(wtBranch ? { branch: wtBranch } : {}), ...(wtBase ? { base_ref: wtBase } : {}) } } : {}),
        });
        await onDone();
        onOpened(created?.workspace_id ?? null, form);
      });
    };
    return h('form', { className: 'as-card', 'data-testid': 'add-workspace', noValidate: true, onSubmit: event => { event.preventDefault(); open(); } },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.addWorkspace),
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.addWorkspace ?? 'Workspace source' },
          h(Button, { label: `${t.wsModeExisting ?? 'Existing folder'}`, small: true, pressed: !cloneMode, onClick: () => { closePicker(); set('sourceMode')('existing'); }, testId: 'ws-mode-existing' }),
          h(Button, { label: `⎇ ${t.wsModeClone ?? 'Clone Git URL'}`, small: true, pressed: cloneMode, onClick: () => { closePicker(); setForm(cur => ({ ...cur, sourceMode: 'clone', worktree: false })); }, testId: 'ws-mode-clone' })),
        h(Button, { label: t.cancel, variant: 'ghost', small: true, onClick: onClose, testId: 'add-workspace-close' })),
      ready.length === 0 ? h('div', { className: 'as-head' }, h('span', { className: 'as-muted' }, t.noReadyHost), h(Button, { label: t.goHosts, small: true, onClick: () => go('hosts'), testId: 'go-hosts' })) : null,
      !hostId ? null : h('div', { className: 'as-form as-workspace-form' },
        h(Field, { label: t.host }, h('select', { className: 'as-input', value: hostId, onChange: event => { setManualChoice(n => n + 1); selectHost(event.target.value); }, 'data-testid': 'workspace-host' },
          !hostReady ? h('option', { value: hostId, disabled: true }, selectedHost?.name ?? hostId) : null,
          ...ready.map(host => h('option', { key: host.host_id, value: host.host_id }, `${host.name}${host.tags.length ? ` · ${host.tags.join(', ')}` : ''}`)))),
        !hostReady ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'workspace-host-warning' }, t.workspaceHostUnavailable(selectedHost?.name ?? hostId)) : null,
        h(Field, { label: t.environmentKind }, h('select', { className: 'as-input', value: form.kind, onChange: event => set('kind')(event.target.value), 'data-testid': 'workspace-kind' },
          h('option', { value: 'host' }, t.kindHost),
          h('option', { value: 'sandbox', disabled: !hostReady || !selectedHost.docker_ready }, t.kindSandbox))),
        missingDocker ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'workspace-kind-warning' }, t.workspaceSandboxUnavailable) : null,
        rootfulDocker && t.sandboxRootfulWarn ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'workspace-rootful-warning' }, t.sandboxRootfulWarn) : null,
        sandbox ? h(Field, { label: defaultImage ? t.sandboxImage : t.sandboxImageRequired, wide: true, asDiv: true,
          help: defaultImage ? t.sandboxImageDefault(defaultImage) : t.sandboxImageHint, invalid: missingImage },
          h(TextInput, { value: form.image, onChange: set('image'), testId: 'workspace-image', placeholder: defaultImage || 'agent-studio-sandbox:local', required: !defaultImage }),
          h(DockerImagePicker, { t, hostId, dockerReady: Boolean(hostReady && selectedHost?.docker_ready), selectedImage: form.image || defaultImage, onSelect: set('image') })) : null,
        h(PickByTag, { key: pickKey, t, hosts: ready, selected: hostId, requireDocker: sandbox, autoPick: Boolean(prefs.autoBalance && !presetHost && !draft && manualChoice === 0), onUse: selectHost }),
        // #63: Do not wrap input + Browse button inside one <label>.
        !cloneMode ? h(Field, { label: t.requiredLabel(t.root), wide: true, asDiv: true, invalid: Boolean(root && pathProblem),
          help: root && pathProblem ? pathProblem : root !== form.root ? t.normalizedRoot(root) : null },
          h('div', { className: 'as-actions', style: { flexWrap: 'nowrap' } },
            h(TextInput, { value: form.root, required: true, onChange: value => changeRoot(value, false), testId: 'workspace-root', ariaLabel: t.root, placeholder: '/home/me/project', autoFocus: true }),
            h(Button, { label: t.browse, disabled: !hostReady, onClick: () => browse(invalidPath ? undefined : root), testId: 'workspace-browse' })))
          : h(React.Fragment, null,
              h(Field, { label: t.requiredLabel(t.cloneUrlLabel ?? 'Git Repository URL'), wide: true, invalid: Boolean(cloneUrl && cloneUrlErr === 'invalid'), help: cloneUrl && cloneUrlErr === 'invalid' ? pathProblem : null },
                h(TextInput, { value: form.cloneUrl ?? '', required: true, testId: 'workspace-clone-url', placeholder: 'https://github.com/org/repo.git', autoFocus: true,
                  onChange: val => setForm(cur => ({ ...cur, cloneUrl: val, name: cur.customName ? cur.name : woDeriveRepoName(val) })) })),
              h(Field, { label: t.cloneParentLabel ?? 'Parent directory (default: host $HOME)', wide: true, asDiv: true, invalid: Boolean(cloneParentErr), help: cloneParentErr },
                h('div', { className: 'as-actions', style: { flexWrap: 'nowrap' } },
                  h(TextInput, { value: form.cloneParent ?? '', onChange: set('cloneParent'), testId: 'workspace-clone-parent', placeholder: '/home/ubuntu' }),
                  h(Button, { label: t.browse, disabled: !hostReady, onClick: () => browse(cloneParentErr ? undefined : (cloneParent || undefined)), testId: 'workspace-clone-browse' }))),
              h(Field, { label: t.cloneBranchLabel ?? 'Branch (optional)' },
                h(TextInput, { value: form.cloneBranch ?? '', onChange: set('cloneBranch'), testId: 'workspace-clone-branch', placeholder: 'main' })),
              h('label', { className: 'as-muted', style: { display: 'flex', gap: '8px', alignItems: 'center', alignSelf: 'end', paddingBottom: '6px' } },
                h('input', { type: 'checkbox', checked: Boolean(form.cloneShallow), onChange: e => set('cloneShallow')(e.target.checked), 'data-testid': 'workspace-clone-shallow' }),
                t.cloneShallowLabel ?? 'Shallow clone (--depth 1)')),
        picker && hostReady ? h('div', { className: 'as-wide' }, h(DirectoryPicker, {
          t, hostId, picker, browse,
          use: p => (cloneMode ? (set('cloneParent')(p), closePicker()) : changeRoot(p, true)),
          close: closePicker,
        })) : null,
        h(Field, { label: t.requiredLabel(t.workspaceName), wide: true, invalid: badName, help: badName ? t.errors['invalid-workspace-name'] : null },
          h(TextInput, { value: form.name, required: true, onChange: value => setForm(current => ({ ...current, name: value, customName: true })), testId: 'workspace-name' })),
        !cloneMode ? h('label', { className: 'as-wide as-muted', style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          h('input', { type: 'checkbox', checked: Boolean(form.worktree), onChange: e => set('worktree')(e.target.checked), 'data-testid': 'workspace-worktree-toggle' }),
          t.worktreeToggle ?? 'Isolate in a task Git worktree') : null,
        !cloneMode && form.worktree ? h(Field, { label: t.worktreeBranch ?? 'Task branch (optional)' },
          h(TextInput, { value: form.worktreeBranch ?? '', onChange: set('worktreeBranch'), placeholder: 'task/my-feature', testId: 'workspace-worktree-branch-input' })) : null,
        !cloneMode && form.worktree ? h(Field, { label: t.worktreeBaseRef ?? 'Base ref (optional)' },
          h(TextInput, { value: form.worktreeBase ?? '', onChange: set('worktreeBase'), placeholder: 'HEAD', testId: 'workspace-worktree-base-input' })) : null),
      !hostId ? null : h('div', { className: 'as-actions' },
        h(Button, { label: pending ? (cloneMode ? (t.cloningOpening ?? 'Cloning & opening…') : t.opening) : (cloneMode ? (t.cloneAndOpen ?? 'Clone & open') : t.open), variant: 'primary', submit: true, disabled: !canOpen, title: issue, testId: 'workspace-open' }),
        missing ? h('span', { className: 'as-muted', role: 'status', 'data-testid': 'workspace-required' }, missing) : null));
  }

  function FirstSession({ t, workspaces, hostName, openSession, run, busy }) {
    // Pin the initial sole target. Polls must never replace it with another workspace.
    const [id, setId] = useState(() => workspaces.length === 1 ? workspaces[0].workspace_id : '');
    const target = workspaces.find(ws => ws.workspace_id === id);
    const ready = sessionReady(target);
    if (!openSession) return h('span', { className: 'as-muted' }, t.sidebarSession);
    return h('div', { className: 'as-actions', style: { maxWidth: '100%' } },
      h('select', { className: 'as-input', value: target ? id : '', 'data-testid': 'steps-workspace', 'aria-label': t.chooseSessionWorkspace,
        onChange: event => setId(event.target.value) },
        h('option', { value: '', disabled: true }, t.chooseSessionWorkspace),
        ...workspaces.map(ws => h('option', { key: ws.workspace_id, value: ws.workspace_id, disabled: !sessionReady(ws) },
          `${ws.name} — ${hostName(ws.host_id) ?? ws.host_id}:${ws.remote_root}`))),
      h(Button, { label: t.openSession, variant: 'primary', disabled: !ready || busy != null, testId: 'steps-session',
        onClick: () => { if (ready && busy == null) run(`open-session:${id}`, () => openSession(target)); } }),
      !ready ? h('span', { className: 'as-muted' }, target ? t.openSessionUnavailable : t.chooseSessionWorkspace) : null);
  }

  function Steps({ t, data, go, openForm, opener, hostName, openSession, run, busy, recent }) {
    const hostReady = data.hosts.some(host => hostAvailability(host) === 'ready');
    const current = !hostReady ? 1 : data.workspaces.length === 0 ? 2 : 3;
    const action = number => number !== current ? null
      : number === 1 ? (data.hosts.length === 0 ? h(Button, { label: t.registerHost, variant: 'primary', onClick: () => go('hosts', { register: true }), testId: 'steps-register' }) : h(Button, { label: t.goHosts, variant: 'primary', onClick: () => go('hosts'), testId: 'steps-hosts' }))
      : number === 2 ? h(Button, { label: t.openDirectory, variant: 'primary', buttonRef: opener, onClick: openForm, testId: 'steps-open' })
      : recent ?? h(FirstSession, { t, workspaces: data.workspaces, hostName, openSession, run, busy });
    return h('div', { className: 'as-card', 'data-testid': 'getting-started' },
      h('strong', null, t.gettingStarted),
      ...[[1, t.step1, t.step1Hint], [2, t.step2, t.step2Hint], [3, t.step3, t.step3Hint]].map(([number, title, hint]) =>
        h('div', { key: number, style: { display: 'flex', gap: '12px', alignItems: 'flex-start' }, 'data-step': String(number), 'aria-current': number === current ? 'step' : undefined, 'data-state': number < current ? 'done' : number === current ? 'current' : 'todo' },
          h('span', { className: 'as-step', 'aria-hidden': true }, number < current ? '✓' : String(number)),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, alignItems: 'flex-start' } },
            h('strong', null, number < current ? t.stepComplete(title) : title),
            number < current || (number === 3 && recent) ? null : h('span', { className: 'as-muted' }, hint), action(number)))),
      h('div', { className: 'as-actions', 'data-testid': 'steps-external' }, h('strong', null, t.externalOptional),
        h(Button, { label: t.setUpModels, small: true, onClick: () => go('profiles'), testId: 'steps-profiles' }),
        h('span', { className: 'as-muted' }, t.externalIntro)));
  }

  return function WorkspacesTab({ t, data, hostName, run, busy, load, go, intent, consumeIntent, openSession, hasSessions, workspaceDraft, setWorkspaceDraft }) {
    const [newForm, setAdding] = useState(Boolean(intent?.openDirectory) && !workspaceDraft);
    const adding = newForm || Boolean(workspaceDraft);
    const [preset, setPreset] = useState(intent?.host_id);
    const closeForm = () => { setAdding(false); setPreset(undefined); setWorkspaceDraft?.(null); };
    const [opened, setOpened] = useState(null);
    const finishOpen = (id, submitted) => {
      setOpened(id);
      setAdding(false);
      setPreset(undefined);
      // #138: tab remounts reuse the same draft object; every edit replaces it.
      setWorkspaceDraft?.(current => current === submitted ? null : current);
    };
    const [hostFilter, setHostFilter] = useState('');
    const [query, setQuery] = useState('');
    const [subView, setSubView] = useState(intent?.view === 'projects' || intent?.view === 'broadcast' ? intent.view : 'workspaces');
    useEffect(() => {
      if (!intent) return;
      if (intent.view === 'projects' || intent.view === 'workspaces' || intent.view === 'broadcast') setSubView(intent.view);
      if (intent.clearFilters) { setSubView('workspaces'); setHostFilter(''); setQuery(''); }
      if (intent.openDirectory) {
        setSubView('workspaces');
        if (intent.host_id !== undefined) setPreset(intent.host_id);
        if (!workspaceDraft) setAdding(true);
      }
      consumeIntent?.();
    }, [intent]);
    const empty = data.loaded && data.workspaces.length === 0;
    const needle = query.trim().toLowerCase();
    const withWorkspaces = data.hosts.filter(host => data.workspaces.some(workspace => workspace.host_id === host.host_id));
    const filterHosts = withWorkspaces.length > 1, filterText = data.workspaces.length > 8;
    const activeHostFilter = filterHosts && withWorkspaces.some(host => host.host_id === hostFilter) ? hostFilter : '';
    const shown = data.workspaces.filter(workspace => (!activeHostFilter || workspace.host_id === activeHostFilter) && (!needle || `${workspace.name} ${workspace.remote_root}`.toLowerCase().includes(needle)));
    const opener = useFormOpener?.(adding);
    const open = h(Button, { buttonRef: opener, label: t.openDirectory, variant: 'primary', onClick: () => setAdding(true), testId: 'add-workspace-open' });
    const reconcileBtn = !empty ? h(Button, {
      label: busy === 'reconcile' ? t.reconciling : t.reconcile, small: true, disabled: busy === 'reconcile', testId: 'workspace-reconcile', title: t.reconcileHint,
      onClick: () => run('reconcile', async () => { await call('workspace.reconcile', activeHostFilter ? { host_id: activeHostFilter } : {}); await load(); }),
    }) : null;
    const openedWs = opened && data.workspaces.find(w => w.workspace_id === opened);
    const showOpened = sessionReady(openedWs);
    useEffect(() => {
      if (opened && !showOpened) setOpened(null);
    }, [opened, showOpened]);
    const onboarding = data.loaded && !adding && (empty || !hasSessions);
    // The just-opened confirmation already starts a session in the right workspace.
    // Use it as step three, not a third call to action for the same directory.
    const inlineOpened = onboarding && showOpened && data.workspaces.length === 1 && data.hosts.some(host => hostAvailability(host) === 'ready');
    const notice = showOpened ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'opened-note', style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 'as-grow' }, t.opened(openedWs.name, Boolean(openSession))),
        openSession ? h(Button, {
          label: t.openSession, small: true, variant: 'primary', disabled: busy !== null,
          onClick: () => run(`open-session:${openedWs.workspace_id}`, () => openSession(openedWs)),
          testId: 'opened-open-session',
        }) : null,
        h(Button, { label: t.dismiss, small: true, variant: 'ghost', onClick: () => setOpened(null), testId: 'opened-dismiss' })) : null;
    const subSwitch = h('div', { className: 'as-seg', style: { marginBottom: '4px' } },
      h(Button, { label: `${t.wsSubWorkspaces ?? t.workspaces}`, small: true, pressed: subView === 'workspaces', onClick: () => setSubView('workspaces'), testId: 'ws-sub-workspaces' }),
      h(Button, { label: `${t.wsSubProjects ?? 'Projects & Budgets'}`, small: true, pressed: subView === 'projects', onClick: () => setSubView('projects'), testId: 'ws-sub-projects' }),
      h(Button, { label: `${t.wsSubBroadcast ?? 'Fleet Broadcast'}`, small: true, pressed: subView === 'broadcast', onClick: () => setSubView('broadcast'), testId: 'ws-sub-broadcast' }));
    if (subView === 'projects') {
      return h('div', { className: 'as-section' }, subSwitch, h(ProjectsPanel, { t, workspaces: data.workspaces ?? [], run, busy, onDataMutated: load }));
    }
    if (subView === 'broadcast') {
      return h('div', { className: 'as-section' }, subSwitch, h(FleetBroadcastPanel, { t, workspaces: data.workspaces ?? [], hostName, openSession, onRefreshWorkspaces: load }));
    }
    return h('div', { className: 'as-section' },
      subSwitch,
      h(SectionHead, { title: t.workspaces, count: data.workspaces.length }, reconcileBtn, adding || empty ? null : open),
      !inlineOpened ? notice : null,
      !adding && !empty && data.loaded ? h('div', { className: 'as-muted', 'data-testid': 'workspaces-hint' }, t.sidebarHint, ' ', t.reconcileHint) : null,
      adding ? h(AddWorkspace, { t, hosts: data.hosts, profiles: data.profiles, workspaces: data.workspaces, presetHost: preset, draft: workspaceDraft, onDraft: setWorkspaceDraft,
        run, busy, onDone: load, onClose: closeForm, onOpened: finishOpen, go }) : null,
      !adding && !empty && data.loaded && data.workspaces.some(w => Boolean(w.worktree))
        ? h(WorktreePruneBar, { t, hostId: activeHostFilter, onDone: load }) : null,
      (filterHosts || filterText) && !empty ? h('div', { className: 'as-actions', 'data-testid': 'workspace-filters' },
        filterHosts ? h('select', { className: 'as-input', value: activeHostFilter, onChange: event => setHostFilter(event.target.value), 'data-testid': 'workspace-host-filter', 'aria-label': t.host },
          h('option', { value: '' }, t.allHosts), ...withWorkspaces.map(host => h('option', { key: host.host_id, value: host.host_id }, host.name))) : null,
        filterText ? h('div', { style: { flex: '1 1 200px' } }, h(TextInput, { value: query, onChange: setQuery, testId: 'workspace-search', ariaLabel: t.searchWorkspaces, placeholder: t.searchWorkspaces })) : null) : null,
      onboarding ? h(Steps, { t, data, go, opener, hostName, openSession, run, busy, recent: inlineOpened ? notice : null, openForm: () => setAdding(true) }) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? null
        : shown.length === 0 ? h('div', { className: 'as-muted' }, t.noMatches)
        : shown.map(workspace => h(WorkspaceRow, { key: workspace.workspace_id, t, workspace, hostName: hostName(workspace.host_id), run, busy, onDone: load, openSession, onboarding })));
  };
}
