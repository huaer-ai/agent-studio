// Two-stage Coder -> Mechanical :ro Verifier execution engine for M6 Autopilot runs (I15, F13).
import { EnvironmentKind, StudioError, id, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { RunState } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  AUTOPILOT_LIMITS, ApprovalOnTimeout, AutopilotRunState,
  AutopilotTemplateKind, VerifierVerdict,
} from './constants.mjs';
import { formatRuleRow, formatRunRow } from './autopilot-helpers.mjs';
import { createApprovalWatchdog, runReadOnlyVerifier } from './verifier-runner.mjs';

async function runCoderTurn({ store, coordinator, principal, apRunId, rule, envId, prompt, signal, emit }) {
  const dispatched = await coordinator.dispatchAgentRun(principal, {
    op_id: `ap-coder:${apRunId}:${id('r')}`,
    environment_id: envId,
    session_id: `autopilot:${apRunId}`,
    backend: rule.template.coder_backend ?? 'codex',
    ...(rule.template.coder_model ? { model: rule.template.coder_model } : {}),
    prompt,
  });
  const runId = dispatched.run_id ?? dispatched.run?.run_id;
  store.db.prepare('UPDATE autopilot_runs SET coder_env_id=?, coder_run_id=? WHERE ap_run_id=?').run(envId, runId, apRunId);

  let timedOut = false;
  const watchdog = createApprovalWatchdog({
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

  try {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new StudioError('cancelled', 'autopilot run cancelled')); return; }
      const onAbort = () => reject(new StudioError('cancelled', 'autopilot run cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const unsub = coordinator.subscribe?.(runId, ev => {
        watchdog.observeEvent(ev);
        if (ev?.kind === 'exited') {
          signal?.removeEventListener('abort', onAbort);
          unsub?.();
          resolve();
        }
      });
      if (!unsub) { signal?.removeEventListener('abort', onAbort); resolve(); return; }
      // Level-triggered catch-up in case approval_request or exited fired before subscribe attached.
      try {
        const cur = coordinator.get?.(principal, runId);
        if (cur?.pending_approval_id) watchdog.observeEvent({ kind: 'approval_request', approval_id: cur.pending_approval_id });
        if (cur && (cur.state === RunState.completed || cur.state === RunState.failed || cur.state === RunState.interrupted)) {
          signal?.removeEventListener('abort', onAbort);
          unsub();
          resolve();
        }
      } catch (err) { void err; }
    });
    return { runId, approvalTimedOut: timedOut };
  } finally {
    watchdog.dispose();
  }
}

