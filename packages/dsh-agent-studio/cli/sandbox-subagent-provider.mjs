// Phase 2 · Native `@deepseek-ai/dsh-subagent` external provider (`studio-sandbox`) +
// zero-eval declarative `studio_sandbox_batch` fan-out tool (I3 safe: zero central-host JS eval).
import { randomUUID } from 'node:crypto';
import { AgentBackend, StudioError, requireThat } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';
import {
  assertNotInWorkspaceSession, assertValidSandboxBackend, createSuperAgentSlotTracker,
  extractPromptText, extractStructuredJsonOutput, getStructuredSandboxTarget,
  normalizeSandboxBackend, normalizeStructuredSandboxTarget, parseStudioTargetDirective,
  redactSubagentDiagnostic, redactSubagentText, resolveSandboxWorkspace, sanitizeSubagentLabel,
} from './sandbox-subagent-helpers.mjs';

import { STUDIO_SANDBOX_BATCH_TOOL, createSandboxBatchTool } from './sandbox-batch-tool.mjs';
import { STUDIO_SANDBOX_DELEGATE_TOOL, createSandboxDelegateTool } from './sandbox-delegation.mjs';
import { STUDIO_SANDBOX_PIPELINE_TOOL, createSandboxPipelineTool } from './sandbox-pipeline-tool.mjs';
import { STUDIO_SANDBOX_REVIEW_LOOP_TOOL, createSandboxReviewLoopTool } from './sandbox-review-loop.mjs';

export {
  STUDIO_SANDBOX_BATCH_TOOL, createSandboxBatchTool,
  STUDIO_SANDBOX_DELEGATE_TOOL, createSandboxDelegateTool,
  STUDIO_SANDBOX_PIPELINE_TOOL, createSandboxPipelineTool,
  STUDIO_SANDBOX_REVIEW_LOOP_TOOL, createSandboxReviewLoopTool,
  extractStructuredJsonOutput, parseStudioTargetDirective, redactSubagentDiagnostic, redactSubagentText,
};
export const STUDIO_SANDBOX_PROVIDER_NAME = 'studio-sandbox';

const MAX_OUTPUT_CHARS = 256 * 1024;
const MAX_REPLAY_PAGES = 10;

function abortError(message = 'subagent execution aborted') {
  return new DOMException(message, 'AbortError');
}

function appendBounded(state, chunk) {
  if (!chunk) return;
  const remaining = MAX_OUTPUT_CHARS - state.text.length;
  if (remaining > 0) {
    state.text += chunk.slice(0, remaining);
    if (chunk.length > remaining) state.truncated = true;
  } else {
    state.truncated = true;
  }
}

/**
 * Create a spec-compliant `@deepseek-ai/dsh-subagent` external SubagentProvider named `'studio-sandbox'`.
 * Reuses Agent Studio's authenticated `agent.dispatch`/`agent.control` pipeline, D6-A/B lineage,
 * shared concurrency & USD budget caps, and #162 human-only approval boundaries.
 */
