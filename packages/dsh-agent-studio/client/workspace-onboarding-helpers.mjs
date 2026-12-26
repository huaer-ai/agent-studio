// Stage 8 Day-0 Onboarding Client Helpers: DirectoryPicker with inline `host.mkdir`,
// Local Docker Image Discovery chips (`host.docker.images`), and Git URL Clone helpers.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `wo` / `WO_` prefix.

const WO_SCP_GIT_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/@-]+$/;

export function woDeriveRepoName(rawUrl) {
  const cleaned = String(rawUrl ?? '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const tail = cleaned.split(/[/:]/).filter(Boolean).pop() ?? '';
  return tail.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

export function woValidateGitUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return 'empty';
  if (/\s/.test(s) || s.startsWith('-')) return 'invalid';
  if (WO_SCP_GIT_RE.test(s)) return null;
  try {
    const u = new URL(s);
    if (!['https:', 'http:', 'ssh:'].includes(u.protocol) || !u.hostname) return 'invalid';
    return null;
  } catch (err) {
    void err;
    return 'invalid';
  }
}

export function createDirectoryPicker({ React, call, Button, Problem, Icon, FOLDER, joinPath }) {
  const h = React.createElement;
  const { useState } = React;

  return function DirectoryPicker({ t, hostId, picker, browse, use, close }) {
    const [creating, setCreating] = useState(false);
    const [folderName, setFolderName] = useState('');
    const [filter, setFilter] = useState('');
    const [mkdirBusy, setMkdirBusy] = useState(false);
    const [mkdirErr, setMkdirErr] = useState(null);
    const entries = picker.entries ?? [];
    const filterQ = filter.trim().toLowerCase();
    const visibleEntries = filterQ ? entries.filter(n => n.toLowerCase().includes(filterQ)) : entries;
    const navTo = (targetPath, hidden) => { setFilter(''); return browse(targetPath, hidden); };

    const submitMkdir = async ev => {
      ev?.preventDefault?.();
      const clean = folderName.trim();
      if (!clean || mkdirBusy || !hostId || !picker.path) return;
      setMkdirBusy(true);
      setMkdirErr(null);
      try {
        const res = await call('host.mkdir', { host_id: hostId, path: picker.path, name: clean });
        setFolderName('');
        setCreating(false);
        await browse(res?.path || joinPath(picker.path, clean));
      } catch (err) {
        setMkdirErr(err);
      } finally {
        setMkdirBusy(false);
      }
    };

    return h('div', { className: 'as-card', style: { background: 'transparent' }, 'data-testid': 'directory-picker' },
      h('div', { className: 'as-head' },
        h('code', { className: 'as-mono as-grow', 'data-testid': 'picker-path' }, picker.path ?? '…'),
        hostId && picker.path ? h(Button, {
          label: `+ ${t.pickerNewFolderBtn ?? 'New folder'}`, small: true, variant: 'ghost',
          disabled: picker.loading || mkdirBusy,
          onClick: () => { setCreating(v => !v); setMkdirErr(null); },
          testId: 'picker-new-folder-btn',
        }) : null,
        h(Button, { label: `↑ ${t.up}`, small: true, disabled: picker.loading || !picker.parent, onClick: () => navTo(picker.parent), testId: 'picker-up' }),
        h(Button, { label: t.home, small: true, disabled: picker.loading, onClick: () => navTo(picker.home), testId: 'picker-home' })),
      creating ? h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' }, 'data-testid': 'picker-mkdir-form' },
        h('input', {
          className: 'as-input as-mono as-grow', value: folderName, disabled: mkdirBusy,
          placeholder: t.pickerNewFolderPlaceholder ?? 'my-project',
          onChange: e => setFolderName(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); void submitMkdir(); } else if (e.key === 'Escape') { setCreating(false); setMkdirErr(null); } },
          'data-testid': 'picker-new-folder-input',
        }),
        h(Button, { label: mkdirBusy ? (t.loading ?? '…') : (t.pickerCreateFolderBtn ?? 'Create'), small: true, variant: 'primary', disabled: mkdirBusy || !folderName.trim(), onClick: () => void submitMkdir(), testId: 'picker-new-folder-submit' }),
        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => { setCreating(false); setMkdirErr(null); } })) : null,
      mkdirErr ? h(Problem, { t, error: mkdirErr, testId: 'picker-mkdir-error', className: 'as-note' }) : null,
      h('div', { className: 'as-row', style: { gap: '8px', alignItems: 'center' } },
        h('label', { className: 'as-muted', style: { display: 'flex', gap: '6px', alignItems: 'center', flex: 'none' } },
          h('input', { type: 'checkbox', checked: picker.hidden, onChange: event => browse(picker.path, event.target.checked), 'data-testid': 'picker-hidden' }), t.showHidden),
        entries.length > 0 ? h('input', {
          className: 'as-input as-grow', type: 'search', value: filter,
          style: { padding: '3px 8px', fontSize: '12px' },
          placeholder: t.pickerFilterPlaceholder ?? 'Filter folders…',
          onChange: e => setFilter(e.target.value), 'data-testid': 'picker-filter',
        }) : null,
        filterQ ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px', flex: 'none' } }, `${visibleEntries.length}/${entries.length}`) : null),
      picker.error ? h(Problem, { t, error: picker.error, testId: 'picker-error', className: 'as-note' }) : null,
      h('div', { className: 'as-scroll', style: { maxHeight: '240px' } },
        picker.loading && entries.length === 0 ? h('div', { className: 'as-muted', style: { padding: '8px' } }, t.loading)
          : entries.length === 0 && !picker.error ? h('div', { className: 'as-muted', style: { padding: '8px' } }, t.noSubdirectories)
          : visibleEntries.length === 0 ? h('div', { className: 'as-muted', style: { padding: '8px' }, 'data-testid': 'picker-no-matches' }, t.noMatches ?? 'No matches.')
          : visibleEntries.map(name => h('button', {
            key: name, type: 'button', className: 'as-list-row as-menu-item', style: { width: '100%', borderRadius: 0 },
            'data-testid': 'dir-entry', 'data-name': name, disabled: picker.loading, onClick: () => navTo(joinPath(picker.path, name)),
          }, h('span', { style: { color: 'var(--as-accent)', display: 'inline-flex' } }, h(Icon, { d: FOLDER })), h('span', { className: 'as-name' }, `${name}/`)))),
      picker.truncated ? h('div', { className: 'as-muted' }, t.truncated) : null,
      h('div', { className: 'as-actions' },
        h(Button, { label: t.useDirectory, variant: 'primary', disabled: !picker.path || picker.loading, onClick: () => use(picker.path), testId: 'picker-use' }),
        h(Button, { label: t.close, onClick: close, testId: 'picker-close' })));
  };
}

