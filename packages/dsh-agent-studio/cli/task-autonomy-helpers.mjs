// Shared helpers for Wave X1-B / Wave Y1-1 Task Autonomy:
// - Full I17/I23 secret scrubbing (Bearer/Basic/JWT/PEM/AWS/Slack/GitHub/key=val/URL creds)
// - Task collaboration KV persistence (`task_collab:<principal>:<taskId>`)
// - Run history + usage + last_text hydration via real `journal.listHistory` & `decorateRuns`
// - Closed-loop PR/CI event -> Task timeline & status reconciliation (`reconcilePrEventForTask`)
import { id, requireThat } from '../store.mjs';

const COLLAB_KV_PREFIX = 'task_collab:';
export const MAX_SUBTASKS = 40;
export const MAX_COMMENTS = 80;
export const MAX_COMMENT_CHARS = 2000;
export const MAX_SUBTASK_CHARS = 240;

export const TERMINAL_RUN_STATES = new Set(['completed', 'exited', 'failed', 'error', 'interrupted', 'cancelled']);

const SECRET_SCRUB_RE = new RegExp([
  '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)',
  '(?:Bearer|Basic|Token)\\s+[A-Za-z0-9._~+/=-]{8,}',
  'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',
  '(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}',
  'gh[pousr]_[A-Za-z0-9]{16,}',
  'github_pat_[A-Za-z0-9_]{16,}',
  'glpat-[A-Za-z0-9_-]{10,}',
  'AKIA[0-9A-Z]{16}',
  'xox[baprs]-[A-Za-z0-9-]{10,}',
  'AIza[0-9A-Za-z_-]{20,}',
  'https?:\\/\\/[^/\\s:@]+:[^/\\s@]+@',
  '\\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|private[_-]?key)\\s*[:=]\\s*[^\\s\'";,]{6,}',
].join('|'), 'gi');

function collabKvKey(principal, taskId) {
  return `${COLLAB_KV_PREFIX}${principal}:${taskId}`;
}

export function scrubCollabText(raw, maxLen = MAX_COMMENT_CHARS) {
  const clean = String(raw ?? '').trim().replace(SECRET_SCRUB_RE, '[REDACTED]');
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function emptyCollab() {
  return {
    assignee: null,
    auto_review_gate: true,
    last_reconciled_run_id: null,
    last_pr_event_sig: null,
    subtasks: [],
    comments: [],
  };
}

export function loadTaskCollab(store, principal, taskId) {
  if (!store?.db || !principal || !taskId) return emptyCollab();
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(collabKvKey(principal, taskId));
    if (!row?.value) return emptyCollab();
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object') return emptyCollab();
    return {
      assignee: parsed.assignee && typeof parsed.assignee === 'object' ? parsed.assignee : null,
      auto_review_gate: parsed.auto_review_gate !== false,
      last_reconciled_run_id: typeof parsed.last_reconciled_run_id === 'string' ? parsed.last_reconciled_run_id : null,
      last_pr_event_sig: typeof parsed.last_pr_event_sig === 'string' ? parsed.last_pr_event_sig : null,
      subtasks: Array.isArray(parsed.subtasks) ? parsed.subtasks.slice(0, MAX_SUBTASKS) : [],
      comments: Array.isArray(parsed.comments) ? parsed.comments.slice(-MAX_COMMENTS) : [],
    };
  } catch (err) {
    console.warn('agent-studio: loadTaskCollab skipped:', err?.message ?? err);
    return emptyCollab();
  }
}

export function saveTaskCollab(store, principal, taskId, next) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  const bounded = {
    assignee: next.assignee ?? null,
    auto_review_gate: next.auto_review_gate !== false,
    last_reconciled_run_id: next.last_reconciled_run_id ?? null,
    last_pr_event_sig: next.last_pr_event_sig ?? null,
    subtasks: (Array.isArray(next.subtasks) ? next.subtasks : []).slice(0, MAX_SUBTASKS),
    comments: (Array.isArray(next.comments) ? next.comments : []).slice(-MAX_COMMENTS),
  };
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(collabKvKey(principal, taskId), JSON.stringify(bounded));
  return bounded;
}

