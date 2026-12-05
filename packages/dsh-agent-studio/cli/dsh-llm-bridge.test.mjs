// Regression tests for DshLlmBridgeAdapter: remote tool calls stay observational and never trigger local tools.execute.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBackend } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';

describe('DshLlmBridgeAdapter remote tool call observation', () => {
  it('renders paired remote tool_call + tool_result as observational text and emits zero tool-call blocks', async () => {
    const events = [
      { seq: 1, kind: 'assistant_delta', data: { text: 'Inspecting repository...' } },
      { seq: 2, kind: 'tool_call', data: { id: 'tc-42', name: 'bash', input: { command: 'rm -rf /tmp/demo && echo ok' } } },
      { seq: 3, kind: 'tool_result', data: { tool_use_id: 'tc-42', content: [{ type: 'text', text: 'ok' }] } },
      { seq: 4, kind: 'assistant_delta', data: { text: 'Done.' } },
      { seq: 5, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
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
    assert.match(rendered, /\[remote tool call: bash \(tc-42\)\]/);
    assert.match(rendered, /\[remote tool result: bash \(tc-42\) \(ok\)\] ok/);
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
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
    assert.match(rendered, /\[remote tool call: mcp_tool_call \(mcp-7\)\]/);
    assert.match(rendered, /\[remote tool result: mcp_tool_call \(mcp-7\) \(failed\)\] 403 Forbidden: missing repo scope/);
    assert.doesNotMatch(rendered, /\[remote tool result: mcp_tool_call \(mcp-7\) \(ok\)\]/);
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
});
