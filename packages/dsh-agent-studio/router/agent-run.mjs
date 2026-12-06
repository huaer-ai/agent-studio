// Control-plane AgentRun runtime proxy, RunState machine, and unified dispatch/control coordinator
// (anchors kernel.yaml object.AgentRun, machine.RunState, action.dispatchAgentRun, action.controlAgentRun).
import { randomUUID } from 'node:crypto';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';

/** Canonical RunState enum matching kernel.yaml machine.RunState verbatim. */
export const RunState = Object.freeze({ running: 'running', completed: 'completed', interrupted: 'interrupted', failed: 'failed' });

const TERMINAL_RUN_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const VALID_BACKENDS = new Set(Object.values(AgentBackend));
const CONTROL_COMMANDS = new Set(['attach', 'input', 'approve', 'interrupt']);
const UNCERTAIN_START_CODES = new Set(['daemon-disconnected', 'daemon-timeout', 'daemon-closed', 'daemon-unreachable', 'cancelled']);

const normalizeBackend = value => value === 'claude' ? AgentBackend.claudeCode : value;
const isRunNotFoundRpcError = err => err?.code === 'daemon-rpc-error' && String(err?.message ?? '').includes('run-not-found');
const isUncertainPostSendError = err => UNCERTAIN_START_CODES.has(err?.code) && err?.unsent !== true;
const sortEventsBySeq = events => [...(events ?? [])].sort((a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0));
const controlFingerprint = ({ run_id, command, text, eof, approval_id, decision, reason, force }) => JSON.stringify({
  run_id, command, ...(command === 'input' ? { text, eof: eof === true } : {}),
  ...(command === 'approve' ? { approval_id, decision, reason: reason ?? '' } : {}),
  ...(command === 'interrupt' ? { force: force === true } : {}),
});
const dispatchFingerprint = ({ environment_id, session_id, backend, model, reasoning_effort, prompt, argv, native_session_id, env }) => JSON.stringify({
  environment_id, session_id, backend, model, reasoning_effort, prompt: prompt ?? '', argv: argv ?? null,
  native_session_id: native_session_id ?? '', env: env ? Object.entries(env).sort(([a], [b]) => a.localeCompare(b)) : null,
});

