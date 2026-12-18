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

function inputSnippet(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

function pushUnconfirmed(list, op_id, text, kind) {
  if (!op_id) return list;
  const next = list.filter(item => item.op_id !== op_id);
  return [...next, { op_id, preview: inputSnippet(text), kind }];
}

/**
 * Pure state machine keeping previous unconfirmed input deliveries independent of the active draft (#161, #168, #179).
 * Sending, accepting, rejecting, or failing a later input never clears an earlier unconfirmed input; only an independent
 * receipt for that op_id or an explicit user dismiss clears it.
 */
export function transitionInputState(state, action) {
  const { draft, unconfirmed } = state;
  switch (action.type) {
    case 'edit': {
      // #193: preserve unconfirmed evidence even if the user edits while a retry is in flight.
      const priorKind = draft.delivery ?? draft.prevDelivery;
      const nextUnconfirmed = priorKind && draft.op_id ? pushUnconfirmed(unconfirmed, draft.op_id, draft.sentText ?? draft.text, priorKind) : unconfirmed;
      return { draft: { text: action.text }, unconfirmed: nextUnconfirmed };
    }
    case 'send': {
      const prevDelivery = draft.op_id === action.op_id ? (draft.delivery ?? draft.prevDelivery) : undefined;
      return { draft: { text: action.text, sentText: action.text, op_id: action.op_id, ...(prevDelivery ? { prevDelivery } : {}) }, unconfirmed };
    }
    case 'resolve':
      return { draft: draft.op_id === action.op_id ? { text: action.accepted ? '' : draft.text } : draft, unconfirmed: unconfirmed.filter(item => item.op_id !== action.op_id) };
    case 'reject_error':
      if (draft.op_id !== action.op_id) return state;
      return draft.prevDelivery
        ? { draft: { text: draft.text, sentText: draft.sentText ?? draft.text, op_id: draft.op_id, delivery: draft.prevDelivery }, unconfirmed }
        : { draft: { text: draft.text }, unconfirmed };
    case 'uncertain':
      return draft.op_id === action.op_id
        ? { draft: { ...draft, sentText: action.text, delivery: action.kind, prevDelivery: undefined }, unconfirmed }
        : { draft, unconfirmed: pushUnconfirmed(unconfirmed, action.op_id, action.text, action.kind) };
    case 'dismiss':
      return { draft, unconfirmed: unconfirmed.filter(item => item.op_id !== action.op_id) };
    default:
      return state;
  }
}

function approvalText(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function approvalBlock(key, text, label) {
  const preview = text.slice(0, 240).split('\n', 4).join('\n');
  return { key, text, label, preview: preview === text ? text : `${preview}…`, truncated: preview !== text };
}

function approvalBlocks(details, t) {
  const blocks = [];
  if (details?.tool) blocks.push(approvalBlock('tool', details.tool, t.runApprovalTool('')));
  if (details?.summary) blocks.push(approvalBlock('summary', details.summary, t.runApprovalSummary('')));
  for (const [key, text] of Object.entries(details?.fields ?? {})) {
    blocks.push(approvalBlock(key, text, t.runApprovalFields[key]));
  }
  for (const key of ['before', 'after']) {
    const text = details?.[key];
    if (text === undefined) continue;
    const lines = text ? text.replace(/\n$/, '').split('\n').length : 0;
    blocks.push(approvalBlock(key, text, t.runApprovalContent(key, lines, details.replaceAll)));
  }
  return blocks;
}

function changeText(change) {
  if (!change || typeof change !== 'object') return approvalText(change);
  const { diff, oldText, newText, old_string, new_string, ...metadata } = change;
  const lines = Object.keys(metadata).length ? [approvalText(metadata)] : [];
  if (diff != null) lines.push(approvalText(diff));
  for (const [sign, value] of [['-', oldText ?? old_string], ['+', newText ?? new_string]]) {
    if (typeof value === 'string') lines.push(value.split('\n').map(line => `${sign} ${line}`).join('\n'));
  }
  return lines.join('\n');
}

function reviewFields(op, input, summary) {
  const fields = {};
  const changes = input?.edits ?? op.changes ?? op.diff;
  const values = {
    cwd: op.cwd ?? input?.cwd, grantRoot: op.grantRoot, locations: op.locations,
    reason: op.reason, rawInput: op.rawInput, commandActions: op.commandActions,
    networkApprovalContext: op.networkApprovalContext, additionalPermissions: op.additionalPermissions,
    changes: Array.isArray(changes) ? changes.map(changeText).join('\n\n') : changes, preview: op.preview,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value == null || (typeof value === 'object' && !Object.keys(value).length)) continue;
    const text = approvalText(value);
    if (text.trim() && !(key === 'reason' && text === summary)) fields[key] = text;
  }
  return fields;
}

export function extractApprovalDetails(events, approvalId) {
  if (!Array.isArray(events) || !approvalId) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.kind !== 'approval_request') continue;
    const data = ev.data ?? {};
    const id = data.approval_id ?? data.id;
    if (String(id) !== String(approvalId)) continue;
    // The daemon keeps Claude requests, item events and permission events
    // nested. Read the action fields, never stringify the whole raw envelope.
    const op = data.request ?? data.item ?? data.raw ?? data;
    const tool = approvalText(op.tool_name ?? op.tool ?? op.name ?? op.action ?? data.tool);
    const input = op.input ?? op.params ?? op.args;
    const path = input?.file_path ?? input?.filePath ?? input?.path ?? op.file_path ?? op.path;
    const summary = approvalText(op.command ?? op.cmd ?? input?.command ?? input?.cmd ?? path ??
      op.summary ?? op.message ?? op.reason ?? input);
    const fields = reviewFields(op, input, summary);
    if (!tool.trim() && !summary.trim() && !data.method && !Object.keys(fields).length && !data.details_truncated) return null;
    const details = { id: String(id), tool: tool || approvalText(data.method), summary };
    if (Object.keys(fields).length) details.fields = fields;
    if (data.details_truncated) details.incomplete = true;
    if (path || /^(write|edit)$/i.test(tool)) {
      const fields = input ?? op;
      const before = fields.old_string ?? fields.oldString;
      const after = fields.new_string ?? fields.newString ?? fields.content;
      if (typeof before === 'string') details.before = before;
      if (typeof after === 'string') details.after = after;
      if (fields.replace_all === true || fields.replaceAll === true) details.replaceAll = true;
    }
    if (!summary.trim() && !Object.keys(fields).some(key => key !== 'cwd' && key !== 'preview') &&
      details.before === undefined && details.after === undefined) details.missing = true;
    return details;
  }
  return null;
}

