import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanOrigin } from '../hosts/bootstrap-script.mjs';
import { UsageError } from './args.mjs';
import { execute, USAGE } from './commands.mjs';
import { createServer } from './mcp-server.mjs';
import { createOrchestratorTools } from './orchestrator-tools.mjs';
import { createRpcDispatcher } from './rpc-dispatch.mjs';

const lan = 'http://192.168.1.10:8080';
const bootstrap = ['host', 'bootstrap', '--name', 'lab'];

// Exercise the CLI, dispatcher and actual origin policy without issuing a token or contacting a host.
function fixture(defaultOrigin = 'http://127.0.0.1:8080') {
  const calls = [], notes = [];
  const dispatch = createRpcDispatcher({
    bootstrap: {
      issueToken(principal, { origin, allow_insecure }) {
        assert.equal(principal, 'owner');
        const resolved = cleanOrigin(origin ?? defaultOrigin, { allowInsecure: allow_insecure });
        return { origin: resolved.origin, command: 'example-sensitive-command', token: 'example-sensitive-token' };
      },
    },
  });
  return {
    calls, notes,
    note: text => notes.push(text),
    call(method, payload) {
      calls.push([method, payload]);
      return dispatch(method, payload, undefined, 'owner');
    },
  };
}

test('#117: only explicit CLI consent enables remote HTTP; never retry or print the command on stderr', async () => {
  const io = fixture();
  const args = [...bootstrap, '--origin', lan];
  await assert.rejects(execute(args, io), error => error.code === 'insecure-origin' && /HTTPS.*owner.*--allow-insecure/.test(error.message));
  assert.deepEqual(io.calls, [['host.bootstrap_token', { name: 'lab', origin: lan }]]);
  const result = await execute([...args, '--allow-insecure'], io);
  assert.deepEqual(io.calls[1], ['host.bootstrap_token', { name: 'lab', origin: lan, allow_insecure: true }]);
  assert.equal(result.token, 'example-sensitive-token');
  assert.match(io.notes.join(' '), /plaintext.*private network/);
  assert.doesNotMatch(io.notes.join(' '), /example-sensitive/);
  assert.match(USAGE, /--allow-insecure.*private network/);
  for (const options of [['--allow-insecure'], ['--origin', lan, '--allow-insecure=false'], ['--origin', lan, '--allow-insecure', 'false']]) {
    await assert.rejects(execute([...bootstrap, ...options], io), UsageError);
  }
  assert.equal(io.calls.length, 2);
  await assert.rejects(execute([...bootstrap, '--origin', 'file:///tmp'], io), { code: 'invalid-origin' });
});

test('#117: warn for explicit and server-selected loopback origins, never for reachable HTTPS', async () => {
  for (const origin of ['http://127.0.0.2:8080', 'http://localhost', 'https://[::1]']) {
    for (const args of [bootstrap, [...bootstrap, '--origin', origin]]) {
      const io = fixture(origin);
      await execute(args, io);
      assert.match(io.notes.join(' '), /loopback.*itself.*--origin/);
      assert.doesNotMatch(io.notes.join(' '), /example-sensitive/);
      assert.ok(!Object.hasOwn(io.calls[0][1], 'allow_insecure'));
    }
  }
  const io = fixture('https://studio.example');
  await execute(bootstrap, io);
  assert.deepEqual(io.notes, []);
  assert.deepEqual(io.calls, [['host.bootstrap_token', { name: 'lab' }]]);
});

test('#117/I5: orchestrator and MCP cannot self-authorize plaintext, even when called directly or confirmed', async () => {
  const io = fixture();
  const tool = createOrchestratorTools({ invoke: io.call }).find(t => t.name === 'studio_host_bootstrap');
  const unsafe = { name: 'lab', origin: lan, allow_insecure: true };
  assert.ok(!Object.hasOwn(tool.parameters.properties, 'allow_insecure'));
  await assert.rejects(tool.execute(unsafe, {}), /owner.*CLI/);
  const mcp = createServer({ allowOrchestrator: true, allowDestructive: true, call: io.call });
  const ask = args => mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_bootstrap', arguments: args } });
  await mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize' });
  for (const [input, expected] of [[{ ...unsafe, confirm: true }, /invalid-arguments.*owner/], [{ name: 'lab', confirm: false }, /confirmation-required/]]) {
    const { result } = await ask(input);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  }
  assert.deepEqual(io.calls, []);
  assert.match((await ask({ name: 'lab', origin: lan, confirm: true })).result.content[0].text, /insecure-origin.*owner/);
  assert.equal((await ask({ name: 'lab', origin: 'https://studio.example', confirm: true })).result.isError, false);
  assert.deepEqual(io.calls.at(-1), ['host.bootstrap_token', { name: 'lab', origin: 'https://studio.example' }]);
});
