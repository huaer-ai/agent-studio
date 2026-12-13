import test from 'node:test';
import assert from 'node:assert/strict';
import { extractGlobals, UsageError } from './args.mjs';
import { COMMANDS, execute } from './commands.mjs';
import { resolveTargets } from './targets.mjs';

const globals = argv => extractGlobals(argv, { commands: COMMANDS, root: 'original', isTTY: true });
const dispatch = ['agent', 'dispatch', '--env', 'lab:/srv/app', '--session', 's1', '--backend', 'codex'];

test('#139: dispatch preserves literal prompts and a caller-supplied op_id across retries', async () => {
  const calls = [];
  const call = resolveTargets(async (method, payload) => {
    if (method === 'host.list') return [{ host_id: 'h1', name: 'lab' }];
    if (method === 'workspace.list') return [{ workspace_id: 'w1', name: 'app', host_id: 'h1', remote_root: '/srv/app' }];
    assert.equal(method, 'agent.dispatch');
    calls.push(payload);
  });
  for (const prompt of ['--json', '--format=json', '--format', '--state', '--state=new', '--help', '-h', '--']) {
    const expected = { environment_id: 'w1', session_id: 's1', backend: 'codex', prompt, op_id: 'op-1' };
    for (const option of [['--prompt', prompt], [`--prompt=${prompt}`]]) {
      const { rest, root, format, help } = globals([...dispatch, ...option, '--op-id', 'op-1']);
      await execute(rest, { call });
      assert.deepEqual(calls.pop(), expected);
      assert.deepEqual({ root, format, help }, { root: 'original', format: 'table', help: false });
    }
  }
});

test('#139: dispatch refuses extra positionals before resolving a named target', async () => {
  const calls = [];
  const call = resolveTargets(async method => { calls.push(method); return []; });
  for (const extra of [['unexpected'], ['--', '--json'], ['--prompt', '--op-id', 'orphan']]) {
    const { rest } = globals([...dispatch, ...extra]);
    await assert.rejects(execute(rest, { call }), UsageError);
  }
  assert.deepEqual(calls, []);
});

test('#139: global options still work between command words, after flags, lists and inline values', async () => {
  const { rest, root, format } = globals(['--state', 'chosen', 'host', '--format', 'json', 'select',
    '--tag', '--help', '--tag=linux', '--json', '--require-docker', '--format=json']);
  assert.equal(root, 'chosen');
  assert.equal(format, 'json');
  assert.deepEqual(await execute(rest, { call: (method, payload) => [method, payload] }),
    ['host.select', { tags: ['--help', 'linux'], require_docker: true }]);
  const args = globals(['agent', 'control', 'r1', '--command=input', '--text', '--state', '--op-id=op-1', '--eof', '--json']);
  assert.equal(args.format, 'json');
  assert.equal(args.root, 'original');
  assert.deepEqual(await execute(args.rest, { call: (_, payload) => payload }),
    { run_id: 'r1', command: 'input', text: '--state', op_id: 'op-1', eof: true });
  await assert.rejects(execute(globals([...dispatch, '--prompt']).rest, {}), /--prompt needs a value/);
});
