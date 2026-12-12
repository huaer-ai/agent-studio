// Unified zero-fork dsh LlmAdapter (N4) bridging external Code Agent backends
// (claude-code, codex, agy, opencode 2.0) to Go Host Daemon via AgentRunCoordinator.
import { randomUUID } from 'node:crypto';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { RunState } from './agent-run.mjs';

export const REMOTE_PROVIDERS = Object.freeze([
  'studio:claude-code',
  'studio:codex',
  'studio:agy',
  'studio:opencode',
]);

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

/** Extract the latest user prompt text from dsh-llm message history. */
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

/**
 * Pure dsh LlmAdapter registered via ctx.llm.registerAdapter(REMOTE_PROVIDERS, adapter).
 * Zero modification to dsh core (N4), zero third-party CLI spawn hijacking.
 */
export class RemoteBackendAdapter {
  /**
   * @param options.coordinator       AgentRunCoordinator
   * @param options.principal         owner principal id
   * @param options.modelsForBackend  (backend) => Array<{ id, name, reasoningEfforts?, contextWindow? }>
   * @param options.resolveSessionEnv (sessionId) => { environment_id, native_session_id?, argv? }
   */
  constructor({ coordinator, principal, modelsForBackend, resolveSessionEnv }) {
    this.coordinator = coordinator;
    this.principal = principal;
    this.modelsForBackend = modelsForBackend;
    this.resolveSessionEnv = resolveSessionEnv;
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_LABELS[provider] ?? provider };
  }

  async listModels(provider) {
    const backend = PROVIDER_TO_BACKEND[provider];
    if (!backend) return [];
    const items = await this.modelsForBackend(backend);
    return items.map(item => ({
      provider,
      id: item.id,
      name: item.name ?? item.id,
      ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}),
      ...(item.reasoningEfforts ? { reasoningEfforts: item.reasoningEfforts } : {}),
    }));
  }

  async resolveModel(provider, model) {
    const list = await this.listModels(provider);
    const found = list.find(item => item.id === model);
    return found ?? { provider, id: model, name: model };
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream({ ...options, provider, model }),
    };
  }

  /**
   * Stream one turn through Go Host Daemon as dsh-llm StreamChunk frames,
   * preserving native_session_id across turns and honoring AbortSignal via controlAgentRun.
   */
  async *stream(options) {
    const backend = PROVIDER_TO_BACKEND[options.provider];
    requireThat(backend !== undefined, 'invalid-backend', `unknown remote provider: ${String(options.provider)}`);
    const sessionId = options.sessionId ?? `ephemeral-${randomUUID()}`;
    const envTarget = await this.resolveSessionEnv(sessionId);
    requireThat(envTarget?.environment_id, 'workspace-not-found', `session ${sessionId} is not bound to a remote environment`);

    const prompt = latestPromptText(options.messages);
    const queue = [];
    const liveBuffer = [];
    const seenSeqs = new Set();
    let wake = null;
    let replayedDone = false;
    let finished = false;
    let aborted = false;
    const signalWake = () => {
      if (wake) { const resolve = wake; wake = null; resolve(); }
    };
    const push = chunk => { queue.push(chunk); signalWake(); };

    const run = await this.coordinator.dispatchAgentRun(this.principal, {
      op_id: `turn:${sessionId}:${randomUUID()}`,
      environment_id: envTarget.environment_id,
      session_id: sessionId,
      backend,
      model: options.model ?? '',
      reasoning_effort: options.reasoningEffort ?? '',
      prompt,
      native_session_id: envTarget.native_session_id,
      ...(envTarget.argv ? { argv: envTarget.argv } : {}),
    });

    const nativeSid = () => {
      try { return this.coordinator.get(this.principal, run.run_id).native_session_id; }
      catch (err) { console.warn('remote adapter get failed', err); return undefined; }
    };
    const toChunk = ev => {
      const seq = typeof ev?.seq === 'number' ? ev.seq : 0;
      if (seq > 0) {
        if (seenSeqs.has(seq)) return null;
        seenSeqs.add(seq);
      }
      if (ev?.kind === 'assistant_delta') {
        const text = ev.data?.delta ?? ev.data?.text ?? '';
        return text ? { type: 'text-delta', text } : null;
      }
      if (ev?.kind === 'stdout') {
        const text = ev.data?.text ?? '';
        return text ? { type: 'text-delta', text: text.endsWith('\n') ? text : `${text}\n` } : null;
      }
      if (ev?.kind === 'tool_call') {
        return {
          type: 'tool-call',
          id: ev.data?.id ?? `tc-${seq}`,
          name: ev.data?.name ?? 'remote_tool',
          arguments: JSON.stringify(ev.data?.args ?? {}),
        };
      }
      if (ev?.kind === 'exited') {
        if (finished) return null;
        finished = true;
        return {
          type: 'finish',
          finishReason: ev.data?.exit_code === 0 ? 'stop' : 'error',
          metadata: { run_id: run.run_id, native_session_id: nativeSid() },
        };
      }
      return null;
    };

    const onAbort = () => {
      aborted = true;
      void this.coordinator.controlAgentRun(this.principal, {
        op_id: `abort:${run.run_id}:${randomUUID()}`,
        run_id: run.run_id,
        command: 'interrupt',
      }).catch(err => console.warn('remote adapter abort failed', err)).finally(() => signalWake());
      signalWake();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    const unsub = this.coordinator.subscribe(run.run_id, ev => {
      if (!replayedDone) { liveBuffer.push(ev); return; }
      const chunk = toChunk(ev);
      if (chunk) push(chunk);
    });

    try {
      // Replay events emitted before subscription attached and merge with liveBuffer by seq (#59).
      const replayed = await this.coordinator.controlAgentRun(this.principal, {
        op_id: `attach:${run.run_id}`,
        run_id: run.run_id,
        command: 'attach',
        last_seq: 0,
      });
      const merged = [...(replayed.events ?? []), ...liveBuffer].sort(
        (a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0),
      );
      liveBuffer.length = 0;
      replayedDone = true;
      for (const ev of merged) {
        const chunk = toChunk(ev);
        if (chunk) {
          yield chunk;
          if (chunk.type === 'finish') return;
        }
      }
      if (!finished && replayed.run.state !== RunState.running) {
        finished = true;
        yield {
          type: 'finish',
          finishReason: replayed.run.state === RunState.completed ? 'stop' : 'error',
          metadata: { run_id: run.run_id, native_session_id: replayed.run.native_session_id },
        };
        return;
      }

      while (!finished && !aborted) {
        while (queue.length > 0) {
          const chunk = queue.shift();
          yield chunk;
          if (chunk.type === 'finish') return;
        }
        if (finished || aborted) break;
        await new Promise(resolve => { wake = resolve; });
      }
      while (queue.length > 0) {
        const chunk = queue.shift();
        yield chunk;
        if (chunk.type === 'finish') return;
      }
      if (!finished && aborted) {
        finished = true;
        yield {
          type: 'finish',
          finishReason: 'aborted',
          metadata: { run_id: run.run_id, native_session_id: nativeSid() },
        };
      }
    } finally {
      unsub();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Register the unified 4-external-backend remote adapter on dsh's ctx.llm (zero core fork). */
export function installRemoteBackendAdapter(ctx, deps) {
  const adapter = new RemoteBackendAdapter(deps);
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
