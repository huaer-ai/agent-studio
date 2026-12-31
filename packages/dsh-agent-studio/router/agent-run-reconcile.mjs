// Extracted environment reconciliation, persisted-binding probing, and prior-dispatch lookup helpers (P1-1).
// Never mutates RunState directly (all transitions stay strictly in router/agent-run.mjs per kernel writes_in).
import { StudioError, requireThat } from '../store.mjs';
import {
  fingerprintMatches, listVerifiedRunBindingsForEnv, loadDispatchOp, loadDispatchOpStatusIndex,
  loadVerifiedRunBinding, markRunBindingEvicted, markRunBindingsEvicted,
} from './agent-run-bindings.mjs';
import {
  applyExistingDiscoverySummary, createDiscoveryStager, isRunNotFoundRpcError,
  probeCandidateAttach, reconcilePersistedBindings,
} from './agent-run-helpers.mjs';

export async function probePersistedBinding({
  store, runs, inFlightProbes, daemon, binding, environment_id,
  buildRun, publishRun, consumeAttached, applyAttachMeta,
  markEvicted = true, onEvicted,
}) {
  if (inFlightProbes.has(binding.run_id)) return inFlightProbes.get(binding.run_id);
  const probe = (async () => (runs.has(binding.run_id) ? null : probeCandidateAttach({
    daemon, binding, candidate: buildRun(binding, environment_id),
    publishRun, consumeAttached, applyAttachMeta, markEvicted,
    onEvicted: onEvicted ?? (() => markRunBindingEvicted(store, binding.run_id)),
  })))();
  inFlightProbes.set(binding.run_id, probe);
  try { return await probe; }
  finally { if (inFlightProbes.get(binding.run_id) === probe) inFlightProbes.delete(binding.run_id); }
}

export async function reconcileEnvironmentRuns({
  store, runs, startingRuns, terminalStates, environment_id, daemon,
  hookDaemon, buildRun, publishRun, rehydrateRun, consumeAttached,
  applyAttachMeta, attachAndConsume, isStartPending, markRunNotFound, probeBinding,
}) {
  if (!daemon) return [];
  hookDaemon(daemon);
  const fromSeqByRun = new Map(), envRuns = [];
  for (const run of runs.values()) {
    if (run.environment_id !== environment_id) continue;
    envRuns.push(run); fromSeqByRun.set(run.id, run.contiguous_seq);
  }
  const { ensurePublished, onDiscovered } = createDiscoveryStager({
    environment_id, runs, fromSeqByRun,
    loadBinding: id => loadVerifiedRunBinding(store, id, environment_id),
    buildRun: b => buildRun(b, environment_id),
    publishRun,
    onExistingSummary: (existing, summary) => applyExistingDiscoverySummary(existing, summary, terminalStates),
  });
  const onAttached = (runId, att, ord) => ensurePublished(runId)?.resetContiguousBaseline(att, ord?.length ? ord : att?.events);
  const onFlushed = (runId, att) => { const r = ensurePublished(runId); if (r) applyAttachMeta(r, att); };
  const rawReplayed = await daemon.attachActiveRuns(environment_id, { fromSeqByRun, onDiscovered, onAttached, onFlushed });
  const replayed = Array.isArray(rawReplayed) ? [...rawReplayed] : [];
  const attachedById = new Map(replayed.filter(a => a?.run_id).map(a => [a.run_id, a]));
  for (const att of replayed) {
    if (!att?.run_id || runs.has(att.run_id)) continue;
    const rehydrated = ensurePublished(att.run_id) ?? rehydrateRun(att.run_id, environment_id, att.summary ?? att);
    if (rehydrated) consumeAttached(rehydrated, att);
  }
  const canAttach = typeof daemon.attachAndReplay === 'function' || typeof daemon.attachAgent === 'function';
  for (const run of envRuns) {
    const found = attachedById.get(run.id);
    if (found) { if (typeof daemon.attachAndReplay !== 'function') applyAttachMeta(run, found); }
    else if ((!terminalStates.has(run.state) || run.replayPending || !run.exitEventDelivered) && canAttach && !startingRuns.has(run.id)) {
      try { replayed.push(await attachAndConsume(daemon, run, run.contiguous_seq)); }
      catch (err) {
        if (isRunNotFoundRpcError(err)) { if (!isStartPending(run)) markRunNotFound(run); }
        else console.warn('agent.reconcile attach failed; keeping run reconnectable', err);
      }
    }
  }
  if (canAttach) {
    const unattached = listVerifiedRunBindingsForEnv(store, environment_id).filter(b => !attachedById.has(b.run_id) && !runs.has(b.run_id));
    if (unattached.length > 0) await reconcilePersistedBindings({
      unattached, statusByRunId: loadDispatchOpStatusIndex(store, unattached), replayed,
      probe: (b, opts) => probeBinding(daemon, b, environment_id, opts),
      markEvictedBatch: ids => markRunBindingsEvicted(store, ids),
    });
  }
  return replayed;
}

export async function resolvePriorDispatchRun({
  store, runs, dispatchOps, runStates, principal, op_id, prior, rawFp, notifyReg,
  resolveExecutionEnv, probeBinding,
}) {
  requireThat(fingerprintMatches(store, prior.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with prior dispatch request`);
  dispatchOps.set(`${principal}:${op_id}`, prior);
  if (prior.status === 'failed') {
    const err = new StudioError(prior.error_code || 'dispatch-failed', prior.error_message || 'prior dispatch failed');
    err.run_id = prior.run_id;
    throw err;
  }
  let existing = runs.get(prior.run_id);
  if (!existing) {
    try {
      const resolved = await resolveExecutionEnv(principal, prior.environment_id, 'control');
      const binding = loadVerifiedRunBinding(store, prior.run_id, prior.environment_id);
      const markEvicted = prior.status !== 'pending' && prior.status !== 'unsent' && prior.status !== 'uncertain';
      if (binding) await probeBinding(resolved.daemon, binding, prior.environment_id, { markEvicted });
      existing = runs.get(prior.run_id);
    } catch (recErr) { console.warn('dispatch replay lookup failed', recErr); }
  }
  const curPrior = loadDispatchOp(store, principal, op_id) ?? dispatchOps.get(`${principal}:${op_id}`) ?? prior;
  dispatchOps.set(`${principal}:${op_id}`, curPrior);
  const ambiguousTerminal = existing && curPrior.status !== 'completed' && (existing.state === runStates.failed || existing.state === runStates.interrupted);
  if (existing && !ambiguousTerminal) { notifyReg(prior.run_id); return existing.view(); }
  const err = new StudioError('dispatch-result-unknown', curPrior.error_message || `prior dispatch ${prior.run_id} ${ambiguousTerminal ? `ended in ${existing.state} without completed receipt` : 'state unknown after restart'}`);
  err.run_id = prior.run_id;
  throw err;
}
