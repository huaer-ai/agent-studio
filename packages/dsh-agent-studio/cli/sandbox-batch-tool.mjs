// Zero-eval declarative multi-sandbox fan-out tool (`studio_sandbox_batch`) for DSH Super Agent (I3 safe).
import { requireThat } from '../store.mjs';
import {
  assertNotInWorkspaceSession, redactSubagentDiagnostic, sanitizeSubagentLabel,
} from './sandbox-subagent-helpers.mjs';

export const STUDIO_SANDBOX_BATCH_TOOL = 'studio_sandbox_batch';
const MAX_BATCH_TASKS = 32;

function buildDirectivePrefix(task) {
  const parts = [];
  for (const key of ['workspace', 'host', 'backend', 'model', 'reasoning_effort', 'timeout_ms']) {
    const val = task[key];
    if (val === undefined || val === null || val === '') continue;
    const str = String(val);
    const safe = /[\s"'\]]/.test(str) ? JSON.stringify(str) : str;
    parts.push(`${key}=${safe}`);
  }
  return parts.length > 0 ? `[studio-target: ${parts.join(' ')}]\n` : '';
}

/**
 * Zero-eval declarative multi-sandbox fan-out tool (`studio_sandbox_batch`).
 * Executes structured batches across remote hosts/sandboxes via `ctx.subagents` (`studio-sandbox`)
 * with bounded concurrency and ZERO central-host JS/Node code execution (I3 compliant).
 */
export function createSandboxBatchTool({ ctx, providerName = 'studio-sandbox', limits, router, acts, anchorsRoot, store, principal }) {
  return {
    name: STUDIO_SANDBOX_BATCH_TOOL,
    description: 'Run a declarative batch of independent tasks concurrently across remote Agent Studio hosts / --network none Docker sandboxes via the native studio-sandbox subagent provider (zero central-host code execution). Queues cleanly behind fleet maxConcurrentRuns and supports optional per-task JSON Schema structured outputs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array', minItems: 1, maxItems: MAX_BATCH_TASKS,
          items: {
            type: 'object', additionalProperties: false, required: ['prompt'],
            properties: {
              label: { type: 'string' }, workspace: { type: 'string' }, host: { type: 'string' },
              backend: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
              prompt: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 3600000 },
              output_schema: { type: 'object', additionalProperties: true },
            },
          },
        },
        max_concurrency: { type: 'integer', minimum: 1, maximum: 64 },
        stop_on_error: { type: 'boolean' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args, exec) {
      assertNotInWorkspaceSession({ acts, parent: exec?.agent, router, workingDirectory: ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory, anchorsRoot, store, principal });
      requireThat(args && typeof args === 'object' && Array.isArray(args.tasks) && args.tasks.length >= 1 && args.tasks.length <= MAX_BATCH_TASKS,
        'invalid-input', `tasks must be an array of 1..${MAX_BATCH_TASKS} task objects`);
      const parent = exec?.agent;
      requireThat(parent !== undefined, 'subagent-context-unavailable', 'studio_sandbox_batch requires a live parent agent');
      const subagents = ctx?.get?.('subagents') ?? ctx?.subagents;
      requireThat(subagents && typeof subagents.startActivation === 'function', 'subagent-provider-unavailable', 'dsh subagents service is not mounted');

      const cap = Math.max(1, Math.min(args.max_concurrency ?? limits.maxConcurrentRuns, limits.maxConcurrentRuns));
      const stopOnError = args.stop_on_error === true;
      const batchAc = new AbortController();
      const onParentAbort = () => batchAc.abort(exec.signal?.reason ?? 'batch aborted');
      if (exec?.signal?.aborted) batchAc.abort(exec.signal.reason);
      else exec?.signal?.addEventListener?.('abort', onParentAbort, { once: true });

      const results = new Array(args.tasks.length);
      let cursor = 0;
      const runOne = async idx => {
        const task = args.tasks[idx];
        const label = sanitizeSubagentLabel(task.label) ?? `batch-${idx + 1}`;
        if (batchAc.signal.aborted) { results[idx] = { index: idx, label, stop_reason: 'aborted', output: '', diagnostic: 'cancelled before start' }; return; }
        let activation;
        try {
          activation = await subagents.startActivation({
            provider: providerName,
            label,
            delivery: 'caller',
            parent,
            signal: batchAc.signal,
            prompt: [{ type: 'text', text: `${buildDirectivePrefix(task)}${String(task.prompt ?? '')}` }],
            ...(task.output_schema ? { outputSchema: task.output_schema } : {}),
          });
          const settled = await activation.result;
          const text = (settled.output ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
          results[idx] = {
            index: idx, label, run_id: activation.childId, stop_reason: settled.stopReason, output: text,
            ...(settled.structured !== undefined ? { structured: settled.structured } : {}),
            ...(settled.diagnostic ? { diagnostic: settled.diagnostic } : {}),
          };
          if (stopOnError && settled.stopReason !== 'completed') batchAc.abort('stop_on_error');
        } catch (err) {
          results[idx] = {
            index: idx, label, ...(activation?.childId ? { run_id: activation.childId } : {}),
            stop_reason: batchAc.signal.aborted ? 'aborted' : 'error', output: '',
            diagnostic: redactSubagentDiagnostic(err?.message ?? String(err)),
          };
          if (stopOnError) batchAc.abort('stop_on_error');
        } finally {
          if (activation?.dispose) {
            try {
              await activation.dispose();
            } catch (disposeErr) {
              if (results[idx] && !results[idx].diagnostic) {
                results[idx].diagnostic = redactSubagentDiagnostic(disposeErr?.message ?? String(disposeErr));
              }
            }
          }
        }
      };

      try {
        const workers = Array.from({ length: Math.min(cap, args.tasks.length) }, async () => {
          while (cursor < args.tasks.length) {
            const idx = cursor++;
            await runOne(idx);
          }
        });
        await Promise.all(workers);
      } finally {
        exec?.signal?.removeEventListener?.('abort', onParentAbort);
      }
      return {
        total: results.length,
        completed: results.filter(r => r?.stop_reason === 'completed').length,
        failed: results.filter(r => r?.stop_reason === 'error').length,
        aborted: results.filter(r => r?.stop_reason === 'aborted').length,
        results,
      };
    },
  };
}
