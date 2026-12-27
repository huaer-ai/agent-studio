// Control-plane AgentRun runtime proxy, RunState machine, and unified dispatch/control coordinator
// (anchors kernel.yaml object.AgentRun, machine.RunState, action.dispatchAgentRun, action.controlAgentRun).
import { randomUUID } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import {
  claimControlOp, claimDispatchRegistration, compensateUnsentControl, compensateUnsentDispatch, confirmUncertainDispatchOp,
  deleteControlOp, deleteDispatchRegistration, fingerprintMatches, flushPendingDispatchTransition,
  flushPendingRetryableTransition, hasDurableStore, listVerifiedRunBindingsForEnv, loadControlOp,
  loadDispatchOp, loadDispatchOpStatusIndex, loadVerifiedRunBinding, markControlOpSending, markInterruptRetryable,
  markRunBindingEvicted, markRunBindingsEvicted, migrateLegacyOpFingerprints,
  persistCompletedControlReceipt, persistCompletedDispatchOp, persistFailedDispatchOp,
  recordUncertainControlError, renewInterruptLease, resolveExistingControlOp, updateDispatchOp,
} from './agent-run-bindings.mjs';
import { pruneExpiredAgentOps, pruneWorkspaceAgentData } from './agent-run-gc.mjs';
import {
  DEFAULT_INTERRUPT_LEASE_MS, applyEventModelFields, applyExistingDiscoverySummary,
  applySessionOrApprovalEvent, applyStartedMeta, applySwitchMeta, buildAgentRunView,
  buildAttachSnapshotView, buildRunPropsFromBinding, buildStartPayload, compareRunOrder,
  controlFingerprint, createDiscoveryStager, dispatchFingerprint, enterPendingDispatchGate,
  formatDispatchFailure, isExecutionEvidenceAttach, isExecutionEvidenceEvent, isRangeTruncated, isRunNotFoundRpcError, isUncertainPostSendError,
  makeRunTargetMismatchError, mergeAttachMetadata, normalizeBackend, notifySyntheticExit, probeCandidateAttach,
  reconcilePersistedBindings, resolveEffectiveAttachState, safeAudit, sortEventsBySeq,
  startLeaseTimer, trackInFlightOp, validateControlInput, validateDispatchInput,
} from './agent-run-helpers.mjs';
/** Canonical RunState enum matching kernel.yaml machine.RunState verbatim. */
export const RunState = Object.freeze({ running: 'running', completed: 'completed', interrupted: 'interrupted', failed: 'failed' });
const TERMINAL_RUN_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const CONTROL_COMMANDS = new Set(['attach', 'input', 'approve', 'interrupt']);
const MAX_RETAINED_TERMINAL_RUNS = 512;
/** Control-plane representation of one Go Host Daemon supervised AgentRun (I11). */
export class AgentRun {
  constructor({ id, environment_id, session_id, backend, model = '', reasoning_effort = '', unapplied_reasoning_effort = '', native_session_id = '', dispatch_seq = 0 }) {
    this.id = id; this.environment_id = environment_id; this.session_id = session_id;
    this.backend = normalizeBackend(backend);
    this.model = model; this.reasoning_effort = reasoning_effort;
    this.unapplied_reasoning_effort = unapplied_reasoning_effort; this.native_session_id = native_session_id;
    this.dispatch_seq = dispatch_seq;
    this.state = RunState.running;
    this.last_seq = 0; this.model_seq = 0; this.approval_seq = 0; this.native_session_seq = 0;
    this.contiguous_seq = 0; this.seen_seqs = new Set();
    this.startUncertain = false; this.replayPending = false; this.exitEventDelivered = false; this.pending_approval_id = null;
    this.exit_code = null; this.error = null;
    this.created_at = new Date().toISOString(); this.updated_at = this.created_at;
  }
  markSeen(seq) {
    if (typeof seq !== 'number' || seq <= 0) return true;
    if (seq <= this.contiguous_seq || this.seen_seqs.has(seq)) return false;
    this.seen_seqs.add(seq);
    while (this.seen_seqs.has(this.contiguous_seq + 1)) { this.contiguous_seq += 1; this.seen_seqs.delete(this.contiguous_seq); }
    return true;
  }
  resetContiguousBaseline(attached, events = attached?.events) {
    if (!attached?.truncated) return;
    const seqs = (events ?? []).map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
    const base = seqs.length > 0 ? Math.min(...seqs) - 1 : (typeof attached.last_seq === 'number' ? attached.last_seq : 0);
    if (base <= this.contiguous_seq) return;
    this.contiguous_seq = base;
    for (const s of this.seen_seqs) { if (s <= this.contiguous_seq) this.seen_seqs.delete(s); }
    while (this.seen_seqs.has(this.contiguous_seq + 1)) { this.contiguous_seq += 1; this.seen_seqs.delete(this.contiguous_seq); }
  }
  transition(next) {
    requireThat(Object.values(RunState).includes(next), 'invalid-run-state', `unknown run state: ${next}`);
    if (this.state === next) return;
    requireThat(!TERMINAL_RUN_STATES.has(this.state), 'run-already-terminal', `run ${this.id} already in ${this.state}`);
    this.state = next;
    if (TERMINAL_RUN_STATES.has(next)) this.pending_approval_id = null;
    this.updated_at = new Date().toISOString();
  }
  applyEvent(ev) {
    if (typeof ev?.seq === 'number' && ev.seq > this.last_seq) this.last_seq = ev.seq;
    const data = ev?.data ?? {}, evSeq = typeof ev?.seq === 'number' ? ev.seq : 0;
    if (ev?.kind === 'started' || ev?.kind === 'model_switched') applyEventModelFields(this, ev.kind, data, evSeq);
    else if (ev?.kind === 'exited') {
      this.replayPending = false; this.exitEventDelivered = true; this.pending_approval_id = null;
      this.exit_code = typeof data.exit_code === 'number' ? data.exit_code : null;
      if (typeof data.error === 'string' && data.error) this.error = data.error;
      if (evSeq > this.approval_seq) this.approval_seq = evSeq;
      const target = data.state === RunState.interrupted ? RunState.interrupted : this.exit_code === 0 ? RunState.completed : RunState.failed;
      if (!TERMINAL_RUN_STATES.has(this.state)) this.transition(target);
    } else applySessionOrApprovalEvent(this, ev?.kind, data, evSeq, TERMINAL_RUN_STATES.has(this.state));
    this.updated_at = new Date().toISOString();
  }
  view() { return buildAgentRunView(this); }
}
/** Coordinates Layer 1 direct-session remote runs & Layer 2 orchestrator multi-sandbox dispatches over Go Host Daemon RPC. */
export class AgentRunCoordinator {
  constructor({ store, resolveEnv, checkModel = () => {}, interruptLeaseMs = DEFAULT_INTERRUPT_LEASE_MS, clock = () => Date.now() }) {
    this.store = store; this.resolveEnv = resolveEnv; this.checkModel = checkModel;
    this.ownerId = randomUUID(); this.interruptLeaseMs = interruptLeaseMs; this.clock = clock; this.startedAt = clock();
    this.runs = new Map(); this.owners = new Map(); this.startingRuns = new Set();
    this.dispatchOps = new Map(); this.inFlightDispatches = new Map();
    this.pendingUnsentCleanups = new Map(); this.pendingDispatchTransitions = new Map();
    this.controlOps = new Map(); this.inFlightControls = new Map(); this.uncertainControls = new Map();
    this.pendingUnsentControlCleanups = new Map(); this.pendingRetryableTransitions = new Map();
    this.listeners = new Map(); this.globalListeners = new Set(); this.daemonHooked = new WeakSet();
    this.pendingDispatches = new Map(); this.inFlightProbes = new Map();
    migrateLegacyOpFingerprints(store);
  }
  async drainPendingDispatches(environment_id) {
    while (this.pendingDispatches.get(environment_id)?.size) await Promise.allSettled([...this.pendingDispatches.get(environment_id)]);
  }
  subscribe(run_id, listener) {
    if (!this.listeners.has(run_id)) this.listeners.set(run_id, new Set());
    this.listeners.get(run_id).add(listener);
    return () => { const s = this.listeners.get(run_id); if (s) { s.delete(listener); if (s.size === 0) this.listeners.delete(run_id); } };
  }
  subscribeAll(listener) { this.globalListeners.add(listener); return () => { this.globalListeners.delete(listener); }; }
  #deliverEvent(ev) {
    const run = this.runs.get(ev?.run_id);
    if (!run || !run.markSeen(ev?.seq)) return;
    if (run.startUncertain) { run.startUncertain = false; run.error = null; } if (isExecutionEvidenceEvent(ev)) confirmUncertainDispatchOp({ store: this.store, principal: this.owners.get(run.id), run, dispatchOps: this.dispatchOps, allowPending: !this.startingRuns.has(run.id) });
    run.applyEvent(ev);
    const view = run.view();
    for (const bucket of [this.listeners.get(ev.run_id), this.globalListeners]) {
      if (!bucket) continue;
      for (const fn of [...bucket]) { try { fn(ev, view); } catch (err) { console.warn('agent run listener error', err); } }
    }
  }
  #hookDaemon(daemon) {
    if (!daemon || typeof daemon.onEvent !== 'function' || this.daemonHooked.has(daemon)) return;
    this.daemonHooked.add(daemon);
    daemon.onEvent(ev => this.#deliverEvent(ev));
  }
  #applyAttachMeta(run, attached) {
    run.startUncertain = false; run.replayPending = false; if (this.runs.get(run.id) === run && isExecutionEvidenceAttach(attached)) confirmUncertainDispatchOp({ store: this.store, principal: this.owners.get(run.id), run, dispatchOps: this.dispatchOps, allowPending: !this.startingRuns.has(run.id) });
    if (run.state === RunState.running) run.error = null;
    const terminal = resolveEffectiveAttachState(attached, TERMINAL_RUN_STATES);
    mergeAttachMetadata(run, attached, TERMINAL_RUN_STATES.has(run.state) || terminal !== null);
    if (terminal && !TERMINAL_RUN_STATES.has(run.state)) run.transition(terminal); if (TERMINAL_RUN_STATES.has(run.state) && !run.exitEventDelivered && this.runs.get(run.id) === run) { run.exitEventDelivered = true; notifySyntheticExit(this.listeners.get(run.id), this.globalListeners, run); }
  }
  #snapshotView(run, attached) { return buildAttachSnapshotView(AgentRun, run, attached, (r, a) => this.#applyAttachMeta(r, a)); }
  #buildRunFromBinding(binding, environment_id) {
    const run = new AgentRun(buildRunPropsFromBinding(binding, environment_id));
    if (binding.created_at) run.created_at = binding.created_at;
    return run;
  }
  #evictTerminalRuns(keepId = null) { let excess = this.runs.size - MAX_RETAINED_TERMINAL_RUNS; if (excess <= 0) return; for (const [rid, r] of this.runs) { if (excess <= 0) break; if (rid === keepId || !TERMINAL_RUN_STATES.has(r.state) || this.listeners.has(rid)) continue; this.runs.delete(rid); this.owners.delete(rid); excess -= 1; } }
  #publishRun(principal, run) { if (!this.runs.has(run.id)) { this.runs.set(run.id, run); this.owners.set(run.id, principal); this.#evictTerminalRuns(run.id); } return this.runs.get(run.id); }
  #rehydrateRun(run_id, environment_id, summary) {
    if (typeof summary?.env_id === 'string' && summary.env_id && summary.env_id !== environment_id) return null;
    const existing = this.runs.get(run_id);
    if (existing) return existing.environment_id === environment_id ? existing : null;
    const binding = loadVerifiedRunBinding(this.store, run_id, environment_id);
    return binding ? this.#publishRun(binding.principal_id, this.#buildRunFromBinding(binding, environment_id)) : null;
  }
  #consumeAttached(run, attached) {
    run.resetContiguousBaseline(attached);
    for (const ev of sortEventsBySeq(attached?.events)) this.#deliverEvent(ev?.run_id ? ev : { ...ev, run_id: run.id });
    this.#applyAttachMeta(run, attached);
  }
  async #attachAndConsume(daemon, run, fromSeq) {
    if (typeof daemon.attachAndReplay === 'function') return daemon.attachAndReplay(run.id, fromSeq, {
      onAttached: (a, ord) => run.resetContiguousBaseline(a, ord?.length ? ord : a?.events),
      onFlushed: a => this.#applyAttachMeta(run, a),
    });
    const att = await daemon.attachAgent(run.id, fromSeq);
    this.#consumeAttached(run, att);
    return att;
  }
  #markRunNotFound(run) {
    run.startUncertain = false; run.replayPending = false;
    if (!TERMINAL_RUN_STATES.has(run.state)) { run.error = run.error || 'run-not-found'; run.transition(RunState.failed); } if (!run.exitEventDelivered) { run.exitEventDelivered = true; notifySyntheticExit(this.listeners.get(run.id), this.globalListeners, run); }
  }
  #isStartPending(run) {
    if (TERMINAL_RUN_STATES.has(run.state) || run.startUncertain) return false;
    if (this.startingRuns.has(run.id)) return true;
    const binding = loadVerifiedRunBinding(this.store, run.id, run.environment_id);
    const st = binding ? (loadDispatchOpStatusIndex(this.store, [binding]).get(run.id) ?? null) : null;
    return st === 'pending' || st === 'unsent';
  }
  async #probePersistedBinding(daemon, binding, environment_id, { markEvicted = true, onEvicted } = {}) {
    if (this.inFlightProbes.has(binding.run_id)) return this.inFlightProbes.get(binding.run_id);
    const probe = (async () => this.runs.has(binding.run_id) ? null : probeCandidateAttach({
      daemon, binding, candidate: this.#buildRunFromBinding(binding, environment_id),
      publishRun: (p, r) => this.#publishRun(p, r), consumeAttached: (r, a) => this.#consumeAttached(r, a),
      applyAttachMeta: (r, a) => this.#applyAttachMeta(r, a), markEvicted,
      onEvicted: onEvicted ?? (() => markRunBindingEvicted(this.store, binding.run_id)),
    }))();
    this.inFlightProbes.set(binding.run_id, probe);
    try { return await probe; } finally { if (this.inFlightProbes.get(binding.run_id) === probe) this.inFlightProbes.delete(binding.run_id); }
  }
  /** Hook a newly connected DaemonClient, rehydrate verified surviving & replay-only runs after central restart, and replay missed events (I11). */
  async reconcileEnvironment(environment_id, daemon) {
    if (!daemon) return [];
    this.#hookDaemon(daemon);
    const fromSeqByRun = new Map(), envRuns = [];
    for (const run of this.runs.values()) {
      if (run.environment_id !== environment_id) continue;
      envRuns.push(run); fromSeqByRun.set(run.id, run.contiguous_seq);
    }
    const { ensurePublished, onDiscovered } = createDiscoveryStager({
      environment_id, runs: this.runs, fromSeqByRun,
      loadBinding: id => loadVerifiedRunBinding(this.store, id, environment_id),
      buildRun: b => this.#buildRunFromBinding(b, environment_id),
      publishRun: (p, r) => this.#publishRun(p, r),
      onExistingSummary: (existing, summary) => applyExistingDiscoverySummary(existing, summary, TERMINAL_RUN_STATES),
    });
    const onAttached = (runId, att, ord) => ensurePublished(runId)?.resetContiguousBaseline(att, ord?.length ? ord : att?.events);
    const onFlushed = (runId, att) => { const r = ensurePublished(runId); if (r) this.#applyAttachMeta(r, att); };
    const rawReplayed = await daemon.attachActiveRuns(environment_id, { fromSeqByRun, onDiscovered, onAttached, onFlushed });
    const replayed = Array.isArray(rawReplayed) ? [...rawReplayed] : [];
    const attachedById = new Map(replayed.filter(a => a?.run_id).map(a => [a.run_id, a]));
    for (const att of replayed) {
      if (!att?.run_id || this.runs.has(att.run_id)) continue;
      const rehydrated = ensurePublished(att.run_id) ?? this.#rehydrateRun(att.run_id, environment_id, att.summary ?? att);
      if (rehydrated) this.#consumeAttached(rehydrated, att);
    }
    const canAttach = typeof daemon.attachAndReplay === 'function' || typeof daemon.attachAgent === 'function';
    for (const run of envRuns) {
      const found = attachedById.get(run.id);
      if (found) { if (typeof daemon.attachAndReplay !== 'function') this.#applyAttachMeta(run, found); }
      else if ((!TERMINAL_RUN_STATES.has(run.state) || run.replayPending || !run.exitEventDelivered) && canAttach && !this.startingRuns.has(run.id)) {
        try { replayed.push(await this.#attachAndConsume(daemon, run, run.contiguous_seq)); }
        catch (err) {
          if (isRunNotFoundRpcError(err)) { if (!this.#isStartPending(run)) this.#markRunNotFound(run); }
          else console.warn('agent.reconcile attach failed; keeping run reconnectable', err);
        }
      }
    }
    if (canAttach) {
      const unattached = listVerifiedRunBindingsForEnv(this.store, environment_id).filter(b => !attachedById.has(b.run_id) && !this.runs.has(b.run_id));
      if (unattached.length > 0) await reconcilePersistedBindings({
        unattached, statusByRunId: loadDispatchOpStatusIndex(this.store, unattached), replayed,
        probe: (b, opts) => this.#probePersistedBinding(daemon, b, environment_id, opts),
        markEvictedBatch: ids => markRunBindingsEvicted(this.store, ids),
      });
    }
    return replayed;
  }
  /** Fail-closed environment/daemon resolution enforcing I3 before dispatch, control, or model switch. */
  async resolveExecutionEnv(principal, environment_id, purpose = 'control') {
    const resolved = await this.resolveEnv(principal, environment_id, { purpose });
    requireThat(resolved?.daemon, 'daemon-unavailable', `host daemon is not connected for environment ${environment_id}`);
    this.#hookDaemon(resolved.daemon);
    return resolved;
  }
  pruneWorkspace(environment_id) {
    return pruneWorkspaceAgentData({ store: this.store, environment_id, runs: this.runs, owners: this.owners, listeners: this.listeners, dispatchOps: this.dispatchOps, controlOps: this.controlOps, uncertainControls: this.uncertainControls });
  }
  pruneExpiredOps(maxAgeMs) { return pruneExpiredAgentOps({ store: this.store, nowMs: this.clock(), maxAgeMs }); }
  #requireRun(principal, run_id) {
    const run = this.runs.get(run_id);
    requireThat(run !== undefined && this.owners.get(run_id) === principal, 'run-not-found');
    return run;
  }
  get(principal, run_id) { return this.#requireRun(principal, run_id).view(); }
  activeForSession(principal, session_id) {
    let latest;
    for (const [id, run] of this.runs) {
      if (this.owners.get(id) !== principal || run.session_id !== session_id || run.state !== RunState.running) continue;
      if (!latest || compareRunOrder(latest, run) < 0) latest = run;
    }
    return latest;
  }
  list(principal, { environment_id, session_id } = {}) {
    const matched = [...this.runs.entries()].filter(([id, r]) => this.owners.get(id) === principal && (!environment_id || r.environment_id === environment_id) && (!session_id || r.session_id === session_id)).map(([, r]) => r);
    return matched.sort(compareRunOrder).map(r => r.view());
  }
  async #resolvePriorDispatch(principal, op_id, prior, rawFp, notifyReg) {
    requireThat(fingerprintMatches(this.store, prior.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with prior dispatch request`);
    this.dispatchOps.set(`${principal}:${op_id}`, prior);
    if (prior.status === 'failed') { const err = new StudioError(prior.error_code || 'dispatch-failed', prior.error_message || 'prior dispatch failed'); err.run_id = prior.run_id; throw err; }
    let existing = this.runs.get(prior.run_id);
    if (!existing) {
      try {
        const resolved = await this.resolveExecutionEnv(principal, prior.environment_id, 'control');
        const binding = loadVerifiedRunBinding(this.store, prior.run_id, prior.environment_id);
        const markEvicted = prior.status !== 'pending' && prior.status !== 'unsent' && prior.status !== 'uncertain';
        if (binding) await this.#probePersistedBinding(resolved.daemon, binding, prior.environment_id, { markEvicted });
        existing = this.runs.get(prior.run_id);
      } catch (recErr) { console.warn('dispatch replay lookup failed', recErr); }
    }
    const curPrior = loadDispatchOp(this.store, principal, op_id) ?? this.dispatchOps.get(`${principal}:${op_id}`) ?? prior; this.dispatchOps.set(`${principal}:${op_id}`, curPrior);
    const ambiguousTerminal = existing && curPrior.status !== 'completed' && (existing.state === RunState.failed || existing.state === RunState.interrupted);
    if (existing && !ambiguousTerminal) { notifyReg(prior.run_id); return existing.view(); }
    const err = new StudioError('dispatch-result-unknown', curPrior.error_message || `prior dispatch ${prior.run_id} ${ambiguousTerminal ? `ended in ${existing.state} without completed receipt` : 'state unknown after restart'}`);
    err.run_id = prior.run_id; throw err;
  }

  /** Dispatch a managed Code Agent run on a host or sandbox environment (kernel action.dispatchAgentRun). */
  async dispatchAgentRun(principal, { op_id, environment_id, session_id, backend, model = '', reasoning_effort = '', prompt, argv, native_session_id, env, harness, onRunRegistered }) {
    const normBackend = validateDispatchInput({ op_id, environment_id, session_id, backend });
    const rawFp = dispatchFingerprint({ environment_id, session_id, backend: normBackend, model, reasoning_effort, prompt, argv, native_session_id, env, harness });
    const notifyReg = id => { try { onRunRegistered?.(id); } catch (cbErr) { console.warn('onRunRegistered error', cbErr); } };
    const opKey = `${principal}:${op_id}`;
    if (this.inFlightDispatches.has(opKey)) {
      const entry = this.inFlightDispatches.get(opKey);
      requireThat(entry.rawFp === rawFp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with in-flight dispatch request`);
      const existingId = this.dispatchOps.get(opKey)?.run_id;
      if (existingId) notifyReg(existingId);
      return entry.promise;
    }
    if (this.pendingUnsentCleanups.has(opKey)) { const p = this.pendingUnsentCleanups.get(opKey); deleteDispatchRegistration(this.store, principal, op_id, p.run_id, p.claim_id); this.pendingUnsentCleanups.delete(opKey); }
    flushPendingDispatchTransition({ store: this.store, principal, op_id, pendingDispatchTransitions: this.pendingDispatchTransitions });
    const dbPrior = loadDispatchOp(this.store, principal, op_id);
    const prior = hasDurableStore(this.store) ? dbPrior : (dbPrior ?? this.dispatchOps.get(opKey));
    if (!prior || prior.status === 'unsent') this.dispatchOps.delete(opKey);
    else return trackInFlightOp(this.inFlightDispatches, opKey, rawFp, this.#resolvePriorDispatch(principal, op_id, prior, rawFp, notifyReg));

    const inFlight = (async () => {
      const finishRegistration = enterPendingDispatchGate(this.pendingDispatches, environment_id);
      let resolved, run_id, run, claim;
      try {
        resolved = await this.resolveExecutionEnv(principal, environment_id, 'dispatch');
        if (model) this.checkModel(resolved.profileContent, normBackend, model);
        run_id = `run-${randomUUID()}`;
        run = new AgentRun({ id: run_id, environment_id, session_id, backend: normBackend, model, reasoning_effort, native_session_id: native_session_id ?? '' });
        claim = claimDispatchRegistration(this.store, principal, op_id, rawFp, run);
        if (claim.claimed) {
          run.dispatch_seq = claim.dispatchSeq;
          this.startingRuns.add(run_id);
          this.runs.set(run_id, run); this.owners.set(run_id, principal); this.#evictTerminalRuns(run_id);
          this.dispatchOps.set(opKey, { fp: claim.fp, claim_id: claim.claim_id, run_id, environment_id, status: 'pending' });
          notifyReg(run_id);
        }
      } finally { finishRegistration(); }
      if (!claim.claimed) return this.#resolvePriorDispatch(principal, op_id, claim.existing, rawFp, notifyReg);

      let started;
      try {
        try {
          started = await resolved.daemon.startAgent(buildStartPayload({ run_id, environment_id, backend: normBackend, resolved, argv, prompt, model, reasoning_effort, native_session_id, env, harness }));
        } catch (error) {
          const msg = error?.message ?? String(error);
          if (isUncertainPostSendError(error)) {
            if (run.executionObserved) {
              try { persistCompletedDispatchOp({ store: this.store, principal, op_id, run_id, claim_id: claim.claim_id, pendingDispatchTransitions: this.pendingDispatchTransitions }); run.dispatchOpConfirmed = true; if (this.dispatchOps.has(opKey)) this.dispatchOps.set(opKey, { ...this.dispatchOps.get(opKey), status: 'completed', error_code: null, error_message: null }); }
              catch (pErr) { safeAudit(this.store, principal, 'agent.dispatch', run_id, 'receipt_persist_failed', { environment_id, session_id, backend: normBackend, model, code: error.code }); throw pErr; }
            } else {
              run.startUncertain = true; run.error = msg; const patch = { status: 'uncertain', error_code: 'dispatch-result-unknown', error_message: msg };
              updateDispatchOp(this.store, principal, op_id, patch, claim.claim_id); if (this.dispatchOps.has(opKey)) this.dispatchOps.set(opKey, { ...this.dispatchOps.get(opKey), ...patch });
            }
            safeAudit(this.store, principal, 'agent.dispatch', run_id, run.executionObserved ? 'completed' : 'uncertain', { environment_id, session_id, backend: normBackend, model, code: error.code });
            const outErr = new StudioError('dispatch-result-unknown', msg); outErr.cause = error; outErr.run_id = run_id; throw outErr;
          }
          const { canceled, errCode, outErr } = formatDispatchFailure(error, msg, run_id);
          const targetState = canceled ? RunState.interrupted : RunState.failed;
          run.error = msg;
          if (!TERMINAL_RUN_STATES.has(run.state)) run.transition(targetState);
          if (error?.unsent === true) {
            this.runs.delete(run_id); this.owners.delete(run_id); this.dispatchOps.delete(opKey);
            compensateUnsentDispatch({ store: this.store, principal, op_id, run_id, claim_id: claim.claim_id, pendingUnsentCleanups: this.pendingUnsentCleanups });
          } else persistFailedDispatchOp({ store: this.store, principal, op_id, run_id, claim_id: claim.claim_id, error_code: errCode, error_message: msg, err: outErr, pendingDispatchTransitions: this.pendingDispatchTransitions });
          safeAudit(this.store, principal, 'agent.dispatch', run_id, run.state === RunState.interrupted ? RunState.interrupted : targetState, { environment_id, session_id, backend: normBackend, code: errCode });
          throw outErr;
        }
        applyStartedMeta(run, started);
      } finally { this.startingRuns.delete(run_id); }

      let persistErr = null;
      try {
        persistCompletedDispatchOp({ store: this.store, principal, op_id, run_id, claim_id: claim.claim_id, pendingDispatchTransitions: this.pendingDispatchTransitions });
        if (this.dispatchOps.has(opKey)) this.dispatchOps.set(opKey, { ...this.dispatchOps.get(opKey), status: 'completed' });
      } catch (err) { persistErr = err; }
      try { await this.#attachAndConsume(resolved.daemon, run, 0); }
      catch (attachErr) { console.warn('agent.dispatch initial attach failed; keeping run reconnectable', attachErr); }
      if (persistErr) { safeAudit(this.store, principal, 'agent.dispatch', run_id, 'receipt_persist_failed', { environment_id, session_id, backend: normBackend, model }); throw persistErr; }
      safeAudit(this.store, principal, 'agent.dispatch', run_id, RunState.running, { environment_id, session_id, backend: normBackend, model });
      return run.view();
    })();
    return trackInFlightOp(this.inFlightDispatches, opKey, rawFp, inFlight);
  }

  /** Real-time control of a managed AgentRun: attach, input, approve, interrupt (kernel action.controlAgentRun). */
  async controlAgentRun(principal, { op_id, run_id, command, last_seq, text, eof, approval_id, decision, reason, force }) {
    validateControlInput({ op_id, command, text, approval_id, decision }, CONTROL_COMMANDS);
    if (command === 'attach') {
      const run = this.#requireRun(principal, run_id), resolved = await this.resolveExecutionEnv(principal, run.environment_id, 'control');
      const reqFromSeq = Number.isInteger(last_seq) && last_seq >= 0 ? last_seq : run.contiguous_seq;
      const wireFromSeq = Math.min(reqFromSeq, run.contiguous_seq);
      let attached;
      try { attached = await this.#attachAndConsume(resolved.daemon, run, wireFromSeq); }
      catch (err) {
        if (isRunNotFoundRpcError(err)) {
          if (this.#isStartPending(run)) { const e = new StudioError('run-starting', 'run is still starting on host daemon'); e.cause = err; throw e; }
          this.#markRunNotFound(run);
        }
        throw err;
      }
      const reqEvents = (attached.events ?? []).filter(e => typeof e?.seq !== 'number' || e.seq > reqFromSeq);
      return { run: this.#snapshotView(run, attached), truncated: isRangeTruncated(attached, reqFromSeq, wireFromSeq), events: reqEvents };
    }

    const opKey = `${principal}:${op_id}`;
    const rawFp = controlFingerprint({ run_id, command, text, eof, approval_id, decision, reason, force });
    const fallbackExpiry = this.startedAt + this.interruptLeaseMs;
    const checkFp = (entry, label) => requireThat(fingerprintMatches(this.store, entry.fp, rawFp), 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${label} control request`);
    if (this.pendingUnsentControlCleanups.has(opKey)) { deleteControlOp(this.store, principal, op_id, this.pendingUnsentControlCleanups.get(opKey)); this.pendingUnsentControlCleanups.delete(opKey); }
    flushPendingRetryableTransition({ store: this.store, principal, op_id, pendingRetryableTransitions: this.pendingRetryableTransitions });
    if (this.controlOps.has(opKey)) { const c = this.controlOps.get(opKey); checkFp(c, 'completed'); return c.result; }
    if (this.uncertainControls.has(opKey)) { const u = this.uncertainControls.get(opKey); checkFp(u, 'uncertain'); throw u.error; }
    if (this.inFlightControls.has(opKey)) { const f = this.inFlightControls.get(opKey); requireThat(f.rawFp === rawFp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with in-flight control request`); return f.promise; }
    const liveRun = this.owners.get(run_id) === principal ? this.runs.get(run_id) : undefined;
    const persistedRes = resolveExistingControlOp({ store: this.store, principal, op_id, run_id, command, rawFp, persisted: loadControlOp(this.store, principal, op_id), liveRunView: liveRun?.view(), controlOps: this.controlOps, uncertainControls: this.uncertainControls, nowMs: this.clock(), fallbackExpiry });
    if (persistedRes) return persistedRes;
    const run = this.#requireRun(principal, run_id);
    const exec = (async () => {
      const resolved = await this.resolveExecutionEnv(principal, run.environment_id, 'control');
      const claim = claimControlOp(this.store, principal, op_id, { run_id, command, rawFp, owner_id: this.ownerId, nowMs: this.clock(), leaseMs: this.interruptLeaseMs, fallbackExpiry });
      if (!claim.claimed) {
        const res = resolveExistingControlOp({ store: this.store, principal, op_id, run_id, command, rawFp, persisted: claim.existing, liveRunView: run.view(), controlOps: this.controlOps, uncertainControls: this.uncertainControls, nowMs: this.clock(), fallbackExpiry });
        if (res) return res;
        throw new StudioError('control-result-unknown', `op_id ${op_id} claim held by another coordinator`);
      }
      const storedFp = claim.fp;
      const stopLease = startLeaseTimer(this.interruptLeaseMs, () => renewInterruptLease(this.store, principal, op_id, claim.claim_id, this.clock() + this.interruptLeaseMs));
      let result;
      try {
        try {
          if (command === 'input') {
            markControlOpSending(this.store, principal, op_id, claim.claim_id);
            const sent = await resolved.daemon.sendInput({ run_id, text, eof: eof === true });
            result = { run: run.view(), accepted: sent.accepted === true };
          } else if (command === 'approve') {
            markControlOpSending(this.store, principal, op_id, claim.claim_id);
            const ap = await resolved.daemon.approve({ run_id, approval_id, decision, ...(reason ? { reason } : {}) });
            if (run.pending_approval_id === approval_id) run.pending_approval_id = null;
            result = { run: run.view(), approval_id, decision: ap.decision, applied: ap.applied === true };
          } else {
            const canceled = await resolved.daemon.cancelAgent(run_id, force === true);
            run.startUncertain = false;
            const targetState = TERMINAL_RUN_STATES.has(canceled?.state) ? canceled.state : RunState.interrupted;
            if (!TERMINAL_RUN_STATES.has(run.state)) run.transition(targetState);
            result = { run: run.view(), state: run.state, interrupted: run.state === RunState.interrupted };
          }
        } catch (err) {
          if ((command === 'input' || command === 'approve') && isUncertainPostSendError(err)) throw recordUncertainControlError({ store: this.store, principal, op_id, run_id, command, fp: storedFp, claim_id: claim.claim_id, err, uncertainControls: this.uncertainControls });
          if (command === 'interrupt' && (isUncertainPostSendError(err) || claim.everSent)) markInterruptRetryable({ store: this.store, principal, op_id, run_id, fp: storedFp, claim_id: claim.claim_id, err, pendingRetryableTransitions: this.pendingRetryableTransitions });
          else if (err?.unsent === true || !isUncertainPostSendError(err)) compensateUnsentControl({ store: this.store, principal, op_id, run_id, command, fp: storedFp, claim_id: claim.claim_id, pendingUnsentControlCleanups: this.pendingUnsentControlCleanups });
          throw err;
        }
        result = persistCompletedControlReceipt({ store: this.store, principal, op_id, run_id, command, fp: storedFp, claim_id: claim.claim_id, result, controlOps: this.controlOps, uncertainControls: this.uncertainControls });
      } finally { stopLease(); }
      safeAudit(this.store, principal, 'agent.control', run_id, command, { environment_id: run.environment_id, approval_id, decision });
      return result;
    })();
    return trackInFlightOp(this.inFlightControls, opKey, rawFp, exec);
  }
  /** Apply an intra-backend model switch on the underlying Go Host Daemon run (used by switchSessionModel). */
  async applyModelSwitch(principal, run_id, { model, reasoning_effort, expected_run_id, beforeRpc }) {
    const run = this.#requireRun(principal, run_id), resolved = await this.resolveExecutionEnv(principal, run.environment_id, 'control');
    if (expected_run_id !== undefined) {
      const activeId = this.activeForSession(principal, run.session_id)?.id ?? null;
      if (activeId !== expected_run_id) throw makeRunTargetMismatchError(run.session_id, expected_run_id, activeId);
    }
    beforeRpc?.();
    const sw = await resolved.daemon.switchModel({ run_id, model, ...(reasoning_effort ? { reasoning_effort } : {}) });
    const swSeq = applySwitchMeta(run, sw, model, reasoning_effort);
    return { run: run.view(), seq: Math.max(swSeq, run.last_seq), ...(run.unapplied_reasoning_effort ? { unapplied_reasoning_effort: run.unapplied_reasoning_effort } : {}) };
  }
}
