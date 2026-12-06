// Control-plane AgentRun runtime proxy, RunState machine, and unified dispatch/control coordinator
// (anchors kernel.yaml object.AgentRun, machine.RunState, action.dispatchAgentRun, action.controlAgentRun).
import { randomUUID } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import {
  applyEventModelFields, applyStartedMeta, applySwitchMeta, buildStartPayload, compareRunOrder,
  controlFingerprint, copyRunSnapshotFields, deleteControlOp, deleteDispatchRegistration,
  dispatchFingerprint, enterPendingDispatchGate, isRangeTruncated, isRunNotFoundRpcError,
  isUncertainPostSendError, listVerifiedRunBindingsForEnv, loadDispatchOp, loadVerifiedRunBinding,
  markRunBindingEvicted, mergeSnapshotSummary, normalizeBackend, recordUncertainInputError,
  resolvePersistedControlOp, saveControlOp, saveDispatchRegistration, sortEventsBySeq,
  updateDispatchOp, validateControlInput, validateDispatchInput,
} from './agent-run-bindings.mjs';

/** Canonical RunState enum matching kernel.yaml machine.RunState verbatim. */
export const RunState = Object.freeze({ running: 'running', completed: 'completed', interrupted: 'interrupted', failed: 'failed' });

const TERMINAL_RUN_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const CONTROL_COMMANDS = new Set(['attach', 'input', 'approve', 'interrupt']);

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
    this.startUncertain = false; this.pending_approval_id = null;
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
    const data = ev?.data ?? {};
    const evSeq = typeof ev?.seq === 'number' ? ev.seq : 0;
    if (ev?.kind === 'started' || ev?.kind === 'model_switched') {
      applyEventModelFields(this, ev.kind, data, evSeq);
    } else if (ev?.kind === 'native_session' && typeof data.session_id === 'string' && data.session_id) {
      if (evSeq === 0 || evSeq >= this.native_session_seq) { this.native_session_id = data.session_id; if (evSeq > this.native_session_seq) this.native_session_seq = evSeq; }
    } else if (ev?.kind === 'approval_request' && typeof data.approval_id === 'string' && data.approval_id) {
      if (evSeq === 0 || evSeq >= this.approval_seq) { this.pending_approval_id = data.approval_id; if (evSeq > this.approval_seq) this.approval_seq = evSeq; }
    } else if (ev?.kind === 'approval_resolved') {
      if (evSeq === 0 || evSeq >= this.approval_seq) {
        if (!this.pending_approval_id || data.approval_id === this.pending_approval_id) this.pending_approval_id = null;
        if (evSeq > this.approval_seq) this.approval_seq = evSeq;
      }
    } else if (ev?.kind === 'exited') {
      this.exit_code = typeof data.exit_code === 'number' ? data.exit_code : null;
      if (typeof data.error === 'string' && data.error) this.error = data.error;
      if (evSeq > this.approval_seq) this.approval_seq = evSeq;
      const target = data.state === RunState.interrupted ? RunState.interrupted : this.exit_code === 0 ? RunState.completed : RunState.failed;
      if (!TERMINAL_RUN_STATES.has(this.state)) this.transition(target);
    }
    this.updated_at = new Date().toISOString();
  }

  view() {
    return {
      run_id: this.id, environment_id: this.environment_id, session_id: this.session_id, backend: this.backend,
      model: this.model, reasoning_effort: this.reasoning_effort || undefined,
      ...(this.unapplied_reasoning_effort ? { unapplied_reasoning_effort: this.unapplied_reasoning_effort } : {}),
      ...(this.startUncertain ? { start_uncertain: true } : {}),
      native_session_id: this.native_session_id || undefined, state: this.state, last_seq: this.last_seq,
      pending_approval_id: this.pending_approval_id, exit_code: this.exit_code, error: this.error,
      created_at: this.created_at, updated_at: this.updated_at,
    };
  }
}

