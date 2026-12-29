// Mechanical Read-Only Verifier sandbox runner & Approval Timeout Watchdog (M6, I15, F13).
import { randomBytes } from 'node:crypto';
import { EnvironmentState, HostState, StudioError, id, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { AUTOPILOT_LIMITS, ApprovalOnTimeout, VerifierVerdict } from './constants.mjs';
import {
  buildVerifierPrompt, createApprovalWatchdog, normalizeApprovalPolicy,
  parseVerifierVerdict, resolveVerifierDefaultModel,
} from './verifier-helpers.mjs';

export { createApprovalWatchdog, normalizeApprovalPolicy, parseVerifierVerdict };

/**
 * Spawn an ephemeral physically read-only (:ro) Docker Verifier sandbox on the target host,
 * execute the Verifier AgentRun with approval timeout guard, parse its structured verdict,
 * and clean up the Verifier container automatically (M6, I15).
 */
export async function runReadOnlyVerifier({
  store, hosts, workspaces, profiles, daemons, principal, budgetGuard = null,
  sourceEnvId, hostId, workspaceRoot, image, backend = 'codex', model,
  prompt, timeoutMs = 10 * 60_000, approvalTimeoutSec = AUTOPILOT_LIMITS.defaultApprovalTimeoutSec,
  approvalOnTimeout = ApprovalOnTimeout.deny, retainOnFail = false,
  apRunId = id('vrun'), signal, onEvent, onVerifierCreated,
}) {
  if (signal?.aborted) throw new StudioError('cancelled', 'verifier run cancelled');
  const approvalPolicy = normalizeApprovalPolicy({ timeoutSec: approvalTimeoutSec, onTimeout: approvalOnTimeout });
  requireThat(backend !== 'dsh', 'invalid-backend', 'backend "dsh" cannot run inside a :ro verifier container; use "codex", "claude-code", "opencode", or "agy"');

  let resolvedHostId = hostId;
  let resolvedRoot = workspaceRoot;
  let effectiveBudgetEnvId = sourceEnvId ?? null;
  let verifySourceEnvId;
  let sourceLabel = '';

  if (sourceEnvId) {
    const src = workspaces.get(principal, sourceEnvId);
    requireThat(src.state === EnvironmentState.ready, 'environment-not-ready', `source environment ${sourceEnvId} is not ready`);
    resolvedHostId = src.host_id;
    resolvedRoot = src.remote_root;
    sourceLabel = `${src.name} (${src.workspace_id})`;
    if (src.worktree || src.worktree_meta) {
      const wtMode = src.worktree?.mode ?? (typeof src.worktree_meta === 'object' ? src.worktree_meta?.mode : null);
      requireThat(wtMode !== 'host-worktree', 'verifier-host-worktree-unsupported', 'read-only Docker verifier requires a sandbox-clone worktree or standalone sandbox');
      verifySourceEnvId = src.workspace_id;
    }
  } else if (resolvedHostId && resolvedRoot && typeof workspaces?.list === 'function') {
    const normPath = p => String(p ?? '').replace(/\/+$/, '') || '/';
    const wantRoot = normPath(resolvedRoot);
    const match = (workspaces.list(principal, { include_failed: true }) ?? []).find(
      w => w && w.host_id === resolvedHostId && (normPath(w.remote_root) === wantRoot || normPath(w.worktree?.parent_repo_root) === wantRoot),
    );
    if (match?.workspace_id) effectiveBudgetEnvId = match.workspace_id;
  }

  const budgetHold = budgetGuard?.checkAndReserve?.({ environment_id: effectiveBudgetEnvId, source: 'verifier', ref_id: apRunId });
  let enteredRunTry = false;
  try {

  requireThat(Boolean(resolvedHostId) && Boolean(resolvedRoot), 'invalid-input', 'source_env_id or (host_id + workspace_root) is required');
  const host = hosts.get(principal, resolvedHostId);
  requireThat(host.state === HostState.ready, 'host-not-ready', `host ${resolvedHostId} is not ready`);
  requireThat(host.docker_ready === true, 'docker-unavailable', `host ${host.name} does not have Docker ready for :ro Verifier`);

  const assignedProfile = profiles?.assignedForExecution?.(principal, resolvedHostId)?.content;
  const daemon = await daemons.ensureConnected(resolvedHostId);
  if (signal?.aborted) throw new StudioError('cancelled', 'verifier run cancelled');
  let sourceImage = '';
  if (!image && sourceEnvId) {
    try {
      const src = workspaces.get(principal, sourceEnvId);
      if (src?.container_id && typeof daemon.inspectSandbox === 'function') {
        const info = await daemon.inspectSandbox(src.container_id);
        if (typeof info?.image === 'string' && info.image.trim()) sourceImage = info.image.trim();
      }
    } catch (err) {
      console.warn('verifier source sandbox image probe skipped:', err?.message ?? err);
    }
  }
  if (signal?.aborted) throw new StudioError('cancelled', 'verifier run cancelled');
  const resolvedImage = String(image ?? (sourceImage || assignedProfile?.sandbox_spec?.image || '')).trim();
  requireThat(resolvedImage.length > 0, 'invalid-input', 'sandbox image is required for read-only verifier');
  const verifierEnvId = id('verify');

  // Mechanical :ro mount enforced by Go Host Daemon + DaemonClient fail-closed capability guard (I15).
  const created = await daemon.createSandbox({
    env_id: verifierEnvId,
    owner: principal,
    generation: host.generation ?? 1,
    name: `verifier-${verifierEnvId.slice(-6)}`,
    workspace_root: resolvedRoot,
    workspace_read_only: true,
    ...(verifySourceEnvId ? { verify_source_env_id: verifySourceEnvId } : {}),
    image: resolvedImage,
    ...(assignedProfile?.sandbox_spec?.cpus ? { cpus: assignedProfile.sandbox_spec.cpus } : {}),
    ...(assignedProfile?.sandbox_spec?.memory_mb ? { memory_mb: assignedProfile.sandbox_spec.memory_mb } : {}),
    ...(assignedProfile?.sandbox_spec?.pids_limit ? { pids_limit: assignedProfile.sandbox_spec.pids_limit } : {}),
  }, signal ? { signal } : undefined);

  const runId = id('run');
  try {
    onVerifierCreated?.({
      verifier_env_id: verifierEnvId,
      verifier_run_id: runId,
      container_id: created?.container_id ?? null,
      host_id: resolvedHostId,
    });
  } catch (err) {
    console.warn('verifier onVerifierCreated hook failed:', err?.message ?? err);
  }
  const chunks = [], stderrLines = [], errorMsgs = [], usageEvents = [];
  let approvalTimedOut = false, exitCode = null, unsub = null;
  let retained = false, hardTimer = null, unsubClose = null, onAbort = null, resolvedModel = model || '';
  let usageRecorded = false;
  const recordVerifierUsage = () => {
    if (usageRecorded || usageEvents.length === 0 || !budgetGuard?.summarizeAndRecordEvents) return 0;
    usageRecorded = true;
    try {
      const rec = budgetGuard.summarizeAndRecordEvents({
        source: 'verifier', ref_id: runId, environment_id: effectiveBudgetEnvId, model: resolvedModel, events: usageEvents,
      });
      return Number(rec?.cost_usd || 0);
    } catch (err) {
      console.warn('verifier budget usage record failed:', err?.message ?? err);
      return 0;
    }
  };
  const watchdog = createApprovalWatchdog({
    apRunId, timeoutSec: approvalPolicy.timeoutSec, onTimeout: approvalPolicy.onTimeout,
    onPending: info => onEvent?.({ type: 'verifier_approval_pending', verifier_env_id: verifierEnvId, run_id: runId, ...info }),
    onExpire: async ({ approvalId, onTimeout }) => {
      approvalTimedOut = true;
      onEvent?.({ type: 'verifier_approval_timeout', verifier_env_id: verifierEnvId, run_id: runId, approval_id: approvalId, action: onTimeout });
      if (onTimeout === ApprovalOnTimeout.interrupt) await daemon.cancelAgent(runId, false);
      else await daemon.approve({ run_id: runId, approval_id: approvalId, decision: 'deny', reason: 'autopilot-approval-timeout' });
    },
  });

  enteredRunTry = true;
  try {
    requireThat(created?.workspace_read_only === true, 'sandbox-read-only-unsupported', 'daemon did not confirm read-only verifier mount');
    if (signal?.aborted) throw new StudioError('cancelled', 'verifier run cancelled');
    let resolveDone;
    const seenSeqs = new Set();
    let done = false;
    const handleEvent = ev => {
      if (done || !ev || (ev.run_id && ev.run_id !== runId)) return;
      if (typeof ev.seq === 'number' && ev.seq > 0) {
        if (seenSeqs.has(ev.seq)) return;
        seenSeqs.add(ev.seq);
      }
      watchdog.observeEvent(ev);
      const isStdoutUsage = ev.kind === 'stdout' && typeof (ev.data?.text ?? ev.data?.delta ?? ev.text ?? ev.data) === 'string'
        && /usage|cost_usd|total_tokens|turn\.completed|step_finish/i.test(String(ev.data?.text ?? ev.data?.delta ?? ev.text ?? ev.data));
      if (ev.kind === 'usage' || ev.kind === 'result' || ev.kind === 'exited' || isStdoutUsage) usageEvents.push(ev);
      if (ev.kind === 'assistant_delta' || ev.kind === 'delta' || ev.kind === 'result') {
        const chunk = ev.data?.text ?? ev.data?.delta ?? ev.data?.result ?? ev.text ?? '';
        if (typeof chunk === 'string' && chunk) chunks.push(chunk);
      } else if (ev.kind === 'stderr') {
        const line = String(ev.data?.text ?? ev.data?.delta ?? ev.text ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
        if (line) stderrLines.push(line.slice(0, 260));
      } else if (ev.kind === 'error') {
        const msg = String(ev.data?.message ?? ev.data?.error ?? ev.message ?? '').trim();
        if (msg) errorMsgs.push(msg.slice(0, 260));
      } else if (ev.kind === 'output') {
        const chunk = typeof ev.data === 'string' ? ev.data : (ev.data?.text ?? '');
        if (chunk) chunks.push(chunk);
      } else if (ev.kind === 'exited') {
        done = true;
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
        exitCode = ev.data?.exit_code ?? ev.exit_code ?? 0;
        resolveDone?.();
      }
    };

    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      hardTimer = setTimeout(() => {
        done = true;
        void daemon.cancelAgent(runId, true).catch(err => console.warn('verifier cancel failed:', err?.message ?? err));
        reject(new StudioError('verifier-timeout', `verifier run ${runId} exceeded ${timeoutMs}ms`));
      }, timeoutMs);
      hardTimer.unref?.();
      unsub = daemon.onEvent?.(handleEvent);
      unsubClose = daemon.onClose?.(reason => {
        if (done) return;
        done = true;
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
        reject(new StudioError('daemon-disconnected', `host daemon disconnected during verifier run (${reason ?? 'closed'})`));
      });
      if (signal) {
        onAbort = () => {
          if (done) return;
          done = true;
          if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
          void daemon.cancelAgent(runId, true).catch(err => console.warn('verifier abort cancel failed:', err?.message ?? err));
          reject(new StudioError('cancelled', 'verifier run cancelled'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    // Prevent unhandledRejection if startAgent or attachAndReplay throws while donePromise rejects concurrently (P0-9).
    donePromise.catch(err => { if (!done) console.warn('verifier donePromise early reject:', err?.message ?? err); });

    const verifierEnv = backend === 'opencode'
      ? { OPENCODE_PERMISSION: JSON.stringify({ external_directory: 'allow', bash: 'allow', read: 'allow', edit: 'deny' }) }
      : undefined;
    // Codex CLI's nested Linux bwrap sandbox cannot run inside hardened --cap-drop=ALL Docker containers.
    // The ephemeral verifier container already enforces mechanical Linux VFS :ro on /workspace and --network none (I15).
    const verifierPermissionMode = backend === 'codex' ? 'full_access' : undefined;
    const effectiveModel = (typeof model === 'string' && model.trim()) ? model.trim() : resolveVerifierDefaultModel(assignedProfile, backend);
    resolvedModel = effectiveModel || resolvedModel;

    const verdictNonce = randomBytes(12).toString('hex');
    if (signal?.aborted) throw new StudioError('cancelled', 'verifier run cancelled');
    await daemon.startAgent({
      run_id: runId,
      env_id: verifierEnvId,
      session_id: `verifier:${apRunId}`,
      backend,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(verifierEnv ? { env: verifierEnv } : {}),
      ...(verifierPermissionMode ? { permission_mode: verifierPermissionMode } : {}),
      container_id: created.container_id,
      workdir: '/workspace',
      prompt: buildVerifierPrompt({ userPrompt: prompt, sourceLabel, verdictNonce }),
    }, signal ? { signal } : undefined);
    if (typeof daemon.attachAndReplay === 'function') {
      const att = await daemon.attachAndReplay(runId, 0, signal ? { signal } : undefined);
      for (const ev of att?.events ?? []) handleEvent(ev);
    } else if (typeof daemon.attachAgent === 'function') {
      const att = await daemon.attachAgent(runId, 0, signal ? { signal } : undefined);
      for (const ev of att?.events ?? []) handleEvent(ev);
    }

    await donePromise;
    const verdict = parseVerifierVerdict(chunks.join(''), { expectedNonce: verdictNonce });
    if (verdict.parse_error) {
      const diag = errorMsgs.at(-1)
        || [...stderrLines].reverse().find(l => /error|fail|not found|denied|reject|127|429|permission/i.test(l))
        || (exitCode && exitCode !== 0 ? `backend "${backend}" exited with code ${exitCode}` : '');
      if (diag) {
        verdict.summary = `${verdict.summary} (${diag})`;
      }
    }
    if (exitCode !== 0 && verdict.verdict === VerifierVerdict.pass) {
      verdict.verdict = VerifierVerdict.needsHuman;
      verdict.summary = `Verifier exited with non-zero code (${exitCode}); pass verdict refused (I15). ${verdict.summary}`;
    }
    if (approvalTimedOut && verdict.verdict === VerifierVerdict.pass) {
      verdict.verdict = VerifierVerdict.needsHuman;
      verdict.summary = `Approval timed out during verification; human review required. ${verdict.summary}`;
    }
    retained = retainOnFail && verdict.verdict !== VerifierVerdict.pass;
    store.audit(principal, 'verifier.run', verifierEnvId, verdict.verdict, {
      source_env_id: sourceEnvId ?? null,
      host_id: resolvedHostId,
      run_id: runId,
      workspace_read_only: true,
      exit_code: exitCode,
      approval_timed_out: approvalTimedOut,
      retained,
    });
    const recordedCostUsd = recordVerifierUsage();
    return {
      verifier_env_id: verifierEnvId,
      verifier_run_id: runId,
      container_id: created.container_id,
      workspace_read_only: true,
      exit_code: exitCode,
      approval_timed_out: approvalTimedOut,
      retained,
      cost_usd: recordedCostUsd,
      ...verdict,
    };
  } finally {
    budgetHold?.release?.();
    recordVerifierUsage();
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    watchdog.dispose();
    try { unsub?.(); } catch (err) { console.warn('verifier unsub failed:', err?.message ?? err); }
    try { unsubClose?.(); } catch (err) { console.warn('verifier close unsub failed:', err?.message ?? err); }
    if (!retained && created?.container_id) {
      await daemon.removeSandbox(created.container_id, true, { env_id: verifierEnvId }).catch(err => console.warn('verifier sandbox cleanup failed:', err?.message ?? err));
    }
  }
  } finally {
    if (!enteredRunTry) budgetHold?.release?.();
  }
}
