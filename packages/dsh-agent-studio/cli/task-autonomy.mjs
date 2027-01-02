// Wave X1-B / Y1-1: Multica-Grade Task Collaboration (Subtasks, Comments) & Autonomous Agent Dispatch Loop.
// Dispatches an assigned Code Agent run from any task and automatically transitions `in_progress` -> `waiting_human`
// (In Review) with a redacted completion summary comment via real `coordinator.subscribeAll` events (Q16/Q21).
import { ChannelState, EnvironmentState, StudioError, fields, id, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { resolveBareHostBackendEnv } from './code-agents-auth.mjs';
import { assertSandboxBackendInstalled } from './sandbox-tools-probe.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';
import { handleCreateManagedSession } from './session-managed-rpc.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { saveRunPromptDigest } from './collab-rpc.mjs';
import {
  MAX_COMMENT_CHARS, MAX_SUBTASKS, MAX_SUBTASK_CHARS, TERMINAL_RUN_STATES,
  appendComment, collectTaskRunsAndArtifacts, deleteTaskCollab, loadTaskCollab,
  lookupEnrichedRunRecord, reconcilePrEventForTask, saveTaskCollab, scrubCollabText,
} from './task-autonomy-helpers.mjs';

export { deleteTaskCollab, loadTaskCollab, reconcilePrEventForTask, saveTaskCollab, scrubCollabText };

export const TASK_AUTONOMY_RPC_METHODS = Object.freeze([
  'task.detail.get',
  'task.comment.add',
  'task.subtask.mutate',
  'task.dispatch',
]);

// P1-5: Guard against overlapping concurrent `task.dispatch` calls for the same task.
const DISPATCH_IN_FLIGHT = new Set();
const MULTILINE_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function multilineText(raw, field, maxLen) {
  requireThat(typeof raw === 'string' && !MULTILINE_CTRL_RE.test(raw), 'invalid-input', `${field} must be a valid string`);
  requireThat(raw.length <= maxLen, 'invalid-input', `${field} exceeds ${maxLen} chars`);
  return raw;
}

/**
 * Reconcile an autonomously dispatched task once its bound run reaches a terminal state:
 * - When `auto_review_gate` is enabled: moves `in_progress` -> `waiting_human` and appends redacted review summary.
 * - When `auto_review_gate` is disabled: appends completion dynamic comment without changing task status.
 */
export function reconcileTaskAutonomy(principal, task, deps = {}) {
  const { store, assistantTasks, coordinator, runLineage } = deps;
  if (!task?.task_id || !task.run_id || !store?.db) {
    return { task, collab: loadTaskCollab(store, principal, task?.task_id), transitioned: false, reconciled: false };
  }
  const collab = loadTaskCollab(store, principal, task.task_id);
  if (collab.last_reconciled_run_id === task.run_id) {
    return { task, collab, transitioned: false, reconciled: false };
  }
  const run = lookupEnrichedRunRecord(principal, task.run_id, { coordinator, runLineage });
  if (!run || !TERMINAL_RUN_STATES.has(String(run.state || '').toLowerCase())) {
    return { task, collab, transitioned: false, reconciled: false };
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
  if (collab.auto_review_gate && task.status === 'in_progress' && assistantTasks?.update) {
    try {
      updatedTask = assistantTasks.update(principal, task.task_id, {
        status: 'waiting_human',
        progress_note: scrubCollabText(`[${okState ? '待审阅' : state}] ${label}${costStr}: ${summarySnippet}`, 1000),
      }, { actor: 'assistant_action', triageMode: false });
      transitioned = true;
    } catch (err) {
      // Do not mark reconciled when transition fails so next read/tick can retry cleanly.
      console.warn('agent-studio: task autonomy transition skipped:', err?.message ?? err);
      return { task, collab, transitioned: false, reconciled: false };
    }
  }

  const headline = transitioned
    ? (okState ? '已完成执行并转入「待你审阅」' : `执行结束（${state}）并转入「待你审阅」`)
    : (okState ? '已完成执行（未自动切换状态）' : `执行结束（${state}）`);
  appendComment(collab, {
    author_kind: 'agent',
    author_label: label,
    run_id: task.run_id,
    body: `${headline}${costStr}\n${summarySnippet}`,
  });
  collab.last_reconciled_run_id = task.run_id;
  const savedCollab = saveTaskCollab(store, principal, task.task_id, collab);
  store?.audit?.(principal, 'task.autonomy.review_gate', task.task_id, transitioned ? 'waiting_human' : state, {
    run_id: task.run_id,
    run_state: state,
    cost_usd: costVal,
    auto_review_gate: collab.auto_review_gate,
  });
  return { task: updatedTask, collab: savedCollab, transitioned, reconciled: true };
}

/** Subscribe to coordinator run-completion events (`subscribeAll`) so dispatched tasks auto-move in real time. */
export function installTaskAutonomyRunWatcher({ coordinator, assistantTasks, store, runLineage, principal, getHub } = {}) {
  if (!assistantTasks || !store?.db) return () => {};
  const handleRunUpdate = (ev, view) => {
    const runObj = view ?? ev?.run ?? ev;
    const runId = runObj?.run_id ?? ev?.run_id;
    const state = String(runObj?.state ?? ev?.data?.state ?? ev?.state ?? '').toLowerCase();
    if (!runId || !TERMINAL_RUN_STATES.has(state)) return;
    try {
      const openTasks = assistantTasks.list(principal, { include_closed: false, limit: 200 }) ?? [];
      for (const t of openTasks) {
        if (t?.run_id === runId) {
          const res = reconcileTaskAutonomy(principal, t, { store, assistantTasks, coordinator, runLineage });
          if (res.transitioned || res.reconciled) {
            getHub?.()?.publish?.({
              topic: 'assistant',
              action: res.transitioned ? 'task.review_ready' : 'task.run_finished',
              resource_id: t.task_id,
              detail: { run_id: runId, state },
            });
          }
        }
      }
    } catch (err) {
      console.warn('agent-studio: task autonomy watcher skipped:', err?.message ?? err);
    }
  };
  if (typeof coordinator?.subscribeAll === 'function') {
    return coordinator.subscribeAll((ev, view) => handleRunUpdate(ev, view));
  }
  if (typeof coordinator?.onEvent === 'function') {
    return coordinator.onEvent(ev => handleRunUpdate(ev, ev?.run));
  }
  return () => {};
}

function buildDispatchPrompt(task, collab, extraPrompt) {
  const sections = [`# Task: ${task.title}`];
  if (task.notes) sections.push(`## Specification\n${task.notes}`);
  if (task.next_step) sections.push(`## Next Step\n${task.next_step}`);
  if (collab.subtasks.length > 0) {
    sections.push(`## Subtasks\n${collab.subtasks.map(st => `- [${st.done ? 'x' : ' '}] ${st.title}`).join('\n')}`);
  }
  const recentComments = collab.comments.slice(-5);
  if (recentComments.length > 0) {
    sections.push(`## Recent Context\n${recentComments.map(c => `- ${c.author_label}: ${c.body.slice(0, 300)}`).join('\n')}`);
  }
  if (extraPrompt) sections.push(`## Owner Instruction\n${extraPrompt}`);
  sections.push('When finished, summarize what changed, verification results, and any decisions needed for human review.');
  return sections.join('\n\n').slice(0, 8000);
}

export async function dispatchTaskAutonomyRpc(method, input, signal, principal, deps = {}) {
  const {
    store, assistantTasks, workspaces, hosts, profiles, daemons, codeAgents, projects, dshModelSync,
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
      body: multilineText(input.body, 'body', MAX_COMMENT_CHARS),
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
    let requestedModel = input.model ? text(input.model, 'model', 160) : '';
    const reasoningEffort = input.reasoning_effort ? text(input.reasoning_effort, 'reasoning_effort', 32) : '';
    const extraPrompt = input.extra_prompt ? multilineText(input.extra_prompt, 'extra_prompt', 4000).trim() : '';
    const autoReviewGate = input.auto_review_gate !== false;

    const flightKey = `${principal}:${tid}`;
    requireThat(!DISPATCH_IN_FLIGHT.has(flightKey), 'run-already-running', 'a dispatch is already in progress for this task');
    DISPATCH_IN_FLIGHT.add(flightKey);
    try {
    const existing = assistantTasks.get(principal, tid);
    // Validate task state transition & active-run overlap BEFORE dispatching any remote run (Q21).
    requireThat(existing.status !== 'cancelled', 'invalid-state', 'reopen a cancelled task to todo before dispatching an agent');
    if (existing.status === 'done') {
      const counts = assistantTasks.getActiveCounts?.(principal);
      requireThat(!counts || counts.open_tasks < 200, 'task-limit-reached', 'open task limit reached; close an active task before reopening and dispatching');
    }
    if (existing.run_id) {
      const activeRun = coordinator?.list?.(principal)?.find(r => r?.run_id === existing.run_id && r?.state === 'running');
      requireThat(!activeRun, 'run-already-running', `task already has an active run (${existing.run_id}); wait or interrupt it before dispatching again`);
    }

    const ws = workspaces.get(principal, wsId);
    requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
      'environment-unavailable', 'workspace must be connected before dispatching an agent');
    projects?.assertWorkspaceHostAllowed?.(principal, wsId, { workspaces, hosts });
    const projectId = resolveConsistentProjectId(principal, { project_id: existing.project_id, environment_id: wsId });
    requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'),
      'coordinator-unavailable', 'agent run coordinator is unavailable');

    if (ws.kind === 'sandbox' && ws.container_id && daemons) {
      const daemonClient = daemons.getClient?.(ws.host_id);
      await assertSandboxBackendInstalled({ daemonClient, containerId: ws.container_id, image: ws.image || ws.name, backend });
    }

    const harness = resolveDispatchHarness(principal, { backend, environment_id: wsId }, { workspaces, profiles, daemons });
    if (!requestedModel && !harness && (profiles?.assignedForExecution || dshModelSync)) {
      try {
        const baseProf = ws?.host_id ? profiles?.assignedForExecution?.(principal, ws.host_id)?.content : null;
        if (dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
          await dshModelSync.refresh().catch(err => console.warn('task.dispatch dshModelSync refresh skipped:', err?.message ?? err));
        }
        const prof = mergeDshModelsIntoProfile(baseProf, dshModelSync) ?? baseProf;
        requestedModel = resolveDefaultBackendModel(prof, backend) || '';
      } catch { /* fallback to backend default */ }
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
    const { effectiveModel, dispatchEnv, isSubscription } = resolveSubscriptionModelDispatch(requestedModel, backend, envTarget);
    const usesSubRoute = isSubscription || (['agy', 'claude-code', 'codex'].includes(backend) && (!effectiveModel || !String(effectiveModel).includes('/')));
    const subBinding = (!harness && usesSubRoute && typeof ensureFreshSubscription === 'function')
      ? await ensureFreshSubscription(ws.host_id, backend)
      : null;

    // Never reuse an existing session anchored to a DIFFERENT workspace.
    let sessionId = (existing.session_id && (!existing.environment_id || existing.environment_id === wsId)) ? existing.session_id : null;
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
    const meta = { label: `Task: ${existing.title.slice(0, 48)}`, ...(projectId ? { project_id: projectId } : {}) };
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
        op_id: opId, environment_id: wsId, session_id: sessionId, backend,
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
    if (runId) {
      subBinding?.recordRun?.(runId);
      saveRunPromptDigest(store ?? runLineage?.store, principal, runId, prompt);
    }
    runLineage?.recordDispatched?.(principal, run, meta);

    let updatedTask = assistantTasks.update(principal, tid, {
      status: 'in_progress',
      environment_id: wsId,
      ...(projectId ? { project_id: projectId } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(runId ? { run_id: runId } : {}),
      progress_note: scrubCollabText(`已指派给 ${label}（${ws.name}）执行中…`, 400),
    }, { actor: 'owner', triageMode: false });

    // P1-5: Reload fresh collab inside a transaction so concurrent subtasks/comments/PR updates are preserved.
    const commitDispatchCollab = () => {
      const freshCollab = loadTaskCollab(store, principal, tid);
      freshCollab.assignee = { workspace_id: wsId, workspace_name: ws.name, backend, model: effectiveModel || requestedModel || '', label };
      freshCollab.auto_review_gate = autoReviewGate;
      if (freshCollab.last_reconciled_run_id !== runId) freshCollab.last_reconciled_run_id = null;
      const comment = appendComment(freshCollab, {
        author_kind: 'system',
        author_label: 'Autonomy',
        run_id: runId,
        body: `已将任务指派给 ${label}（工作区：${ws.name}）自动执行${autoReviewGate ? '，完成后将自动转入「待你审阅」' : ''}。`,
      });
      return { comment, savedCollab: saveTaskCollab(store, principal, tid, freshCollab) };
    };
    const { comment, savedCollab: initialCollab } = typeof store?.transaction === 'function'
      ? store.transaction(commitDispatchCollab)
      : commitDispatchCollab();
    let finalCollab = initialCollab;
    if (runId) {
      const fastRec = reconcileTaskAutonomy(principal, updatedTask, { store, assistantTasks, coordinator, runLineage });
      if (fastRec.reconciled) {
        updatedTask = fastRec.task;
        finalCollab = fastRec.collab;
      }
    }
    store?.audit?.(principal, 'task.dispatch', tid, 'dispatched', { workspace_id: wsId, backend, model: effectiveModel, run_id: runId, auto_review_gate: autoReviewGate });
    const [enriched] = enrichTasksWithLiveState(principal, [updatedTask], enrichDeps);
    return {
      task: enriched, run_id: runId, session_id: sessionId,
      assignee: finalCollab.assignee, comment, comments: finalCollab.comments, subtasks: finalCollab.subtasks,
    };
    } finally {
      DISPATCH_IN_FLIGHT.delete(flightKey);
    }
  }

  throw new StudioError('unknown-method', `unknown task autonomy method: ${method}`);
}
