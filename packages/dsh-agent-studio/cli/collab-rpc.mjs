// Coding & multi-agent collaboration RPCs:
// - `workspace.scripts.wait`: reactive wait for worktree setup hooks (zero coding-agent vs npm/venv race).
// - `agent.retry`: one-click retry or cross-backend engineering handoff carrying redacted failure tail + live git diff.
import { randomUUID } from 'node:crypto';
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { HARNESS_BACKEND_RE } from '../profiles/harness-presets.mjs';
import { RunState } from '../router/agent-run.mjs';
import { computeWorkspaceDiffSummary } from './run-journal.mjs';
import { redactSubagentText } from './sandbox-subagent-helpers.mjs';
import { sharedScriptRunner } from './workspace-scripts.mjs';
import { sharedMissionTracker } from './mission-tracker.mjs';
import {
  executeWorkspaceAutoCheck, getLastWorkspaceAutoCheck, loadEffectiveWorkspaceAutoCheck, saveWorkspaceAutoCheck,
} from './workspace-autocheck.mjs';

const PROMPT_KV_PREFIX = 'run_prompt_digest:';
const MAX_STORED_PROMPTS = 200;
const MAX_PROMPT_CHARS = 6000;
const ALLOWED_RETRY_BACKENDS = new Set(['claude-code', 'codex', 'opencode', 'agy']);

export const COLLAB_RPC_METHODS = Object.freeze([
  'workspace.scripts.wait',
  'agent.retry',
  'mission.list',
  'mission.steer',
  'mission.abort',
  'workspace.autocheck.get',
  'workspace.autocheck.set',
  'workspace.autocheck.run',
]);

const COLLAB_METHOD_SET = new Set(COLLAB_RPC_METHODS);

/** Persist a bounded, redacted prompt digest per dispatched run (survives restarts; zero schema edits). */
export function saveRunPromptDigest(store, principal, runId, prompt) {
  if (!store?.db || !runId || typeof prompt !== 'string' || !prompt.trim()) return false;
  try {
    const clean = redactSubagentText(prompt.trim()).slice(0, MAX_PROMPT_CHARS);
    const payload = JSON.stringify({ principal: String(principal ?? ''), prompt: clean, saved_at: new Date().toISOString() });
    store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(`${PROMPT_KV_PREFIX}${runId}`, payload);
    const rows = store.db.prepare('SELECT key FROM deployment WHERE key LIKE ? ORDER BY rowid DESC').all(`${PROMPT_KV_PREFIX}%`);
    if (rows.length > MAX_STORED_PROMPTS) {
      const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
      for (const r of rows.slice(MAX_STORED_PROMPTS)) del.run(r.key);
    }
    return true;
  } catch (err) {
    console.warn('agent-studio: saveRunPromptDigest skipped:', err?.message ?? err);
    return false;
  }
}

