// Wave AA1-C: Global Keyboard Shortcuts Engine & Interactive Shortcut Cheatsheet (`?`).
// Inlined into workspaces-tab.mjs via command-palette.mjs; top-level identifiers use `ks` / `KS_` prefix.

export const KS_SHORTCUTS = Object.freeze([
  { keys: '⌘/Ctrl + K', zh: '打开全局命令面板（跳转会话/任务/工作区）', en: 'Open global command palette' },
  { keys: '⌘/Ctrl + J', zh: '打开/聚焦工作区 PTY 终端 (Shell)', en: 'Open workspace PTY shell' },
  { keys: '⌘/Ctrl + ⇧ + D', zh: '打开 Git 变更与行级审阅 (Diff)', en: 'Open Git Diff & inline review' },
  { keys: '⌘/Ctrl + ⇧ + P', zh: '打开 PR 交付与 CI 检查 (PR)', en: 'Open PR delivery & CI checks' },
  { keys: '⌘/Ctrl + ⇧ + I', zh: '打开多机注意力收件箱 (Inbox)', en: 'Open fleet attention inbox' },
  { keys: '⌘/Ctrl + ⇧ + B', zh: '打开多工作区舰队广播 (Fleet Broadcast)', en: 'Open Fleet Prompt Broadcast' },
  { keys: 'Alt + 1..6', zh: '快速切换主标签页（任务/工作区/运行/编排/助手/主机）', en: 'Switch main tabs (Work / Workspaces / Runs / Workflows / Assistant / Hosts)' },
  { keys: '?', zh: '显示/关闭快捷键速查表', en: 'Toggle keyboard shortcuts cheatsheet' },
]);

const KS_ALT_TABS = Object.freeze(['work', 'workspaces', 'runs', 'workflows', 'assistant', 'hosts']);

function ksIsEditable(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = String(el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return Boolean(el.closest?.('input, textarea, select, [contenteditable="true"], .xterm, .as-term-screen'));
}

/**
 * Process one global capture-phase keydown event for Agent Studio shortcuts.
 * Returns true when the event was handled.
 */
export function ksHandleGlobalKey(ev, handlers = {}, { paletteOpen = false, helpOpen = false, setHelpOpen } = {}) {
  if (!ev || ev.defaultPrevented) return false;
  const target = ev.target;
  if (target?.closest?.('.xterm, .as-term-screen')) return false;
  const key = String(ev.key ?? '');
  const lower = key.toLowerCase();
  const mod = Boolean(ev.metaKey || ev.ctrlKey);

  if (helpOpen && key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    setHelpOpen?.(false);
    return true;
  }

  if (mod && !ev.altKey) {
    if (!ev.shiftKey && lower === 'j' && handlers.openWorkbenchSection) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openWorkbenchSection('terminal');
      return true;
    }
    if (ev.shiftKey && lower === 'd' && handlers.openWorkbenchSection) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openWorkbenchSection('diff');
      return true;
    }
    if (ev.shiftKey && lower === 'p' && handlers.openWorkbenchSection) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openWorkbenchSection('pr');
      return true;
    }
    if (ev.shiftKey && lower === 'i' && handlers.openInbox) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openInbox();
      return true;
    }
    if (ev.shiftKey && lower === 'b' && handlers.openTab) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openTab('workspaces', { view: 'broadcast' });
      return true;
    }
  }

  if (ev.altKey && !mod && !ev.shiftKey && !ksIsEditable(target)) {
    const num = Number(key);
    if (num >= 1 && num <= KS_ALT_TABS.length && handlers.openTab) {
      ev.preventDefault(); ev.stopPropagation();
      handlers.openTab(KS_ALT_TABS[num - 1]);
      return true;
    }
  }

  if (!mod && !ev.altKey && !paletteOpen && key === '?' && !ksIsEditable(target)) {
    ev.preventDefault(); ev.stopPropagation();
    setHelpOpen?.(v => !v);
    return true;
  }

  return false;
}

const KS_MRU_KEY = 'as.pal.mru.v1';

export function ksLoadMru() {
  try {
    const arr = JSON.parse(globalThis.localStorage?.getItem?.(KS_MRU_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string').slice(0, 8) : [];
  } catch { return []; }
}

export function ksRecordMru(id) {
  if (!id || id.startsWith('inline-')) return;
  try { globalThis.localStorage?.setItem?.(KS_MRU_KEY, JSON.stringify([id, ...ksLoadMru().filter(x => x !== id)].slice(0, 8))); }
  catch { /* ignore */ }
}

/** Render the floating `?` keyboard shortcuts cheatsheet modal. */
export function ksRenderHelpOverlay(h, { zh = false, onClose }) {
  return h('div', {
    className: 'as-palette-backdrop',
    'data-testid': 'studio-shortcuts-modal',
    onClick: e => { if (e.target === e.currentTarget) onClose?.(); },
  },
    h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
    h('div', { className: 'as-palette-dialog', style: { maxWidth: '520px', padding: '14px 16px' }, role: 'dialog', 'aria-modal': 'true' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
        h('strong', { style: { fontSize: '14px' } }, zh ? 'Agent Studio 快捷键速查表' : 'Agent Studio Keyboard Shortcuts'),
        h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: onClose, 'data-testid': 'studio-shortcuts-close' }, 'Esc ×')),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        ...KS_SHORTCUTS.map(sc => h('div', { key: sc.keys, className: 'as-list-row', style: { minHeight: '28px', fontSize: '12.5px' } },
          h('kbd', { className: 'as-chip as-mono', style: { flex: 'none', minWidth: '115px', textAlign: 'center', fontWeight: 600 } }, sc.keys),
          h('span', { className: 'as-grow' }, zh ? sc.zh : sc.en))))));
}
