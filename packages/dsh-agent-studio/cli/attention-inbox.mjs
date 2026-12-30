// v2.0 Global Fleet Attention Inbox & Session Triage:
// Aggregates actionable items across all connected hosts & workspaces into 4 prioritized buckets
// (Pending Approvals, Running Tasks, PRs needing attention, and Unread Completed Runs) with 1-click settle.
// Strictly preserves #162: approval items link to review details rather than approving inline.
import { HostState, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';
import { loadRunPromptDigest } from './collab-rpc.mjs';
import { extractTitleText } from './session-search.mjs';

const TERMINAL_STATES = new Set([RunState.completed, RunState.failed, RunState.interrupted, RunState.cancelled]);
const ATTENTION_PR_STATES = new Set(['awaiting_human', 'ready_to_merge']);
const FAILING_CI_STATES = new Set(['failing', 'failed']);
const MAX_UNREAD_ITEMS = 30;
const MAX_SETTLE_BATCH = 100;
const MAX_ALL_UNREAD_SETTLE = 500;

function isUnreadTerminalRun(run) {
  if (!run || !TERMINAL_STATES.has(run.state)) return false;
  return !run.read_at && run.read !== true;
}

function runTimestamp(run) {
  return run.finished_at || run.updated_at || run.started_at || run.created_at || '';
}

function buildRunItem(kind, run, wsById, hostById) {
  const ws = wsById.get(run.environment_id) ?? null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : (run.host_id ? (hostById.get(run.host_id) ?? null) : null);
  return {
    id: `${kind}:${run.run_id}`,
    kind,
    run_id: run.run_id,
    session_id: run.session_id ?? null,
    parent_session_id: run.parent_session_id ?? null,
    workspace_id: run.environment_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? run.workspace_name ?? run.environment_id ?? '',
    workspace_kind: ws?.kind ?? 'host',
    host_id: host?.host_id ?? ws?.host_id ?? run.host_id ?? null,
    host_name: host?.name ?? run.host_name ?? '',
    backend: run.backend ?? '',
    model: run.model ?? '',
    state: run.state ?? '',
    label: run.label ?? '',
    pending_approval_id: run.pending_approval_id ?? null,
    usage_summary: run.usage_summary ?? null,
    diff_summary: run.diff_summary ?? null,
    ...(run.error_code || run.error ? { error: String(run.error_code || run.error).slice(0, 220) } : {}),
    ...(run.exit_code !== undefined && run.exit_code !== null ? { exit_code: run.exit_code } : {}),
    reason: runReason(kind, run),
    ...(run.started_at ? { started_at: run.started_at } : {}),
    ...(run.finished_at ? { finished_at: run.finished_at } : {}),
    ...(runDurationMs(run) !== undefined ? { duration_ms: runDurationMs(run) } : {}),
    timestamp: runTimestamp(run),
  };
}

/** Why a run is in the inbox, as a stable code the UI turns into words. */
function runReason(kind, run) {
  if (kind === 'approval') return 'approval_pending';
  if (kind === 'running') return 'running';
  if (run.state === RunState.failed) return 'failed';
  if (run.state === RunState.interrupted) return 'interrupted';
  if (run.state === RunState.cancelled) return 'cancelled';
  return 'completed_unread';
}

function runDurationMs(run) {
  const start = Date.parse(run.started_at ?? run.created_at ?? ''), end = Date.parse(run.finished_at ?? '');
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}

function buildPrItem(binding, wsById, hostById) {
  const ws = wsById.get(binding.environment_id) ?? null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : null;
  return {
    id: `pr:${binding.binding_id}`,
    kind: 'pr',
    binding_id: binding.binding_id,
    workspace_id: binding.environment_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? binding.environment_id ?? '',
    host_id: host?.host_id ?? ws?.host_id ?? null,
    host_name: host?.name ?? '',
    pr_number: binding.pr_number,
    repo: binding.repo ?? '',
    branch: binding.branch ?? '',
    url: binding.url ?? '',
    state: binding.state ?? 'open',
    ci_state: binding.ci_state ?? 'unknown',
    auto_rounds_used: binding.auto_rounds_used ?? 0,
    max_auto_rounds: binding.max_auto_rounds ?? 0,
    timestamp: binding.updated_at || binding.created_at || '',
  };
}

function buildAutopilotItem(apRun, wsById, hostById) {
  const ws = wsById.get(apRun.target_env_id) ?? null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : null;
  return {
    id: `autopilot:${apRun.ap_run_id}`,
    kind: 'autopilot',
    ap_run_id: apRun.ap_run_id,
    rule_id: apRun.rule_id ?? null,
    coder_run_id: apRun.coder_run_id ?? null,
    verifier_run_id: apRun.verifier_run_id ?? null,
    workspace_id: apRun.target_env_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? apRun.target_env_id ?? '',
    host_id: host?.host_id ?? ws?.host_id ?? null,
    host_name: host?.name ?? '',
    state: apRun.state ?? 'awaiting_human',
    verdict: apRun.verdict ?? null,
    trigger_kind: apRun.trigger_kind ?? '',
    summary: apRun.summary ?? apRun.error_code ?? '',
    timestamp: apRun.updated_at || apRun.finished_at || apRun.created_at || '',
  };
}

function buildCheckpointItem(cp, wsById, hostById) {
  const ws = wsById.get(cp.environment_id) ?? null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : null;
  return {
    id: `checkpoint:${cp.checkpoint_id}`,
    kind: 'checkpoint',
    checkpoint_id: cp.checkpoint_id,
    workflow_run_id: cp.workflow_run_id ?? null,
    project_id: cp.project_id ?? null,
    workspace_id: cp.environment_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? cp.environment_id ?? '',
    host_id: host?.host_id ?? ws?.host_id ?? null,
    host_name: host?.name ?? '',
    git_ref: cp.git_ref ?? null,
    expected_head_sha: cp.expected_head_sha ?? null,
    title: cp.title ?? cp.checkpoint_id,
    summary: cp.summary ?? '',
    state: cp.state ?? 'sleeping_awaiting_human',
    timestamp: cp.updated_at || cp.created_at || '',
  };
}

function buildTriageItem(item, wsById, hostById) {
  const ws = wsById.get(item.environment_id) ?? null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : null;
  return {
    id: `triage:${item.triage_id}`,
    kind: 'triage',
    triage_id: item.triage_id,
    project_id: item.project_id ?? null,
    workspace_id: item.environment_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? item.environment_id ?? '',
    host_id: host?.host_id ?? ws?.host_id ?? null,
    host_name: host?.name ?? '',
    priority: item.priority ?? 'info',
    source_kind: item.source_kind ?? 'manual',
    title: item.title ?? item.triage_id,
    summary: item.summary ?? '',
    suggested_action: item.suggested_action ?? '',
    requires_human: Boolean(item.requires_human),
    triage_model: item.triage_model ?? null,
    state: item.state ?? 'open',
    timestamp: item.updated_at || item.created_at || '',
  };
}

function buildTaskItem(task, wsById, hostById) {
  const ws = task.environment_id ? (wsById.get(task.environment_id) ?? null) : null;
  const host = ws ? (hostById.get(ws.host_id) ?? null) : null;
  return {
    id: `task:${task.task_id}`,
    kind: 'task',
    task_id: task.task_id,
    project_id: task.project_id ?? null,
    workspace_id: task.environment_id ?? null,
    dsh_workspace_id: ws?.dsh_workspace_id ?? null,
    workspace_name: ws?.name ?? task.environment_id ?? '',
    host_id: host?.host_id ?? ws?.host_id ?? null,
    host_name: host?.name ?? '',
    session_id: task.session_id ?? null,
    status: task.status ?? 'waiting_human',
    priority: task.priority ?? 'normal',
    title: task.title ?? task.task_id,
    next_step: task.next_step ?? '',
    progress_note: task.progress_note ?? '',
    timestamp: task.updated_at || task.created_at || '',
  };
}

/** Build the unified cross-host Fleet Attention Inbox snapshot. */
export function buildAttentionInbox(principal, input = {}, { hosts, workspaces, coordinator, runLineage, daemons, prReactions, autopilot, assistantTriage, assistantTasks } = {}) {
  const hostFilter = input?.host_id ? text(input.host_id, 'host_id') : '';
  const wsFilter = input?.workspace_id ? text(input.workspace_id, 'workspace_id') : '';

  const allHosts = (hosts?.list?.(principal) ?? []).filter(h => h && h.state !== HostState.removed);
  const hostById = new Map(allHosts.map(h => [h.host_id, h]));
  const allWs = workspaces?.list?.(principal, { include_failed: true }) ?? [];
  const wsById = new Map(allWs.map(w => [w.workspace_id, w]));

  const rawLive = coordinator?.list?.(principal) ?? [];
  const liveRuns = runLineage?.decorateRuns ? runLineage.decorateRuns(rawLive) : rawLive;
  const liveRunIds = new Set(liveRuns.map(r => r?.run_id).filter(Boolean));

  const mergedRuns = new Map();
  const journal = runLineage?.journal;
  if (journal?.hasTables?.()) {
    const onlineHostIds = resolveReconciledHostIds(daemons ?? runLineage?.daemons);
    try { journal.reconcileStaleRunning?.(principal, liveRunIds, { onlineHostIds }); }
    catch (err) { console.warn('agent-studio: inbox reconcileStaleRunning skipped:', err?.message ?? err); }
    const history = journal.listHistory(principal, { limit: 120, include_read: true }) ?? [];
    for (const r of history) if (r?.run_id) mergedRuns.set(r.run_id, r);
  }
  for (const r of liveRuns) {
    if (!r?.run_id) continue;
    const prev = mergedRuns.get(r.run_id);
    mergedRuns.set(r.run_id, prev ? { ...prev, ...r } : r);
  }

  const hasLiveWsCatalog = allWs.length > 0;
  const isKnownOrCentral = wsId => !hasLiveWsCatalog || !wsId || wsId === 'central' || wsById.has(wsId);
  const matchesFilter = (wsId, hostId) => {
    if (wsFilter && wsId !== wsFilter) return false;
    if (hostFilter) {
      const resolvedHost = hostId || wsById.get(wsId)?.host_id || '';
      if (resolvedHost !== hostFilter) return false;
    }
    return true;
  };

  const approvals = [];
  const running = [];
  const unread = [];
  for (const run of mergedRuns.values()) {
    if (!matchesFilter(run.environment_id, run.host_id)) continue;
    const isLive = liveRunIds.has(run.run_id);
    if (!isLive && !wsFilter && !isKnownOrCentral(run.environment_id)) continue;
    if (isLive && run.state === RunState.running && run.pending_approval_id) {
      approvals.push(buildRunItem('approval', run, wsById, hostById));
    } else if (isLive && run.state === RunState.running) {
      running.push(buildRunItem('running', run, wsById, hostById));
    } else if (!isLive && run.state === RunState.running) {
      const orphaned = { ...run, state: RunState.interrupted };
      if (isUnreadTerminalRun(orphaned)) unread.push(buildRunItem('unread', orphaned, wsById, hostById));
    } else if (isUnreadTerminalRun(run)) {
      unread.push(buildRunItem('unread', run, wsById, hostById));
    }
  }

  const prs = [];
  const bindings = prReactions?.list?.(principal) ?? [];
  for (const b of bindings) {
    if (!b || b.state === 'merged' || b.state === 'closed') continue;
    if (!matchesFilter(b.environment_id, null)) continue;
    if (!wsFilter && !isKnownOrCentral(b.environment_id)) continue;
    if (FAILING_CI_STATES.has(b.ci_state) || ATTENTION_PR_STATES.has(b.state)) {
      prs.push(buildPrItem(b, wsById, hostById));
    }
  }

  const autopilotItems = [];
  const apRuns = autopilot?.listRuns?.(principal, { limit: 30 }) ?? [];
  for (const ap of apRuns) {
    if (!ap || (ap.state !== 'awaiting_human' && ap.state !== 'failed')) continue;
    if (!matchesFilter(ap.target_env_id, null)) continue;
    if (!wsFilter && !isKnownOrCentral(ap.target_env_id)) continue;
    autopilotItems.push(buildAutopilotItem(ap, wsById, hostById));
  }

  const checkpoints = [];
  const cpIdSet = new Set();
  const rawCps = assistantTriage?.listCheckpoints?.(principal, { state: 'sleeping_awaiting_human', limit: 30 }) ?? [];
  for (const cp of rawCps) {
    if (!cp) continue;
    if (cp.environment_id && !matchesFilter(cp.environment_id, null)) continue;
    if (!cp.environment_id && (wsFilter || hostFilter)) continue;
    cpIdSet.add(cp.checkpoint_id);
    checkpoints.push(buildCheckpointItem(cp, wsById, hostById));
  }

  const byNewest = (a, b) => String(b.timestamp ?? '').localeCompare(String(a.timestamp ?? ''));
  approvals.sort(byNewest);
  checkpoints.sort(byNewest);
  running.sort(byNewest);
  prs.sort((a, b) => {
    const score = p => (FAILING_CI_STATES.has(p.ci_state) ? 2 : p.state === 'awaiting_human' ? 1 : 0);
    return (score(b) - score(a)) || byNewest(a, b);
  });
  autopilotItems.sort((a, b) => (Number(b.state === 'awaiting_human') - Number(a.state === 'awaiting_human')) || byNewest(a, b));
  unread.sort(byNewest);
  const clippedUnread = unread.slice(0, MAX_UNREAD_ITEMS);

  // Deduplicate open triage items ONLY against items actually surfaced in the inbox (after MAX_UNREAD_ITEMS cap, P2-2).
  const seenRunIds = new Set([...approvals, ...clippedUnread].map(r => r.run_id).filter(Boolean));
  const seenPrIds = new Set(prs.map(p => p.binding_id).filter(Boolean));
  const seenApIds = new Set(autopilotItems.map(a => a.ap_run_id).filter(Boolean));
  const isDuplicateTriage = item => {
    const dk = String(item?.dedupe_key ?? '');
    if (!dk) return false;
    if (dk.startsWith('run_fail:') && seenRunIds.has(dk.slice('run_fail:'.length))) return true;
    if (dk.startsWith('pr:')) {
      const bid = dk.split(':')[1];
      if (bid && seenPrIds.has(bid)) return true;
    }
    if (dk.startsWith('ap:')) {
      const apId = dk.split(':')[2];
      if (apId && seenApIds.has(apId)) return true;
    }
    if (dk.startsWith('wf:workflow_sleeping:')) {
      const cpId = dk.split(':')[3];
      if (cpId && cpIdSet.has(cpId)) return true;
    }
    return false;
  };
  const triage = [];
  const rawTriage = assistantTriage?.listTriage?.(principal, { state: 'open', limit: 40 }) ?? [];
  for (const item of rawTriage) {
    if (!item || isDuplicateTriage(item)) continue;
    if (item.environment_id && !matchesFilter(item.environment_id, null)) continue;
    if (!item.environment_id && (wsFilter || hostFilter)) continue;
    triage.push(buildTriageItem(item, wsById, hostById));
  }
  const tasks = [];
  const rawTasks = assistantTasks?.list?.(principal, { include_closed: false, limit: 40 }) ?? [];
  for (const task of rawTasks) {
    if (!task || (task.status !== 'waiting_human' && task.status !== 'blocked')) continue;
    if (task.environment_id && !matchesFilter(task.environment_id, null)) continue;
    if (!task.environment_id && (wsFilter || hostFilter)) continue;
    tasks.push(buildTaskItem(task, wsById, hostById));
  }
  tasks.sort(byNewest);

  const triageUrgent = triage.filter(t => t.priority === 'urgent').length;

  return {
    counts: {
      approvals: approvals.length,
      ...(checkpoints.length > 0 ? { checkpoints: checkpoints.length } : {}),
      ...(tasks.length > 0 ? { tasks: tasks.length } : {}),
      ...(triage.length > 0 ? { triage: triage.length } : {}),
      ...(triageUrgent > 0 ? { triage_urgent: triageUrgent } : {}),
      running: running.length,
      prs: prs.length,
      ...(autopilotItems.length > 0 ? { autopilot: autopilotItems.length } : {}),
      unread: clippedUnread.length,
      total_attention: approvals.length + checkpoints.length + tasks.length + triageUrgent + prs.length + autopilotItems.length + clippedUnread.length,
    },
    approvals,
    checkpoints,
    ...(tasks.length > 0 ? { tasks } : {}),
    triage,
    running,
    prs,
    autopilot: autopilotItems,
    unread: clippedUnread,
    // The list is capped; the UI must say so instead of presenting 30 as the whole backlog.
    unread_total: unread.length,
    generated_at: new Date().toISOString(),
  };
}

const TASK_LINE_MAX = 120;

/**
 * The inbox plus what a person needs to recognise each run: the session's title and the task it was given.
 * Both are best effort (a missing title service or digest only leaves the field out).
 */
export async function buildAttentionInboxEnriched(principal, input = {}, deps = {}) {
  const inbox = buildAttentionInbox(principal, input, deps);
  const items = [...inbox.approvals, ...inbox.running, ...inbox.unread];
  for (const item of items) {
    const digest = loadRunPromptDigest(deps.store, principal, item.run_id);
    const line = typeof digest === 'string' ? digest.split(/\r?\n/).map(l => l.trim()).find(Boolean) : '';
    if (line) item.task = line.length > TASK_LINE_MAX ? `${line.slice(0, TASK_LINE_MAX)}…` : line;
  }
  const bySession = new Map();
  for (const item of items) {
    const sid = SYNTHETIC_SESSION.test(item.session_id ?? '') ? (item.parent_session_id ?? item.session_id) : item.session_id;
    if (sid) (bySession.get(sid) ?? bySession.set(sid, []).get(sid)).push(item);
  }
  if (bySession.size > 0) {
    const titles = await readSessionTitles([...bySession.keys()].slice(0, 80), deps.ctx);
    for (const [sid, group] of bySession) if (titles.get(sid)) for (const item of group) item.session_title = titles.get(sid);
  }
  return inbox;
}

const SYNTHETIC_SESSION = /^(?:subagent|pr-fix|autopilot|race|verifier|wf)-/i;

export async function readSessionTitles(ids, ctx) {
  const titles = new Map();
  const service = ctx?.get?.('sessionTitle') ?? ctx?.sessionTitle;
  for (const id of ids) {
    const live = ctx?.sessions?.get?.(id);
    if (!live || typeof service?.get !== 'function') continue;
    try { const title = extractTitleText(service.get(live)); if (title) titles.set(id, title); } catch (err) { void err; }
  }
  const query = ctx?.get?.('sessionQuery') ?? ctx?.sessionQuery;
  const missing = ids.filter(id => !titles.has(id));
  if (missing.length > 0 && typeof query?.readTitleSnapshots === 'function') {
    try {
      const snaps = await query.readTitleSnapshots(missing);
      (Array.isArray(snaps) ? snaps : []).forEach((res, index) => {
        const id = res?.value?.session?.id ?? missing[index];
        const title = extractTitleText(res?.status === 'fulfilled' ? res.value?.title : res?.title);
        if (id && title) titles.set(id, title);
      });
    } catch (err) { console.warn('agent-studio: inbox title lookup skipped:', err?.message ?? err); }
  }
  return titles;
}

/** Mark one, several, or all unread completed runs (and optional open triage IDs) as read / settled cleanly. */
export function settleInboxItems(principal, input = {}, { runLineage, assistantTriage, store } = {}) {
  // Validate all inputs BEFORE any DB mutation (P2-1).
  let triageIds = [];
  if (input.triage_ids !== undefined) {
    requireThat(Array.isArray(input.triage_ids) && input.triage_ids.length <= MAX_SETTLE_BATCH,
      'invalid-input', `triage_ids must contain at most ${MAX_SETTLE_BATCH} items`);
    if (input.triage_ids.length > 0) {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      triageIds = input.triage_ids.map((v, i) => text(v, `triage_ids[${i}]`, 128));
    }
  }
  const hasRunIds = Array.isArray(input.run_ids) && input.run_ids.length > 0;
  const wantRuns = input.all_unread === true || hasRunIds || triageIds.length === 0;
  let targetIds = [];
  const journal = runLineage?.journal;
  if (wantRuns) {
    requireThat(Boolean(journal?.hasTables?.()), 'journal-unavailable', 'run journal tables are not initialized');
    if (input.all_unread === true) {
      const history = journal.listHistory(principal, { limit: MAX_ALL_UNREAD_SETTLE, include_read: false }) ?? [];
      const completedOnly = input.completed_only === true;
      targetIds = history
        .filter(r => isUnreadTerminalRun(r) && (!completedOnly || r.state === RunState.completed))
        .map(r => r.run_id);
    } else {
      requireThat(Array.isArray(input.run_ids) && input.run_ids.length > 0 && input.run_ids.length <= MAX_SETTLE_BATCH,
        'invalid-input', `run_ids must contain 1 to ${MAX_SETTLE_BATCH} run IDs (or set all_unread: true)`);
      targetIds = input.run_ids.map((v, i) => text(v, `run_ids[${i}]`));
    }
  }
  const runTx = fn => (typeof (store ?? runLineage?.store)?.transaction === 'function' ? (store ?? runLineage?.store).transaction(fn) : fn());
  return runTx(() => {
    const settledTriage = [];
    for (const tid of triageIds) {
      assistantTriage.resolveTriage(principal, tid, 'dismissed');
      settledTriage.push(tid);
    }
    const settled = [];
    for (const rid of targetIds) {
      try {
        journal.markRead(principal, rid, true);
        settled.push(rid);
        // Prevent settled failed runs from reappearing as zombie triage cards (Wave C5).
        try { assistantTriage?.autoResolveByDedupePrefix?.(principal, `run_fail:${rid}`, { state: 'dismissed' }); }
        catch (tErr) { console.warn('agent-studio: inbox settle triage sync skipped for %s: %s', rid, tErr?.message ?? tErr); }
      } catch (err) {
        if (input.all_unread !== true) throw err;
        console.warn('agent-studio: inbox settle skipped for %s: %s', rid, err?.message ?? err);
      }
    }
    return { settled_ids: settled, settled_count: settled.length, ...(settledTriage.length ? { settled_triage_ids: settledTriage } : {}) };
  });
}
