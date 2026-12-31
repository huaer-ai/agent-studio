// v1.5/v1.6 In-Session Live Turn Control Strip (Inline Approval, Steer/Input, Stop) & Structured Session/Subagent Run Tree Drawer.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `cr` / `CR_`.
import { createCockpitRunInspector } from './cockpit-run-inspector.mjs';
import { createCockpitQueueDrawer } from './cockpit-queue-drawer.mjs';
import { createMissionBoardCard, createRunRetryBar, createSuperAgentFleetCard } from './worktree-integrate-ui.mjs';

function crSafeHref(raw) { const s = typeof raw === 'string' ? raw.trim() : ''; return /^https?:\/\//i.test(s) ? s : null; }
function crOpId(prefix) { return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`; }
function crFormatDuration(startedAt, finishedAt, fallbackEnd = null, isLive = false) {
  const start = startedAt ? Date.parse(startedAt) : 0;
  if (!start || !Number.isFinite(start)) return '';
  const rawEnd = finishedAt ? Date.parse(finishedAt) : (isLive ? Date.now() : (fallbackEnd ? Date.parse(fallbackEnd) : NaN));
  if (!Number.isFinite(rawEnd)) return '';
  const sec = Math.max(0, Math.floor((rawEnd - start) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
}
function crFormatUsage(u) {
  if (!u || typeof u !== 'object') return '';
  const tok = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) || (u.total_tokens ?? 0);
  const rep = typeof u.cost_usd === 'number' && u.cost_usd > 0 ? u.cost_usd : 0;
  const est = rep === 0 && typeof u.estimated_cost_usd === 'number' && u.estimated_cost_usd > 0 ? u.estimated_cost_usd : 0;
  const eff = rep + (rep > 0 && typeof u.estimated_cost_usd === 'number' && u.estimated_cost_usd > 0 ? u.estimated_cost_usd : 0);
  const cost = rep > 0 && u.estimated_cost_usd > 0 ? `~$${eff.toFixed(eff < 0.01 ? 4 : 3)}` : rep > 0 ? `$${rep.toFixed(rep < 0.01 ? 4 : 3)}` : est > 0 ? `~$${est.toFixed(est < 0.01 ? 4 : 3)}` : '';
  const tokStr = tok >= 1000 ? `${(tok / 1000).toFixed(1)}k tok` : (tok > 0 ? `${tok} tok` : '');
  return [tokStr, cost].filter(Boolean).join(' · ');
}
function crApprovalLabel(run, fallback) {
  const ap = run?.pending_approval;
  if (!ap || typeof ap !== 'object') return fallback || '';
  return [ap.tool_name || ap.tool || ap.kind || '', ap.summary || ap.command || ap.reason || ''].filter(Boolean).join(': ').slice(0, 140) || fallback || '';
}
function crCanInlineAllow(run) {
  const ap = run?.pending_approval;
  if (!ap || typeof ap !== 'object' || ap.truncated === true || ap.has_details === false) return false;
  return Boolean(ap.tool_name || ap.tool || ap.summary || ap.command);
}

function crBuildRunTree(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const byId = new Map(list.map(r => [r.run_id, { ...r, children: [] }]));
  const roots = [];
  for (const node of byId.values()) {
    if (node.parent_run_id && byId.has(node.parent_run_id)) {
      byId.get(node.parent_run_id).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export function createCockpitLiveRunStrip({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef = init => ({ current: init }) } = React;

  return function CockpitLiveRunStrip({ t, activeRun, latestRun = null, sessionRuns, onActionDone, onOpenRuns, onInspectRun, onOpenAgents = null, onOpenPicker = null }) {
    const [steerText, setSteerText] = useState('');
    const [busy, setBusy] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [expandedAp, setExpandedAp] = useState(null);
    const [denyTarget, setDenyTarget] = useState(null);
    const [denyReason, setDenyReason] = useState('');
    const [dismissedFailedId, setDismissedFailedId] = useState(null);
    const [, setTick] = useState(0);
    const retryOpIds = useRef(new Map());

    const runs = Array.isArray(sessionRuns) ? sessionRuns : [];
    const liveRun = (activeRun && (activeRun.state === 'running' || activeRun.state === 'starting'))
      ? activeRun
      : runs.find(r => r.state === 'running' || r.state === 'starting') ?? null;
    const pendingRuns = runs.filter(r => Boolean(r?.pending_approval_id));
    if (activeRun?.pending_approval_id && !pendingRuns.some(r => r.run_id === activeRun.run_id)) {
      pendingRuns.unshift(activeRun);
    }
    const failedRun = (!liveRun && pendingRuns.length === 0 && latestRun?.state === 'failed' && latestRun.run_id !== dismissedFailedId)
      ? latestRun : null;

    useEffect(() => {
      if (!liveRun) return undefined;
      const id = setInterval(() => setTick(n => n + 1), 1000);
      id.unref?.();
      return () => clearInterval(id);
    }, [liveRun?.run_id]);

    useEffect(() => { retryOpIds.current.clear(); }, [liveRun?.run_id]);

    const sendControl = async (key, payload, okMsg) => {
      if (busy) return false;
      setBusy(key); setFeedback(null);
      const scopePrefix = `${key}:${payload.run_id ?? ''}:${payload.command ?? ''}:${payload.approval_id ?? ''}:${payload.decision ?? ''}:`;
      const opScope = `${scopePrefix}${payload.text ?? ''}:${payload.reason ?? ''}`;
      let opId = retryOpIds.current.get(opScope);
      if (!opId) {
        for (const k of [...retryOpIds.current.keys()]) { if (k.startsWith(scopePrefix)) retryOpIds.current.delete(k); }
        opId = crOpId(key);
        retryOpIds.current.set(opScope, opId);
      }
      try {
        await call('agent.control', { op_id: opId, ...payload });
        retryOpIds.current.delete(opScope);
        if (okMsg) setFeedback({ tone: 'ok', text: okMsg });
        await onActionDone?.();
        return true;
      } catch (err) {
        setFeedback({ tone: 'bad', text: err?.message || err?.code || String(err) });
        return false;
      } finally {
        setBusy(null);
      }
    };

    // Keyboard Alt+Y / Alt+N quick approval when a single reviewable approval is waiting (never bare Y to prevent accidental approval).
    const inlineAllowKey = pendingRuns.length === 1 && crCanInlineAllow(pendingRuns[0]);
    useEffect(() => {
      if (!inlineAllowKey || busy) return undefined;
      const pr = pendingRuns[0];
      const onKey = ev => {
        if (ev.defaultPrevented || ev.isComposing || ev.metaKey || ev.ctrlKey || !ev.altKey) return;
        const target = ev.target;
        const tag = String(target?.tagName ?? '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
        const role = String(target?.getAttribute?.('role') ?? '').toLowerCase();
        if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return;
        if (typeof target?.closest === 'function' && target.closest('.as-term-screen, [role="textbox"], [role="dialog"], [aria-modal="true"]')) return;
        if (typeof globalThis.document?.querySelector === 'function' && globalThis.document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        if (ev.key === 'y' || ev.key === 'Y') {
          ev.preventDefault();
          void sendControl(`allow-${pr.run_id}`, { run_id: pr.run_id, command: 'approve', approval_id: pr.pending_approval_id, decision: 'allow' });
        } else if (ev.key === 'n' || ev.key === 'N') {
          ev.preventDefault();
          setDenyTarget(pr.run_id);
        }
      };
      globalThis.addEventListener?.('keydown', onKey);
      return () => { globalThis.removeEventListener?.('keydown', onKey); };
    }, [inlineAllowKey, pendingRuns[0]?.run_id, pendingRuns[0]?.pending_approval_id, busy]);

    if (!liveRun && pendingRuns.length === 0 && !failedRun) return null;

    const submitSteer = async ev => {
      ev?.preventDefault?.();
      const val = steerText.trim();
      if (!val || !liveRun || busy) return;
      const ok = await sendControl('steer', { run_id: liveRun.run_id, command: 'input', text: val }, t.cockpitSteerSent ?? 'Sent to running agent.');
      if (ok) setSteerText('');
    };

    const elapsed = liveRun ? crFormatDuration(liveRun.started_at, null, null, true) : '';
    const lastEvTs = liveRun ? Date.parse(liveRun.last_event_at || liveRun.started_at || '') : 0;
    const idleSec = liveRun && Number.isFinite(lastEvTs) && lastEvTs > 0 ? Math.max(0, Math.floor((Date.now() - lastEvTs) / 1000)) : 0;
    const stalled = Boolean(liveRun && idleSec >= 45);
    const usage = liveRun ? crFormatUsage(liveRun.usage_summary) : '';

    return h('div', { className: 'as-live-strip', 'data-testid': 'cockpit-live-strip' },
      ...pendingRuns.map(pr => {
        const inlineAllowOk = crCanInlineAllow(pr);
        const detail = crApprovalLabel(pr, t.cockpitApprovalNeedsReview ?? 'Open Runs to review full command details.');
        const fullText = pr.pending_approval?.detail_text || pr.pending_approval?.summary || '';
        const showDetail = expandedAp === pr.run_id;
        const denyingHere = denyTarget === pr.run_id;
        return h('div', {
          key: `ap:${pr.run_id}`, className: 'as-live-approval', style: { flexDirection: 'column', alignItems: 'stretch', gap: '4px' },
          'data-testid': `cockpit-inline-approval-${pr.run_id}`,
        },
          h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'wrap' } },
            h('span', { className: 'as-dot', 'data-tone': 'bad' }),
            h('strong', { style: { flex: 'none' } }, `${t.pendingApproval ?? 'Approval'} · ${pr.label || pr.backend}`),
            h('span', { className: 'as-mono as-name', title: fullText || detail }, detail),
            fullText && fullText.length > 60 ? h(Button, {
              label: showDetail ? '▾' : `▸ ${t.cockpitApprovalDetails ?? 'Details'}`, small: true, variant: 'ghost',
              onClick: () => setExpandedAp(cur => (cur === pr.run_id ? null : pr.run_id)),
              testId: `cockpit-approve-expand-${pr.run_id}`,
            }) : null,
            h('div', { className: 'as-actions', style: { flex: 'none' } },
              inlineAllowOk ? h(Button, {
                label: `✓ ${t.runApprove ?? 'Allow'} (Alt+Y)`, small: true, variant: 'primary', disabled: Boolean(busy),
                onClick: () => sendControl(`allow-${pr.run_id}`, { run_id: pr.run_id, command: 'approve', approval_id: pr.pending_approval_id, decision: 'allow' }),
                testId: `cockpit-approve-allow-${pr.run_id}`,
              }) : h(Button, {
                label: `🔍 ${t.cockpitApprovalReviewBtn ?? 'Review details'}`, small: true, variant: 'primary',
                onClick: () => onOpenRuns?.(), testId: `cockpit-approve-review-${pr.run_id}`,
              }),
              h(Button, {
                label: `✕ ${t.runDeny ?? 'Deny'}`, small: true, danger: true, disabled: Boolean(busy),
                onClick: () => {
                  if (denyingHere) {
                    const r = denyReason.trim();
                    setDenyTarget(null); setDenyReason('');
                    void sendControl(`deny-${pr.run_id}`, { run_id: pr.run_id, command: 'approve', approval_id: pr.pending_approval_id, decision: 'deny', ...(r ? { reason: r } : {}) });
                  } else { setDenyTarget(pr.run_id); }
                },
                testId: `cockpit-approve-deny-${pr.run_id}`,
              }))),
          showDetail && fullText ? h('pre', {
            className: 'as-ri-tool-out as-mono', style: { maxHeight: '140px', margin: 0, whiteSpace: 'pre-wrap' },
            'data-testid': `cockpit-approve-detail-${pr.run_id}`,
          }, fullText) : null,
          denyingHere ? h('form', {
            className: 'as-row', style: { gap: '4px', flexWrap: 'nowrap' },
            onSubmit: e => {
              e.preventDefault();
              const r = denyReason.trim();
              setDenyTarget(null); setDenyReason('');
              void sendControl(`deny-${pr.run_id}`, { run_id: pr.run_id, command: 'approve', approval_id: pr.pending_approval_id, decision: 'deny', ...(r ? { reason: r } : {}) });
            },
          },
            h('input', {
              className: 'as-input as-grow', style: { padding: '2px 8px', fontSize: '11.5px' },
              value: denyReason, placeholder: t.cockpitDenyReasonPlaceholder ?? 'Optional deny reason (Enter to confirm)…',
              onChange: e => setDenyReason(e.target.value), 'data-testid': `cockpit-deny-reason-${pr.run_id}`,
            }),
            h(Button, { label: t.runDeny ?? 'Deny', small: true, danger: true, submit: true, disabled: Boolean(busy), testId: `cockpit-deny-confirm-${pr.run_id}` }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => { setDenyTarget(null); setDenyReason(''); } })) : null);
      }),

      liveRun ? h('form', { className: 'as-row', style: { flexWrap: 'wrap', gap: '5px 6px' }, onSubmit: submitSteer },
        h('span', { className: 'as-dot as-pulse', 'data-tone': stalled ? 'warn' : 'ok' }),
        h('button', {
          type: 'button', className: 'as-chip as-mono',
          style: { flex: 'none', cursor: onInspectRun ? 'pointer' : 'default' },
          title: t.cockpitInspectBtn ?? 'Inspect live output',
          onClick: onInspectRun ? () => onInspectRun(liveRun.run_id) : undefined,
          'data-testid': 'cockpit-live-inspect-btn',
        }, `${liveRun.backend}${liveRun.model ? ` · ${liveRun.model.split('/').pop()}` : ''}${elapsed ? ` · ${elapsed}` : ''}${onInspectRun ? ' ↗' : ''}`),
        stalled ? h('span', {
          className: 'as-chip', 'data-tone': 'warn', style: { flex: 'none', fontSize: '11px' },
          'data-testid': 'cockpit-live-stalled',
        }, `⚠ ${typeof t.cockpitStalledHint === 'function' ? t.cockpitStalledHint(idleSec) : `Idle ${idleSec}s (possible rate limit)`}`) : null,
        liveRun.latest_step ? h('span', {
          className: 'as-chip as-mono as-live-step', 'data-tone': liveRun.latest_step.status === 'error' ? 'bad' : 'warn',
          title: `${liveRun.latest_step.name}${liveRun.latest_step.summary ? `: ${liveRun.latest_step.summary}` : ''}`,
          'data-testid': 'cockpit-live-step',
        }, `⚙ ${liveRun.latest_step.name}${liveRun.latest_step.summary ? ` · ${liveRun.latest_step.summary.slice(0, 32)}` : ''}`) : null,
        usage ? h('span', { className: 'as-muted as-mono', style: { flex: 'none' } }, usage) : null,
        h('input', {
          className: 'as-input as-grow', style: { padding: '3px 8px', fontSize: '12px', flex: '1 1 140px', minWidth: '110px' },
          value: steerText, disabled: Boolean(busy),
          placeholder: t.cockpitSteerPlaceholder ?? 'Steer / send input to running agent…',
          onChange: e => setSteerText(e.target.value), 'data-testid': 'cockpit-steer-input',
        }),
        h(Button, {
          label: t.runSendInput ?? 'Send', small: true, submit: true,
          disabled: Boolean(busy) || !steerText.trim(), testId: 'cockpit-steer-send',
        }),
        h(Button, {
          label: `■ ${t.cockpitStopRun ?? 'Stop'}`, small: true, danger: true, disabled: Boolean(busy),
          onClick: () => sendControl('stop', { run_id: liveRun.run_id, command: 'interrupt' }, t.cockpitRunStopped ?? 'Interrupt sent.'),
          testId: 'cockpit-stop-run',
        })) : null,

      failedRun ? h('div', {
        className: 'as-live-approval', style: { flexWrap: 'wrap', gap: '6px' }, 'data-testid': 'cockpit-failed-recovery',
      },
        h('span', { className: 'as-dot', 'data-tone': 'bad' }),
        h('strong', { style: { flex: 'none' } }, `${failedRun.backend}${failedRun.model ? ` · ${failedRun.model.split('/').pop()}` : ''}`),
        h('span', { className: 'as-name as-mono', style: { fontSize: '11.5px' }, title: failedRun.error || '' },
          (failedRun.error || `Exited (${failedRun.exit_code ?? 'failed'})`).slice(0, 140)),
        h('div', { className: 'as-actions', style: { flex: 'none' } },
          crSafeHref(failedRun.error_url) ? h('a', {
            href: crSafeHref(failedRun.error_url), target: '_blank', rel: 'noopener noreferrer',
            className: 'as-btn as-btn-small as-btn-primary', 'data-testid': 'cockpit-recovery-link',
          }, `🔗 ${t.cockpitRecoveryVerify ?? 'Verify / Open'} ↗`) : null,
          failedRun.error_kind === 'auth' && onOpenAgents ? h(Button, {
            label: `🔑 ${t.cockpitRecoveryAgents ?? 'Re-login'}`, small: true,
            onClick: () => onOpenAgents(), testId: 'cockpit-recovery-agents',
          }) : null,
          onOpenPicker ? h(Button, {
            label: `⇄ ${t.cockpitRecoverySwitch ?? 'Switch model'}`, small: true,
            onClick: () => onOpenPicker(), testId: 'cockpit-recovery-switch',
          }) : null,
          onInspectRun ? h(Button, {
            label: `🔍 ${t.cockpitInspectBtn ?? 'Logs'}`, small: true, variant: 'ghost',
            onClick: () => onInspectRun(failedRun.run_id), testId: 'cockpit-recovery-logs',
          }) : null,
          h(Button, {
            label: '×', small: true, variant: 'ghost',
            onClick: () => setDismissedFailedId(failedRun.run_id), testId: 'cockpit-recovery-dismiss',
          }))) : null,

      feedback ? h('div', { className: 'as-muted', style: { fontSize: '11.5px', color: feedback.tone === 'bad' ? 'var(--as-danger)' : 'var(--as-ok)' }, 'data-testid': 'cockpit-live-feedback' }, feedback.text) : null);
  };
}

export function createCockpitRunsDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const CockpitRunInspector = createCockpitRunInspector({ React, call, Button, Problem });
  const CockpitQueueDrawer = createCockpitQueueDrawer({ React, call, Button, Problem });
  const SuperAgentFleetCard = createSuperAgentFleetCard({ React, call, Button, Problem });
  const MissionBoardCard = createMissionBoardCard({ React, call, Button, Problem });
  const RunRetryBar = createRunRetryBar({ React, call, Button, Problem });

  return function CockpitRunsDrawer({ t, sessionRuns, workspaceId = null, fleet = null, eventTick = 0, initialRunId = null, onActionDone, onOpenRuns, onOpenSession, onOpenWorkspace, onSendPrompt, currentSessionId, onClose }) {
    const [inspectedRunId, setInspectedRunId] = useState(initialRunId);
    const [retryRunId, setRetryRunId] = useState(null);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [subTab, setSubTab] = useState('runs');
    const [runScope, setRunScope] = useState('session');
    const [fleetResume, setFleetResume] = useState(null);
    const [missions, setMissions] = useState([]);
    const [queueCount, setQueueCount] = useState(0);

    useEffect(() => {
      if (initialRunId) { setSubTab('runs'); setInspectedRunId(initialRunId); }
    }, [initialRunId]);

    useEffect(() => {
      if (!currentSessionId) { setQueueCount(0); return undefined; }
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let alive = true, timer = null;
      const fire = () => {
        call('queue.list', { session_id: currentSessionId }, { signal: ctrl?.signal })
          .then(res => { if (alive && Array.isArray(res?.items)) setQueueCount(res.items.length); })
          .catch(err => { if (!ctrl?.signal?.aborted && err?.code !== 'unknown-method') console.warn('agent-studio: queue.list badge skipped:', err?.message ?? err); });
      };
      if (eventTick) { timer = setTimeout(fire, 250); timer.unref?.(); } else fire();
      return () => { alive = false; if (timer !== null) clearTimeout(timer); ctrl?.abort(); };
    }, [currentSessionId, eventTick]);

    const loadFleetResume = async (isAlive = () => true, signal = null) => {
      if (!fleet) return;
      try {
        const res = await call('super_agent.resume', { limit: 30 }, { signal });
        if (res && isAlive()) setFleetResume(res);
      } catch (err) {
        if (!signal?.aborted) console.warn('agent-studio: super_agent.resume load skipped:', err?.message ?? err);
      }
    };

    useEffect(() => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let alive = true, timer = null;
      const fire = () => {
        if (fleet) void loadFleetResume(() => alive, ctrl?.signal);
        else call('mission.list', { include_finished: false, limit: 4 }, { signal: ctrl?.signal }).then(res => { if (alive && Array.isArray(res?.missions)) setMissions(res.missions); }).catch(err => { if (!ctrl?.signal?.aborted) console.warn('agent-studio: mission.list skipped:', err?.message ?? err); });
      };
      if (eventTick) { timer = setTimeout(fire, 250); timer.unref?.(); } else fire();
      return () => { alive = false; if (timer !== null) clearTimeout(timer); ctrl?.abort(); };
    }, [Boolean(fleet), runScope, eventTick]);

    const rawSessionRuns = Array.isArray(sessionRuns) ? sessionRuns : [];
    const activeFleet = fleetResume?.fleet ?? fleet;
    const runs = fleet && runScope === 'fleet' && Array.isArray(fleetResume?.recent_runs) ? fleetResume.recent_runs : rawSessionRuns;
    const tree = crBuildRunTree(runs);
    const wsById = new Map((Array.isArray(activeFleet?.workspaces) ? activeFleet.workspaces : []).map(w => [w.workspace_id, w]));
    const totalTokens = runs.reduce((s, r) => s + ((r.usage_summary?.input_tokens ?? 0) + (r.usage_summary?.output_tokens ?? 0) || (r.usage_summary?.total_tokens ?? 0)), 0);
    const totalCost = runs.reduce((s, r) => s + (typeof r.usage_summary?.cost_usd === 'number' ? r.usage_summary.cost_usd : 0), 0);
    const totalEstCost = runs.reduce((s, r) => s + ((r.usage_summary?.cost_usd ?? 0) === 0 && typeof r.usage_summary?.estimated_cost_usd === 'number' ? r.usage_summary.estimated_cost_usd : 0), 0);

    const toggleInspect = run => {
      setInspectedRunId(prev => (prev === run.run_id ? null : run.run_id));
      setError(null);
    };

    const drawerRetryOpIds = useRef(new Map());
    const runAction = async (key, payload) => {
      if (busy) return;
      setBusy(key);
      setError(null);
      const scopePrefix = `${key}:${payload.run_id ?? ''}:${payload.command ?? ''}:${payload.approval_id ?? ''}:${payload.decision ?? ''}:`;
      const opScope = `${scopePrefix}${payload.text ?? ''}:${payload.reason ?? ''}`;
      let opId = drawerRetryOpIds.current.get(opScope);
      if (!opId) {
        for (const k of [...drawerRetryOpIds.current.keys()]) { if (k.startsWith(scopePrefix)) drawerRetryOpIds.current.delete(k); }
        opId = crOpId(key);
        drawerRetryOpIds.current.set(opScope, opId);
      }
      try {
        await call('agent.control', { op_id: opId, ...payload });
        drawerRetryOpIds.current.delete(opScope);
        await onActionDone?.();
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const renderNode = (node, depth = 0) => {
      const tone = node.pending_approval_id ? 'bad' : node.state === 'running' ? 'ok' : node.state === 'failed' ? 'bad' : undefined;
      const isLiveNode = node.state === 'running' || node.state === 'starting';
      const dur = crFormatDuration(node.started_at, node.finished_at, node.last_event_at || node.updated_at, isLiveNode);
      const usage = crFormatUsage(node.usage_summary);
      const showInspect = inspectedRunId === node.run_id;
      const hasLabel = typeof node.label === 'string' && node.label.trim().length > 0;
      const shortModel = typeof node.model === 'string' && node.model.trim() ? node.model.trim().split('/').pop() : '';
      const envInfo = node.environment_id ? wsById.get(node.environment_id) : null;
      const envBranch = envInfo?.branch || node.branch || null;
      const envName = envInfo?.name || node.workspace_name || null;
      const envHost = envInfo?.host_name || node.host_name || '';
      const ds = node.diff_summary;
      const diffAdds = ds ? (ds.additions ?? ds.insertions ?? 0) : 0;
      const diffDels = ds ? (ds.deletions ?? 0) : 0;
      const hasDiff = Boolean(ds && (diffAdds > 0 || diffDels > 0));
      const hasStep = Boolean(node.state === 'running' && node.latest_step?.name);
      const errReason = (node.state === 'failed' || node.state === 'interrupted') ? String(node.error_code || node.error || '').trim() : '';
      const hasMeta = Boolean(envName || envBranch || hasDiff || hasStep || errReason || dur || usage);
      return h('div', {
        key: node.run_id,
        className: depth > 0 ? 'as-run-tree-child' : undefined,
        style: {
          marginLeft: depth > 0 ? `${Math.min(depth, 3) * 14}px` : undefined,
          borderBottom: '1px solid var(--as-soft)',
          paddingBottom: hasMeta ? '4px' : undefined,
        },
        'data-testid': `cockpit-run-node-${node.run_id}`,
      },
        h('div', { className: 'as-list-row', style: { gap: '6px', padding: '4px 6px', minHeight: '30px', flexWrap: 'nowrap' } },
          h('span', { className: `as-dot${node.state === 'running' ? ' as-pulse' : ''}`, style: { flex: 'none' }, 'data-tone': tone }),
          hasLabel
            ? h('strong', { className: 'as-name', title: `${node.label} (${node.backend}${node.model ? ` · ${node.model}` : ''})` }, node.label.trim())
            : h('strong', { className: 'as-mono', style: { flex: 'none', whiteSpace: 'nowrap' } }, node.backend),
          hasLabel ? h('span', { className: 'as-chip as-mono', style: { flex: 'none', whiteSpace: 'nowrap' } }, node.backend) : null,
          shortModel ? h('span', { className: 'as-muted as-mono as-name', style: { flex: '1 1 60px', minWidth: 0 }, title: node.model }, shortModel) : (hasLabel ? null : h('span', { className: 'as-grow' })),
          h('span', { className: 'as-chip', style: { flex: 'none', whiteSpace: 'nowrap' }, 'data-tone': tone }, t.state?.[node.state] ?? node.state),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flex: 'none', whiteSpace: 'nowrap' } },
            node.pending_approval_id ? h(React.Fragment, null,
              crCanInlineAllow(node) ? h(Button, {
                label: t.runApprove ?? 'Allow', small: true, variant: 'primary', disabled: Boolean(busy),
                onClick: () => runAction(`allow-${node.run_id}`, { run_id: node.run_id, command: 'approve', approval_id: node.pending_approval_id, decision: 'allow' }),
              }) : h(Button, {
                label: t.cockpitApprovalReviewBtn ?? 'Review', small: true, variant: 'primary',
                onClick: () => onOpenRuns?.(),
              }),
              h(Button, {
                label: t.runDeny ?? 'Deny', small: true, danger: true, disabled: Boolean(busy),
                onClick: () => runAction(`deny-${node.run_id}`, { run_id: node.run_id, command: 'approve', approval_id: node.pending_approval_id, decision: 'deny' }),
              })) : null,
            onOpenSession && node.session_id && !/^(?:subagent|pr-fix|autopilot|race|verifier)-/.test(String(node.session_id)) && node.session_id !== currentSessionId ? h(Button, { label: t.runsOpenSession ?? 'Open', small: true, variant: 'ghost', onClick: () => onOpenSession(node.session_id) }) : null,
            node.state === 'running' ? h(Button, { label: t.cockpitStopRun ?? 'Stop', small: true, danger: true, disabled: Boolean(busy), onClick: () => runAction(`stop-${node.run_id}`, { run_id: node.run_id, command: 'interrupt' }) }) : null,
            node.state === 'failed' || node.state === 'interrupted' ? h(Button, { label: `↻ ${t.saRetryBtn ?? 'Retry'}`, small: true, variant: retryRunId === node.run_id ? 'primary' : 'ghost', onClick: () => setRetryRunId(prev => (prev === node.run_id ? null : node.run_id)), testId: `cockpit-run-retry-${node.run_id}` }) : null,
            h(Button, { label: showInspect ? (t.runHideLogs ?? 'Hide') : (t.cockpitInspectBtn ?? 'Inspect'), small: true, variant: 'ghost', onClick: () => toggleInspect(node), testId: `cockpit-run-logs-${node.run_id}` }))),
        hasMeta ? h('div', {
          style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '0 6px 2px 20px', fontSize: '11.5px', lineHeight: '1.35' },
        },
          envName || envBranch ? h('span', { className: 'as-chip as-mono', style: { whiteSpace: 'nowrap' }, title: `${envHost ? `${envHost} / ` : ''}${envName ?? ''}${envBranch ? ` (${envBranch})` : ''}` }, envBranch ? `⎇ ${envBranch}` : envName) : null,
          hasDiff ? h('span', { className: 'as-chip as-mono', style: { whiteSpace: 'nowrap' }, 'data-tone': ds.dirty ? 'warn' : 'ok' }, `+${diffAdds}/-${diffDels}`) : null,
          hasStep ? h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap' }, title: node.latest_step.summary || node.latest_step.name }, `⚙ ${node.latest_step.name}`) : null,
          errReason ? h('span', { style: { color: 'var(--as-danger, #e5484d)', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: errReason, 'data-testid': `cockpit-run-err-${node.run_id}` }, `⚠ ${errReason}`) : null,
          dur ? h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap' } }, dur) : null,
          usage ? h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap' }, title: node.usage_summary?.cost_estimated ? (t.saCostEstimatedTip ?? 'Reference cost estimate (backend omitted cost_usd)') : undefined }, usage) : null) : null,
        retryRunId === node.run_id ? h(RunRetryBar, { t, run: node, onDone: () => { void onActionDone?.(); if (fleet) void loadFleetResume(); }, onClose: () => setRetryRunId(null) }) : null,
        showInspect ? h(CockpitRunInspector, { key: node.run_id, t, run: node, workspaceId, onSendPrompt, onActionDone, onOpenRuns }) : null,
        ...node.children.map(ch => renderNode(ch, depth + 1)));
    };

    return h('div', { className: 'as-note', style: { marginTop: '6px' }, 'data-testid': 'cockpit-runs-drawer' },
      h('div', { className: 'as-head' },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.wbTabRuns ?? 'Runs views' },
          h(Button, { label: `⚡ ${t.wbTabRuns ?? 'Runs'} (${runs.length})`, small: true, pressed: subTab === 'runs', onClick: () => setSubTab('runs'), testId: 'runs-subtab-runs' }),
          h(Button, { label: `📋 ${t.queueSubTab ?? 'Queue'}${queueCount > 0 ? ` (${queueCount})` : ''}`, small: true, pressed: subTab === 'queue', onClick: () => setSubTab('queue'), testId: 'runs-subtab-queue' })),
        h('span', { className: 'as-grow' }),
        subTab === 'runs' && (totalTokens > 0 || totalCost > 0 || totalEstCost > 0)
          ? h('span', {
              className: 'as-chip as-mono',
              title: totalEstCost > 0 ? (t.saCostEstimatedTotalTip ? t.saCostEstimatedTotalTip(totalCost, totalEstCost) : `Reported $${totalCost.toFixed(3)} + est ~$${totalEstCost.toFixed(3)}`) : undefined,
            }, crFormatUsage({ total_tokens: totalTokens, cost_usd: totalCost, estimated_cost_usd: totalEstCost })) : null,
        subTab === 'runs' ? h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', onClick: () => { void onActionDone?.(); if (fleet) void loadFleetResume(); }, testId: 'cockpit-runs-refresh' }) : null,
        onClose ? h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'cockpit-runs-close' }) : null),
      subTab === 'queue'
        ? h(CockpitQueueDrawer, { t, sessionId: currentSessionId, eventTick, onCountChange: setQueueCount, onSendPrompt })
        : h(React.Fragment, null,
            fleet ? h(SuperAgentFleetCard, {
              t, fleet: fleetResume?.fleet ?? fleet, resume: fleetResume, runScope,
              onScopeChange: next => { setRunScope(next); if (next === 'fleet') void loadFleetResume(); },
              onOpenWorkspace, onSendPrompt, onRefresh: () => { void onActionDone?.(); void loadFleetResume(); },
            }) : (missions.length > 0 ? h(MissionBoardCard, { t, missions, onRefresh: () => void call('mission.list', { include_finished: false, limit: 4 }).then(r => { if (Array.isArray(r?.missions)) setMissions(r.missions); }).catch(e => console.warn(e)) }) : null),
            error ? h(Problem, { t, error }) : null,
            tree.length === 0
              ? h('div', { className: 'as-muted' }, fleet ? (t.cockpitSuperAgentReadyHint ?? 'Super Agent is ready on the central control plane.') : (t.noRuns ?? 'No runs in this session yet.'))
              : h('div', { className: 'as-scroll', style: { maxHeight: '520px', marginTop: '4px' } }, ...tree.map(n => renderNode(n, 0)))));
  };
}
