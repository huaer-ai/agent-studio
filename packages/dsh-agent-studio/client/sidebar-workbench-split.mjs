// Wave X1-C / Y1: Orca-Grade Dual-Split Pane Controller for Desktop Right Sidebar Workbench.
// Allows pinning a secondary live view (e.g. Git + Terminal, Git + Preview, PR + Terminal) with a draggable
// ratio handle persisted on drag commit in localStorage. Inlined into workspaces-tab.mjs (`wbs` / `WBS_` prefix).

const WBS_STORAGE_KEY = 'as.wb.split.v1';

export const WBS_SPLIT_PRESETS = Object.freeze([
  { id: 'diff+terminal', primary: 'diff', secondary: 'terminal', labelZh: 'Git + 终端', labelEn: 'Git + Shell' },
  { id: 'diff+preview', primary: 'diff', secondary: 'preview', labelZh: 'Git + 预览', labelEn: 'Git + Preview' },
  { id: 'pr+terminal', primary: 'pr', secondary: 'terminal', labelZh: 'PR + 终端', labelEn: 'PR + Shell' },
  { id: 'race+diff', primary: 'race', secondary: 'diff', labelZh: '竞速 + Git', labelEn: 'Race + Git' },
]);

export function wbsLoadSplitPref() {
  try {
    const raw = globalThis.localStorage?.getItem?.(WBS_STORAGE_KEY);
    if (!raw) return { secondary: null, ratio: 0.52 };
    const parsed = JSON.parse(raw);
    const sec = typeof parsed?.secondary === 'string' && parsed.secondary ? parsed.secondary : null;
    const r = Number(parsed?.ratio);
    const ratio = Number.isFinite(r) ? Math.max(0.25, Math.min(0.75, r)) : 0.52;
    return { secondary: sec, ratio };
  } catch {
    return { secondary: null, ratio: 0.52 };
  }
}

export function wbsSaveSplitPref(secondary, ratio) {
  try {
    globalThis.localStorage?.setItem?.(WBS_STORAGE_KEY, JSON.stringify({
      secondary: secondary || null,
      ratio: Math.max(0.25, Math.min(0.75, Number(ratio) || 0.52)),
    }));
  } catch { /* ignore storage quota errors */ }
}

export function createWorkbenchSplitControls({ React, Button }) {
  const h = React.createElement;
  const { useState, useRef, useEffect } = React;

  return function WorkbenchSplitToolbar({ t, ws, primarySection, splitSection, onApplyPreset, onPickSecondary, onClearSplit }) {
    const zh = typeof t?.wbTabGit === 'string' && /[\u4e00-\u9fff]/.test(t.wbTabGit);
    const [open, setOpen] = useState(false);
    const [align, setAlign] = useState('right');
    const wrapRef = useRef(null);

    useEffect(() => {
      if (!open) return undefined;
      const onDown = ev => { if (wrapRef.current && !wrapRef.current.contains(ev.target)) setOpen(false); };
      const onKey = ev => { if (ev.key === 'Escape') setOpen(false); };
      globalThis.document?.addEventListener?.('pointerdown', onDown);
      globalThis.document?.addEventListener?.('keydown', onKey);
      return () => {
        globalThis.document?.removeEventListener?.('pointerdown', onDown);
        globalThis.document?.removeEventListener?.('keydown', onKey);
      };
    }, [open]);

    if (!ws) return null;
    const secondaryChoices = [
      { id: 'terminal', label: t.wbTabShell ?? 'Shell' },
      { id: 'preview', label: t.wbTabPreview ?? 'Preview' },
      { id: 'diff', label: t.wbTabGit ?? 'Git' },
      { id: 'pr', label: t.wbTabPr ?? 'PR' },
      { id: 'runs', label: t.wbTabRuns ?? 'Runs' },
      { id: 'scripts', label: t.wbTabScripts ?? 'Scripts' },
    ].filter(c => c.id !== primarySection);

    const toggleOpen = () => {
      if (!open) {
        const rect = wrapRef.current?.getBoundingClientRect?.();
        setAlign(rect && rect.right < 200 ? 'left' : 'right');
      }
      setOpen(v => !v);
    };

    return h('div', { ref: wrapRef, style: { position: 'relative', display: 'inline-flex' } },
      h(Button, {
        label: splitSection ? (zh ? '◫ 已分屏' : '◫ Split') : (zh ? '◫ 分屏' : '◫ Split'),
        small: true, variant: splitSection ? 'primary' : 'ghost',
        title: zh ? '并排/上下同时打开两个工作台视图（如 Git + 终端）' : 'Pin a second live workbench pane side-by-side',
        onClick: toggleOpen, testId: 'wb-split-toggle',
      }),
      open ? h('div', { className: 'as-wb-more-menu', 'data-align': align, style: { minWidth: '175px' }, 'data-testid': 'wb-split-menu' },
        h('div', { className: 'as-muted', style: { fontSize: '10.5px', padding: '4px 8px' } }, zh ? '快捷双栏组合' : 'Dual-pane presets'),
        ...WBS_SPLIT_PRESETS.map(p => h('button', {
          key: p.id, type: 'button', className: 'as-wb-more-item',
          'data-active': String(primarySection === p.primary && splitSection === p.secondary),
          'data-testid': `wb-split-preset-${p.id}`,
          onClick: () => { setOpen(false); onApplyPreset(p.primary, p.secondary); },
        }, zh ? p.labelZh : p.labelEn)),
        h('div', { className: 'as-muted', style: { fontSize: '10.5px', padding: '6px 8px 3px', borderTop: '1px solid var(--as-soft)', marginTop: '4px' } }, zh ? '固定第二分屏' : 'Pin second pane'),
        ...secondaryChoices.map(c => h('button', {
          key: c.id, type: 'button', className: 'as-wb-more-item',
          'data-active': String(splitSection === c.id),
          'data-testid': `wb-split-sec-${c.id}`,
          onClick: () => { setOpen(false); onPickSecondary(c.id); },
        }, h('span', { className: 'as-grow' }, c.label), splitSection === c.id ? h('span', null, '✓') : null)),
        splitSection ? h('button', {
          type: 'button', className: 'as-wb-more-item',
          style: { borderTop: '1px solid var(--as-soft)', marginTop: '4px' },
          'data-testid': 'wb-split-clear',
          onClick: () => { setOpen(false); onClearSplit(); },
        }, zh ? '关闭分屏（恢复单栏）' : 'Close split pane') : null) : null);
  };
}

