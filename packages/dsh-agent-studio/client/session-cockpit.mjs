// v1.0/v1.1 In-Session Coding Cockpit Bar, T3-Style 3-in-1 Picker & Left Sidebar Badges.
// Inlined into workspaces-tab.mjs via assets.mjs; top-level identifiers use `sc` / `SC_` prefix.
import { dictionary as scDictionary } from './i18n.mjs';
import { createCockpitModelPicker } from './cockpit-picker.mjs';
import { createCockpitLiveRunStrip } from './cockpit-run-strip.mjs';
import { createCockpitContextMeter } from './cockpit-context-meter.mjs';
import { usePromptQueueAutoDrain } from './cockpit-queue-drawer.mjs';
import { createWorkbenchSectionView, openSidebarWorkbench, subscribeCockpitChanged, wbIsTerminalDemoted, wbSubscribeTerminalDemoted } from './sidebar-workbench.mjs';
import { createAutoCheckDockPill, createAutoCheckFailureStrip } from './mission-board-ui.mjs';
import { createSuperAgentPatrolControls } from './patrol-controls.mjs';
import { createSuperAgentBriefing } from './super-agent-briefing.mjs';
import { openQuickModelSetup, closeQuickModelSetup, createQuickModelSetupModal } from './cockpit-quick-setup-modal.mjs';
export { openQuickModelSetup, closeQuickModelSetup, createQuickModelSetupModal };
export { createSidebarSessionBadge } from './sidebar-session-badge.mjs';

function scCreateMiniPrimitives(React) {
  const h = React.createElement;
  function ScButton({ label, onClick, disabled, testId, variant, small, pressed, title, submit, danger, ariaLabel }) {
    const cls = ['as-btn', variant && `as-btn-${variant}`, danger && 'as-btn-danger', small && 'as-btn-small'].filter(Boolean).join(' ');
    return h('button', { type: submit ? 'submit' : 'button', className: cls, disabled, onClick, title, 'aria-label': ariaLabel, 'data-testid': testId, ...(pressed === undefined ? {} : { 'aria-pressed': String(pressed) }) }, label);
  }
  function ScProblem({ error, testId }) {
    return h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': testId }, error?.message || error?.code || String(error));
  }
  return { ScButton, ScProblem };
}

