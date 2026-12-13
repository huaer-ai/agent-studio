// #116: execute the actual issued command against loopback routes. No systemd,
// Docker, SSH, Node or user tools on the installer's PATH; only a fixture daemon.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StudioError } from '../store.mjs';
import { BootstrapService, installBootstrapRoutes } from './bootstrap-service.mjs';

const CALLBACK = '/agent-studio/register-callback';
const SCRIPT = '/agent-studio/bootstrap.sh';
const HOST_TOKEN = 'a'.repeat(64);
const DAEMON = `#!/bin/bash
if [ "$1" = connect-uds ]; then [ "$2" = --socket ] && [ -S "$3" ]; exit $?; fi
ln -s "$HOME/test.sock" "$HOME/.agent-studio/daemon-state/daemon.sock"
`;

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'as116-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  for (const name of ['bash', 'curl', 'sha256sum', 'uname', 'mkdir', 'chmod', 'mv', 'rm', 'awk', 'sed', 'cat', 'nohup', 'ln', 'sleep']) {
    symlinkSync(`/usr/bin/${name}`, join(bin, name));
  }
  stub('id', 'if [ "$1" = -u ]; then echo 1000; else echo test; fi');
  stub('hostname', 'echo test-host');
  stub('tr', 'echo fake-machine-id');
  for (const arch of ['amd64', 'arm64']) writeFileSync(join(home, `agent-studio-daemon-linux-${arch}`), DAEMON);

  const routes = new Map();
  const server = createServer((req, res) => routes.get(req.url.split('?')[0])(req, res));
  const socket = createSocket(client => client.end());
  t.after(() => {
    server.close(); socket.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  socket.listen(join(home, 'test.sock'));
  await once(socket, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hosts = { registerBootstrapped: async () => ({ name: 'edge', host_id: 'host-test' }) };
  const bootstrap = new BootstrapService({ hosts, distDir: home, getOrigin: () => origin, daemonHub: { issueHostToken: () => HOST_TOKEN } });
  installBootstrapRoutes({ bootstrap, webServer: { register({ path, handler }) {
    routes.set(path, handler);
    return () => routes.delete(path);
  } } });
  const issued = bootstrap.issueToken('owner', { name: 'edge' });
  const run = async () => {
    const result = await new Promise((resolve, reject) => {
      execFile('/bin/bash', ['-c', issued.command], {
        cwd: home, env: { HOME: home, PATH: bin, NO_PROXY: '*' }, timeout: 10_000,
      }, (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) { reject(new Error('Bootstrap did not exit normally')); return; }
        resolve({ code: error?.code ?? 0, output: stdout + stderr });
      });
    });
    for (const secret of [issued.token, HOST_TOKEN, 'sensitive-detail']) assert.ok(!result.output.includes(secret), 'bootstrap output must not disclose secrets');
    return result;
  };
  return { run, routes, home, hosts, issued, stub };
}

test('#116: expired download reports an actionable error and exits nonzero without installing', async t => {
  const { run, home, issued } = await fixture(t);
  t.mock.method(Date, 'now', () => Date.parse(issued.expires_at));
  const { code, output } = await run();
  assert.notEqual(code, 0);
  assert.match(output, /expired or already used.*regenerate/i);
  assert.equal(existsSync(join(home, '.agent-studio')), false);
});

test('#116: interrupted downloads and unexpected HTTP 200 responses never execute even their first line', async t => {
  const { run, routes, home } = await fixture(t);
  const partial = 'echo partial > "$HOME/ran"\n';
  for (const interrupted of [true, false]) {
    routes.set(SCRIPT, (_req, res) => {
      if (interrupted) res.setHeader('content-length', partial.length + 50);
      res.setHeader('connection', 'close');
      res.end(partial);
    });
    const { code, output } = await run();
    assert.notEqual(code, 0);
    assert.match(output, interrupted ? /download failed/i : /incomplete or invalid/i);
    assert.equal(existsSync(join(home, 'ran')), false);
  }
});

test('#116: an expired or corrupt binary download never installs or reaches registration', async t => {
  const { run, routes, home } = await fixture(t);
  let callbacks = 0;
  routes.set(CALLBACK, (_req, res) => { callbacks++; res.end(); });
  for (const status of [401, 200]) {
    for (const path of routes.keys()) {
      if (path.startsWith('/agent-studio/bin/')) routes.set(path, (_req, res) => { res.writeHead(status); res.end('sensitive-detail'); });
    }
    const { code, output } = await run();
    assert.notEqual(code, 0);
    assert.match(output, status === 401 ? /expired or already used/i : /SHA-256 mismatch/i);
    assert.deepEqual(readdirSync(join(home, '.agent-studio/daemon')), []);
    assert.equal(callbacks, 0);
  }
});

test('#116: callback gives safe next steps for name conflicts, expired tokens and malformed replies', async t => {
  const { run, routes, home } = await fixture(t);
  const detail = `sensitive-detail ${HOST_TOKEN}`;
  for (const [status, body, hint] of [
    [400, { ok: false, error: { code: 'agent-studio/host-name-taken', message: detail } }, /host-name-taken.*different name.*regenerate/i],
    [401, detail, /expired or already used.*regenerate/i],
    [502, detail, /HTTP 502.*check central/i],
    [200, { ok: true, host_id: 'host-test', host_token: HOST_TOKEN, ws_url: detail }, /invalid registration response/i],
  ]) {
    routes.set(CALLBACK, (req, res) => { req.resume(); res.writeHead(status); res.end(JSON.stringify(body)); });
    const { code, output } = await run();
    assert.notEqual(code, 0);
    assert.match(output, hint);
    assert.equal(existsSync(join(home, '.agent-studio/daemon-state/host.token')), false);
  }
});

test('#116: route error envelopes preserve typed codes but not internal exception details', async t => {
  const { run, hosts, routes } = await fixture(t);
  hosts.registerBootstrapped = async () => { throw new StudioError('host-name-taken', 'sensitive-detail'); };
  const callback = routes.get(CALLBACK);
  let response;
  routes.set(CALLBACK, (req, res) => {
    const end = res.end.bind(res);
    res.end = body => { response = JSON.parse(body); return end(body); };
    return callback(req, res);
  });
  const { code, output } = await run();
  assert.notEqual(code, 0);
  assert.equal(response.error.code, 'agent-studio/host-name-taken');
  assert.doesNotMatch(response.error.message, /sensitive-detail/);
  assert.match(output, /different name/i);
});

test('#116: a local socket never claims central connectivity; replay exits nonzero', async t => {
  const { run } = await fixture(t);
  const { code, output } = await run();
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /Done!|\bonline\b/i);
  assert.match(output, /local daemon started.*Reverse WebSocket connection NOT confirmed/i);
  assert.match(output, /refresh hosts.*daemon\.log/i);
  const replay = await run();
  assert.notEqual(replay.code, 0);
  assert.match(replay.output, /already used.*regenerate/i);
});

test('#116: failed user service startup exits nonzero with the right journal command', async t => {
  const { run, stub } = await fixture(t);
  stub('systemctl', '[ "$1" = --user ] && [ "$2" = status ]');
  const { code, output } = await run();
  assert.notEqual(code, 0);
  assert.match(output, /startup failed.*journalctl --user -u agent-studio-daemon.service/i);
  assert.doesNotMatch(output, /Done!|local daemon started/i);
});
