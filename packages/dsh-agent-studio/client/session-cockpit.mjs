// v1.0/v1.1 In-Session Coding Cockpit Bar, T3-Style 3-in-1 Picker, Left Sidebar Badges & Quick Model Setup Modal.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `sc` / `SC_` prefix.
import { dictionary as scDictionary } from './i18n.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitDiffDrawer } from './cockpit-diff-drawer.mjs';
import { createCockpitLiveRunStrip, createCockpitRunsDrawer } from './cockpit-run-strip.mjs';
import { createCockpitPrDrawer } from './cockpit-pr-drawer.mjs';
import { createPreviewDrawer } from './preview-ui.mjs';
import { createVerifierDrawer } from './verifier-ui.mjs';
import { createWorktreeSettleDrawer, createWorktreeSpawnDrawer } from './worktree-ui.mjs';

const scModalListeners = new Set();
let scModalState = null;

export function openQuickModelSetup(opts = {}) {
  scModalState = {
    open: true, hostId: opts.hostId ?? '', targetMode: opts.targetMode ?? 'auto',
    initialProvider: opts.initialProvider ?? null, ts: Date.now(),
  };
  for (const fn of scModalListeners) {
    try { fn(scModalState); } catch (err) { console.warn(err); }
  }
}

export function closeQuickModelSetup() {
  scModalState = null;
  for (const fn of scModalListeners) {
    try { fn(null); } catch (err) { console.warn(err); }
  }
}

function scCreateMiniPrimitives(React) {
  const h = React.createElement;
  function ScButton({ label, onClick, disabled, testId, variant, small, pressed, title, submit, danger }) {
    const cls = ['as-btn', variant && `as-btn-${variant}`, danger && 'as-btn-danger', small && 'as-btn-small'].filter(Boolean).join(' ');
    return h('button', {
      type: submit ? 'submit' : 'button', className: cls, disabled, onClick, title, 'data-testid': testId,
      ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }),
    }, label);
  }
  function ScProblem({ error, testId }) {
    const msg = error?.message || error?.code || String(error);
    return h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': testId }, msg);
  }
  return { ScButton, ScProblem };
}

export function createQuickModelSetupModal({ React, call, isZh, readTimeoutMs, onConfigured }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  const { ScButton, ScProblem } = scCreateMiniPrimitives(React);
  const QuickSetupCard = createQuickSetupCard({ React, call, Button: ScButton, Problem: ScProblem });

  return function QuickModelSetupModal() {
    const [modal, setModal] = useState(() => scModalState);
    const [fleet, setFleet] = useState({ hosts: [], profiles: [] });

    useEffect(() => {
      const listener = next => setModal(next);
      scModalListeners.add(listener);
      return () => { scModalListeners.delete(listener); };
    }, []);

    useEffect(() => {
      if (!modal?.open) return;
      let active = true;
      Promise.all([
        call('host.list', {}, { timeoutMs: readTimeoutMs }),
        call('profile.list', {}, { timeoutMs: readTimeoutMs }),
      ]).then(([hosts, profiles]) => {
        if (active) setFleet({ hosts: Array.isArray(hosts) ? hosts : [], profiles: Array.isArray(profiles) ? profiles : [] });
      }).catch(err => { void err; });
      const onKey = ev => { if (ev.key === 'Escape') closeQuickModelSetup(); };
      globalThis.addEventListener?.('keydown', onKey);
      return () => { active = false; globalThis.removeEventListener?.('keydown', onKey); };
    }, [modal?.open, modal?.ts]);

    if (!modal?.open) return null;
    const t = scDictionary();
    return h('div', {
      className: 'as-palette-backdrop', 'data-testid': 'studio-quick-setup-modal',
      onClick: ev => { if (ev.target === ev.currentTarget) closeQuickModelSetup(); },
    },
      h('div', {
        className: 'as-palette-dialog', role: 'dialog', 'aria-modal': 'true',
        style: { maxWidth: '680px', maxHeight: '86vh', padding: '14px', overflowY: 'auto' },
      },
        h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
        h('div', { className: 'as-head', style: { marginBottom: '8px' } },
          h('strong', { className: 'as-title as-grow' }, isZh() ? '会话内快速配置模型与网关密钥' : 'In-Session Model & Egress Key Setup'),
          h(ScButton, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: closeQuickModelSetup, testId: 'quick-modal-close' })),
        h(QuickSetupCard, {
          key: `${modal.ts}:${modal.initialProvider?.route ?? ''}`,
          t, hosts: fleet.hosts, profiles: fleet.profiles, defaultHostId: modal.hostId || '',
          defaultTargetMode: modal.targetMode || 'auto', initialProvider: modal.initialProvider ?? null, compact: true,
          onDone: async res => {
            const openedTs = modal.ts;
            onConfigured?.(res);
            setTimeout(() => { if (scModalState.ts === openedTs) closeQuickModelSetup(); }, 650);
          },
        })));
  };
}

