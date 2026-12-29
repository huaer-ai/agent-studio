import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createSuperAgentSlotTracker } from './sandbox-subagent-helpers.mjs';
import {
  STUDIO_SANDBOX_PROVIDER_NAME,
  createSandboxBatchTool,
  createStudioSandboxSubagentProvider,
  extractStructuredJsonOutput,
  installStudioSandboxSubagentProvider,
  parseStudioTargetDirective,
  redactSubagentDiagnostic,
} from './sandbox-subagent-provider.mjs';

function makeHarness({ workspacesList = [], hostsList = [], routerHit = null, activeRuns = 0, fleetCostUsd = 0, limits, actsCurrent } = {}) {
  const subs = new Map();
  const runs = new Map();
  const dispatches = [];
  const controls = [];
  let dispatchHook = null;
  let attachHook = null;

  const coordinator = {
    subscribe(runId, fn) {
      if (!subs.has(runId)) subs.set(runId, new Set());
      subs.get(runId).add(fn);
      return () => subs.get(runId)?.delete(fn);
    },
    get(_principal, runId) { return runs.get(runId); },
    list() { return [...runs.values()]; },
  };

  const emit = (runId, ev) => {
    const cur = runs.get(runId);
    if (cur && ev.kind === 'exited') {
      cur.state = ev.data?.state ?? (ev.data?.exit_code === 0 ? RunState.completed : RunState.failed);
      if (ev.data?.error) cur.error = ev.data.error;
    }
    for (const fn of subs.get(runId) ?? []) fn(ev);
  };

  let seqRun = 0;
  const invoke = async (method, payload) => {
    if (method === 'agent.dispatch') {
      dispatches.push(payload);
      if (dispatchHook) return dispatchHook(payload, { runs, emit });
      const run_id = `run-test-${++seqRun}`;
      const view = { run_id, environment_id: payload.environment_id, session_id: payload.session_id, backend: payload.backend, state: RunState.running, last_seq: 0 };
      runs.set(run_id, view);
      return view;
    }
    if (method === 'agent.control') {
      controls.push(payload);
      if (payload.command === 'attach') {
        if (attachHook) return attachHook(payload, { runs, emit });
        return { run: runs.get(payload.run_id), events: [] };
      }
      if (payload.command === 'interrupt') {
        const r = runs.get(payload.run_id);
        if (r && r.state === RunState.running) r.state = RunState.interrupted;
        return { run: r, state: RunState.interrupted, interrupted: true };
      }
      return { ok: true };
    }
    throw new Error(`unexpected rpc ${method}`);
  };

  const provider = createStudioSandboxSubagentProvider({
    principal: 'owner-1',
    workspaces: {
      list: () => workspacesList,
      byAnchor: (_p, anchor) => workspacesList.find(w => w.anchor_path === anchor),
    },
    hosts: { list: () => hostsList },
    router: { locate: cwd => (routerHit && cwd === routerHit.cwd ? routerHit : undefined) },
    acts: actsCurrent ? { current: () => actsCurrent() } : undefined,
    coordinator,
    invoke,
    limits,
    collectMetrics: () => ({
      activeRuns: activeRuns + [...runs.values()].filter(r => r.state === RunState.running).length,
      fleetCostUsd,
    }),
  });

  return {
    provider, coordinator, runs, dispatches, controls, emit,
    setDispatchHook(fn) { dispatchHook = fn; },
    setAttachHook(fn) { attachHook = fn; },
  };
}