export function createStudioSandboxSubagentProvider({
  store, principal, workspaces, hosts, projects = null, router, acts, workingDirectory, anchorsRoot, coordinator, runLineage,
  invoke, limits, collectMetrics, slotTracker = createSuperAgentSlotTracker(), defaultBackend = AgentBackend.claudeCode,
}) {
  return {
    name: STUDIO_SANDBOX_PROVIDER_NAME,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: false, depthLimit: false },

    async start(request) {
      const signal = request?.signal;
      if (signal?.aborted) throw abortError('studio-sandbox subagent aborted before start');
      assertNotInWorkspaceSession({ acts, parent: request?.parent, router, workingDirectory, anchorsRoot, store, principal });

      const rawPrompt = extractPromptText(request?.prompt);
      requireThat(rawPrompt.trim().length > 0, 'invalid-input', 'studio-sandbox prompt must be non-empty');
      // CP-CLI-04: NEVER parse in-band `[studio-target: ...]` from untrusted prompt text.
      // Routing metadata comes strictly out-of-band via AsyncLocalStorage or structured `request.studioTarget`.
      const directive = getStructuredSandboxTarget() ?? normalizeStructuredSandboxTarget(request?.studioTarget);
      const ws = resolveSandboxWorkspace({ directive, cwd: request?.cwd, workspaces, hosts, router, principal });
      if (projects) {
        projects.assertWorkspaceHostAllowed?.(principal, ws, { workspaces, hosts });
        if (directive.project_id) {
          projects.assertSameProject?.(principal, { sourceProjectId: directive.project_id, targetWorkspaceId: ws.workspace_id, workspaces });
        }
      }
      const backend = assertValidSandboxBackend(
        normalizeSandboxBackend(directive.backend)
        || normalizeSandboxBackend(request?.agentOptions?.provider)
        || defaultBackend,
      );
      const model = (directive.model ?? request?.agentOptions?.model ?? '').trim();
      const reasoningEffort = (directive.reasoning_effort ?? request?.agentOptions?.reasoningEffort ?? '').trim();
      const finalPrompt = request?.outputSchema
        ? `${rawPrompt}\n\n[Structured Output Requirement]\nWhen finished, end your final response with a single \`\`\`json fenced code block containing a JSON object strictly matching this JSON Schema:\n${JSON.stringify(request.outputSchema)}\n`
        : rawPrompt;

      // Shared synchronous concurrency + USD budget enforcement BEFORE first await (zero burst TOCTOU, zero double-count).
      const opId = `subagent-${randomUUID()}`;
      const opKey = `${principal}:${opId}`;
      if (limits && typeof collectMetrics === 'function') {
        const m = collectMetrics();
        const occupied = m.activeRuns + slotTracker.unregisteredCount(coordinator);
        if (occupied >= limits.maxConcurrentRuns) {
          if (store) auditRpcFailure(store, { method: 'subagent.studio_sandbox', principal, code: 'super-agent-concurrency-limit' });
          throw new StudioError('super-agent-concurrency-limit',
            `Super Agent concurrency cap reached (${occupied}/${limits.maxConcurrentRuns} active runs); wait before spawning more sandbox subagents.`);
        }
        const effectiveCostUsd = Math.round(((m.fleetCostUsd ?? 0) + (m.fleetEstimatedCostUsd ?? 0)) * 1e6) / 1e6;
        if (limits.hardCostUsd > 0 && effectiveCostUsd >= limits.hardCostUsd) {
          if (store) auditRpcFailure(store, { method: 'subagent.studio_sandbox', principal, code: 'super-agent-budget-exceeded' });
          throw new StudioError('super-agent-budget-exceeded',
            `Super Agent fleet USD budget cap reached ($${effectiveCostUsd.toFixed(4)} >= $${limits.hardCostUsd}); ask the operator before spawning more sandbox subagents.`);
        }
      }

      const bestEffortInterrupt = async runId => {
        try {
          await invoke('agent.control', { op_id: `subagent-int-${randomUUID()}`, run_id: runId, command: 'interrupt' });
        } catch { /* run may already be terminal or gone */ }
      };

      const parentSessionId = request?.parent?.session?.id ?? request?.parent?.id;
      const label = sanitizeSubagentLabel(request?.label);
      const dispatchPayload = {
        op_id: opId,
        environment_id: ws.workspace_id,
        session_id: `subagent-${randomUUID()}`,
        backend,
        prompt: finalPrompt,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(typeof parentSessionId === 'string' && parentSessionId ? { parent_session_id: parentSessionId } : {}),
        ...(label ? { label } : {}),
      };

      const releaseSlot = slotTracker.acquire(opKey);
      let dispatched;
      try {
        dispatched = await invoke('agent.dispatch', dispatchPayload, signal);
      } catch (err) {
        if (signal?.aborted) throw abortError('studio-sandbox subagent aborted during dispatch');
        throw err;
      } finally {
        releaseSlot();
      }

      const runId = dispatched?.run_id ?? dispatched?.id;
      requireThat(typeof runId === 'string' && runId.length > 0, 'dispatch-failed', 'studio-sandbox dispatch did not return a run_id');

      if (signal?.aborted) {
        await bestEffortInterrupt(runId);
        throw abortError('studio-sandbox subagent aborted during startup');
      }

      const assistantBuf = { text: '', truncated: false };
      const stderrBuf = { text: '', truncated: false };
      let contiguousSeq = 0;
      const outOfOrderSeqs = new Set();
      let lastError = null;
      let settled = false;
      let resolveResult;
      const resultPromise = new Promise(resolve => { resolveResult = resolve; });
      let unsub = () => {};
      let unsubWs = () => {};
      let timeoutHandle = null;
      let interruptPromise = null;
      let disposePromise = null;

      const ensureInterrupted = () => (interruptPromise ??= bestEffortInterrupt(runId));

      const markSeqSeen = seq => {
        if (typeof seq !== 'number' || seq <= 0) return true;
        if (seq <= contiguousSeq || outOfOrderSeqs.has(seq)) return false;
        outOfOrderSeqs.add(seq);
        while (outOfOrderSeqs.has(contiguousSeq + 1)) { contiguousSeq += 1; outOfOrderSeqs.delete(contiguousSeq); }
        return true;
      };

      const buildOutputText = () => {
        const useAssistant = assistantBuf.text.trim().length > 0;
        const base = redactSubagentText(useAssistant ? assistantBuf.text : stderrBuf.text);
        const wasTruncated = useAssistant ? assistantBuf.truncated : stderrBuf.truncated;
        return wasTruncated ? `${base}\n… [output truncated]` : base;
      };

      const cleanupListeners = () => {
        if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
        signal?.removeEventListener?.('abort', onPostStartAbort);
        try { unsub(); } finally { unsub = () => {}; }
        try { unsubWs(); } finally { unsubWs = () => {}; }
      };

      const settle = ({ stopReason, diagnostic, errorMessage }) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const text = buildOutputText();
        const output = text ? [{ type: 'text', text }] : [];
        if (stopReason === 'completed' && request?.outputSchema) {
          const parsed = extractStructuredJsonOutput(text, request.outputSchema);
          if (parsed.ok) {
            resolveResult({ output, structured: parsed.value, stopReason: 'completed' });
            return;
          }
          resolveResult({
            output,
            stopReason: 'error',
            diagnostic: redactSubagentDiagnostic(`structured output validation failed: ${parsed.reason}`),
          });
          return;
        }
        const rawDiag = diagnostic ?? errorMessage ?? (stopReason === 'error' ? (lastError || stderrBuf.text || 'remote sandbox agent failed') : '');
        const safeDiag = rawDiag ? redactSubagentDiagnostic(rawDiag) : '';
        resolveResult({ output, stopReason, ...(safeDiag ? { diagnostic: safeDiag } : {}) });
      };

      const handleEvent = ev => {
        if (!ev || settled) return;
        if (!markSeqSeen(ev.seq)) return;
        const data = ev.data ?? {};
        if (ev.kind === 'assistant_delta') appendBounded(assistantBuf, String(data.text ?? data.delta ?? ''));
        else if (ev.kind === 'stdout') {
          const t = String(data.text ?? data.delta ?? '');
          if (t) appendBounded(assistantBuf, `${t}\n`);
        } else if (ev.kind === 'stderr') {
          const t = String(data.text ?? '');
          if (t) appendBounded(stderrBuf, `${t}\n`);
        } else if (ev.kind === 'error') {
          lastError = String(data.message ?? data.error ?? 'remote agent error');
        } else if (ev.kind === 'exited') {
          const exitCode = typeof data.exit_code === 'number' ? data.exit_code : null;
          const errMsg = typeof data.error === 'string' && data.error ? data.error : lastError;
          if (data.state === RunState.interrupted || data.state === 'cancelled') settle({ stopReason: 'aborted', diagnostic: errMsg || 'remote run interrupted' });
          else if (data.state === RunState.failed) settle({ stopReason: 'error', errorMessage: errMsg || `remote sandbox agent failed (exit ${exitCode ?? 'unknown'})` });
          else if (data.state === RunState.completed ? (exitCode === null || exitCode === 0) : exitCode === 0) settle({ stopReason: 'completed' });
          else settle({ stopReason: 'error', errorMessage: errMsg || `remote sandbox agent exited with code ${exitCode ?? 'unknown'}` });
        }
        // #162: approval_request events are intentionally NOT auto-approved here.
      };

      let replaying = true;
      const bufferedLive = [];
      const onLiveEvent = ev => {
        if (!ev || settled) return;
        if (replaying) { bufferedLive.push(ev); return; }
        handleEvent(ev);
      };

      const onPostStartAbort = () => {
        if (settled) return;
        void ensureInterrupted();
        settle({ stopReason: 'aborted', diagnostic: 'studio-sandbox subagent aborted by caller' });
      };

      if (typeof coordinator?.subscribe === 'function') unsub = coordinator.subscribe(runId, onLiveEvent);
      if (typeof workspaces?.onEvent === 'function') {
        unsubWs = workspaces.onEvent(ev => {
          if (ev?.workspace_id === ws.workspace_id && ev?.type === 'removed') {
            settle({ stopReason: 'error', diagnostic: `workspace ${ws.workspace_id} was removed while subagent was running` });
          }
        });
      }

      // Replay early events emitted during dispatch startup: journal replay & daemon attach isolated in separate try/catch.
      const replayEvents = [];
      let maxJournalSeq = 0;
      let journalTruncated = false;
      try {
        if (runLineage?.journal?.hasTables?.() && typeof runLineage.journal.replayEvents === 'function') {
          for (let page = 0; page < MAX_REPLAY_PAGES; page += 1) {
            const batch = runLineage.journal.replayEvents(principal, runId, { after_seq: maxJournalSeq, limit: 1000 });
            const items = Array.isArray(batch?.events) ? batch.events : [];
            for (const ev of items) {
              replayEvents.push(ev);
              if (typeof ev?.seq === 'number' && ev.seq > maxJournalSeq) maxJournalSeq = ev.seq;
              if (ev?.data?.truncated === true) journalTruncated = true;
            }
            if (!batch?.has_more || items.length === 0) break;
          }
        }
      } catch { /* fall back to daemon attach below */ }

      const needAttach = replayEvents.length === 0 || journalTruncated || (typeof dispatched?.last_seq === 'number' && dispatched.last_seq > maxJournalSeq);
      if (needAttach && !signal?.aborted) {
        try {
          const fromSeq = journalTruncated ? 0 : maxJournalSeq;
          const att = await invoke('agent.control', { op_id: `subagent-att-${randomUUID()}`, run_id: runId, command: 'attach', last_seq: fromSeq }, signal);
          if (Array.isArray(att?.events)) {
            if (journalTruncated) replayEvents.length = 0;
            replayEvents.push(...att.events);
          }
        } catch { /* live subscription remains active */ }
      }

      if (signal?.aborted) {
        cleanupListeners();
        await ensureInterrupted();
        throw abortError('studio-sandbox subagent aborted during startup');
      }

      const combined = [...replayEvents, ...bufferedLive].sort(
        (a, b) => (typeof a?.seq === 'number' ? a.seq : 0) - (typeof b?.seq === 'number' ? b.seq : 0),
      );
      replaying = false;
      bufferedLive.length = 0;
      for (const ev of combined) handleEvent(ev);

      if (!settled) {
        try {
          const cur = coordinator?.get?.(principal, runId) ?? dispatched;
          if (cur?.state === RunState.completed) settle({ stopReason: 'completed' });
          else if (cur?.state === RunState.interrupted) settle({ stopReason: 'aborted', diagnostic: cur.error || 'remote run interrupted' });
          else if (cur?.state === RunState.failed) settle({ stopReason: 'error', errorMessage: cur.error || 'remote sandbox agent failed' });
        } catch {
          settle({ stopReason: 'error', diagnostic: 'remote sandbox run no longer exists' });
        }
      }

      if (!settled) {
        signal?.addEventListener?.('abort', onPostStartAbort, { once: true });
        if (directive.timeout_ms) {
          timeoutHandle = setTimeout(() => {
            if (settled) return;
            void ensureInterrupted();
            settle({ stopReason: 'error', diagnostic: `studio-sandbox subagent timed out after ${directive.timeout_ms}ms` });
          }, directive.timeout_ms);
          timeoutHandle.unref?.();
        }
      }

      return {
        id: runId,
        result: resultPromise,
        dispose() {
          if (disposePromise) return disposePromise;
          disposePromise = (async () => {
            cleanupListeners();
            let active = false;
            try { active = coordinator?.get?.(principal, runId)?.state === RunState.running; } catch { active = !settled; }
            if (interruptPromise || (active && !settled)) await ensureInterrupted();
            settle({ stopReason: 'aborted', diagnostic: 'studio-sandbox subagent disposed' });
          })();
          return disposePromise;
        },
      };
    },
  };
}

/** Register the `studio-sandbox` SubagentProvider on `ctx.subagents` (effect-scoped, zero dsh core edits, N4). */
export function installStudioSandboxSubagentProvider(ctx, deps) {
  const state = { registered: false, error: null };
  ctx.inject(['subagents'], scope => {
    try {
      const provider = createStudioSandboxSubagentProvider(deps);
      const unregister = scope.subagents.registerProvider(provider);
      state.registered = true;
      state.error = null;
      scope.effect(() => () => {
        state.registered = false;
        unregister?.();
      });
    } catch (err) {
      state.registered = false;
      state.error = err?.message ?? String(err);
      ctx.logger?.warn?.('agent-studio: failed to register studio-sandbox subagent provider: %s', state.error);
    }
  });
  return { isRegistered: () => state.registered, getError: () => state.error };
}
