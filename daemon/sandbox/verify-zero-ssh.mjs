#!/usr/bin/env node
// Live zero-SSH / zero-Node E2E (Q12): a REAL dsh + the REAL static Go Host Daemon started by the generated
// `curl -fsSL .../bootstrap.sh | bash`, run with a PATH that has NO ssh and NO node. The daemon dials OUT over
// Reverse WebSocket; everything (dsh native tools, Sidebar file ops, uploads, Git, browse, select, sandbox seam,
// reconnect) then runs over that single link.
//
//   node daemon/sandbox/verify-zero-ssh.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
// The dsh process harness lives with the dev tests; load it by path so this stays a standalone deploy check.
const { startDsh } = await import(new URL('scripts/dev/dsh-process.mjs', `file://${REPO}/`).href);
const SDK = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const MODULES = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const DIST = join(REPO, 'daemon/dist');
for (const k of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) delete process.env[k];
process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost';

// A PATH holding only what a bare Linux host has: crucially no `ssh` and no `node`.
const bin = mkdtempSync(join(tmpdir(), 'zs-bin-'));
for (const tool of ['bash', 'sh', 'curl', 'sed', 'awk', 'tr', 'cat', 'hostname', 'id', 'uname', 'sha256sum', 'seq', 'sleep', 'mkdir', 'chmod', 'mv', 'rm', 'nohup', 'grep', 'git', 'rg', 'env', 'pwd', 'echo', 'printf', 'ls', 'cp', 'head', 'dirname', 'basename']) {
  const found = spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim();
  if (found && !existsSync(join(bin, tool))) symlinkSync(found, join(bin, tool));
}
assert.equal(existsSync(join(bin, 'ssh')) || existsSync(join(bin, 'node')), false);

const dshRoot = mkdtempSync(join(tmpdir(), 'zs-dsh-'));
const home = mkdtempSync(join(tmpdir(), 'zs-home-'));
const project = join(mkdtempSync(join(tmpdir(), 'zs-proj-')), 'work');
mkdirSync(join(project, 'src'), { recursive: true });
writeFileSync(join(project, 'a.txt'), 'hello from the host\n');
writeFileSync(join(project, 'src', 'b.txt'), 'bytes on the host\n');
const dsh = await startDsh({ root: dshRoot, sdk: SDK, modules: MODULES, env: { AGENT_STUDIO_DAEMON_DIST: DIST, AGENT_STUDIO_DIAGNOSTICS: '1' } });
// EnvironmentChannel state value of a serving workspace (ChannelState.connected in the kernel).
const CHANNEL_UP = 'connected';
const ok = msg => console.log(`[PASS] ${msg}`);
const text = r => r.content.map(b => b.text ?? '').join('');