describe('Phase 2 · studio-sandbox native dsh-subagent Provider', () => {
  it('parses [studio-target: ...] directives strictly and rejects malformed/unknown keys', () => {
    const parsed = parseStudioTargetDirective('[studio-target: workspace="my sandbox" backend=harness:grok-build model=grok-code timeout_ms=5000]\nFix tests');
    assert.deepEqual(parsed.directive, { workspace: 'my sandbox', backend: 'harness:grok-build', model: 'grok-code', timeout_ms: 5000 });
    assert.equal(parsed.prompt, 'Fix tests');

    const plain = parseStudioTargetDirective('Run unit tests');
    assert.deepEqual(plain.directive, {});
    assert.equal(plain.prompt, 'Run unit tests');

    assert.throws(() => parseStudioTargetDirective('[studio-target: unknown=1]\nhello'), /unknown studio-target key/);
    assert.throws(() => parseStudioTargetDirective('[studio-target: workspace=w1 env=w2]\nhello'), /duplicate studio-target key/);
    assert.throws(() => parseStudioTargetDirective('[studio-target: workspace=w1\nhello'), /unterminated/);
    assert.throws(() => parseStudioTargetDirective('[studio-target: timeout_ms=50]\nhello'), /timeout_ms/);
    assert.throws(() => parseStudioTargetDirective('[studio-target: workspace=w1]\n   '), /non-empty/);
  });

  it('redacts secrets and caps diagnostic cleanly at <= 4096 UTF-8 bytes without splitting multibyte chars', () => {
    const raw = `fail Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload sk-abc1234567890xyz ghp_1234567890abcdefghij123456 api_key=supersecret99 ${'中'.repeat(2000)}`;
    const safe = redactSubagentDiagnostic(raw);
    assert.ok(Buffer.byteLength(safe, 'utf8') <= 4096);
    assert.doesNotMatch(safe, /eyJhbGciOi/);
    assert.doesNotMatch(safe, /sk-abc1234567890xyz/);
    assert.doesNotMatch(safe, /ghp_1234567890/);
    assert.doesNotMatch(safe, /supersecret99/);
    assert.ok(safe.includes('[REDACTED]'));
    assert.ok(!safe.includes('\uFFFD'), 'must not produce UTF-8 replacement char');
  });

  it('resolves workspace targets across directive, host, cwd anchor, and single-ready fallback (fail-closed when ambiguous)', async () => {
    const ws1 = { workspace_id: 'ws-1', name: 'api', host_id: 'h-1', state: 'ready', tombstone: false, anchor_path: '/anchors/ws-1/api' };
    const ws2 = { workspace_id: 'ws-2', name: 'web', host_id: 'h-2', state: 'ready', tombstone: false, anchor_path: '/anchors/ws-2/web' };
    const wsDown = { workspace_id: 'ws-3', name: 'down', host_id: 'h-2', state: 'suspended', tombstone: false, anchor_path: '/anchors/ws-3/down' };
    const hostsList = [{ host_id: 'h-1', name: 'gpu-1' }, { host_id: 'h-2', name: 'arm-2' }];

    // Ambiguous multiple ready workspaces without directive or anchor cwd -> fail-closed
    const amb = makeHarness({ workspacesList: [ws1, ws2, wsDown], hostsList });
    await assert.rejects(
      () => amb.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'do work' }], parent: { id: 'sess-p' }, signal: new AbortController().signal }),
      /multiple ready workspaces/,
    );

    // In-band `[studio-target: ...]` in untrusted prompt text MUST NOT hijack workspace routing (CP-CLI-04)!
    await assert.rejects(
      () => amb.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: '[studio-target: host=gpu-1] Run lint' }], parent: { id: 'sess-p' }, signal: new AbortController().signal }),
      /multiple ready workspaces/,
    );

    // Explicit structured host target resolves unique ready workspace on host h-1 + passes studio:codex -> codex
    const run = await amb.provider.start({
      cwd: '/tmp',
      label: 'check\napi',
      studioTarget: { host: 'gpu-1' },
      prompt: [{ type: 'text', text: 'Run lint' }],
      agentOptions: { provider: 'studio:codex', model: 'gpt-5', reasoningEffort: 'high' },
      parent: { id: 'sess-p' },
      signal: new AbortController().signal,
    });
    assert.equal(amb.dispatches[0].environment_id, 'ws-1');
    assert.equal(amb.dispatches[0].backend, 'codex');
    assert.equal(amb.dispatches[0].model, 'gpt-5');
    assert.equal(amb.dispatches[0].reasoning_effort, 'high');
    assert.equal(amb.dispatches[0].parent_session_id, 'sess-p');
    assert.equal(amb.dispatches[0].label, 'check api');
    assert.equal(amb.dispatches[0].prompt, 'Run lint');
    amb.emit(run.id, { seq: 1, kind: 'assistant_delta', data: { text: 'all green' } });
    amb.emit(run.id, { seq: 2, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
    const res = await run.result;
    assert.equal(res.stopReason, 'completed');
    assert.deepEqual(res.output, [{ type: 'text', text: 'all green' }]);

    // Non-ready workspace fails closed
    await assert.rejects(
      () => amb.provider.start({ cwd: '/tmp', studioTarget: { workspace: 'ws-3' }, prompt: [{ type: 'text', text: 'hi' }], parent: { id: 'sess-p' }, signal: new AbortController().signal }),
      /not ready/,
    );

    // Anchor cwd resolution works without directive even when multiple workspaces exist
    const byCwd = makeHarness({ workspacesList: [ws1, ws2], hostsList, routerHit: { cwd: '/anchors/ws-2/web', anchor: '/anchors/ws-2/web' } });
    const run2 = await byCwd.provider.start({ cwd: '/anchors/ws-2/web', prompt: [{ type: 'text', text: 'test web' }], parent: { id: 'sess-p' }, signal: new AbortController().signal });
    assert.equal(byCwd.dispatches[0].environment_id, 'ws-2');
    await run2.dispose();
  });

  it('prevents parallel() burst TOCTOU concurrency races, enforces USD budget, and blocks workspace-session escape', async () => {
    const ws = { workspace_id: 'ws-1', name: 'box', host_id: 'h-1', state: 'ready', tombstone: false };
    const h = makeHarness({ workspacesList: [ws], limits: { maxConcurrentRuns: 2, hardCostUsd: 10 } });
    const resolvers = [];
    h.setDispatchHook(payload => new Promise(resolve => {
      resolvers.push(() => {
        const run_id = `run-burst-${resolvers.length}`;
        const view = { run_id, environment_id: payload.environment_id, state: RunState.running, last_seq: 0 };
        h.runs.set(run_id, view);
        resolve(view);
      });
    }));

    // Launch 4 concurrent starts in the exact same tick; ONLY 2 may enter dispatch!
    const ac = new AbortController();
    const settledPromise = Promise.allSettled([1, 2, 3, 4].map(i => h.provider.start({
      cwd: '/tmp', prompt: [{ type: 'text', text: `task ${i}` }], parent: { id: 'p' }, signal: ac.signal,
    })));
    await new Promise(r => setTimeout(r, 10));
    assert.equal(resolvers.length, 2, 'only 2 concurrent starts should bypass synchronous pendingStarts slot guard');
    while (resolvers.length) resolvers.shift()();
    const settled = await settledPromise;
    assert.equal(settled.filter(s => s.status === 'fulfilled').length, 2);
    assert.equal(settled.filter(s => s.status === 'rejected' && s.reason?.code === 'super-agent-concurrency-limit').length, 2);
    for (const s of settled) if (s.status === 'fulfilled') await s.value.dispose();

    // USD budget exceeded blocks start
    const overBudget = makeHarness({ workspacesList: [ws], fleetCostUsd: 12.5, limits: { maxConcurrentRuns: 4, hardCostUsd: 10 } });
    await assert.rejects(
      () => overBudget.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'hi' }], parent: { id: 'p' }, signal: ac.signal }),
      err => err?.code === 'super-agent-budget-exceeded',
    );

    // Inside workspace session -> forbidden
    const escaped = makeHarness({ workspacesList: [ws], actsCurrent: () => ({ anchor: '/anchors/ws-1' }) });
    await assert.rejects(
      () => escaped.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'hi' }], parent: { id: 'p' }, signal: ac.signal }),
      err => err?.code === 'forbidden-in-workspace-session',
    );
  });

  it('orders attach replay + live buffered events monotonically, validates outputSchema, and enforces #162 (no self-approve)', async () => {
    const ws = { workspace_id: 'ws-1', name: 'box', host_id: 'h-1', state: 'ready', tombstone: false };
    const h = makeHarness({ workspacesList: [ws] });
    // Simulate seq=2 arriving live BEFORE attach resolves with [seq=1, seq=2]
    h.setAttachHook(async (payload, { emit }) => {
      emit(payload.run_id, { seq: 2, kind: 'assistant_delta', data: { text: '```json\n{"ok":true,"count":3}\n```' } });
      return {
        run: h.runs.get(payload.run_id),
        events: [
          { seq: 1, kind: 'assistant_delta', data: { text: 'Summary:\n' } },
          { seq: 2, kind: 'assistant_delta', data: { text: '```json\n{"ok":true,"count":3}\n```' } },
        ],
      };
    });

    const schema = {
      type: 'object',
      required: ['ok', 'count'],
      additionalProperties: false,
      properties: { ok: { type: 'boolean' }, count: { type: 'integer' } },
    };
    const run = await h.provider.start({
      cwd: '/tmp', prompt: [{ type: 'text', text: 'analyze' }], outputSchema: schema, parent: { id: 'p' }, signal: new AbortController().signal,
    });
    // #162: approval_request arrives -> provider MUST NOT call agent.control approve!
    h.emit(run.id, { seq: 3, kind: 'approval_request', data: { approval_id: 'ap-9' } });
    assert.ok(!h.controls.some(c => c.command === 'approve'), 'studio-sandbox must NEVER auto-approve (#162)');
    h.emit(run.id, { seq: 4, kind: 'exited', data: { state: 'completed', exit_code: 0 } });

    const res = await run.result;
    assert.equal(res.stopReason, 'completed');
    assert.deepEqual(res.structured, { ok: true, count: 3 });
    assert.ok(res.output[0].text.startsWith('Summary:\n'), 'seq=1 must precede seq=2');

    // Invalid structured output resolves with stopReason='error' via live provider.start()
    h.setAttachHook(null);
    const badRun = await h.provider.start({
      cwd: '/tmp', prompt: [{ type: 'text', text: 'bad json' }], outputSchema: schema, parent: { id: 'p' }, signal: new AbortController().signal,
    });
    h.emit(badRun.id, { seq: 1, kind: 'assistant_delta', data: { text: '```json\n{"ok":"nope","extra":1}\n```' } });
    h.emit(badRun.id, { seq: 2, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
    const badRes = await badRun.result;
    assert.equal(badRes.stopReason, 'error');
    assert.equal(badRes.structured, undefined);
    assert.match(badRes.diagnostic ?? '', /structured output validation failed/);

    // Secret redaction applies to assistant output, stderr fallback, AND structured JSON fields!
    const secRun = await h.provider.start({
      cwd: '/tmp', prompt: [{ type: 'text', text: 'secrets' }],
      outputSchema: { type: 'object', required: ['note'], properties: { note: { type: 'string' } } },
      parent: { id: 'p' }, signal: new AbortController().signal,
    });
    h.emit(secRun.id, { seq: 1, kind: 'assistant_delta', data: { text: 'leaked sk-secret1234567890 and https://alice:hunter2@git.example.com\n```json\n{"note":"Bearer abcdef1234567890"}\n```' } });
    h.emit(secRun.id, { seq: 2, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
    const secRes = await secRun.result;
    assert.equal(secRes.stopReason, 'completed');
    assert.doesNotMatch(secRes.output[0].text, /sk-secret1234567890|hunter2|abcdef1234567890/);
    assert.doesNotMatch(secRes.structured.note, /abcdef1234567890/);
    assert.ok(secRes.structured.note.includes('[REDACTED]'));

    const bad = extractStructuredJsonOutput('```json\n{"ok":"nope","extra":1}\n```', schema);
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /count is required|must be a boolean|not allowed/);
  });

  it('honors pre-start abort, during-dispatch abort, post-start abort, timeout_ms, and idempotent dispose()', async () => {
    const ws = { workspace_id: 'ws-1', name: 'box', host_id: 'h-1', state: 'ready', tombstone: false };
    const h = makeHarness({ workspacesList: [ws] });

    // 1) Pre-start abort -> zero dispatches
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => h.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'hi' }], parent: { id: 'p' }, signal: preAc.signal }),
      err => err?.name === 'AbortError',
    );
    assert.equal(h.dispatches.length, 0);

    // 2) Abort during dispatch -> interrupts created run and rejects start()
    const midAc = new AbortController();
    h.setDispatchHook(async payload => {
      const run_id = 'run-mid-abort';
      const view = { run_id, environment_id: payload.environment_id, state: RunState.running, last_seq: 0 };
      h.runs.set(run_id, view);
      midAc.abort();
      return view;
    });
    await assert.rejects(
      () => h.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'hi' }], parent: { id: 'p' }, signal: midAc.signal }),
      err => err?.name === 'AbortError',
    );
    assert.ok(h.controls.some(c => c.run_id === 'run-mid-abort' && c.command === 'interrupt'));

    // 3) Post-start abort -> interrupts and resolves stopReason='aborted'
    h.setDispatchHook(null);
    const postAc = new AbortController();
    const run = await h.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'long task' }], parent: { id: 'p' }, signal: postAc.signal });
    postAc.abort();
    const abortedRes = await run.result;
    assert.equal(abortedRes.stopReason, 'aborted');
    assert.ok(h.controls.some(c => c.run_id === run.id && c.command === 'interrupt'));

    // 4) Idempotent dispose() interrupts active run once and resolves identically
    const run2 = await h.provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'disposable' }], parent: { id: 'p' }, signal: new AbortController().signal });
    const beforeInt = h.controls.filter(c => c.run_id === run2.id && c.command === 'interrupt').length;
    await Promise.all([run2.dispose(), run2.dispose(), run2.dispose()]);
    const afterInt = h.controls.filter(c => c.run_id === run2.id && c.command === 'interrupt').length;
    assert.equal(afterInt - beforeInt, 1, 'idempotent dispose() must interrupt remote run at most once');
    assert.equal((await run2.result).stopReason, 'aborted');

    // 4b) timeout_ms expiry interrupts active run and resolves stopReason='error'
    const runTimeout = await h.provider.start({
      cwd: '/tmp',
      studioTarget: { timeout_ms: 1000 },
      prompt: [{ type: 'text', text: 'slow task' }],
      parent: { id: 'p' },
      signal: new AbortController().signal,
    });
    const timedOutRes = await runTimeout.result;
    assert.equal(timedOutRes.stopReason, 'error');
    assert.match(timedOutRes.diagnostic ?? '', /timed out after 1000ms/);
    assert.ok(h.controls.some(c => c.run_id === runTimeout.id && c.command === 'interrupt'));

    // 5) Provider registration lifecycle via installStudioSandboxSubagentProvider
    let unregistered = false;
    let registeredProvider = null;
    const mockCtx = {
      inject(deps, fn) {
        assert.deepEqual(deps, ['subagents']);
        const effects = [];
        fn({
          subagents: { registerProvider: p => { registeredProvider = p; return () => { unregistered = true; }; } },
          effect: e => effects.push(e()),
        });
        this._cleanup = () => effects.forEach(c => c());
      },
    };
    const handle = installStudioSandboxSubagentProvider(mockCtx, { principal: 'owner-1', workspaces: { list: () => [ws] }, coordinator: h.coordinator, invoke: async () => ({}) });
    assert.equal(handle.isRegistered(), true);
    assert.equal(registeredProvider.name, STUDIO_SANDBOX_PROVIDER_NAME);
    mockCtx._cleanup();
    assert.equal(handle.isRegistered(), false);
    assert.equal(unregistered, true);
  });

  it('replays from real SQLite RunJournal.replayEvents, awaits interrupt on dispose(), and runs studio_sandbox_batch cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-sb-journal-'));
    const store = new Store(join(dir, 'studio.sqlite'), 'owner-1');
    const lineage = new RunLineageStore({ store });
    try {
      const ws = { workspace_id: 'ws-1', name: 'box', host_id: 'h-1', state: 'ready', tombstone: false };
      let interruptDone = false;
      const runs = new Map();
      const subs = new Map();
      const coordinator = {
        runs,
        dispatchOps: new Map(),
        subscribe: (id, fn) => { if (!subs.has(id)) subs.set(id, new Set()); subs.get(id).add(fn); return () => subs.get(id)?.delete(fn); },
        get: (_p, id) => runs.get(id),
        list: () => [...runs.values()],
      };
      let n = 0;
      const invoke = async (method, payload) => {
        if (method === 'agent.dispatch') {
          const run_id = `run-j-${++n}`;
          const view = { run_id, environment_id: payload.environment_id, session_id: payload.session_id, backend: payload.backend, state: RunState.running, last_seq: 0 };
          runs.set(run_id, view);
          coordinator.dispatchOps.set(`owner-1:${payload.op_id}`, { run_id });
          if (payload.prompt.includes('fast-journal')) {
            lineage.recordDispatched('owner-1', { ...view, last_seq: 2 });
            lineage.recordEvent(run_id, { seq: 1, kind: 'assistant_delta', data: { text: 'from-sqlite-journal' } });
            lineage.recordEvent(run_id, { seq: 2, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
            view.state = RunState.completed;
            view.last_seq = 2;
          }
          return { ...view };
        }
        if (method === 'agent.control' && payload.command === 'interrupt') {
          await new Promise(r => setTimeout(r, 40));
          const target = runs.get(payload.run_id);
          if (target) target.state = RunState.interrupted;
          interruptDone = true;
          return { state: 'interrupted', interrupted: true };
        }
        return { run: runs.get(payload.run_id), events: [] };
      };

      const slotTracker = createSuperAgentSlotTracker();
      const provider = createStudioSandboxSubagentProvider({
        store, principal: 'owner-1', workspaces: { list: () => [ws] }, coordinator, runLineage: lineage,
        invoke, limits: { maxConcurrentRuns: 2, hardCostUsd: 10 }, slotTracker,
        collectMetrics: () => ({ activeRuns: [...runs.values()].filter(r => r.state === RunState.running).length, fleetCostUsd: 0 }),
      });

      // 1) Real SQLite RunJournal.replayEvents captures startup events that completed before subscribe()
      const fastRun = await provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'fast-journal' }], parent: { id: 'p' }, signal: new AbortController().signal });
      const fastRes = await fastRun.result;
      assert.equal(fastRes.stopReason, 'completed');
      assert.equal(fastRes.output[0].text, 'from-sqlite-journal');

      // 2) Post-start abort + dispose() MUST wait for in-flight interrupt RPC (teardown barrier!)
      const ac = new AbortController();
      const slowRun = await provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'slow-cancel' }], parent: { id: 'p' }, signal: ac.signal });
      ac.abort();
      await slowRun.result;
      await slowRun.dispose();
      assert.equal(interruptDone, true, 'dispose() must await in-flight remote interrupt completion');

      // 3) Zero-eval studio_sandbox_batch runs tasks via ctx.subagents with bounded concurrency
      const batchTool = createSandboxBatchTool({
        ctx: {
          subagents: {
            async startActivation(spec) {
              const r = await provider.start({ cwd: '/tmp', prompt: spec.prompt, label: spec.label, parent: spec.parent, signal: spec.signal, outputSchema: spec.outputSchema });
              return { childId: r.id, name: spec.label, result: r.result, dispose: r.dispose };
            },
          },
        },
        limits: { maxConcurrentRuns: 2, hardCostUsd: 10 },
        principal: 'owner-1',
      });
      const batchOut = await batchTool.execute({
        tasks: [
          { label: 't1', prompt: 'fast-journal 1' },
          { label: 't2', prompt: 'fast-journal 2' },
          { label: 't3', prompt: 'fast-journal 3' },
        ],
        max_concurrency: 2,
      }, { agent: { id: 'p' }, signal: new AbortController().signal });
      assert.equal(batchOut.total, 3);
      assert.equal(batchOut.completed, 3);
      assert.equal(batchOut.results[2].output, 'from-sqlite-journal');
    } finally {
      lineage.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
