// Agents & Egress tab components: Egress Gateway cards, managed AgentRuns, structured approvals, and decoupled log tailing (#61, #67).

/**
 * Merge an agent.control(attach) response into UI log state (#4817352396, #4817453279):
 * - `lastSeq` is the replay cursor of events ACTUALLY received (never bumped by a newer live `run.last_seq`),
 *   so events that arrived after the replay batch are never skipped on follow-up/manual attach.
 * - `knownLastSeq` tracks the highest observed `run.last_seq` so `RunRow` knows when more events exist to tail.
 */
export function mergeAttachLogState(prev, res, append = false) {
  const incoming = Array.isArray(res?.events) ? res.events : [];
  const resTruncated = res?.truncated === true;
  const runLastSeq = typeof res?.run?.last_seq === 'number' ? res.run.last_seq : 0;
  const base = append && prev ? prev.events : [];
  const seen = new Set(base.map(e => e?.seq).filter(s => typeof s === 'number'));
  const merged = [...base];
  for (const ev of incoming) {
    if (typeof ev?.seq === 'number') {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
    }
    merged.push(ev);
  }
  merged.sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));
  const maxEvSeq = merged.reduce((m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m), 0);
  const prevCursor = append && prev ? prev.lastSeq : 0;
  const prevKnown = append && prev ? (prev.knownLastSeq ?? 0) : 0;
  return {
    events: merged,
    truncated: (append && prev ? prev.truncated : false) || resTruncated,
    lastSeq: Math.max(prevCursor, maxEvSeq),
    knownLastSeq: Math.max(prevKnown, runLastSeq, maxEvSeq),
  };
}

function briefValue(val, max = 240) {
  if (val === undefined || val === null || val === '') return '';
  const text = typeof val === 'string' ? val : (() => { try { return JSON.stringify(val); } catch { return String(val); } })();
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function extractApprovalDetails(events, approvalId) {
  if (!Array.isArray(events) || !approvalId) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.kind !== 'approval_request') continue;
    const data = ev.data ?? {};
    const id = data.approval_id ?? data.id;
    if (String(id) !== String(approvalId)) continue;
    const tool = briefValue(data.tool ?? data.name ?? data.method ?? data.action, 80);
    const summary = briefValue(data.command ?? data.summary ?? data.message ?? data.reason ?? data.params ?? data.input ?? data.args, 240);
    return { id: String(id), tool, summary };
  }
  return null;
}

