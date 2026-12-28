// Unit tests for native DSH 0.4 remote tool-call projection, session plugin records, reasoning blocks, and agy timeline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from './dsh-llm-bridge.mjs';
import {
  REMOTE_TOOL_CALL_EVENT, REMOTE_TOOL_RESULT_EVENT,
  normalizeRemoteToolName, projectRemoteToolEvent,
} from './remote-tool-projection.mjs';
import { createRemoteToolNodeDefinition, createSealedToolArgs } from '../client/remote-tool-nodes.mjs';
import { riBuildTimeline } from '../client/cockpit-run-inspector.mjs';

test('normalizeRemoteToolName maps Claude/Codex/OpenCode/Agy tools to native DSH toolview keys', () => {
  assert.equal(normalizeRemoteToolName('Bash'), 'bash');
  assert.equal(normalizeRemoteToolName('run_command'), 'bash');
  assert.equal(normalizeRemoteToolName('command_execution'), 'bash');
  assert.equal(normalizeRemoteToolName('Read'), 'read');
  assert.equal(normalizeRemoteToolName('view_file'), 'read');
  assert.equal(normalizeRemoteToolName('Edit'), 'edit');
  assert.equal(normalizeRemoteToolName('replace_file_content'), 'edit');
  assert.equal(normalizeRemoteToolName('Write'), 'write');
  assert.equal(normalizeRemoteToolName('write_to_file'), 'write');
  assert.equal(normalizeRemoteToolName('Grep'), 'grep');
  assert.equal(normalizeRemoteToolName('Glob'), 'glob');
  assert.equal(normalizeRemoteToolName('WebSearch'), 'web_search');
  assert.equal(normalizeRemoteToolName('WebFetch'), 'web_fetch');
  assert.equal(normalizeRemoteToolName('mcp__github__list_prs'), 'mcp__github__list_prs');
});

test('projectRemoteToolEvent produces DSH-native bash/edit args and exit-code formatted output', () => {
  const map = new Map();
  const callProj = projectRemoteToolEvent({
    seq: 2, kind: 'tool_call',
    data: { id: 'c1', name: 'run_command', status: 'running', input: { CommandLine: 'pytest -q', toolSummary: 'Run unit tests' } },
  }, map, 'agy');
  assert.equal(callProj.eventType, REMOTE_TOOL_CALL_EVENT);
  assert.equal(callProj.data.name, 'bash');
  assert.deepEqual(JSON.parse(callProj.data.arguments), { command: 'pytest -q', description: 'Run unit tests' });

  const resProj = projectRemoteToolEvent({
    seq: 3, kind: 'tool_result',
    data: { id: 'c1', name: 'run_command', status: 'error', exit_code: 1, is_error: true, output: 'Command exited with code 1.\n\nCommand output:\n1 failed' },
  }, map, 'agy');
  assert.equal(resProj.eventType, REMOTE_TOOL_RESULT_EVENT);
  assert.equal(resProj.data.name, 'bash');
  assert.equal(resProj.data.isError, false, 'bash non-zero exit keeps isError:false so DSH TerminalCard renders exit badge');
  assert.equal(resProj.data.content[0].text, '1 failed\n[exit code: 1]');
  assert.equal(resProj.data.meta.exitCode, 1);

  const editCall = projectRemoteToolEvent({
    seq: 4, kind: 'tool_call',
    data: { id: 'c2', name: 'Edit', input: { file_path: 'src/a.js', old_string: 'foo', new_string: 'bar' } },
  }, map, 'claude-code');
  assert.equal(editCall.data.name, 'edit');
  assert.deepEqual(JSON.parse(editCall.data.arguments), { file_path: 'src/a.js', old_string: 'foo', new_string: 'bar' });
});