export function createWorkbenchSplitBody({ React }) {
  const h = React.createElement;
  const { useRef, useEffect } = React;

  return function WorkbenchSplitBody({ primaryNode, secondaryNode, secondaryTitle, ratio, onRatioChange, onRatioCommit, onCloseSecondary }) {
    const gridRef = useRef(null);
    const dragCleanRef = useRef(null);
    useEffect(() => () => { dragCleanRef.current?.(); dragCleanRef.current = null; }, []);
    if (!secondaryNode) return primaryNode;

    const startDrag = ev => {
      ev.preventDefault();
      dragCleanRef.current?.();
      const box = gridRef.current?.getBoundingClientRect?.();
      if (!box || box.height <= 40 || box.width <= 160) return;
      const target = ev.currentTarget;
      const pid = ev.pointerId;
      try { if (pid !== undefined) target?.setPointerCapture?.(pid); } catch (err) { void err; }
      const cols = globalThis.getComputedStyle?.(gridRef.current)?.gridTemplateColumns || '';
      const horizontal = cols
        ? cols.trim().split(/\s+/).length >= 3
        : ((gridRef.current?.closest?.('.as-wb-body')?.getBoundingClientRect?.()?.width ?? box.width) >= 720);
      let latest = Math.max(0.25, Math.min(0.75, ratio));
      const onMove = moveEv => {
        const next = horizontal
          ? (moveEv.clientX - box.left) / box.width
          : (moveEv.clientY - box.top) / box.height;
        latest = Math.max(0.25, Math.min(0.75, next));
        onRatioChange(latest);
      };
      const finish = () => {
        cleanup();
        (onRatioCommit ?? onRatioChange)?.(latest);
      };
      const cleanup = () => {
        try { if (pid !== undefined) target?.releasePointerCapture?.(pid); } catch { /* ignore */ }
        globalThis.window?.removeEventListener?.('pointermove', onMove);
        globalThis.window?.removeEventListener?.('pointerup', finish);
        globalThis.window?.removeEventListener?.('pointercancel', finish);
        dragCleanRef.current = null;
      };
      dragCleanRef.current = cleanup;
      globalThis.window?.addEventListener?.('pointermove', onMove);
      globalThis.window?.addEventListener?.('pointerup', finish);
      globalThis.window?.addEventListener?.('pointercancel', finish);
    };

    const pct = Math.round(Math.max(0.25, Math.min(0.75, ratio)) * 100);
    return h('div', {
      ref: gridRef,
      className: 'as-wb-split-grid',
      style: { '--as-wb-split-a': `${pct}%` },
      'data-testid': 'wb-split-grid',
    },
      h('div', { className: 'as-wb-split-pane', 'data-testid': 'wb-split-primary' }, primaryNode),
      h('div', {
        className: 'as-wb-split-resizer',
        role: 'separator',
        title: 'Drag to resize split panes',
        onPointerDown: startDrag,
        'data-testid': 'wb-split-resizer',
      }),
      h('div', { className: 'as-wb-split-pane', 'data-testid': 'wb-split-secondary' },
        h('div', { className: 'as-wb-split-pane-head' },
          h('span', { className: 'as-muted', style: { fontSize: '11px', fontWeight: 600 } }, secondaryTitle),
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: onCloseSecondary, 'data-testid': 'wb-split-close-pane' }, '✕')),
        h('div', { className: 'as-wb-split-pane-body' }, secondaryNode)));
  };
}
