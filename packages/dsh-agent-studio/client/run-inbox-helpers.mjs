// Pure helpers, attention-inbox classification, and structured approval card for RunsTab (M1, #61, #67, #161-#179).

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

export function inputSnippet(text) {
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

export function approvalBlocks(details, t) {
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
      const f = input ?? op;
      const before = f.old_string ?? f.oldString;
      const after = f.new_string ?? f.newString ?? f.content;
      if (typeof before === 'string') details.before = before;
      if (typeof after === 'string') details.after = after;
      if (f.replace_all === true || f.replaceAll === true) details.replaceAll = true;
    }
    if (!summary.trim() && !Object.keys(fields).some(key => key !== 'cwd' && key !== 'preview') &&
      details.before === undefined && details.after === undefined) details.missing = true;
    return details;
  }
  return null;
}

export const RUN_BUCKETS = Object.freeze(['needs_attention', 'running', 'completed', 'archived']);

/**
 * Classify an AgentRun into its M1 attention inbox bucket:
 * - `needs_attention`: pending approval, start_uncertain, unconfirmed input, running with error, or unacknowledged failed.
 * - `running`: active run without immediate human action needed.
 * - `completed`: unacknowledged completed run (bounded best-effort list under D6-A).
 * - `archived`: interrupted run or locally acknowledged completed/failed run.
 */
export function classifyRunBucket(entry, { hasUnconfirmedInput = false, acknowledged = false } = {}) {
  if (!entry || typeof entry !== 'object') return 'archived';
  const active = entry.state === 'running';
  const hasApproval = active && Boolean(entry.pending_approval_id);
  if (hasApproval || entry.start_uncertain === true || hasUnconfirmedInput || (active && Boolean(entry.error))) {
    return 'needs_attention';
  }
  if (entry.state === 'failed') return acknowledged ? 'archived' : 'needs_attention';
  if (active) return 'running';
  if (entry.state === 'completed') return acknowledged ? 'archived' : 'completed';
  return 'archived';
}

/**
 * Group runs inside an inbox bucket by optional D6-A `parent_session_id` (M3).
 * Runs without `parent_session_id` remain top-level single cards; runs with `parent_session_id`
 * collapse into a parent orchestrator session tree preserving first-appearance order.
 */
export function groupRunsByParentSession(bucketRuns) {
  const items = [];
  const groups = new Map();
  for (const run of bucketRuns ?? []) {
    const parentId = typeof run?.parent_session_id === 'string' && run.parent_session_id.trim() ? run.parent_session_id.trim() : '';
    if (!parentId) {
      items.push({ kind: 'single', run });
      continue;
    }
    let group = groups.get(parentId);
    if (!group) {
      group = { kind: 'parent_group', parent_session_id: parentId, runs: [], summary: { total: 0, running: 0, attention: 0, completed: 0, failed: 0 } };
      groups.set(parentId, group);
      items.push(group);
    }
    group.runs.push(run);
    group.summary.total += 1;
    if (run.state === 'running') {
      group.summary.running += 1;
      if (run.pending_approval_id || run.start_uncertain || run.error) group.summary.attention += 1;
    } else if (run.state === 'completed') {
      group.summary.completed += 1;
    } else if (run.state === 'failed') {
      group.summary.failed += 1;
      group.summary.attention += 1;
    }
  }
  return items;
}

const READ_STORAGE_KEY = 'agent-studio-runs-read';
export function loadReadRunIds() {
  try {
    const raw = globalThis.sessionStorage?.getItem(READ_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
export function saveReadRunIds(ids) {
  try {
    globalThis.sessionStorage?.setItem(READ_STORAGE_KEY, JSON.stringify(ids.slice(-200)));
  } catch { /* ignore storage unavailable */ }
}

/** Structured approval card keyed by approval_id inside a RunRow. */
export function createApprovalCard({ React, call, Button, Problem, timeoutMs }) {
  const h = React.createElement;
  const { useState, useEffect = () => {} } = React;
  return function Approval({ t, runId, id, events, act, busy, stale }) {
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
  };
}
