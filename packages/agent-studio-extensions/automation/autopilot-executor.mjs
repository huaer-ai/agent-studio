// Two-stage Coder -> Mechanical :ro Verifier execution engine for M6 Autopilot runs (I15, F13).
import { EnvironmentKind, StudioError, id, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { RunState } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  AUTOPILOT_LIMITS, ApprovalOnTimeout, AutopilotRunState,
  AutopilotTemplateKind, VerifierVerdict,
} from './constants.mjs';
import { formatRuleRow, formatRunRow } from './autopilot-helpers.mjs';
import { createApprovalWatchdog, runReadOnlyVerifier } from './verifier-runner.mjs';
import { runAutopilotViaWorkflow } from './autopilot-workflow-bridge.mjs';

async function runCoderTurn({ store, coordinator, dispatchRun = null, principal, apRunId, rule, envId, prompt, signal, budgetGuard = null, isDisposed = () => false, emit }) {
  // CP-01: When dispatchRun (standard agent.dispatch) is mounted, it owns BudgetLedger reservation + RunLineage + allowed_host_tags;
  // fall back to direct budgetGuard + coordinator.dispatchAgentRun only in standalone extension tests.
  const hold = dispatchRun ? null : budgetGuard?.checkAndReserve?.({ environment_id: envId, source: 'autopilot', ref_id: apRunId });
  let unsub = null;
  let onAbort = null;
  let watchdog = null;
  try {
    const req = {
      op_id: `ap-coder:${apRunId}:${id('r')}`,
      environment_id: envId,
      session_id: `autopilot:${apRunId}`,
      backend: rule.template.coder_backend ?? 'codex',
      ...(rule.template.coder_model ? { model: rule.template.coder_model } : {}),
      prompt,
      ...(dispatchRun ? { label: `autopilot:${rule.name}` } : {}),
    };
    const dispatched = dispatchRun
      ? await dispatchRun({ principal, ...req })
      : await coordinator.dispatchAgentRun(principal, req);
    const runId = dispatched.run_id ?? dispatched.run?.run_id;
    if (!isDisposed()) {
      store.db.prepare('UPDATE autopilot_runs SET coder_env_id=?, coder_run_id=? WHERE ap_run_id=?').run(envId, runId, apRunId);
    }
    if (signal?.aborted) {
      if (runId && coordinator.controlAgentRun) {
        await coordinator.controlAgentRun(principal, { op_id: `ap-cancel:${apRunId}:${runId}`, run_id: runId, command: 'interrupt' }).catch(cancelErr => {
          console.warn(`[autopilot] interrupt aborted coder run ${runId} failed:`, cancelErr?.message || cancelErr);
        });
      }
      throw new StudioError('cancelled', 'autopilot run cancelled');
    }

    let timedOut = false;
    let exitState = null;
    let exitCode = null;
    let exitError = null;
    watchdog = createApprovalWatchdog({
      apRunId,
      timeoutSec: rule.approval_timeout_sec,
      onTimeout: rule.approval_on_timeout,
      onPending: info => emit({ type: 'approval_pending', rule_id: rule.rule_id, ap_run_id: apRunId, run_id: runId, ...info }),
      onExpire: async ({ approvalId, opId, onTimeout }) => {
        timedOut = true;
        emit({ type: 'approval_timeout', rule_id: rule.rule_id, ap_run_id: apRunId, run_id: runId, approval_id: approvalId, action: onTimeout });
        if (onTimeout === ApprovalOnTimeout.interrupt) {
          await coordinator.controlAgentRun(principal, { op_id: opId, run_id: runId, command: 'interrupt' });
        } else {
          await coordinator.controlAgentRun(principal, { op_id: opId, run_id: runId, command: 'approve', approval_id: approvalId, decision: 'deny', reason: 'autopilot-approval-timeout' });
        }
      },
    });

    await new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new StudioError('cancelled', 'autopilot run cancelled')); return; }
      onAbort = () => reject(new StudioError('cancelled', 'autopilot run cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });
      unsub = coordinator.subscribe?.(runId, ev => {
        watchdog.observeEvent(ev);
        if (ev?.kind === 'exited') {
          exitState = ev.data?.state ?? ev.state ?? null;
          exitCode = ev.data?.exit_code ?? ev.exit_code ?? null;
          exitError = ev.data?.error ?? ev.error ?? null;
          resolve();
        }
      });
      if (!unsub) { resolve(); return; }
      // Level-triggered catch-up in case approval_request or exited fired before subscribe attached.
      try {
        const cur = coordinator.get?.(principal, runId);
        if (cur?.pending_approval_id) watchdog.observeEvent({ kind: 'approval_request', approval_id: cur.pending_approval_id });
        if (cur && (cur.state === RunState.completed || cur.state === RunState.failed || cur.state === RunState.interrupted)) {
          exitState = cur.state; exitCode = cur.exit_code ?? null; exitError = cur.error ?? null;
          resolve();
        }
      } catch (err) { console.warn('autopilot coder catch-up lookup skipped:', err?.message ?? err); }
    });
    return { runId, approvalTimedOut: timedOut, exitState, exitCode, exitError };
  } finally {
    // Coder runs dispatched via coordinator.dispatchAgentRun are already metered once in RunJournal/BudgetLedger.getRemoteRunSpend.
    hold?.release?.();
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { unsub?.(); } catch (err) { console.warn('autopilot coder unsub failed:', err?.message ?? err); }
    watchdog?.dispose();
  }
}

