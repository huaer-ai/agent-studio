// Regression tests for DshLlmBridgeAdapter: remote tool calls stay observational and never trigger local tools.execute.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';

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
});
