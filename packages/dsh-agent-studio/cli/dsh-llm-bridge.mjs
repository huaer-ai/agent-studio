// Compliant dsh-llm LlmAdapter bridge (N4) connecting real @deepseek-ai/dsh-llm LlmRuntime & BlockAssembler
// to Go Host Daemon's 4 external Code Agent backends (claude-code, codex, agy, opencode).
import { randomUUID } from 'node:crypto';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { REMOTE_PROVIDERS } from '../router/remote-adapter.mjs';
import { reconcileSessionDefault } from './session-defaults.mjs';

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

function latestPromptText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      const parts = msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text);
      if (parts.length > 0) return parts.join('\n');
    }
  }
  return '';
}

function normalizeModelMetadata(provider, item) {
  const out = { provider, id: item.id, name: item.name || item.id };
  if (Number.isInteger(item.contextWindow) && item.contextWindow > 0) {
    out.context = { contextWindow: item.contextWindow };
  }
  if (Array.isArray(item.reasoningEfforts) && item.reasoningEfforts.length > 0) {
    const seen = new Set();
    const efforts = [];
    for (const raw of item.reasoningEfforts) {
      const id = typeof raw === 'string' ? raw : raw?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push({ id, name: typeof raw === 'object' && raw?.name ? raw.name : id });
    }
    if (efforts.length > 0) out.reasoning = { efforts };
  }
  return out;
}

function summarizePayload(value, maxLen = 400) {
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value ?? {});
    } catch (err) {
      text = `[unserializable: ${err?.message ?? 'error'}]`;
    }
  }
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

const FAILED_TOOL_STATUSES = new Set(['failed', 'error', 'denied', 'cancelled', 'canceled', 'aborted', 'timed_out', 'timeout']);

function toolResultStatus(data) {
  if (!data || typeof data !== 'object') return 'ok';
  if (data.is_error === true) return 'error';
  if (typeof data.status === 'string') {
    const norm = data.status.trim().toLowerCase();
    if (FAILED_TOOL_STATUSES.has(norm)) return norm;
  }
  if (data.error) return 'error';
  if (typeof data.exit_code === 'number' && data.exit_code !== 0) return `exit=${data.exit_code}`;
  return 'ok';
}