/** Execute a queued AutopilotRun end-to-end (single_sandbox / verifier_only / coder_verifier). */
export async function executeAutopilotRun({
  store, hosts, workspaces, profiles, daemons, coordinator, budgetGuard = null, dispatchRun = null, assertHostAllowed = null,
  workflowEngine = null, getCentralOrigin, logger, activeTasks, isDisposed = () => false, pauseRule, emit,
}, apRunId, { contextBlock = '' } = {}) {
  const row = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId);
  if (!row || row.state !== AutopilotRunState.queued) return null;
  const rule = formatRuleRow(store.db.prepare('SELECT * FROM autopilot_rules WHERE rule_id=?').get(row.rule_id), getCentralOrigin());
  const ctrl = new AbortController();
  activeTasks.set(apRunId, ctrl);
  const startedAt = now();

  const finish = (finalState, fields = {}) => {
    if (isDisposed()) return null;
    try {
      const ts = now();
      const upd = store.db.prepare(`
        UPDATE autopilot_runs SET state=?, verdict=COALESCE(?,verdict), summary=COALESCE(?,summary),
          error_code=?, verifier_env_id=COALESCE(?,verifier_env_id), verifier_run_id=COALESCE(?,verifier_run_id),
          verify_round=COALESCE(?,verify_round), finished_at=?
        WHERE ap_run_id=? AND state IN (?,?,?)
      `).run(
        finalState, fields.verdict ?? null, fields.summary ?? null, fields.error_code ?? null,
        fields.verifier_env_id ?? null, fields.verifier_run_id ?? null, fields.verify_round ?? null, ts, apRunId,
        AutopilotRunState.queued, AutopilotRunState.coding, AutopilotRunState.verifying,
      );
      const latest = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId);
      if (upd.changes === 0) return latest ? formatRunRow(latest) : null;
      if (finalState === AutopilotRunState.failed) {
        store.db.prepare('UPDATE autopilot_rules SET consecutive_failures = consecutive_failures + 1, updated_at=? WHERE rule_id=?').run(ts, rule.rule_id);
        const ruleAfter = store.db.prepare('SELECT consecutive_failures FROM autopilot_rules WHERE rule_id=?').get(rule.rule_id);
        if ((ruleAfter?.consecutive_failures ?? 0) >= AUTOPILOT_LIMITS.circuitBreakerFailures) {
          pauseRule(rule.principal_id, rule.rule_id, 'autopilot-circuit-open');
        }
      } else if (finalState === AutopilotRunState.completed) {
        store.db.prepare('UPDATE autopilot_rules SET consecutive_failures=0, updated_at=? WHERE rule_id=?').run(ts, rule.rule_id);
      }
      const view = formatRunRow(latest);
      emit({ type: `run_${finalState}`, rule_id: rule.rule_id, run: view });
      return view;
    } catch (dbErr) {
      logger?.warn?.('autopilot finish %s skipped: %s', apRunId, dbErr?.message ?? dbErr);
      return null;
    }
  };

  let coderEnvId = rule.target_env_id;
  let createdEphemeralEnv = false;
  let dispatchedAnyCoder = false;
  const persistVerifierIds = info => {
    if (isDisposed() || !info) return;
    try {
      store.db.prepare(
        'UPDATE autopilot_runs SET verifier_env_id=COALESCE(?,verifier_env_id), verifier_run_id=COALESCE(?,verifier_run_id) WHERE ap_run_id=?',
      ).run(info.verifier_env_id ?? null, info.verifier_run_id ?? null, apRunId);
    } catch (err) {
      logger?.warn?.('autopilot persist verifier ids failed for %s: %s', apRunId, err?.message ?? err);
    }
  };

  try {
    store.db.prepare('UPDATE autopilot_runs SET started_at=? WHERE ap_run_id=?').run(startedAt, apRunId);
    if (typeof assertHostAllowed === 'function') {
      assertHostAllowed(rule.principal_id, { environment_id: rule.target_env_id, host_id: rule.target_host_id });
    }

    if (rule.template_kind === AutopilotTemplateKind.verifierOnly) {
      store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=? AND state=?').run(AutopilotRunState.verifying, apRunId, AutopilotRunState.queued);
      const vRes = await runReadOnlyVerifier({
        store, hosts, workspaces, profiles, daemons, principal: rule.principal_id, budgetGuard,
        sourceEnvId: rule.target_env_id, hostId: rule.target_host_id, workspaceRoot: rule.target_repo_root,
        image: rule.template.image, backend: rule.template.verifier_backend ?? 'codex', model: rule.template.verifier_model,
        prompt: [rule.template.verifier_prompt ?? rule.template.prompt, contextBlock].filter(Boolean).join('\n\n'),
        approvalTimeoutSec: rule.approval_timeout_sec, approvalOnTimeout: rule.approval_on_timeout,
        retainOnFail: rule.template.retain_verifier_on_fail, apRunId, signal: ctrl.signal, onEvent: emit,
        onVerifierCreated: persistVerifierIds,
      });
      const finalState = vRes.verdict === VerifierVerdict.pass ? AutopilotRunState.completed : AutopilotRunState.awaitingHuman;
      return finish(finalState, {
        verdict: vRes.verdict, summary: vRes.summary,
        verifier_env_id: vRes.verifier_env_id, verifier_run_id: vRes.verifier_run_id, verify_round: 1,
        error_code: vRes.approval_timed_out ? 'autopilot-approval-timeout' : null,
      });
    }

    if (!coderEnvId) {
      if (ctrl.signal.aborted) throw new StudioError('cancelled', 'autopilot run cancelled');
      const ws = await workspaces.create(rule.principal_id, {
        host_id: rule.target_host_id,
        root: rule.target_repo_root,
        name: `ap-${rule.name.slice(0, 24)}-${apRunId.slice(-5)}`,
        kind: EnvironmentKind.sandbox,
        ...(rule.template.image ? { image: rule.template.image } : {}),
        worktree: { ...(rule.template.base_ref ? { base_ref: rule.template.base_ref } : {}) },
      });
      coderEnvId = ws.workspace_id;
      createdEphemeralEnv = true;
      store.db.prepare('UPDATE autopilot_runs SET coder_env_id=? WHERE ap_run_id=?').run(coderEnvId, apRunId);
      if (ctrl.signal.aborted) {
        if (typeof workspaces.remove === 'function') {
          await workspaces.remove(rule.principal_id, coderEnvId, { force: true }).catch(err => logger?.warn?.('autopilot aborted sandbox cleanup failed: %s', err?.message ?? err));
        }
        throw new StudioError('cancelled', 'autopilot run cancelled');
      }
    }

    if (rule.template.playbook_id) {
      store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=? AND state=?').run(AutopilotRunState.coding, apRunId, AutopilotRunState.queued);
      dispatchedAnyCoder = true;
      const wfRes = await runAutopilotViaWorkflow({
        workflowEngine, principal: rule.principal_id, rule, apRunId, envId: coderEnvId, contextBlock, signal: ctrl.signal,
      });
      if (wfRes.targetState === AutopilotRunState.awaitingHuman) {
        // K4 AutopilotRunState FSM requires coding -> verifying -> awaiting_human.
        store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=? AND state=?').run(AutopilotRunState.verifying, apRunId, AutopilotRunState.coding);
        return finish(AutopilotRunState.awaitingHuman, { verdict: wfRes.verdict, summary: wfRes.summary, error_code: wfRes.error_code });
      }
      return finish(wfRes.targetState, { verdict: wfRes.verdict, summary: wfRes.summary, error_code: wfRes.error_code });
    }

    const maxVerifyRounds = rule.template_kind === AutopilotTemplateKind.coderVerifier ? Math.max(1, rule.template.max_verify_rounds ?? 1) : 0;
    let feedback = contextBlock;
    for (let round = 1; round <= Math.max(1, maxVerifyRounds); round++) {
      if (ctrl.signal.aborted) throw new StudioError('cancelled', 'autopilot run cancelled');
      store.db.prepare('UPDATE autopilot_runs SET state=?, verify_round=? WHERE ap_run_id=? AND state IN (?,?,?)').run(
        AutopilotRunState.coding, round, apRunId, AutopilotRunState.queued, AutopilotRunState.coding, AutopilotRunState.verifying,
      );
      const coderPrompt = [rule.template.prompt, feedback].filter(Boolean).join('\n\n');
      const coderRes = await runCoderTurn({
        store, coordinator, dispatchRun, principal: rule.principal_id, apRunId, rule, envId: coderEnvId, prompt: coderPrompt, signal: ctrl.signal, budgetGuard, isDisposed, emit,
      });
      dispatchedAnyCoder = true;
      if (coderRes.approvalTimedOut) {
        return finish(AutopilotRunState.awaitingHuman, {
          summary: 'Autopilot Coder approval timed out and was Fail-Closed.',
          error_code: 'autopilot-approval-timeout',
          verify_round: round,
        });
      }
      const coderFailed = coderRes.exitState === RunState.failed || coderRes.exitState === RunState.interrupted
        || (typeof coderRes.exitCode === 'number' && coderRes.exitCode !== 0);
      if (coderFailed) {
        return finish(AutopilotRunState.failed, {
          summary: String(coderRes.exitError || `Autopilot Coder run failed (state=${coderRes.exitState ?? 'failed'}, exit=${coderRes.exitCode ?? 'unknown'})`).slice(0, 1000),
          error_code: 'coder-run-failed',
          verify_round: round,
        });
      }
      if (rule.template_kind === AutopilotTemplateKind.singleSandbox) {
        return finish(AutopilotRunState.completed, { summary: 'Autopilot single_sandbox run completed.', verify_round: 0 });
      }

      if (ctrl.signal.aborted) throw new StudioError('cancelled', 'autopilot run cancelled');
      store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=? AND state=?').run(AutopilotRunState.verifying, apRunId, AutopilotRunState.coding);
      const vRes = await runReadOnlyVerifier({
        store, hosts, workspaces, profiles, daemons, principal: rule.principal_id, budgetGuard,
        sourceEnvId: coderEnvId, image: rule.template.image,
        backend: rule.template.verifier_backend ?? 'codex', model: rule.template.verifier_model,
        prompt: rule.template.verifier_prompt, approvalTimeoutSec: rule.approval_timeout_sec,
        approvalOnTimeout: rule.approval_on_timeout, retainOnFail: rule.template.retain_verifier_on_fail,
        apRunId, signal: ctrl.signal, onEvent: emit,
        onVerifierCreated: persistVerifierIds,
      });
      if (vRes.verdict === VerifierVerdict.pass) {
        return finish(AutopilotRunState.completed, {
          verdict: vRes.verdict, summary: vRes.summary,
          verifier_env_id: vRes.verifier_env_id, verifier_run_id: vRes.verifier_run_id, verify_round: round,
        });
      }
      if (vRes.verdict === VerifierVerdict.needsHuman || round >= maxVerifyRounds) {
        return finish(AutopilotRunState.awaitingHuman, {
          verdict: vRes.verdict, summary: vRes.summary,
          verifier_env_id: vRes.verifier_env_id, verifier_run_id: vRes.verifier_run_id, verify_round: round,
          error_code: vRes.approval_timed_out ? 'autopilot-approval-timeout' : (vRes.verdict === VerifierVerdict.fail ? 'verifier-failed' : 'verifier-needs-human'),
        });
      }
      feedback = `Read-only Verifier (round ${round}/${maxVerifyRounds}) reported FAIL:\n${vRes.summary}\nFindings:\n${(vRes.findings ?? []).join('\n')}`;
    }
    return finish(AutopilotRunState.awaitingHuman, { error_code: 'verifier-failed' });
  } catch (err) {
    if (createdEphemeralEnv && coderEnvId && !dispatchedAnyCoder && typeof workspaces?.remove === 'function') {
      await workspaces.remove(rule.principal_id, coderEnvId, { force: true }).catch(rmErr => logger?.warn?.('autopilot failed sandbox cleanup error: %s', rmErr?.message ?? rmErr));
    }
    if (err?.code === AutopilotRunState.cancelled || ctrl.signal.aborted) return finish(AutopilotRunState.cancelled, { error_code: AutopilotRunState.cancelled });
    logger?.warn?.('autopilot run %s failed: %s', apRunId, err?.message ?? err);
    return finish(AutopilotRunState.failed, { summary: String(err?.message ?? err).slice(0, 1000), error_code: err?.code ?? 'autopilot-failed' });
  } finally {
    activeTasks.delete(apRunId);
  }
}
