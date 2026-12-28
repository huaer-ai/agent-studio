#!/usr/bin/env node
// Opt-in, local Linux Docker. Requires setup-deps.sh, the built Go daemon and
// a trusted Studio image containing node >=18, git, rg and bash. No paid API.
// SANDBOX_IMAGE=agent-studio-sandbox:local node daemon/sandbox/verify-coding-session.mjs
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startDsh } from '../../scripts/dev/dsh-process.mjs';
import { localOpenCode } from './opencode-replay.mjs';

// Black-box Workspace RPC contract (EnvironmentChannel, not AgentRun).
const CHANNEL_UP = 'connected', RUN_COMPLETED = 'completed';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const sdk = process.env.AGENT_STUDIO_SDK ?? join(repo, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(repo, '.deps/ssh/node_modules');
const image = process.env.SANDBOX_IMAGE ?? 'agent-studio-sandbox:local';
for (const k of Object.keys(process.env)) if (/^(http|https|all)_proxy$/i.test(k)) delete process.env[k];
const cmd = (file, args, options) => execFileSync(file, args, { encoding: 'utf8', timeout: 30000, ...options });
cmd('docker', ['image', 'inspect', '--format', '{{.Id}}', image]); // never pull a missing image
const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'as-code-'));
const home = join(root, 'host'), bin = join(root, 'bin'), central = join(root, 'central');
const env = { HOME: home, PATH: bin, NO_PROXY: '127.0.0.1', LANG: 'C.UTF-8' };
const read = path => readFileSync(path, 'utf8');
const git = (cwd, ...args) => cmd('git', args, { cwd, env });
const projects = ['receipts', 'sibling'];
const ok = message => console.log('[PASS]', message);
async function until(fn, description, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`timeout: ${description}`);
}

// Cut only this fixture's daemon transport. Nothing is installed on the host,
// no system networking is modified and the daemon stays alive throughout.
function loopbackRelay(origin) {
  const { port } = new URL(origin);
  const sockets = new Set();
  let online = true;
  const server = createServer(client => {
    if (!online) return client.destroy();
    const upstream = connect(Number(port), '127.0.0.1');
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.on('error', () => peer.destroy());
      socket.on('close', () => { sockets.delete(socket); peer.destroy(); });
      socket.pipe(peer);
    }
  });
  return { server, setOnline(value) {
    online = value;
    if (!value) for (const socket of sockets) socket.destroy();
  } };
}

function seed(name) {
  const cwd = join(home, name);
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(cwd, 'test'));
  const put = (path, text) => writeFileSync(join(cwd, path), `${text}\n`);
  put('src/project.txt', name);
  put('src/total.mjs', 'export function total(order) { const {price, qty} = order; return price * qty; }');
  put('src/receipt.mjs', `import {total} from './total.mjs';\nexport function receipt(order) { return 'USD ' + total(order); }`);
  put('src/cli.mjs', `import {receipt} from './receipt.mjs';\nimport {readFileSync} from 'node:fs';\nconsole.log(receipt(JSON.parse(readFileSync(process.argv[2]))));`);
  put('build.mjs', `import {cpSync} from 'node:fs';\ncpSync('src', 'dist', {recursive:true});`);
  put('订单 01.json', JSON.stringify({ price: 875, qty: 3, discount: 150 }));
  put('test/receipt.test.mjs', `import {test} from 'node:test';
import assert from 'node:assert/strict';
import {total} from '../src/total.mjs';
import {receipt} from '../src/receipt.mjs';
const order = { price:875, qty:3, discount:150 };
test('no discount', () => assert.equal(total({price:5,qty:2}),10));
test('discount', () => assert.equal(total(order),2475));
test('currency', () => assert.equal(receipt(order),'USD 24.75'));`);
  put('.gitignore', 'dist/');
  put('notes.md', 'original');
  git(cwd, 'init', '-qb', 'main');
  git(cwd, 'config', 'user.name', 'Studio fixture');
  git(cwd, 'config', 'user.email', 'test@studio.invalid');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'Seed project');
  put('notes.md', 'staged by user');
  git(cwd, 'add', 'notes.md');
  put('notes.md', 'unstaged by user');
  return cwd;
}