let lastErr;
async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(e => { lastErr = e.message; return undefined; });
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}; last error: ${lastErr}`);
    await sleep(150);
  }
}

try {
  const boot = await dsh.rpc('host.bootstrap_token', { name: 'zero-ssh-box', tags: ['linux'] });
  const out = execFileSync(join(bin, 'bash'), ['-c', boot.command], { encoding: 'utf8', timeout: 60000, env: { PATH: bin, HOME: home, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } });
  assert.match(out, /zero-SSH Reverse WebSocket/);
  const host = await waitFor(async () => (await dsh.rpc('host.list', {})).find(h => h.name === 'zero-ssh-box' && h.daemon_online), 'host online via reverse WS');
  assert.equal(host.transport, 'daemon');
  assert.equal(host.node.path, null, 'host reports NO node');
  assert.ok(host.managed_config_dir);
  ok(`bootstrap: host online over Reverse WS (no ssh, no node on host) arch=${host.arch}`);
  assert.equal((await fetch(boot.script_url)).status, 401);
  ok('bootstrap token is single-use');

  const browse = await dsh.rpc('host.browse', { host_id: host.host_id, path: project });
  assert.deepEqual(browse.entries, ['src']);
  const sel = await dsh.rpc('host.select', { tags: ['linux'] });
  assert.equal(sel.chosen, host.host_id);
  assert.ok(sel.candidates[0].resources.cores >= 1);
  ok('host.browse + host.select (resources) over daemon');

  const ws = await dsh.rpc('workspace.create', { host_id: host.host_id, root: project, name: 'zs-project' });
  assert.equal(ws.connection.state, CHANNEL_UP);
  ok('workspace opened over daemon');

  const list = await dsh.rpc('file.list', { workspace_id: ws.workspace_id, path: '' });
  assert.deepEqual(list.entries.map(e => e.name).sort(), ['a.txt', 'src']);
  const dl = await dsh.rpc('file.download', { workspace_id: ws.workspace_id, path: 'a.txt' });
  assert.equal(Buffer.from(dl.data, 'base64').toString(), 'hello from the host\n');
  const payload = Buffer.alloc(1_300_000, 7);
  const up = await dsh.rpc('file.upload.begin', { workspace_id: ws.workspace_id, path: 'src', name: 'big.bin', size: payload.length });
  for (let off = 0; off < payload.length; off += up.chunk_bytes) {
    await dsh.rpc('file.upload.chunk', { upload_id: up.upload_id, offset: off, data: payload.subarray(off, off + up.chunk_bytes).toString('base64') });
  }
  assert.equal((await dsh.rpc('file.upload.commit', { upload_id: up.upload_id })).size, payload.length);
  assert.equal(readFileSync(join(project, 'src', 'big.bin')).equals(payload), true);
  ok('FileTransfer list/download/chunked upload (zero Node)');

  const git = m => dsh.rpc(m, { workspace_id: ws.workspace_id });
  await git('git.init');
  execFileSync(join(bin, 'git'), ['config', '--local', 'user.name', 't'], { cwd: project });
  execFileSync(join(bin, 'git'), ['config', '--local', 'user.email', 't@t'], { cwd: project });
  const st = await git('git.status');
  assert.equal(st.repository, true);
  await dsh.rpc('git.stage', { workspace_id: ws.workspace_id, paths: ['a.txt'] });
  const c = await dsh.rpc('git.commit', { workspace_id: ws.workspace_id, message: 'zero-ssh commit' });
  assert.equal(c.commit.subject, 'zero-ssh commit');
  ok('Git init/status/stage/commit via exec.* (zero SSH)');

  const created = await dsh.rpc('diag.native', { namespace: 'session', method: 'create', args: { request: { workspaceId: ws.dsh_workspace_id } } });
  const tool = (name, args) => dsh.rpc('diag.tool', { session_id: created.sessionId, name, args });
  const shell = await tool('bash', { description: 'pwd', command: 'pwd; echo zs > zs.txt' });
  assert.equal(shell.is_error, false, text(shell));
  assert.equal(text(shell).split('\n')[0], project);
  assert.equal(readFileSync(join(project, 'zs.txt'), 'utf8'), 'zs\n');
  assert.match(text(await tool('read', { file_path: 'a.txt' })), /hello from the host/);
  assert.equal((await tool('write', { file_path: 'w.txt', content: 'via write\n' })).is_error, false);
  assert.equal((await tool('edit', { file_path: 'w.txt', old_string: 'via', new_string: 'by' })).is_error, false);
  assert.equal(readFileSync(join(project, 'w.txt'), 'utf8'), 'by write\n');
  assert.ok(text(await tool('grep', { pattern: 'bytes on the host' })).includes('b.txt'));
  assert.ok(text(await tool('glob', { pattern: '**/*.txt' })).includes('a.txt'));
  ok('dsh native bash/read/write/edit/grep/glob over daemon');

  // I11: drop the link by killing the daemon; the supervisor-less restart re-dials and the workspace recovers by itself.
  const pid = Number(readFileSync(join(home, '.agent-studio/daemon-state/daemon.pid'), 'utf8'));
  process.kill(pid, 'SIGKILL');
  const seen = new Set();
  await waitFor(async () => {
    const c = (await dsh.rpc('workspace.get', { workspace_id: ws.workspace_id })).connection;
    seen.add(`${c.state}:${c.code ?? ''}`);
    return c.state !== CHANNEL_UP;
  }, `workspace to leave connected (saw ${[...seen]})`);
  console.log('   states:', [...seen].join(' '));
  ok('link loss -> workspace fails closed');
  const tokenFile = join(home, '.agent-studio/daemon-state/host.token');
  const child = spawnSync('bash', ['-c', `nohup "${home}/.agent-studio/daemon/agent-studio-daemon" --state-dir "${home}/.agent-studio/daemon-state" --listen-uds "${home}/.agent-studio/daemon-state/daemon.sock" --connect-url "${boot.ws_url}" --host-id "${host.host_id}" --token-file "${tokenFile}" >/dev/null 2>&1 </dev/null &`], { env: { PATH: bin, HOME: home } });
  assert.equal(child.status, 0);
  await waitFor(async () => (await dsh.rpc('workspace.get', { workspace_id: ws.workspace_id })).connection.state === CHANNEL_UP, 'workspace auto-reconnect', 30000);
  assert.equal((await dsh.rpc('file.list', { workspace_id: ws.workspace_id, path: '' })).entries.length > 0, true);
  ok('daemon re-dials -> workspace reconnects automatically');

  // A wrong token is refused at the WebSocket upgrade.
  const bad = await fetch(`${boot.origin}/agent-studio/daemon-ws`, { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', authorization: `Bearer ${'0'.repeat(64)}`, 'x-agent-studio-host-id': host.host_id } }).then(r => r.status, () => 'refused');
  assert.ok(bad === 401 || bad === 'refused');
  ok('bad host token rejected at upgrade');

  await dsh.rpc('workspace.remove', { workspace_id: ws.workspace_id });
  console.log('\nALL ZERO-SSH / ZERO-NODE CHECKS PASSED');
} finally {
  try {
    const pidFile = join(home, '.agent-studio/daemon-state/daemon.pid');
    if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  } catch { /* already gone */ }
  spawnSync('pkill', ['-f', `${home}/.agent-studio/daemon/agent-studio-daemon`]);
  await dsh.stop();
  for (const p of [dshRoot, home, bin, join(project, '..')]) rmSync(p, { recursive: true, force: true });
}