/** Execute a queued AutopilotRun end-to-end (single_sandbox / verifier_only / coder_verifier). */
export async function executeAutopilotRun({
  store, hosts, workspaces, profiles, daemons, coordinator,
  getCentralOrigin, logger, activeTasks, pauseRule, emit,
}, apRunId, { contextBlock = '' } = {}) {
  const row = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId);
  if (!row || row.state !== AutopilotRunState.queued) return null;
  const rule = formatRuleRow(store.db.prepare('SELECT * FROM autopilot_rules WHERE rule_id=?').get(row.rule_id), getCentralOrigin());
  const ctrl = new AbortController();
  activeTasks.set(apRunId, ctrl);
  const startedAt = now();

  const finish = (finalState, fields = {}) => {
    const ts = now();
    store.db.prepare(`
      UPDATE autopilot_runs SET state=?, verdict=COALESCE(?,verdict), summary=COALESCE(?,summary),
        error_code=?, verifier_env_id=COALESCE(?,verifier_env_id), verifier_run_id=COALESCE(?,verifier_run_id),
        verify_round=COALESCE(?,verify_round), finished_at=? WHERE ap_run_id=?
    `).run(
      finalState, fields.verdict ?? null, fields.summary ?? null, fields.error_code ?? null,
      fields.verifier_env_id ?? null, fields.verifier_run_id ?? null, fields.verify_round ?? null, ts, apRunId,
    );
    if (finalState === AutopilotRunState.failed) {
      const nextFails = (rule.consecutive_failures ?? 0) + 1;
      store.db.prepare('UPDATE autopilot_rules SET consecutive_failures=?, updated_at=? WHERE rule_id=?').run(nextFails, ts, rule.rule_id);
      if (nextFails >= AUTOPILOT_LIMITS.circuitBreakerFailures) {
        pauseRule(rule.principal_id, rule.rule_id, 'autopilot-circuit-open');
      }
    } else if (finalState === AutopilotRunState.completed || finalState === AutopilotRunState.awaitingHuman) {
      store.db.prepare('UPDATE autopilot_rules SET consecutive_failures=0, updated_at=? WHERE rule_id=?').run(ts, rule.rule_id);
    }
    const view = formatRunRow(store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId));
    emit({ type: `run_${finalState}`, rule_id: rule.rule_id, run: view });
    return view;
  };

  try {
    store.db.prepare('UPDATE autopilot_runs SET started_at=? WHERE ap_run_id=?').run(startedAt, apRunId);

    if (rule.template_kind === AutopilotTemplateKind.verifierOnly) {
      store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=?').run(AutopilotRunState.verifying, apRunId);
      const vRes = await runReadOnlyVerifier({
        store, hosts, workspaces, profiles, daemons, principal: rule.principal_id,
        sourceEnvId: rule.target_env_id, hostId: rule.target_host_id, workspaceRoot: rule.target_repo_root,
        image: rule.template.image, backend: rule.template.verifier_backend ?? 'codex', model: rule.template.verifier_model,
        prompt: [rule.template.verifier_prompt ?? rule.template.prompt, contextBlock].filter(Boolean).join('\n\n'),
        approvalTimeoutSec: rule.approval_timeout_sec, approvalOnTimeout: rule.approval_on_timeout,
        retainOnFail: rule.template.retain_verifier_on_fail, apRunId, onEvent: emit,
      });
      const finalState = vRes.verdict === VerifierVerdict.pass ? AutopilotRunState.completed : AutopilotRunState.awaitingHuman;
      return finish(finalState, {
        verdict: vRes.verdict, summary: vRes.summary,
        verifier_env_id: vRes.verifier_env_id, verifier_run_id: vRes.verifier_run_id, verify_round: 1,
        error_code: vRes.approval_timed_out ? 'autopilot-approval-timeout' : null,
      });
    }

    let coderEnvId = rule.target_env_id;
    if (!coderEnvId) {
      const ws = await workspaces.create(rule.principal_id, {
        host_id: rule.target_host_id,
        root: rule.target_repo_root,
        name: `ap-${rule.name.slice(0, 24)}-${apRunId.slice(-5)}`,
        kind: EnvironmentKind.sandbox,
        ...(rule.template.image ? { image: rule.template.image } : {}),
        worktree: { ...(rule.template.base_ref ? { base_ref: rule.template.base_ref } : {}) },
      });
      coderEnvId = ws.workspace_id;
    }

    const maxVerifyRounds = rule.template_kind === AutopilotTemplateKind.coderVerifier ? Math.max(1, rule.template.max_verify_rounds ?? 1) : 0;
    let feedback = contextBlock;
    for (let round = 1; round <= Math.max(1, maxVerifyRounds); round++) {
      store.db.prepare('UPDATE autopilot_runs SET state=?, verify_round=? WHERE ap_run_id=?').run(AutopilotRunState.coding, round, apRunId);
      const coderPrompt = [rule.template.prompt, feedback].filter(Boolean).join('\n\n');
      const coderRes = await runCoderTurn({
        store, coordinator, principal: rule.principal_id, apRunId, rule, envId: coderEnvId, prompt: coderPrompt, signal: ctrl.signal, emit,
      });
      if (coderRes.approvalTimedOut) {
        return finish(AutopilotRunState.awaitingHuman, {
          summary: 'Autopilot Coder approval timed out and was Fail-Closed.',
          error_code: 'autopilot-approval-timeout',
          verify_round: round,
        });
      }
      if (rule.template_kind === AutopilotTemplateKind.singleSandbox) {
        return finish(AutopilotRunState.completed, { summary: 'Autopilot single_sandbox run completed.', verify_round: 0 });
      }

      store.db.prepare('UPDATE autopilot_runs SET state=? WHERE ap_run_id=?').run(AutopilotRunState.verifying, apRunId);
      const vRes = await runReadOnlyVerifier({
        store, hosts, workspaces, profiles, daemons, principal: rule.principal_id,
        sourceEnvId: coderEnvId, image: rule.template.image,
        backend: rule.template.verifier_backend ?? 'codex', model: rule.template.verifier_model,
        prompt: rule.template.verifier_prompt, approvalTimeoutSec: rule.approval_timeout_sec,
        approvalOnTimeout: rule.approval_on_timeout, retainOnFail: rule.template.retain_verifier_on_fail,
        apRunId, onEvent: emit,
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
    if (err?.code === AutopilotRunState.cancelled) return finish(AutopilotRunState.cancelled, { error_code: AutopilotRunState.cancelled });
    logger?.warn?.('autopilot run %s failed: %s', apRunId, err?.message ?? err);
    return finish(AutopilotRunState.failed, { summary: String(err?.message ?? err).slice(0, 1000), error_code: err?.code ?? 'autopilot-failed' });
  } finally {
    activeTasks.delete(apRunId);
  }
}