let dsh, relay, opencode;
const work = [];
let pendingRun;
async function verify() {
  // Deliberately exclude systemctl, ssh and node from the execution host PATH.
  mkdirSync(bin);
  mkdirSync(home);
  for (const name of 'bash sh curl sed awk tr cat hostname id uname sha256sum seq sleep mkdir chmod mv rm nohup grep git rg docker env pwd echo printf ls cp head dirname basename'.split(' ')) {
    symlinkSync(cmd('which', [name]).trim(), join(bin, name));
  }
  const profile = join(central, 'dsh/profiles/studio-smoke'), marker = join(central, 'result.json');
  mkdirSync(profile, { recursive: true });
  copyFileSync(new URL('./coding-model.mjs', import.meta.url), join(profile, 'coding-model.mjs'));
  dsh = await startDsh({ root: central, sdk, modules,
    env: { AGENT_STUDIO_DAEMON_DIST: join(repo, 'daemon/dist'), AGENT_STUDIO_DIAGNOSTICS: '1' },
    extraPlugins: [{ id: 'coding-fixture', name: './coding-model.mjs', config: { marker } }],
  });
  const { rpc } = dsh;
  const native = (method, request) => rpc('diag.native', { namespace: 'session', method, args: { request } });
  const file = session => rpc('diag.native', { namespace: 'workspaceFiles', method: 'read',
    args: { workspaceFileScopeId: session, location: { path: '/workspace/src/project.txt' }, range: {} } });
  relay = loopbackRelay(dsh.origin);
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const origin = `http://127.0.0.1:${relay.server.address().port}`;
  const boot = await rpc('host.bootstrap_token', { name: 'coding-fixture', origin });
  assert.equal(new URL(boot.script_url).origin, origin);
  // Use the generated script, but never include the one-use URL in an exception.
  const script = await fetch(boot.script_url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(script.status, 200);
  const scriptPath = join(root, 'install.sh');
  writeFileSync(scriptPath, await script.text(), { mode: 0o600 });
  await promisify(execFile)(join(bin, 'bash'), [scriptPath], { env, timeout: 60000 }).catch(e => {
    throw new Error(`fixture bootstrap failed (exit ${e.code})`);
  });
  const host = await until(async () => (await rpc('host.list')).find(h => h.daemon_online), 'daemon registration');
  assert.equal(host.docker_ready, true);
  if (process.argv.includes('--opencode')) opencode = await localOpenCode();
  const { profile_id } = await rpc('profile.apply', { name: 'offline-coding', content: {
    egress_rules: [{ match: '*', action: 'deny' }], sandbox_spec: { image }, ...opencode?.profile,
  } });
  await rpc('host.profile', { host_id: host.host_id, profile_id });
  for (const name of projects) {
    const path = seed(name);
    const ws = await rpc('workspace.create', { host_id: host.host_id, name, root: path, kind: 'sandbox' });
    work.push(ws);
    assert.equal(ws.connection.state, CHANNEL_UP);
    const [container] = JSON.parse(cmd('docker', ['inspect', ws.container_id]));
    assert.equal(container.HostConfig.NetworkMode, 'none');
    assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.equal(container.Mounts.find(m => m.Destination === '/workspace')?.Source, path);
    const { sessionId } = await native('create', { workspaceId: ws.dsh_workspace_id });
    ws.session = sessionId;
  }
  const [target, sibling] = work;
  assert.notEqual(target.container_id, sibling.container_id);
  const path = target.remote_root, sessionId = target.session;
  for (const ws of work) assert.equal((await file(ws.session)).text.trim(), ws.name);
  ok('two live sessions resolve identical paths to distinct projects via native WorkspaceFiles');
  await native('selectModel', { sessionId, provider: 'coding-fixture', model: 'receipt' });
  await native('prompt', { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'fixture:fix-receipt' }] });
  const report = await until(() => {
    const line = existsSync(marker) && read(marker);
    return line && line.endsWith('\n') && JSON.parse(line);
  }, 'real dsh agent tool results', 90000).catch(error => {
    console.error(dsh.log().split('\n').filter(line => line.includes('[receipt check]')).slice(-5));
    throw error;
  });
  assert.deepEqual(report, { calls: 11 });
  assert.equal(cmd('docker', ['exec', '-w', '/workspace', target.container_id, 'node', 'dist/cli.mjs', '订单 01.json']), 'USD 24.75\n');
  assert.equal(git(path, 'show', '--pretty=format:', '--name-only', 'HEAD').trim(), 'src/receipt.mjs\nsrc/total.mjs\ntest/discount.test.mjs');
  assert.equal(git(path, 'show', ':notes.md'), 'staged by user\n');
  assert.equal(read(join(path, 'notes.md')), 'unstaged by user\n');
  for (const ws of work) {
    assert.equal(git(ws.remote_root, 'status', '--porcelain'), 'MM notes.md\n');
    assert.deepEqual(readdirSync(ws.anchor_path), []);
  }
  assert.equal(git(sibling.remote_root, 'rev-list', '--count', 'HEAD').trim(), '1');
  assert.equal(existsSync(join(sibling.remote_root, 'dist')), false);
  ok('11 native AgentLoop calls: two failures → glob/grep/read → edit/write → four passes → build/CLI → selective commit');
  const tool = (name, args) => rpc('diag.tool', { session_id: sessionId, name, args });
  const pwd = async workdir => {
    const result = await tool('bash', { description: 'Check the current directory', command: 'pwd', workdir });
    assert.equal(result.is_error, false);
    return result.content.map(b => b.text).join('').trim();
  };
  assert.equal(await pwd('src'), '/workspace/src');
  assert.equal(await pwd('/workspace/src'), '/workspace/src');
  for (const run_in_background of [false, true]) {
    const invalid = await tool('bash', { description: 'Check rejected command directory', command: 'pwd', workdir: '..', run_in_background });
    assert.ok(invalid.is_error && invalid.content.some(b => b.text?.includes('working-directory-outside-workspace')));
  }
  assert.equal(await pwd(), '/workspace');
  const outside = await tool('read', { file_path: '../sibling/src/project.txt' });
  assert.ok(outside.is_error && outside.content.some(b => b.text?.includes('escapes sandbox root')));
  ok('per-command cwd resets; invalid foreground/background directories and a sibling read are refused');

  // E7 / I11: use an explicit command rather than an AI binary for the
  // transport test. An order arriving via the bind mount releases the job
  // only after the link is down, without racing a fixed reconnect delay.
  const job = {
    op_id: randomUUID(), environment_id: target.workspace_id, session_id: sessionId, backend: 'opencode',
    argv: ['/bin/sh', '-ec', `test -e /.dockerenv && test "$(pwd)" = /workspace || exit 3
      echo waiting-for-order
      for i in $(seq 1 300); do
        if test -f dist/order.json; then
          node dist/cli.mjs dist/order.json >> dist/ledger.txt
          echo receipt-saved
          exit 0
        fi
        sleep 0.1
      done
      exit 4`],
  };
  const { run_id } = await rpc('agent.dispatch', job);
  pendingRun = run_id;
  const attach = last_seq => rpc('agent.control', { op_id: randomUUID(), run_id, command: 'attach', last_seq });
  const cursor = await until(async () => {
    const { events } = await attach(0);
    return events.find(e => e.data?.text?.includes('waiting-for-order'))?.seq;
  }, 'in-container job waiting for input', 12000);
  const getTarget = () => rpc('workspace.get', { workspace_id: target.workspace_id });
  const connected = async () => (await getTarget()).connection.state === CHANNEL_UP;
  await assert.rejects(rpc('workspace.remove', { workspace_id: target.workspace_id }), { code: 'agent-studio/workspace-in-use' });
  relay.setOnline(false);
  await until(async () => !await connected(), 'daemon disconnected');
  await assert.rejects(file(sessionId), /offline|suspend|disconnect|unavailable|closed|not-connected/i);
  const denied = await tool('bash', { description: 'Refuse offline write', command: 'echo wrong > offline.txt' });
  assert.equal(denied.is_error, true);
  assert.equal(existsSync(join(path, 'offline.txt')), false);
  assert.deepEqual(readdirSync(target.anchor_path), []);
  const ledger = join(path, 'dist/ledger.txt');
  linkSync(join(path, '订单 01.json'), join(path, 'dist/order.json'));
  await until(() => existsSync(ledger) && read(ledger) === 'USD 24.75\n', 'job finishes while disconnected');
  relay.setOnline(true);
  await until(connected, 'automatic reconnect');
  assert.equal((await getTarget()).container_id, target.container_id);
  assert.equal((await file(sessionId)).text.trim(), target.name);
  const replay = await until(async () => {
    const value = await attach(cursor);
    return value.events.some(e => e.kind === 'exited') && value;
  }, 'final job events');
  assert.equal(replay.truncated, false);
  assert.equal(replay.run.state, RUN_COMPLETED);
  pendingRun = undefined;
  assert.equal(replay.events.filter(e => e.data?.text?.includes('receipt-saved')).length, 1);
  replay.events.forEach((e, i) => assert.equal(e.seq, cursor + i + 1));
  assert.deepEqual((await attach(replay.events.at(-1).seq)).events, []);
  assert.equal((await rpc('agent.dispatch', job)).run_id, run_id, 'the original dispatch receipt is idempotent');
  assert.equal(read(ledger), 'USD 24.75\n');
  assert.equal(git(path, 'rev-list', '--count', 'HEAD').trim(), '2');
  ok('active job blocks removal, finishes offline, and replays once without another ledger entry or commit');
  await remove(target);
  work.shift();
  await assert.rejects(file(sessionId), /workspace-removed/);
  const removed = await tool('bash', { description: 'Check removed session', command: 'pwd' });
  assert.ok(removed.is_error && removed.content.some(b => b.text?.includes('workspace-removed')));
  assert.equal((await file(sibling.session)).text.trim(), sibling.name);
  ok('removed session denied; sibling still serves its own data');
  if (opencode) {
    const version = cmd('docker', ['exec', sibling.container_id, 'opencode', '--version']).trim();
    console.log('OpenCode in the second sandbox:', version);
    await opencode.verify({ ws: sibling, rpc, native, file, relay, until, git, pending: id => { pendingRun = id; } });
  }
}