export function createRunsTab({ React, call, Badge, Button, TextInput, Empty, SectionHead, Problem, requestId, timeoutMs }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  // A RunRow is keyed by run_id; this child is keyed by approval_id. Never
  // render a previous request's details while the next one is being fetched.
  function Approval({ t, runId, id, events, act, busy, stale }) {
    const [lookup, setLookup] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const fromLogs = extractApprovalDetails(events, id);
    const inLogs = Boolean(fromLogs);
    useEffect(() => {
      if (inLogs) return;
      const ctrl = new AbortController();
      call('agent.control', { run_id: runId, command: 'attach', last_seq: 0 }, { signal: ctrl.signal, timeoutMs }).then(res => {
        if (!ctrl.signal.aborted) setLookup({ details: extractApprovalDetails(res?.events, id) });
      }, error => {
        if (!ctrl.signal.aborted) setLookup({ error });
      });
      return () => ctrl.abort();
    }, [runId, id, attempt, inLogs]);
    const details = fromLogs ?? lookup?.details;
    const [reviewed, setReviewed] = useState(null);
    const blocks = approvalBlocks(details, t);
    const truncated = blocks.some(block => block.truncated);
    // A fresh attach can replace the preview while the same approval is pending.
    const expanded = reviewed !== null && reviewed.length === blocks.length && blocks.every((block, i) =>
      block.key === reviewed[i].key && block.text === reviewed[i].text && block.label === reviewed[i].label);
    const needsReview = truncated && !expanded;
    const cannotAllow = busy || stale || !details || details.missing || details.incomplete || needsReview;
    const decide = decision => {
      if (busy || (decision === 'allow' && cannotAllow)) return;
      return act(decision, { command: 'approve', approval_id: id, decision });
    };
    return h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'run-approval' },
      h('strong', { title: id }, t.pendingApproval),
      blocks.map(({ key, text, preview, label, truncated: clipped }) => h('div', { key, className: 'as-approval-block' },
        h('span', { className: 'as-muted' }, label),
        h('pre', { className: 'as-mono as-scroll', tabIndex: expanded && clipped ? 0 : undefined,
          'aria-label': label, 'data-testid': `run-approval-${key}` }, expanded ? text : preview))),
      details?.incomplete ? h('div', { 'data-testid': 'run-approval-incomplete' }, t.runApprovalIncomplete) :
        needsReview ? h('div', { 'data-testid': 'run-approval-truncated' }, t.runApprovalTruncated) : null,
      details?.missing && !details.incomplete ? h('div', { 'data-testid': 'run-approval-status' }, t.runApprovalNoAction) : null,
      !details ? h('div', { 'data-testid': 'run-approval-status' }, !lookup ? t.loading : t.runApprovalMissing) : null,
      !details && lookup?.error ? h(Problem, { t, error: lookup.error, testId: 'run-approval-error' }) : null,
      h('div', { className: 'as-actions', style: { marginTop: '6px' } },
        !details && lookup ? h(Button, { label: t.refresh, small: true, onClick: () => { setLookup(null); setAttempt(n => n + 1); }, testId: 'run-approval-refresh' }) : null,
        truncated ? h('button', { type: 'button', className: 'as-btn as-btn-small', 'aria-expanded': expanded,
          onClick: () => setReviewed(expanded ? null : blocks), 'data-testid': 'run-approval-expand' },
          expanded ? t.runApprovalCollapse : details.incomplete ? t.runApprovalPreview : t.runApprovalExpand) : null,
        details?.missing || details?.incomplete ? null : h(Button, { label: t.runApprove, small: true, variant: 'primary', disabled: cannotAllow, onClick: () => decide('allow'), testId: 'run-approve' }),
        h(Button, { label: t.runDeny, small: true, disabled: busy, onClick: () => decide('deny'), testId: 'run-deny' })));
  }

  function RunRow({ t, entry, workspaceLabel, sessionTargetId, run, busy, onDone, stale }) {
    const [logState, setLogState] = useState(null);
    const [tailing, setTailing] = useState(false);
    const [logError, setLogError] = useState(null);
    const [actionBusy, setActionBusy] = useState(null);
    const [actionError, setActionError] = useState(null);
    const [inputState, setInputState] = useState({ draft: { text: '' }, unconfirmed: [] });
    const [model, setModel] = useState(entry.model ?? '');
    const [effort, setEffort] = useState(entry.reasoning_effort ?? '');
    const [switchResult, setSwitchResult] = useState(null);
    const sendingInput = useRef(false);
    const actBusyRef = useRef(false);
    const lastAutoKey = useRef('');
    const openGenRef = useRef(0);
    const fetchSeqRef = useRef(0);
    const fetchCtrlRef = useRef(null);
    const aliveRef = useRef(true);
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; fetchCtrlRef.current?.abort(); }; }, []);

    const { draft, unconfirmed } = inputState;
    const active = entry.state === 'running';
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
        if (aliveRef.current) onReceipt?.(receipt);
        await onDone();
      } catch (failure) {
        if (!aliveRef.current) return;
        const unknownCodes = ['control-result-unknown', 'control-receipt-persist-failed'];
        const uncertain = !received && tag === 'input' && (!failure.code || /^http-5/.test(failure.code) ||
          [...unknownCodes, 'internal', 'network', 'timeout'].includes(failure.code));
        if (uncertain) {
          markUnconfirmed(payload.op_id, payload.text, unknownCodes.includes(failure.code) ? 'unknown' : 'unconfirmed');
        } else {
          if (tag === 'input' && payload.op_id) setInputState(current => transitionInputState(current, { type: 'reject_error', op_id: payload.op_id }));
          setActionError(failure);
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
    const whereLabel = workspaceLabel ? `${workspaceLabel} · ${entry.session_id}` : `${entry.environment_id} / ${entry.session_id}`;

    return h('div', { className: 'as-card', 'data-testid': 'agent-run', 'data-run-id': entry.run_id },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, `${entry.backend} · ${entry.model || 'default'}`),
        h(Badge, { state: entry.state, label: t.state[entry.state] ?? entry.state }),
        isSessionTarget ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'run-session-target' }, t.runSessionTarget) : null,
        hasExitCode ? h('span', { className: 'as-chip', 'data-tone': entry.exit_code === 0 ? 'ok' : 'warn', 'data-testid': 'run-exit-code' }, t.runExitCode ? t.runExitCode(entry.exit_code) : `exit ${entry.exit_code}`) : null,
        h('span', { className: 'as-sub as-grow as-mono', title: `${entry.environment_id} / ${entry.session_id} · ${t.seqLabel(entry.last_seq ?? 0)}` }, whereLabel),
        h('div', { className: 'as-actions' },
          h(Button, { label: logState !== null ? t.runHideLogs : t.runAttach, small: true, onClick: toggleLogs, testId: 'run-logs' }),
          active ? h(Button, { label: t.runInterrupt, small: true, disabled: actionBusy !== null, onClick: () => act('interrupt', { command: 'interrupt' }), testId: 'run-interrupt' }) : null)),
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
        h('div', { style: { flex: '1 1 180px' } }, h(TextInput, { value: model, onChange: setModel, placeholder: t.modelPlaceholder, ariaLabel: t.switchModel, testId: 'run-model-input' })),
        h('div', { style: { flex: '0 1 140px' } }, h(TextInput, { value: effort, onChange: setEffort, placeholder: t.effortPlaceholder, ariaLabel: t.effortPlaceholder, testId: 'run-effort-input' })),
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
            st.socket_path ? h('details', { className: 'as-muted' }, h('summary', null, t.details),
              h('code', { className: 'as-mono' }, st.socket_path)) : null))),
      h(SectionHead, { title: t.runs, count: runs.length }),
      staleRuns ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'runs-stale' }, t.staleRuns) : null,
      runs.length === 0 ? h(Empty, { text: t.noRuns })
        : runs.map(entry => h(RunRow, {
          key: entry.run_id, t, entry,
          workspaceLabel: workspaceLabelFor(entry.environment_id),
          sessionTargetId: targetBySession.get(entry.session_id) ?? null,
          run, busy, onDone: load, stale: staleRuns,
        })));
  };
}
