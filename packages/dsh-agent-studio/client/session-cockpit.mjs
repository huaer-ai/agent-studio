// v1.0/v1.1 In-Session Coding Cockpit Bar, T3-Style 3-in-1 Picker, Left Sidebar Badges & Quick Model Setup Modal.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `sc` / `SC_` prefix.
import { dictionary as scDictionary } from './i18n.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitLiveRunStrip } from './cockpit-run-strip.mjs';
import { createCockpitContextMeter } from './cockpit-context-meter.mjs';
import { usePromptQueueAutoDrain } from './cockpit-queue-drawer.mjs';
import { createWorkbenchSectionView, openSidebarWorkbench, subscribeCockpitChanged } from './sidebar-workbench.mjs';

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

export function createSessionCockpit({ React, call, isZh, readTimeoutMs, pollMs, getUiWorkspace, selectDshModel, forkDshSession, sendDshPrompt, openAgentsTab, useGlobalEvents, openRunsPanel }) {
  const h = React.createElement;
  const { useState, useEffect } = React;
  const { ScButton, ScProblem } = scCreateMiniPrimitives(React);
  const CockpitModelPicker = createCockpitModelPicker({ React, call, Button: ScButton, selectDshModel, openAgentsTab });
  const CockpitLiveRunStrip = createCockpitLiveRunStrip({ React, call, Button: ScButton });
  const CockpitContextMeter = createCockpitContextMeter({ React, call, Button: ScButton });
  const WorkbenchSectionView = createWorkbenchSectionView({ React, call, Button: ScButton, Problem: ScProblem });

  return function SessionEnvironment({ sessionId, useProjection }) {
    const [snapshot, setSnapshot] = useState(null);
    const [cockpit, setCockpit] = useState(null);
    const [drawer, setDrawer] = useState(null);
    const [pickerOpenTick, setPickerOpenTick] = useState(0);
    const dshSelection = useProjection?.('modelSelection')?.next ?? null;
    let dshTurnOpen = false;
    let dshHasTurns = false;
    try {
      const tb = useProjection?.('turnBoundary');
      dshTurnOpen = tb?.openTurnStartSeq !== null && tb?.openTurnStartSeq !== undefined;
      dshHasTurns = dshTurnOpen || tb?.lastTurnEndSeq != null || (tb?.turnCount ?? 0) > 0;
    } catch (err) { console.warn('session-cockpit: turnBoundary projection unavailable:', err?.message ?? err); }
    const events = useGlobalEvents?.() ?? { lastEventAt: 0, pendingApprovals: [] };
    const isTurnBusy = Boolean(dshTurnOpen || cockpit?.data?.active_run);
    usePromptQueueAutoDrain({ React, call, sessionId, isBusy: isTurnBusy, sendDshPrompt });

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
          const cockpitReq = call('session.cockpit.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs })
            .catch(err => { if (!ctrl.signal.aborted) console.warn('session-cockpit: cockpit status skipped:', err?.message ?? err); return null; });
          const target = await call('session.environment.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs });
          if (ctrl.signal.aborted) return;
          if (!target) {
            setSnapshot({ sessionId, target: null });
            const orch = await cockpitReq;
            if (!ctrl.signal.aborted && orch?.central_orchestrator) setCockpit({ sessionId, data: orch });
            else stopped = true;
            return;
          }
          stopped = Boolean(target.removed);
          setSnapshot({ sessionId, target });
          if (!target.removed && target.connected) {
            void cockpitReq.then(rich => { if (!ctrl.signal.aborted && rich?.workspace) setCockpit({ sessionId, data: rich }); });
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
      const offWb = subscribeCockpitChanged(ev => {
        if (ev.source === 'cockpit') return;
        if (!ev.sessionId || ev.sessionId === sessionId) void refreshCockpitStatus(ev.refreshDiff);
      });
      document.addEventListener('visibilitychange', refresh);
      globalThis.addEventListener?.('agent-studio:profile-quick-saved', onQuickSaved);
      void refresh();
      return () => {
        ctrl.abort(); clearTimeout(timer); offWb();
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

    const openSection = (name, opts = {}) => {
      if (openSidebarWorkbench(sessionId, name, opts)) { setDrawer(null); return; }
      setDrawer(cur => (cur === name ? null : name));
    };

    if (!target) {
      if (!rich?.central_orchestrator) return null;
      const cRuns = Array.isArray(rich.session_runs) ? rich.session_runs : [];
      if (cRuns.length === 0) return null;
      return h('div', {
        role: 'status', className: 'as-cockpit-dock', 'data-testid': 'super-agent-cockpit', style: {
          position: 'relative', boxSizing: 'border-box', margin: '0 auto',
          width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))', maxWidth: 'var(--dsh-composer-card-max-width,100%)',
          fontSize: 'calc(13px + var(--dsh-content-font-delta-secondary,0px))', lineHeight: 1.5, padding: '4px 12px',
        },
      },
        h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('strong', { style: { fontWeight: 550 } }, `⚡ ${t.cockpitSuperAgentDockTitle ?? tr('Super Agent 子任务编排', 'Super Agent Child Runs')}`),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', {
            type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'runs'),
            title: t.wbOpenSidebarHint ?? tr('在右侧边栏打开', 'Open in right sidebar'),
            onClick: () => openSection('runs'), 'data-testid': 'cockpit-runs-toggle',
          }, `${t.cockpitRunsBtn ?? tr('任务', 'Runs')} (${cRuns.length}) ↗`)),
        h(CockpitLiveRunStrip, { key: sessionId, t, activeRun: rich.active_run, sessionRuns: cRuns, onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel }),
        drawer === 'runs' ? h(WorkbenchSectionView, { section: 'runs', t, sessionId, ws: null, rich, sessionRuns: cRuns, onChanged: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel, onOpenSession: openRunSessionById, onClose: () => setDrawer(null) }) : null);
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
    const sbTip = label => `${label} · ${t.wbOpenSidebarHint ?? tr('点击在右侧边栏打开', 'Open in right sidebar')}`;
    const setupPillStyle = {
      font: 'inherit', fontSize: '11.5px', padding: '1px 8px', borderRadius: '999px', cursor: 'pointer', fontWeight: 600,
      border: '1px solid var(--dsw-alias-state-business-primary,#3b82c4)',
      background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary,#3b82c4) 14%, transparent)',
      color: 'inherit', whiteSpace: 'nowrap',
    };

    const openSpawnedSession = createdWs => {
      const uiWs = getUiWorkspace?.();
      if (createdWs?.dsh_workspace_id && uiWs?.openWorkspace) void uiWs.openWorkspace(createdWs.dsh_workspace_id);
    };
    const forkSessionWithPolicy = async offer => {
      const uiWs = getUiWorkspace?.();
      const targetWsId = ws?.dsh_workspace_id;
      if (!targetWsId) return;
      let nextSid = null;
      let forkedNative = false;
      if (sessionId && typeof forkDshSession === 'function') {
        try {
          const forked = await forkDshSession(sessionId);
          if (typeof forked === 'string' && forked) {
            nextSid = forked;
            forkedNative = true;
            if (typeof uiWs?.openSession === 'function') await uiWs.openSession(forked);
          }
        } catch (err) {
          console.warn('agent-studio: native session fork fell back to fresh session', err);
        }
      }
      if (!nextSid) {
        if (typeof uiWs?.openWorkspace === 'function') await uiWs.openWorkspace(targetWsId, sid => { nextSid = sid; });
        else if (typeof uiWs?.startSession === 'function') uiWs.startSession(targetWsId, { clearPreviousDraft: false });
      }
      const prov = offer?.backend === 'dsh' ? offer.dsh_provider : (offer?.backend ? `studio:${offer.backend}` : '');
      if (nextSid && forkedNative && offer?.backend) {
        try {
          await call('session.policy.set', {
            session_id: nextSid, backend: offer.backend, fork_carry_context: true,
            ...(offer.dsh_provider ? { dsh_provider: offer.dsh_provider } : {}),
            ...(offer.model ? { model: offer.model } : {}),
            ...(offer.reasoning_effort ? { reasoning_effort: offer.reasoning_effort } : {}),
          });
        } catch (err) { console.warn('agent-studio: forked session policy init skipped', err); }
      }
      if (nextSid && prov && offer?.model && typeof selectDshModel === 'function') {
        try { await selectDshModel({ sessionId: nextSid, provider: prov, model: offer.model, ...(offer.reasoning_effort ? { reasoningEffort: offer.reasoning_effort } : {}) }); }
        catch (err) { console.warn('agent-studio: fork session model select skipped', err); }
      }
    };

    return h('div', {
      role: 'status', className: 'as-cockpit-dock', 'data-testid': 'session-environment', style: {
        position: 'relative',
        boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))',
        maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: 'calc(12.5px + var(--dsh-content-font-delta-secondary,0px))',
        lineHeight: 1.45, padding: '4px 12px', borderRadius: 'var(--dsw-radius-md,8px)',
        background: ok ? undefined : `color-mix(in srgb, ${accent} 12%, transparent)`, overflowWrap: 'anywhere',
      },
    },
      ok && ws ? h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }) : null,
      h('div', { className: 'as-cockpit-bar' },
        h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: accent, flex: 'none' } }),
        h('strong', { style: { flex: 'none', fontWeight: 550 } }, status),
        target.removed ? null : h('bdi', { title: location, className: 'as-cockpit-loc' }, location),
        ws?.worktree?.branch ? h('button', {
          type: 'button', className: 'as-cockpit-link as-mono', title: sbTip(t.wbTabGit ?? 'Git'),
          onClick: () => openSection('diff'),
        }, `⎇ ${ws.worktree.branch}`) : null,
        diff && (diffAdds > 0 || diffDels > 0) ? h('button', {
          type: 'button', className: 'as-cockpit-link as-mono', 'data-testid': 'cockpit-diff-stat',
          title: sbTip(t.wbTabGit ?? 'Git'), onClick: () => openSection('diff'),
        },
          h('span', { style: { color: '#2e9d57' } }, `+${diffAdds}`), ' ',
          h('span', { style: { color: '#d6453d' } }, `-${diffDels}`)) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        ok && ws ? h('div', { className: 'as-cockpit-right' },
          h('nav', { className: 'as-cockpit-links', 'aria-label': t.wbTitle ?? 'Agent Studio Workbench' },
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'diff'),
              title: sbTip(t.wbTabGit ?? 'Git'), onClick: () => openSection('diff'), 'data-testid': 'cockpit-diff-toggle',
            }, diff && diffCount > 0 ? `${t.cockpitGitBtn ?? 'Git'}(${diffCount})` : (t.cockpitGitBtn ?? 'Git')),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'pr'),
              'data-warn': (rich?.pr_binding?.ci_state === 'failed' || rich?.pr_binding?.ci_state === 'failing') ? 'true' : undefined,
              title: sbTip(t.wbTabPr ?? 'PR'), onClick: () => openSection('pr'), 'data-testid': 'cockpit-pr-toggle',
            }, rich?.pr_binding ? `#${rich.pr_binding.pr_number}${(rich.pr_binding.ci_state === 'failed' || rich.pr_binding.ci_state === 'failing') ? '!' : ((rich.pr_binding.ci_state === 'passed' || rich.pr_binding.ci_state === 'passing') ? '✓' : '')}` : (t.cockpitPrBtn ?? 'PR')),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'preview'),
              title: sbTip(t.wbTabPreview ?? 'Preview'), onClick: () => openSection('preview'), 'data-testid': 'cockpit-preview-toggle',
            }, `${t.cockpitPreviewBtn ?? tr('预览', 'Preview')}${rich?.previews?.length ? `(${rich.previews.length})` : ''}`),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'terminal'),
              title: sbTip(t.wbTabShell ?? 'Shell'), onClick: () => openSection('terminal'), 'data-testid': 'cockpit-terminal-toggle',
            }, t.wbTabShell ?? 'Shell'),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'worktree'),
              title: sbTip(t.wbTabWorktree ?? 'Worktree'), onClick: () => openSection('worktree'), 'data-testid': 'cockpit-worktree-toggle',
            }, ws.worktree ? (t.worktreeSettle ?? tr('结算', 'Settle')) : (t.cockpitWorktreeBtn ?? tr('工作树', 'Worktree'))),
            sessionRuns.length > 0 ? h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'runs'),
              'data-warn': pendingRunsCount > 0 ? 'true' : undefined,
              title: sbTip(t.wbTabRuns ?? 'Runs'), onClick: () => openSection('runs'), 'data-testid': 'cockpit-runs-toggle',
            }, `${pendingRunsCount > 0 ? '!' : ''}${t.cockpitRunsBtn ?? tr('任务', 'Runs')}(${sessionRuns.length})`) : null,
            ws.kind === 'sandbox' ? h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'verify'),
              title: sbTip(t.wbTabVerify ?? 'Verify :ro'), onClick: () => openSection('verify'), 'data-testid': 'cockpit-verify-toggle',
            }, ':ro') : null,
            h(CockpitContextMeter, {
              t, sessionId, meter: rich?.context_meter ?? null, pinned: Boolean(rich?.pinned),
              onPinnedChange: nextPinned => setCockpit(prev => (prev ? { ...prev, data: { ...prev.data, pinned: nextPinned } } : prev)),
              onCompact: typeof sendDshPrompt === 'function' ? () => sendDshPrompt(sessionId, '/compact', 'queue') : null,
              onOpenUsage: openRunsPanel,
            })),
          h(CockpitModelPicker, {
            key: sessionId, t, sessionId, rich, dshSelection, dshTurnOpen, dshHasTurns, openTick: pickerOpenTick, compact: true,
            onOpenSetup: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            onForkSession: ws?.dsh_workspace_id ? forkSessionWithPolicy : null,
            onPolicyChanged: res => {
              if (res?.policy) setCockpit(prev => (prev ? { ...prev, data: { ...prev.data, session_policy: res.policy } } : prev));
            },
          }),
          rich?.needs_model_setup && dshSelection?.provider ? h('button', {
            type: 'button', style: setupPillStyle,
            onClick: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            'data-testid': 'cockpit-quick-model',
          }, `⚡ ${t.cockpitSetupModel ?? tr('一键配模型', 'Set up models')}`) : null) : null),

      hint ? h('div', { style: { paddingInlineStart: 14 } }, hint) : null,

      ok && ws ? h(CockpitLiveRunStrip, {
        key: sessionId, t, activeRun: rich?.active_run ?? null, latestRun: rich?.latest_run ?? null, sessionRuns,
        onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel,
        onInspectRun: runId => openSection('runs', { runId }),
        onOpenAgents: openAgentsTab, onOpenPicker: () => setPickerOpenTick(n => n + 1),
      }) : null,

      drawer && ws ? h(WorkbenchSectionView, {
        section: drawer, t, sessionId, ws, rich, sessionRuns,
        onSendPrompt: typeof sendDshPrompt === 'function' ? (text, mode) => sendDshPrompt(sessionId, text, mode) : undefined,
        onOpenPrTab: () => openSection('pr'),
        onChanged: refreshDiff => refreshCockpitStatus(refreshDiff), onOpenRuns: openRunsPanel,
        onOpenSession: openRunSessionById, onSpawnedSession: openSpawnedSession, onClose: () => setDrawer(null),
      }) : null);
  };
}
