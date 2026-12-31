// v1.2 T3 Code-Style 3-in-1 In-Session Picker:
// Column 1 = First-Class Code Agents (DSH Native, Claude Code, Codex, Antigravity, OpenCode, M8 Harnesses)
// Column 2 = Searchable Models for that Code Agent (Subscription / DSH Unified Pool / Profile)
// Column 3 = Thinking Level + Real Permission Mode (syncs DSH remote.session.selectModel + dsh-permission-presets!)

const CP_PERMS = Object.freeze([
  ['read_only', '🔒', 'cockpitPermReadOnly', 'cockpitPermReadOnlyDesc', '只读审查', '仅检视与规划，不修改文件或执行高危命令'],
  ['auto_edit', '✏️', 'cockpitPermAutoEdit', 'cockpitPermAutoEditDesc', '自动编辑', '自动编辑工作区文件，危险命令仍需确认'],
  ['full_access', '⚡', 'cockpitPermFullAccess', 'cockpitPermFullAccessDesc', '完全访问', '在当前工作区/沙箱内全自动执行命令与编辑'],
]);

const CP_API_BACKENDS = Object.freeze({
  'anthropic-messages': ['claude-code', 'opencode', 'dsh'],
  'openai-responses': ['codex', 'opencode', 'dsh'],
  'openai-completions': ['opencode', 'dsh'],
  'google-generative-ai': ['opencode', 'agy', 'dsh'],
});

export function cpComputePopoverPlacement(rect, viewportH) {
  const vh = Number(viewportH) > 0 ? Number(viewportH) : 800;
  const top = Number.isFinite(Number(rect?.top)) ? Number(rect.top) : 400;
  const bottom = Number.isFinite(Number(rect?.bottom)) ? Number(rect.bottom) : top + 28;
  const spaceAbove = Math.max(0, top - 14);
  const spaceBelow = Math.max(0, vh - bottom - 14);
  const below = spaceAbove < 390 && spaceBelow > spaceAbove;
  const avail = below ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(200, Math.min(440, Math.floor(avail)));
  return { below, maxHeight };
}

function cpFallbackAgentsFromProfile(rich) {
  const providers = Array.isArray(rich?.profile?.providers) ? rich.profile.providers : [];
  if (providers.length === 0) return [];
  const byBackend = new Map([
    ['dsh', { id: 'dsh', name: 'DSH 原生', name_en: 'DSH Native', icon: '◈', dsh_provider: null, ready: true, models: [] }],
    ['claude-code', { id: 'claude-code', name: 'Claude Code', icon: '✴', dsh_provider: 'studio:claude-code', ready: false, models: [] }],
    ['codex', { id: 'codex', name: 'Codex', icon: '◎', dsh_provider: 'studio:codex', ready: false, models: [] }],
    ['opencode', { id: 'opencode', name: 'OpenCode', icon: '▣', dsh_provider: 'studio:opencode', ready: false, models: [] }],
    ['agy', { id: 'agy', name: 'Antigravity', icon: '▲', dsh_provider: 'studio:agy', ready: false, models: [] }],
  ]);
  for (const p of providers) {
    const compat = CP_API_BACKENDS[p.api] ?? ['dsh'];
    for (const bid of compat) {
      const ag = byBackend.get(bid);
      if (!ag) continue;
      for (const m of (p.models ?? [])) {
        ag.models.push({
          id: m,
          label: m,
          route: p.route,
          provider_label: p.displayName ?? p.route,
          dsh_provider: bid === 'dsh' ? p.route : ag.dsh_provider,
          dsh_model: m,
          source: 'profile',
          configured: p.configured !== false,
          reasoningEfforts: p.reasoningEfforts ?? ['low', 'medium', 'high'],
        });
      }
      if (ag.models.length > 0) ag.ready = true;
    }
  }
  return [...byBackend.values()].filter(a => a.models.length > 0 || a.id === 'dsh');
}