export function createSidebarSessionBadge({ React, call, readTimeoutMs, useGlobalEvents, getDshWorkspaces }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  let sharedSnap = { hosts: [], workspaces: [], runs: [], fetchedAt: 0, inflight: null };
  const snapSubs = new Set();

  function fetchSharedFleet(force = false) {
    const now = Date.now();
    if (sharedSnap.inflight) return sharedSnap.inflight;
    if (!force && now - sharedSnap.fetchedAt < 4000) return Promise.resolve(sharedSnap);
    sharedSnap.inflight = Promise.all([
      call('host.list', {}, { timeoutMs: readTimeoutMs }).catch(err => { void err; return sharedSnap.hosts; }),
      call('workspace.list', { include_failed: true }, { timeoutMs: readTimeoutMs }).catch(err => { void err; return sharedSnap.workspaces; }),
      call('agent.list', {}, { timeoutMs: readTimeoutMs }).then(v => v?.runs ?? []).catch(err => { void err; return sharedSnap.runs; }),
    ]).then(([hosts, workspaces, runs]) => {
      sharedSnap = {
        hosts: Array.isArray(hosts) ? hosts : [],
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        runs: Array.isArray(runs) ? runs : [],
        fetchedAt: Date.now(),
        inflight: null,
      };
      for (const fn of snapSubs) {
        try { fn(sharedSnap); } catch (err) { console.warn(err); }
      }
      return sharedSnap;
    });
    return sharedSnap.inflight;
  }

  return function SidebarSessionBadge({ sessionId, useWorkspaces }) {
    const events = useGlobalEvents();
    const [fleet, setFleet] = useState(() => sharedSnap);
    const [, setWsTick] = useState(0);

    useEffect(() => {
      const listObs = getDshWorkspaces?.()?.list;
      if (typeof listObs?.subscribe !== 'function') return undefined;
      return listObs.subscribe(() => setWsTick(n => n + 1));
    }, []);

    useEffect(() => {
      if (events.mode === 'unauthorized') return;
      const onNext = next => setFleet(next);
      snapSubs.add(onNext);
      void fetchSharedFleet(events.lastEventAt > sharedSnap.fetchedAt);
      return () => { snapSubs.delete(onNext); };
    }, [events.lastEventAt, events.resyncSeq, events.mode]);

    if (!sessionId || events.mode === 'unauthorized') return null;
    const dshItems = getDshWorkspaces?.()?.list?.getSnapshot?.()?.items
      ?? (typeof useWorkspaces === 'function' ? useWorkspaces(s => s?.items) : null)
      ?? [];
    const ownerId = dshItems.find(it => Array.isArray(it?.sessionIds) && it.sessionIds.includes(sessionId))?.workspaceId;
    if (!ownerId) return null;
    const ws = fleet.workspaces.find(w => w?.dsh_workspace_id === ownerId);
    if (!ws) return null;
    const host = fleet.hosts.find(x => x?.host_id === ws.host_id);
    const hostLabel = host?.name ?? ws.host_id;
    const activeRun = fleet.runs.find(r => r?.session_id === sessionId && (r.state === 'running' || r.state === 'queued'));
    const hasApproval = Boolean(activeRun?.pending_approval_id) || (events.pendingApprovals ?? []).some(a => a?.session_id === sessionId);

    return h('span', {
      'data-testid': 'studio-sidebar-session-badge',
      title: `${ws.kind === 'sandbox' ? 'Sandbox' : 'Host'} · ${hostLabel}:${ws.remote_root}`,
      style: {
        display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', lineHeight: 1.2,
        padding: '1px 6px', borderRadius: '999px', maxWidth: '118px', flex: 'none',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22))',
        color: 'var(--dsw-alias-label-secondary, inherit)',
      },
    },
      h('span', { 'aria-hidden': true }, ws.kind === 'sandbox' ? '🔒' : '☁️'),
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, hostLabel),
      ws.worktree ? h('span', { 'aria-hidden': true }, '⎇') : null,
      hasApproval ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary,#d6453d)', fontWeight: 700 } }, '!')
        : activeRun ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 700 } }, '⚡') : null);
  };
}

