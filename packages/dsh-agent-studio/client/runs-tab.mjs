// Agents & Egress tab components: attention-grouped Runs Inbox, managed AgentRuns, structured approvals, and Egress Gateways (M1, #61, #67).
import {
  RUN_BUCKETS, classifyRunBucket, createApprovalCard, extractApprovalDetails, groupRunsByParentSession,
  inputSnippet, loadReadRunIds, mergeAttachLogState, saveReadRunIds, transitionInputState,
} from './run-inbox-helpers.mjs';
export { RUN_BUCKETS, classifyRunBucket, extractApprovalDetails, groupRunsByParentSession, mergeAttachLogState, transitionInputState };
import { createRunDiffPanel, createRunHistoryPanel } from './run-review-card.mjs';
import { createFleetUsageBar, createRunsBoard, formatRunDisplayTitle, formatUsagePill, loadRunsViewMode, saveRunsViewMode } from './runs-board.mjs';
import { createCockpitRunInspector, riBuildTimeline, riRenderTimelineItems } from './cockpit-run-inspector.mjs';
import { createRunsAnalyticsPanel } from './runs-analytics-ui.mjs';
import { createRunsTreePanel } from './runs-tree-ui.mjs';
import { createEgressGatewayCard } from './egress-denied-card.mjs';

const EMPTY_INPUT_STATE = Object.freeze({ draft: { text: '' }, unconfirmed: [] });