export function loadRunPromptDigest(store, principal, runId) {
  if (!store?.db || !runId) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${PROMPT_KV_PREFIX}${runId}`);
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    if (parsed?.principal && principal && parsed.principal !== principal) return null;
    return typeof parsed?.prompt === 'string' && parsed.prompt.trim() ? parsed.prompt : null;
  } catch (err) {
    console.warn('agent-studio: loadRunPromptDigest skipped:', err?.message ?? err);
    return null;
  }
}

function extractFailureTail(runLineage, principal, runId, fallbackErr = '', knownLastSeq = 0) {
  const lines = [];
  if (runLineage?.journal?.hasTables?.() && typeof runLineage.journal.replayEvents === 'function') {
    try {
      const storedSeq = typeof runLineage.journal.getRun === 'function' ? (runLineage.journal.getRun(principal, runId)?.last_seq ?? 0) : 0;
      const effectiveLastSeq = Math.max(Number(knownLastSeq) || 0, Number(storedSeq) || 0);
      const tailAfter = Math.max(0, effectiveLastSeq - 200);
      const rep = runLineage.journal.replayEvents(principal, runId, { after_seq: tailAfter, limit: 200 });
      const evs = Array.isArray(rep?.events) ? rep.events : [];
      for (const ev of evs) {
        if (ev.kind === 'error' || ev.kind === 'stderr' || (ev.kind === 'exited' && typeof ev.data?.error === 'string' && ev.data.error.trim())) {
          const msg = typeof ev.data?.message === 'string' ? ev.data.message
            : typeof ev.data?.text === 'string' ? ev.data.text
              : typeof ev.data?.error === 'string' ? ev.data.error : '';
          if (msg.trim()) lines.push(msg.trim());
        }
      }
    } catch (err) {
      console.warn('agent-studio: retry failure tail replay skipped:', err?.message ?? err);
    }
  }
  if (lines.length === 0 && fallbackErr) lines.push(String(fallbackErr));
  const joined = redactSubagentText(lines.slice(-6).join('\n'));
  return joined.length > 1400 ? `${joined.slice(-1400)}` : joined;
}

/** Build a structured engineering handoff prompt for same-backend retry or cross-backend takeover. */
export function buildRetryHandoffPrompt({
  originalPrompt, label, prevBackend, prevModel, nextBackend, prevState, exitCode, failureTail,
  branch, diffSummary, extraInstruction,
}) {
  const switched = prevBackend && nextBackend && prevBackend !== nextBackend;
  const header = switched
    ? `[Cross-Backend Engineering Handoff: ${prevBackend}${prevModel ? ` (${prevModel})` : ''} -> ${nextBackend}]`
    : `[Run Retry Handoff (${prevBackend || nextBackend || 'agent'})]`;
  const parts = [header];
  parts.push(`- Previous run status: ${prevState || 'failed'}${exitCode !== null && exitCode !== undefined ? ` (exit ${exitCode})` : ''}`);
  if (branch) parts.push(`- Current branch: ${branch}`);
  if (diffSummary && (diffSummary.total_files > 0 || diffSummary.dirty)) {
    const files = Array.isArray(diffSummary.files)
      ? diffSummary.files.slice(0, 16).map(f => (typeof f === 'string' ? f : (f?.path ?? ''))).filter(Boolean).join(', ')
      : '';
    parts.push(`- Existing workspace edits on disk: ${diffSummary.total_files ?? 0} file(s), +${diffSummary.additions ?? 0}/-${diffSummary.deletions ?? 0}${files ? ` [${files}]` : ''}. Inspect and build on existing valid edits rather than discarding work blindly.`);
  }
  if (failureTail) {
    parts.push(`- Last error / failure tail:\n${failureTail}`);
  }
  parts.push('');
  parts.push('[Original Task]');
  parts.push(originalPrompt || (label ? `Continue and complete task: ${label}` : 'Inspect the workspace changes and recent error context, resolve the failure, and complete the task.'));
  if (extraInstruction && extraInstruction.trim()) {
    parts.push('');
    parts.push('[Additional Operator Guidance]');
    parts.push(redactSubagentText(extraInstruction.trim()).slice(0, 2000));
  }
  return parts.join('\n');
}

function isValidRetryBackend(b) {
  return typeof b === 'string' && (ALLOWED_RETRY_BACKENDS.has(b) || HARNESS_BACKEND_RE.test(b));
}

export async function handleAgentRetry(principal, input, signal, deps) {
  fields(input, ['run_id', 'backend', 'model', 'carry_context', 'extra_instruction'], ['run_id']);
  const runId = text(input.run_id, 'run_id');
  const { workspaces, coordinator, runLineage, store, git } = deps;

  let prior = null;
  if (coordinator) {
    try {
      const live = coordinator.get(principal, runId);
      if (live) prior = runLineage ? runLineage.decorateRun(live, { includeJournal: true }) : live;
    } catch { prior = null; }
  }
  if (!prior && runLineage?.journal?.hasTables?.()) {
    prior = runLineage.journal.getRun(principal, runId);
  }
  requireThat(Boolean(prior), 'run-not-found', `run ${runId} not found`);
  requireThat(prior.state !== RunState.running, 'invalid-state', `run ${runId} is still running; interrupt it before retrying`);

  const ws = workspaces.get(principal, prior.environment_id);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
    'environment-unavailable', `workspace ${ws.name} must be connected to retry run`);

  const nextBackend = input.backend !== undefined ? text(input.backend, 'backend', 80) : prior.backend;
  requireThat(isValidRetryBackend(nextBackend), 'invalid-input', `unsupported backend: ${nextBackend}`);
  const switched = nextBackend !== prior.backend;
  const nextModel = input.model !== undefined
    ? text(input.model, 'model', 120)
    : (switched ? undefined : (prior.model || undefined));
  const carryContext = input.carry_context !== false;
  const extraInstruction = input.extra_instruction !== undefined ? text(input.extra_instruction, 'extra_instruction', 2000) : '';

  const originalPrompt = loadRunPromptDigest(store, principal, runId);
  let diffSummary = prior.diff_summary ?? null;
  if (carryContext && git && ws.anchor_path) {
    try {
      diffSummary = await computeWorkspaceDiffSummary(git.for(ws.anchor_path), { signal });
    } catch (err) {
      console.warn('agent-studio: retry diff refresh skipped:', err?.message ?? err);
    }
  }
  const failureTail = carryContext ? extractFailureTail(runLineage, principal, runId, prior.error ?? prior.error_code ?? '', prior.last_seq ?? 0) : '';

  const finalPrompt = carryContext || !originalPrompt
    ? buildRetryHandoffPrompt({
        originalPrompt, label: prior.label, prevBackend: prior.backend, prevModel: prior.model,
        nextBackend, prevState: prior.state, exitCode: prior.exit_code, failureTail,
        branch: ws.worktree?.branch ?? null, diffSummary, extraInstruction,
      })
    : (extraInstruction ? `${originalPrompt}\n\n${extraInstruction}` : originalPrompt);

  const dispatchInput = {
    op_id: `retry-${randomUUID()}`,
    environment_id: prior.environment_id,
    session_id: prior.session_id || `retry-${randomUUID()}`,
    backend: nextBackend,
    prompt: finalPrompt,
    ...(nextModel ? { model: nextModel } : {}),
    ...(prior.parent_session_id ? { parent_session_id: prior.parent_session_id } : {}),
    ...(prior.parent_run_id ? { parent_run_id: prior.parent_run_id } : {}),
    ...(prior.label ? { label: prior.label } : {}),
  };

  const { dispatchAgentRpc } = await import('./agent-wait.mjs');
  const dispatched = await dispatchAgentRpc('agent.dispatch', dispatchInput, signal, principal, deps);
  store?.audit?.(principal, 'agent.retry', prior.environment_id, 'dispatched', {
    previous_run_id: runId, new_run_id: dispatched?.run_id ?? null,
    previous_backend: prior.backend, next_backend: nextBackend, switched, carry_context: carryContext,
  });
  return {
    previous_run_id: runId,
    switched_backend: switched,
    carried_context: carryContext,
    run: dispatched,
  };
}

export async function dispatchCollabRpc(method, input, signal, principal, deps) {
  if (!COLLAB_METHOD_SET.has(method)) throw new StudioError('unknown-method');
  if (method === 'workspace.scripts.wait') {
    fields(input, ['workspace_id', 'run_ids', 'timeout_ms'], ['workspace_id', 'run_ids']);
    const wsId = text(input.workspace_id, 'workspace_id');
    deps.workspaces.get(principal, wsId);
    const runIds = Array.isArray(input.run_ids) ? input.run_ids.filter(r => typeof r === 'string' && r.trim()) : [];
    const timeoutMs = Number.isInteger(input.timeout_ms) ? Math.min(Math.max(input.timeout_ms, 500), 180_000) : 45_000;
    const runner = deps.scriptRunner ?? sharedScriptRunner;
    // Filter strictly to runs owned by the requested workspace (prevent cross-workspace snooping).
    const ownIds = runIds.filter(rid => runner.get(rid)?.workspace_id === wsId);
    const waited = await runner.waitForRuns(ownIds, { timeoutMs, signal });
    return { workspace_id: wsId, ...waited };
  }
  if (method === 'mission.list') {
    fields(input, ['include_finished', 'limit']);
    const tracker = deps.missionTracker ?? sharedMissionTracker;
    if (deps.store) tracker.bindStore?.(deps.store);
    const limit = Number.isInteger(input.limit) ? input.limit : 12;
    return { missions: tracker.list(principal, { includeFinished: input.include_finished !== false, limit }) };
  }
  if (method === 'mission.steer') {
    fields(input, ['mission_id', 'text'], ['mission_id', 'text']);
    const tracker = deps.missionTracker ?? sharedMissionTracker;
    if (deps.store) tracker.bindStore?.(deps.store);
    const missionId = text(input.mission_id, 'mission_id', 80);
    const steerText = text(input.text, 'text', 2000);
    const snap = tracker.get(principal, missionId);
    requireThat(snap.state === 'running', 'invalid-state', `mission ${missionId} is no longer running`);
    const activeIds = Array.isArray(snap.active_run_ids) ? snap.active_run_ids : [];
    const delivered = [];
    const liveSkipped = [];
    if (deps.coordinator && activeIds.length > 0) {
      for (const rid of activeIds) {
        try {
          const live = deps.coordinator.get(principal, rid);
          if (live && live.state === RunState.running && !live.pending_approval_id) {
            await deps.coordinator.controlAgentRun(principal, {
              op_id: `msteer-${randomUUID()}`, run_id: rid, command: 'input',
              text: `[Operator Mid-Flight Guidance]\n${redactSubagentText(steerText.trim()).slice(0, 1600)}`,
            });
            delivered.push(rid);
          } else if (live?.pending_approval_id) {
            liveSkipped.push({ run_id: rid, reason: 'pending-approval' });
          }
        } catch (err) {
          liveSkipped.push({ run_id: rid, reason: err?.code ?? 'input-failed' });
          console.warn('agent-studio: mission live steer forward skipped for %s: %s', rid, err?.message ?? err);
        }
      }
    }
    // Queue for next step if live stdin did not reach all active runs OR if a review_loop coder steer must also inform the upcoming reviewer phase (O-P1-4).
    const allDeliveredLive = activeIds.length > 0 && delivered.length === activeIds.length;
    const hasUpcomingReviewer = snap.kind === 'review_loop' && snap.phase === 'coding';
    const shouldQueueNext = !allDeliveredLive || hasUpcomingReviewer;
    const res = tracker.addGuidance(principal, missionId, steerText, { queueForNextStep: shouldQueueNext });
    const delivery_mode = allDeliveredLive
      ? (shouldQueueNext ? 'live_and_next_step' : 'live_stdin')
      : (delivered.length > 0 ? 'mixed' : 'queued_next_step');
    const onFinalStep = !allDeliveredLive && !hasUpcomingReviewer && Number.isInteger(res.mission.total_steps) && res.mission.current_step >= res.mission.total_steps;
    deps.store?.audit?.(principal, 'mission.steer', res.mission.mission_id, 'steered', { delivered_live: delivered.length, delivery_mode });
    return {
      mission: res.mission,
      delivered_live_runs: delivered,
      delivery_mode,
      ...(liveSkipped.length > 0 ? { live_skipped: liveSkipped } : {}),
      ...(onFinalStep ? { warning: 'Mission is already on its final step; queued guidance will only apply if another round/stage runs.' } : {}),
    };
  }
  if (method === 'mission.abort') {
    fields(input, ['mission_id', 'reason'], ['mission_id']);
    const tracker = deps.missionTracker ?? sharedMissionTracker;
    if (deps.store) tracker.bindStore?.(deps.store);
    const missionId = text(input.mission_id, 'mission_id', 80);
    const reason = input.reason !== undefined ? text(input.reason, 'reason', 240) : 'operator aborted mission';
    const prior = tracker.get(principal, missionId);
    const mission = tracker.abort(principal, missionId, reason);
    const interrupted = [];
    if (deps.coordinator && Array.isArray(prior.active_run_ids)) {
      for (const rid of prior.active_run_ids) {
        try {
          const live = deps.coordinator.get(principal, rid);
          if (live && live.state === RunState.running) {
            await deps.coordinator.controlAgentRun(principal, { op_id: `mabort-${randomUUID()}`, run_id: rid, command: 'interrupt', reason });
            interrupted.push(rid);
          }
        } catch (err) {
          console.warn('agent-studio: mission abort interrupt skipped for %s: %s', rid, err?.message ?? err);
        }
      }
    }
    deps.store?.audit?.(principal, 'mission.abort', mission.mission_id, 'aborted', { reason, interrupted: interrupted.length });
    return { mission, interrupted_runs: interrupted };
  }
  if (method === 'workspace.autocheck.get') {
    fields(input, ['workspace_id'], ['workspace_id']);
    const ws = deps.workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const cfg = loadEffectiveWorkspaceAutoCheck(deps.store, principal, ws, { workspaces: deps.workspaces });
    return { workspace_id: ws.workspace_id, ...cfg, last_result: getLastWorkspaceAutoCheck(ws.workspace_id) };
  }
  if (method === 'workspace.autocheck.set') {
    fields(input, ['workspace_id', 'enabled', 'command', 'timeout_sec', 'max_auto_fix_rounds'], ['workspace_id']);
    const ws = deps.workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    return saveWorkspaceAutoCheck(deps.store, principal, ws.workspace_id, input);
  }
  if (method === 'workspace.autocheck.run') {
    fields(input, ['workspace_id', 'command', 'timeout_sec'], ['workspace_id']);
    const wsId = text(input.workspace_id, 'workspace_id');
    return executeWorkspaceAutoCheck({
      workspaces: deps.workspaces, router: deps.router, store: deps.store, principal, workspaceId: wsId,
      commandOverride: input.command !== undefined ? text(input.command, 'command', 500) : '',
      timeoutSecOverride: input.timeout_sec, signal,
    });
  }
  return handleAgentRetry(principal, input, signal, deps);
}
