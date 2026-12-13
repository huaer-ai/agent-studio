// Opt-in companion to verify-coding-session.mjs. The local OpenAI-compatible
// endpoint supplies tool choices *only*. Real OpenCode performs the work via
// the unmodified dsh adapter, daemon and container; no argv override or key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = filePath => ['read', { filePath: `/workspace/src/${filePath}` }];
const edit = (filePath, oldString, newString) => ['edit', { filePath: `/workspace/src/${filePath}`, oldString, newString }];
const bash = (description, command) => ['bash', { description, command }];
const steps = [
  [...bash('Reproduce the receipt failures', 'pwd && test -e /.dockerenv && node --test'), /\/workspace[\s\S]*# fail 2/],
  [...read('total.mjs'), /price \* qty/],
  [...read('receipt.mjs'), /total\(order\)/],
  [...edit('total.mjs', 'price * qty;', 'price * qty - (order.discount ?? 0);'), /edit applied|applied successfully/i],
  [...edit('receipt.mjs', 'total(order);', '(total(order) / 100).toFixed(2);'), /edit applied|applied successfully/i],
  [...bash('Run tests, build and record one receipt', "node --test && node build.mjs && node dist/cli.mjs '订单 01.json' >> dist/ledger.txt && cat dist/ledger.txt"), /# pass 3[\s\S]*# fail 0[\s\S]*USD 24\.75/],
];
const conclusion = 'Verified offline: USD 24.75.';
// EnvironmentChannel and AgentRun are distinct black-box RPC projections.
const CHANNEL_UP = 'connected', RUN_ACTIVE = 'running', RUN_COMPLETED = 'completed';

function reply(res, model, index) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  const send = (delta, finish_reason = null) => {
    const choices = [{ index: 0, delta, finish_reason }];
    const chunk = { object: 'chat.completion.chunk', id: `completion-${index}`, created: Math.floor(Date.now() / 1000), model, choices };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  send({ role: 'assistant' });
  if (index < steps.length) {
    const [name, args] = steps[index];
    send({ tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
  } else {
    send({ content: conclusion });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
}

export async function localOpenCode() {
  const gate = Promise.withResolvers();
  let waiting = false, calls = 0, failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.ok(!req.headers.authorization && !req.headers['x-api-key'], 'unexpected authentication');
      let body = '';
      for await (const data of req.setEncoding('utf8')) { body += data; assert.ok(body.length < 1024 * 1024); }
      const { model, stream, messages } = JSON.parse(body);
      assert.equal(model, 'receipt');
      assert.equal(stream, true);
      const results = messages.filter(m => m.role === 'tool');
      const index = calls++;
      assert.equal(results.length, index, 'unexpected duplicate or missing model call');
      assert.ok(index <= steps.length);
      if (index) {
        const previous = results.at(-1);
        assert.equal(previous.tool_call_id, `call_${index - 1}`);
        assert.ok(steps[index - 1][2].test(previous.content), `unexpected ${steps[index - 1][0]} result at step ${index}`);
      }
      if (index === 3) { waiting = true; await gate.promise; }
      reply(res, model, index);
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('Unexpected fixture request');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    profile: {
      egress_rules: [{ match: '127.0.0.1', action: 'llm_gateway' }, { match: '*', action: 'deny' }],
      model_config: {
        providers: { fixture: { api: 'openai-completions', baseURL, models: ['receipt'] } },
        backend_bindings: { opencode: { provider: 'fixture', model: 'receipt' } },
      },
    },
    close() { gate.resolve(); server.close(); server.closeAllConnections(); },
    async verify({ ws, rpc, native, file, relay, until, git, pending }) {
      const sessionId = ws.session;
      const workspace = () => rpc('workspace.get', { workspace_id: ws.workspace_id });
      const connected = async () => (await workspace()).connection.state === CHANNEL_UP;
      const check = () => { if (failure) throw failure; };
      const readLocal = file => readFileSync(join(ws.remote_root, file), 'utf8');
      const status = () => git(ws.remote_root, 'status', '--porcelain');
      const runs = async () => (await rpc('agent.list', { session_id: sessionId })).runs;
      await native('selectModel', { sessionId, provider: 'studio:opencode', model: 'fixture/receipt' });
      await native('prompt', { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'Repair the receipt, rerun tests and record one order. Do not commit.' }] });
      const { run_id } = await until(async () => (await runs())[0], 'OpenCode dispatch');
      pending(run_id);
      const attach = last_seq => rpc('agent.control', { op_id: randomUUID(), command: 'attach', run_id, last_seq });
      await until(async () => {
        check();
        const run = await rpc('agent.get', { run_id });
        assert.equal(run.state, RUN_ACTIVE, `OpenCode stopped before edits after ${calls} model calls`);
        return waiting;
      }, 'OpenCode read both source files', 45000);
      const before = await attach(0);
      const cursor = before.events.at(-1).seq;
      assert.equal(status(), 'MM notes.md\n');
      assert.equal(before.events.filter(e => e.kind === 'tool_call').length, 3);
      relay.setOnline(false);
      await until(async () => !await connected(), 'OpenCode host disconnected');
      await assert.rejects(file(sessionId), /offline|suspend|disconnect|unavailable|closed|not-connected/i);
      gate.resolve(); // Both edits, the build and the final answer must happen after the cut.
      await until(() => { check(); return calls === steps.length + 1; }, 'OpenCode finished tools while offline');
      assert.equal(await connected(), false);
      assert.equal(readLocal('dist/ledger.txt'), 'USD 24.75\n');
      assert.equal(status(), 'MM notes.md\n M src/receipt.mjs\n M src/total.mjs\n');
      relay.setOnline(true);
      await until(connected, 'OpenCode host reconnected');
      assert.equal((await workspace()).container_id, ws.container_id);
      // Do not attach until the dsh turn ends: an explicit attach could hide a
      // broken automatic resume. Count canonical messages, not the compact
      // streaming delta log stored next to the same message by dsh 0.3.
      const history = await until(async () => {
        const page = await native('events', { address: { kind: 'session', sessionId }, maxMessages: 10 });
        return page.records.some(r => r.event.type === 'turn/end') && page;
      }, 'dsh delivered the final response automatically');
      const answers = history.records.filter(r => r.event.type === 'assistant/message');
      assert.equal(answers.length, 1);
      const content = answers[0].event.data.message.content;
      assert.ok(content.every(block => block.type === 'text'), 'must never request a local tool execution');
      const text = content.map(block => block.text).join('');
      assert.equal(text.split(conclusion).length, 2);
      assert.ok(text.endsWith(`\n\n${conclusion}`), 'the answer needs a Markdown paragraph break');
      assert.deepEqual([...text.matchAll(/\[remote tool call: (\w+) /g)].map(m => m[1]), steps.map(s => s[0]));
      assert.ok(!text.includes('ledger.txt'), 'do not expose raw tool input');
      const replay = await attach(cursor);
      assert.equal(replay.truncated, false);
      assert.equal(replay.run.state, RUN_COMPLETED);
      pending(undefined);
      replay.events.forEach((e, i) => assert.equal(e.seq, cursor + i + 1));
      assert.equal(replay.events.at(-1).kind, 'exited');
      const tools = replay.events.filter(e => e.kind === 'tool_call');
      assert.deepEqual(tools.map(e => e.data.name), ['edit', 'edit', 'bash']);
      assert.ok(tools.every(e => e.data.status === RUN_COMPLETED));
      assert.ok(before.run.native_session_id);
      assert.equal(replay.run.native_session_id, before.run.native_session_id);
      assert.deepEqual((await attach(replay.events.at(-1).seq)).events, []);
      assert.equal((await runs()).length, 1);
      assert.equal(git(ws.remote_root, 'rev-list', '--count', 'HEAD').trim(), '1');
      assert.equal(git(ws.remote_root, 'show', ':notes.md'), 'staged by user\n');
      assert.equal(readLocal('notes.md'), 'unstaged by user\n');
      assert.equal(readLocal('dist/ledger.txt'), 'USD 24.75\n');
      assert.deepEqual(readdirSync(ws.anchor_path), []);
      check();
      assert.equal(calls, 7);
      console.log(`[PASS] OpenCode: 7 local model requests, 6 real tools, offline edits and build; seq ${cursor + 1}..${replay.events.at(-1).seq} and one dsh reply`);
    },
  };
}