/** Coordinates Layer 1 direct-session remote runs & Layer 2 orchestrator multi-sandbox dispatches over Go Host Daemon RPC. */
export class AgentRunCoordinator {
  constructor({ store, resolveEnv, checkModel = () => {} }) {
    this.store = store; this.resolveEnv = resolveEnv; this.checkModel = checkModel;
    this.runs = new Map(); this.owners = new Map();
    this.dispatchOps = new Map(); this.inFlightDispatches = new Map();
    this.controlOps = new Map(); this.inFlightControls = new Map(); this.uncertainControls = new Map();
    this.listeners = new Map(); this.daemonHooked = new WeakSet(); this.pendingDispatches = new Map();
  }

  async drainPendingDispatches(environment_id) {
    while (this.pendingDispatches.get(environment_id)?.size) await Promise.allSettled([...this.pendingDispatches.get(environment_id)]);
  }
  subscribe(run_id, listener) {
    if (!this.listeners.has(run_id)) this.listeners.set(run_id, new Set());
    this.listeners.get(run_id).add(listener);
    return () => { const s = this.listeners.get(run_id); if (s) { s.delete(listener); if (s.size === 0) this.listeners.delete(run_id); } };
  }
  #deliverEvent(ev) {
    const run = this.runs.get(ev?.run_id);
    if (!run || !run.markSeen(ev?.seq)) return;
    if (run.startUncertain) { run.startUncertain = false; run.error = null; }
    run.applyEvent(ev);
    const subs = this.listeners.get(ev.run_id);
    if (!subs) return;
    for (const fn of subs) { try { fn(ev, run.view()); } catch (err) { console.warn('agent run listener error', err); } }
  }
  #hookDaemon(daemon) {
    if (!daemon || typeof daemon.onEvent !== 'function' || this.daemonHooked.has(daemon)) return;
    this.daemonHooked.add(daemon);
    daemon.onEvent(ev => this.#deliverEvent(ev));
  }

  #applyAttachMeta(run, attached) {
    run.startUncertain = false;
    if (run.state === RunState.running) run.error = null;
    const trunc = attached?.truncated === true;
    mergeSnapshotSummary(run, attached?.summary, trunc);
    mergeSnapshotSummary(run, attached, trunc);
    const snapSeq = typeof attached?.last_seq === 'number' ? attached.last_seq : 0;
    const snapApproval = typeof attached?.pending_approval_id === 'string' && attached.pending_approval_id ? attached.pending_approval_id : null;
    const authoritative = snapSeq > 0 ? (snapSeq > run.approval_seq || (snapSeq === run.approval_seq && snapApproval !== null)) : (run.approval_seq === 0 && snapApproval !== null);
    if (!TERMINAL_RUN_STATES.has(run.state) && authoritative) {
      run.pending_approval_id = snapApproval;
      if (snapSeq > run.approval_seq) run.approval_seq = snapSeq;
    }
    if (TERMINAL_RUN_STATES.has(attached?.state) && !TERMINAL_RUN_STATES.has(run.state)) run.transition(attached.state);
  }
  #snapshotView(run, attached) {
    const snap = new AgentRun({
      id: run.id, environment_id: run.environment_id, session_id: run.session_id, backend: run.backend,
      model: run.model, reasoning_effort: run.reasoning_effort,
      unapplied_reasoning_effort: run.unapplied_reasoning_effort, native_session_id: run.native_session_id, dispatch_seq: run.dispatch_seq,
    });
    if (run.state !== RunState.running) snap.transition(run.state);
    copyRunSnapshotFields(run, snap);
    for (const ev of sortEventsBySeq(attached?.events)) snap.applyEvent(ev);
    this.#applyAttachMeta(snap, attached);
    if (typeof attached?.last_seq === 'number' && attached.last_seq > snap.last_seq) snap.last_seq = attached.last_seq;
    return snap.view();
  }
  #rehydrateRun(run_id, environment_id, summary) {
    if (typeof summary?.env_id === 'string' && summary.env_id && summary.env_id !== environment_id) return null;
    const existing = this.runs.get(run_id);
    if (existing) return existing.environment_id === environment_id ? existing : null;
    const binding = loadVerifiedRunBinding(this.store, run_id, environment_id);
    if (!binding) return null;
    const run = new AgentRun({
      id: run_id, environment_id, session_id: binding.session_id, backend: binding.backend,
      model: binding.model ?? '', reasoning_effort: binding.reasoning_effort ?? '',
      native_session_id: binding.native_session_id ?? '', dispatch_seq: binding.dispatch_seq ?? 0,
    });
    if (binding.created_at) run.created_at = binding.created_at;
    this.runs.set(run_id, run); this.owners.set(run_id, binding.principal_id);
    return run;
  }

  #consumeAttached(run, attached) {
    run.resetContiguousBaseline(attached);
    for (const ev of sortEventsBySeq(attached?.events)) this.#deliverEvent(ev?.run_id ? ev : { ...ev, run_id: run.id });
    this.#applyAttachMeta(run, attached);
  }
  async #attachAndConsume(daemon, run, fromSeq) {
    if (typeof daemon.attachAndReplay === 'function') {
      return daemon.attachAndReplay(run.id, fromSeq, {
        onAttached: (a, ord) => run.resetContiguousBaseline(a, ord?.length ? ord : a?.events),
        onFlushed: a => this.#applyAttachMeta(run, a),
      });
    }
    const att = await daemon.attachAgent(run.id, fromSeq);
    this.#consumeAttached(run, att);
    return att;
  }
  #markRunNotFound(run) {
    run.startUncertain = false; run.error = run.error || 'run-not-found';
    if (!TERMINAL_RUN_STATES.has(run.state)) run.transition(RunState.failed);
  }
  async #probePersistedBinding(daemon, binding, environment_id) {
    const run = this.#rehydrateRun(binding.run_id, environment_id, null);
    if (!run) return null;
    try { return await this.#attachAndConsume(daemon, run, 0); }
    catch (err) {
      this.runs.delete(binding.run_id); this.owners.delete(binding.run_id);
      if (isRunNotFoundRpcError(err)) markRunBindingEvicted(this.store, binding.run_id);
      else console.warn('agent.reconcile persisted binding attach failed; keeping retryable', err);
      return null;
    }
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
    const onDiscovered = summary => {
      const r = summary?.run_id ? this.#rehydrateRun(summary.run_id, environment_id, summary) : null;
      if (!r) return false;
      if (!fromSeqByRun.has(r.id)) fromSeqByRun.set(r.id, r.contiguous_seq);
      return true;
    };
    const onAttached = (runId, att, ord) => this.runs.get(runId)?.resetContiguousBaseline(att, ord?.length ? ord : att?.events);
    const onFlushed = (runId, att) => { const r = this.runs.get(runId); if (r) this.#applyAttachMeta(r, att); };
    const rawReplayed = await daemon.attachActiveRuns(environment_id, { fromSeqByRun, onDiscovered, onAttached, onFlushed });
    const replayed = Array.isArray(rawReplayed) ? [...rawReplayed] : [];
    const attachedById = new Map(replayed.filter(a => a?.run_id).map(a => [a.run_id, a]));
    for (const att of replayed) {
      if (!att?.run_id || this.runs.has(att.run_id)) continue;
      const rehydrated = this.#rehydrateRun(att.run_id, environment_id, att.summary ?? att);
      if (rehydrated) this.#consumeAttached(rehydrated, att);
    }
    const canAttach = typeof daemon.attachAndReplay === 'function' || typeof daemon.attachAgent === 'function';
    for (const run of envRuns) {
      const found = attachedById.get(run.id);
      if (found) {
        if (typeof daemon.attachAndReplay !== 'function') this.#applyAttachMeta(run, found);
      } else if (!TERMINAL_RUN_STATES.has(run.state) && canAttach) {
        try { replayed.push(await this.#attachAndConsume(daemon, run, run.contiguous_seq)); }
        catch (err) {
          if (isRunNotFoundRpcError(err)) this.#markRunNotFound(run);
          else console.warn('agent.reconcile attach failed; keeping run reconnectable', err);
        }
      }
    }
    if (canAttach) {
      for (const binding of listVerifiedRunBindingsForEnv(this.store, environment_id)) {
        if (attachedById.has(binding.run_id) || this.runs.has(binding.run_id)) continue;
        const recovered = await this.#probePersistedBinding(daemon, binding, environment_id);
        if (recovered) replayed.push(recovered);
      }
    }
    return replayed;
  }

  async #resolveDaemon(principal, environment_id) {
    const resolved = await this.resolveEnv(principal, environment_id);
    requireThat(resolved?.daemon, 'daemon-unavailable', `host daemon is not connected for environment ${environment_id}`);
    this.#hookDaemon(resolved.daemon);
    return resolved;
  }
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
    const matched = [];
    for (const [id, run] of this.runs) {
      if (this.owners.get(id) !== principal || (environment_id && run.environment_id !== environment_id) || (session_id && run.session_id !== session_id)) continue;
      matched.push(run);
    }
    return matched.sort(compareRunOrder).map(r => r.view());
  }

  /** Dispatch a managed Code Agent run on a host or sandbox environment (kernel action.dispatchAgentRun). */
  async dispatchAgentRun(principal, {
    op_id, environment_id, session_id, backend, model = '', reasoning_effort = '',
    prompt, argv, native_session_id, env, onRunRegistered,
  }) {
    const normBackend = validateDispatchInput({ op_id, environment_id, session_id, backend });
    const fp = dispatchFingerprint({ environment_id, session_id, backend: normBackend, model, reasoning_effort, prompt, argv, native_session_id, env });
    const notifyReg = id => { try { onRunRegistered?.(id); } catch (cbErr) { console.warn('onRunRegistered error', cbErr); } };
    const opKey = `${principal}:${op_id}`;
    if (this.inFlightDispatches.has(opKey)) {
      const entry = this.inFlightDispatches.get(opKey);
      requireThat(entry.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with in-flight dispatch request`);
      const existingId = this.dispatchOps.get(opKey)?.run_id;
      if (existingId) notifyReg(existingId);
      return entry.promise;
    }
    const prior = this.dispatchOps.get(opKey) ?? loadDispatchOp(this.store, principal, op_id);
    if (prior) {
      requireThat(prior.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with prior dispatch request`);
      this.dispatchOps.set(opKey, prior);
      let existing = this.runs.get(prior.run_id);
      if (!existing) {
        try {
          const resolved = await this.#resolveDaemon(principal, prior.environment_id);
          const binding = loadVerifiedRunBinding(this.store, prior.run_id, prior.environment_id);
          if (binding) await this.#probePersistedBinding(resolved.daemon, binding, prior.environment_id);
          existing = this.runs.get(prior.run_id);
        } catch (recErr) { console.warn('dispatch replay lookup failed', recErr); }
      }
      if (existing) { notifyReg(prior.run_id); return existing.view(); }
      if (prior.status === 'failed') throw new StudioError(prior.error_code || 'dispatch-failed', prior.error_message || 'prior dispatch failed');
      const err = new StudioError('dispatch-result-unknown', prior.error_message || `prior dispatch ${prior.run_id} state unknown after restart`);
      err.run_id = prior.run_id;
      throw err;
    }

    const inFlight = (async () => {
      const finishRegistration = enterPendingDispatchGate(this.pendingDispatches, environment_id);
      let resolved, run_id, run;
      try {
        resolved = await this.resolveEnv(principal, environment_id);
        requireThat(resolved?.daemon, 'daemon-unavailable', `host daemon is not connected for environment ${environment_id}`);
        if (model) this.checkModel(resolved.profileContent, normBackend, model);
        this.#hookDaemon(resolved.daemon);
        run_id = `run-${randomUUID()}`;
        run = new AgentRun({ id: run_id, environment_id, session_id, backend: normBackend, model, reasoning_effort, native_session_id: native_session_id ?? '' });
        // Persist run binding + pending dispatch op atomically BEFORE publishing any in-memory state.
        run.dispatch_seq = saveDispatchRegistration(this.store, principal, op_id, fp, run);
        this.runs.set(run_id, run); this.owners.set(run_id, principal);
        this.dispatchOps.set(opKey, { fp, run_id, environment_id, status: 'pending' });
        notifyReg(run_id);
      } finally { finishRegistration(); }

      let started;
      try {
        started = await resolved.daemon.startAgent(buildStartPayload({
          run_id, environment_id, backend: normBackend, resolved, argv, prompt, model, reasoning_effort, native_session_id, env,
        }));
      } catch (error) {
        const msg = error?.message ?? String(error);
        if (isUncertainPostSendError(error)) {
          run.startUncertain = true; run.error = msg;
          updateDispatchOp(this.store, principal, op_id, { status: 'uncertain', error_code: 'dispatch-result-unknown', error_message: msg });
          this.store.audit(principal, 'agent.dispatch', run_id, 'uncertain', { environment_id, session_id, backend: normBackend, model, code: error.code });
          const outErr = new StudioError('dispatch-result-unknown', msg); outErr.cause = error; outErr.run_id = run_id;
          throw outErr;
        }
        if (error?.unsent === true) { this.dispatchOps.delete(opKey); deleteDispatchRegistration(this.store, principal, op_id, run_id); }
        const canceled = error?.code === 'run-canceled-during-startup' || msg.includes('run-canceled-during-startup');
        const targetState = canceled ? RunState.interrupted : RunState.failed;
        const errCode = canceled ? 'run-canceled-during-startup' : (error?.code ?? 'dispatch-failed');
        if (error?.unsent !== true) updateDispatchOp(this.store, principal, op_id, { status: 'failed', error_code: errCode, error_message: msg });
        run.error = msg;
        if (!TERMINAL_RUN_STATES.has(run.state)) run.transition(targetState);
        this.store.audit(principal, 'agent.dispatch', run_id, run.state === RunState.interrupted ? RunState.interrupted : targetState, { environment_id, session_id, backend: normBackend, code: errCode });
        const outErr = canceled ? new StudioError('run-canceled-during-startup', msg) : (error instanceof StudioError ? error : new StudioError(errCode, msg));
        if (canceled && error instanceof Error) outErr.cause = error;
        throw outErr;
      }

      applyStartedMeta(run, started);
      updateDispatchOp(this.store, principal, op_id, { status: 'completed' });
      try { await this.#attachAndConsume(resolved.daemon, run, 0); }
      catch (attachErr) { console.warn('agent.dispatch initial attach failed; keeping run reconnectable', attachErr); }
      this.store.audit(principal, 'agent.dispatch', run_id, RunState.running, { environment_id, session_id, backend: normBackend, model });
      return run.view();
    })();
    this.inFlightDispatches.set(opKey, { fp, promise: inFlight });
    try { return await inFlight; } finally { if (this.inFlightDispatches.get(opKey)?.promise === inFlight) this.inFlightDispatches.delete(opKey); }
  }

  /** Real-time control of a managed AgentRun: attach, input, approve, interrupt (kernel action.controlAgentRun). */
  async controlAgentRun(principal, { op_id, run_id, command, last_seq, text, eof, approval_id, decision, reason, force }) {
    validateControlInput({ op_id, command, text, approval_id, decision }, CONTROL_COMMANDS);
    const run = this.#requireRun(principal, run_id);
    if (command === 'attach') {
      const resolved = await this.#resolveDaemon(principal, run.environment_id);
      const reqFromSeq = Number.isInteger(last_seq) && last_seq >= 0 ? last_seq : run.contiguous_seq;
      const wireFromSeq = Math.min(reqFromSeq, run.contiguous_seq);
      let attached;
      try { attached = await this.#attachAndConsume(resolved.daemon, run, wireFromSeq); }
      catch (err) { if (isRunNotFoundRpcError(err)) this.#markRunNotFound(run); throw err; }
      const reqEvents = (attached.events ?? []).filter(e => typeof e?.seq !== 'number' || e.seq > reqFromSeq);
      return { run: this.#snapshotView(run, attached), truncated: isRangeTruncated(attached, reqFromSeq, wireFromSeq), events: reqEvents };
    }
    const opKey = `${principal}:${op_id}`;
    const fp = controlFingerprint({ run_id, command, text, eof, approval_id, decision, reason, force });
    const checkFp = (entry, label) => requireThat(entry.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${label} control request`);
    if (this.controlOps.has(opKey)) { const c = this.controlOps.get(opKey); checkFp(c, 'completed'); return c.result; }
    if (this.uncertainControls.has(opKey)) { const u = this.uncertainControls.get(opKey); checkFp(u, 'uncertain'); throw u.error; }
    if (this.inFlightControls.has(opKey)) { const f = this.inFlightControls.get(opKey); checkFp(f, 'in-flight'); return f.promise; }
    const persistedRes = resolvePersistedControlOp({
      store: this.store, principal, op_id, run_id, command, fp, runView: run.view(),
      controlOps: this.controlOps, uncertainControls: this.uncertainControls,
    });
    if (persistedRes) return persistedRes;

    const exec = (async () => {
      const resolved = await this.#resolveDaemon(principal, run.environment_id);
      saveControlOp(this.store, principal, op_id, { op_id, principal_id: principal, run_id, command, fp, status: 'pending' });
      let result;
      try {
        if (command === 'input') {
          const sent = await resolved.daemon.sendInput({ run_id, text, eof: eof === true });
          result = { run: run.view(), accepted: sent.accepted === true };
        } else if (command === 'approve') {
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
        if (command === 'input' && isUncertainPostSendError(err)) {
          throw recordUncertainInputError({ store: this.store, principal, op_id, run_id, fp, err, uncertainControls: this.uncertainControls });
        }
        if (err?.unsent === true || !isUncertainPostSendError(err)) deleteControlOp(this.store, principal, op_id);
        throw err;
      }
      this.controlOps.set(opKey, { fp, result });
      try { saveControlOp(this.store, principal, op_id, { op_id, principal_id: principal, run_id, command, fp, status: 'completed', result }); }
      catch (pErr) { console.warn('saveControlOp completed failed', pErr); }
      this.store.audit(principal, 'agent.control', run_id, command, { environment_id: run.environment_id, approval_id, decision });
      return result;
    })();
    this.inFlightControls.set(opKey, { fp, promise: exec });
    try { return await exec; } finally { if (this.inFlightControls.get(opKey)?.promise === exec) this.inFlightControls.delete(opKey); }
  }
  /** Apply an intra-backend model switch on the underlying Go Host Daemon run (used by switchSessionModel). */
  async applyModelSwitch(principal, run_id, { model, reasoning_effort }) {
    const run = this.#requireRun(principal, run_id);
    const resolved = await this.#resolveDaemon(principal, run.environment_id);
    const sw = await resolved.daemon.switchModel({ run_id, model, ...(reasoning_effort ? { reasoning_effort } : {}) });
    const swSeq = applySwitchMeta(run, sw, model, reasoning_effort);
    return { run: run.view(), seq: Math.max(swSeq, run.last_seq), ...(run.unapplied_reasoning_effort ? { unapplied_reasoning_effort: run.unapplied_reasoning_effort } : {}) };
  }
}