export function deleteTaskCollab(store, principal, taskId) {
  if (!store?.db || !principal || !taskId) return;
  try {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(collabKvKey(principal, taskId));
  } catch (err) {
    console.warn('agent-studio: deleteTaskCollab skipped:', err?.message ?? err);
  }
}

export function appendComment(collab, { author_kind = 'owner', author_label = 'Owner', body, run_id = null }) {
  const cleanBody = scrubCollabText(body, MAX_COMMENT_CHARS);
  requireThat(cleanBody.length > 0, 'invalid-input', 'comment body cannot be empty');
  const comment = {
    id: id('cmt'),
    author_kind,
    author_label: String(author_label || author_kind).slice(0, 64),
    body: cleanBody,
    ...(run_id ? { run_id } : {}),
    created_at: new Date().toISOString(),
  };
  collab.comments = [...collab.comments, comment].slice(-MAX_COMMENTS);
  return comment;
}

function mergeRunFields(base, incoming) {
  if (!base) return incoming;
  if (!incoming) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(incoming)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  if (incoming.usage_summary && Number(incoming.usage_summary.cost_usd ?? 0) >= Number(base.usage_summary?.cost_usd ?? 0)) {
    out.usage_summary = incoming.usage_summary;
  }
  return out;
}

function extractLastTextFromEvents(principal, runId, runLineage, lastSeqHint = 0) {
  const journal = runLineage?.journal;
  if (!runId || !journal) return null;
  const readFn = typeof journal.replayEvents === 'function'
    ? journal.replayEvents.bind(journal)
    : (typeof journal.readEvents === 'function' ? journal.readEvents.bind(journal) : null);
  if (!readFn) return null;
  try {
    journal.flushEvents?.();
    const afterSeq = Math.max(0, (Number(lastSeqHint) || 0) - 80);
    const res = readFn(principal, runId, { after_seq: afterSeq, limit: 80 });
    const events = Array.isArray(res?.events) ? res.events : (Array.isArray(res) ? res : []);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const d = ev?.data && typeof ev.data === 'object' ? ev.data : ev;
      const txt = d?.text ?? d?.message ?? d?.summary ?? d?.output ?? null;
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
  } catch (err) {
    void err;
  }
  return null;
}

export function lookupEnrichedRunRecord(principal, runId, { coordinator, runLineage } = {}) {
  if (!runId) return null;
  let hist = null;
  try { hist = runLineage?.journal?.getRun?.(principal, runId) ?? null; } catch (err) { void err; }
  const rawLive = coordinator?.list?.(principal)?.find(r => r?.run_id === runId) ?? null;
  const live = rawLive && typeof runLineage?.decorateRun === 'function' ? runLineage.decorateRun(rawLive) : rawLive;
  const merged = mergeRunFields(hist, live);
  if (!merged) return null;
  if (!merged.last_text) {
    const tail = extractLastTextFromEvents(principal, runId, runLineage, merged.last_seq ?? hist?.last_seq ?? 0);
    if (tail) merged.last_text = tail;
  }
  return merged;
}

