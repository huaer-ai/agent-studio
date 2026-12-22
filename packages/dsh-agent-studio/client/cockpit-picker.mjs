// v1.1 T3-Style 3-in-1 In-Session Model + Thinking Level + Permission Mode Picker Popover.
// Inlined into workspaces-tab.mjs via session-cockpit.mjs; top-level identifiers use `cp` / `CP_` prefix.

const CP_API_BACKENDS = Object.freeze({
  'anthropic-messages': ['claude-code', 'opencode', 'agy', 'dsh'],
  'openai-responses': ['codex', 'opencode', 'agy', 'dsh'],
  'openai-completions': ['opencode', 'agy', 'dsh'],
  'google-generative-ai': ['opencode', 'agy', 'dsh'],
});

const CP_PERMS = Object.freeze([
  ['read_only', '🔒', 'cockpitPermReadOnly', 'cockpitPermReadOnlyDesc', 'Read-only', 'Inspect & plan only'],
  ['auto_edit', '✏️', 'cockpitPermAutoEdit', 'cockpitPermAutoEditDesc', 'Auto-edit', 'Auto-apply edits; confirm risky commands'],
  ['full_access', '⚡', 'cockpitPermFullAccess', 'cockpitPermFullAccessDesc', 'Full access', 'Auto-run inside this workspace'],
]);

function cpPickBackend(api, currentBackend) {
  const compat = CP_API_BACKENDS[api] ?? ['dsh'];
  if (currentBackend && compat.includes(currentBackend)) return currentBackend;
  return compat[0] ?? 'dsh';
}

