// Wave X1-B: Multica-Grade Task Collaboration (Subtasks, Comments) & Autonomous Agent Dispatch Loop.
// Dispatches an assigned Code Agent run from any task and automatically transitions `in_progress` -> `waiting_human`
// (In Review) with a redacted completion summary comment when the run finishes, enforcing the human review gate (Q16/Q21).
import { ChannelState, EnvironmentState, StudioError, fields, id, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { resolveBareHostBackendEnv } from './code-agents-auth.mjs';
import { assertSandboxBackendInstalled } from './sandbox-tools-probe.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';
import { handleCreateManagedSession } from './session-managed-rpc.mjs';

export const TASK_AUTONOMY_RPC_METHODS = Object.freeze([
  'task.detail.get',
  'task.comment.add',
  'task.subtask.mutate',
  'task.dispatch',
]);

const COLLAB_KV_PREFIX = 'task_collab:';
const MAX_SUBTASKS = 40;
const MAX_COMMENTS = 80;
const MAX_COMMENT_CHARS = 2000;
const MAX_SUBTASK_CHARS = 240;
const TERMINAL_RUN_STATES = new Set(['completed', 'exited', 'failed', 'error', 'interrupted', 'cancelled']);
const SECRET_SCRUB_RE = /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|https?:\/\/[^/\s:@]+:[^/\s@]+@)/gi;

function collabKvKey(principal, taskId) {
  return `${COLLAB_KV_PREFIX}${principal}:${taskId}`;
}