export function collectTaskRunsAndArtifacts(principal, task, { coordinator, runLineage, workflowEngine } = {}) {
  const byId = new Map();
  const wf = task.workflow_run_id && typeof workflowEngine?.getRun === 'function'
    ? (() => { try { return workflowEngine.getRun(principal, task.workflow_run_id); } catch { return null; } })()
    : null;
  const wfSessionId = task.workflow_run_id ? `wf-${task.workflow_run_id}` : '';
  const wfRunIds = new Set();
  for (const s of Array.isArray(wf?.stages) ? wf.stages : []) {
    if (s?.remote_run_id) wfRunIds.add(s.remote_run_id);
    if (s?.run_id) wfRunIds.add(s.run_id);
    if (s?.tasks && typeof s.tasks === 'object') {
      for (const sub of Object.values(s.tasks)) {
        if (sub?.remote_run_id) wfRunIds.add(sub.remote_run_id);
        if (sub?.run_id) wfRunIds.add(sub.run_id);
      }
    }
  }
  const addRun = r => {
    if (!r?.run_id) return;
    byId.set(r.run_id, mergeRunFields(byId.get(r.run_id), r));
  };
  const listHist = typeof runLineage?.journal?.listHistory === 'function'
    ? runLineage.journal.listHistory.bind(runLineage.journal)
    : (typeof runLineage?.journal?.listRuns === 'function' ? runLineage.journal.listRuns.bind(runLineage.journal) : null);
  if (listHist) {
    if (task.session_id) for (const r of listHist(principal, { session_id: task.session_id, limit: 20 }) ?? []) addRun(r);
    if (wfSessionId) for (const r of listHist(principal, { session_id: wfSessionId, limit: 20 }) ?? []) addRun(r);
  }
  if (task.run_id && typeof runLineage?.journal?.getRun === 'function') {
    const one = runLineage.journal.getRun(principal, task.run_id);
    if (one) addRun(one);
  }
  const liveRaw = coordinator?.list?.(principal) ?? [];
  const liveList = typeof runLineage?.decorateRuns === 'function' ? runLineage.decorateRuns(liveRaw) : liveRaw;
  for (const r of liveList) {
    if (!r?.run_id) continue;
    if (r.run_id === task.run_id || (task.session_id && r.session_id === task.session_id) || (wfSessionId && r.session_id === wfSessionId) || wfRunIds.has(r.run_id)) {
      addRun(r);
    }
  }
  const sorted = [...byId.values()]
    .sort((a, b) => String(b.started_at || b.created_at || b.updated_at || '').localeCompare(String(a.started_at || a.created_at || a.updated_at || '')))
    .slice(0, 25);
  const runs = sorted.map((r, idx) => {
    const tail = r.last_text || (idx < 3 ? extractLastTextFromEvents(principal, r.run_id, runLineage, r.last_seq ?? 0) : null);
    return {
      run_id: r.run_id,
      session_id: r.session_id ?? null,
      environment_id: r.environment_id ?? null,
      backend: r.backend ?? '',
      model: r.model ?? '',
      state: r.state ?? '',
      label: r.label ?? null,
      started_at: r.started_at ?? r.created_at ?? null,
      finished_at: r.finished_at ?? null,
      cost_usd: Number(r.usage_summary?.cost_usd ?? r.cost_usd ?? 0) || 0,
      error: r.error ? scrubCollabText(r.error, 240) : null,
      last_text: tail ? scrubCollabText(tail, 400) : null,
    };
  });

  const artifacts = [];
  if (wf?.artifacts && typeof wf.artifacts === 'object') {
    for (const [k, v] of Object.entries(wf.artifacts)) {
      if (k.startsWith('_') || v === null || v === undefined || String(v).trim() === '') continue;
      artifacts.push({ id: `art:${k}`, label: k, text: scrubCollabText(typeof v === 'string' ? v : JSON.stringify(v, null, 2), 2000) });
    }
  }
  for (const st of Array.isArray(wf?.stages) ? wf.stages : []) {
    if (st?.output_summary) artifacts.push({ id: `st:${st.stage_id}`, label: `${st.stage_id}.summary`, text: scrubCollabText(st.output_summary, 2000) });
  }
  const runsCost = runs.reduce((sum, r) => sum + (Number(r.cost_usd) || 0), 0);
  const wfSpend = Number(wf?.artifacts?._spent_usd || 0) || 0;
  return { runs, artifacts, total_cost_usd: Math.max(runsCost, wfSpend) };
}

