import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAgyStreamEvent, silentFailureDetail } from './dsh-llm-bridge-agy.mjs';
import { buildTerminalFinishChunk, formatEventObservation } from './dsh-llm-bridge-format.mjs';

// Shapes captured from a real `agy 1.6.4 --output-format stream-json --print=…` run on a host.
const step = (data, seq = 1) => ({ kind: 'step_update', seq, data: { event: 'step_update', step_update: { conversation_id: 'c1', ...data } } });
const result = data => ({ kind: 'result', seq: 9, data: { event: 'result', result: { conversation_id: 'c1', ...data } } });

test('agy agent_response deltas become the assistant text; user_input and other steps stay silent', () => {
  assert.deepEqual(formatEventObservation(step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hi! How can ' }), new Map()),
    { text: 'Hi! How can ', progress: true });
  assert.deepEqual(formatEventObservation(step({ step_index: 0, state: 'DONE', step_type: 'user_input' }), new Map()), {});
  assert.deepEqual(formatEventObservation(step({ step_index: 1, state: 'DONE', step_type: 'agent_response' }), new Map()), {});
});

test('agy tool steps render name/id/status only — never arguments (#24)', () => {
  const observed = new Map();
  const call = formatEventObservation(step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'rm -rf /tmp/secret-demo' } } }), observed);
  assert.match(call.text, /\[remote tool call: run_command \(c1:2\) \(running\)\]/);
  assert.doesNotMatch(call.text, /rm -rf|secret-demo/);
  const ok = formatEventObservation(step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command' }), observed);
  assert.match(ok.text, /\[remote tool result: run_command \(c1:2\) \(ok\)\]/);
  assert.equal(ok.progress, true);
  const failed = formatEventObservation(step({ step_index: 3, state: 'ERROR', step_type: 'tool', tool_name: 'view_file' }), observed);
  assert.match(failed.text, /\(failed\)/);
  assert.equal(failed.quiet, true);
  assert.equal(failed.progress, false);
});

test('agy result: SUCCESS adds nothing, anything else is an error; other backends\' result events are untouched', () => {
  assert.deepEqual(formatEventObservation(result({ status: 'SUCCESS', response: 'Hi!\n' }), new Map()), {});
  assert.equal(formatEventObservation(result({ status: 'ERROR', error: 'Eligibility check failed: not eligible' }), new Map()).errorMessage, 'Eligibility check failed: not eligible');
  assert.match(formatEventObservation(result({ status: 'CANCELLED' }), new Map()).errorMessage, /status CANCELLED/);
  assert.equal(formatAgyStreamEvent({ kind: 'result', data: { result: { error: 'claude failed' } } }), undefined, 'no status → not agy');
  assert.deepEqual(formatEventObservation({ kind: 'result', data: { result: { error: 'claude failed' } } }, new Map()), { errorMessage: 'claude failed' });
});

test('a run that exits 0 without any answer but with an error is a failed turn, not "completed"', () => {
  const base = { runId: 'r1', nativeId: 'n1', state: 'completed', exitCode: 0 };
  const stderr = 'agy: no output produced — a tool required the "command" permission';
  const failed = buildTerminalFinishChunk({ ...base, lastStderrLine: stderr, hadOutput: false, backend: 'agy' });
  assert.equal(failed.reason.kind, 'error');
  assert.match(failed.reason.failure.message, /no output.*command/);
  assert.equal(buildTerminalFinishChunk({ ...base, lastErrorMessage: 'Eligibility check failed', hadOutput: false, backend: 'codex' }).reason.failure.message, 'Eligibility check failed');
  // stderr alone only fails agy; elsewhere it stays a visible warning (#134), and real output always finishes normally.
  assert.equal(buildTerminalFinishChunk({ ...base, lastStderrLine: 'warning: x', hadOutput: false, backend: 'opencode' }).reason.kind, 'stop');
  assert.equal(buildTerminalFinishChunk({ ...base, lastStderrLine: 'warning: x', hadOutput: true, backend: 'agy' }).reason.kind, 'stop');
  assert.equal(buildTerminalFinishChunk({ ...base, lastStderrLine: 'warning: x' }).reason.kind, 'stop');
  assert.equal(buildTerminalFinishChunk({ ...base, hadOutput: false, backend: 'agy' }).reason.kind, 'stop', 'silent but clean is still a finished turn');
  assert.equal(silentFailureDetail({ hadOutput: false }), undefined);
});
