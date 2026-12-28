// Zero-eval declarative multi-sandbox fan-out tool (`studio_sandbox_batch`) for DSH Super Agent (I3 safe).
import { requireThat } from '../store.mjs';
import { assertNotInWorkspaceSession } from './sandbox-subagent-helpers.mjs';
import { aggregateBatchTotals, runSandboxDelegationTask } from './sandbox-delegation.mjs';
import { studioPresenters } from './tool-presentation.mjs';

export const STUDIO_SANDBOX_BATCH_TOOL = 'studio_sandbox_batch';
const MAX_BATCH_TASKS = 32;

/**
 * Zero-eval declarative multi-sandbox fan-out tool (`studio_sandbox_batch`).
 * Executes structured batches across remote hosts/sandboxes via `ctx.subagents` (`studio-sandbox`)
 * with bounded concurrency, optional per-task `isolation: 'worktree'` derivation, automatic
 * diff/usage enrichment, optional `:ro` Verifier gates, and ZERO central-host code execution (I3 compliant).
 */
export function createSandboxBatchTool({
  ctx, providerName = 'studio-sandbox', limits, router, acts, anchorsRoot, store, principal,
  workspaces, hosts, invoke, collectMetrics, slotTracker, coordinator,
}) {
  return {
    name: STUDIO_SANDBOX_BATCH_TOOL,
    description: 'Run a declarative batch of 1..32 independent tasks concurrently across remote Agent Studio hosts / --network none Docker sandboxes via the native studio-sandbox provider (zero central-host code execution). Supports per-task isolation="worktree" checkout derivation, automatic diff/usage summaries, optional JSON Schema output_schema, and optional physically :ro Verifier gates (verify=true).',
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
              isolation: { type: 'string', enum: ['shared', 'worktree'] },
              branch: { type: 'string' }, base_ref: { type: 'string' },
              worktree: { oneOf: [{ type: 'boolean' }, { type: 'object', additionalProperties: false, properties: { branch: { type: 'string' }, base_ref: { type: 'string' }, mode: { type: 'string', enum: ['sandbox-clone', 'host-worktree'] } } }] },
              prompt: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 3600000 },
              output_schema: { type: 'object', additionalProperties: true },
              verify: { type: 'boolean' }, verify_prompt: { type: 'string' }, cleanup_if_clean: { type: 'boolean' },
            },
          },
        },
        max_concurrency: { type: 'integer', minimum: 1, maximum: 64 },
        stop_on_error: { type: 'boolean' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    ...studioPresenters('studio_sandbox_batch'),
    async execute(args, exec) {
      assertNotInWorkspaceSession({
        acts, parent: exec?.agent, router,
        workingDirectory: ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory,
        anchorsRoot, store, principal,
      });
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
        const res = await runSandboxDelegationTask({
          task: args.tasks[idx],
          index: idx,
          fallbackLabel: `batch-${idx + 1}`,
          parent,
          signal: batchAc.signal,
          subagents,
          providerName,
          workspaces,
          hosts,
          router,
          principal,
          invoke,
          limits,
          collectMetrics,
          slotTracker,
          coordinator,
          store,
        });
        results[idx] = res;
        if (stopOnError && res.stop_reason !== 'completed') batchAc.abort('stop_on_error');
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
        totals: aggregateBatchTotals(results),
        results,
      };
    },
  };
}