export function createSessionCockpit({ React, call, isZh, readTimeoutMs, pollMs, getUiWorkspace, selectDshModel, forkDshSession, sendDshPrompt, openAgentsTab, openStudioTab, onStartSuperAgent, useGlobalEvents, openRunsPanel }) {
  const h = React.createElement;
  const { useState, useEffect, useRef = init => ({ current: init }) } = React;
  const { ScButton, ScProblem } = scCreateMiniPrimitives(React);
  const CockpitModelPicker = createCockpitModelPicker({ React, call, Button: ScButton, selectDshModel, openAgentsTab });
  const CockpitLiveRunStrip = createCockpitLiveRunStrip({ React, call, Button: ScButton });
  const CockpitContextMeter = createCockpitContextMeter({ React, call, Button: ScButton });
  const WorkbenchSectionView = createWorkbenchSectionView({ React, call, Button: ScButton, Problem: ScProblem });
  const AutoCheckDockPill = createAutoCheckDockPill({ React, call });
  const AutoCheckFailureStrip = createAutoCheckFailureStrip({ React, Button: ScButton });
  const SuperAgentPatrolControls = createSuperAgentPatrolControls({ React, call, isZh, readTimeoutMs, sendDshPrompt });
  const SuperAgentBriefing = createSuperAgentBriefing({ React, call, isZh, readTimeoutMs, sendDshPrompt });

  return function SessionEnvironment({ sessionId, useProjection }) {
    const [snapshot, setSnapshot] = useState(null);
    const [cockpit, setCockpit] = useState(null);
    const [drawer, setDrawer] = useState(null);
    const [pendingPort, setPendingPort] = useState(null);
    const [pickerOpenTick, setPickerOpenTick] = useState(0);
    const [acState, setAcState] = useState(null);
    const [acDismissedAt, setAcDismissedAt] = useState(null);
    const seenMissionIdsRef = useRef(new Set());
    const seenAssistantSidebarRef = useRef(new Set());
    const cockpitSeqRef = useRef(0);
    const cockpitAliveRef = useRef(true);
    const dshSelection = useProjection?.('modelSelection')?.next ?? null;
    // F-P2-3: Call React hook unconditionally outside try/catch.
    const tb = typeof useProjection === 'function' ? useProjection('turnBoundary') : null;
    const dshAgentPreset = typeof useProjection === 'function' ? useProjection('agentPreset') : undefined;
    const prevPresetRef = useRef(dshAgentPreset);
    const dshTurnOpen = tb?.openTurnStartSeq !== null && tb?.openTurnStartSeq !== undefined;
    const dshHasTurns = dshTurnOpen || tb?.lastTurnEndSeq != null || (tb?.turnCount ?? 0) > 0;
    const events = useGlobalEvents?.() ?? { lastEventAt: 0, pendingApprovals: [] };
    const eventsModeRef = useRef(events.mode ?? 'idle');
    eventsModeRef.current = events.mode ?? 'idle';
    const rawCockpitTick = events.topicAt
      ? Math.max(events.topicAt.run ?? 0, events.topicAt.workspace ?? 0, events.topicAt.pr ?? 0, events.topicAt.preview ?? 0, events.topicAt.mission ?? 0, events.topicAt.host ?? 0, events.topicAt.assistant ?? 0, events.topicAt.workflow ?? 0)
      : (events.lastEventAt ?? 0);
    const cockpitTopicTick = rawCockpitTick + (events.resyncSeq ?? 0);
    const isTurnBusy = Boolean(dshTurnOpen || cockpit?.data?.active_run);
    usePromptQueueAutoDrain({ React, call, sessionId, isBusy: isTurnBusy, sendDshPrompt });

    useEffect(() => {
      cockpitAliveRef.current = true;
      return () => { cockpitAliveRef.current = false; };
    }, [sessionId]);

    useEffect(() => {
      setDrawer(null);
      setPendingPort(null);
      setCockpit(null);
      if (!sessionId) return;
      const ctrl = new AbortController();
      let timer, pending = false, stopped = false;
      async function refresh() {
        if (stopped || pending || document.hidden) return;
        clearTimeout(timer); pending = true;
        try {
          const seq = ++cockpitSeqRef.current;
          const cockpitReq = call('session.cockpit.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs })
            .then(value => ({ ok: true, value }))
            .catch(err => {
              if (!ctrl.signal.aborted) console.warn('session-cockpit: cockpit status skipped:', err?.message ?? err);
              return { ok: false, error: err };
            });
          const target = await call('session.environment.status', { session_id: sessionId }, { signal: ctrl.signal, timeoutMs: readTimeoutMs });
          if (ctrl.signal.aborted) return;
          if (!target) {
            setSnapshot({ sessionId, target: null });
            const orchRes = await cockpitReq;
            if (ctrl.signal.aborted || cockpitSeqRef.current !== seq) return;
            if (orchRes.ok) {
              if (orchRes.value?.central_orchestrator) setCockpit({ sessionId, data: orchRes.value });
              else stopped = true;
            } else if (['http-401', 'http-403', 'unauthorized'].includes(orchRes.error?.code)) {
              stopped = true;
            }
            return;
          }
          stopped = Boolean(target.removed);
          setSnapshot({ sessionId, target });
          if (!target.removed && target.connected) {
            void cockpitReq.then(richRes => { if (!ctrl.signal.aborted && cockpitSeqRef.current === seq && richRes.ok && richRes.value?.workspace) setCockpit({ sessionId, data: richRes.value }); });
          }
        } catch (error) {
          if (ctrl.signal.aborted) return;
          stopped = ['http-401', 'http-403', 'unauthorized'].includes(error.code);
          setSnapshot(prev => (!stopped && prev?.sessionId === sessionId ? { ...prev, unknown: true } : null));
        } finally {
          pending = false;
          const nextDelay = eventsModeRef.current === 'live' ? Math.max(9000, pollMs) : pollMs;
          if (!stopped && !ctrl.signal.aborted) timer = setTimeout(refresh, nextDelay);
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

    const lastTickRef = useRef(cockpitTopicTick);
    const [terminalDemoted, setTerminalDemoted] = useState(() => wbIsTerminalDemoted());
    useEffect(() => wbSubscribeTerminalDemoted(setTerminalDemoted), []);
    // Topic-filtered + 180ms debounced SSE / live agentPreset refresh (guards session-switch double fetch UX-06).
    useEffect(() => {
      const presetChanged = prevPresetRef.current !== dshAgentPreset;
      prevPresetRef.current = dshAgentPreset;
      const tickChanged = cockpitTopicTick !== lastTickRef.current;
      lastTickRef.current = cockpitTopicTick;
      if (!sessionId || ((!cockpitTopicTick || !tickChanged) && !presetChanged)) return undefined;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let cancelled = false;
      const timer = setTimeout(() => {
        if (cancelled) return;
        const seq = ++cockpitSeqRef.current;
        call('session.cockpit.status', { session_id: sessionId }, { timeoutMs: readTimeoutMs, signal: ctrl?.signal })
          .then(rich => { if (!cancelled && cockpitAliveRef.current && cockpitSeqRef.current === seq && (rich?.workspace || rich?.central_orchestrator)) setCockpit({ sessionId, data: rich }); })
          .catch(err => { void err; });
      }, 180);
      timer.unref?.();
      return () => { cancelled = true; ctrl?.abort(); clearTimeout(timer); };
    }, [sessionId, cockpitTopicTick, events.pendingApprovals?.length, dshAgentPreset]);

    // Auto-reclaim Agent Studio's `Runs` workbench tab once when a new collaborative mission starts
    // (prevents DSH's native subagent manager tab from hiding MissionBoardCard & mid-flight steer).
    const activeMissionKey = (cockpit?.sessionId === sessionId && cockpit?.data?.central_orchestrator && Array.isArray(cockpit?.data?.fleet?.active_missions))
      ? cockpit.data.fleet.active_missions.map(m => m?.mission_id).filter(Boolean).join(',')
      : '';
    useEffect(() => {
      if (!sessionId || !activeMissionKey) return undefined;
      const ids = activeMissionKey.split(',');
      let hasNew = false;
      for (const id of ids) {
        if (!seenMissionIdsRef.current.has(id)) { seenMissionIdsRef.current.add(id); hasNew = true; }
      }
      if (!hasNew) return undefined;
      const t = setTimeout(() => { openSidebarWorkbench(sessionId, 'runs', {}); }, 450);
      return () => clearTimeout(t);
    }, [sessionId, activeMissionKey]);

    const target = snapshot?.sessionId === sessionId ? snapshot?.target : null;
    const rich = cockpit?.sessionId === sessionId ? cockpit?.data : null;
    const isSuperAgentReady = Boolean(!target && rich?.central_orchestrator && rich?.is_super_agent);
    useEffect(() => {
      if (!sessionId || !isSuperAgentReady || seenAssistantSidebarRef.current.has(sessionId)) return undefined;
      if (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth < 960) return undefined;
      const timer = setTimeout(() => {
        if (openSidebarWorkbench(sessionId, 'assistant', {})) seenAssistantSidebarRef.current.add(sessionId);
      }, 220);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [sessionId, isSuperAgentReady]);
    const t = scDictionary();
    const tr = (zh, en) => (isZh() ? zh : en);
    const openRunSessionById = sid => { const uiWs = getUiWorkspace?.(); if (sid && uiWs?.openSession) void uiWs.openSession(sid); };
    const openSpawnedSession = createdWs => {
      const uiWs = getUiWorkspace?.();
      if (createdWs?.dsh_workspace_id && uiWs?.openWorkspace) void uiWs.openWorkspace(createdWs.dsh_workspace_id);
    };
    const refreshCockpitStatus = async (refreshDiff = false) => {
      const seq = ++cockpitSeqRef.current;
      try {
        const fresh = await call('session.cockpit.status', { session_id: sessionId, ...(refreshDiff ? { refresh_diff: true } : {}) }, { timeoutMs: readTimeoutMs });
        if (cockpitAliveRef.current && cockpitSeqRef.current === seq && (fresh?.workspace || fresh?.central_orchestrator)) setCockpit({ sessionId, data: fresh });
      } catch (err) { void err; }
    };

    const openSection = (name, opts = {}) => {
      if (openSidebarWorkbench(sessionId, name, opts)) { setDrawer(null); return; }
      setDrawer(cur => (cur === name ? null : name));
    };

    if (!target) {
      if (!rich?.central_orchestrator) return null;
      const cRuns = Array.isArray(rich.session_runs) ? rich.session_runs : [];
      const fleet = rich.fleet ?? null;
      if (rich.resident_plain_session && !rich.is_super_agent) {
        return h('div', {
          role: 'status', className: 'as-cockpit-dock', 'data-testid': 'super-agent-plain-guard',
          style: { position: 'relative', boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))', maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: '12px', lineHeight: 1.4, padding: '6px 10px', borderColor: 'rgba(234,179,8,.45)' },
        },
          globalThis.document?.head?.querySelector?.('link[data-agent-studio-css]') ? null : h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px 8px', flexWrap: 'wrap', minWidth: 0 } },
            h('span', { className: 'as-dot', 'data-tone': 'warn', style: { flex: 'none' } }),
            h('strong', { style: { fontWeight: 550 } }, t.saPlainGuardTitle ?? tr('当前处于个人助手工作区的普通本地会话', 'Plain local session inside Personal Assistant workspace')),
            h('span', { className: 'as-muted', style: { fontSize: '11.5px', flex: '1 1 220px' } }, t.saPlainGuardHint ?? tr('未启用 Super Agent 总控预设与中央宿主写入隔离。', 'Default local preset active instead of Super Agent.')),
            onStartSuperAgent ? h(ScButton, { label: t.saPlainSwitchBtn ?? tr('切到个人助手（Super Agent）', 'Switch to Personal Assistant'), small: true, variant: 'primary', testId: 'switch-to-super-agent', onClick: () => void onStartSuperAgent({}) }) : null,
            onStartSuperAgent ? h(ScButton, { label: t.saPlainNewThreadBtn ?? tr('新建总控对话', 'New Super Agent Thread'), small: true, variant: 'ghost', testId: 'new-super-agent-thread', onClick: () => void onStartSuperAgent({ newThread: true }) }) : null));
      }
      if (!rich.is_super_agent && cRuns.length === 0) return null;
      const costTone = fleet?.hard_budget_reached ? 'bad' : (fleet?.soft_budget_reached ? 'warn' : undefined);
      const effCost = Number(fleet?.effective_cost_usd ?? fleet?.fleet_cost_usd ?? 0);
      const hardCap = fleet?.hard_cost_usd === undefined ? 25 : Number(fleet.hard_cost_usd);
      const costText = fleet ? (hardCap > 0 ? `$${effCost.toFixed(2)}/$${hardCap}` : `${tr('本月', 'Month')} $${effCost.toFixed(2)}`) : '';
      const hostTone = fleet && fleet.hosts_ready > 0 ? 'ok' : (fleet ? 'warn' : undefined);
      const fleetTitle = fleet ? [
        t.cockpitSuperAgentHosts ? t.cockpitSuperAgentHosts(fleet.hosts_ready, fleet.hosts_total) : `${fleet.hosts_ready}/${fleet.hosts_total} hosts`,
        t.cockpitSuperAgentWorkspaces ? t.cockpitSuperAgentWorkspaces(fleet.workspaces_connected, fleet.sandboxes_connected) : `${fleet.workspaces_connected} envs`,
        t.cockpitSuperAgentSlots ? t.cockpitSuperAgentSlots(fleet.active_runs, fleet.max_concurrent_runs) : `Slots ${fleet.active_runs}/${fleet.max_concurrent_runs}`,
        costText,
      ].filter(Boolean).join(' · ') : '';
      const activeMissions = Array.isArray(fleet?.active_missions) ? fleet.active_missions : [];
      const liveMissionLabel = activeMissions.length === 1
        ? `${activeMissions[0].kind === 'review_loop' ? tr('轮次', 'Round') : tr('阶段', 'Stage')} ${activeMissions[0].current_step ?? 1}/${activeMissions[0].total_steps ?? 1}${activeMissions[0].phase ? ` · ${activeMissions[0].phase}` : ''} · ${tr('纠偏', 'Steer')} ↗`
        : (activeMissions.length > 1 ? `${tr(`协作进行中 (${activeMissions.length})`, `Missions (${activeMissions.length})`)} · ${tr('纠偏', 'Steer')} ↗` : '');
      return h('div', {
        role: 'status', className: 'as-cockpit-dock', 'data-testid': 'super-agent-cockpit',
        style: { position: 'relative', boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))', maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: '12px', lineHeight: 1.4, padding: '4px 10px' },
      },
        globalThis.document?.head?.querySelector?.('link[data-agent-studio-css]') ? null : h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '3px 6px', flexWrap: 'wrap', minWidth: 0 } },
          h('span', { className: 'as-dot', 'data-tone': hostTone ?? 'ok', style: { flex: 'none' } }),
          h('strong', { style: { fontWeight: 550, whiteSpace: 'nowrap', flex: 'none' } }, t.cockpitSuperAgentDockTitle ?? tr('Super Agent 总控', 'Super Agent')),
          fleet ? h('span', { className: 'as-muted', title: fleetTitle, 'data-testid': 'super-agent-fleet-meta', style: { fontSize: '11.5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 } }, `${t.cockpitSuperAgentHosts ? t.cockpitSuperAgentHosts(fleet.hosts_ready, fleet.hosts_total) : `${fleet.hosts_ready}/${fleet.hosts_total}`} · ${t.cockpitSuperAgentWorkspaces ? t.cockpitSuperAgentWorkspaces(fleet.workspaces_connected, fleet.sandboxes_connected) : `${fleet.workspaces_connected}`} · ${t.cockpitSuperAgentSlots ? t.cockpitSuperAgentSlots(fleet.active_runs, fleet.max_concurrent_runs) : `${fleet.active_runs}/${fleet.max_concurrent_runs}`}`) : null,
          costText ? h('span', { className: 'as-chip as-mono', style: { flex: 'none' }, ...(costTone ? { 'data-tone': costTone } : {}), 'data-testid': 'super-agent-budget-chip' }, costText) : null,
          liveMissionLabel ? h('button', { type: 'button', className: 'as-cockpit-link', 'data-testid': 'super-agent-live-mission-pill', style: { flex: 'none', whiteSpace: 'nowrap', color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 }, title: activeMissions[0]?.title || '', onClick: () => openSection('runs') }, liveMissionLabel) : null,
          h('span', { style: { flex: '1 1 auto' } }),
          h(SuperAgentPatrolControls, { sessionId, attentionCount: Number(events.summary?.assistant?.urgent_triage || 0) + Number(events.summary?.assistant?.action_triage || 0) + Number(events.summary?.assistant?.sleeping_checkpoints || 0) + Number(events.summary?.assistant?.waiting_human || 0) + Number(events.summary?.assistant?.blocked || 0), eventTick: events.topicAt?.assistant ?? 0 }),
          h('button', { type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'assistant'), style: { flex: 'none', whiteSpace: 'nowrap', fontWeight: 550 }, title: t.wbOpenSidebarHint ?? tr('在右侧边栏打开助手面板', 'Open assistant drawer in right sidebar'), onClick: () => openSection('assistant'), 'data-testid': 'super-agent-muse-toggle' }, tr('助手侧栏', 'Assistant')),
          h('button', { type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'runs'), style: { flex: 'none', whiteSpace: 'nowrap' }, title: t.wbOpenSidebarHint ?? tr('在右侧边栏打开', 'Open in right sidebar'), onClick: () => openSection('runs'), 'data-testid': 'cockpit-runs-toggle' }, `${t.wbTabRuns ?? tr('任务', 'Runs')}${cRuns.length > 0 ? ` (${cRuns.length})` : ''} ↗`),
          openStudioTab ? h('button', { type: 'button', className: 'as-cockpit-link', style: { flex: 'none', whiteSpace: 'nowrap' }, onClick: () => openStudioTab('work'), 'data-testid': 'super-agent-work-link' }, `${t.whNavAllTasks ?? tr('项目任务', 'Tasks')} ↗`) : null,
          openStudioTab ? h('button', { type: 'button', className: 'as-cockpit-link', style: { flex: 'none', whiteSpace: 'nowrap' }, onClick: () => openStudioTab('workspaces'), 'data-testid': 'super-agent-fleet-link' }, `${t.cockpitSuperAgentFleetBtn ?? tr('舰队', 'Fleet')} ↗`) : null),
        h(SuperAgentBriefing, {
          sessionId,
          eventTick: events.topicAt ? Math.max(events.topicAt.assistant ?? 0, events.topicAt.workflow ?? 0, events.topicAt.run ?? 0) : cockpitTopicTick,
          onOpenSession: openRunSessionById,
          onOpenWorkspace: async (dshWsId, workspaceId) => {
            const uiWs = getUiWorkspace?.();
            if (workspaceId) {
              try {
                const fresh = await call('workspace.get', { workspace_id: workspaceId }, { timeoutMs: readTimeoutMs });
                if (!fresh || fresh.state !== 'ready' || fresh.connection?.state !== 'connected' || !fresh.dsh_workspace_id) {
                  openStudioTab?.('workspaces');
                  return;
                }
                if (uiWs?.openWorkspace) { void uiWs.openWorkspace(fresh.dsh_workspace_id); return; }
              } catch (err) {
                console.warn('session-cockpit: workspace check failed (fail-closed UX-08):', err?.message ?? err);
                openStudioTab?.('workspaces');
                return;
              }
            }
            if (dshWsId && uiWs?.openWorkspace) void uiWs.openWorkspace(dshWsId);
          },
          onOpenWorkflows: openStudioTab ? () => openStudioTab('workflows') : null,
          onOpenAssistantTab: openStudioTab ? () => openStudioTab('assistant') : null,
        }),
        cRuns.length > 0 ? h(CockpitLiveRunStrip, { key: sessionId, t, activeRun: rich.active_run, sessionRuns: cRuns, onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel, onInspectRun: runId => openSection('runs', { runId }) }) : null,
        drawer === 'runs' || drawer === 'assistant' ? h(WorkbenchSectionView, { section: drawer, t, sessionId, ws: null, rich, sessionRuns: cRuns, onChanged: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel, onOpenSession: openRunSessionById, onSpawnedSession: openSpawnedSession, onClose: () => setDrawer(null) }) : null);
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
      : tr('请到「工作台 → 工作区」检查后再继续。', 'Check Studio → Workspaces before continuing.');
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

    const forkSessionWithPolicy = async offer => {
      const uiWs = getUiWorkspace?.(), targetWsId = ws?.dsh_workspace_id;
      if (!targetWsId) return;
      let nextSid = null, forkedNative = false;
      if (sessionId && typeof forkDshSession === 'function') {
        try {
          const forked = await forkDshSession(sessionId);
          if (typeof forked === 'string' && forked) { nextSid = forked; forkedNative = true; if (typeof uiWs?.openSession === 'function') await uiWs.openSession(forked); }
        } catch (err) { console.warn('agent-studio: native session fork fell back to fresh session', err); }
      }
      if (!nextSid) {
        if (typeof uiWs?.openWorkspace === 'function') await uiWs.openWorkspace(targetWsId, sid => { nextSid = sid; });
        else if (typeof uiWs?.startSession === 'function') uiWs.startSession(targetWsId, { clearPreviousDraft: false });
      }
      const isHarnessOffer = typeof offer?.backend === 'string' && offer.backend.startsWith('harness:');
      const prov = offer?.backend === 'dsh'
        ? offer.dsh_provider
        : (isHarnessOffer ? 'studio:harness' : (offer?.backend ? `studio:${offer.backend}` : ''));
      const dshModelId = isHarnessOffer && offer?.model && !offer.model.includes('::')
        ? `${offer.backend.slice(8)}::${offer.model}`
        : offer?.model;
      if (nextSid && offer?.backend) {
        try {
          await call('session.policy.set', {
            session_id: nextSid, backend: offer.backend, ...(forkedNative ? { fork_carry_context: true } : {}),
            ...(offer.dsh_provider ? { dsh_provider: offer.dsh_provider } : {}),
            ...(offer.model ? { model: offer.model } : {}),
            ...(offer.reasoning_effort ? { reasoning_effort: offer.reasoning_effort } : {}),
          });
        } catch (err) { console.warn('agent-studio: forked session policy init skipped', err); }
      }
      if (nextSid && prov && dshModelId && typeof selectDshModel === 'function') {
        try { await selectDshModel({ sessionId: nextSid, provider: prov, model: dshModelId, ...(offer.reasoning_effort ? { reasoningEffort: offer.reasoning_effort } : {}) }); }
        catch (err) { console.warn('agent-studio: fork session model select skipped', err); }
      }
    };

    return h('div', {
      role: 'status', className: 'as-cockpit-dock', 'data-testid': 'session-environment', style: {
        position: 'relative', boxSizing: 'border-box', margin: '0 auto', width: 'calc(100% - 2 * var(--dsh-composer-side-clearance,16px))',
        maxWidth: 'var(--dsh-composer-card-max-width,100%)', fontSize: 'calc(12.5px + var(--dsh-content-font-delta-secondary,0px))',
        lineHeight: 1.45, padding: '4px 12px', borderRadius: 'var(--dsw-radius-md,8px)',
        background: ok ? undefined : `color-mix(in srgb, ${accent} 12%, transparent)`, overflowWrap: 'anywhere',
      },
    },
      ok && ws && !globalThis.document?.head?.querySelector?.('link[data-agent-studio-css]') ? h('link', { rel: 'stylesheet', href: '/agent-studio-assets/styles.css' }) : null,
      h('div', { className: 'as-cockpit-bar' },
        h('span', { 'aria-hidden': true, title: `${status} · ${location}`, style: { width: 7, height: 7, borderRadius: '50%', background: accent, flex: 'none' } }),
        h('strong', { className: 'as-cockpit-status-text', 'data-ok': String(ok), style: { flex: 'none', fontWeight: 550 } }, status),
        target.removed ? null : h('bdi', { title: location, className: 'as-cockpit-loc' }, location),
        ws?.worktree?.branch ? h('button', { type: 'button', className: 'as-cockpit-link as-mono', title: sbTip(t.wbTabGit ?? 'Git'), onClick: () => openSection('diff') }, `⎇ ${ws.worktree.branch}`) : null,
        diff && (diffAdds > 0 || diffDels > 0) ? h('button', { type: 'button', className: 'as-cockpit-link as-mono', 'data-testid': 'cockpit-diff-stat', title: sbTip(t.wbTabGit ?? 'Git'), onClick: () => openSection('diff') },
          h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${diffAdds}`), ' ', h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${diffDels}`)) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        ok && ws ? h('div', { className: 'as-cockpit-right' },
          h('nav', { className: 'as-cockpit-links', 'aria-label': t.wbTitle ?? 'Agent Studio Workbench' },
            h('button', { type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'diff'), title: sbTip(t.wbTabGit ?? 'Git'), onClick: () => openSection('diff'), 'data-testid': 'cockpit-diff-toggle' }, diff && diffCount > 0 ? `${t.cockpitGitBtn ?? 'Git'}(${diffCount})` : (t.cockpitGitBtn ?? 'Git')),
            h('button', { type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'pr'),
              'data-warn': (rich?.pr_binding?.ci_state === 'failed' || rich?.pr_binding?.ci_state === 'failing') ? 'true' : undefined,
              title: sbTip(t.wbTabPr ?? 'PR'), onClick: () => openSection('pr'), 'data-testid': 'cockpit-pr-toggle',
            }, rich?.pr_binding ? `#${rich.pr_binding.pr_number}${(rich.pr_binding.ci_state === 'failed' || rich.pr_binding.ci_state === 'failing') ? '!' : ((rich.pr_binding.ci_state === 'passed' || rich.pr_binding.ci_state === 'passing') ? '✓' : '')}` : (t.cockpitPrBtn ?? 'PR')),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'preview'),
              title: sbTip(t.wbTabPreview ?? 'Preview'), onClick: () => openSection('preview'), 'data-testid': 'cockpit-preview-toggle',
            }, `${t.wbTabPreview ?? tr('预览', 'Preview')}${rich?.previews?.length ? `(${rich.previews.length})` : ''}`),
            !terminalDemoted ? h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'terminal'),
              title: sbTip(t.wbTabShell ?? 'Shell'), onClick: () => openSection('terminal'), 'data-testid': 'cockpit-terminal-toggle',
            }, t.wbTabShell ?? 'Shell') : null,
            h('button', {
              type: 'button', className: 'as-cockpit-link as-cockpit-secondary', 'data-active': String(drawer === 'worktree'),
              title: sbTip(t.wbTabWorktree ?? 'Worktree'), onClick: () => openSection('worktree'), 'data-testid': 'cockpit-worktree-toggle',
            }, ws.worktree ? (t.worktreeSettle ?? tr('结算', 'Settle')) : (t.wbTabWorktree ?? tr('工作树', 'Worktree'))),
            sessionRuns.length > 0 ? h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-active': String(drawer === 'runs'),
              'data-warn': pendingRunsCount > 0 ? 'true' : undefined,
              title: sbTip(t.wbTabRuns ?? 'Runs'), onClick: () => openSection('runs'), 'data-testid': 'cockpit-runs-toggle',
            }, `${pendingRunsCount > 0 ? '!' : ''}${t.cockpitRunsBtn ?? tr('任务', 'Runs')}(${sessionRuns.length})`) : null,
            ws.kind === 'sandbox' ? h('button', {
              type: 'button', className: 'as-cockpit-link as-cockpit-secondary', 'data-active': String(drawer === 'verify'),
              title: sbTip(t.wbTabVerify ?? 'Verify :ro'), onClick: () => openSection('verify'), 'data-testid': 'cockpit-verify-toggle',
            }, ':ro') : null,
            h(AutoCheckDockPill, { t, workspaceId: ws.workspace_id, eventTick: `${events.topicAt?.run ?? 0}:${events.topicAt?.workspace ?? 0}:${events.resyncSeq ?? 0}`, onState: setAcState }),
            h(CockpitContextMeter, {
              t, sessionId,
              meter: rich?.context_meter ? {
                ...rich.context_meter,
                backend: (typeof dshSelection?.provider === 'string' && dshSelection.provider.startsWith('studio:') ? dshSelection.provider.slice(7) : (dshSelection?.provider ? 'dsh' : '')) || rich.context_meter.backend,
                model: (typeof dshSelection?.model === 'string' && dshSelection.model) || rich.context_meter.model,
              } : null,
              pinned: Boolean(rich?.pinned),
              onPinnedChange: (nextPinned, reqSid) => setCockpit(prev => (prev && (!reqSid || prev.sessionId === reqSid) ? { ...prev, data: { ...prev.data, pinned: nextPinned } } : prev)),
              onCompact: typeof sendDshPrompt === 'function' ? () => sendDshPrompt(sessionId, '/compact', 'queue') : null,
              onOpenSession: openRunSessionById,
              onOpenUsage: () => (typeof openStudioTab === 'function' ? openStudioTab('runs', { view: 'analytics' }) : openRunsPanel?.()),
            })),
          h(CockpitModelPicker, {
            key: sessionId, t, sessionId, rich, dshSelection, dshTurnOpen, dshHasTurns, openTick: pickerOpenTick, compact: true,
            onOpenSetup: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            onForkSession: ws?.dsh_workspace_id ? forkSessionWithPolicy : null,
            onPolicyChanged: (res, reqSid) => {
              if (res?.policy) setCockpit(prev => (prev && (!reqSid || prev.sessionId === reqSid) ? { ...prev, data: { ...prev.data, session_policy: res.policy } } : prev));
            },
          }),
          rich?.needs_model_setup ? h('button', {
            type: 'button', style: setupPillStyle,
            onClick: () => openQuickModelSetup({ hostId: rich.host_id ?? ws.host_id }),
            'data-testid': 'cockpit-quick-model',
          }, `${t.cockpitSetupModel ?? tr('一键配模型', 'Set up models')}`) : null) : null),

      hint ? h('div', { style: { paddingInlineStart: 14 } }, hint) : null,

      ok && ws && acState?.cfg?.enabled && acState?.cfg?.last_result?.passed === false && acDismissedAt !== acState.cfg.last_result.ran_at
        ? h(AutoCheckFailureStrip, {
            t, result: acState.cfg.last_result, running: Boolean(acState.running),
            onRunNow: acState.runNow,
            onSendPrompt: typeof sendDshPrompt === 'function' ? (text, mode, extra) => sendDshPrompt(sessionId, text, mode, extra) : undefined,
            onDismiss: () => setAcDismissedAt(acState.cfg.last_result.ran_at || 'dismissed'),
          }) : null,

      ok && ws ? h(CockpitLiveRunStrip, {
        key: sessionId, t, activeRun: rich?.active_run ?? null, latestRun: rich?.latest_run ?? null, sessionRuns,
        onActionDone: () => refreshCockpitStatus(false), onOpenRuns: openRunsPanel,
        onInspectRun: runId => openSection('runs', { runId }),
        onOpenAgents: openAgentsTab, onOpenPicker: () => setPickerOpenTick(n => n + 1),
      }) : null,

      drawer && ws ? h(WorkbenchSectionView, {
        section: drawer, t, sessionId, ws, rich, sessionRuns, initialPreviewPort: pendingPort,
        onSendPrompt: typeof sendDshPrompt === 'function' ? (text, mode, extra) => sendDshPrompt(sessionId, text, mode, extra) : undefined,
        onOpenPrTab: () => openSection('pr'),
        onOpenPreviewPort: port => { setPendingPort(port ?? null); openSection('preview'); },
        onInspectRun: runId => openSection('runs', { runId }),
        onChanged: refreshDiff => refreshCockpitStatus(refreshDiff), onOpenRuns: openRunsPanel,
        onOpenSession: openRunSessionById, onSpawnedSession: openSpawnedSession, onClose: () => setDrawer(null),
      }) : null);
  };
}
