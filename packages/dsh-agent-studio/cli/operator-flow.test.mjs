import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { UsageError, extractGlobals } from './args.mjs';
import { stateDirectory } from './client.mjs';
import { formatResult } from './output.mjs';

const cli = fileURLToPath(new URL('./agent-studio.mjs', import.meta.url));
const invoke = promisify(execFile);

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'studio-cli-operator-'));
  t.after(() => {
    assert.equal(dirname(resolve(home)), resolve(tmpdir()));
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('#122: explicit --state beats the environment, then only discover an existing private install directory', t => {
  const home = temporaryHome(t), path = join(home, '.agent-studio', 'state');
  assert.equal(stateDirectory(undefined, home), undefined);
  assert.equal(existsSync(path), false);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assert.equal(stateDirectory(undefined, home), path);
  for (const [argv, expected] of [[['status'], 'env'], [['--state=flag', 'status'], 'flag'], [['status', '--state', 'flag'], 'flag']]) {
    assert.equal(stateDirectory(extractGlobals(argv, { root: 'env' }).root, home), expected);
  }
  chmodSync(path, 0o777);
  assert.equal(stateDirectory(undefined, home), undefined);
});

test('#122: output flags honor TTY defaults and the option terminator; detail, sync errors and export stay lossless', () => {
  const tty = { isTTY: true };
  assert.equal(extractGlobals(['host', 'list']).format, 'json');
  assert.equal(extractGlobals(['host', 'list'], tty).format, 'table');
  for (const flags of [['--format=json'], ['--json'], ['--format', 'json']]) {
    assert.equal(extractGlobals(['host', 'list', ...flags], tty).format, 'json');
  }
  const escaped = ['files', 'list', 'app', '--', '--format', '--json'];
  assert.deepEqual(extractGlobals(escaped, tty).rest, escaped);
  for (const argv of [['--format'], ['--format=xml'], ['--json', '--format=table'], ['--state', '--json']]) {
    assert.throws(() => extractGlobals(argv), UsageError);
  }
  const data = { name: '配置', hosts: ['h1'], profile_id: 'p1', content: { env: { DEMO: 'internal' } } };
  const table = formatResult(['profile', 'list'], [data], 'table');
  assert.match(table, /PROFILE ID.*\n配置/);
  assert.doesNotMatch(table, /internal/);
  const command = `(curl -fsSL 'https://studio.example/install?one-time=demo' | bash)`;
  const oneLiner = formatResult(['host', 'bootstrap'], { command, expires_at: 'soon', token: 'not-for-table' }, 'table');
  assert.equal(oneLiner.split('\n').at(-1), command);
  assert.doesNotMatch(oneLiner, /not-for-table/);
  assert.doesNotMatch(formatResult(['workspace', 'list'], [{ name: 'app\x1b[1m\u202e', remote_root: '/src\n' }], 'table'), /[\x1b\u202e]/);
  const failure = { host_sync: { all_synced: false, hosts: [{ code: 'sync-failed', retry_method: 'daemon.sync_profile' }] } };
  for (const [command, result] of [['profile export', data], ['profile get', data], ['rpc profile.list', [data]], ['host profile', failure]]) {
    assert.deepEqual(JSON.parse(formatResult(command.split(' '), result, 'table')), result);
  }
  assert.deepEqual(JSON.parse(formatResult(['profile', 'list'], [data], 'json')), [data]);
});

test('#140: agent list distinguishes unconfirmed starts in terminal output without changing JSON', () => {
  const argv = ['agent', 'list', '--env', 'lab:/srv/app'];
  const run = { backend: 'codex', model: 'test', environment_id: 'w1', state: 'running', run_id: 'r1' };
  const value = { runs: [{ ...run, start_uncertain: true, error: 'daemon-timeout' }, { ...run, run_id: 'r2' }] };
  const json = JSON.stringify(value, null, 2);
  const table = formatResult(argv, value, extractGlobals(argv, { isTTY: true }).format);
  const [, uncertain, confirmed] = table.split('\n');
  assert.match(uncertain, /running \(start-uncertain\).*r1$/);
  assert.match(confirmed, /running\s+-\s+w1\s+r2$/);
  assert.equal(formatResult(argv, value, extractGlobals(argv).format), json);
  assert.equal(formatResult(argv, value, extractGlobals([...argv, '--json'], { isTTY: true }).format), json);
  assert.doesNotMatch(formatResult(argv, { runs: [run] }, 'table'), /uncertain/);
});

test('#117/#122: actual CLI with an isolated fake owner RPC preserves JSON, binary, MCP and stderr boundaries', async t => {
  const home = temporaryHome(t), root = join(home, '.agent-studio', 'state');
  const calls = [];
  const host = { name: 'lab', host_id: 'h1', state: 'ready', daemon_online: true };
  const bytes = Buffer.from([0, 255, 65, 10, 128]);
  const answers = {
    'host.list': [host], 'host.get': host,
    'profile.list': [{ name: 'claude', profile_id: 'p1' }],
    'host.profile': { host_id: 'h1', profile_id: 'p1' },
    'host.bootstrap_token': { origin: 'http://[::1]:8080', command: 'example-sensitive-command', token: 'example-sensitive-token' },
    'workspace.list': [{ name: 'app', workspace_id: 'w1', host_id: 'h1', remote_root: '/srv/app' }],
    'file.download': { length: bytes.length, size: bytes.length, data: bytes.toString('base64'), eof: true },
  };
  const server = createServer(async (req, res) => {
    if (req.url === '/fixture-login') {
      res.writeHead(303, { 'set-cookie': 'test-owner=fixture; HttpOnly' });
      res.end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method, payload } = JSON.parse(body);
    calls.push([method, payload, req.headers.cookie]);
    res.end(JSON.stringify({ result: { ok: true, value: answers[method] } }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const login_file = join(root, 'login.url');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(login_file, `${origin}/fixture-login`, { mode: 0o600 });
  writeFileSync(join(root, 'ready.json'), JSON.stringify({ pid: process.pid, origin, login_file }), { mode: 0o600 });
  function run(args, input) {
    const promise = invoke(process.execPath, [cli, ...args], { cwd: home, env: { HOME: home }, timeout: 15000, encoding: 'buffer' });
    promise.child.stdin.end(input);
    return promise;
  }
  await assert.rejects(run(['host', 'remove', 'lab']), error => error.code === 2 && /--yes/.test(error.stderr));
  await assert.rejects(run(['--state', join(home, 'missing'), 'status']), error => error.code === 3 && /not-running/.test(error.stderr));
  assert.deepEqual(calls, []);
  const assigned = await run(['host', 'profile', 'lab', 'claude']);
  assert.deepEqual(JSON.parse(assigned.stdout), answers['host.profile']);
  assert.deepEqual(calls.map(([method]) => method), ['host.list', 'profile.list', 'host.profile']);
  assert.deepEqual(calls.at(-1), ['host.profile', { host_id: 'h1', profile_id: 'p1', _via: 'cli' }, 'test-owner=fixture']);
  assert.match(String((await run(['--format', 'table', 'host', 'list'])).stdout), /HOST ID.*\nlab.*online/);
  const token = await run(['host', 'bootstrap', '--name', 'new', '--json']);
  assert.deepEqual(JSON.parse(token.stdout), answers['host.bootstrap_token']);
  assert.match(String(token.stderr), /loopback.*--origin/);
  assert.doesNotMatch(String(token.stderr), /example-sensitive/);
  const raw = await run(['rpc', 'host.get', '{"host_id":"lab"}', '--format=table']);
  assert.deepEqual(JSON.parse(raw.stdout), host);
  assert.equal(calls.at(-1)[1].host_id, 'lab');
  const download = await run(['files', 'download', 'lab:/srv/app', 'file.bin', '--format=table']);
  assert.deepEqual(download.stdout, bytes);
  assert.equal(calls.at(-1)[1].workspace_id, 'w1');
  const dispatch = ['agent', 'dispatch', '--env', 'lab:/srv/app', '--session', 's1', '--backend', 'codex', '--prompt', '--json', '--op-id', 'op-1'];
  await run(dispatch);
  assert.deepEqual(calls.at(-1), ['agent.dispatch', { environment_id: 'w1', session_id: 's1', backend: 'codex',
    prompt: '--json', op_id: 'op-1', _via: 'cli' }, 'test-owner=fixture']);
  const count = calls.length;
  await assert.rejects(run([...dispatch, 'unexpected']), error => error.code === 2);
  assert.equal(calls.length, count);
  const mcp = await run(['mcp', '--format=table'], '{"jsonrpc":"2.0","method":"ping","id":9}\n');
  assert.deepEqual(JSON.parse(mcp.stdout), { jsonrpc: '2.0', id: 9, result: {} });
});
