// Compliant dsh-llm LlmAdapter bridge (N4) connecting real @deepseek-ai/dsh-llm LlmRuntime & BlockAssembler
// to Go Host Daemon's 4 external Code Agent backends (claude-code, codex, agy, opencode).
import { randomUUID } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { REMOTE_PROVIDERS } from '../router/remote-adapter.mjs';
import { reconcileSessionDefault } from './session-defaults.mjs';
import {
  HARNESS_PROVIDER_ID, PROVIDER_LABELS, PROVIDER_TO_BACKEND, buildAbortedFinish, buildAbortUnconfirmedFinish,
  buildProviderErrorFinish, buildReplayIncompleteFinish, buildTerminalFinishChunk,
  dispatchParamsMatch, extractLatestUserTurn, formatEventObservation, hasAttachGap,
  isConfirmedTerminalFinish, isNormalCompletion, mergeAndSortEvents,
  normalizeModelMetadata, resolveGapReplayPolicy, resolveProviderAndModel, resolveTurnIdentity,
} from './dsh-llm-bridge-format.mjs';
import { createInterruptController, createNativeCursorTracker, resolveEffectiveTurnModel, resolveInitialNativeId, resolveRunOrderSeq, resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { maybeAutoTurnCheckpoint, prepareTurnPrompt } from './dsh-llm-bridge-attachments.mjs';
import { createSessionToolRecorder, projectRemoteToolEvent } from './remote-tool-projection.mjs';
import { consumeRemoteBudgetHold } from './budget-guard-dsh.mjs';

const MAX_PENDING_TURNS = 512;

/** Full @deepseek-ai/dsh-llm LlmAdapter bridging Go Host Daemon's 4 external Code Agent backends. */
export class DshLlmBridgeAdapter {
  constructor({ coordinator, principal, modelsForBackend, resolveSessionEnv, sessionDefaults = new Map(),
    withDispatchMeta, emitToolRecord, maxBufferedGapEvents, maxStalledGapReplays, gapReplayBaseMs, gapReplayMaxMs }) {
    Object.assign(this, { coordinator, principal, modelsForBackend, resolveSessionEnv, sessionDefaults, localOrderSeq: 0 });
    this.withDispatchMeta = typeof withDispatchMeta === 'function' ? withDispatchMeta : null;
    this.emitToolRecord = typeof emitToolRecord === 'function' ? emitToolRecord : null;
    this.gapPolicy = resolveGapReplayPolicy({ maxBufferedGapEvents, maxStalledGapReplays, gapReplayBaseMs, gapReplayMaxMs });
    this.nativeSessions = new Map();
    this.cursors = createNativeCursorTracker({ coordinator, principal, nativeSessions: this.nativeSessions });
    this.runOrderByRunId = new Map();
    this.pendingTurns = new Map();
  }

  providerInfo(provider) { return { id: provider, name: PROVIDER_LABELS[provider] ?? provider }; }
  providerRetryPolicy() { return undefined; }
  imageRequestPricing() { return undefined; }
  imageRequestTarget(_provider, _model, image) {
    if (!image || typeof image !== 'object') return { width: 0, height: 0, maxImageBytes: 0, imageTargetBytes: 0 };
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes };
  }

  async listModels(provider) {
    const backend = provider === HARNESS_PROVIDER_ID ? 'harness:*' : PROVIDER_TO_BACKEND[provider];
    if (!backend) return [];
    const seen = new Set(), out = [];
    for (const item of await this.modelsForBackend(backend)) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(normalizeModelMetadata(provider, item));
    }
    return out;
  }

  async resolveModel(provider, model) {
    const backend = provider === HARNESS_PROVIDER_ID ? 'harness:*' : PROVIDER_TO_BACKEND[provider];
    const items = backend ? await this.modelsForBackend(backend) : [];
    return normalizeModelMetadata(provider, items.find(item => item?.id === model) ?? { id: model, name: model });
  }

  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream({ ...options, provider, model }) };
  }

  #putPendingTurn(turnKey, entry) {
    this.pendingTurns.set(turnKey, entry);
    if (this.pendingTurns.size <= MAX_PENDING_TURNS) return;
    for (const [k, v] of this.pendingTurns) if (k !== turnKey && v.activeStreams === 0) { this.pendingTurns.delete(k); break; }
  }

  async *stream(options) {
    const resolvedTarget = resolveProviderAndModel(options.provider, options.model);
    const backend = resolvedTarget.backend;
    requireThat(backend !== undefined, 'invalid-backend', `unknown remote provider: ${String(options.provider)}`);
    const effectiveOptions = options.provider === HARNESS_PROVIDER_ID ? { ...options, model: resolvedTarget.model } : options;
    if (options.signal?.aborted) { yield buildAbortedFinish(); return; }
    const { prompt: rawPrompt, images, userIndex, userMessage } = extractLatestUserTurn(options.messages, { allowImages: true });
    requireThat(rawPrompt.trim().length > 0 || images.length > 0, 'unsupported-input', 'remote code agent requires a non-empty user prompt in the current turn');
    const sessionId = options.sessionId ?? `ephemeral-${randomUUID()}`;
    const envTarget = await this.resolveSessionEnv(sessionId);
    if (options.signal?.aborted) { yield buildAbortedFinish(); return; }
    requireThat(envTarget?.environment_id, 'session-not-remote', `session ${sessionId} is not in an Agent Studio host/sandbox workspace: Studio remote models (studio:*) only run in host/sandbox workspaces. Switch to a local model, or create a host/sandbox workspace and start a session there. / 此会话所在的工作区不是 Agent Studio 主机/沙箱工作区：Studio 远程模型（studio:*）只能在主机/沙箱工作区的会话中使用。请改用本地模型，或先新建主机/沙箱工作区并在其中新建会话。`);

    const continuationNativeId = this.cursors.readContinuation(sessionId, backend, envTarget);

    reconcileSessionDefault(this.sessionDefaults, this.coordinator, this.principal, sessionId);
    const { rawModel, effectiveEffort } = resolveEffectiveTurnModel(this.sessionDefaults, sessionId, backend, effectiveOptions);
    const { effectiveModel, dispatchEnv, isSubscription } = resolveSubscriptionModelDispatch(rawModel, backend, envTarget);
    const harness = typeof envTarget.resolveHarness === 'function' ? envTarget.resolveHarness(backend) : undefined;
    if (typeof envTarget.assertBackendAvailable === 'function') await envTarget.assertBackendAvailable(backend);
    const subBinding = !harness && isSubscription && typeof envTarget.ensureFreshSubscription === 'function'
      ? (await envTarget.ensureFreshSubscription(backend)) ?? null
      : null;

    const turnIdentity = resolveTurnIdentity({
      options, sessionId, backend, messages: options.messages, userIndex, userMessage,
      environment_id: envTarget.environment_id, model: effectiveModel, reasoning_effort: effectiveEffort,
    });
    const { turnKey } = turnIdentity;
    const prevPending = this.pendingTurns.get(turnKey);
    const effectiveNativeId = resolveInitialNativeId({
      store: this.coordinator?.store, principal: this.principal, prevPending,
      turnIdentity, envId: envTarget.environment_id, continuationNativeId,
    });
    const { prompt, handoffDigest, forkCarry } = await prepareTurnPrompt({
      messages: options.messages, userIndex, images, stageImage: envTarget.stageImage, rawPrompt,
      currentProvider: options.provider, hasNativeSession: Boolean(effectiveNativeId), prevPending, envTarget, signal: options.signal,
    });
    const opId = prevPending?.dispatchParams?.op_id ?? turnIdentity.opId ?? `turn:${sessionId}:${randomUUID()}`;
    const currentDispatchParams = {
      op_id: opId, environment_id: envTarget.environment_id, session_id: sessionId, backend,
      model: effectiveModel, reasoning_effort: effectiveEffort, prompt,
      ...(harness ? { harness } : {}),
      ...(effectiveNativeId ? { native_session_id: effectiveNativeId } : {}),
      ...(envTarget.argv ? { argv: envTarget.argv } : {}),
      ...(dispatchEnv ? { env: dispatchEnv } : {}),
    };
    if (prevPending) {
      requireThat(dispatchParamsMatch(prevPending.dispatchParams, currentDispatchParams), 'idempotency-key-conflict', `turn ${opId} conflicts with prior dispatch parameters`);
    }
    const pendingEntry = prevPending ?? {
      turnKey, dispatchParams: currentDispatchParams, handoffDigest, forkCarry, run_id: null, receiptRepaired: true,
      unknownState: false, confirmedTerminal: false, activeStreams: 0, localOrderSeq: ++this.localOrderSeq,
    };
    if (!prevPending) this.#putPendingTurn(turnKey, pendingEntry);
    const baseDispatchParams = pendingEntry.dispatchParams;

    let thisRunId = pendingEntry.run_id;
    let boundSubRunId = null;
    const interrupt = createInterruptController({ coordinator: this.coordinator, principal: this.principal });
    const onAbortDuringDispatch = () => { if (thisRunId) interrupt.triggerBg(thisRunId); };
    const recordFinishOutcome = chunk => {
      if (isConfirmedTerminalFinish(chunk)) { pendingEntry.confirmedTerminal = true; pendingEntry.unknownState = false; }
      else pendingEntry.unknownState = true;
    };

    let discardPreClaim = false;
    pendingEntry.activeStreams += 1;
    try {
      options.signal?.addEventListener('abort', onAbortDuringDispatch, { once: true });
      let run;
      let holdAttached = false;
      const claimedHold = consumeRemoteBudgetHold();
      const budgetHold = !prevPending ? (claimedHold ?? envTarget.checkBudget?.({ source: 'remote_run', ref_id: opId })) : (claimedHold?.release?.(), null);
      try {
        const autoCp = !prevPending ? await maybeAutoTurnCheckpoint(envTarget, { backend, prompt: rawPrompt, signal: options.signal }) : null;
        const dispatchRun = () => this.coordinator.dispatchAgentRun(this.principal, {
          ...baseDispatchParams,
          onRunRegistered: id => { thisRunId = id; if (!pendingEntry.run_id) pendingEntry.run_id = id; if (budgetHold?.attachRun) { budgetHold.attachRun(id); holdAttached = true; } if (subBinding?.recordRun) { boundSubRunId = id; subBinding.recordRun(id); } if (autoCp?.id) envTarget.attachCheckpointRun?.(autoCp.id, id); envTarget.onRunRegistered?.(id); if (options.signal?.aborted) interrupt.triggerBg(id); },
        });
        run = envTarget.permission_mode && this.withDispatchMeta
          ? await this.withDispatchMeta({ permission_mode: envTarget.permission_mode }, dispatchRun)
          : await dispatchRun();
        if (run?.run_id && !holdAttached && budgetHold?.attachRun) {
          budgetHold.attachRun(run.run_id);
          holdAttached = true;
        }
      } catch (err) {
        if (options.signal?.aborted && (err?.code === 'run-canceled-during-startup' || String(err?.message ?? '').includes('run-canceled-during-startup'))) {
          interrupt.state.confirmed = true;
          if (interrupt.state.inFlight) await interrupt.state.inFlight.catch(e => console.warn('dsh-llm-bridge startup cancel ack ignored', e));
          const fin = interrupt.decorateFinish(buildAbortedFinish(), thisRunId);
          recordFinishOutcome(fin); yield fin; return;
        }
        if (err?.code === 'dispatch-receipt-persist-failed' && err.remote_started === true && (err.run_id || thisRunId)) {
          pendingEntry.receiptRepaired = false; pendingEntry.run_id = err.run_id ?? thisRunId; run = { run_id: pendingEntry.run_id };
        } else if (options.signal?.aborted && err?.code === 'dispatch-result-unknown') {
          const targetId = thisRunId ?? err.run_id ?? pendingEntry.run_id;
          if (targetId) pendingEntry.run_id = targetId;
          const term = await interrupt.resolveTerminalFinish(targetId);
          if (term) { recordFinishOutcome(term); yield term; return; }
          run = { run_id: targetId };
        } else if (err?.code === 'dispatch-result-unknown' || err?.code === 'dispatch-state-persist-failed') {
          if (thisRunId || err.run_id) pendingEntry.run_id = thisRunId ?? err.run_id;
          pendingEntry.unknownState = true; throw err;
        } else {
          if (err?.unsent === true || (!thisRunId && !err?.run_id)) discardPreClaim = true;
          else if (!turnIdentity.stable) pendingEntry.confirmedTerminal = true;
          throw err;
        }
      } finally { if (!holdAttached) budgetHold?.release?.(); options.signal?.removeEventListener('abort', onAbortDuringDispatch); }
      thisRunId = run.run_id;
      if (run.run_id && run.run_id !== boundSubRunId) subBinding?.recordRun?.(run.run_id);
      envTarget.onRunDispatched?.(run);
      pendingEntry.run_id = run.run_id;
      const fallbackOrder = this.runOrderByRunId.get(run.run_id) ?? pendingEntry.localOrderSeq;
      const runOrderSeq = resolveRunOrderSeq(this.coordinator?.store, this.coordinator, run.run_id, envTarget.environment_id, fallbackOrder);
      if (!this.runOrderByRunId.has(run.run_id)) {
        if (this.runOrderByRunId.size >= 2048) this.runOrderByRunId.delete(this.runOrderByRunId.keys().next().value);
        this.runOrderByRunId.set(run.run_id, runOrderSeq);
      }
      this.cursors.advanceActiveBackend(sessionId, backend, runOrderSeq, run.run_id);
      const recordNative = nativeId => this.cursors.record(sessionId, backend, nativeId, runOrderSeq, run.run_id, envTarget.environment_id);
      if (run.native_session_id) recordNative(run.native_session_id);

      const tryRepairPendingReceipt = async () => {
        const cur = this.pendingTurns.get(turnKey);
        if (!cur || cur.run_id !== run.run_id || cur.receiptRepaired) return;
        try { await this.coordinator.dispatchAgentRun(this.principal, cur.dispatchParams); cur.receiptRepaired = true; }
        catch (repairErr) { console.warn('dsh-llm-bridge pending receipt repair deferred', repairErr); }
      };
      if (options.signal?.aborted && interrupt.state.cancelState !== RunState.completed) {
        const term = await interrupt.resolveTerminalFinish(run.run_id);
        if (term) { await tryRepairPendingReceipt(); recordFinishOutcome(term); yield term; return; }
      }
      const queue = [];
      let wake = null, finished = false, replayedDone = false, deliveredSeq = 0, incompleteAtSeq = null;
      let gapDetected = false, gapDetail = '', tailReplayRunning = false, gapReplayTimer = null, stalledGapReplays = 0;
      const bufferedEvents = new Map();
      let nextBlockIndex = 0, openTextIndex = null, openReasoningIndex = null, lastErrorMessage = '', lastStderrLine = '', hadOutput = false;
      const observedTools = new Map(), projectedTools = new Map();
      const clearGapTimer = () => { if (gapReplayTimer !== null) { clearTimeout(gapReplayTimer); gapReplayTimer = null; } };
      const scheduleGapReplay = () => {
        if (finished || !replayedDone || tailReplayRunning || gapReplayTimer !== null || bufferedEvents.size === 0) return;
        const delay = Math.min(this.gapPolicy.maxMs, this.gapPolicy.baseMs * (2 ** stalledGapReplays));
        gapReplayTimer = setTimeout(() => { gapReplayTimer = null; if (!finished && !tailReplayRunning && bufferedEvents.size > 0) void replayCompletedTail(); }, delay);
        gapReplayTimer.unref?.();
      };
      const wakeConsumer = () => { if (wake) { const resolve = wake; wake = null; resolve(); } };
      const finishStream = chunk => { if (!finished) { finished = true; clearGapTimer(); queue.push(interrupt.decorateFinish(chunk, run.run_id)); wakeConsumer(); } };
      const lockIncompleteAt = (seq, detail) => { if (incompleteAtSeq === null) incompleteAtSeq = seq; gapDetected = true; if (detail && !gapDetail) gapDetail = detail; };
      const emitText = text => {
        if (!text) return;
        if (openTextIndex === null) { openTextIndex = nextBlockIndex++; queue.push({ type: 'block-start', index: openTextIndex, blockType: 'text' }); }
        queue.push({ type: 'text-delta', index: openTextIndex, text });
      };
      const emitReasoning = text => {
        if (!text) return;
        if (openReasoningIndex === null) { openReasoningIndex = nextBlockIndex++; queue.push({ type: 'block-start', index: openReasoningIndex, blockType: 'reasoning' }); }
        queue.push({ type: 'reasoning-delta', index: openReasoningIndex, text });
      };
      const finishChunk = (state, exitCode) => {
        const nativeId = this.coordinator.get(this.principal, run.run_id)?.native_session_id;
        if (nativeId) recordNative(nativeId);
        return buildTerminalFinishChunk({
          runId: run.run_id, nativeId, state, exitCode, lastErrorMessage, lastStderrLine, hadOutput, backend,
          aborted: Boolean(options.signal?.aborted), confirmedCancelState: interrupt.state.cancelState, lastInterruptError: interrupt.state.lastError,
        });
      };
      let previousWasTool = false;
      const deliverInOrderEvent = ev => {
        if (!ev || finished) return;
        if (ev.kind === 'exited') {
          if (ev.data?.error && !lastErrorMessage) lastErrorMessage = String(ev.data.error);
          const st = ev.data?.state, ec = ev.data?.exit_code;
          if (isNormalCompletion(st, ec) && gapDetected) finishStream(buildReplayIncompleteFinish(run.run_id, gapDetail || `missing event sequence(s) after seq ${incompleteAtSeq ?? deliveredSeq}`, incompleteAtSeq ?? deliveredSeq));
          else finishStream(finishChunk(st, ec));
          return;
        }
        if (ev.kind === 'reasoning_delta') { const td = ev.data?.text ?? ev.data?.delta ?? ''; if (td) { hadOutput = true; emitReasoning(td); } return; }
        if (this.emitToolRecord) {
          const proj = projectRemoteToolEvent(ev, projectedTools, backend);
          if (proj && this.emitToolRecord(sessionId, proj.eventType, proj.data)) { if (!proj.data.isError) hadOutput = true; return; }
        }
        const obs = formatEventObservation(ev, observedTools, openTextIndex === null ? backend : undefined);
        if (obs.nativeSessionId) recordNative(obs.nativeSessionId);
        if (obs.errorMessage) lastErrorMessage = obs.errorMessage;
        if (obs.stderrError) lastStderrLine = lastStderrLine ? `${lastStderrLine}\n${obs.stderrError}`.slice(0, 600) : obs.stderrError;
        if (obs.text) {
          if (!obs.quiet && ev.kind !== 'stderr' && ev.kind !== 'error') hadOutput = true;
          const tool = ev.kind === 'tool_call' || ev.kind === 'tool_result';
          emitText(openTextIndex !== null && previousWasTool !== tool ? `\n${obs.text}` : obs.text);
          previousWasTool = tool;
        }
      };

      const drainContiguous = () => {
        while (!finished && bufferedEvents.has(deliveredSeq + 1)) {
          const nextEv = bufferedEvents.get(deliveredSeq + 1);
          bufferedEvents.delete(deliveredSeq + 1);
          deliveredSeq += 1;
          deliverInOrderEvent(nextEv);
        }
      };
      const flushBufferedNonExit = () => {
        const ordered = [...bufferedEvents.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e);
        bufferedEvents.clear();
        for (const ev of ordered) if (ev.kind !== 'exited') deliverInOrderEvent(ev);
      };
      const finishWithIncompleteGap = detail => {
        if (finished) return;
        const lastContiguous = incompleteAtSeq ?? deliveredSeq;
        flushBufferedNonExit();
        finishStream(buildReplayIncompleteFinish(run.run_id, detail || `missing event sequence(s) after seq ${lastContiguous}`, lastContiguous));
      };

      const finalizeBatch = ({ truncated, fromSeq, runState, runExitCode, runLastSeq, fallbackState, fallbackExitCode, isInitialAttach = false }) => {
        if (finished) return null;
        const bufferedExit = [...bufferedEvents.values()].find(e => e.kind === 'exited');
        if (!truncated && runState === RunState.running && bufferedExit && bufferedEvents.size > 0 && !fallbackState) {
          const ec = bufferedExit.data?.exit_code, st = bufferedExit.data?.state ?? (ec === 0 ? RunState.completed : RunState.failed);
          if (st === RunState.interrupted) { flushBufferedNonExit(); finishStream(finishChunk(st, ec)); return null; }
          return { replayTail: { finalState: st, finalExitCode: ec } };
        }
        const effState = bufferedExit?.data?.state ?? (runState && runState !== RunState.running ? runState : fallbackState);
        const effExit = bufferedExit?.data?.exit_code ?? (runExitCode ?? fallbackExitCode);
        const isTerminal = Boolean(effState && effState !== RunState.running);
        const batchGap = hasAttachGap({ truncated, seenSeqsSize: bufferedEvents.size, contiguousSeq: deliveredSeq, fromSeq, runLastSeq });
        if ((truncated || isTerminal) && batchGap) lockIncompleteAt(deliveredSeq, `truncated replay missing event(s) after seq ${deliveredSeq}`);
        if (isTerminal) {
          if (isNormalCompletion(effState, effExit) && gapDetected) finishWithIncompleteGap(gapDetail);
          else { flushBufferedNonExit(); finishStream(finishChunk(effState, effExit)); }
          return null;
        }
        if (truncated && gapDetected) {
          const prevSeq = deliveredSeq;
          if (bufferedEvents.size > 0) {
            const minSeq = Math.min(...bufferedEvents.keys());
            if (minSeq - 1 > deliveredSeq) {
              if (!isInitialAttach) emitText(`\n[output truncated after seq ${prevSeq}; resuming from seq ${minSeq}]\n`);
              deliveredSeq = minSeq - 1;
            }
            drainContiguous();
          } else if (runLastSeq > deliveredSeq) {
            if (!isInitialAttach) emitText(`\n[output truncated after seq ${prevSeq}; resuming after seq ${runLastSeq}]\n`);
            deliveredSeq = runLastSeq;
          }
          wakeConsumer();
        }
        return null;
      };

      const replayCompletedTail = async ({ finalState, finalExitCode } = {}) => {
        if (finished || !replayedDone || tailReplayRunning) return;
        clearGapTimer(); tailReplayRunning = true;
        const fromSeq = deliveredSeq;
        let shouldReschedule = false, followUpTail = null;
        try {
          const tail = await this.coordinator.controlAgentRun(this.principal, {
            op_id: `attach-completed:${run.run_id}:${fromSeq}`, run_id: run.run_id, command: 'attach', last_seq: fromSeq,
          });
          if (finished) return;
          if (tail?.run?.native_session_id) recordNative(tail.run.native_session_id);
          for (const ev of mergeAndSortEvents(tail?.events ?? [])) ingestEvent(ev, { deferGap: true });
          const outcome = finalizeBatch({
            truncated: tail?.truncated === true, fromSeq, runState: tail?.run?.state, runExitCode: tail?.run?.exit_code,
            runLastSeq: typeof tail?.run?.last_seq === 'number' ? tail.run.last_seq : 0, fallbackState: finalState, fallbackExitCode: finalExitCode,
          });
          if (!finished && outcome?.replayTail) followUpTail = outcome.replayTail;
          else if (!finished && bufferedEvents.size > 0) {
            if (deliveredSeq > fromSeq) { stalledGapReplays = 0; shouldReschedule = true; }
            else if (++stalledGapReplays >= this.gapPolicy.maxStalled) {
              lockIncompleteAt(deliveredSeq, `unclosable event gap after seq ${deliveredSeq} (${stalledGapReplays} stalled replays)`);
              finishWithIncompleteGap(gapDetail);
            } else shouldReschedule = true;
          }
        } catch (replayErr) {
          console.warn('dsh-llm-bridge completed-race replay attach failed', replayErr);
          finishWithIncompleteGap(replayErr);
        } finally { tailReplayRunning = false; }
        if (!finished && followUpTail) await replayCompletedTail(followUpTail);
        else if (!finished && shouldReschedule) scheduleGapReplay();
      };

      const ingestEvent = (ev, { deferGap = false } = {}) => {
        if (!ev || finished) return;
        if (ev.kind === 'exited' && ev.data?.synthetic === true) {
          const ec = ev.data?.exit_code, st = ev.data?.state ?? (ec === 0 ? RunState.completed : RunState.failed);
          if (ev.data?.error && !lastErrorMessage) lastErrorMessage = String(ev.data.error);
          if (tailReplayRunning) return;
          const needsReplay = isNormalCompletion(st, ec) && (bufferedEvents.size > 0 || (typeof ev.seq === 'number' && ev.seq > deliveredSeq));
          if (deferGap && isNormalCompletion(st, ec)) return;
          if (needsReplay) { void replayCompletedTail({ finalState: st, finalExitCode: ec }); }
          else { if (bufferedEvents.size > 0) flushBufferedNonExit(); deliverInOrderEvent(ev); }
          wakeConsumer(); return;
        }
        if (typeof ev.seq !== 'number') { deliverInOrderEvent(ev); wakeConsumer(); return; }
        if (ev.seq <= deliveredSeq || bufferedEvents.has(ev.seq)) return;
        bufferedEvents.set(ev.seq, ev);
        const beforeSeq = deliveredSeq;
        drainContiguous();
        if (deliveredSeq > beforeSeq) stalledGapReplays = 0;
        if (bufferedEvents.size === 0) clearGapTimer();
        else if (!finished && bufferedEvents.size > this.gapPolicy.maxBuffered) {
          lockIncompleteAt(deliveredSeq, `buffered out-of-order events exceeded cap (${this.gapPolicy.maxBuffered}) after seq ${deliveredSeq}`);
          finishWithIncompleteGap(gapDetail); return;
        }
        if (!finished && !deferGap && !tailReplayRunning && bufferedEvents.size > 0) {
          const exitEv = ev.kind === 'exited' ? ev : [...bufferedEvents.values()].find(e => e.kind === 'exited');
          if (exitEv) {
            const ec = exitEv.data?.exit_code, st = exitEv.data?.state ?? (ec === 0 ? RunState.completed : RunState.failed);
            if (st === RunState.interrupted) { flushBufferedNonExit(); finishStream(finishChunk(st, ec)); }
            else void replayCompletedTail({ finalState: st, finalExitCode: ec });
          } else scheduleGapReplay();
        }
        wakeConsumer();
      };

      const onAbort = () => {
        interrupt.confirm(run.run_id).then(
          () => {
            if (interrupt.state.cancelState === RunState.completed) { void replayCompletedTail(); return; }
            finishStream(interrupt.state.cancelState === RunState.failed
              ? buildProviderErrorFinish(interrupt.state.cancelError || 'agent exited (failed)')
              : buildAbortedFinish());
          },
          err => finishStream(buildAbortUnconfirmedFinish(err, run.run_id)),
        );
      };
      if (!options.signal?.aborted) options.signal?.addEventListener('abort', onAbort, { once: true });

      const liveBuffer = [];
      const unsub = this.coordinator.subscribe(run.run_id, ev => { if (!replayedDone) liveBuffer.push(ev); else ingestEvent(ev); });

      try {
        const replayed = await this.coordinator.controlAgentRun(this.principal, {
          op_id: `attach:${run.run_id}`, run_id: run.run_id, command: 'attach', last_seq: 0,
        });
        await tryRepairPendingReceipt();
        if (replayed.run.native_session_id) recordNative(replayed.run.native_session_id);
        const merged = mergeAndSortEvents(replayed.events ?? [], liveBuffer);
        liveBuffer.length = 0;
        const initLastSeq = typeof replayed.run?.last_seq === 'number' ? replayed.run.last_seq : 0;
        if (replayed.truncated !== true && merged.length === 0 && initLastSeq > deliveredSeq) deliveredSeq = initLastSeq;
        envTarget.onRunObserved?.(replayed.run, merged);
        for (const ev of merged) ingestEvent(ev, { deferGap: true });
        const initOutcome = finalizeBatch({
          truncated: replayed.truncated === true, fromSeq: 0, runState: replayed.run.state,
          runExitCode: replayed.run.exit_code, runLastSeq: initLastSeq, isInitialAttach: true,
        });
        replayedDone = true;
        if (!finished && initOutcome?.replayTail) await replayCompletedTail(initOutcome.replayTail);
        else if (!finished && interrupt.state.confirmed && interrupt.state.cancelState === RunState.completed) await replayCompletedTail();
        else if (!finished && bufferedEvents.size > 0) scheduleGapReplay();

        while (true) {
          while (queue.length > 0) {
            const chunk = queue.shift();
            if (chunk.type === 'finish') { await tryRepairPendingReceipt(); recordFinishOutcome(chunk); yield chunk; return; }
            yield chunk;
          }
          if (finished) return;
          await new Promise(resolve => { wake = resolve; });
        }
      } finally {
        finished = true; clearGapTimer(); unsub(); options.signal?.removeEventListener('abort', onAbort);
      }
    } finally {
      pendingEntry.activeStreams = Math.max(0, pendingEntry.activeStreams - 1);
      if (this.pendingTurns.get(turnKey) === pendingEntry && pendingEntry.activeStreams === 0
        && (pendingEntry.confirmedTerminal || (discardPreClaim && !pendingEntry.run_id && !pendingEntry.unknownState))) {
        this.pendingTurns.delete(turnKey);
      }
    }
  }
}

/** Register the real dsh-llm compliant remote adapter on ctx.llm (zero core fork, N4). */
export function installDshLlmBridge(ctx, deps) {
  const emitToolRecord = deps.emitToolRecord ?? ((ctx?.sessions ?? ctx?.get?.('sessions')) ? createSessionToolRecorder(ctx) : undefined);
  const adapter = new DshLlmBridgeAdapter({ ...deps, emitToolRecord });
  if (!ctx?.llm?.registerAdapter) throw new StudioError('dsh-llm-unavailable', 'ctx.llm.registerAdapter is not mounted');
  const handle = ctx.llm.registerAdapter([...REMOTE_PROVIDERS, HARNESS_PROVIDER_ID], adapter);
  return { adapter, dispose: () => { if (typeof handle === 'function') handle(); else handle?.dispose?.(); } };
}
