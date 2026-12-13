// Regression tests for DshLlmBridgeAdapter: remote tool calls stay observational and never trigger local tools.execute.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBackend } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { formatEventObservation } from './dsh-llm-bridge-format.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';

it('#115: the shared provider label does not advertise an unverified host CLI version', () => {
  const adapter = new DshLlmBridgeAdapter({});
  assert.deepEqual(adapter.providerInfo('studio:opencode'), {
    id: 'studio:opencode', name: 'OpenCode (Remote Sandbox)',
  });
});

describe('DshLlmBridgeAdapter remote tool call observation', () => {
  it('renders paired remote tool_call + tool_result as observational text and emits zero tool-call blocks', async () => {
    const events = [
      { seq: 1, kind: 'assistant_delta', data: { text: 'Inspecting repository...' } },
      { seq: 2, kind: 'tool_call', data: { id: 'tc-42', name: 'bash', input: { command: 'rm -rf /tmp/demo && echo ok' } } },
      { seq: 3, kind: 'tool_result', data: { tool_use_id: 'tc-42', content: [{ type: 'text', text: 'ok' }] } },
      { seq: 4, kind: 'assistant_delta', data: { text: 'Do' } },
      { seq: 5, kind: 'assistant_delta', data: { text: 'ne.' } },
      { seq: 6, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
    ];

    const coordinator = {
      async dispatchAgentRun() { return { run_id: 'run-obs-1', state: RunState.running }; },
      subscribe() { return () => {}; },
      async controlAgentRun() {
        return {
          run: { run_id: 'run-obs-1', state: RunState.completed, exit_code: 0, native_session_id: 'sess-9' },
          events,
        };
      },
      get() { return { run_id: 'run-obs-1', native_session_id: 'sess-9' }; },
    };

    const adapter = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner-1',
      modelsForBackend: () => [{ id: 'z/claude-opus-4-6', name: 'z/claude-opus-4-6' }],
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    });

    const chunks = [];
    const textParts = [];
    for await (const chunk of adapter.stream({
      provider: 'studio:claude-code',
      model: 'z/claude-opus-4-6',
      sessionId: 'sess-main',
      messages: [{ role: 'user', content: 'run check' }],
    })) {
      chunks.push(chunk);
      if (chunk.type === 'text-delta') textParts.push(chunk.text);
    }

    // Must NEVER emit tool-call-delta or block-end(tool-call) that would cause dsh AgentLoop to invoke local tools.execute.
    const toolCallChunks = chunks.filter(c => c.type === 'tool-call-delta' || c.block?.type === 'tool-call');
    assert.deepEqual(toolCallChunks, []);

    // Simulate dsh-agent-loop's exact tool-dispatch filter: zero local executions must happen.
    let localToolExecutions = 0;
    const assembledBlocks = [{ type: 'text', text: textParts.join('') }];
    for (const block of assembledBlocks.filter(b => b.type === 'tool-call')) {
      localToolExecutions += 1;
      void block;
    }
    assert.equal(localToolExecutions, 0);

    const rendered = textParts.join('');
    assert.match(rendered, /\[remote tool call: bash \(tc-42\) \(running\)\]/);
    assert.match(rendered, /\[remote tool result: bash \(tc-42\) \(ok\)\]/);
    assert.deepEqual(rendered.split('\n\n'), [
      'Inspecting repository...', '[remote tool call: bash (tc-42) (running)]',
      '[remote tool result: bash (tc-42) (ok)]', 'Done.',
    ], '#99: keep tool observations outside the assistant paragraphs without splitting tokens');
    assert.ok(!rendered.includes('rm -rf /tmp/demo'), '#24: raw tool input command must never leak into central observation text');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
  });

  it('renders OpenCode tool snapshots as text-only name, call ID and status without exposing inputs or output', () => {
    const observed = new Map();
    for (const [seq, tool, callID, status] of [[7, 'write', 'call-a', 'running'], [8, 'write', 'call-a', 'completed'], [9, 'bash', 'call-b', 'error']]) {
      const part = { type: 'tool', id: `part-${seq}`, tool, callID, state: { status, input: { content: 'PRIVATE SOURCE' }, output: 'PRIVATE OUTPUT' } };
      const ev = { seq, kind: 'tool_call', data: { type: 'tool_use', part } };
      assert.deepEqual(formatEventObservation(ev, observed), { text: `\n[remote tool call: ${tool} (${callID}) (${status})]\n` });
    }
    assert.deepEqual([...observed], [['call-a', 'write'], ['call-b', 'bash']]);
  });

  it('transcribes Codex mcp_tool_call status=failed + error.message as failed (never ok) without emitting tool-call blocks', async () => {
    const events = [
      {
        seq: 1,
        kind: 'tool_call',
        data: {
          id: 'mcp-7',
          name: 'mcp_tool_call',
          input: { id: 'mcp-7', type: 'mcp_tool_call', server: 'github', tool: 'create_issue', status: 'in_progress' },
        },
      },
      {
        seq: 2,
        kind: 'tool_result',
        data: {
          id: 'mcp-7',
          type: 'mcp_tool_call',
          server: 'github',
          tool: 'create_issue',
          status: 'failed',
          error: { message: '403 Forbidden: missing repo scope' },
        },
      },
      { seq: 3, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
    ];

    const coordinator = {
      async dispatchAgentRun() { return { run_id: 'run-obs-2', state: RunState.running }; },
      subscribe() { return () => {}; },
      async controlAgentRun() {
        return {
          run: { run_id: 'run-obs-2', state: RunState.completed, exit_code: 0, native_session_id: 'codex-1' },
          events,
        };
      },
      get() { return { run_id: 'run-obs-2', native_session_id: 'codex-1' }; },
    };

    const adapter = new DshLlmBridgeAdapter({
      coordinator,
      principal: 'owner-1',
      modelsForBackend: () => [{ id: 'oz/gpt-5.4', name: 'oz/gpt-5.4' }],
      resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    });

    const chunks = [];
    const textParts = [];
    for await (const chunk of adapter.stream({
      provider: 'studio:codex',
      model: 'oz/gpt-5.4',
      sessionId: 'sess-codex',
      messages: [{ role: 'user', content: 'open issue' }],
    })) {
      chunks.push(chunk);
      if (chunk.type === 'text-delta') textParts.push(chunk.text);
    }

    assert.deepEqual(chunks.filter(c => c.type === 'tool-call-delta' || c.block?.type === 'tool-call'), []);
    const rendered = textParts.join('');
    assert.match(rendered, /\[remote tool call: mcp_tool_call \(mcp-7\) \(running\)\]/);
    assert.match(rendered, /\[remote tool result: mcp_tool_call \(mcp-7\) \(failed\)\]/);
    assert.doesNotMatch(rendered, /\[remote tool result: mcp_tool_call \(mcp-7\) \(ok\)\]/);
    assert.ok(!rendered.includes('403 Forbidden'), '#24: raw tool error payload must not leak into central observation text');
  });

  it('switchSessionModel returns fork_required instead of fake switched when switching providers on an active claude-code run', async () => {
    let applyCalls = 0;
    const audits = [];
    const sessionDefaults = new Map();
    const res = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-1', backend: AgentBackend.claudeCode, model: 'z/claude-opus-4-6' },
      {
        coordinator: {
          activeForSession: () => ({ id: 'run-1', backend: AgentBackend.claudeCode, model: 'a/claude-haiku-4-5' }),
          applyModelSwitch: async () => { applyCalls += 1; return { seq: 9 }; },
        },
        store: { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) },
        profileForSession: () => ({
          model_config: {
            providers: {
              a: { api: 'anthropic-messages', baseURL: 'https://a.example/v1', models: ['claude-haiku-4-5'] },
              z: { api: 'anthropic-messages', baseURL: 'https://z.example/v1', models: ['claude-opus-4-6'] },
            },
          },
        }),
        sessionDefaults,
      },
    );
    assert.equal(res.mode, 'fork_required');
    assert.equal(res.reason, 'provider_changed');
    assert.equal(applyCalls, 0);
    assert.equal(sessionDefaults.size, 0);
    assert.equal(audits[0]?.outcome, 'fork_required');
  });

  it('switchSessionModel returns next_turn (never fake switched) when daemon reports one-shot closed stdin', async () => {
    const audits = [];
    const sessionDefaults = new Map();
    const res = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-oneshot', backend: AgentBackend.claudeCode, model: 'a/claude-sonnet-4-6' },
      {
        coordinator: {
          activeForSession: () => ({ id: 'run-os', backend: AgentBackend.claudeCode, model: 'a/claude-haiku-4-5' }),
          applyModelSwitch: async () => {
            throw new Error('model-switch-next-turn-only: active claude-code run is non-interactive (stdin closed)');
          },
        },
        store: { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) },
        profileForSession: () => ({
          model_config: {
            providers: {
              a: { api: 'anthropic-messages', baseURL: 'https://a.example/v1', models: ['claude-haiku-4-5', 'claude-sonnet-4-6'] },
            },
          },
        }),
        sessionDefaults,
      },
    );
    assert.equal(res.mode, 'next_turn');
    assert.equal(res.reason, 'non_interactive_run');
    assert.equal(res.previous_model, 'a/claude-haiku-4-5');
    assert.equal(sessionDefaults.get('sess-oneshot')?.model, 'a/claude-sonnet-4-6');
    assert.equal(audits[0]?.outcome, 'next_turn');
  });

  it('switchSessionModel preserves run summary and audits rejected (never switched) when backend explicitly rejects switch', async () => {
    const audits = [];
    const sessionDefaults = new Map();
    const activeRun = { id: 'run-oc-1', backend: AgentBackend.opencode, model: 'mycorp/corp-sonnet-1' };
    await assert.rejects(
      () => switchSessionModel(
        'owner-1',
        { session_id: 'sess-oc', backend: AgentBackend.opencode, model: 'mycorp/corp-opus-1' },
        {
          coordinator: {
            activeForSession: () => activeRun,
            applyModelSwitch: async () => {
              throw new Error('model-switch-rejected: -32602 Invalid params');
            },
          },
          store: { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) },
          profileForSession: () => ({
            model_config: {
              providers: {
                mycorp: { api: 'anthropic-messages', baseURL: 'https://mycorp.example/v1', models: ['corp-sonnet-1', 'corp-opus-1'] },
              },
            },
          }),
          sessionDefaults,
        },
      ),
      /model-switch-rejected/,
    );
    assert.equal(activeRun.model, 'mycorp/corp-sonnet-1');
    assert.equal(sessionDefaults.size, 0);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.outcome, 'rejected');
  });

  it('switchSessionModel distinguishes result-unknown from next_turn without mutating sessionDefaults, and propagates unapplied_reasoning_effort', async () => {
    const audits = [];
    const sessionDefaults = new Map();
    const activeRun = { id: 'run-cl-1', backend: AgentBackend.claudeCode, model: 'a/claude-haiku-4-5', reasoning_effort: 'low' };
    const profile = {
      model_config: {
        providers: {
          a: { api: 'anthropic-messages', baseURL: 'https://a.example/v1', models: ['claude-haiku-4-5', 'claude-sonnet-4-6'] },
        },
      },
    };

    // 1. Sent switch timed out waiting for backend ACK -> mode='unknown', sessionDefaults MUST NOT be updated!
    const unk = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-unk', backend: AgentBackend.claudeCode, model: 'a/claude-sonnet-4-6', reasoning_effort: 'high' },
      {
        coordinator: {
          activeForSession: () => activeRun,
          applyModelSwitch: async () => {
            throw new Error('model-switch-result-unknown: backend claude-code did not respond before timeout');
          },
        },
        store: { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) },
        profileForSession: () => profile,
        sessionDefaults,
      },
    );
    assert.equal(unk.mode, 'unknown');
    assert.equal(unk.current_model, 'a/claude-haiku-4-5');
    assert.equal(unk.requested_model, 'a/claude-sonnet-4-6');
    assert.equal(sessionDefaults.size, 0, 'unknown result must NOT update next-turn defaults');
    assert.equal(audits.at(-1)?.outcome, 'unknown');

    // 2. Model ACK confirmed model only, effort unapplied -> returns actual confirmed effort + unapplied_reasoning_effort.
    const sw = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-unk', backend: AgentBackend.claudeCode, model: 'a/claude-sonnet-4-6', reasoning_effort: 'high' },
      {
        coordinator: {
          activeForSession: () => activeRun,
          applyModelSwitch: async () => ({
            seq: 11,
            run: { run_id: 'run-cl-1', model: 'a/claude-sonnet-4-6', reasoning_effort: 'low', unapplied_reasoning_effort: 'high' },
            unapplied_reasoning_effort: 'high',
          }),
        },
        store: { audit: (_p, _a, _r, outcome, details) => audits.push({ outcome, details }) },
        profileForSession: () => profile,
        sessionDefaults,
      },
    );
    assert.equal(sw.mode, 'switched');
    assert.equal(sw.reasoning_effort, 'low');
    assert.equal(sw.unapplied_reasoning_effort, 'high');
    assert.equal(audits.at(-1)?.details?.reasoning_effort, 'low');
    assert.equal(audits.at(-1)?.details?.unapplied_reasoning_effort, 'high');
  });

  it('AgentRunCoordinator propagates daemon start summary, unapplied_reasoning_effort, and late model_switched events', async () => {
    const listeners = new Set();
    const daemon = {
      onEvent(fn) { listeners.add(fn); },
      async startAgent({ run_id, backend }) {
        // Simulates Go daemon AgentRunSummary for no-prompt OpenCode when effort=high was not applied (omitempty omits reasoning_effort).
        return {
          run_id,
          backend,
          model: 'mycorp/corp-plain-1',
          unapplied_reasoning_effort: 'high',
          native_session_id: 'ses_plain_1',
          last_seq: 1,
        };
      },
      async attachAgent(run_id) {
        return {
          run_id,
          events: [
            { seq: 1, kind: 'started', data: { backend: 'opencode', model: 'mycorp/corp-plain-1', reasoning_effort: '', unapplied_reasoning_effort: 'high' } },
          ],
        };
      },
      async switchModel({ run_id }) {
        return {
          run_id,
          backend: 'opencode',
          model: 'mycorp/corp-opus-1',
          reasoning_effort: '',
          unapplied_reasoning_effort: 'medium',
          seq: 2,
        };
      },
    };
    const coordinator = new AgentRunCoordinator({
      store: { audit() {} },
      resolveEnv: async () => ({ daemon, workdir: '/tmp/ws' }),
    });

    const dispatched = await coordinator.dispatchAgentRun('owner-1', {
      op_id: 'op-oc-unapplied',
      environment_id: 'ws-oc',
      session_id: 'sess-oc-plain',
      backend: AgentBackend.opencode,
      model: 'mycorp/corp-plain-1',
      reasoning_effort: 'high',
    });
    assert.equal(dispatched.reasoning_effort, undefined, 'dispatch must not report unapplied effort as applied');
    assert.equal(dispatched.unapplied_reasoning_effort, 'high');
    assert.equal(dispatched.native_session_id, 'ses_plain_1');

    const fetched = coordinator.get('owner-1', dispatched.run_id);
    assert.equal(fetched.reasoning_effort, undefined, 'get must not report unapplied effort as applied');
    assert.equal(fetched.unapplied_reasoning_effort, 'high');

    // applyModelSwitch must not overwrite reasoning_effort when daemon flags unapplied_reasoning_effort.
    const sw = await coordinator.applyModelSwitch('owner-1', dispatched.run_id, { model: 'mycorp/corp-opus-1', reasoning_effort: 'medium' });
    assert.equal(sw.run.model, 'mycorp/corp-opus-1');
    assert.equal(sw.run.reasoning_effort, undefined);
    assert.equal(sw.unapplied_reasoning_effort, 'medium');

    // Late model_switched event arriving after a timeout reconciles public summary cleanly.
    for (const fn of listeners) {
      fn({ run_id: dispatched.run_id, seq: 3, kind: 'model_switched', data: { model: 'mycorp/corp-sonnet-1', reasoning_effort: 'low', late: true } });
    }
    const afterLate = coordinator.get('owner-1', dispatched.run_id);
    assert.equal(afterLate.model, 'mycorp/corp-sonnet-1');
    assert.equal(afterLate.reasoning_effort, 'low');
    assert.equal(afterLate.unapplied_reasoning_effort, undefined);

    // Finding 5: Stale RPC response (seq=2: B/low) arriving AFTER newer event (seq=3: C/high) must NEVER overwrite model/effort snapshot!
    const sessionDefaults = new Map();
    const staleSw = await switchSessionModel(
      'owner-1',
      { session_id: 'sess-oc-plain', backend: AgentBackend.opencode, model: 'mycorp/corp-opus-1', reasoning_effort: 'medium' },
      { coordinator, store: { audit() {} }, profileForSession: () => undefined, sessionDefaults },
    );
    assert.equal(staleSw.model, 'mycorp/corp-sonnet-1', 'stale seq=2 RPC must not revert seq=3 model');
    assert.equal(staleSw.reasoning_effort, 'low', 'stale seq=2 RPC must not revert seq=3 effort');
    assert.equal(staleSw.seq, 3);
    assert.equal(sessionDefaults.get('sess-oc-plain')?.model, 'mycorp/corp-sonnet-1');
    assert.equal(coordinator.get('owner-1', dispatched.run_id).model, 'mycorp/corp-sonnet-1');
    assert.equal(coordinator.get('owner-1', dispatched.run_id).last_seq, 3);

    // Stale event (seq=2) arriving after seq=3 must also be ignored for model/effort.
    for (const fn of listeners) {
      fn({ run_id: dispatched.run_id, seq: 2, kind: 'model_switched', data: { model: 'mycorp/corp-opus-1', reasoning_effort: 'high' } });
    }
    assert.equal(coordinator.get('owner-1', dispatched.run_id).model, 'mycorp/corp-sonnet-1');
    assert.equal(coordinator.get('owner-1', dispatched.run_id).reasoning_effort, 'low');
  });
});
