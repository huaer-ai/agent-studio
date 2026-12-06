// Compliant dsh-llm LlmAdapter bridge (N4) connecting real @deepseek-ai/dsh-llm LlmRuntime & BlockAssembler
// to Go Host Daemon's 4 external Code Agent backends (claude-code, codex, agy, opencode).
import { randomUUID } from 'node:crypto';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { loadDispatchOp, loadVerifiedRunBinding } from '../router/agent-run-bindings.mjs';
import { REMOTE_PROVIDERS } from '../router/remote-adapter.mjs';
import { reconcileSessionDefault } from './session-defaults.mjs';
import {
  buildAbortedFinish, buildAbortUnconfirmedFinish, buildProviderErrorFinish, buildReplayIncompleteFinish,
  buildTerminalFinishChunk, dispatchParamsMatch, extractLatestUserTurn, formatEventObservation,
  hasAttachGap, isConfirmedTerminalFinish, isNormalCompletion, mergeAndSortEvents,
  normalizeModelMetadata, resolveTurnIdentity,
} from './dsh-llm-bridge-format.mjs';

const MAX_PENDING_TURNS = 512;

const PROVIDER_TO_BACKEND = Object.freeze({
  'studio:claude-code': AgentBackend.claudeCode,
  'studio:codex': AgentBackend.codex,
  'studio:agy': AgentBackend.agy,
  'studio:opencode': AgentBackend.opencode,
});

const PROVIDER_LABELS = Object.freeze({
  'studio:claude-code': 'Claude Code (Remote Sandbox)',
  'studio:codex': 'Codex (Remote Sandbox)',
  'studio:agy': 'Agy (Remote Sandbox)',
  'studio:opencode': 'OpenCode 2.0 (Remote Sandbox)',
});

/**
 * Full @deepseek-ai/dsh-llm LlmAdapter implementation:
 * - Implements providerInfo, providerRetryPolicy, imageRequestPricing, imageRequestTarget,
 *   listModels, resolveModel, prepareCall, stream;
 * - Emits BlockAssembler-compliant indexed chunks (block-start, text-delta, finish) and renders
 *   remote-executed tool calls/results strictly as paired observational text (never local tool-call requests);
 * - Deduplicates attach replay + live subscribe by monotonic seq;
 * - Persists native_session_id per (dsh session, backend) across turns and respects session model defaults.
 */
export class DshLlmBridgeAdapter {
  constructor({ coordinator, principal, modelsForBackend, resolveSessionEnv, sessionDefaults = new Map() }) {
    this.coordinator = coordinator;
    this.principal = principal;
    this.modelsForBackend = modelsForBackend;
    this.resolveSessionEnv = resolveSessionEnv;
    this.sessionDefaults = sessionDefaults;
    this.nativeSessions = new Map();
    this.lastBackendBySession = new Map();
    this.pendingTurns = new Map();
  }

  providerInfo(provider) { return { id: provider, name: PROVIDER_LABELS[provider] ?? provider }; }
  providerRetryPolicy() { return undefined; }
  imageRequestPricing() { return undefined; }
  imageRequestTarget() { return undefined; }