/**
 * Wave Y1-1 Closed-Loop PR/CI -> Task Sync:
 * When a bound PR experiences CI failure, changes requested, or merge, records a deduplicated system
 * comment on the linked task, moves `in_progress` -> `waiting_human` on failure/review, and pushes an SSE tick.
 */
export function reconcilePrEventForTask(principal, prEvent, { store, assistantTasks, getHub } = {}) {
  if (!store?.db || !assistantTasks || !prEvent) return 0;
  const binding = prEvent.binding ?? prEvent;
  const bindingId = prEvent.binding_id ?? binding?.binding_id ?? null;
  if (!bindingId) return 0;
  const evType = String(prEvent.type ?? '').toLowerCase();
  const prState = String(binding?.state ?? '').toLowerCase();
  const prErrCode = String(binding?.error_code ?? '').toLowerCase();
  const ciState = String(binding?.ci_state ?? '').toLowerCase();
  const reviewState = String(binding?.review_state ?? '').toLowerCase();
  const headSha = String(binding?.last_head_sha ?? binding?.head_sha ?? '');
  const prLabel = binding?.pr_number
    ? `${binding?.repo ? `${binding.repo} ` : ''}PR #${binding.pr_number}`
    : (binding?.pr_url || bindingId);

  let category = null;
  let body = '';
  let moveToReview = false;
  if (evType === 'merged' || prState === 'merged' || prErrCode === 'pr-merged') {
    category = 'merged';
    body = `${prLabel} 已合并（head ${headSha.slice(0, 7) || 'merged'}），请确认是否可将任务标为完成。`;
  } else if (evType === 'ci_failed' || evType === 'checks_failed' || ciState === 'failed' || ciState === 'failing') {
    category = 'ci_failed';
    const failedNames = Array.isArray(binding?.failed_checks) && binding.failed_checks.length > 0
      ? `：${binding.failed_checks.slice(0, 4).join(', ')}`
      : '';
    body = `${prLabel} CI 检查失败${failedNames}。可直接点击「修复 CI」或打开 PR 面板查看日志。`;
    moveToReview = true;
  } else if (evType === 'changes_requested' || reviewState === 'changes_requested') {
    category = 'changes_requested';
    body = `${prLabel} 收到审阅修改意见（Changes Requested），请复核并派发修复。`;
    moveToReview = true;
  } else if (evType === 'ci_passed' || ciState === 'passed' || ciState === 'passing') {
    category = 'ci_passed';
    body = `${prLabel} 全部 CI 检查已通过，可前往 PR 面板审阅并合并。`;
  }
  if (!category) return 0;

  const sig = `${bindingId}:${category}:${headSha.slice(0, 12)}`;
  let touched = 0;
  try {
    const tasks = assistantTasks.list(principal, { include_closed: false, limit: 200 }) ?? [];
    for (const t of tasks) {
      if (t?.pr_binding_id !== bindingId) continue;
      const collab = loadTaskCollab(store, principal, t.task_id);
      if (collab.last_pr_event_sig === sig) continue;
      if (moveToReview && t.status === 'in_progress') {
        try {
          assistantTasks.update(principal, t.task_id, {
            status: 'waiting_human',
            progress_note: scrubCollabText(`[PR/${category}] ${body}`, 1000),
          }, { actor: 'assistant_action', triageMode: false });
        } catch (err) {
          console.warn('agent-studio: PR->task review transition skipped:', err?.message ?? err);
          continue;
        }
      }
      appendComment(collab, { author_kind: 'system', author_label: 'PR / CI', body });
      collab.last_pr_event_sig = sig;
      saveTaskCollab(store, principal, t.task_id, collab);
      touched += 1;
      getHub?.()?.publish?.({ topic: 'assistant', action: 'task.pr_event', resource_id: t.task_id, detail: { binding_id: bindingId, category } });
    }
  } catch (err) {
    console.warn('agent-studio: reconcilePrEventForTask skipped:', err?.message ?? err);
  }
  return touched;
}