export function createRunsTab({ React, call, Badge, Button, TextInput, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  function RunRow({ t, entry, workspaceLabel, sessionTargetId, run, busy, onDone }) {
    const [logState, setLogState] = useState(null);
    const [tailing, setTailing] = useState(false);
    const [logError, setLogError] = useState(null);
    const [actionBusy, setActionBusy] = useState(null);
    const [actionError, setActionError] = useState(null);
    const [approvalDetails, setApprovalDetails] = useState(null);
    const [inputText, setInputText] = useState('');
    const [model, setModel] = useState(entry.model ?? '');
    const [effort, setEffort] = useState(entry.reasoning_effort ?? '');
    const [switchResult, setSwitchResult] = useState(null);
    const lastAutoKey = useRef('');
    const openGenRef = useRef(0);
    const aliveRef = useRef(true);
    const approvalFetchedRef = useRef('');
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

    const active = entry.state === 'running';
    const isSessionTarget = active && sessionTargetId === entry.run_id;

    // #61: Per-run isolated action runner so parallel AgentRuns never block each other.
    const act = async (tag, payload) => {
      setActionError(null);
      setActionBusy(tag);
      try {
        await call('agent.control', { run_id: entry.run_id, ...payload });
        await onDone();
      } catch (failure) {
        if (aliveRef.current) setActionError(failure);
      } finally {
        if (aliveRef.current) setActionBusy(null);
      }
    };

    // #61: Decoupled local log fetch — NEVER calls global run() or wipes global error banner.
    const fetchLogs = async (fromSeq, append, autoKey = null) => {
      const gen = openGenRef.current;
      setTailing(true);
      setLogError(null);
      try {
        const res = await call('agent.control', { run_id: entry.run_id, command: 'attach', last_seq: fromSeq });
        if (!aliveRef.current || openGenRef.current !== gen) return;
        if (autoKey !== null) lastAutoKey.current = autoKey;
        setLogState(prev => {
          const next = (append && prev === null) ? null : mergeAttachLogState(prev, res, append);
          if (entry.pending_approval_id && next?.events) {
            const info = extractApprovalDetails(next.events, entry.pending_approval_id);
            if (info) setApprovalDetails(info);
          }
          return next;
        });
      } catch (failure) {
        if (aliveRef.current && openGenRef.current === gen) setLogError(failure);
      } finally {
        if (aliveRef.current && openGenRef.current === gen) setTailing(false);
      }
    };

    // Auto-load approval context once when pending_approval_id appears so operator never blind-approves (#61).
    useEffect(() => {
      const aid = entry.pending_approval_id;
      if (!aid) { setApprovalDetails(null); approvalFetchedRef.current = ''; return; }
      const fromLogs = extractApprovalDetails(logState?.events, aid);
      if (fromLogs) { setApprovalDetails(fromLogs); return; }
      if (approvalFetchedRef.current === aid) return;
      approvalFetchedRef.current = aid;
      void call('agent.control', { run_id: entry.run_id, command: 'attach', last_seq: 0 }).then(res => {
        if (!aliveRef.current) return;
        const found = extractApprovalDetails(res?.events, aid);
        if (found) setApprovalDetails(found);
      }, () => { if (aliveRef.current) approvalFetchedRef.current = ''; });
    }, [entry.pending_approval_id, entry.run_id, logState]);

    const toggleLogs = () => {
      openGenRef.current += 1;
      lastAutoKey.current = '';
      setLogError(null);
      if (logState !== null) { setLogState(null); setTailing(false); return; }
      void fetchLogs(0, false);
    };

    useEffect(() => {
      if (logState === null || tailing) return;
      const targetSeq = Math.max(typeof entry.last_seq === 'number' ? entry.last_seq : 0, logState.knownLastSeq ?? 0);
      const key = `${logState.lastSeq}:${targetSeq}`;
      if (targetSeq > logState.lastSeq && lastAutoKey.current !== key) {
        void fetchLogs(logState.lastSeq, true, key);
      }
    }, [entry.last_seq, logState, tailing]);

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

    const sendInput = () => {
      if (!inputText.trim() || actionBusy !== null) return;
      const text = inputText;
      void act('input', { command: 'input', text: text.endsWith('\n') ? text : `${text}\n` }).then(() => {
        if (aliveRef.current) setInputText('');
      });
    };

    const switchTone = switchResult && (switchResult.mode !== 'switched' || switchResult.unapplied_reasoning_effort) && switchResult.mode !== 'configured' ? 'warn' : 'ok';
    const hasExitCode = entry.exit_code !== null && entry.exit_code !== undefined;
    const whereLabel = workspaceLabel ? `${workspaceLabel} · ${entry.session_id}` : `${entry.environment_id} / ${entry.session_id}`;

    return h('div', { className: 'as-card', 'data-testid': 'agent-run', 'data-run-id': entry.run_id },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, `${entry.backend} · ${entry.model || 'default'}`),
        h(Badge, { state: entry.state, label: t.state[entry.state] ?? entry.state }),
        isSessionTarget ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'run-session-target' }, t.runSessionTarget) : null,
        hasExitCode ? h('span', { className: 'as-chip', 'data-tone': entry.exit_code === 0 ? 'ok' : 'warn', 'data-testid': 'run-exit-code' }, t.runExitCode ? t.runExitCode(entry.exit_code) : `exit ${entry.exit_code}`) : null,
        h('span', { className: 'as-chip' }, t.seqLabel(entry.last_seq ?? 0)),
        h('span', { className: 'as-sub as-grow as-mono', title: `${entry.environment_id} / ${entry.session_id}` }, whereLabel),
        h('div', { className: 'as-actions' },
          h(Button, { label: logState !== null ? t.runHideLogs : t.runAttach, small: true, onClick: toggleLogs, testId: 'run-logs' }),
          active ? h(Button, { label: t.runInterrupt, small: true, disabled: actionBusy !== null, onClick: () => act('interrupt', { command: 'interrupt' }), testId: 'run-interrupt' }) : null)),
      entry.start_uncertain ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'run-start-uncertain' }, t.runStartUncertain) : null,
      entry.error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'run-error' }, String(entry.error)) : null,
      actionError ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'run-action-error' }, `${actionError.code ? `${actionError.code}: ` : ''}${actionError.message ?? String(actionError)}`) : null,
      entry.pending_approval_id ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'run-approval' },
        h('div', null, t.pendingApproval(entry.pending_approval_id)),
        approvalDetails?.tool ? h('div', { className: 'as-mono', style: { marginTop: '4px' }, 'data-testid': 'run-approval-tool' }, t.runApprovalTool ? t.runApprovalTool(approvalDetails.tool) : approvalDetails.tool) : null,
        approvalDetails?.summary ? h('div', { className: 'as-mono', style: { marginTop: '2px' }, 'data-testid': 'run-approval-summary' }, t.runApprovalSummary ? t.runApprovalSummary(approvalDetails.summary) : approvalDetails.summary) : null,
        h('div', { className: 'as-actions', style: { marginTop: '6px' } },
          h(Button, { label: t.runApprove, small: true, variant: 'primary', disabled: actionBusy !== null, onClick: () => act('approve', { command: 'approve', approval_id: entry.pending_approval_id, decision: 'allow' }), testId: 'run-approve' }),
          h(Button, { label: t.runDeny, small: true, disabled: actionBusy !== null, onClick: () => act('deny', { command: 'approve', approval_id: entry.pending_approval_id, decision: 'deny' }), testId: 'run-deny' }))) : null,
      active ? h('div', { className: 'as-actions', 'data-testid': 'run-input-bar' },
        h('div', { style: { flex: '1 1 220px' } }, h(TextInput, { value: inputText, onChange: setInputText, placeholder: t.runInputPlaceholder ?? 'Send input…', ariaLabel: t.runInputPlaceholder ?? 'Send input', testId: 'run-input-text' })),
        h(Button, { label: t.runSendInput ?? 'Send', small: true, disabled: !inputText.trim() || actionBusy !== null, onClick: sendInput, testId: 'run-input-send' })) : null,
      isSessionTarget ? h('div', { className: 'as-actions' },
        h('div', { style: { flex: '1 1 180px' } }, h(TextInput, { value: model, onChange: setModel, placeholder: t.modelPlaceholder, ariaLabel: t.switchModel, testId: 'run-model-input' })),
        h('div', { style: { flex: '0 1 140px' } }, h(TextInput, { value: effort, onChange: setEffort, placeholder: t.effortPlaceholder, ariaLabel: t.effortPlaceholder, testId: 'run-effort-input' })),
        h(Button, { label: t.switchModel, small: true, disabled: !model.trim() || busy === `switch:${entry.run_id}`, onClick: doSwitch, testId: 'run-switch-model' }))
        : active && sessionTargetId ? h('div', { className: 'as-muted', 'data-testid': 'run-switch-superseded' }, t.runOlderInSession(sessionTargetId)) : null,
      switchResult ? h('div', { className: 'as-note', 'data-tone': switchTone, 'data-testid': 'run-switch-result', 'data-mode': switchResult.mode ?? '' },
        t.switchOutcome ? t.switchOutcome(switchResult) : `${switchResult.mode}: ${switchResult.model ?? ''}`) : null,
      logState !== null ? h('div', { className: 'as-section', style: { gap: '6px' }, 'data-testid': 'run-log-panel' },
        logState.truncated ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'run-log-truncated' }, t.runLogsTruncated) : null,
        logError ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'run-log-error' }, t.runLogError ? t.runLogError(logError.message ?? String(logError)) : String(logError.message ?? logError)) : null,
        h('div', { className: 'as-actions' },
          h('span', { className: 'as-muted as-grow', 'data-testid': 'run-log-cursor' }, t.runLogsCursor(logState.lastSeq)),
          h(Button, { label: t.runLogsRefresh(logState.lastSeq), small: true, disabled: tailing, onClick: () => fetchLogs(logState.lastSeq, true), testId: 'run-log-refresh' })),
        h('pre', { className: 'as-mono as-scroll', style: { maxHeight: '180px', fontSize: '11px', margin: 0, whiteSpace: 'pre-wrap' }, 'data-testid': 'run-log-output' },
          logState.events.map(ev => `#${ev.seq} [${ev.kind}] ${ev.data?.text ?? ev.data?.delta ?? JSON.stringify(ev.data ?? {})}`).join('\n') || '—')) : null);
  }

  return function RunsTab({ t, data, hostName, run, busy, load }) {
    const runs = data.runs ?? [];
    const workspaces = data.workspaces ?? [];
    const gateways = Object.entries(data.egress ?? {});
    const staleRuns = data.stale?.runs === true;
    const staleEgress = data.stale?.egress ?? {};
    const targetBySession = new Map();
    for (const entry of runs) if (entry.state === 'running' && entry.session_id) targetBySession.set(entry.session_id, entry.run_id);
    const workspaceLabelFor = envId => {
      const ws = workspaces.find(w => w.workspace_id === envId);
      if (!ws) return null;
      const hName = hostName?.(ws.host_id);
      return hName ? `${ws.name} (${hName})` : ws.name;
    };
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.egressTitle, count: gateways.length }),
      gateways.length === 0
        ? (Object.keys(staleEgress).length > 0
          ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress)
          : h('div', { className: 'as-muted' }, t.noEgress))
        : gateways.map(([hostId, st]) => h('div', { key: hostId, className: 'as-card', 'data-testid': 'egress-card' },
          h('div', { className: 'as-head' },
            h('span', { className: 'as-title' }, hostName(hostId) ?? hostId),
            h(Badge, { state: st.listening ? 'connected' : 'suspended', label: st.listening ? t.state.connected : t.state.disconnected }),
            staleEgress[hostId] ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'egress-stale' }, t.staleEgress) : null,
            h('span', { className: 'as-chip' }, t.egressRules(st.rules_count ?? 0)),
            h('span', { className: 'as-chip', 'data-tone': 'ok' }, t.egressProxied(st.proxied_count ?? 0)),
            h('span', { className: 'as-chip', 'data-tone': (st.denied_count ?? 0) > 0 ? 'warn' : undefined }, t.egressDenied(st.denied_count ?? 0)),
            h('span', { className: 'as-sub as-grow as-mono' }, st.socket_path ?? '')))),
      h(SectionHead, { title: t.runs, count: runs.length }),
      staleRuns ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'runs-stale' }, t.staleRuns) : null,
      runs.length === 0 ? h(Empty, { text: t.noRuns })
        : runs.map(entry => h(RunRow, {
          key: entry.run_id, t, entry,
          workspaceLabel: workspaceLabelFor(entry.environment_id),
          sessionTargetId: targetBySession.get(entry.session_id) ?? null,
          run, busy, onDone: load,
        })));
  };
}