function extractToolResultText(data) {
  if (!data || typeof data !== 'object') return summarizePayload(data);
  if (data.error) {
    if (typeof data.error === 'string') return summarizePayload(data.error);
    if (typeof data.error === 'object') {
      const msg = data.error.message ?? data.error.error;
      if (typeof msg === 'string' && msg) return summarizePayload(msg);
      return summarizePayload(data.error);
    }
  }
  const contentBlocks = Array.isArray(data.content)
    ? data.content
    : (Array.isArray(data.result?.content) ? data.result.content : null);
  if (contentBlocks) {
    const parts = contentBlocks
      .map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : summarizePayload(part, 200))))
      .filter(Boolean);
    if (parts.length > 0) return summarizePayload(parts.join(' '));
  }
  for (const key of ['content', 'aggregated_output', 'output', 'result', 'text']) {
    if (data[key] !== undefined && data[key] !== null && data[key] !== '') {
      return summarizePayload(data[key]);
    }
  }
  return summarizePayload(data);
}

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

  async *stream(options) {
    const backend = PROVIDER_TO_BACKEND[options.provider];
    requireThat(backend !== undefined, 'invalid-backend', `unknown remote provider: ${String(options.provider)}`);
    const abortedFinish = () => ({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } });
    const abortUnconfirmedFinish = err => ({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'ABORT_UNCONFIRMED', message: `remote interrupt unconfirmed: ${err?.message ?? String(err ?? 'unknown error')}` } },
    });
    if (options.signal?.aborted) {
      yield abortedFinish();
      return;
    }
    const sessionId = options.sessionId ?? `ephemeral-${randomUUID()}`;
    const envTarget = await this.resolveSessionEnv(sessionId);
    if (options.signal?.aborted) {
      yield abortedFinish();
      return;
    }
    requireThat(envTarget?.environment_id, 'workspace-not-found', `session ${sessionId} is not bound to a remote environment`);

    const prevBackend = this.lastBackendBySession.get(sessionId);
    if (prevBackend && prevBackend !== backend) {
      this.nativeSessions.delete(`${sessionId}:${prevBackend}`);
    }
    this.lastBackendBySession.set(sessionId, backend);
    const sessionKey = `${sessionId}:${backend}`;
    const savedNativeId = envTarget.native_session_id ?? this.nativeSessions.get(sessionKey);

    reconcileSessionDefault(this.sessionDefaults, this.coordinator, this.principal, sessionId);
    const defaults = this.sessionDefaults.get(sessionId);
    const effectiveModel = (defaults?.backend === backend && defaults.model) ? defaults.model : (options.model ?? '');
    const effectiveEffort = options.reasoningEffort ?? (defaults?.backend === backend ? defaults.reasoning_effort : '') ?? '';
    const prompt = latestPromptText(options.messages);

    let thisRunId = null;
    let interruptConfirmed = false;
    let confirmedCancelState = null;
    let confirmedCancelError = '';
    let interruptInFlight = null;
    let lastInterruptError = null;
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
        if (confirmedCancelState === RunState.failed) {
          return { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR', message: confirmedCancelError || 'agent exited (failed)' } } };
        }
        return abortedFinish();
      } catch (err) {
        return abortUnconfirmedFinish(err);
      }
    };
    const triggerInterruptBg = runId => {
      confirmInterrupt(runId).catch(err => console.warn('dsh-llm-bridge mid-dispatch abort pending retry', err));
    };
    const onAbortDuringDispatch = () => { if (thisRunId) triggerInterruptBg(thisRunId); };
    options.signal?.addEventListener('abort', onAbortDuringDispatch, { once: true });

    let run;
    try {
      run = await this.coordinator.dispatchAgentRun(this.principal, {
        op_id: `turn:${sessionId}:${randomUUID()}`,
        environment_id: envTarget.environment_id,
        session_id: sessionId,
        backend,
        model: effectiveModel,
        reasoning_effort: effectiveEffort,
        prompt,
        onRunRegistered: id => { thisRunId = id; if (options.signal?.aborted) triggerInterruptBg(id); },
        ...(savedNativeId ? { native_session_id: savedNativeId } : {}),
        ...(envTarget.argv ? { argv: envTarget.argv } : {}),
      });
    } catch (err) {
      if (options.signal?.aborted && (err?.code === 'run-canceled-during-startup' || String(err?.message ?? '').includes('run-canceled-during-startup'))) {
        interruptConfirmed = true;
        if (interruptInFlight) await interruptInFlight.catch(e => console.warn('dsh-llm-bridge startup cancel ack ignored', e));
        yield abortedFinish();
        return;
      }
      if (options.signal?.aborted && err?.code === 'dispatch-result-unknown') {
        const targetId = thisRunId ?? err.run_id;
        const term = await resolveAbortedTerminalFinish(targetId);
        if (term) { yield term; return; }
        run = { run_id: targetId };
      } else {
        throw err;
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbortDuringDispatch);
    }
    thisRunId = run.run_id;

    if (options.signal?.aborted && confirmedCancelState !== RunState.completed) {
      const term = await resolveAbortedTerminalFinish(run.run_id);
      if (term) { yield term; return; }
    }

    const queue = [];
    let wake = null, finished = false;
    const wakeConsumer = () => { if (wake) { const resolve = wake; wake = null; resolve(); } };
    const finishStream = chunk => { if (!finished) { finished = true; queue.push(chunk); wakeConsumer(); } };
    const onAbort = () => {
      confirmInterrupt(run.run_id).then(
        () => {
          if (confirmedCancelState === RunState.completed) return;
          finishStream(confirmedCancelState === RunState.failed
            ? { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR', message: confirmedCancelError || 'agent exited (failed)' } } }
            : abortedFinish());
        },
        err => finishStream(abortUnconfirmedFinish(err)),
      );
    };
    if (!options.signal?.aborted) options.signal?.addEventListener('abort', onAbort, { once: true });
    let contiguousSeq = 0;
    const seenSeqs = new Set();
    let nextBlockIndex = 0;
    let openTextIndex = null;
    let lastErrorMessage = '';
    const observedTools = new Map();

    const emitText = text => {
      if (!text) return;
      if (openTextIndex === null) {
        openTextIndex = nextBlockIndex++;
        queue.push({ type: 'block-start', index: openTextIndex, blockType: 'text' });
      }
      queue.push({ type: 'text-delta', index: openTextIndex, text });
    };

    const finishChunk = (state, exitCode) => {
      const nativeId = this.coordinator.get(this.principal, run.run_id).native_session_id;
      if (nativeId) this.nativeSessions.set(sessionKey, nativeId);
      if (state === RunState.interrupted) return abortedFinish();
      if (state === RunState.completed || (state !== RunState.failed && exitCode === 0)) {
        return { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { run_id: run.run_id, native_session_id: nativeId } } };
      }
      if (state === RunState.failed) {
        return { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR', message: lastErrorMessage || `agent exited (${exitCode ?? state})` } } };
      }
      if (options.signal?.aborted && confirmedCancelState === RunState.interrupted) return abortedFinish();
      if (options.signal?.aborted && lastInterruptError) return abortUnconfirmedFinish(lastInterruptError);
      return {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR', message: lastErrorMessage || `agent exited (${exitCode ?? state})` } },
      };
    };

    const ingestEvent = ev => {
      if (!ev || finished) return;
      if (typeof ev.seq === 'number') {
        if (ev.seq <= contiguousSeq || seenSeqs.has(ev.seq)) return;
        seenSeqs.add(ev.seq);
        while (seenSeqs.has(contiguousSeq + 1)) {
          contiguousSeq += 1;
          seenSeqs.delete(contiguousSeq);
        }
      }

      if (ev.kind === 'native_session' && typeof ev.data?.session_id === 'string' && ev.data.session_id) {
        this.nativeSessions.set(sessionKey, ev.data.session_id);
      } else if (ev.kind === 'stdout' || ev.kind === 'assistant_delta') {
        const text = ev.data?.text ?? ev.data?.delta ?? '';
        if (text) emitText(ev.kind === 'stdout' ? `${text}\n` : text);
      } else if (ev.kind === 'stderr') {
        const text = ev.data?.text ?? '';
        if (text) emitText(`[stderr] ${text}\n`);
      } else if (ev.kind === 'approval_request') {
        const aid = ev.data?.approval_id ?? ev.data?.id ?? `seq-${ev.seq}`;
        emitText(`\n[approval required: ${aid}]\n`);
      } else if (ev.kind === 'error') {
        lastErrorMessage = String(ev.data?.message ?? ev.data?.error ?? 'agent error');
        emitText(`\n[error] ${lastErrorMessage}\n`);
      } else if (ev.kind === 'tool_call') {
        const id = String(ev.data?.id ?? ev.data?.tool_use_id ?? `tc-${ev.seq}`);
        const name = String(ev.data?.name ?? ev.data?.type ?? 'remote_tool');
        observedTools.set(id, name);
        const args = summarizePayload(ev.data?.input ?? ev.data?.args ?? {});
        emitText(`\n[remote tool call: ${name} (${id})] ${args}\n`);
      } else if (ev.kind === 'tool_result') {
        const id = String(ev.data?.tool_use_id ?? ev.data?.tool_call_id ?? ev.data?.id ?? `tr-${ev.seq}`);
        const name = observedTools.get(id) ?? String(ev.data?.name ?? ev.data?.type ?? 'remote_tool');
        const status = toolResultStatus(ev.data);
        const summary = extractToolResultText(ev.data);
        emitText(`\n[remote tool result: ${name} (${id}) (${status})] ${summary}\n`);
      } else if (ev.kind === 'exited') {
        finished = true;
        queue.push(finishChunk(ev.data?.state, ev.data?.exit_code));
      }
      if (wake) { const resolve = wake; wake = null; resolve(); }
    };

    const liveBuffer = [];
    let replayedDone = false;
    const unsub = this.coordinator.subscribe(run.run_id, ev => {
      if (!replayedDone) liveBuffer.push(ev);
      else ingestEvent(ev);
    });

    try {
      const replayed = await this.coordinator.controlAgentRun(this.principal, {
        op_id: `attach:${run.run_id}`,
        run_id: run.run_id,
        command: 'attach',
        last_seq: 0,
      });
      if (replayed.run.native_session_id) this.nativeSessions.set(sessionKey, replayed.run.native_session_id);
      // Finding 5: merge replay + liveBuffer, dedupe and sort by seq BEFORE handling terminal events, and advance watermark on truncation!
      const merged = [];
      const seenInit = new Set();
      let minInitSeq = Infinity;
      for (const ev of [...(replayed.events ?? []), ...liveBuffer]) {
        if (!ev) continue;
        if (typeof ev.seq === 'number') {
          if (seenInit.has(ev.seq)) continue;
          seenInit.add(ev.seq);
          if (ev.seq < minInitSeq) minInitSeq = ev.seq;
        }
        merged.push(ev);
      }
      liveBuffer.length = 0;
      merged.sort((a, b) => (typeof a.seq === 'number' ? a.seq : 0) - (typeof b.seq === 'number' ? b.seq : 0));
      if (replayed.truncated && Number.isFinite(minInitSeq) && minInitSeq > 1) {
        contiguousSeq = minInitSeq - 1;
      }
      replayedDone = true;
      for (const ev of merged) ingestEvent(ev);

      if (!finished && replayed.run.state !== RunState.running) {
        finished = true;
        queue.push(finishChunk(replayed.run.state, replayed.run.exit_code));
      }

      while (true) {
        while (queue.length > 0) {
          const chunk = queue.shift();
          yield chunk;
          if (chunk.type === 'finish') return;
        }
        if (finished) return;
        await new Promise(resolve => { wake = resolve; });
      }
    } finally {
      unsub();
      options.signal?.removeEventListener('abort', onAbort);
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
