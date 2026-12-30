// Live external-event -> Layer 1 read-only AssistantTriage auto-wiring (Q14, Q16).
// Feeds terminal run failures, PR awaiting_human / CI failures, and Autopilot failures / held runs
// into `assistantTriage.ingestEvent` asynchronously, deduplicated, and bounded — never blocking
// control-plane listeners or injecting raw untrusted event text into main assistant chat history.

const DEFAULT_MAX_IN_FLIGHT = 4;
const DEFAULT_MAX_QUEUE = 64;

export function attachTriageEventHook({
  principal, assistantTriage, projects, workspaces, coordinator, runLineage = null, prReactions, autopilot, workflowEngine,
  hub = null, onUrgentTriage = null, logger = null, maxInFlight = DEFAULT_MAX_IN_FLIGHT, maxQueue = DEFAULT_MAX_QUEUE, isDisposed = () => false,
} = {}) {
  if (!assistantTriage || typeof assistantTriage.ingestEvent !== 'function') return () => {};
  const unsubs = [];
  const inFlightKeys = new Set();
  const queuedKeys = new Set();
  const pendingQueue = [];
  const abortCtrl = new AbortController();
  let inFlight = 0;
  let closed = false;

  const resolveProjectId = envId => {
    if (!envId || !projects?.resolveForWorkspace) return null;
    try {
      return projects.resolveForWorkspace(principal, envId, { workspaces })?.project_id ?? null;
    } catch (err) {
      logger?.debug?.('agent-studio: triage project resolve skipped: %s', err?.message ?? err);
      return null;
    }
  };

  const isUrgentEntry = entry => Boolean(
    entry?.urgent
    || String(entry?.dedupeKey ?? '').startsWith('wf:workflow_sleeping:')
    || String(entry?.input?.source_kind ?? '') === 'approval'
    || String(entry?.input?.event_type ?? '').includes('awaiting_human')
    || String(entry?.input?.event_type ?? '').includes('failed'),
  );

  const runEntry = entry => {
    if (closed || isDisposed()) return;
    const { input, cleanTitle, dedupeKey } = entry;
    inFlight += 1;
    if (dedupeKey) inFlightKeys.add(dedupeKey);
    const projectId = input.project_id ?? resolveProjectId(input.environment_id);
    let ingestPromise;
    try {
      ingestPromise = Promise.resolve(assistantTriage.ingestEvent(principal, {
        ...input,
        title: cleanTitle,
        ...(dedupeKey ? { dedupe_key: dedupeKey } : {}),
        ...(projectId ? { project_id: projectId } : {}),
      }, { signal: abortCtrl.signal }));
    } catch (err) {
      ingestPromise = Promise.reject(err);
    }
    void ingestPromise
      .then(res => {
        if (!closed && !isDisposed() && res && !res.deduplicated && !res.auto_resolved && res.item) {
          const item = res.item;
          const isWorkflowSleep = String(item?.dedupe_key ?? dedupeKey ?? '').startsWith('wf:workflow_sleeping:');
          hub?.publish?.({
            topic: 'assistant',
            action: 'triage_ingested',
            resource_id: item?.triage_id ?? null,
            detail: item ? {
              triage_id: item.triage_id, priority: item.priority, source_kind: item.source_kind,
              state: item.state, project_id: item.project_id ?? null, environment_id: item.environment_id ?? null,
              ...(isWorkflowSleep ? { suppress_alert: true } : {}),
            } : undefined,
          });
          if (item?.priority === 'urgent' && !isWorkflowSleep) onUrgentTriage?.(item);
        }
      })
      .catch(err => {
        if (!closed && !isDisposed() && !abortCtrl.signal.aborted) {
          logger?.warn?.('agent-studio: triage auto-ingest failed: %s', err?.message ?? err);
        }
      })
      .finally(() => {
        inFlight = Math.max(0, inFlight - 1);
        if (dedupeKey) inFlightKeys.delete(dedupeKey);
        while (!closed && !isDisposed() && inFlight < maxInFlight && pendingQueue.length > 0) {
          const next = pendingQueue.shift();
          if (next?.dedupeKey) queuedKeys.delete(next.dedupeKey);
          if (next && (!next.dedupeKey || !inFlightKeys.has(next.dedupeKey))) runEntry(next);
        }
      });
  };

  const enqueue = input => {
    if (closed || isDisposed()) return;
    const cleanTitle = String(input?.title ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 200);
    if (!cleanTitle) return;
    const dedupeKey = input?.dedupe_key ? String(input.dedupe_key).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 200) : null;
    if (dedupeKey && (inFlightKeys.has(dedupeKey) || queuedKeys.has(dedupeKey))) return;
    const entry = { input, cleanTitle, dedupeKey };
    if (inFlight >= maxInFlight) {
      if (pendingQueue.length >= maxQueue) {
        if (!isUrgentEntry(entry)) {
          logger?.debug?.('agent-studio: triage queue full, dropping low-priority (%s)', dedupeKey ?? cleanTitle);
          return;
        }
        const dropIdx = pendingQueue.findLastIndex(e => !isUrgentEntry(e));
        const removed = pendingQueue.splice(dropIdx >= 0 ? dropIdx : pendingQueue.length - 1, 1)[0];
        if (removed?.dedupeKey) queuedKeys.delete(removed.dedupeKey);
      }
      if (isUrgentEntry(entry)) pendingQueue.unshift(entry);
      else pendingQueue.push(entry);
      if (dedupeKey) queuedKeys.add(dedupeKey);
      return;
    }
    runEntry(entry);
  };

  const autoResolve = (prefix, { state = 'dismissed', promoted_ref = null } = {}) => {
    if (closed || isDisposed() || !prefix || typeof assistantTriage.autoResolveByDedupePrefix !== 'function') return;
    try {
      const res = assistantTriage.autoResolveByDedupePrefix(principal, prefix, { state, promoted_ref });
      const count = typeof res === 'number' ? res : Number(res?.resolved_count ?? 0);
      if (count > 0) {
        hub?.publish?.({
          topic: 'assistant',
          action: 'triage_resolved',
          resource_id: promoted_ref ?? prefix,
          detail: { resolved_count: count, state },
        });
      }
    } catch (err) {
      logger?.debug?.('agent-studio: triage auto-resolve skipped: %s', err?.message ?? err);
    }
  };

  const compactPayload = obj => Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== ''),
  );

  if (typeof coordinator?.subscribeAll === 'function') {
    unsubs.push(coordinator.subscribeAll((change, view) => {
      if (closed || isDisposed() || !change || change.kind !== 'exited') return;
      const rawRun = view ?? change.run ?? {};
      const run = typeof runLineage?.decorateRun === 'function'
        ? (runLineage.decorateRun(rawRun, { includeJournal: false }) ?? rawRun)
        : rawRun;
      const runId = run.run_id ?? change.run_id ?? null;
      if (!runId) return;
      if (String(run.session_id ?? '').startsWith('wf-')) return;
      if (run.state === 'interrupted' || change.data?.state === 'interrupted') return;
      const exitCode = change.data?.exit_code ?? run.exit_code;
      const failed = run.state === 'failed' || change.data?.state === 'failed'
        || (typeof exitCode === 'number' && exitCode !== 0);
      const envId = run.environment_id ?? change.environment_id ?? null;
      const label = run.label || run.backend || runId;
      if (failed) {
        enqueue({
          source_kind: 'run_terminal',
          ...(envId ? { environment_id: envId } : {}),
          dedupe_key: `run_fail:${runId}`,
          title: `Run failed: ${String(label).slice(0, 120)}`,
          payload: compactPayload({
            run_id: runId,
            backend: run.backend,
            model: run.model,
            exit_code: exitCode,
            error: run.error ?? change.data?.error,
          }),
        });
        return;
      }
      const completed = run.state === 'completed' || change.data?.state === 'completed' || exitCode === 0;
      if (!completed) return;
      const startedMs = Date.parse(run.started_at || run.created_at || '');
      const finishedMs = Date.parse(run.finished_at || run.updated_at || '') || Date.now();
      const durationSec = Number.isFinite(startedMs) ? Math.max(0, Math.round((finishedMs - startedMs) / 1000)) : 0;
      const isDelegatedOrLong = Boolean(run.parent_session_id || run.parent_run_id || durationSec >= 20);
      if (!isDelegatedOrLong) return;
      enqueue({
        source_kind: 'run_terminal',
        ...(envId ? { environment_id: envId } : {}),
        dedupe_key: `run_done:${runId}`,
        title: `Run completed: ${String(label).slice(0, 120)}`,
        payload: compactPayload({
          run_id: runId,
          session_id: run.session_id,
          backend: run.backend,
          model: run.model,
          duration_s: durationSec > 0 ? durationSec : undefined,
          cost_usd: run.usage_summary?.cost_usd,
        }),
      });
    }));
  }

  if (typeof prReactions?.onEvent === 'function') {
    unsubs.push(prReactions.onEvent(ev => {
      if (closed || isDisposed() || !ev) return;
      const b = ev.binding ?? null;
      if (!b?.binding_id || b.state === 'closed' || b.state === 'paused') return;
      const needsHuman = b.state === 'awaiting_human';
      const ciFailing = !needsHuman && b.state !== 'reacting' && (b.ci_state === 'failing' || b.ci_state === 'failed');
      if (!needsHuman && !ciFailing) return;
      const repoLabel = b.repo ? `${b.repo}#${b.pr_number ?? ''}` : `PR #${b.pr_number ?? b.binding_id}`;
      const reason = needsHuman ? (b.error_code || 'awaiting_human') : `ci_${b.ci_state}`;
      enqueue({
        source_kind: needsHuman ? 'pr_event' : 'ci_event',
        ...(b.environment_id ? { environment_id: b.environment_id } : {}),
        dedupe_key: `pr:${b.binding_id}:${reason}:${b.last_head_sha ?? ''}`.slice(0, 200),
        title: needsHuman ? `PR needs human review: ${repoLabel}` : `PR CI failing: ${repoLabel}`,
        payload: compactPayload({
          binding_id: b.binding_id,
          repo: b.repo,
          pr_number: b.pr_number,
          state: b.state,
          ci_state: b.ci_state,
          error_code: b.error_code,
          head_sha: b.last_head_sha,
        }),
      });
    }));
  }

  if (typeof autopilot?.onEvent === 'function') {
    unsubs.push(autopilot.onEvent(ev => {
      if (closed || isDisposed() || !ev?.type) return;
      const run = ev.run ?? {};
      const apRunId = run.ap_run_id ?? ev.ap_run_id ?? null;
      if (ev.type === 'run_awaiting_human' || ev.type === 'run_failed') {
        if (!apRunId) return;
        // Playbook-backed Autopilot runs are already triaged by WorkflowEngine (prevent duplicate cards, P0-5).
        if (run.workflow_run_id || /\[workflow:wfr-[^\]]+\]/.test(String(run.summary ?? ''))) return;
        const envId = run.coder_env_id ?? run.verifier_env_id ?? run.target_env_id ?? run.environment_id ?? null;
        const isHeld = ev.type === 'run_awaiting_human';
        enqueue({
          source_kind: 'autopilot',
          ...(envId ? { environment_id: envId } : {}),
          dedupe_key: `ap:${ev.type}:${apRunId}`,
          title: isHeld ? `Autopilot awaiting human: ${apRunId}` : `Autopilot run failed: ${apRunId}`,
          payload: compactPayload({
            ap_run_id: apRunId,
            rule_id: ev.rule_id ?? run.rule_id,
            trigger_kind: run.trigger_kind,
            state: run.state ?? ev.type,
            error_code: run.error_code,
            summary: run.summary,
          }),
        });
      } else if (apRunId && (ev.type === 'run_cancelled' || ev.type === 'run_completed' || ev.type === 'run_queued')) {
        autoResolve(`ap:run_awaiting_human:${apRunId}`, {
          state: ev.type === 'run_cancelled' ? 'dismissed' : 'promoted',
          promoted_ref: apRunId,
        });
        if (ev.type === 'run_completed') autoResolve(`ap:run_failed:${apRunId}`, { state: 'dismissed' });
      } else if (ev.type === 'approval_timeout') {
        const keyId = ev.ap_run_id ?? ev.run_id ?? ev.approval_id ?? '';
        if (!keyId) return;
        enqueue({
          source_kind: 'autopilot',
          dedupe_key: `ap:approval_timeout:${keyId}`,
          title: `Autopilot approval timed out (${ev.action ?? 'deny'})`,
          payload: compactPayload({
            ap_run_id: ev.ap_run_id,
            run_id: ev.run_id,
            rule_id: ev.rule_id,
            action: ev.action ?? 'deny',
          }),
        });
      }
    }));
  }

  if (typeof workflowEngine?.onEvent === 'function') {
    unsubs.push(workflowEngine.onEvent(ev => {
      if (closed || isDisposed() || !ev?.type) return;
      const wfId = ev.workflow_run_id ?? '';
      if (!wfId) return;
      if (ev.type === 'workflow_failed' || ev.type === 'workflow_sleeping') {
        const isSleep = ev.type === 'workflow_sleeping';
        enqueue({
          source_kind: 'workflow',
          ...(ev.project_id ? { project_id: ev.project_id } : {}),
          ...(ev.environment_id ? { environment_id: ev.environment_id } : {}),
          dedupe_key: isSleep
            ? `wf:workflow_sleeping:${wfId}:${ev.checkpoint_id || ev.stage_id || ''}`.slice(0, 200)
            : `wf:${ev.type}:${wfId}:${ev.stage_id ?? ''}`.slice(0, 200),
          title: isSleep
            ? `Workflow awaiting human review: ${ev.title || wfId}`
            : `Workflow failed (${ev.stage_id || wfId})`,
          payload: compactPayload({
            workflow_run_id: wfId,
            stage_id: ev.stage_id,
            checkpoint_id: ev.checkpoint_id,
            error_code: ev.error_code,
            error: ev.error,
          }),
        });
      } else if (ev.type === 'workflow_resumed' || ev.type === 'workflow_cancelled' || ev.type === 'workflow_completed') {
        autoResolve(`wf:workflow_sleeping:${wfId}:`, {
          state: ev.type === 'workflow_cancelled' ? 'dismissed' : 'promoted',
          promoted_ref: wfId,
        });
        if (ev.type === 'workflow_cancelled' || ev.type === 'workflow_completed') {
          autoResolve(`wf:workflow_failed:${wfId}:`, { state: 'dismissed' });
        }
        if (ev.type === 'workflow_completed') {
          enqueue({
            source_kind: 'workflow',
            ...(ev.project_id ? { project_id: ev.project_id } : {}),
            ...(ev.environment_id ? { environment_id: ev.environment_id } : {}),
            dedupe_key: `wf:workflow_completed:${wfId}`.slice(0, 200),
            title: `Workflow completed: ${ev.title || ev.playbook_id || wfId}`,
            payload: compactPayload({
              workflow_run_id: wfId,
              playbook_id: ev.playbook_id,
              status: 'completed',
              summary: ev.summary,
            }),
          });
        }
      }
    }));
  }

  return () => {
    closed = true;
    abortCtrl.abort();
    pendingQueue.length = 0;
    queuedKeys.clear();
    for (const fn of unsubs.splice(0)) {
      try { fn(); } catch (err) { logger?.debug?.('agent-studio: triage hook unsub skipped: %s', err?.message ?? err); }
    }
    inFlightKeys.clear();
  };
}
