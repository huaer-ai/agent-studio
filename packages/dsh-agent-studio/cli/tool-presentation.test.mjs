import assert from 'node:assert/strict';
import test from 'node:test';
import { labelOf, presentStudioCall, presentStudioResult, studioPresenters } from './tool-presentation.mjs';
import { createOrchestratorTools, ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';

const result = (value, isError = false) => ({ isError, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

test('a call card names the action and the target instead of just the tool name', () => {
  const view = presentStudioCall('studio_agent_dispatch', { backend: 'codex', model: 'gpt-5', workspace_id: 'ws-1', prompt: 'SECRET LONG PROMPT that must not be in the title' });
  assert.equal(view.card, 'generic');
  assert.match(view.title, /Dispatch agent · 派发 Agent — backend=codex · model=gpt-5 · workspace_id=ws-1/);
  assert.doesNotMatch(view.title, /SECRET/);
  assert.deepEqual(view.rawInput.backend, 'codex', 'raw input stays available for the expandable card');
  assert.equal(presentStudioCall('studio_workspace_remove', {}).kind, 'delete');
  assert.equal(presentStudioCall('studio_host_list', undefined).title, 'List hosts · 列出主机');
  assert.equal(presentStudioCall('studio_brand_new_tool', {}).title, 'brand new tool', 'unknown tools still get a readable title');
});

test('a result card leads with a human summary, then the full JSON', () => {
  const view = presentStudioResult('studio_agent_wait', {}, result({ run_id: 'r1', state: 'completed', exit_code: 0, events: [1, 2, 3] }));
  assert.equal(view.title, 'Wait for agent · 等待 Agent');
  const text = view.content[0].text;
  assert.match(text, /- state: completed/);
  assert.match(text, /- run_id: r1/);
  assert.match(text, /- events: 3/);
  assert.match(text, /```json/);
});

test('failures are marked, long output is bounded, lists are counted', () => {
  assert.match(presentStudioResult('studio_agent_dispatch', {}, result('workspace-not-found: nope', true)).title, /— failed$/);
  const big = presentStudioResult('studio_agent_replay', {}, result({ blob: 'x'.repeat(20000) }));
  assert.ok(big.content[0].text.length < 7000);
  assert.match(big.content[0].text, /more characters/);
  assert.match(presentStudioResult('studio_host_list', {}, result([{ a: 1 }, { a: 2 }])).content[0].text, /- 2 items/);
  assert.match(presentStudioResult('studio_host_list', {}, result('not json at all')).content[0].text, /not json at all/);
});

test('every orchestrator tool carries both presenters and a label', () => {
  const tools = createOrchestratorTools({ invoke: async () => ({}), assertAllowed: undefined });
  assert.equal(tools.length, ORCHESTRATOR_TOOL_NAMES.length);
  for (const tool of tools) {
    assert.equal(typeof tool.presentCall, 'function', tool.name);
    assert.equal(typeof tool.presentResult, 'function', tool.name);
    assert.ok(labelOf(tool.name).length > 3, tool.name);
    assert.ok(presentStudioCall(tool.name, {}).title.length > 3);
  }
  assert.equal(typeof studioPresenters('studio_x').presentCall, 'function');
});
