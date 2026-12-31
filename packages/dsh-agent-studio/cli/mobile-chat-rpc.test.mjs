// Tests for Q22 owner-only native mobile chat RPC bridge (`session.chat.history`, `session.chat.send`, `session.chat.cancel`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchAssistantRpc, isAssistantRpc } from './phase2-assistant-rpc.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { MUTATING_RPC_TOPIC } from './audit-hygiene.mjs';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('Q22: session.chat.* methods are registered and guarded as owner-only mutations', () => {
  assert.equal(isAssistantRpc('session.chat.history'), true);
  assert.equal(isAssistantRpc('session.chat.send'), true);
  assert.equal(isAssistantRpc('session.chat.cancel'), true);
  assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('session.chat.send'), true);
  assert.equal(OWNER_ONLY_GOVERNANCE_METHODS.has('session.chat.cancel'), true);
  assert.equal(MUTATING_RPC_TOPIC.get('session.chat.send'), 'assistant');
  assert.equal(MUTATING_RPC_TOPIC.get('session.chat.cancel'), 'assistant');
});

test('Q22: session.chat.send rejects orchestrator/mcp callers and invalid multimodal payloads', async () => {
  const sent = [];
  const ctx = {
    get: name => (name === 'sessionController' ? {
      prompt: async req => { sent.push(req); return { accepted: true }; },
      cancel: async () => ({}),
    } : null),
  };

  for (const via of ['mcp', 'orchestrator']) {
    await assert.rejects(
      () => dispatchAssistantRpc('session.chat.send', { session_id: 's1', text: 'hi' }, undefined, 'owner', { ctx, via }),
      err => err.code === 'owner-only-governance',
    );
    await assert.rejects(
      () => dispatchAssistantRpc('session.chat.cancel', { session_id: 's1' }, undefined, 'owner', { ctx, via }),
      err => err.code === 'owner-only-governance',
    );
  }

  await assert.rejects(
    () => dispatchAssistantRpc('session.chat.send', { session_id: 's1', text: '   ' }, undefined, 'owner', { ctx }),
    err => err.code === 'invalid-input',
  );
  await assert.rejects(
    () => dispatchAssistantRpc('session.chat.send', {
      session_id: 's1',
      images: [{ media_type: 'image/svg+xml', data_base64: TINY_PNG_B64 }],
    }, undefined, 'owner', { ctx }),
    err => err.code === 'invalid-input',
  );
  await assert.rejects(
    () => dispatchAssistantRpc('session.chat.send', {
      session_id: 's1',
      images: [{ media_type: 'image/png', data_base64: 'not*base64' }],
    }, undefined, 'owner', { ctx }),
    err => err.code === 'invalid-input',
  );

  // Valid owner multimodal send (text + image)
  const res = await dispatchAssistantRpc('session.chat.send', {
    session_id: 's1',
    text: '看下这张报错截图',
    images: [{ media_type: 'image/png', data_base64: TINY_PNG_B64, name: 'err.png' }],
    mode: 'queue',
    client_time_zone: 'Asia/Shanghai',
  }, undefined, 'owner', { ctx });
  assert.equal(res.accepted, true);
  assert.equal(res.image_count, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 's1');
  assert.equal(sent[0].mode, 'queue');
  assert.equal(sent[0].content.length, 2);
  assert.deepEqual(sent[0].content[0], { type: 'text', text: '看下这张报错截图' });
  assert.equal(sent[0].content[1].type, 'image');
  assert.equal(sent[0].content[1].mediaType, 'image/png');
  assert.equal(sent[0].content[1].name, 'err.png');

  const cancelled = await dispatchAssistantRpc('session.chat.cancel', { session_id: 's1' }, undefined, 'owner', { ctx });
  assert.deepEqual(cancelled, { cancelled: true, session_id: 's1' });
});

test('Q22: session.chat.history parses DSH 0.4 user/assistant/tool records with cursor pagination', async () => {
  const ctx = {
    get: name => {
      if (name === 'sessionController') {
        return {
          state: async () => ({ running: true }),
          events: async req => {
            assert.deepEqual(req.address, { kind: 'session', sessionId: 's-chat' });
            return {
              cursor: 12,
              hasMore: true,
              records: [
                { seq: 5, time: 1700000001000, type: 'user/message', data: { content: [{ type: 'text', text: '帮我查一下 CI' }, { type: 'image', mediaType: 'image/png', name: 'snap.png' }] } },
                { seq: 6, time: 1700000002000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在检查 PR CI 日志。' }, { type: 'tool-call', toolName: 'studio_pr_read' }] } } },
                { seq: 7, time: 1700000003000, type: 'tool/result', data: { message: { toolName: 'studio_pr_read', isError: false, content: '6/6 checks passing' } } },
                { seq: 8, time: 1700000004000, type: 'assistant/message', data: { interrupted: true, message: { content: [{ type: 'text', text: '全部通过。' }] } } },
              ],
            };
          },
        };
      }
      return null;
    },
  };

  const page = await dispatchAssistantRpc('session.chat.history', { session_id: 's-chat', max_messages: 20 }, undefined, 'owner', { ctx });
  assert.equal(page.session_id, 's-chat');
  assert.equal(page.running, true);
  assert.equal(page.cursor, 12);
  assert.equal(page.has_more, true);
  assert.equal(page.next_before_seq, 5);
  assert.equal(page.messages.length, 4);
  assert.equal(page.messages[0].role, 'user');
  assert.equal(page.messages[0].images[0].name, 'snap.png');
  assert.deepEqual(page.messages[1].tool_calls, ['studio_pr_read']);
  assert.equal(page.messages[2].role, 'tool');
  assert.equal(page.messages[2].tool_name, 'studio_pr_read');
  assert.equal(page.messages[3].interrupted, true);
});