export function createDockerImagePicker({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function DockerImagePicker({ t, hostId, dockerReady, selectedImage, onSelect }) {
    const [state, setState] = useState({ hostId: '', loaded: false, loading: false, pullingImage: '', images: [], prebuilt: [], error: null, notice: null });
    const [showOther, setShowOther] = useState(false);
    const seqRef = useRef(0);
    const hostIdRef = useRef(hostId);
    hostIdRef.current = hostId;

    const load = async targetId => {
      if (!targetId || !dockerReady) return;
      const seq = ++seqRef.current;
      setState(prev => ({ ...prev, hostId: targetId, loading: true, error: null, notice: null }));
      try {
        const res = await call('host.docker.images', { host_id: targetId });
        if (seqRef.current !== seq || hostIdRef.current !== targetId) return;
        setState(prev => ({
          ...prev,
          hostId: targetId,
          loaded: true,
          loading: false,
          images: Array.isArray(res?.images) ? res.images : [],
          prebuilt: Array.isArray(res?.prebuilt) ? res.prebuilt : [],
          error: res?.error ?? null,
        }));
      } catch (err) {
        if (seqRef.current !== seq || hostIdRef.current !== targetId) return;
        setState(prev => ({ ...prev, hostId: targetId, loaded: true, loading: false, images: [], error: err?.message || String(err) }));
      }
    };

    const pullImage = async imageRef => {
      const targetId = hostId;
      if (!targetId || !dockerReady || !imageRef || state.pullingImage) return;
      const seq = ++seqRef.current;
      setState(prev => ({ ...prev, pullingImage: imageRef, error: null, notice: null }));
      try {
        const res = await call('host.docker.pull', { host_id: targetId, image: imageRef });
        if (seqRef.current !== seq || hostIdRef.current !== targetId) return;
        setState(prev => ({
          ...prev,
          loaded: true,
          pullingImage: '',
          images: Array.isArray(res?.images) ? res.images : prev.images,
          prebuilt: Array.isArray(res?.prebuilt) ? res.prebuilt : prev.prebuilt,
          notice: t.dockerImagePulled ? t.dockerImagePulled(imageRef) : `Pulled ${imageRef}`,
        }));
        onSelect(imageRef);
      } catch (err) {
        if (seqRef.current !== seq || hostIdRef.current !== targetId) return;
        setState(prev => ({ ...prev, pullingImage: '', error: err?.message || err?.code || String(err) }));
      }
    };

    useEffect(() => {
      seqRef.current += 1;
      setState(prev => (prev.hostId === hostId ? prev : { hostId: '', loaded: false, loading: false, pullingImage: '', images: [], prebuilt: [], error: null, notice: null }));
    }, [hostId, dockerReady]);

    if (!hostId || !dockerReady) return null;
    const localSet = new Set(state.images.map(x => x.image));
    const missingPrebuilt = state.prebuilt.filter(p => p?.image && !localSet.has(p.image));
    const recommendedImgs = state.images.filter(x => x.recommended);
    const otherImgs = state.images.filter(x => !x.recommended);
    const displayedImgs = recommendedImgs.length > 0
      ? (showOther ? [...recommendedImgs, ...otherImgs.slice(0, 12)] : recommendedImgs)
      : state.images.slice(0, 8);

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' }, 'data-testid': 'docker-images-picker' },
      h('div', { className: 'as-row', style: { gap: '6px', fontSize: '11.5px' } },
        h(Button, {
          label: state.loading ? (t.dockerImagesDetecting ?? 'Detecting…') : `🐳 ${state.loaded ? (t.dockerImagesFound ? t.dockerImagesFound(state.images.length) : `Installed (${state.images.length})`) : (t.dockerImagesDetectBtn ?? 'Detect local images')}`,
          small: true, variant: 'ghost', disabled: state.loading || Boolean(state.pullingImage),
          onClick: () => void load(hostId), testId: 'docker-images-detect',
        }),
        state.error ? h('span', { className: 'as-muted', style: { color: 'var(--as-danger)' }, 'data-testid': 'docker-images-error' }, state.error) : null,
        state.notice ? h('span', { className: 'as-muted', style: { color: 'var(--as-ok)' }, 'data-testid': 'docker-images-notice' }, state.notice) : null,
        state.loaded && !state.loading && state.images.length === 0 && !state.error
          ? h('span', { className: 'as-muted' }, t.dockerImagesNone ?? 'No local images found.') : null),
      displayedImgs.length > 0 ? h('div', { className: 'as-chips' },
        ...displayedImgs.map(img => h(Button, {
          key: img.image,
          label: `${img.recommended ? '★ ' : ''}${img.image}${img.clis?.length ? ` [${img.clis.join('·')}]` : ''}${img.size ? ` (${img.size})` : ''}`,
          small: true,
          pressed: selectedImage?.trim() === img.image,
          variant: img.recommended ? undefined : 'ghost',
          onClick: () => onSelect(img.image),
          testId: `docker-image-chip-${img.image.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
        })),
        recommendedImgs.length > 0 && otherImgs.length > 0 ? h(Button, {
          label: showOther ? (t.dockerImagesHideOtherBtn ?? 'Hide other images') : (t.dockerImagesOtherBtn ? t.dockerImagesOtherBtn(otherImgs.length) : `Other local images (+${otherImgs.length})`),
          small: true, variant: 'ghost', onClick: () => setShowOther(v => !v), testId: 'docker-images-toggle-other',
        }) : null) : null,
      state.loaded && missingPrebuilt.length > 0 ? h('div', { className: 'as-chips', style: { marginTop: '2px' }, 'data-testid': 'docker-prebuilt-strip' },
        h('span', { className: 'as-muted', style: { fontSize: '11px' } }, t.dockerPrebuiltLabel ?? 'Prebuilt multi-arch (GHCR):'),
        ...missingPrebuilt.map(p => h(Button, {
          key: p.image,
          label: state.pullingImage === p.image
            ? (t.dockerImagePulling ?? 'Pulling…')
            : `⬇ ${t.dockerImagePullBtn ?? 'Pull'} ${p.image}${p.clis?.length ? ` [${p.clis.join('·')}]` : ''}`,
          small: true,
          variant: p.recommended ? 'primary' : 'ghost',
          disabled: Boolean(state.pullingImage) || state.loading,
          onClick: () => void pullImage(p.image),
          testId: `docker-image-pull-${p.image.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
        }))) : null);
  };
}

export function createPickByTag({ React, call, Button, Problem, hostAvailability, humanKb }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PickByTag({ t, hosts, selected, requireDocker = false, autoPick = false, onUse }) {
    const tags = [...new Set(hosts.filter(host => hostAvailability(host) === 'ready').flatMap(host => host.tags))].sort();
    const [choice, setChoice] = useState(null);
    const alive = useRef(true);
    const pick = async tag => {
      setChoice({ tag, loading: true });
      try {
        const result = await call('host.select', { tags: tag === '__all__' ? [] : [tag], ...(requireDocker ? { require_docker: true } : {}) });
        if (!alive.current) return;
        setChoice({ tag, result });
        if (result.chosen) onUse(result.chosen);
      } catch (error) { if (alive.current) setChoice({ tag, error }); }
    };
    useEffect(() => {
      alive.current = true;
      if (autoPick && hosts.length > 1) void pick('__all__');
      return () => { alive.current = false; };
    }, []);
    if (tags.length === 0 && hosts.length <= 1) return null;
    const facts = resources => [
      resources.cores !== null ? t.cores(resources.cores) : null,
      resources.load1 !== null ? t.loadOne(resources.load1) : null,
      humanKb(resources.memory_available_kb) ? t.memoryFree(humanKb(resources.memory_available_kb)) : null,
      humanKb(resources.disk_free_kb) ? t.diskFree(humanKb(resources.disk_free_kb)) : null,
    ].filter(Boolean).join(' · ');
    const result = choice?.result;
    return h('div', { className: 'as-wide', style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'pick-by-tag' },
      h('div', { className: 'as-head', title: t.pickHelp }, h('span', { className: 'as-muted' }, t.pickByTag),
        hosts.length > 1 ? h(Button, { label: `⚖️ ${t.autoBalanceBtn ?? 'Auto-pick best host'}`, small: true, pressed: choice?.tag === '__all__', disabled: choice?.loading === true, onClick: () => pick('__all__'), testId: 'workspace-auto-balance' }) : null,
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
  };
}
