// Wave X1-A / Y1: Orca-Grade Worktree & Race Shared Dependency Cache Configuration Panel.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `wc` / `WC_` prefix.

export function createWorktreeCachePanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function WorktreeCachePanel({ t, workspace }) {
    const zh = typeof t?.wbTabScripts === 'string' && /[\u4e00-\u9fff]/.test(t.wbTabScripts);
    const [paths, setPaths] = useState([]);
    const [strategy, setStrategy] = useState('reflink');
    const [presets, setPresets] = useState([]);
    const [inherited, setInherited] = useState(false);
    const [draftPath, setDraftPath] = useState('');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const reqSeqRef = useRef(0);

    useEffect(() => {
      if (!workspace?.workspace_id) return undefined;
      const seq = ++reqSeqRef.current;
      let cancelled = false;
      setLoading(true); setSaving(false); setError(null); setNotice(null);
      call('workspace.cache.get', { workspace_id: workspace.workspace_id })
        .then(res => {
          if (cancelled || seq !== reqSeqRef.current) return;
          setPaths(Array.isArray(res?.paths) ? res.paths : []);
          setStrategy(res?.strategy === 'symlink' ? 'symlink' : 'reflink');
          setPresets(Array.isArray(res?.presets) ? res.presets : []);
          setInherited(Boolean(res?.inherited));
        })
        .catch(err => { if (!cancelled && seq === reqSeqRef.current) setError(err); })
        .finally(() => { if (!cancelled && seq === reqSeqRef.current) setLoading(false); });
      return () => { cancelled = true; };
    }, [workspace?.workspace_id]);

    const persist = async (nextPaths, nextStrategy) => {
      if (saving || loading || !workspace?.workspace_id) return;
      const seq = ++reqSeqRef.current;
      setSaving(true); setError(null); setNotice(null);
      try {
        const res = await call('workspace.cache.set', {
          workspace_id: workspace.workspace_id,
          paths: nextPaths,
          strategy: nextStrategy,
        });
        if (seq !== reqSeqRef.current) return;
        setPaths(Array.isArray(res?.paths) ? res.paths : nextPaths);
        setStrategy(res?.strategy === 'symlink' ? 'symlink' : 'reflink');
        setInherited(false);
        setNotice(zh ? '已保存 Worktree 共享依赖缓存策略，新建 Worktree 与并行竞速时自动复用。' : 'Saved worktree shared cache policy for new worktrees & parallel races.');
      } catch (err) {
        if (seq === reqSeqRef.current) setError(err);
      } finally {
        if (seq === reqSeqRef.current) setSaving(false);
      }
    };

    const addDraft = ev => {
      ev?.preventDefault?.();
      if (loading || saving) return;
      const clean = draftPath.trim().replace(/^\/+|\/+$/g, '');
      if (!clean || paths.includes(clean)) return;
      setDraftPath('');
      void persist([...paths, clean], strategy);
    };

    const applyPreset = presetPaths => {
      if (loading || saving) return;
      const merged = [...new Set([...paths, ...presetPaths])];
      void persist(merged, strategy);
    };

    const isSandbox = workspace?.kind === 'sandbox';
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'worktree-cache-panel' },
      h('div', { className: 'as-muted', style: { fontSize: '12px' } },
        zh
          ? '新建 Worktree 或启动并行竞速时，自动从主目录复用指定依赖目录（也支持仓库根目录 `.agent-studio.json` 的 `shared_cache_paths`）。'
          : 'Automatically hydrate declared dependency directories from the parent repo when creating worktrees or parallel race candidates (also reads repo `.agent-studio.json`).'),
      error ? h(Problem, { t, error, testId: 'wc-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'wc-notice' }, notice) : null,
      inherited ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, zh ? '当前继承自主仓库配置；保存后将覆盖本工作区配置。' : 'Inherited from parent repo; saving overrides for this workspace.') : null,

      h('div', { className: 'as-row', style: { gap: '8px', alignItems: 'center' } },
        h('span', { style: { fontSize: '12px', fontWeight: 600 } }, zh ? '复用策略' : 'Strategy'),
        h('div', { className: 'as-seg' },
          h(Button, { label: zh ? 'CoW 写时复制 (推荐)' : 'CoW Reflink', small: true, pressed: strategy === 'reflink', disabled: saving || loading, onClick: () => void persist(paths, 'reflink'), testId: 'wc-strategy-reflink' }),
          h(Button, { label: isSandbox ? (zh ? '软链 (仅宿主机)' : 'Symlink (Host only)') : (zh ? '软链共享 (极速)' : 'Symlink'), small: true, pressed: strategy === 'symlink', disabled: saving || loading || isSandbox, onClick: () => void persist(paths, 'symlink'), testId: 'wc-strategy-symlink' }))),

      presets.length > 0 ? h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'wrap' } },
        ...presets.map(p => h(Button, {
          key: p.id, label: `+ ${p.label}`, small: true, variant: 'ghost', disabled: saving || loading,
          onClick: () => applyPreset(p.paths || []), testId: `wc-preset-${p.id}`,
        }))) : null,

      h('form', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' }, onSubmit: addDraft },
        h('input', {
          className: 'as-input as-mono as-grow',
          style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
          value: draftPath,
          placeholder: zh ? '相对目录，如 node_modules、.venv、target…' : 'Relative dir, e.g. node_modules, .venv, target…',
          onChange: e => setDraftPath(e.target.value),
          'data-testid': 'wc-path-input',
        }),
        h(Button, { label: zh ? '添加' : 'Add', small: true, variant: 'primary', submit: true, disabled: saving || loading || !draftPath.trim(), testId: 'wc-path-add' })),

      paths.length === 0 && !loading
        ? h('div', { className: 'as-muted', style: { fontSize: '12px' }, 'data-testid': 'wc-empty' }, zh ? '尚未配置共享依赖缓存目录，可点上方预设一键添加。' : 'No shared cache paths configured yet.')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            ...paths.map(p => h('div', { key: p, className: 'as-list-row', 'data-testid': `wc-row-${p}` },
              h('code', { className: 'as-mono as-grow', style: { fontSize: '12px' } }, p),
              h('span', { className: 'as-chip', style: { fontSize: '10.5px', padding: '0 6px' } }, isSandbox ? 'reflink' : strategy),
              h(Button, { label: '×', small: true, variant: 'ghost', danger: true, disabled: saving || loading, onClick: () => void persist(paths.filter(x => x !== p), strategy), testId: `wc-rm-${p}` })))));
  };
}