export function createCockpitModelPicker({ React, call, Button, selectDshModel, openAgentsTab }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitModelPicker({ t, sessionId, rich, dshSelection, dshTurnOpen = false, dshHasTurns = false, openTick = 0, compact = false, onPolicyChanged, onOpenSetup, onForkSession }) {
    const [open, setOpen] = useState(false);
    useEffect(() => { if (openTick > 0) setOpen(true); }, [openTick]);
    const [query, setQuery] = useState('');
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const wrapRef = useRef(null);
    const toggleRef = useRef(null);
    const searchRef = useRef(null);
    const hadTurnRef = useRef(false);
    if (dshTurnOpen || dshHasTurns) hadTurnRef.current = true;

    const rawPolicy = rich?.session_policy ?? { backend: 'dsh', model: '', reasoning_effort: '', permission_mode: 'auto_edit' };
    const codeAgents = (Array.isArray(rich?.code_agents) && rich.code_agents.length > 0)
      ? rich.code_agents
      : cpFallbackAgentsFromProfile(rich);
    const dshProvider = typeof dshSelection?.provider === 'string' ? dshSelection.provider : '';
    const dshRawModel = typeof dshSelection?.model === 'string' ? dshSelection.model : '';
    const dshHarnessSep = dshProvider === 'studio:harness' ? dshRawModel.indexOf('::') : -1;
    const dshBackend = dshProvider === 'studio:harness' && dshHarnessSep > 0
      ? `harness:${dshRawModel.slice(0, dshHarnessSep)}`
      : (dshProvider.startsWith('studio:') ? dshProvider.slice(7) : (dshProvider ? 'dsh' : ''));
    const dshDecodedModel = dshProvider === 'studio:harness' && dshHarnessSep > 0
      ? dshRawModel.slice(dshHarnessSep + 2)
      : dshRawModel;
    const dshBackendMissing = Boolean(dshBackend && codeAgents.find(a => a.id === dshBackend)?.workspace_cli_missing);
    const canAutoAdapt = Boolean(
      rawPolicy.auto_adapted_for_sandbox
      && !hadTurnRef.current && !dshTurnOpen && !dshHasTurns
      && (!rich?.session_runs || rich.session_runs.length === 0)
      && (!dshProvider || dshBackendMissing),
    );
    // Always display the ACTUAL backend/model DSH will execute (never speculatively show an unapplied sandbox adapt).
    const policy = {
      ...rawPolicy,
      backend: (dshBackend || rawPolicy.backend) || 'dsh',
      ...(dshBackend === 'dsh' && dshProvider ? { dsh_provider: dshProvider } : {}),
      model: (dshDecodedModel || rawPolicy.model) || '',
      reasoning_effort: ((typeof dshSelection?.reasoningEffort === 'string' && dshSelection.reasoningEffort)
        ? dshSelection.reasoningEffort : rawPolicy.reasoning_effort) || '',
    };

    const [agentFilter, setAgentFilter] = useState(() => policy.backend || 'dsh');
    const [placement, setPlacement] = useState({ below: false, maxHeight: 440 });
    const [activeIdx, setActiveIdx] = useState(0);
    const autoAdaptedRef = useRef(new Set());
    useEffect(() => {
      if (!canAutoAdapt || !sessionId || !rawPolicy.model || autoAdaptedRef.current.has(sessionId)) return;
      const targetProvider = rawPolicy.dsh_provider || (rawPolicy.backend && rawPolicy.backend !== 'dsh' ? `studio:${rawPolicy.backend}` : '');
      if (!targetProvider) return;
      autoAdaptedRef.current.add(sessionId);
      setAgentFilter(rawPolicy.backend || 'dsh');
      void (async () => {
        try {
          if (typeof selectDshModel === 'function') {
            await selectDshModel({
              sessionId,
              provider: targetProvider,
              model: rawPolicy.model,
              ...(rawPolicy.reasoning_effort ? { reasoningEffort: rawPolicy.reasoning_effort } : {}),
            });
          }
          const res = await call('session.policy.set', {
            session_id: sessionId,
            backend: rawPolicy.backend,
            ...(rawPolicy.backend === 'dsh' ? { dsh_provider: targetProvider } : {}),
            model: rawPolicy.model,
            ...(rawPolicy.reasoning_effort ? { reasoning_effort: rawPolicy.reasoning_effort } : {}),
          });
          onPolicyChanged?.(res);
        } catch (err) {
          console.warn('cockpit-picker: sandbox auto-adapt skipped:', err?.message ?? err);
        }
      })();
    }, [canAutoAdapt, sessionId, rawPolicy.backend, rawPolicy.dsh_provider, rawPolicy.model, rawPolicy.reasoning_effort]);
    useEffect(() => {
      if (open && policy.backend && codeAgents.some(a => a.id === policy.backend)) {
        setAgentFilter(policy.backend);
      }
      if (open) {
        setActiveIdx(0);
        setTimeout(() => { searchRef.current?.focus?.(); }, 0);
      } else {
        setQuery('');
      }
    }, [open, policy.backend]);

    const activePerm = CP_PERMS.find(p => p[0] === policy.permission_mode) ?? CP_PERMS[1];

    useEffect(() => {
      if (!open) return undefined;
      const syncPlacement = () => {
        if (typeof wrapRef.current?.getBoundingClientRect !== 'function') return;
        setPlacement(cpComputePopoverPlacement(wrapRef.current.getBoundingClientRect(), globalThis.innerHeight));
      };
      syncPlacement();
      const onKey = ev => { if (ev.key === 'Escape') { setOpen(false); toggleRef.current?.focus?.(); } };
      const onDown = ev => { if (wrapRef.current && !wrapRef.current.contains(ev.target)) setOpen(false); };
      globalThis.addEventListener?.('keydown', onKey);
      globalThis.addEventListener?.('resize', syncPlacement);
      globalThis.document?.addEventListener?.('mousedown', onDown);
      return () => {
        globalThis.removeEventListener?.('keydown', onKey);
        globalThis.removeEventListener?.('resize', syncPlacement);
        globalThis.document?.removeEventListener?.('mousedown', onDown);
      };
    }, [open]);

    const selectedAgent = codeAgents.find(a => a.id === agentFilter) ?? codeAgents.find(a => a.ready) ?? codeAgents[0] ?? null;
    const rawModels = selectedAgent?.models ?? [];
    const q = query.trim().toLowerCase();
    const visibleModels = rawModels.filter(item =>
      !q
      || String(item.label ?? '').toLowerCase().includes(q)
      || String(item.id ?? '').toLowerCase().includes(q)
      || String(item.provider_label ?? '').toLowerCase().includes(q));

    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;

    const applyPolicy = async patch => {
      if (busy) return;
      const reqSessionId = sessionId;
      setBusy(true);
      setFeedback(null);
      try {
        const { _closeOnSuccess, ...rpcPatch } = patch;
        const res = await call('session.policy.set', { session_id: reqSessionId, ...rpcPatch });
        if (sessionIdRef.current !== reqSessionId) return;
        const dshTarget = res?.dsh_select_model ?? null;
        let dshSwitched = false;
        let dshWarn = '';
        if (dshTarget?.provider && dshTarget?.model && typeof selectDshModel === 'function') {
          try {
            const selRes = await selectDshModel({
              sessionId: reqSessionId,
              provider: dshTarget.provider,
              model: dshTarget.model,
              ...(dshTarget.reasoningEffort ? { reasoningEffort: dshTarget.reasoningEffort } : {}),
            });
            if (selRes && selRes.ok === false) {
              dshWarn = selRes.error?.message || selRes.error?.code || 'model selection failed';
            } else {
              dshSwitched = true;
            }
          } catch (dshErr) {
            dshWarn = dshErr?.message || String(dshErr);
            console.warn('agent-studio: dsh session.selectModel warning', dshErr);
          }
        }
        if (sessionIdRef.current !== reqSessionId) return;
        const ms = res?.model_switch;
        if (dshWarn) {
          setFeedback({ tone: 'warn', text: dshWarn });
        } else if (ms) {
          const msg = t.switchOutcome ? t.switchOutcome(ms) : `${ms.mode}: ${ms.model ?? ''}`;
          const forkOffer = ms.mode === 'fork_required'
            ? { backend: patch.backend, dsh_provider: patch.dsh_provider, model: patch.model, reasoning_effort: patch.reasoning_effort }
            : null;
          setFeedback({ tone: ms.mode === 'switched' || ms.mode === 'configured' ? 'ok' : 'warn', text: dshSwitched ? `✓ ${msg}` : msg, forkOffer });
          if (patch._closeOnSuccess && (ms.mode === 'switched' || ms.mode === 'configured')) setOpen(false);
        } else if (patch.permission_mode) {
          const pInfo = CP_PERMS.find(p => p[0] === patch.permission_mode);
          setFeedback({ tone: 'ok', text: `${pInfo?.[1] ?? ''} ${t[pInfo?.[2]] ?? pInfo?.[4] ?? patch.permission_mode}` });
        }
        onPolicyChanged?.(res, reqSessionId);
      } catch (err) {
        if (sessionIdRef.current === reqSessionId) setFeedback({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        if (sessionIdRef.current === reqSessionId) setBusy(false);
      }
    };

    const selectedCliMissing = Boolean(selectedAgent?.workspace_cli_missing);
    const availableInWorkspaceLabels = codeAgents
      .filter(a => !a.workspace_cli_missing && (a.ready || a.id === 'dsh'))
      .map(a => (t.cockpitPermFullAccess === 'Full access' && a.name_en ? a.name_en : a.name));

    const isItemBlocked = item => {
      if (selectedCliMissing) return true;
      const hostAgySandboxOk = selectedAgent?.id === 'agy' && Boolean(selectedAgent?.hosts?.some(x => x.agy_sandbox_token_support));
      return rich?.kind === 'sandbox' && item.source === 'subscription'
        && !['claude-code', 'codex'].includes(selectedAgent?.id)
        && !hostAgySandboxOk;
    };

    const pickModelItem = (item, closeOnSuccess = false) => {
      if (!item || busy || isItemBlocked(item)) return;
      const carryEffort = policy.reasoning_effort && Array.isArray(item.reasoningEfforts) && item.reasoningEfforts.includes(policy.reasoning_effort)
        ? policy.reasoning_effort : '';
      void applyPolicy({
        backend: selectedAgent?.id ?? 'dsh',
        ...(selectedAgent?.id === 'dsh' && item.dsh_provider ? { dsh_provider: item.dsh_provider } : {}),
        model: item.dsh_model || item.id,
        ...(carryEffort ? { reasoning_effort: carryEffort } : {}),
        ...(closeOnSuccess ? { _closeOnSuccess: true } : {}),
      });
    };

    const safeActiveIdx = visibleModels.length > 0 ? Math.min(activeIdx, visibleModels.length - 1) : -1;
    const onPopoverKeyDown = ev => {
      if (ev.key === 'ArrowDown' && visibleModels.length > 0) {
        ev.preventDefault();
        setActiveIdx(i => (i + 1) % visibleModels.length);
      } else if (ev.key === 'ArrowUp' && visibleModels.length > 0) {
        ev.preventDefault();
        setActiveIdx(i => (i - 1 + visibleModels.length) % visibleModels.length);
      } else if (ev.key === 'Enter' && safeActiveIdx >= 0 && ev.target === searchRef.current) {
        ev.preventDefault();
        pickModelItem(visibleModels[safeActiveIdx], true);
      } else if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && codeAgents.length > 1 && (ev.altKey || !query)) {
        // F-P1-9: Use ArrowLeft/ArrowRight (or Alt+Arrow) to switch agent tabs so native Tab/Shift+Tab focus flow is never trapped.
        ev.preventDefault();
        const cur = Math.max(0, codeAgents.findIndex(a => a.id === selectedAgent?.id));
        const next = (cur + (ev.key === 'ArrowLeft' ? -1 : 1) + codeAgents.length) % codeAgents.length;
        setAgentFilter(codeAgents[next].id);
        setActiveIdx(0);
      } else if ((ev.altKey || ev.metaKey) && /^[1-5]$/.test(ev.key)) {
        const idx = Number(ev.key) - 1;
        if (visibleModels[idx]) {
          ev.preventDefault();
          pickModelItem(visibleModels[idx], true);
        }
      }
    };

    const currentAgent = codeAgents.find(a => a.id === policy.backend) ?? selectedAgent;
    const isEn = t.cockpitPermFullAccess === 'Full access';
    const agLabel = ag => (isEn && ag?.name_en ? ag.name_en : (ag?.name ?? ''));
    const currentModelObj = (currentAgent?.models ?? []).find(x => x.id === policy.model || x.dsh_model === policy.model || x.label === policy.model) ?? null;
    const sideAgent = selectedAgent ?? currentAgent;
    const sameSideAgent = Boolean(sideAgent && sideAgent.id === policy.backend);
    const sideModelObj = sameSideAgent
      ? currentModelObj
      : ((sideAgent?.models ?? []).find(m => !isItemBlocked(m)) ?? sideAgent?.models?.[0] ?? null);
    const efforts = sideModelObj?.reasoningEfforts?.length ? sideModelObj.reasoningEfforts : ['low', 'medium', 'high'];
    const currentCliMissing = Boolean(currentAgent?.workspace_cli_missing);
    const agentBadge = currentAgent ? `${currentAgent.icon || '✦'} ${agLabel(currentAgent)}${currentCliMissing ? ' !' : ''}` : '✦';
    const shortModel = currentModelObj?.label || (policy.model ? policy.model.split('/').pop() : '');
    const triggerLabel = currentCliMissing
      ? `${agentBadge} · ${t.cockpitTagNotInSandbox ?? 'Not in sandbox'}`
      : shortModel
        ? `${agentBadge} · ${shortModel}${policy.reasoning_effort ? ` · ${policy.reasoning_effort}` : ''} · ${activePerm[1]} ${t[activePerm[2]] ?? activePerm[4]}`
        : `${agentBadge} · ${activePerm[1]} ${t[activePerm[2]] ?? activePerm[4]}`;
    const shownTrigger = compact ? `${agentBadge} ▾` : triggerLabel;

    const toggleOpen = () => {
      const next = !open;
      if (next && typeof wrapRef.current?.getBoundingClientRect === 'function') {
        setPlacement(cpComputePopoverPlacement(wrapRef.current.getBoundingClientRect(), globalThis.innerHeight));
      }
      setOpen(next);
    };

    return h('div', { className: 'as-picker-wrap', ref: wrapRef },
      h('button', {
        ref: toggleRef, type: 'button', className: 'as-cockpit-pill',
        title: compact || currentCliMissing ? triggerLabel : undefined,
        'data-warn': currentCliMissing ? 'true' : undefined,
        'aria-haspopup': 'dialog', 'aria-expanded': String(open), 'data-active': String(open),
        'data-testid': 'cockpit-model-picker-toggle',
        onClick: toggleOpen,
      }, shownTrigger),
      open ? h('div', {
        className: 'as-picker-popover', role: 'dialog', 'aria-label': t.cockpitCodeAgentsTitle ?? 'Code Agent & Model Picker',
        'data-testid': 'cockpit-model-picker', onKeyDown: onPopoverKeyDown,
        style: {
          ...(placement?.below ? { top: 'calc(100% + 6px)', bottom: 'auto' } : {}),
          maxHeight: `${placement?.maxHeight ?? 440}px`,
        },
      },
        h('div', { className: 'as-picker-grid' },
          // Column 1: First-Class Code Agents Rail (T3 Code Style!)
          h('div', { className: 'as-picker-rail' },
            h('div', { className: 'as-picker-sec-title', style: { padding: '2px 6px' } }, t.cockpitCodeAgentsTitle ?? 'Code Agent'),
            ...codeAgents.map(ag => h('button', {
              key: ag.id, type: 'button',
              className: `as-picker-rail-btn${selectedAgent?.id === ag.id ? ' is-active' : ''}`,
              style: ag.workspace_cli_missing ? { opacity: 0.6 } : undefined,
              title: ag.workspace_cli_missing
                ? (t.cockpitTagNotInSandbox ?? 'Not in sandbox')
                : undefined,
              onClick: () => { setAgentFilter(ag.id); setActiveIdx(0); }, 'data-testid': `picker-agent-${ag.id}`,
            },
              h('span', { 'aria-hidden': true, style: { flex: 'none' } }, ag.icon || '⚙'),
              h('span', { className: 'as-name' }, agLabel(ag)),
              h('span', { className: 'as-dot', 'data-tone': ag.workspace_cli_missing ? 'bad' : (ag.ready ? 'ok' : (ag.cli_installed ? 'warn' : 'bad')) }))),
            h('span', { className: 'as-grow' }),
            h('button', {
              type: 'button', className: 'as-picker-rail-btn',
              onClick: () => { setOpen(false); openAgentsTab?.(); }, 'data-testid': 'picker-manage-agents',
            }, t.cockpitManageAgents ?? '🔑 订阅与智能体'),
            h('button', {
              type: 'button', className: 'as-picker-rail-btn',
              onClick: () => { setOpen(false); onOpenSetup?.(); }, 'data-testid': 'picker-manage-models',
            }, t.cockpitManageModels ?? '+ 添加模型')),

          // Column 2: Searchable Model List for the selected Code Agent
          h('div', { className: 'as-picker-models' },
            h('input', {
              ref: searchRef, className: 'as-input', style: { padding: '5px 8px', fontSize: '12.5px' },
              value: query, placeholder: t.cockpitModelSearch ?? '搜索模型…',
              onChange: e => { setQuery(e.target.value); setActiveIdx(0); }, 'data-testid': 'picker-model-search',
            }),
            selectedCliMissing ? h('div', {
              className: 'as-note', 'data-tone': 'warn', 'data-testid': 'picker-sandbox-cli-missing',
              style: { fontSize: '11.5px', lineHeight: 1.45, marginBottom: '4px', padding: '6px 8px' },
            }, t.cockpitSandboxCliMissing
              ? t.cockpitSandboxCliMissing(selectedAgent.cli_name || selectedAgent.id, selectedAgent.workspace_image || rich?.name || '', availableInWorkspaceLabels.join(' / ') || 'DSH')
              : `CLI "${selectedAgent.cli_name || selectedAgent.id}" is not installed in this sandbox.`) : null,
            h('div', { className: 'as-picker-list' },
              visibleModels.length === 0
                ? h('div', { className: 'as-muted', style: { padding: '12px 6px', lineHeight: 1.5 } },
                    selectedAgent?.supports_subscription && !selectedAgent?.subscription_authenticated
                      ? (t.cockpitNoSubModels ? t.cockpitNoSubModels(agLabel(selectedAgent)) : `${agLabel(selectedAgent)} is not signed in.`)
                      : (t.cockpitSetupModel ?? 'Set up models'))
                : visibleModels.map((item, idx) => {
                    const selected = policy.backend === selectedAgent?.id
                      && (item.id === policy.model || item.dsh_model === policy.model || item.label === policy.model);
                    const kbdFocus = idx === safeActiveIdx;
                    const sandboxSubBlocked = isItemBlocked(item);
                    const tag = selectedCliMissing ? (t.cockpitTagNotInSandbox ?? 'Not in sandbox')
                      : sandboxSubBlocked ? (t.hostKind ?? 'Host only')
                      : item.source === 'subscription' ? (t.cockpitTagSub ?? 'Sub')
                      : item.source === 'builtin' ? (t.cockpitTagFree ?? 'Free')
                      : item.source === 'dsh' ? item.route : (t.cockpitTagProfile ?? 'Profile');
                    return h('button', {
                      key: `${selectedAgent?.id}:${item.dsh_provider}:${item.id}`, type: 'button', disabled: busy || sandboxSubBlocked,
                      className: `as-picker-item${selected ? ' is-active' : ''}${kbdFocus ? ' is-kbd-focus' : ''}`,
                      title: sandboxSubBlocked ? (t.agentsManualLoginHint ?? 'Host workspace only') : undefined,
                      'data-testid': `picker-model-${item.label || item.id}`,
                      onMouseEnter: () => setActiveIdx(idx),
                      onClick: () => pickModelItem(item, false),
                    },
                      h('span', { className: 'as-name as-mono' }, `${selected ? '✓ ' : ''}${item.label || item.id}`),
                      h('span', { className: 'as-muted', style: { fontSize: '11px', flex: 'none' } }, !sandboxSubBlocked && idx < 5 ? `${tag} · Alt+${idx + 1}` : tag));
                  }))),

          // Column 3: Thinking Level + Real Permission Mode
          h('div', { className: 'as-picker-side' },
            h('div', { className: 'as-picker-sec-title' }, t.cockpitThinkingTitle ?? 'Thinking Level'),
            h('div', { className: 'as-picker-efforts' },
              ...['', ...efforts].map(lvl => {
                const selected = sameSideAgent && (policy.reasoning_effort || '') === lvl;
                const eKey = (lvl || 'auto').toLowerCase();
                const label = t.cockpitEfforts?.[eKey] ?? (lvl ? lvl[0].toUpperCase() + lvl.slice(1) : 'Auto');
                const targetModel = sameSideAgent ? policy.model : (sideModelObj?.dsh_model || sideModelObj?.id || '');
                const targetProvider = sameSideAgent ? policy.dsh_provider : (sideModelObj?.dsh_provider || sideAgent?.dsh_provider || '');
                return h('button', {
                  key: lvl || 'auto', type: 'button', disabled: busy || !targetModel || Boolean(sideAgent?.workspace_cli_missing),
                  className: `as-picker-item${selected ? ' is-active' : ''}`,
                  'data-testid': `picker-effort-${lvl || 'auto'}`,
                  onClick: () => applyPolicy({
                    backend: sideAgent?.id || policy.backend,
                    ...(targetProvider ? { dsh_provider: targetProvider } : {}),
                    model: targetModel,
                    reasoning_effort: lvl,
                  }),
                }, h('span', null, label), selected ? h('span', null, '✓') : null);
              })),
            h('div', { className: 'as-picker-sec-title', style: { marginTop: '8px' } }, t.cockpitPermTitle ?? '权限模式'),
            h('div', { className: 'as-seg as-perm-seg', role: 'group', 'aria-label': t.cockpitPermTitle ?? 'Permission Mode' },
              ...CP_PERMS.map(([mode, icon, labelKey, , fallbackLabel]) => h(Button, {
                key: mode, small: true, pressed: policy.permission_mode === mode, disabled: busy,
                label: `${icon} ${t[labelKey] ?? fallbackLabel}`,
                testId: `picker-perm-${mode}`,
                onClick: () => applyPolicy({ permission_mode: mode }),
              }))),
            h('div', { className: 'as-muted', style: { fontSize: '11.5px', lineHeight: 1.4 } }, t[activePerm[3]] ?? activePerm[5]))),
        h('div', { className: 'as-muted', style: { fontSize: '11px', marginTop: '6px', paddingTop: '5px', borderTop: '1px solid var(--as-soft)', display: 'flex', justifyContent: 'space-between', gap: '8px' } },
          h('span', null, t.cockpitPickerKbdHint ?? '↑↓ Navigate · Enter Select · ←→ Agent · Esc Close'),
          h('span', { className: 'as-mono' }, 'Alt+1..5')),
        feedback ? h('div', { className: 'as-note as-row', 'data-tone': feedback.tone, style: { marginTop: '6px', fontSize: '12px', flexWrap: 'wrap' }, 'data-testid': 'picker-feedback' },
          h('span', { className: 'as-grow' }, feedback.text),
          feedback.forkOffer ? h(Button, {
            label: `■ ${t.cockpitStopAndSwitchBtn ?? 'Stop & switch here'}`, small: true, danger: true, disabled: busy,
            testId: 'picker-stop-switch-btn',
            onClick: () => void applyPolicy({ ...feedback.forkOffer, stop_active: true, _closeOnSuccess: true }),
          }) : null,
          feedback.forkOffer && onForkSession ? h(Button, {
            label: `⚡ ${t.cockpitForkAndSwitchBtn ?? 'New session & switch'}`, small: true, variant: 'primary',
            testId: 'picker-fork-switch-btn',
            onClick: () => { setOpen(false); void onForkSession(feedback.forkOffer); },
          }) : null) : null) : null);
  };
}
