// Quick Model & Egress Key Setup Modal shared by Session Cockpit, Hosts/Agents tabs, and Model Setup banner.
// Inlined into workspaces-tab.mjs via session-cockpit.mjs & assets.mjs; top-level identifiers use `qsm` prefix.
import { dictionary as qsmDictionary } from './i18n.mjs';
import { createQuickSetupCard } from './profiles-tab.mjs';

const qsmModalListeners = new Set();
let qsmModalState = null;

export function openQuickModelSetup(opts = {}) {
  qsmModalState = { open: true, hostId: opts.hostId ?? '', targetMode: opts.targetMode ?? 'auto', initialProvider: opts.initialProvider ?? null, ts: Date.now() };
  for (const fn of qsmModalListeners) { try { fn(qsmModalState); } catch (err) { console.warn(err); } }
}

export function closeQuickModelSetup() {
  qsmModalState = null;
  for (const fn of qsmModalListeners) { try { fn(null); } catch (err) { console.warn(err); } }
}

function qsmCreateMiniPrimitives(React) {
  const h = React.createElement;
  function QsmButton({ label, onClick, disabled, testId, variant, small, pressed, title, submit, danger, ariaLabel }) {
    const cls = ['as-btn', variant && `as-btn-${variant}`, danger && 'as-btn-danger', small && 'as-btn-small'].filter(Boolean).join(' ');
    return h('button', { type: submit ? 'submit' : 'button', className: cls, disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId, ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }) }, label);
  }
  function QsmProblem({ error, testId }) {
    return h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': testId }, error?.message || error?.code || String(error));
  }
  return { QsmButton, QsmProblem };
}

export function createQuickModelSetupModal({ React, call, isZh, readTimeoutMs, onConfigured }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  const { QsmButton, QsmProblem } = qsmCreateMiniPrimitives(React);
  const QuickSetupCard = createQuickSetupCard({ React, call, Button: QsmButton, Problem: QsmProblem });

  return function QuickModelSetupModal() {
    const [modal, setModal] = useState(() => qsmModalState);
    const [fleet, setFleet] = useState({ hosts: [], profiles: [] });
    const closeTimerRef = React.useRef ? React.useRef(null) : { current: null };
    const dialogRef = React.useRef ? React.useRef(null) : { current: null };
    const prevFocusRef = React.useRef ? React.useRef(null) : { current: null };

    useEffect(() => {
      const listener = next => setModal(next);
      qsmModalListeners.add(listener);
      return () => { qsmModalListeners.delete(listener); clearTimeout(closeTimerRef.current); };
    }, []);

    useEffect(() => {
      if (!modal?.open) {
        clearTimeout(closeTimerRef.current);
        const prev = prevFocusRef.current; prevFocusRef.current = null;
        if (prev && typeof prev.focus === 'function') setTimeout(() => { try { prev.focus(); } catch (err) { void err; } }, 0);
        return;
      }
      prevFocusRef.current = globalThis.document?.activeElement ?? null;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let active = true;
      setTimeout(() => {
        const first = dialogRef.current?.querySelector?.('input,select,textarea,button,[tabindex]:not([tabindex="-1"])');
        try { first?.focus?.(); } catch (err) { void err; }
      }, 0);
      Promise.all([
        call('host.list', {}, { timeoutMs: readTimeoutMs, signal: ctrl?.signal }),
        call('profile.list', {}, { timeoutMs: readTimeoutMs, signal: ctrl?.signal }),
      ])
        .then(([hosts, profiles]) => { if (active) setFleet({ hosts: Array.isArray(hosts) ? hosts : [], profiles: Array.isArray(profiles) ? profiles : [] }); })
        .catch(err => { void err; });
      const onKey = ev => { if (ev.key === 'Escape') closeQuickModelSetup(); };
      globalThis.addEventListener?.('keydown', onKey);
      return () => { active = false; ctrl?.abort(); clearTimeout(closeTimerRef.current); globalThis.removeEventListener?.('keydown', onKey); };
    }, [modal?.open, modal?.ts]);

    if (!modal?.open) return null;
    const t = qsmDictionary();
    const onDialogKeyDown = ev => {
      if (ev.key !== 'Tab' || !dialogRef.current) return;
      const items = [...(dialogRef.current.querySelectorAll?.('input,select,textarea,button,[tabindex]:not([tabindex="-1"])') ?? [])].filter(el => !el.disabled && el.offsetParent !== null);
      if (items.length === 0) return;
      const active = globalThis.document?.activeElement;
      if (ev.shiftKey && (active === items[0] || !dialogRef.current.contains(active))) { ev.preventDefault(); items[items.length - 1].focus(); }
      else if (!ev.shiftKey && active === items[items.length - 1]) { ev.preventDefault(); items[0].focus(); }
    };
    return h('div', {
      className: 'as-palette-backdrop', 'data-testid': 'studio-quick-setup-modal',
      onClick: ev => { if (ev.target === ev.currentTarget) closeQuickModelSetup(); },
    },
      h('div', {
        ref: dialogRef, className: 'as-palette-dialog', role: 'dialog', 'aria-modal': 'true', onKeyDown: onDialogKeyDown,
        'aria-label': isZh() ? '会话内快速配置模型与网关密钥' : 'In-Session Model & Egress Key Setup',
        style: { maxWidth: '680px', maxHeight: '86vh', padding: '14px', overflowY: 'auto' },
      },
        globalThis.document?.head?.querySelector?.('link[data-agent-studio-css]') ? null : h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
        h('div', { className: 'as-head', style: { marginBottom: '8px' } },
          h('strong', { className: 'as-title as-grow' }, isZh() ? '会话内快速配置模型与网关密钥' : 'In-Session Model & Egress Key Setup'),
          h(QsmButton, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: closeQuickModelSetup, testId: 'quick-modal-close' })),
        h(QuickSetupCard, {
          key: `${modal.ts}:${modal.initialProvider?.route ?? ''}`,
          t, hosts: fleet.hosts, profiles: fleet.profiles, defaultHostId: modal.hostId || '',
          defaultTargetMode: modal.targetMode || 'auto', initialProvider: modal.initialProvider ?? null, compact: true,
          onDone: async res => {
            const openedTs = modal.ts;
            onConfigured?.(res);
            clearTimeout(closeTimerRef.current);
            closeTimerRef.current = setTimeout(() => { if (qsmModalState?.ts === openedTs) closeQuickModelSetup(); }, 650);
          },
        })));
  };
}