  async listModels(provider) {
    const backend = PROVIDER_TO_BACKEND[provider];
    if (!backend) return [];
    const items = await this.modelsForBackend(backend);
    const seen = new Set();
    const out = [];
    for (const item of items) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({ provider, id: item.id, name: item.name || item.id });
    }
    return out;
  }

  async resolveModel(provider, model) {
    const backend = PROVIDER_TO_BACKEND[provider];
    const items = backend ? await this.modelsForBackend(backend) : [];
    const found = items.find(item => item?.id === model);
    return found ? normalizeModelMetadata(provider, found) : { provider, id: model, name: model };
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream({ ...options, provider, model }),
    };
  }

  #putPendingTurn(turnKey, entry) {
    this.pendingTurns.set(turnKey, entry);
    if (this.pendingTurns.size <= MAX_PENDING_TURNS) return;
    for (const [k, v] of this.pendingTurns) {
      if (k !== turnKey && v.activeStreams === 0) { this.pendingTurns.delete(k); break; }
    }
  }

  #resolveInitialNativeId(prevPending, turnIdentity, envId, fallbackNativeId) {
    if (prevPending) return prevPending.dispatchParams.native_session_id;
    if (turnIdentity.stable && turnIdentity.opId && this.coordinator?.store) {
      const priorOp = loadDispatchOp(this.coordinator.store, this.principal, turnIdentity.opId);
      if (priorOp && priorOp.status !== 'unsent' && priorOp.run_id) {
        const binding = loadVerifiedRunBinding(this.coordinator.store, priorOp.run_id, envId);
        if (binding) return binding.native_session_id || undefined;
      }
    }
    return fallbackNativeId;
  }

  async *stream(options) {
    const backend = PROVIDER_TO_BACKEND[options.provider];
    requireThat(backend !== undefined, 'invalid-backend', `unknown remote provider: ${String(options.provider)}`);
    if (options.signal?.aborted) { yield buildAbortedFinish(); return; }
    const sessionId = options.sessionId ?? `ephemeral-${randomUUID()}`;
    const envTarget = await this.resolveSessionEnv(sessionId);
    if (options.signal?.aborted) { yield buildAbortedFinish(); return; }
    requireThat(envTarget?.environment_id, 'workspace-not-found', `session ${sessionId} is not bound to a remote environment`);

    const prevBackend = this.lastBackendBySession.get(sessionId);
    if (prevBackend && prevBackend !== backend) this.nativeSessions.delete(`${sessionId}:${prevBackend}`);
    this.lastBackendBySession.set(sessionId, backend);
    const sessionKey = `${sessionId}:${backend}`;
    const savedNativeId = envTarget.native_session_id ?? this.nativeSessions.get(sessionKey);

    reconcileSessionDefault(this.sessionDefaults, this.coordinator, this.principal, sessionId);
    const defaults = this.sessionDefaults.get(sessionId);
    const rawModel = (defaults?.backend === backend && defaults.model) ? defaults.model : (options.model ?? '');
    const effectiveModel = typeof rawModel === 'string' ? rawModel.trim() : '';
    const rawEffort = options.reasoningEffort ?? (defaults?.backend === backend ? defaults.reasoning_effort : '') ?? '';
    const effectiveEffort = typeof rawEffort === 'string' ? rawEffort.trim() : '';
    const { prompt, userIndex, userMessage } = extractLatestUserTurn(options.messages);

    const turnIdentity = resolveTurnIdentity({
      options, sessionId, backend, messages: options.messages, userIndex, userMessage,
      environment_id: envTarget.environment_id, model: effectiveModel, reasoning_effort: effectiveEffort,
    });
    const { turnKey } = turnIdentity;
    const prevPending = this.pendingTurns.get(turnKey);
    const effectiveNativeId = this.#resolveInitialNativeId(prevPending, turnIdentity, envTarget.environment_id, savedNativeId);
    const opId = prevPending?.dispatchParams?.op_id ?? turnIdentity.opId ?? `turn:${sessionId}:${randomUUID()}`;
    const currentDispatchParams = {
      op_id: opId,
      environment_id: envTarget.environment_id,
      session_id: sessionId,
      backend,
      model: effectiveModel,
      reasoning_effort: effectiveEffort,
      prompt,
      ...(effectiveNativeId ? { native_session_id: effectiveNativeId } : {}),
      ...(envTarget.argv ? { argv: envTarget.argv } : {}),
    };
    if (prevPending) {
      requireThat(
        dispatchParamsMatch(prevPending.dispatchParams, currentDispatchParams),
        'idempotency-key-conflict',
        `turn ${opId} conflicts with prior dispatch parameters`,
      );
    }
    // Register per-turn recovery entry synchronously BEFORE dispatch so concurrent calls & early aborts share op_id.
    const pendingEntry = prevPending ?? {
      turnKey, dispatchParams: currentDispatchParams, run_id: null, receiptRepaired: true,
      unknownState: false, confirmedTerminal: false, activeStreams: 0,
    };
    if (!prevPending) this.#putPendingTurn(turnKey, pendingEntry);
    const baseDispatchParams = pendingEntry.dispatchParams;

    let thisRunId = pendingEntry.run_id;
    let interruptConfirmed = false, confirmedCancelState = null, confirmedCancelError = '';
    let interruptInFlight = null, lastInterruptError = null;
    const confirmInterrupt = async runId => {
      if (!runId) throw new StudioError('abort-unconfirmed', 'remote run_id unavailable');
      if (interruptConfirmed) return;
      if (interruptInFlight) {
        try { await interruptInFlight; if (interruptConfirmed) return; } catch (prevErr) { lastInterruptError = prevErr; }
      }
      const attempt = this.coordinator.controlAgentRun(this.principal, {
        op_id: `abort:${runId}`, run_id: runId, command: 'interrupt',
      }).then(
        res => {
          interruptConfirmed = true; lastInterruptError = null;
          const rpcState = res?.run?.state ?? res?.state;
          confirmedCancelState = res?.interrupted === false
            ? (rpcState ?? RunState.failed)
            : (rpcState === RunState.completed || rpcState === RunState.failed ? rpcState : RunState.interrupted);
          confirmedCancelError = res?.run?.error ?? '';
          return res;
        },
        err => { lastInterruptError = err; throw err; },
      ).finally(() => { if (interruptInFlight === attempt) interruptInFlight = null; });
      interruptInFlight = attempt;
      await attempt;
    };
    const resolveAbortedTerminalFinish = async runId => {
      try {
        await confirmInterrupt(runId);
        if (confirmedCancelState === RunState.completed) return null;
        if (confirmedCancelState === RunState.failed) return buildProviderErrorFinish(confirmedCancelError || 'agent exited (failed)');
        return buildAbortedFinish();
      } catch (err) {
        return buildAbortUnconfirmedFinish(err, runId);
      }
    };
    const triggerInterruptBg = runId => {
      confirmInterrupt(runId).catch(err => console.warn('dsh-llm-bridge mid-dispatch abort pending retry', err));
    };
    const onAbortDuringDispatch = () => { if (thisRunId) triggerInterruptBg(thisRunId); };

    const recordFinishOutcome = chunk => {
      if (isConfirmedTerminalFinish(chunk)) { pendingEntry.confirmedTerminal = true; pendingEntry.unknownState = false; }
      else pendingEntry.unknownState = true;
    };

    let discardPreClaim = false;
    pendingEntry.activeStreams += 1;
    try {
      options.signal?.addEventListener('abort', onAbortDuringDispatch, { once: true });
      let run;
      try {
        run = await this.coordinator.dispatchAgentRun(this.principal, {
          ...baseDispatchParams,
          onRunRegistered: id => { thisRunId = id; if (!pendingEntry.run_id) pendingEntry.run_id = id; if (options.signal?.aborted) triggerInterruptBg(id); },
        });
      } catch (err) {
        if (options.signal?.aborted && (err?.code === 'run-canceled-during-startup' || String(err?.message ?? '').includes('run-canceled-during-startup'))) {
          interruptConfirmed = true;
          if (interruptInFlight) await interruptInFlight.catch(e => console.warn('dsh-llm-bridge startup cancel ack ignored', e));
          const fin = buildAbortedFinish();
          recordFinishOutcome(fin);
          yield fin;
          return;
        }
        if (err?.code === 'dispatch-receipt-persist-failed' && err.remote_started === true && (err.run_id || thisRunId)) {
          pendingEntry.receiptRepaired = false;
          pendingEntry.run_id = err.run_id ?? thisRunId;
          run = { run_id: pendingEntry.run_id };
        } else if (options.signal?.aborted && err?.code === 'dispatch-result-unknown') {
          const targetId = thisRunId ?? err.run_id ?? pendingEntry.run_id;
          if (targetId) pendingEntry.run_id = targetId;
          const term = await resolveAbortedTerminalFinish(targetId);
          if (term) { recordFinishOutcome(term); yield term; return; }
          run = { run_id: targetId };
        } else if (err?.code === 'dispatch-result-unknown' || err?.code === 'dispatch-state-persist-failed') {
          if (thisRunId || err.run_id) pendingEntry.run_id = thisRunId ?? err.run_id;
          pendingEntry.unknownState = true;
          throw err;
        } else {
          if (err?.unsent === true || (!thisRunId && !err?.run_id)) discardPreClaim = true;
          else if (!turnIdentity.stable) pendingEntry.confirmedTerminal = true;
          throw err;
        }
      } finally {
        options.signal?.removeEventListener('abort', onAbortDuringDispatch);
      }
      thisRunId = run.run_id;
      pendingEntry.run_id = run.run_id;

      const tryRepairPendingReceipt = async () => {
        const cur = this.pendingTurns.get(turnKey);
        if (!cur || cur.run_id !== run.run_id || cur.receiptRepaired) return;
        try {
          await this.coordinator.dispatchAgentRun(this.principal, cur.dispatchParams);
          cur.receiptRepaired = true;
        } catch (repairErr) {
          console.warn('dsh-llm-bridge pending receipt repair deferred', repairErr);
        }
      };

      if (options.signal?.aborted && confirmedCancelState !== RunState.completed) {
        const term = await resolveAbortedTerminalFinish(run.run_id);
        if (term) {
          await tryRepairPendingReceipt();
          recordFinishOutcome(term);
          yield term;
          return;
        }
      }

      const queue = [];
      let wake = null, finished = false, replayedDone = false, contiguousSeq = 0;
      let gapDetected = false, gapDetail = '', initialTruncated = false, tailReplayRunning = false;
      const seenSeqs = new Set();
      let nextBlockIndex = 0, openTextIndex = null, lastErrorMessage = '';
      const observedTools = new Map();
      const wakeConsumer = () => { if (wake) { const resolve = wake; wake = null; resolve(); } };
      const finishStream = chunk => { if (!finished) { finished = true; queue.push(chunk); wakeConsumer(); } };

      const emitText = text => {
        if (!text) return;
        if (openTextIndex === null) {
          openTextIndex = nextBlockIndex++;
          queue.push({ type: 'block-start', index: openTextIndex, blockType: 'text' });
        }
        queue.push({ type: 'text-delta', index: openTextIndex, text });
      };

      const finishChunk = (state, exitCode) => {
        const nativeId = this.coordinator.get(this.principal, run.run_id)?.native_session_id;
        if (nativeId) this.nativeSessions.set(sessionKey, nativeId);
        return buildTerminalFinishChunk({
          runId: run.run_id, nativeId, state, exitCode, lastErrorMessage,
          aborted: Boolean(options.signal?.aborted), confirmedCancelState, lastInterruptError,
        });
      };

      const replayCompletedTail = async ({ finalState, finalExitCode } = {}) => {
        if (finished || !replayedDone || tailReplayRunning) return;
        tailReplayRunning = true;
        const fromSeq = contiguousSeq;
        try {
          const tail = await this.coordinator.controlAgentRun(this.principal, {
            op_id: `attach-completed:${run.run_id}:${fromSeq}`, run_id: run.run_id, command: 'attach', last_seq: fromSeq,
          });
          if (finished) return;
          if (tail?.run?.native_session_id) this.nativeSessions.set(sessionKey, tail.run.native_session_id);
          for (const ev of mergeAndSortEvents(tail?.events ?? [])) ingestEvent(ev, { fromAttach: true });
          const tailLastSeq = typeof tail?.run?.last_seq === 'number' ? tail.run.last_seq : 0;
          const tailGap = hasAttachGap({ truncated: tail?.truncated === true, seenSeqsSize: seenSeqs.size, contiguousSeq, fromSeq, runLastSeq: tailLastSeq });
          if (tailGap) { gapDetected = true; gapDetail = gapDetail || `truncated tail replay missing event(s) after seq ${contiguousSeq}`; }
          if (!finished) {
            const st = tail?.run?.state && tail.run.state !== RunState.running ? tail.run.state : finalState;
            const ec = tail?.run?.exit_code ?? finalExitCode;
            if (st && st !== RunState.running) {
              finishStream(isNormalCompletion(st, ec) && (gapDetected || tailGap)
                ? buildReplayIncompleteFinish(run.run_id, gapDetail || `missing event(s) after seq ${contiguousSeq}`, contiguousSeq)
                : finishChunk(st, ec));
            }
          }
        } catch (replayErr) {
          console.warn('dsh-llm-bridge completed-race replay attach failed', replayErr);
          finishStream(buildReplayIncompleteFinish(run.run_id, replayErr, contiguousSeq));
        } finally {
          tailReplayRunning = false;
        }
      };

      const ingestEvent = (ev, { fromAttach = false } = {}) => {
        if (!ev || finished) return;
        if (typeof ev.seq === 'number') {
          if (ev.seq <= contiguousSeq || seenSeqs.has(ev.seq)) return;
          seenSeqs.add(ev.seq);
          while (seenSeqs.has(contiguousSeq + 1)) { contiguousSeq += 1; seenSeqs.delete(contiguousSeq); }
        }
        if (ev.kind === 'exited') {
          const st = ev.data?.state, ec = ev.data?.exit_code;
          if (isNormalCompletion(st, ec)) {
            if (gapDetected || (seenSeqs.size > 0 && (fromAttach || initialTruncated || tailReplayRunning))) {
              finishStream(buildReplayIncompleteFinish(run.run_id, gapDetail || `missing event sequence(s) after seq ${contiguousSeq}`, contiguousSeq));
            } else if (seenSeqs.size > 0) {
              void replayCompletedTail({ finalState: st, finalExitCode: ec });
            } else {
              finishStream(finishChunk(st, ec));
            }
          } else {
            finishStream(finishChunk(st, ec));
          }
        } else {
          const obs = formatEventObservation(ev, observedTools);
          if (obs.nativeSessionId) this.nativeSessions.set(sessionKey, obs.nativeSessionId);
          if (obs.errorMessage) lastErrorMessage = obs.errorMessage;
          if (obs.text) emitText(obs.text);
        }
        wakeConsumer();
      };

      const onAbort = () => {
        confirmInterrupt(run.run_id).then(
          () => {
            if (confirmedCancelState === RunState.completed) { void replayCompletedTail(); return; }
            finishStream(confirmedCancelState === RunState.failed
              ? buildProviderErrorFinish(confirmedCancelError || 'agent exited (failed)')
              : buildAbortedFinish());
          },
          err => finishStream(buildAbortUnconfirmedFinish(err, run.run_id)),
        );
      };
      if (!options.signal?.aborted) options.signal?.addEventListener('abort', onAbort, { once: true });

      const liveBuffer = [];
      const unsub = this.coordinator.subscribe(run.run_id, ev => {
        if (!replayedDone) liveBuffer.push(ev);
        else ingestEvent(ev);
      });

      try {
        const replayed = await this.coordinator.controlAgentRun(this.principal, {
          op_id: `attach:${run.run_id}`, run_id: run.run_id, command: 'attach', last_seq: 0,
        });
        await tryRepairPendingReceipt();
        if (replayed.run.native_session_id) this.nativeSessions.set(sessionKey, replayed.run.native_session_id);
        const merged = mergeAndSortEvents(replayed.events ?? [], liveBuffer);
        liveBuffer.length = 0;
        const initLastSeq = typeof replayed.run?.last_seq === 'number' ? replayed.run.last_seq : 0;
        if (replayed.truncated !== true && merged.length === 0 && initLastSeq > contiguousSeq) contiguousSeq = initLastSeq;
        replayedDone = true;
        for (const ev of merged) ingestEvent(ev, { fromAttach: true });
        if (hasAttachGap({ truncated: replayed.truncated === true, seenSeqsSize: seenSeqs.size, contiguousSeq, fromSeq: 0, runLastSeq: initLastSeq })) {
          initialTruncated = true; gapDetected = true;
          gapDetail = `initial replay missing event(s) after seq ${contiguousSeq}`;
        }
        if (!finished && replayed.run.state !== RunState.running) {
          finishStream(isNormalCompletion(replayed.run.state, replayed.run.exit_code) && gapDetected
            ? buildReplayIncompleteFinish(run.run_id, gapDetail, contiguousSeq)
            : finishChunk(replayed.run.state, replayed.run.exit_code));
        } else if (!finished && interruptConfirmed && confirmedCancelState === RunState.completed) {
          await replayCompletedTail();
        }

        while (true) {
          while (queue.length > 0) {
            const chunk = queue.shift();
            if (chunk.type === 'finish') {
              await tryRepairPendingReceipt();
              recordFinishOutcome(chunk);
              yield chunk;
              return;
            }
            yield chunk;
          }
          if (finished) return;
          await new Promise(resolve => { wake = resolve; });
        }
      } finally {
        unsub();
        options.signal?.removeEventListener('abort', onAbort);
      }
    } finally {
      pendingEntry.activeStreams = Math.max(0, pendingEntry.activeStreams - 1);
      if (this.pendingTurns.get(turnKey) === pendingEntry && pendingEntry.activeStreams === 0) {
        if (pendingEntry.confirmedTerminal || (discardPreClaim && !pendingEntry.run_id && !pendingEntry.unknownState)) {
          this.pendingTurns.delete(turnKey);
        }
      }
    }
  }
}

/** Register the real dsh-llm compliant remote adapter on ctx.llm (zero core fork, N4). */
export function installDshLlmBridge(ctx, deps) {
  const adapter = new DshLlmBridgeAdapter(deps);
  if (!ctx?.llm?.registerAdapter) {
    throw new StudioError('dsh-llm-unavailable', 'ctx.llm.registerAdapter is not mounted');
  }
  const handle = ctx.llm.registerAdapter([...REMOTE_PROVIDERS], adapter);
  return {
    adapter,
    dispose: () => {
      if (typeof handle === 'function') handle();
      else handle?.dispose?.();
    },
  };
}