async function remove(ws) {
  assert.ok(projects.includes(ws.name) && ws.remote_root === join(home, ws.name));
  assert.equal(ws.anchor_path, join(central, 'state/anchors', ws.workspace_id, ws.name));
  assert.equal(realpathSync(ws.remote_root), ws.remote_root);
  const mount = cmd('docker', ['inspect', '--format', '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}', ws.container_id]);
  assert.equal(mount.trim(), ws.remote_root);
  await dsh.rpc('workspace.remove', { workspace_id: ws.workspace_id });
  assert.ok(existsSync(join(ws.remote_root, '.git')));
}

try { await verify(); }
finally {
  relay?.setOnline(true);
  opencode?.close();
  try {
    if (work.length) await until(async () => (await dsh.rpc('host.list')).some(h => h.daemon_online), 'cleanup connection');
    if (pendingRun) await dsh.rpc('agent.control', { op_id: randomUUID(), run_id: pendingRun, command: 'interrupt', force: true });
    for (const ws of work) await remove(ws);
  } finally {
    relay?.setOnline(false);
    relay?.server.close();
    await dsh?.stop();
    const pidPath = join(home, '.agent-studio/daemon-state/daemon.pid');
    if (existsSync(pidPath)) {
      const pid = Number(read(pidPath));
      assert.ok(pid > 1 && realpathSync(`/proc/${pid}/exe`).startsWith(`${home}/.agent-studio/daemon/`));
      process.kill(pid, 'SIGTERM');
    }
  }
  assert.ok(dirname(root) === base && realpathSync(root) === root && root.startsWith(join(base, 'as-code-')));
  rmSync(root, { recursive: true, force: true });
}