export function createCockpitModelPicker({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitModelPicker({ t, sessionId, rich, onPolicyChanged, onOpenSetup }) {
    const [open, setOpen] = useState(false);
    const [routeFilter, setRouteFilter] = useState('all');
    const [query, setQuery] = useState('');
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const wrapRef = useRef(null);

    const providers = Array.isArray(rich?.profile?.providers) ? rich.profile.providers : [];
    const policy = rich?.session_policy ?? { backend: 'dsh', model: '', reasoning_effort: '', permission_mode: 'auto_edit' };
    const activePerm = CP_PERMS.find(p => p[0] === policy.permission_mode) ?? CP_PERMS[1];

    useEffect(() => {
      if (!open) return undefined;
      const onKey = ev => { if (ev.key === 'Escape') setOpen(false); };
      const onDown = ev => { if (wrapRef.current && !wrapRef.current.contains(ev.target)) setOpen(false); };
      globalThis.addEventListener?.('keydown', onKey);
      globalThis.document?.addEventListener?.('mousedown', onDown);
      return () => {
        globalThis.removeEventListener?.('keydown', onKey);
        globalThis.document?.removeEventListener?.('mousedown', onDown);
      };
    }, [open]);

    const allModels = [];
    for (const p of providers) {
      for (const m of (p.models ?? [])) {
        allModels.push({ route: p.route, providerLabel: p.displayName ?? p.route, api: p.api, configured: p.configured !== false, model: m, efforts: p.reasoningEfforts ?? ['low', 'medium', 'high'] });
      }
    }
    const q = query.trim().toLowerCase();
    const visibleModels = allModels.filter(item =>
      (routeFilter === 'all' || item.route === routeFilter)
      && (!q || item.model.toLowerCase().includes(q) || item.providerLabel.toLowerCase().includes(q) || item.route.toLowerCase().includes(q)));

    const applyPolicy = async patch => {
      if (busy) return;
      setBusy(true);
      setFeedback(null);
      try {
        const res = await call('session.policy.set', { session_id: sessionId, ...patch });
        const ms = res?.model_switch;
        if (ms) {
          const msg = t.switchOutcome ? t.switchOutcome(ms) : `${ms.mode}: ${ms.model ?? ''}`;
          setFeedback({ tone: ms.mode === 'switched' || ms.mode === 'configured' ? 'ok' : 'warn', text: msg });
        } else if (patch.permission_mode) {
          const pInfo = CP_PERMS.find(p => p[0] === patch.permission_mode);
          setFeedback({ tone: 'ok', text: `${pInfo?.[1] ?? ''} ${t[pInfo?.[2]] ?? pInfo?.[4] ?? patch.permission_mode}` });
        }
        onPolicyChanged?.(res);
      } catch (err) {
        setFeedback({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        setBusy(false);
      }
    };

    const currentEntry = allModels.find(x => x.model === policy.model) ?? null;
    const efforts = currentEntry?.efforts?.length ? currentEntry.efforts : ['low', 'medium', 'high'];
    const triggerLabel = policy.model
      ? `✦ ${policy.model}${policy.reasoning_effort ? ` · ${policy.reasoning_effort}` : ''} · ${activePerm[1]} ${t[activePerm[2]] ?? activePerm[4]}`
      : `${activePerm[1]} ${t[activePerm[2]] ?? activePerm[4]}`;

    return h('div', { className: 'as-picker-wrap', ref: wrapRef },
      h('button', {
        type: 'button',
        className: 'as-cockpit-pill',
        'aria-expanded': String(open),
        'data-active': String(open),
        'data-testid': 'cockpit-model-picker-toggle',
        onClick: () => setOpen(v => !v),
      }, triggerLabel),
      open ? h('div', { className: 'as-picker-popover', role: 'dialog', 'aria-label': 'Model & Permission Picker', 'data-testid': 'cockpit-model-picker' },
        h('div', { className: 'as-picker-grid' },
          // Column 1: Provider Rail
          h('div', { className: 'as-picker-rail' },
            h('button', {
              type: 'button', className: `as-picker-rail-btn${routeFilter === 'all' ? ' is-active' : ''}`,
              onClick: () => setRouteFilter('all'), 'data-testid': 'picker-route-all',
            }, `★ ${t.cockpitAllProviders ?? 'All'}`),
            ...providers.map(p => h('button', {
              key: p.route, type: 'button',
              className: `as-picker-rail-btn${routeFilter === p.route ? ' is-active' : ''}`,
              onClick: () => setRouteFilter(p.route), 'data-testid': `picker-route-${p.route}`,
            },
              h('span', { className: 'as-dot', 'data-tone': p.configured !== false ? 'ok' : 'warn' }),
              h('span', { className: 'as-name' }, p.displayName ?? p.route))),
            h('span', { className: 'as-grow' }),
            h('button', {
              type: 'button', className: 'as-picker-rail-btn',
              onClick: () => { setOpen(false); onOpenSetup?.(); }, 'data-testid': 'picker-manage-models',
            }, t.cockpitManageModels ?? '+ Manage models')),

          // Column 2: Searchable Model List
          h('div', { className: 'as-picker-models' },
            h('input', {
              className: 'as-input', style: { padding: '5px 8px', fontSize: '12.5px' },
              value: query, placeholder: t.cockpitModelSearch ?? 'Search models…',
              onChange: e => setQuery(e.target.value), 'data-testid': 'picker-model-search',
            }),
            h('div', { className: 'as-picker-list' },
              visibleModels.length === 0
                ? h('div', { className: 'as-muted', style: { padding: '12px 6px' } },
                    providers.length === 0 ? (t.cockpitSetupModel ?? 'Set up models') : '—')
                : visibleModels.map((item, idx) => {
                    const selected = item.model === policy.model;
                    const targetBackend = cpPickBackend(item.api, policy.backend);
                    return h('button', {
                      key: `${item.route}:${item.model}`, type: 'button', disabled: busy,
                      className: `as-picker-item${selected ? ' is-active' : ''}`,
                      'data-testid': `picker-model-${item.model}`,
                      onClick: () => applyPolicy({ backend: targetBackend, model: item.model, ...(policy.reasoning_effort ? { reasoning_effort: policy.reasoning_effort } : {}) }),
                    },
                      h('span', { className: 'as-name as-mono' }, `${selected ? '✓ ' : ''}${item.model}`),
                      h('span', { className: 'as-muted', style: { fontSize: '11px' } }, idx < 5 ? `${targetBackend} · #${idx + 1}` : targetBackend));
                  }))),

          // Column 3: Thinking Level + Permission Mode
          h('div', { className: 'as-picker-side' },
            h('div', { className: 'as-picker-sec-title' }, t.cockpitThinkingTitle ?? 'Thinking Level'),
            h('div', { className: 'as-picker-efforts' },
              ...['', ...efforts].map(lvl => {
                const selected = (policy.reasoning_effort || '') === lvl;
                const label = lvl ? lvl[0].toUpperCase() + lvl.slice(1) : 'Auto';
                return h('button', {
                  key: lvl || 'auto', type: 'button', disabled: busy || !policy.model,
                  className: `as-picker-item${selected ? ' is-active' : ''}`,
                  'data-testid': `picker-effort-${lvl || 'auto'}`,
                  onClick: () => applyPolicy({ backend: policy.backend, model: policy.model, reasoning_effort: lvl }),
                }, h('span', null, label), selected ? h('span', null, '✓') : null);
              })),
            h('div', { className: 'as-picker-sec-title', style: { marginTop: '8px' } }, t.cockpitPermTitle ?? 'Permission Mode'),
            h('div', { className: 'as-seg as-perm-seg', role: 'group', 'aria-label': t.cockpitPermTitle ?? 'Permission Mode' },
              ...CP_PERMS.map(([mode, icon, labelKey, , fallbackLabel]) => h(Button, {
                key: mode, small: true, pressed: policy.permission_mode === mode, disabled: busy,
                label: `${icon} ${t[labelKey] ?? fallbackLabel}`,
                testId: `picker-perm-${mode}`,
                onClick: () => applyPolicy({ permission_mode: mode }),
              }))),
            h('div', { className: 'as-muted', style: { fontSize: '11.5px', lineHeight: 1.4 } }, t[activePerm[3]] ?? activePerm[5]))),
        feedback ? h('div', { className: 'as-note', 'data-tone': feedback.tone, style: { marginTop: '6px', fontSize: '12px' }, 'data-testid': 'picker-feedback' }, feedback.text) : null) : null);
  };
}