export function scrubCollabText(raw, maxLen = MAX_COMMENT_CHARS) {
  const clean = String(raw ?? '').trim().replace(SECRET_SCRUB_RE, '[REDACTED]');
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function emptyCollab() {
  return {
    assignee: null,
    auto_review_gate: true,
    last_reconciled_run_id: null,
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

function appendComment(collab, { author_kind = 'owner', author_label = 'Owner', body, run_id = null }) {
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

function lookupRunRecord(principal, runId, { coordinator, runLineage } = {}) {
  if (!runId) return null;
  const live = coordinator?.list?.(principal)?.find(r => r?.run_id === runId) ?? null;
  if (live) return live;
  try {
    return runLineage?.journal?.getRun?.(principal, runId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Reconcile an autonomously dispatched task once its bound run reaches a terminal state:
 * transitions `in_progress` -> `waiting_human` (human review gate) and appends a redacted summary comment idempotently.
 */
export function reconcileTaskAutonomy(principal, task, deps = {}) {
  const { store, assistantTasks, coordinator, runLineage } = deps;
  if (!task?.task_id || !task.run_id || !store?.db) return { task, collab: loadTaskCollab(store, principal, task?.task_id), transitioned: false };
  const collab = loadTaskCollab(store, principal, task.task_id);
  if (!collab.auto_review_gate || collab.last_reconciled_run_id === task.run_id) {
    return { task, collab, transitioned: false };
  }
  const run = lookupRunRecord(principal, task.run_id, { coordinator, runLineage });
  if (!run || !TERMINAL_RUN_STATES.has(String(run.state || '').toLowerCase())) {
    return { task, collab, transitioned: false };
  }

  const state = String(run.state || 'completed').toLowerCase();
  const okState = state === 'completed' || state === 'exited';
  const costVal = Number(run.usage_summary?.cost_usd ?? run.cost_usd ?? 0) || 0;
  const costStr = costVal > 0 ? ` · $${costVal.toFixed(3)}` : '';
  const summaryRaw = run.last_text || run.error || (okState ? '执行已完成，等待人工审阅与确认。' : `运行以状态 ${state} 结束，请检查日志。`);
  const summarySnippet = scrubCollabText(summaryRaw, 600);
  const label = collab.assignee?.label || `${run.backend || 'agent'}${run.model ? ` · ${run.model}` : ''}`;

  let updatedTask = task;
  let transitioned = false;
  if (task.status === 'in_progress' && assistantTasks?.update) {
    try {
      updatedTask = assistantTasks.update(principal, task.task_id, {
        status: 'waiting_human',
        progress_note: scrubCollabText(`[${okState ? '待审阅' : state}] ${label}${costStr}: ${summarySnippet}`, 1000),
      }, { actor: 'assistant_action', triageMode: false });
      transitioned = true;
    } catch (err) {
      console.warn('agent-studio: task autonomy transition skipped:', err?.message ?? err);
    }
  }
  appendComment(collab, {
    author_kind: 'agent',
    author_label: label,
    run_id: task.run_id,
    body: `${okState ? '已完成执行并转入「待你审阅」' : `执行结束（${state}）并转入「待你审阅」`}${costStr}\n${summarySnippet}`,
  });
  collab.last_reconciled_run_id = task.run_id;
  const savedCollab = saveTaskCollab(store, principal, task.task_id, collab);
  store?.audit?.(principal, 'task.autonomy.review_gate', task.task_id, transitioned ? 'waiting_human' : state, {
    run_id: task.run_id,
    run_state: state,
    cost_usd: costVal,
  });
  return { task: updatedTask, collab: savedCollab, transitioned };
}

/** Subscribe to coordinator run-completion events so dispatched tasks auto-move to `waiting_human` in real time. */
export function installTaskAutonomyRunWatcher({ coordinator, assistantTasks, store, runLineage, principal, getHub } = {}) {
  if (typeof coordinator?.onEvent !== 'function' || !assistantTasks || !store?.db) return () => {};
  return coordinator.onEvent(ev => {
    const runId = ev?.run_id ?? ev?.run?.run_id;
    const state = String(ev?.state ?? ev?.run?.state ?? '').toLowerCase();
    if (!runId || !TERMINAL_RUN_STATES.has(state)) return;
    try {
      const openTasks = assistantTasks.list(principal, { include_closed: false, limit: 200 }) ?? [];
      for (const t of openTasks) {
        if (t?.run_id === runId) {
          const res = reconcileTaskAutonomy(principal, t, { store, assistantTasks, coordinator, runLineage });
          if (res.transitioned) {
            getHub?.()?.publish?.('assistant', { kind: 'task.review_ready', task_id: t.task_id, run_id: runId });
          }
        }
      }
    } catch (err) {
      console.warn('agent-studio: task autonomy watcher skipped:', err?.message ?? err);
    }
  });
}

function collectTaskRunsAndArtifacts(principal, task, { coordinator, runLineage, workflowEngine } = {}) {
  const byId = new Map();
  const wf = task.workflow_run_id && typeof workflowEngine?.getRun === 'function'
    ? (() => { try { return workflowEngine.getRun(principal, task.workflow_run_id); } catch { return null; } })()
    : null;
  const wfSessionId = task.workflow_run_id ? `wf-${task.workflow_run_id}` : '';
  const wfRunIds = new Set(
    (Array.isArray(wf?.stages) ? wf.stages : []).map(s => s?.run_id).filter(Boolean),
  );
  const addRun = r => {
    if (!r?.run_id) return;
    const prev = byId.get(r.run_id) ?? {};
    byId.set(r.run_id, { ...prev, ...r });
  };
  if (typeof runLineage?.journal?.listRuns === 'function') {
    if (task.session_id) for (const r of runLineage.journal.listRuns(principal, { session_id: task.session_id, limit: 20 }) ?? []) addRun(r);
    if (wfSessionId) for (const r of runLineage.journal.listRuns(principal, { session_id: wfSessionId, limit: 20 }) ?? []) addRun(r);
  }
  if (task.run_id && typeof runLineage?.journal?.getRun === 'function') {
    const one = runLineage.journal.getRun(principal, task.run_id);
    if (one) addRun(one);
  }
  for (const r of coordinator?.list?.(principal) ?? []) {
    if (!r?.run_id) continue;
    if (r.run_id === task.run_id || (task.session_id && r.session_id === task.session_id) || (wfSessionId && r.session_id === wfSessionId) || wfRunIds.has(r.run_id)) {
      addRun(r);
    }
  }
  const runs = [...byId.values()]
    .sort((a, b) => String(b.started_at || b.created_at || '').localeCompare(String(a.started_at || a.created_at || '')))
    .slice(0, 25)
    .map(r => ({
      run_id: r.run_id,
      session_id: r.session_id ?? null,
      environment_id: r.environment_id ?? null,
      backend: r.backend ?? '',
      model: r.model ?? '',
      state: r.state ?? '',
      label: r.label ?? null,
      started_at: r.started_at ?? null,
      finished_at: r.finished_at ?? null,
      cost_usd: Number(r.usage_summary?.cost_usd ?? r.cost_usd ?? 0) || 0,
      error: r.error ? scrubCollabText(r.error, 240) : null,
      last_text: r.last_text ? scrubCollabText(r.last_text, 400) : null,
    }));

  const artifacts = [];
  if (wf?.artifacts && typeof wf.artifacts === 'object') {
    for (const [k, v] of Object.entries(wf.artifacts)) {
      if (k.startsWith('_') || v === null || v === undefined || String(v).trim() === '') continue;
      artifacts.push({ id: `art:${k}`, label: k, text: scrubCollabText(typeof v === 'string' ? v : JSON.stringify(v, null, 2), 2000) });
    }
  }
  for (const st of Array.isArray(wf?.stages) ? wf.stages : []) {
    if (st?.output_summary) {
      artifacts.push({ id: `st:${st.stage_id}`, label: `${st.stage_id}.summary`, text: scrubCollabText(st.output_summary, 2000) });
    }
  }
  const runsCost = runs.reduce((sum, r) => sum + (Number(r.cost_usd) || 0), 0);
  const wfSpend = Number(wf?.artifacts?._spent_usd || 0) || 0;
  return { runs, artifacts, total_cost_usd: Math.max(runsCost, wfSpend) };
}

function buildDispatchPrompt(task, collab, extraPrompt) {
  const sections = [`# Task: ${task.title}`];
  if (task.notes) sections.push(`## Specification\n${task.notes}`);
  if (task.next_step) sections.push(`## Next Step\n${task.next_step}`);
  if (collab.subtasks.length > 0) {
    const lines = collab.subtasks.map(st => `- [${st.done ? 'x' : ' '}] ${st.title}`);
    sections.push(`## Subtasks\n${lines.join('\n')}`);
  }
  const recentComments = collab.comments.slice(-5);
  if (recentComments.length > 0) {
    const lines = recentComments.map(c => `- ${c.author_label}: ${c.body.slice(0, 300)}`);
    sections.push(`## Recent Context\n${lines.join('\n')}`);
  }
  if (extraPrompt) sections.push(`## Owner Instruction\n${extraPrompt}`);
  sections.push('When finished, summarize what changed, verification results, and any decisions needed for human review.');
  return sections.join('\n\n').slice(0, 8000);
}

export async function dispatchTaskAutonomyRpc(method, input, signal, principal, deps = {}) {
  const {
    store, assistantTasks, workspaces, hosts, profiles, daemons, codeAgents,
    coordinator, runLineage, workflowEngine, budgetLedger, ensureFreshSubscription,
    requireOwnerActor, resolveConsistentProjectId, enrichTasksWithLiveState, enrichDeps,
  } = deps;
  requireThat(Boolean(assistantTasks), 'assistant-tasks-unavailable', 'assistant tasks service is not mounted');

  if (method === 'task.detail.get') {
    fields(input ?? {}, ['task_id'], ['task_id']);
    const tid = text(input.task_id, 'task_id', 128);
    const rawTask = assistantTasks.get(principal, tid);
    const reconciled = reconcileTaskAutonomy(principal, rawTask, { store, assistantTasks, coordinator, runLineage });
    const [enriched] = enrichTasksWithLiveState(principal, [reconciled.task], enrichDeps);
    const { runs, artifacts, total_cost_usd } = collectTaskRunsAndArtifacts(principal, reconciled.task, { coordinator, runLineage, workflowEngine });
    return {
      task: enriched,
      assignee: reconciled.collab.assignee,
      auto_review_gate: reconciled.collab.auto_review_gate,
      subtasks: reconciled.collab.subtasks,
      comments: reconciled.collab.comments,
      runs,
      artifacts,
      total_cost_usd,
    };
  }

  if (method === 'task.comment.add') {
    requireOwnerActor('task.comment.add');
    fields(input ?? {}, ['task_id', 'body', 'author_label'], ['task_id', 'body']);
    const tid = text(input.task_id, 'task_id', 128);
    assistantTasks.get(principal, tid);
    const collab = loadTaskCollab(store, principal, tid);
    const comment = appendComment(collab, {
      author_kind: 'owner',
      author_label: input.author_label ? text(input.author_label, 'author_label', 64) : 'Owner',
      body: text(input.body, 'body', MAX_COMMENT_CHARS),
    });
    const saved = saveTaskCollab(store, principal, tid, collab);
    return { task_id: tid, comment, comments: saved.comments };
  }

  if (method === 'task.subtask.mutate') {
    requireOwnerActor('task.subtask.mutate');
    fields(input ?? {}, ['task_id', 'action', 'title', 'subtask_id', 'done'], ['task_id', 'action']);
    const tid = text(input.task_id, 'task_id', 128);
    const action = text(input.action, 'action', 16);
    assistantTasks.get(principal, tid);
    const collab = loadTaskCollab(store, principal, tid);
    if (action === 'add') {
      requireThat(collab.subtasks.length < MAX_SUBTASKS, 'invalid-input', `at most ${MAX_SUBTASKS} subtasks per task`);
      const title = scrubCollabText(text(input.title, 'title', MAX_SUBTASK_CHARS), MAX_SUBTASK_CHARS);
      requireThat(title.length > 0, 'invalid-input', 'subtask title cannot be empty');
      collab.subtasks = [...collab.subtasks, { id: id('sub'), title, done: false, created_at: new Date().toISOString() }];
    } else if (action === 'toggle') {
      const sid = text(input.subtask_id, 'subtask_id', 64);
      const idx = collab.subtasks.findIndex(s => s.id === sid);
      requireThat(idx >= 0, 'not-found', `subtask "${sid}" not found`);
      const nextDone = typeof input.done === 'boolean' ? input.done : !collab.subtasks[idx].done;
      collab.subtasks = collab.subtasks.map(s => (s.id === sid ? { ...s, done: nextDone } : s));
    } else if (action === 'remove') {
      const sid = text(input.subtask_id, 'subtask_id', 64);
      collab.subtasks = collab.subtasks.filter(s => s.id !== sid);
    } else {
      throw new StudioError('invalid-input', 'action must be add, toggle, or remove');
    }
    const saved = saveTaskCollab(store, principal, tid, collab);
    return { task_id: tid, subtasks: saved.subtasks };
  }

  if (method === 'task.dispatch') {
    requireOwnerActor('task.dispatch');
    fields(input ?? {}, ['task_id', 'workspace_id', 'backend', 'model', 'reasoning_effort', 'extra_prompt', 'auto_review_gate'], ['task_id', 'workspace_id', 'backend']);
    const tid = text(input.task_id, 'task_id', 128);
    const wsId = text(input.workspace_id, 'workspace_id', 128);
    const backend = text(input.backend, 'backend', 64);
    const model = input.model ? text(input.model, 'model', 160) : '';
    const reasoningEffort = input.reasoning_effort ? text(input.reasoning_effort, 'reasoning_effort', 32) : '';
    const extraPrompt = input.extra_prompt ? text(input.extra_prompt, 'extra_prompt', 4000).trim() : '';
    const autoReviewGate = input.auto_review_gate !== false;

    const existing = assistantTasks.get(principal, tid);
    const ws = workspaces.get(principal, wsId);
    requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
      'environment-unavailable', 'workspace must be connected before dispatching an agent');
    const projectId = resolveConsistentProjectId(principal, { project_id: existing.project_id, environment_id: wsId });
    requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'),
      'coordinator-unavailable', 'agent run coordinator is unavailable');

    if (ws.kind === 'sandbox' && ws.container_id && daemons) {
      const daemonClient = daemons.getClient?.(ws.host_id);
      await assertSandboxBackendInstalled({ daemonClient, containerId: ws.container_id, image: ws.image || ws.name, backend });
    }

    const hostRow = hosts?.get ? hosts.get(principal, ws.host_id) : null;
    const dInfo = daemons?.getClient?.(ws.host_id)?.sandboxInfo ?? null;
    const envTarget = {
      kind: ws.kind ?? 'host',
      sandbox_subscription_proxy: Boolean(dInfo?.subscription_proxy_support),
      agy_sandbox_token_support: Boolean(dInfo?.agy_sandbox_token_support),
      subscriptionEnv: b => codeAgents?.getBareHostAuthEnv?.(hostRow, b),
      backendEnv: ws.kind === 'sandbox' ? undefined : (b => {
        try { return resolveBareHostBackendEnv(profiles?.assignedForExecution?.(principal, ws.host_id)?.content, b); }
        catch { return null; }
      }),
    };

    const collab = loadTaskCollab(store, principal, tid);
    const prompt = buildDispatchPrompt(existing, collab, extraPrompt);
    const { effectiveModel, dispatchEnv, isSubscription } = resolveSubscriptionModelDispatch(model, backend, envTarget);
    const harness = resolveDispatchHarness(principal, { backend, environment_id: wsId }, { workspaces, profiles, daemons });
    const subBinding = (!harness && isSubscription && typeof ensureFreshSubscription === 'function')
      ? await ensureFreshSubscription(ws.host_id, backend)
      : null;

    let sessionId = existing.session_id || null;
    if (!sessionId) {
      try {
        const createdSess = await handleCreateManagedSession(principal, { environment_id: wsId, title: existing.title.slice(0, 80) }, signal, deps);
        sessionId = createdSess?.session_id ?? null;
      } catch {
        sessionId = `task:${tid}`;
      }
    }

    const opId = `task-dispatch:${tid}:${id('op')}`;
    const hold = budgetLedger?.createExtensionPort
      ? budgetLedger.createExtensionPort(principal).checkAndReserve({ environment_id: wsId, source: 'task_dispatch', ref_id: opId })
      : null;
    let holdAttached = false;
    const label = `${backend}${effectiveModel ? ` · ${effectiveModel.split('/').pop()}` : ''}`;
    const meta = { label: `Task: ${existing.title.slice(0, 48)}` };
    const onRunRegistered = runId => {
      if (hold?.attachRun) { hold.attachRun(runId); holdAttached = true; }
      subBinding?.recordRun?.(runId);
      runLineage?.recordDispatched?.(principal, {
        run_id: runId, environment_id: wsId, session_id: sessionId, backend, model: effectiveModel, state: RunState.running, last_seq: 0,
      }, meta);
    };

    let run;
    try {
      const dispatch = () => coordinator.dispatchAgentRun(principal, {
        op_id: opId,
        environment_id: wsId,
        session_id: sessionId,
        backend,
        ...(harness ? { harness } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(dispatchEnv ? { env: dispatchEnv } : {}),
        onRunRegistered,
        prompt,
      });
      run = runLineage?.withDispatchMeta ? await runLineage.withDispatchMeta(meta, dispatch) : await dispatch();
    } catch (err) {
      if (!holdAttached) hold?.release?.();
      throw err;
    }

    const runId = run?.run_id ?? run?.id ?? null;
    if (runId && !holdAttached && hold?.attachRun) { hold.attachRun(runId); holdAttached = true; }
    if (runId) subBinding?.recordRun?.(runId);
    runLineage?.recordDispatched?.(principal, run, meta);

    const updatedTask = assistantTasks.update(principal, tid, {
      status: 'in_progress',
      environment_id: wsId,
      ...(projectId ? { project_id: projectId } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(runId ? { run_id: runId } : {}),
      progress_note: scrubCollabText(`已指派给 ${label}（${ws.name}）执行中…`, 400),
    }, { actor: 'owner', triageMode: false });

    collab.assignee = { workspace_id: wsId, workspace_name: ws.name, backend, model: effectiveModel || model || '', label };
    collab.auto_review_gate = autoReviewGate;
    collab.last_reconciled_run_id = null;
    const comment = appendComment(collab, {
      author_kind: 'system',
      author_label: 'Autonomy',
      run_id: runId,
      body: `已将任务指派给 ${label}（工作区：${ws.name}）自动执行${autoReviewGate ? '，完成后将自动转入「待你审阅」' : ''}。`,
    });
    const savedCollab = saveTaskCollab(store, principal, tid, collab);
    store?.audit?.(principal, 'task.dispatch', tid, 'dispatched', { workspace_id: wsId, backend, model: effectiveModel, run_id: runId, auto_review_gate: autoReviewGate });
    const [enriched] = enrichTasksWithLiveState(principal, [updatedTask], enrichDeps);
    return {
      task: enriched,
      run_id: runId,
      session_id: sessionId,
      assignee: savedCollab.assignee,
      comment,
      comments: savedCollab.comments,
      subtasks: savedCollab.subtasks,
    };
  }

  throw new StudioError('unknown-method', `unknown task autonomy method: ${method}`);
}