export function createSessionCockpit({ React, call, isZh, readTimeoutMs, pollMs, getUiWorkspace, selectDshModel, openAgentsTab, useGlobalEvents, openRunsPanel }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  const { ScButton, ScProblem } = scCreateMiniPrimitives(React);
  const CockpitModelPicker = createCockpitModelPicker({ React, call, Button: ScButton, selectDshModel, openAgentsTab });
  const CockpitDiffDrawer = createCockpitDiffDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const CockpitLiveRunStrip = createCockpitLiveRunStrip({ React, call, Button: ScButton });
  const CockpitRunsDrawer = createCockpitRunsDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const CockpitPrDrawer = createCockpitPrDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const PreviewDrawer = createPreviewDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const VerifierDrawer = createVerifierDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const WorktreeSettleDrawer = createWorktreeSettleDrawer({ React, call, Button: ScButton, Problem: ScProblem });
  const WorktreeSpawnDrawer = createWorktreeSpawnDrawer({ React, call, Button: ScButton, Problem: ScProblem });

  return function SessionEnvironment({ sessionId, useProjection }) {
    const [snapshot, setSnapshot] = useState(null);
    const [cockpit, setCockpit] = useState(null);
    const [drawer, setDrawer] = useState(null);
    const dshSelection = useProjection?.('modelSelection')?.next ?? null;
    const events = useGlobalEvents?.() ?? { lastEventAt: 0, pendingApprovals: [] };

    useEffect(() => {
      setDrawer(null);
      setCockpit(null);
      if (!sessionId) return;
      const ctrl = new AbortController();
      let timer, pending = false, stopped = false;
      async function refresh() {
        if (stopped || pending || document.hidden) return;
        clearTimeout(timer); pending = true;
        try {
          const target = await call('session.environment.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs });
          if (ctrl.signal.aborted) return;
          if (!target) {
            setSnapshot({ sessionId, target: null });
            const orch = await call('session.cockpit.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs });
            if (!ctrl.signal.aborted && orch?.central_orchestrator) {
              setCockpit({ sessionId, data: orch });
            } else {
              stopped = true;
            }
            return;
          }
          stopped = Boolean(target.removed);
          setSnapshot({ sessionId, target });
          if (!target.removed && target.connected) {
            call('session.cockpit.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs })
              .then(rich => { if (!ctrl.signal.aborted && rich?.workspace) setCockpit({ sessionId, data: rich }); })
              .catch(err => { void err; });
          }
        } catch (error) {
          if (ctrl.signal.aborted) return;
          stopped = ['http-401', 'http-403', 'unauthorized'].includes(error.code);
          setSnapshot(prev => (!stopped && prev?.sessionId === sessionId ? { ...prev, unknown: true } : null));
        } finally {
          pending = false;
          if (!stopped && !ctrl.signal.aborted) timer = setTimeout(refresh, pollMs);
        }
      }
      const onQuickSaved = () => { void refresh(); };
      document.addEventListener('visibilitychange', refresh);
      globalThis.addEventListener?.('agent-studio:profile-quick-saved', onQuickSaved);
      void refresh();
      return () => {
        ctrl.abort(); clearTimeout(timer);
        document.removeEventListener('visibilitychange', refresh);
        globalThis.removeEventListener?.('agent-studio:profile-quick-saved', onQuickSaved);
      };
    }, [sessionId]);

    // Instant SSE-driven cockpit refresh on approval / run state changes (zero 3s polling lag!).
    useEffect(() => {
      if (!sessionId || !events.lastEventAt) return;
      call('session.cockpit.status', { session_id: sessionId }, { timeoutMs: readTimeoutMs })
        .then(rich => { if (rich?.workspace || rich?.central_orchestrator) setCockpit({ sessionId, data: rich }); })
        .catch(err => { void err; });
    }, [sessionId, events.lastEventAt, events.pendingApprovals?.length]);

    const target = snapshot?.sessionId === sessionId ? snapshot?.target : null;
    const rich = cockpit?.sessionId === sessionId ? cockpit?.data : null;
    const t = scDictionary();
    const tr = (zh, en) => (isZh() ? zh : en);
    const openRunSessionById = sid => { const uiWs = getUiWorkspace?.(); if (sid && uiWs?.openSession) void uiWs.openSession(sid); };
    const refreshCockpitStatus = async (refreshDiff = false) => {
      try {
        const fresh = await call('session.cockpit.status', { session_id: sessionId, ...(refreshDiff ? { refresh_diff: true } : {}) }, { timeoutMs: readTimeoutMs });
        if (fresh?.workspace || fresh?.central_orchestrator) setCockpit({ sessionId, data: fresh });
      } catch (err) {
        void err;
      }
    };

    if (!target) {
      if (!rich?.central_orchestrator) return null;
      const cRuns = Array.isArray(rich.session_runs) ? rich.session_runs : [];
      if (cRuns.length === 0) return null;
      return h('div', {
        role: 'status', className: 'as-cockpit-dock', 'data-testid': 'super-agent-cockpit', style: {
          position: 'relative', boxSizing: 'border-box', margin: '0 auto',
          width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))', maxWidth: 'var(--dsh-composer-card-max-width,100%)',
          fontSize: 'calc(13px + var(--dsh-content-font-delta-secondary,0px))', lineHeight: 1.5, padding: '5px 14px',
        },
      },
        h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
          h('strong', null, `⚡ ${t.cockpitSuperAgentDockTitle ?? tr('Super Agent 子任务编排', 'Super Agent Child Runs')}`),
          h('span', { style: { flex: '1 1 auto' } }),
          h(ScButton, { label: `⚡ ${t.cockpitRunsBtn ?? tr('运行', 'Runs')} (${cRuns.length})`, small: true, pressed: drawer === 'runs', onClick: () => setDrawer(d => (d === 'runs' ? null : 'runs')), testId: 'cockpit-runs-toggle' })),
        h(CockpitLiveRunStrip, { key: sessionId, t, activeRun: rich.active_run, sessionRuns: cRuns, onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel }),
        drawer === 'runs' ? h(CockpitRunsDrawer, { t, sessionRuns: cRuns, currentSessionId: sessionId, onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel, onOpenSession: openRunSessionById, onClose: () => setDrawer(null) }) : null);
    }
    const ws = rich?.workspace ?? null;
    const kind = target.kind === 'sandbox' ? tr('沙箱', 'Sandbox') : tr('远程目录', 'Remote folder');
    const location = `${kind} · ${target.host} / ${target.name}`;
    const ok = !snapshot.unknown && target.connected;
    const status = snapshot.unknown ? tr('连接状态未知', 'Connection unknown')
      : target.removed ? tr('工作区已移除', 'Workspace removed')
      : ok ? tr('已连接', 'Connected') : target.offline ? tr('主机离线', 'Host offline') : tr('工作区不可用', 'Workspace unavailable');
    const hint = ok ? null : !snapshot.unknown && target.offline
      ? tr('暂时无法发起新操作。已有任务可能仍在运行，重连后请先核对结果，勿重复发送。', 'New operations are blocked. Your task may still be running. Check the result after reconnecting before you retry.')
      : tr('请到「主机 → 工作区」检查后再继续。', 'Check Hosts → Workspaces before continuing.');
    const accent = ok ? 'var(--dsw-alias-state-success-primary,#2e9d57)' : 'var(--dsw-alias-state-warn-primary,#d19a1e)';

    const diff = rich?.diff_summary;
    const diffAdds = diff ? (diff.additions ?? diff.insertions ?? 0) : 0;
    const diffDels = diff ? (diff.deletions ?? 0) : 0;
    const diffCount = diff ? (diff.total_files ?? diff.files?.length ?? diff.changed_files ?? 0) : 0;
    const sessionRuns = Array.isArray(rich?.session_runs) ? rich.session_runs : [];
    const pendingRunsCount = sessionRuns.filter(r => Boolean(r?.pending_approval_id)).length;
    const sessTokens = sessionRuns.reduce((s, r) => s + ((r.usage_summary?.input_tokens ?? 0) + (r.usage_summary?.output_tokens ?? 0) || (r.usage_summary?.total_tokens ?? 0)), 0);
    const sessCost = sessionRuns.reduce((s, r) => s + (typeof r.usage_summary?.cost_usd === 'number' ? r.usage_summary.cost_usd : 0), 0);
    const sessUsageLabel = [
      sessTokens >= 1000 ? `${(sessTokens / 1000).toFixed(1)}k` : (sessTokens > 0 ? `${sessTokens}` : ''),
      sessCost > 0 ? `$${sessCost.toFixed(sessCost < 0.01 ? 4 : 3)}` : '',
    ].filter(Boolean).join(' · ');
    const toggleDrawer = name => setDrawer(cur => (cur === name ? null : name));
    const pillBtnStyle = active => ({
      font: 'inherit', fontSize: '11.5px', padding: '1px 8px', borderRadius: '999px', cursor: 'pointer',
      border: `1px solid ${active ? 'var(--dsw-alias-state-business-primary,#3b82c4)' : 'var(--dsw-alias-border-l2,rgba(128,128,128,.3))'}`,
      background: active ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary,#3b82c4) 14%, transparent)' : 'transparent',
      color: 'inherit', whiteSpace: 'nowrap',
    });

    const openSpawnedSession = createdWs => {
      const uiWs = getUiWorkspace?.();
      if (createdWs?.dsh_workspace_id && uiWs?.openWorkspace) void uiWs.openWorkspace(createdWs.dsh_workspace_id);
    };
    const forkSessionWithPolicy = async offer => {
      const uiWs = getUiWorkspace?.();
      const targetWsId = ws?.dsh_workspace_id;
      if (!targetWsId) return;
      let nextSid = null;
      if (typeof uiWs?.openWorkspace === 'function') await uiWs.openWorkspace(targetWsId, sid => { nextSid = sid; });
      else if (typeof uiWs?.startSession === 'function') uiWs.startSession(targetWsId, { clearPreviousDraft: false });
      const prov = offer?.backend === 'dsh' ? offer.dsh_provider : (offer?.backend ? `studio:${offer.backend}` : '');
      if (nextSid && prov && offer?.model && typeof selectDshModel === 'function') {
        try { await selectDshModel({ sessionId: nextSid, provider: prov, model: offer.model, ...(offer.reasoning_effort ? { reasoningEffort: offer.reasoning_effort } : {}) }); }
        catch (err) { console.warn('agent-studio: fork session model select skipped', err); }
      }
    };

    return h('div', {
      role: 'status', className: 'as-cockpit-dock', 'data-testid': 'session-environment', style: {
        position: 'relative',
        boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))',
        maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: 'calc(13px + var(--dsh-content-font-delta-secondary,0px))',
        lineHeight: 1.5, padding: '5px 14px', borderRadius: 'var(--dsw-radius-md,8px)',
        background: ok ? undefined : `color-mix(in srgb, ${accent} 12%, transparent)`, overflowWrap: 'anywhere',
      },
    },
      ok && ws ? h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }) : null,
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
        h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: accent, flex: 'none' } }),
        h('strong', { style: { flex: 'none', fontWeight: 550 } }, status),
        target.removed ? null : h('bdi', { title: location, style: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, location),
        ws?.worktree?.branch ? h('span', { style: { fontSize: '11.5px', opacity: 0.8, fontFamily: 'ui-monospace,monospace' } }, `⎇ ${ws.worktree.branch}`) : null,
        diff && (diffAdds > 0 || diffDels > 0) ? h('span', {
          style: { fontSize: '11.5px', fontFamily: 'ui-monospace,monospace' }, 'data-testid': 'cockpit-diff-stat',
        },
          h('span', { style: { color: '#2e9d57' } }, `+${diffAdds}`), ' ',
          h('span', { style: { color: '#d6453d' } }, `-${diffDels}`)) : null,
        sessUsageLabel ? h('button', {
          type: 'button', style: { ...pillBtnStyle(drawer === 'runs'), fontFamily: 'ui-monospace,monospace' },
          title: t.cockpitUsagePillHint ?? 'Session token & cost usage (click to inspect runs)',
          onClick: () => toggleDrawer('runs'), 'data-testid': 'cockpit-usage-pill',
        }, `🪙 ${sessUsageLabel}`) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        ok && ws ? h('div', { style: { display: 'inline-flex', gap: '5px', alignItems: 'center', flexWrap: 'wrap' } },
          h(CockpitModelPicker, {
            key: sessionId, t, sessionId, rich, dshSelection,
            onOpenSetup: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            onForkSession: ws?.dsh_workspace_id ? forkSessionWithPolicy : null,
            onPolicyChanged: res => {
              if (res?.policy) setCockpit(prev => (prev ? { ...prev, data: { ...prev.data, session_policy: res.policy } } : prev));
            },
          }),
          rich?.needs_model_setup ? h('button', {
            type: 'button', style: { ...pillBtnStyle(true), fontWeight: 600 },
            onClick: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            'data-testid': 'cockpit-quick-model',
          }, `⚡ ${t.cockpitSetupModel ?? tr('一键配模型', 'Set up models')}`) : null,
          h('button', {
            type: 'button', style: pillBtnStyle(drawer === 'diff'), onClick: () => toggleDrawer('diff'), 'data-testid': 'cockpit-diff-toggle',
          }, diff ? `± ${diffCount}` : `± ${t.cockpitGitBtn ?? 'Git'}`),
          h('button', {
            type: 'button',
            style: {
              ...pillBtnStyle(drawer === 'pr'),
              ...(rich?.pr_binding?.ci_state === 'failed' ? { borderColor: 'var(--as-danger,#d6453d)', color: 'var(--as-danger,#d6453d)', fontWeight: 600 } : {}),
            },
            onClick: () => toggleDrawer('pr'), 'data-testid': 'cockpit-pr-toggle',
          }, rich?.pr_binding ? `🔀 #${rich.pr_binding.pr_number}${rich.pr_binding.ci_state === 'failed' ? ' !' : (rich.pr_binding.ci_state === 'passed' ? ' ✓' : '')}` : `🔀 ${t.cockpitPrBtn ?? 'PR'}`),
          sessionRuns.length > 0 ? h('button', {
            type: 'button',
            style: {
              ...pillBtnStyle(drawer === 'runs'),
              ...(pendingRunsCount > 0 ? { borderColor: 'var(--as-danger,#d6453d)', color: 'var(--as-danger,#d6453d)', fontWeight: 600 } : {}),
            },
            onClick: () => toggleDrawer('runs'), 'data-testid': 'cockpit-runs-toggle',
          }, `${pendingRunsCount > 0 ? '!' : '⚡'} ${t.cockpitRunsBtn ?? tr('任务', 'Runs')} (${sessionRuns.length})`) : null,
          h('button', {
            type: 'button', style: pillBtnStyle(drawer === 'worktree'), onClick: () => toggleDrawer('worktree'), 'data-testid': 'cockpit-worktree-toggle',
          }, `🌿 ${ws.worktree ? (t.worktreeSettle ?? tr('结算', 'Settle')) : (t.cockpitWorktreeBtn ?? tr('工作树', 'Worktree'))}`),
          h('button', {
            type: 'button', style: pillBtnStyle(drawer === 'preview'), onClick: () => toggleDrawer('preview'), 'data-testid': 'cockpit-preview-toggle',
          }, `🌐 ${t.cockpitPreviewBtn ?? tr('预览', 'Preview')}${rich?.previews?.length ? ` (${rich.previews.length})` : ''}`),
          ws.kind === 'sandbox' ? h('button', {
            type: 'button', style: pillBtnStyle(drawer === 'verify'), onClick: () => toggleDrawer('verify'), 'data-testid': 'cockpit-verify-toggle',
          }, `🛡️ ${t.cockpitVerifyBtn ?? tr(':ro 验证', 'Verify :ro')}`) : null) : null),

      hint ? h('div', { style: { paddingInlineStart: 14 } }, hint) : null,

      ok && ws ? h(CockpitLiveRunStrip, {
        key: sessionId, t, activeRun: rich?.active_run ?? null, sessionRuns,
        onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel,
      }) : null,

      drawer === 'diff' && ws ? h(CockpitDiffDrawer, {
        t, workspaceId: ws.workspace_id, initialDiff: diff, diffSource: rich?.diff_source ?? null,
        onChanged: () => refreshCockpitStatus(true), onClose: () => setDrawer(null),
      }) : null,

      drawer === 'runs' && ws ? h(CockpitRunsDrawer, {
        t, sessionRuns, currentSessionId: sessionId, onActionDone: () => refreshCockpitStatus(false),
        onOpenRuns: openRunsPanel, onOpenSession: openRunSessionById, onClose: () => setDrawer(null),
      }) : null,

      drawer === 'worktree' && ws ? (ws.worktree
        ? h(WorktreeSettleDrawer, { t, workspace: ws, onDone: async () => {}, onClose: () => setDrawer(null) })
        : h(WorktreeSpawnDrawer, { t, workspace: ws, onDone: async () => {}, openSession: openSpawnedSession, onClose: () => setDrawer(null) })) : null,

      drawer === 'pr' && ws ? h(CockpitPrDrawer, {
        t, workspace: ws, initialBinding: rich?.pr_binding ?? null,
        onChanged: () => refreshCockpitStatus(false), onClose: () => setDrawer(null),
      }) : null,
      drawer === 'preview' && ws ? h(PreviewDrawer, { t, workspace: ws, onClose: () => setDrawer(null) }) : null,
      drawer === 'verify' && ws && ws.kind === 'sandbox' ? h(VerifierDrawer, { t, workspace: ws, onClose: () => setDrawer(null) }) : null);
  };
}