test('DshLlmBridgeAdapter emits native plugin records + reasoning blocks and suppresses plain-text tool lines', async () => {
  const recorded = [];
  const coordinator = {
    async dispatchAgentRun() { return { run_id: 'run-native-cards', state: RunState.running }; },
    subscribe() { return () => {}; },
    async controlAgentRun() {
      return {
        run: { run_id: 'run-native-cards', state: RunState.completed, exit_code: 0, last_seq: 5 },
        events: [
          { seq: 1, kind: 'reasoning_delta', data: { text: 'Let me check git status.' } },
          { seq: 2, kind: 'tool_call', data: { id: 'call_1', name: 'Bash', status: 'running', input: { command: 'git status -s', description: 'Check repo status' } } },
          { seq: 3, kind: 'tool_result', data: { id: 'call_1', name: 'Bash', status: 'completed', exit_code: 0, output: 'M README.md' } },
          { seq: 4, kind: 'assistant_delta', data: { text: 'README.md is modified.' } },
          { seq: 5, kind: 'exited', data: { state: RunState.completed, exit_code: 0 } },
        ],
      };
    },
    get() { return { run_id: 'run-native-cards', state: RunState.completed }; },
  };
  const adapter = new DshLlmBridgeAdapter({
    coordinator, principal: 'owner-1',
    modelsForBackend: () => [],
    resolveSessionEnv: () => ({ environment_id: 'ws-1' }),
    emitToolRecord: (sessionId, eventType, data) => { recorded.push({ sessionId, eventType, data }); return true; },
  });

  const chunks = [];
  for await (const ch of adapter.stream({
    provider: 'studio:claude-code', model: 'anthropic/claude-sonnet-4-6', sessionId: 'sess-native-1',
    messages: [{ role: 'user', content: 'status?' }],
  })) chunks.push(ch);

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].eventType, REMOTE_TOOL_CALL_EVENT);
  assert.equal(recorded[0].data.name, 'bash');
  assert.equal(recorded[1].eventType, REMOTE_TOOL_RESULT_EVENT);
  assert.equal(recorded[1].data.content[0].text, 'M README.md');

  const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('');
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(reasoning, 'Let me check git status.');
  assert.equal(text, 'README.md is modified.');
  assert.ok(!text.includes('[remote tool call:'), 'plain-text tool markers must not appear when native plugin records are emitted');
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
});

test('remote-tool-nodes definition folds plugin records into native tool-call ChatNodes with PartialArguments', () => {
  const def = createRemoteToolNodeDefinition();
  const callEv = {
    type: REMOTE_TOOL_CALL_EVENT, seq: 11, time: 1000,
    data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls -la","description":"List files"}', turn: 1, step: 1 },
  };
  const resEv = {
    type: REMOTE_TOOL_RESULT_EVENT, seq: 12, time: 1500,
    data: { callId: 'c1', name: 'bash', isError: false, content: [{ type: 'text', text: 'file.txt' }], meta: { exitCode: 0 } },
  };
  assert.deepEqual(def.match[REMOTE_TOOL_CALL_EVENT](callEv), { id: 'c1', role: 'start' });
  assert.deepEqual(def.match[REMOTE_TOOL_RESULT_EVENT](resEv), { id: 'c1', role: 'update' });
  const loc = { kind: 'step', turn: { turn: 1, status: 'open' }, step: { turn: 1, step: 1, status: 'open' } };
  const startMatch = { event: callEv, role: 'start', location: loc };
  const state1 = def.start({}, startMatch);
  assert.equal(state1.root.phase, 'start');
  assert.equal(state1.root.args.text('command'), 'ls -la');
  assert.equal(state1.root.args.complete('description'), true);

  const state2 = def.update({ state: state1 }, { event: resEv, role: 'update', location: loc });
  assert.equal(state2.root.kind, 'tool-result');
  assert.equal(state2.root.content[0].text, 'file.txt');
  const node = def.buildViewNode({ key: 'studio-remote-tool:c1', id: 'c1', start: startMatch, matches: [startMatch], state: state2, current: new Map() });
  assert.equal(node.kind, 'tool-call');
  assert.equal(node.target, 'chat');
  assert.equal(node.anchorSeq, 11);
  assert.equal(node.data.root.call.name, 'bash');

  const invalidArgs = createSealedToolArgs('not-json');
  assert.equal(invalidArgs.invalid, true);
  assert.deepEqual(invalidArgs.keys(), []);
});

test('riBuildTimeline renders historical agy step_update and result events in Runs Inspector', () => {
  const tl = riBuildTimeline([
    { seq: 2, kind: 'stderr', data: { text: 'warning: --mode auto is not available' } },
    { seq: 7, kind: 'step_update', data: { step_update: { conversation_id: 'c', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'git status -s' } } } } },
    { seq: 8, kind: 'step_update', data: { step_update: { conversation_id: 'c', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'M README.md' } } } },
    { seq: 15, kind: 'step_update', data: { step_update: { conversation_id: 'c', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '审查完成。' } } },
    { seq: 16, kind: 'result', data: { result: { status: 'SUCCESS', response: '审查完成。' } } },
    { seq: 17, kind: 'exited', data: { state: 'completed', exit_code: 0 } },
  ]);
  assert.equal(tl.some(i => i.type === 'tool' && i.name === 'run_command' && i.summary.includes('git status') && i.output.includes('M README.md')), true);
  assert.equal(tl.some(i => i.type === 'text' && i.text === '审查完成。'), true);
  assert.equal(tl.filter(i => i.type === 'text').length, 1, 'result.response must not duplicate streamed text_delta');
});