export function createRunsTab({ React, call, Badge, Button, TextInput, Empty, SectionHead, Problem, requestId, timeoutMs }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;
  const Approval = createApprovalCard({ React, call, Button, Problem, timeoutMs });
  const RunDiffPanel = createRunDiffPanel({ React, call, Button, Problem });
  const RunInspector = createCockpitRunInspector({ React, call, Button, Problem });
  const RunHistoryPanel = createRunHistoryPanel({ React, call, Badge, Button, Problem });
  const FleetUsageBar = createFleetUsageBar({ React });
  const RunsBoard = createRunsBoard({ React, Badge, Button, RunDiffPanel, RunInspector });
  const RunsAnalyticsPanel = createRunsAnalyticsPanel({ React, call, Button, Problem });
  const RunsTreePanel = createRunsTreePanel({ React, call, Badge, Button, Problem });
  const EgressGatewayCard = createEgressGatewayCard({ React, call, Badge, Button, Problem });

  function RunRow({
    t, entry, workspaceLabel, sessionTargetId, run, busy, onDone, stale, canOpenSession, onOpenSession,
    acknowledged, onToggleRead, inputState, setInputState, logState, setLogState, tabAliveRef,
  }) {
    const [tailing, setTailing] = useState(false); const [diffOpen, setDiffOpen] = useState(false);
    const [logError, setLogError] = useState(null); const [actionBusy, setActionBusy] = useState(null);
    const [actionError, setActionError] = useState(null); const [model, setModel] = useState(entry.model ?? '');
    const [effort, setEffort] = useState(entry.reasoning_effort ?? ''); const [switchResult, setSwitchResult] = useState(null);
    const sendingInput = useRef(false); const actBusyRef = useRef(false); const lastAutoKey = useRef('');
    const openGenRef = useRef(0); const fetchSeqRef = useRef(0); const fetchCtrlRef = useRef(null); const aliveRef = useRef(true);
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; fetchCtrlRef.current?.abort(); }; }, []);

    const { draft, unconfirmed } = inputState;
    const active = entry.state === 'running';
    const hasUnconfirmedInput = active && Boolean(draft.delivery || draft.prevDelivery || unconfirmed.length > 0);
    const isSessionTarget = active && sessionTargetId === entry.run_id;
    const markUnconfirmed = (op_id, text, kind) => setInputState(current =>
      transitionInputState(current, { type: 'uncertain', op_id, text, kind }));

    // #61/#193/#195: Per-run isolated action runner with sync re-entry lock & full uncertain-delivery coverage.
    const act = async (tag, payload, onReceipt) => {
      if (actBusyRef.current) return;
      actBusyRef.current = true;
      setActionError(null);
      setActionBusy(tag);
      let received = false;
      try {
        const receipt = await call('agent.control', { run_id: entry.run_id, ...payload });
        received = true;
        if (tabAliveRef.current) onReceipt?.(receipt);
        await onDone();
      } catch (failure) {
        if (!tabAliveRef.current) return;
        const unknownCodes = ['control-result-unknown', 'control-receipt-persist-failed'];
        const uncertain = !received && tag === 'input' && (!failure.code || /^http-5/.test(failure.code) ||
          [...unknownCodes, 'internal', 'network', 'timeout'].includes(failure.code));
        if (uncertain) {
          markUnconfirmed(payload.op_id, payload.text, unknownCodes.includes(failure.code) ? 'unknown' : 'unconfirmed');
        } else {
          if (tag === 'input' && payload.op_id) setInputState(current => transitionInputState(current, { type: 'reject_error', op_id: payload.op_id }));
          if (aliveRef.current) setActionError(failure);
        }
      } finally {
        actBusyRef.current = false;
        if (aliveRef.current) setActionBusy(null);
      }
    };

    // #61/#195: Decoupled local log fetch with single-request seq + AbortController fence.
    const fetchLogs = async (fromSeq, append, autoKey = null) => {
      fetchCtrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      fetchCtrlRef.current = ctrl;
      const gen = openGenRef.current, seq = ++fetchSeqRef.current;
      setTailing(true);
      setLogError(null);
      try {
        const res = await call('agent.control', { run_id: entry.run_id, command: 'attach', last_seq: fromSeq }, { timeoutMs, signal: ctrl?.signal ?? null });
        if (!aliveRef.current || openGenRef.current !== gen || fetchSeqRef.current !== seq) return;
        if (autoKey !== null) lastAutoKey.current = autoKey;
        setLogState(prev => mergeAttachLogState(prev, res, append));
      } catch (failure) {
        if (aliveRef.current && openGenRef.current === gen && fetchSeqRef.current === seq) setLogError(failure);
      } finally {
        if (aliveRef.current && openGenRef.current === gen && fetchSeqRef.current === seq) {
          if (fetchCtrlRef.current === ctrl) fetchCtrlRef.current = null;
          setTailing(false);
        }
      }
    };

    const toggleLogs = () => {
      fetchCtrlRef.current?.abort(); fetchCtrlRef.current = null;
      fetchSeqRef.current += 1; openGenRef.current += 1; lastAutoKey.current = '';
      setLogError(null);
      if (logState !== null) { setLogState(null); setTailing(false); return; }
      setLogState(mergeAttachLogState(null, null));
      return fetchLogs(0, false);
    };

    useEffect(() => {
      if (logState === null || tailing || logError) return;
      const targetSeq = Math.max(typeof entry.last_seq === 'number' ? entry.last_seq : 0, logState.knownLastSeq ?? 0);
      const key = `${logState.lastSeq}:${targetSeq}`;
      if (targetSeq > logState.lastSeq && lastAutoKey.current !== key) {
        void fetchLogs(logState.lastSeq, true, key);
      }
    }, [entry.last_seq, logState, tailing, logError]);

    const doSwitch = () => {
      if (!model.trim()) return;
      run(`switch:${entry.run_id}`, async () => {
        const res = await call('session.switch_model', {
          session_id: entry.session_id, expected_run_id: entry.run_id, backend: entry.backend, model: model.trim(),
          ...(effort.trim() ? { reasoning_effort: effort.trim() } : {}),
        });
        setSwitchResult(res ?? null);
        await onDone();
      });
    };

    const needsResend = draft.delivery === 'unknown';
    const editInput = text => setInputState(current => transitionInputState(current, { type: 'edit', text }));
    const dismissUnconfirmed = op_id => setInputState(current => transitionInputState(current, { type: 'dismiss', op_id }));
    const sendInput = async (asNew = false) => {
      if (sendingInput.current || actBusyRef.current || actionBusy !== null || !draft.text.trim() || !active || stale || asNew !== needsResend) return;
      // A transport retry reuses the receipt. Only explicit resubmission can supersede an unknown control op (I11).
      const op_id = !asNew && draft.op_id ? draft.op_id : `ui-${requestId()}`;
      const rawText = draft.text;
      sendingInput.current = true;
      setInputState(current => transitionInputState(current, { type: 'send', op_id, text: rawText }));
      const text = rawText.endsWith('\n') ? rawText : `${rawText}\n`;
      try {
        await act('input', { command: 'input', op_id, text }, receipt => {
          const accepted = receipt?.accepted;
          if (typeof accepted !== 'boolean') return markUnconfirmed(op_id, rawText, 'unconfirmed');
          if (accepted === false) setActionError(new Error(t.runInputRejected));
          setInputState(current => transitionInputState(current, { type: 'resolve', op_id, accepted }));
        });
      } finally {
        sendingInput.current = false;
      }
    };

    const switchTone = switchResult && (switchResult.mode !== 'switched' || switchResult.unapplied_reasoning_effort) && switchResult.mode !== 'configured' ? 'warn' : 'ok';
    const hasExitCode = entry.exit_code !== null && entry.exit_code !== undefined;
    const usagePill = formatUsagePill(entry.usage_summary, t);
    const titleInfo = formatRunDisplayTitle(entry);
    const whereLabel = workspaceLabel ? `${workspaceLabel} · ${entry.session_id}` : `${entry.environment_id} / ${entry.session_id}`;
    const canAcknowledge = entry.state === 'completed' || entry.state === 'failed';
    const cardTone = (active && entry.pending_approval_id) || entry.state === 'failed' || (active && entry.error) || hasUnconfirmedInput ? 'bad' : undefined;

    return h('div', { className: 'as-card', 'data-tone': cardTone, 'data-testid': 'agent-run', 'data-run-id': entry.run_id },
      h('div', { className: 'as-head' },
        titleInfo.hasLabel
          ? h('span', { className: 'as-title', 'data-testid': 'run-label', title: titleInfo.meta }, titleInfo.primary)
          : h('span', { className: 'as-title' }, titleInfo.meta),
        titleInfo.hasLabel ? h('span', { className: 'as-chip as-mono', title: titleInfo.meta }, titleInfo.shortModel ? `${entry.backend} · ${titleInfo.shortModel}` : entry.backend) : null,
        h(Badge, { state: entry.state, label: t.state[entry.state] ?? entry.state }),
        isSessionTarget ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'run-session-target' }, t.runSessionTarget) : null,
        hasExitCode ? h('span', { className: 'as-chip', 'data-tone': entry.exit_code === 0 ? 'ok' : 'warn', 'data-testid': 'run-exit-code' }, t.runExitCode ? t.runExitCode(entry.exit_code) : `exit ${entry.exit_code}`) : null,
        usagePill ? h('span', { className: 'as-chip', 'data-testid': 'run-usage-pill' }, usagePill) : null,
        h('span', { className: 'as-sub as-grow as-mono', title: `${entry.environment_id} / ${entry.session_id} · ${t.seqLabel(entry.last_seq ?? 0)}` }, whereLabel),
        h('div', { className: 'as-actions' },
          canOpenSession && onOpenSession ? h(Button, { label: t.runsOpenSession ?? 'Open session', small: true, onClick: () => onOpenSession(entry), testId: 'run-open-session' }) : null,
          canAcknowledge && onToggleRead ? h(Button, {
            label: acknowledged ? (t.runsUnmarkRead ?? 'Mark unread') : (t.runsMarkRead ?? 'Mark read'),
            small: true, variant: 'ghost', onClick: () => onToggleRead(entry.run_id),
            testId: acknowledged ? 'run-unmark-read' : 'run-mark-read',
          }) : null,
          h(Button, { label: diffOpen ? (t.runDiffHide ?? 'Hide diff') : (t.runDiffBtn ?? 'Diff'), small: true, variant: 'ghost', onClick: () => setDiffOpen(v => !v), testId: 'run-diff-toggle' }),
          h(Button, { label: logState !== null ? t.runHideLogs : t.runAttach, small: true, onClick: toggleLogs, testId: 'run-logs' }),
          active ? h(Button, { label: t.runInterrupt, small: true, disabled: actionBusy !== null, onClick: () => act('interrupt', { command: 'interrupt' }), testId: 'run-interrupt' }) : null)),
      diffOpen ? h(RunDiffPanel, { t, runId: entry.run_id, initialDiff: entry.diff_summary ?? null }) : null,
      entry.start_uncertain ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'run-start-uncertain' }, t.runStartUncertain) : null,
      entry.error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'run-error' }, String(entry.error)) : null,
      actionError ? h(Problem, { t, error: actionError, className: 'as-note', testId: 'run-action-error' }) : null,
      active && entry.pending_approval_id ? h(Approval, {
        key: entry.pending_approval_id, id: entry.pending_approval_id, runId: entry.run_id, t,
        events: logState?.events, act, busy: actionBusy !== null, stale,
      }) : null,
      active ? h('div', { className: 'as-actions', 'data-testid': 'run-input-bar' },
        h('div', { style: { flex: '1 1 220px' } }, h(TextInput, { value: draft.text, onChange: editInput, placeholder: t.runInputPlaceholder ?? 'Send input…', ariaLabel: t.runInputPlaceholder ?? 'Send input', testId: 'run-input-text' })),
        !needsResend ? h(Button, { label: draft.delivery === 'unconfirmed' ? t.runInputRetry : t.runSendInput, small: true,
          disabled: !draft.text.trim() || actionBusy !== null || stale, onClick: () => sendInput(), testId: 'run-input-send' }) : null) : null,
      active && draft.delivery ? h('div', {
        className: 'as-note', 'data-tone': 'warn', role: 'status',
        'data-testid': 'run-input-delivery', 'data-op-id': draft.op_id ?? '',
      },
        h('div', null, needsResend ? t.runInputUnknown : t.runInputUnconfirmed,
          inputSnippet(draft.sentText ?? draft.text) ? h('code', { className: 'as-mono', style: { marginLeft: '6px' }, 'data-testid': 'run-input-preview' }, inputSnippet(draft.sentText ?? draft.text)) : null),
        h('div', { className: 'as-actions', style: { marginTop: '6px' } },
          logState === null ? h(Button, { label: t.runAttach, small: true, onClick: toggleLogs, testId: 'run-input-logs' }) : null,
          needsResend ? h(Button, { label: t.runInputResend, small: true, disabled: actionBusy !== null || stale,
            onClick: () => sendInput(true), testId: 'run-input-resend' }) : null)) : null,
      active && unconfirmed.length > 0 ? unconfirmed.map(item => h('div', {
        key: item.op_id, className: 'as-note', 'data-tone': 'warn', role: 'status',
        'data-testid': 'run-input-delivery', 'data-unconfirmed-op-id': item.op_id,
      },
        h('div', null, t.runInputPrevious,
          item.preview ? h('code', { className: 'as-mono', style: { marginLeft: '6px' }, 'data-testid': 'run-input-preview' }, item.preview) : null),
        h('div', { className: 'as-actions', style: { marginTop: '6px' } },
          logState === null ? h(Button, { label: t.runAttach, small: true, onClick: toggleLogs, testId: 'run-input-logs' }) : null,
          h(Button, { label: t.dismiss ?? 'Dismiss', small: true, variant: 'ghost', onClick: () => dismissUnconfirmed(item.op_id), testId: 'run-input-dismiss' })))) : null,
      isSessionTarget ? h('div', { className: 'as-actions' },
        h('div', { style: { flex: '1 1 180px' } }, h(TextInput, { value: model, onChange: setModel, placeholder: t.modelPlaceholder, ariaLabel: t.switchModel, list: 'as-profile-models', testId: 'run-model-input' })),
        h('div', { style: { flex: '0 1 140px' } }, h(TextInput, { value: effort, onChange: setEffort, placeholder: t.effortPlaceholder, ariaLabel: t.effortPlaceholder, list: 'as-effort-levels', testId: 'run-effort-input' })),
        h(Button, { label: t.switchModel, small: true, disabled: !model.trim() || busy === `switch:${entry.run_id}`, onClick: doSwitch, testId: 'run-switch-model' }))
        : active && sessionTargetId ? h('div', { className: 'as-muted', 'data-testid': 'run-switch-superseded' }, t.runOlderInSession(sessionTargetId)) : null,
      switchResult ? h('div', { className: 'as-note', 'data-tone': switchTone, 'data-testid': 'run-switch-result', 'data-mode': switchResult.mode ?? '' },
        t.switchOutcome ? t.switchOutcome(switchResult) : `${switchResult.mode}: ${switchResult.model ?? ''}`) : null,
      logState !== null ? h('div', { className: 'as-section', style: { gap: '6px' }, 'data-testid': 'run-log-panel' },
        logState.truncated ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'run-log-truncated' }, t.runLogsTruncated) : null,
        logError ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'run-log-error' }, t.runLogError(t.errors[logError.code] ?? logError.message ?? String(logError))) : null,
        h('div', { className: 'as-actions' },
          h('span', { className: 'as-muted as-grow', 'data-testid': 'run-log-cursor' }, tailing ? t.loading : logError && !logState.lastSeq ? null : t.runLogsCursor(logState.lastSeq)),
          h(Button, { label: t.runLogsRefresh(logState.lastSeq), small: true, disabled: tailing, onClick: () => fetchLogs(logState.lastSeq, true), testId: 'run-log-refresh' })),
        (() => {
          const tl = riBuildTimeline(logState.events);
          return tl.length > 0 ? h('div', { className: 'as-ri-timeline', 'data-testid': 'run-log-structured' }, ...riRenderTimelineItems(h, { timeline: tl, run: entry, t })) : null;
        })(),
        h('details', { open: true, className: 'as-muted', style: { fontSize: '11px' } },
          h('summary', { style: { cursor: 'pointer' } }, t.runRawEvents ? t.runRawEvents(logState.events.length) : `Raw events (${logState.events.length})`),
          h('pre', { className: 'as-mono as-scroll', style: { maxHeight: '120px', fontSize: '11px', margin: '4px 0 0', whiteSpace: 'pre-wrap' }, 'data-testid': 'run-log-output' },
            logState.events.map(ev => `#${ev.seq} [${ev.kind}] ${ev.data?.text ?? ev.data?.delta ?? JSON.stringify(ev.data ?? {})}`).join('\n') || '—'))) : null);
  }

  return function RunsTab({
    t, data, hostName, run, busy, load, intent = null, consumeIntent = null,
    eventsMode = null, openRunSession = null, knownSessionIds = null,
    notifyEnabled = false, notifyPermission = 'default', onToggleNotify = null,
  }) {
    const [viewMode, setViewMode] = useState(() => loadRunsViewMode());
    const [bucketFilter, setBucketFilter] = useState('all');
    const [hostFilter, setHostFilter] = useState('');
    const [workspaceFilter, setWorkspaceFilter] = useState('');
    const [backendFilter, setBackendFilter] = useState('');
    const [sessionQuery, setSessionQuery] = useState('');
    const [readIds, setReadIds] = useState(() => loadReadRunIds());
    const [readOverrides, setReadOverrides] = useState({});
    const [inputStateByRun, setInputStateByRun] = useState({});
    const [logStateByRun, setLogStateByRun] = useState({});
    const tabAliveRef = useRef(true);
    useEffect(() => { tabAliveRef.current = true; return () => { tabAliveRef.current = false; }; }, []);
    useEffect(() => {
      if (intent?.view === 'board' || intent?.view === 'list' || intent?.view === 'analytics' || intent?.view === 'tree') {
        setViewMode(intent.view); saveRunsViewMode(intent.view); consumeIntent?.();
      }
    }, [intent, consumeIntent]);
    const switchView = next => { setViewMode(next); saveRunsViewMode(next); };
    const interruptFromBoard = runId => run(`interrupt:${runId}`, async () => {
      await call('agent.control', { run_id: runId, command: 'interrupt' });
      await load();
    });

    const runs = data.runs ?? [];
    const workspaces = data.workspaces ?? [];
    const hosts = data.hosts ?? [];
    const backends = [...new Set(runs.map(r => r.backend).filter(Boolean))].sort();
    const gateways = Object.entries(data.egress ?? {});
    const staleRuns = data.stale?.runs === true;
    const staleEgress = data.stale?.egress ?? {};
    const targetBySession = new Map();
    for (const entry of runs) if (entry.state === 'running' && entry.session_id) targetBySession.set(entry.session_id, entry.run_id);

    const workspaceById = new Map(workspaces.map(ws => [ws.workspace_id, ws]));
    const hostLabelFor = envId => { const ws = workspaceById.get(envId); return ws ? (hostName?.(ws.host_id) ?? ws.host_id) : ''; };
    const workspaceLabelFor = envId => {
      const ws = workspaceById.get(envId);
      if (!ws) return null;
      const hName = hostName?.(ws.host_id);
      return hName ? `${ws.name} (${hName})` : ws.name;
    };

    const readSet = new Set(readIds);
    const isAcknowledged = entry => {
      if (!entry) return false;
      if (Object.prototype.hasOwnProperty.call(readOverrides, entry.run_id)) return readOverrides[entry.run_id] === true;
      return entry.read === true || readSet.has(entry.run_id);
    };
    const toggleRead = runId => {
      const entry = runs.find(r => r.run_id === runId);
      const prevRead = entry ? isAcknowledged(entry) : readSet.has(runId);
      const nextRead = !prevRead;
      setReadOverrides(prev => ({ ...prev, [runId]: nextRead }));
      setReadIds(prev => {
        const next = nextRead ? (prev.includes(runId) ? prev : [...prev, runId]) : prev.filter(id => id !== runId);
        saveReadRunIds(next); return next;
      });
      void call('agent.mark_read', { run_id: runId, read: nextRead })
        .then(() => { if (tabAliveRef.current) return load?.(); })
        .catch(err => {
          if (!tabAliveRef.current) return;
          setReadOverrides(prev => { const next = { ...prev }; delete next[runId]; return next; });
          if (!['run-not-found', 'unknown-method', 'journal-unavailable'].includes(err?.code)) setReadIds(prev => {
            const reverted = prevRead ? (prev.includes(runId) ? prev : [...prev, runId]) : prev.filter(id => id !== runId);
            saveReadRunIds(reverted); return reverted;
          });
          console.warn('agent-studio: mark_read failed:', err?.message ?? err);
        });
    };
    const updateInputState = (runId, updater) => setInputStateByRun(prev => {
      const cur = prev[runId] ?? EMPTY_INPUT_STATE, next = typeof updater === 'function' ? updater(cur) : updater;
      return next === cur ? prev : { ...prev, [runId]: next };
    });
    const updateLogState = (runId, updater) => setLogStateByRun(prev => {
      const cur = prev[runId] ?? null, next = typeof updater === 'function' ? updater(cur) : updater;
      return next === cur ? prev : { ...prev, [runId]: next };
    });

    const queryLower = sessionQuery.trim().toLowerCase();
    const scopedRuns = runs.filter(entry => {
      const ws = workspaceById.get(entry.environment_id);
      if (hostFilter && ws?.host_id !== hostFilter) return false;
      if (workspaceFilter && entry.environment_id !== workspaceFilter) return false;
      if (backendFilter && entry.backend !== backendFilter) return false;
      if (queryLower) {
        const hay = `${entry.run_id ?? ''} ${entry.session_id ?? ''} ${entry.parent_session_id ?? ''} ${entry.label ?? ''} ${entry.backend ?? ''} ${entry.model ?? ''} ${ws?.name ?? ''}`.toLowerCase();
        if (!hay.includes(queryLower)) return false;
      }
      return true;
    });
    const grouped = { needs_attention: [], running: [], completed: [], archived: [] };
    for (const entry of scopedRuns) {
      const st = inputStateByRun[entry.run_id] ?? EMPTY_INPUT_STATE;
      const hasUnconfirmed = entry.state === 'running' && Boolean(st.draft.delivery || st.draft.prevDelivery || st.unconfirmed.length > 0);
      grouped[classifyRunBucket(entry, { hasUnconfirmedInput: hasUnconfirmed, acknowledged: isAcknowledged(entry) })].push(entry);
    }

    const bucketTitles = {
      needs_attention: t.runsGroupNeedsAttention ?? 'Needs your attention',
      running: t.runsGroupRunning ?? 'Running',
      completed: t.runsGroupCompleted ?? 'Completed · Ready for review',
      archived: t.runsGroupArchived ?? 'Interrupted & archived',
    };
    const hasActiveFilters = bucketFilter !== 'all' || Boolean(hostFilter) || Boolean(workspaceFilter) || Boolean(backendFilter) || Boolean(queryLower);
    const clearFilters = () => { setBucketFilter('all'); setHostFilter(''); setWorkspaceFilter(''); setBackendFilter(''); setSessionQuery(''); };
    const visibleBuckets = (bucketFilter === 'all' ? RUN_BUCKETS : [bucketFilter]).filter(name => grouped[name].length > 0);
    const canOpenFor = entry => Boolean(openRunSession && entry?.session_id && (!knownSessionIds || knownSessionIds.has(entry.session_id)));
    const eventsChip = eventsMode === 'live'
      ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'events-status', 'data-mode': 'live' }, t.eventsLive ?? 'Live updates')
      : eventsMode === 'degraded'
        ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'events-status', 'data-mode': 'degraded' }, t.eventsDegradedShort ?? 'Polling fallback')
        : eventsMode === 'connecting'
          ? h('span', { className: 'as-chip', 'data-testid': 'events-status', 'data-mode': 'connecting' }, t.eventsConnecting ?? 'Connecting…')
          : null;
    const notifyBtn = onToggleNotify ? h(Button, {
      label: notifyPermission === 'denied' ? (t.notifyBlocked ?? 'Desktop alerts blocked') : notifyEnabled && notifyPermission === 'granted' ? (t.notifyEnabled ?? 'Desktop alerts on') : (t.notifyEnable ?? 'Desktop alerts'),
      small: true, pressed: Boolean(notifyEnabled && notifyPermission === 'granted'), disabled: notifyPermission === 'denied', onClick: onToggleNotify, testId: 'runs-notify-toggle',
    }) : null;
    const viewToggle = h('div', { className: 'as-actions as-seg', role: 'group', 'aria-label': 'Runs view' },
      h(Button, { label: t.runsViewList ?? 'List', small: true, pressed: viewMode === 'list', onClick: () => switchView('list'), testId: 'runs-view-list' }),
      h(Button, { label: t.runsViewBoard ?? 'Kanban board', small: true, pressed: viewMode === 'board', onClick: () => switchView('board'), testId: 'runs-view-board' }),
      h(Button, { label: `🌳 ${t.runsViewTree ?? 'Tree'}`, small: true, pressed: viewMode === 'tree', onClick: () => switchView('tree'), testId: 'runs-view-tree' }),
      h(Button, { label: `📊 ${t.runsViewAnalytics ?? 'Analytics'}`, small: true, pressed: viewMode === 'analytics', onClick: () => switchView('analytics'), testId: 'runs-view-analytics' }));

    const profileModels = [...new Set((data.profiles ?? []).flatMap(p =>
      Object.values(p?.content?.model_config?.providers ?? {}).flatMap(s =>
        (s?.models ?? []).map(m => (typeof m === 'string' ? m : m?.id ?? '')).filter(Boolean))))];

    return h('div', { className: 'as-section' },
      h('datalist', { id: 'as-profile-models' }, ...profileModels.map(m => h('option', { key: m, value: m }))),
      h('datalist', { id: 'as-effort-levels' }, h('option', { value: 'low' }), h('option', { value: 'medium' }), h('option', { value: 'high' })),
      h(SectionHead, { title: t.runs, count: runs.length }, viewToggle, eventsChip, notifyBtn),
      eventsMode === 'degraded' ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'events-degraded' }, t.eventsDegraded ?? 'Live stream disconnected; polling every 3s.') : null,
      eventsMode === 'unauthorized' ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'events-unauthorized' }, t.eventsUnauthorized ?? 'Session expired; live updates stopped.') : null,
      staleRuns ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'runs-stale' }, t.staleRuns) : null,
      runs.length > 0 && viewMode !== 'analytics' ? h('div', { className: 'as-runs-toolbar', 'data-testid': 'runs-toolbar' },
        viewMode === 'list' ? h('div', { className: 'as-chips', role: 'group', 'aria-label': t.runs },
          h(Button, { label: `${t.runsFilterAll ?? 'All'} (${scopedRuns.length})`, small: true, pressed: bucketFilter === 'all', onClick: () => setBucketFilter('all'), testId: 'runs-bucket-all' }),
          ...RUN_BUCKETS.map(name => h(Button, { key: name, label: `${bucketTitles[name]} (${grouped[name].length})`, small: true, pressed: bucketFilter === name, onClick: () => setBucketFilter(name), testId: `runs-bucket-${name}` }))) : null,
        h('div', { className: 'as-actions' },
          hosts.length > 0 ? h('select', { className: 'as-input', value: hostFilter, 'aria-label': t.runsFilterHost ?? 'All hosts', 'data-testid': 'runs-filter-host', onChange: e => { const nh = e.target.value; setHostFilter(nh); if (nh && workspaceFilter && workspaceById.get(workspaceFilter)?.host_id !== nh) setWorkspaceFilter(''); } },
            h('option', { value: '' }, t.runsFilterHost ?? 'All hosts'), ...hosts.map(host => h('option', { key: host.host_id, value: host.host_id }, host.name))) : null,
          workspaces.length > 0 ? h('select', { className: 'as-input', value: workspaceFilter, 'aria-label': t.runsFilterWorkspace ?? 'All workspaces', 'data-testid': 'runs-filter-workspace', onChange: e => setWorkspaceFilter(e.target.value) },
            h('option', { value: '' }, t.runsFilterWorkspace ?? 'All workspaces'), ...(hostFilter ? workspaces.filter(ws => ws.host_id === hostFilter) : workspaces).map(ws => h('option', { key: ws.workspace_id, value: ws.workspace_id }, ws.name))) : null,
          backends.length > 1 ? h('select', { className: 'as-input', value: backendFilter, 'aria-label': t.runsFilterBackend ?? 'All backends', 'data-testid': 'runs-filter-backend', onChange: e => setBackendFilter(e.target.value) },
            h('option', { value: '' }, t.runsFilterBackend ?? 'All backends'), ...backends.map(b => h('option', { key: b, value: b }, b))) : null,
          h('div', { style: { flex: '1 1 180px' } }, h(TextInput, { value: sessionQuery, onChange: setSessionQuery, placeholder: t.runsFilterSessionPlaceholder ?? 'Filter by session or run…', ariaLabel: t.runsFilterSessionPlaceholder ?? 'Filter by session or run', testId: 'runs-filter-session' })),
          hasActiveFilters ? h(Button, { label: t.runsClearFilters ?? 'Clear filters', small: true, variant: 'ghost', onClick: clearFilters, testId: 'runs-clear-filters' }) : null),
        h(FleetUsageBar, {
          t,
          runs: viewMode === 'list' && bucketFilter !== 'all' ? grouped[bucketFilter] : scopedRuns,
          attentionCount: viewMode === 'list' && bucketFilter !== 'all'
            ? (bucketFilter === 'needs_attention' ? grouped.needs_attention.length : 0)
            : grouped.needs_attention.length,
        })) : null,
      viewMode === 'analytics'
        ? h(RunsAnalyticsPanel, { t })
        : viewMode === 'tree'
          ? h(RunsTreePanel, { t, runs: scopedRuns, workspaceLabelFor, canOpenFor, onOpenSession: openRunSession, onDone: load })
        : runs.length === 0
        ? h(Empty, { text: t.noRuns })
        : viewMode === 'board'
          ? h(RunsBoard, {
            t, columns: RUN_BUCKETS.map(key => ({ key, title: bucketTitles[key] })), grouped,
            workspaceLabelFor: id => workspaceById.get(id)?.name ?? id, hostLabelFor, readSet, isAcknowledged,
            canOpenFor, onOpenSession: openRunSession, onToggleRead: toggleRead, onInterrupt: interruptFromBoard,
            onReviewApproval: () => { switchView('list'); setBucketFilter('needs_attention'); },
            busyRunId: typeof busy === 'string' && busy.startsWith('interrupt:') ? busy.slice('interrupt:'.length) : null,
          })
          : visibleBuckets.length === 0
            ? h(Empty, { text: t.noMatches ?? 'No matches.' }, hasActiveFilters ? h(Button, { label: t.runsClearFilters ?? 'Clear filters', small: true, onClick: clearFilters, testId: 'runs-empty-clear' }) : null)
            : visibleBuckets.map(bucketName => h('div', { key: bucketName, className: 'as-runs-group', 'data-testid': `runs-group-${bucketName}`, 'data-bucket': bucketName },
              h('div', { className: 'as-runs-group-head' },
                h('span', { className: 'as-dot', 'data-tone': bucketName === 'needs_attention' ? 'bad' : bucketName === 'running' ? 'warn' : bucketName === 'completed' ? 'ok' : undefined }),
                h('h4', { className: 'as-runs-group-title' }, bucketTitles[bucketName]),
                h('span', { className: 'as-count' }, String(grouped[bucketName].length))),
              bucketName === 'completed' && t.runsCompletedBoundedNote ? h('div', { className: 'as-muted', 'data-testid': 'runs-completed-bounded-note' }, t.runsCompletedBoundedNote) : null,
              ...groupRunsByParentSession(grouped[bucketName]).map(item => {
                const renderRow = entry => h(RunRow, {
                  key: entry.run_id, t, entry, workspaceLabel: workspaceLabelFor(entry.environment_id),
                  sessionTargetId: targetBySession.get(entry.session_id) ?? null, run, busy, onDone: load, stale: staleRuns,
                  canOpenSession: canOpenFor(entry), onOpenSession: openRunSession,
                  acknowledged: isAcknowledged(entry), onToggleRead: toggleRead,
                  inputState: inputStateByRun[entry.run_id] ?? EMPTY_INPUT_STATE, setInputState: updater => updateInputState(entry.run_id, updater),
                  logState: logStateByRun[entry.run_id] ?? null, setLogState: updater => updateLogState(entry.run_id, updater), tabAliveRef,
                });
                if (item.kind === 'single') return renderRow(item.run);
                const { parent_session_id, runs: children, summary } = item;
                return h('details', { key: `parent:${parent_session_id}`, open: true, className: 'as-parent-group', 'data-testid': 'run-parent-group', 'data-parent-session': parent_session_id },
                  h('summary', { className: 'as-parent-group-head' },
                    h('span', { className: 'as-title' }, t.runsParentGroup ? t.runsParentGroup(parent_session_id) : `Orchestrator · ${parent_session_id}`),
                    h('span', { className: 'as-count', 'data-testid': 'run-parent-count' }, String(summary.total)),
                    summary.attention > 0 ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, `${summary.attention} !`) : null,
                    summary.running > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, `${summary.running} ${t.state?.running ?? 'running'}`) : null,
                    summary.completed > 0 ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, `${summary.completed} ${t.state?.completed ?? 'done'}`) : null),
                  h('div', { className: 'as-parent-group-children' }, ...children.map(renderRow)));
              }))),
      h(RunHistoryPanel, { t, defaultOpen: runs.length === 0 }),
      h(SectionHead, { title: t.egressTitle, count: gateways.length }),
      gateways.length === 0
        ? (Object.keys(staleEgress).length > 0
          ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress)
          : h('div', { className: 'as-muted' }, t.noEgress))
        : gateways.map(([hostId, st]) => {
          const hostObj = (data.hosts ?? []).find(x => x.host_id === hostId) ?? null;
          const profObj = hostObj?.profile_id ? (data.profiles ?? []).find(p => p.profile_id === hostObj.profile_id) ?? null : null;
          return h(EgressGatewayCard, {
            key: hostId, t, hostId, host: hostObj, profile: profObj, st, stale: Boolean(staleEgress[hostId]),
            hostLabel: hostName(hostId) ?? hostId, onDone: load,
          });
        }));
  };
}