/** Control-plane representation of one Go Host Daemon supervised AgentRun (I11). */
export class AgentRun {
  constructor({ id, environment_id, session_id, backend, model = '', reasoning_effort = '', unapplied_reasoning_effort = '', native_session_id = '' }) {
    this.id = id; this.environment_id = environment_id; this.session_id = session_id;
    this.backend = normalizeBackend(backend);
    this.model = model; this.reasoning_effort = reasoning_effort;
    this.unapplied_reasoning_effort = unapplied_reasoning_effort; this.native_session_id = native_session_id;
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
    const newerModel = evSeq > 0 ? evSeq >= this.model_seq : this.model_seq === 0;
    if (ev?.kind === 'started') {
      if (newerModel) {
        if (typeof data.model === 'string' && data.model) this.model = data.model;
        if (typeof data.reasoning_effort === 'string') this.reasoning_effort = data.reasoning_effort;
        else if (typeof data.unapplied_reasoning_effort === 'string' && data.unapplied_reasoning_effort) this.reasoning_effort = '';
        if (typeof data.unapplied_reasoning_effort === 'string') this.unapplied_reasoning_effort = data.unapplied_reasoning_effort;
        if (evSeq > this.model_seq) this.model_seq = evSeq;
      }
    } else if (ev?.kind === 'native_session' && typeof data.session_id === 'string' && data.session_id) {
      if (evSeq === 0 || evSeq >= this.native_session_seq) { this.native_session_id = data.session_id; if (evSeq > this.native_session_seq) this.native_session_seq = evSeq; }
    } else if (ev?.kind === 'approval_request' && typeof data.approval_id === 'string' && data.approval_id) {
      if (evSeq === 0 || evSeq >= this.approval_seq) { this.pending_approval_id = data.approval_id; if (evSeq > this.approval_seq) this.approval_seq = evSeq; }
    } else if (ev?.kind === 'approval_resolved') {
      if (evSeq === 0 || evSeq >= this.approval_seq) {
        if (!this.pending_approval_id || data.approval_id === this.pending_approval_id) this.pending_approval_id = null;
        if (evSeq > this.approval_seq) this.approval_seq = evSeq;
      }
    } else if (ev?.kind === 'model_switched' && typeof data.model === 'string' && data.model) {
      if (newerModel) {
        this.model = data.model;
        if (typeof data.reasoning_effort === 'string') this.reasoning_effort = data.reasoning_effort;
        this.unapplied_reasoning_effort = typeof data.unapplied_reasoning_effort === 'string' ? data.unapplied_reasoning_effort : '';
        if (evSeq > this.model_seq) this.model_seq = evSeq;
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

  /** Wait for any in-flight dispatchAgentRun on this environment to finish registering in this.runs or fail (F5). */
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

  #mergeSnapshotSummary(run, snap, isTruncated = false) {
    if (!snap || typeof snap !== 'object') return;
    const snapSeq = typeof snap.last_seq === 'number' ? snap.last_seq : 0;
    if (typeof snap.native_session_id === 'string' && snap.native_session_id && (snapSeq > 0 ? snapSeq > run.native_session_seq : run.native_session_seq === 0)) {
      run.native_session_id = snap.native_session_id;
      if (snapSeq > run.native_session_seq) run.native_session_seq = snapSeq;
    }
    if (isTruncated && typeof snap.model === 'string' && snap.model && (snapSeq > 0 ? snapSeq > run.model_seq : run.model_seq === 0)) {
      run.model = snap.model;
      run.reasoning_effort = typeof snap.reasoning_effort === 'string' ? snap.reasoning_effort : '';
      run.unapplied_reasoning_effort = typeof snap.unapplied_reasoning_effort === 'string' ? snap.unapplied_reasoning_effort : '';
      if (snapSeq > run.model_seq) run.model_seq = snapSeq;
    }
    if (typeof snap.exit_code === 'number' && run.exit_code === null) run.exit_code = snap.exit_code;
    if (typeof snap.error === 'string' && snap.error && !run.error) run.error = snap.error;
  }
  #applyAttachMeta(run, attached) {
    run.startUncertain = false;
    if (run.state === RunState.running) run.error = null;
    const trunc = attached?.truncated === true;
    this.#mergeSnapshotSummary(run, attached?.summary, trunc);
    this.#mergeSnapshotSummary(run, attached, trunc);
    const snapSeq = typeof attached?.last_seq === 'number' ? attached.last_seq : 0;
    const snapApproval = typeof attached?.pending_approval_id === 'string' && attached.pending_approval_id ? attached.pending_approval_id : null;
    const authoritative = snapSeq > 0 ? (snapSeq > run.approval_seq || (snapSeq === run.approval_seq && snapApproval !== null)) : (run.approval_seq === 0 && snapApproval !== null);
    if (!TERMINAL_RUN_STATES.has(run.state) && authoritative) {
      run.pending_approval_id = snapApproval;
      if (snapSeq > run.approval_seq) run.approval_seq = snapSeq;
    }
    if (TERMINAL_RUN_STATES.has(attached?.state) && !TERMINAL_RUN_STATES.has(run.state)) run.transition(attached.state);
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

  /** Hook a newly connected DaemonClient and replay missed events / reconcile uncertain starts for an environment (I11). */
  async reconcileEnvironment(environment_id, daemon) {
    if (!daemon) return [];
    this.#hookDaemon(daemon);
    const fromSeqByRun = new Map(), envRuns = [];
    for (const run of this.runs.values()) {
      if (run.environment_id !== environment_id) continue;
      envRuns.push(run); fromSeqByRun.set(run.id, run.contiguous_seq);
    }
    const onAttached = (runId, att, ord) => this.runs.get(runId)?.resetContiguousBaseline(att, ord?.length ? ord : att?.events);
    const onFlushed = (runId, att) => { const r = this.runs.get(runId); if (r) this.#applyAttachMeta(r, att); };
    const rawReplayed = await daemon.attachActiveRuns(environment_id, { fromSeqByRun, onAttached, onFlushed });
    const replayed = Array.isArray(rawReplayed) ? [...rawReplayed] : [];
    const attachedById = new Map(replayed.filter(a => a?.run_id).map(a => [a.run_id, a]));
    for (const run of envRuns) {
      const found = attachedById.get(run.id);
      if (found) {
        if (typeof daemon.attachAndReplay !== 'function') this.#applyAttachMeta(run, found);
      } else if (!TERMINAL_RUN_STATES.has(run.state) && (typeof daemon.attachAndReplay === 'function' || typeof daemon.attachAgent === 'function')) {
        try { replayed.push(await this.#attachAndConsume(daemon, run, run.contiguous_seq)); }
        catch (err) {
          if (isRunNotFoundRpcError(err)) this.#markRunNotFound(run);
          else console.warn('agent.reconcile attach failed; keeping run reconnectable', err);
        }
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
    for (const [id, run] of this.runs) if (this.owners.get(id) === principal && run.session_id === session_id && run.state === RunState.running) latest = run;
    return latest;
  }
  list(principal, { environment_id, session_id } = {}) {
    const out = [];
    for (const [id, run] of this.runs) {
      if (this.owners.get(id) !== principal || (environment_id && run.environment_id !== environment_id) || (session_id && run.session_id !== session_id)) continue;
      out.push(run.view());
    }
    return out;
  }

  /** Dispatch a managed Code Agent run on a host or sandbox environment (kernel action.dispatchAgentRun). */
  async dispatchAgentRun(principal, {
    op_id, environment_id, session_id, backend, model = '', reasoning_effort = '',
    prompt, argv, native_session_id, env, onRunRegistered,
  }) {
    requireThat(typeof op_id === 'string' && op_id.length > 0 && op_id.length <= 200, 'invalid-input', 'op_id is required');
    const normBackend = normalizeBackend(backend);
    requireThat(VALID_BACKENDS.has(normBackend), 'invalid-backend', `unsupported backend: ${String(backend)}`);
    requireThat(typeof environment_id === 'string' && environment_id.length > 0, 'invalid-input', 'environment_id is required');
    requireThat(typeof session_id === 'string' && session_id.length > 0, 'invalid-input', 'session_id is required');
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
    if (this.dispatchOps.has(opKey)) {
      const entry = this.dispatchOps.get(opKey);
      requireThat(entry.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with prior dispatch request`);
      const existing = this.runs.get(entry.run_id);
      if (existing) { notifyReg(entry.run_id); return existing.view(); }
    }

    const inFlight = (async () => {
      let releaseDispatch;
      const dispatchGate = new Promise(resolve => { releaseDispatch = resolve; });
      const envPending = this.pendingDispatches.get(environment_id) ?? new Set();
      this.pendingDispatches.set(environment_id, envPending);
      envPending.add(dispatchGate);
      const finishRegistration = () => {
        if (!releaseDispatch) return;
        const done = releaseDispatch; releaseDispatch = null;
        envPending.delete(dispatchGate);
        if (envPending.size === 0) this.pendingDispatches.delete(environment_id);
        done();
      };
      let resolved, run_id, run;
      try {
        resolved = await this.resolveEnv(principal, environment_id);
        requireThat(resolved?.daemon, 'daemon-unavailable', `host daemon is not connected for environment ${environment_id}`);
        if (model) this.checkModel(resolved.profileContent, normBackend, model);
        this.#hookDaemon(resolved.daemon);
        run_id = `run-${randomUUID()}`;
        run = new AgentRun({ id: run_id, environment_id, session_id, backend: normBackend, model, reasoning_effort, native_session_id: native_session_id ?? '' });
        this.runs.set(run_id, run); this.owners.set(run_id, principal); this.dispatchOps.set(opKey, { fp, run_id });
        notifyReg(run_id);
      } finally { finishRegistration(); }

      let started;
      try {
        started = await resolved.daemon.startAgent({
          run_id, env_id: environment_id, backend: normBackend, workdir: resolved.workdir,
          ...(resolved.container_id ? { container_id: resolved.container_id } : {}),
          ...(argv ? { argv } : {}), ...(prompt ? { prompt } : {}),
          ...(model ? { model } : {}), ...(reasoning_effort ? { reasoning_effort } : {}),
          ...(native_session_id ? { native_session_id } : {}), ...(env ? { env } : {}),
        });
      } catch (error) {
        const msg = error?.message ?? String(error);
        if (isUncertainPostSendError(error)) {
          run.startUncertain = true; run.error = msg;
          this.store.audit(principal, 'agent.dispatch', run_id, 'uncertain', { environment_id, backend: normBackend, code: error.code });
          const outErr = new StudioError('dispatch-result-unknown', msg); outErr.cause = error; outErr.run_id = run_id;
          throw outErr;
        }
        if (error?.unsent === true) this.dispatchOps.delete(opKey);
        const canceled = error?.code === 'run-canceled-during-startup' || msg.includes('run-canceled-during-startup');
        const targetState = canceled ? RunState.interrupted : RunState.failed;
        const errCode = canceled ? 'run-canceled-during-startup' : (error?.code ?? 'dispatch-failed');
        run.error = msg;
        if (!TERMINAL_RUN_STATES.has(run.state)) run.transition(targetState);
        this.store.audit(principal, 'agent.dispatch', run_id, run.state === RunState.interrupted ? RunState.interrupted : targetState, { environment_id, backend: normBackend, code: errCode });
        const outErr = canceled ? new StudioError('run-canceled-during-startup', msg) : (error instanceof StudioError ? error : new StudioError(errCode, msg));
        if (canceled && error instanceof Error) outErr.cause = error;
        throw outErr;
      }

      if (started && typeof started === 'object') {
        const startSeq = typeof started.last_seq === 'number' ? started.last_seq : 0;
        if (startSeq > 0 ? startSeq >= run.model_seq : run.model_seq === 0) {
          if (typeof started.model === 'string' && started.model) run.model = started.model;
          if (typeof started.reasoning_effort === 'string') run.reasoning_effort = started.reasoning_effort;
          else if ((typeof started.unapplied_reasoning_effort === 'string' && started.unapplied_reasoning_effort) || typeof started.backend === 'string') run.reasoning_effort = '';
          if (typeof started.unapplied_reasoning_effort === 'string') run.unapplied_reasoning_effort = started.unapplied_reasoning_effort;
          if (startSeq > run.model_seq) run.model_seq = startSeq;
        }
        if (typeof started.native_session_id === 'string' && started.native_session_id && (startSeq > 0 ? startSeq >= run.native_session_seq : run.native_session_seq === 0)) {
          run.native_session_id = started.native_session_id;
          if (startSeq > run.native_session_seq) run.native_session_seq = startSeq;
        }
      }
      if (typeof started?.last_seq === 'number') run.last_seq = Math.max(run.last_seq, started.last_seq);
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
    requireThat(typeof op_id === 'string' && op_id.length > 0 && op_id.length <= 200, 'invalid-input', 'op_id is required');
    requireThat(CONTROL_COMMANDS.has(command), 'invalid-input', `command must be one of ${[...CONTROL_COMMANDS].join(', ')}`);
    const run = this.#requireRun(principal, run_id);

    if (command === 'attach') {
      const resolved = await this.#resolveDaemon(principal, run.environment_id);
      const reqFromSeq = Number.isInteger(last_seq) && last_seq >= 0 ? last_seq : run.contiguous_seq;
      const wireFromSeq = Math.min(reqFromSeq, run.contiguous_seq);
      let attached;
      try { attached = await this.#attachAndConsume(resolved.daemon, run, wireFromSeq); }
      catch (err) { if (isRunNotFoundRpcError(err)) this.#markRunNotFound(run); throw err; }
      const reqEvents = (attached.events ?? []).filter(e => typeof e?.seq !== 'number' || e.seq > reqFromSeq);
      return { run: run.view(), truncated: attached.truncated === true, events: reqEvents };
    }

    if (command === 'input') requireThat(typeof text === 'string', 'invalid-input', 'text is required for input');
    if (command === 'approve') {
      requireThat(typeof approval_id === 'string' && approval_id.length > 0, 'invalid-input', 'approval_id is required');
      requireThat(decision === 'allow' || decision === 'deny', 'invalid-input', 'decision must be allow or deny');
    }

    const opKey = `${principal}:${op_id}`;
    const fp = controlFingerprint({ run_id, command, text, eof, approval_id, decision, reason, force });
    const checkFp = (entry, label) => requireThat(entry.fp === fp, 'idempotency-key-conflict', `op_id ${op_id} conflicts with ${label} control request`);
    if (this.controlOps.has(opKey)) { const c = this.controlOps.get(opKey); checkFp(c, 'completed'); return c.result; }
    if (this.uncertainControls.has(opKey)) { const u = this.uncertainControls.get(opKey); checkFp(u, 'uncertain'); throw u.error; }
    if (this.inFlightControls.has(opKey)) { const f = this.inFlightControls.get(opKey); checkFp(f, 'in-flight'); return f.promise; }
    const exec = (async () => {
      const resolved = await this.#resolveDaemon(principal, run.environment_id);
      let result;
      if (command === 'input') {
        let sent;
        try { sent = await resolved.daemon.sendInput({ run_id, text, eof: eof === true }); }
        catch (err) {
          if (isUncertainPostSendError(err)) {
            const outErr = new StudioError('control-result-unknown', err?.message ?? String(err));
            outErr.cause = err; outErr.run_id = run_id; this.uncertainControls.set(opKey, { fp, error: outErr });
            throw outErr;
          }
          throw err;
        }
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
      this.controlOps.set(opKey, { fp, result });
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
    const swSeq = typeof sw?.seq === 'number' ? sw.seq : 0;
    if (swSeq > 0 ? swSeq >= run.model_seq : run.model_seq === 0) {
      run.model = typeof sw?.model === 'string' && sw.model ? sw.model : model;
      if (typeof sw?.reasoning_effort === 'string') run.reasoning_effort = sw.reasoning_effort;
      else if (typeof sw?.unapplied_reasoning_effort === 'string' && sw.unapplied_reasoning_effort) {
        // Backend confirmed model only; keep prior applied reasoning_effort unchanged.
      } else if (typeof sw?.backend === 'string') run.reasoning_effort = '';
      else if (reasoning_effort) run.reasoning_effort = reasoning_effort;
      run.unapplied_reasoning_effort = typeof sw?.unapplied_reasoning_effort === 'string' ? sw.unapplied_reasoning_effort : '';
      if (swSeq > run.model_seq) run.model_seq = swSeq;
    }
    if (swSeq > run.last_seq) run.last_seq = swSeq;
    return { run: run.view(), seq: Math.max(swSeq, run.last_seq), ...(run.unapplied_reasoning_effort ? { unapplied_reasoning_effort: run.unapplied_reasoning_effort } : {}) };
  }
}
