// Regression tests for Round-2 Control Plane fixes (#208, #209).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { EnvironmentKind, EnvironmentState, HostArch, HostState, Store, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { unsafeConfigKeys } from '../git/git-parse.mjs';
import { normalizeContent } from '../profiles/schema.mjs';
import { DaemonDeployer } from '../hosts/daemon-deployer.mjs';
import { DaemonSubprocess } from '../hosts/daemon-subprocess.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { WorkspaceProvider } from '../providers/workspace-provider.mjs';
import { installBootstrapRoutes } from '../hosts/bootstrap-service.mjs';

const UPLOAD_HOST_PATH = fileURLToPath(new URL('../transfer/upload.host.mjs', import.meta.url));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('#208 control-plane security hardening', () => {
  it('unsafeConfigKeys blocks Git proxy, TLS, extraheader, cookiefile, followredirects, and url.insteadOf on network ops', () => {
    const entries = [
      { scope: 'local', key: 'remote.origin.proxy', value: 'http://attacker:8080' },
      { scope: 'local', key: 'http.proxy', value: 'http://attacker:8080' },
      { scope: 'local', key: 'http.https://github.com.proxy', value: 'http://attacker:8080' },
      { scope: 'local', key: 'http.proxyauthmethod', value: 'basic' },
      { scope: 'local', key: 'http.sslverify', value: 'false' },
      { scope: 'local', key: 'http.sslcainfo', value: '/tmp/evil.pem' },
      { scope: 'local', key: 'http.sslcapath', value: '/tmp/certs' },
      { scope: 'local', key: 'http.sslbackend', value: 'openssl' },
      { scope: 'local', key: 'http.schannelcheckrevoke', value: 'false' },
      { scope: 'local', key: 'http.https://github.com.extraheader', value: 'X-Leak: 1' },
      { scope: 'local', key: 'http.cookiefile', value: '/etc/passwd' },
      { scope: 'local', key: 'http.followredirects', value: 'true' },
      { scope: 'worktree', key: 'url.https://evil.example/.insteadof', value: 'https://github.com/' },
      { scope: 'local', key: 'url.https://evil.example/.pushinsteadof', value: 'https://github.com/' },
      // Non-local scope (e.g. Studio -c command override) must NOT be flagged.
      { scope: 'command', key: 'url.http://127.0.0.1:18080/_git/github.com/.insteadof', value: 'https://github.com/' },
    ];
    const badNet = unsafeConfigKeys(entries, { network: true });
    assert.equal(badNet.length, entries.length - 1, `missing unsafe network keys: ${JSON.stringify(badNet)}`);
    assert.deepEqual(unsafeConfigKeys(entries, { network: false }), []);
  });

  it('schema.mjs blocks loopback/metadata/inet_aton/private SSRF literals for github, gitlab, and git plugins', () => {
    const bad = [
      { name: 'g-hex', source_kind: 'git', source: 'https://0xa9fea9fe/org/repo.git' },
      { name: 'g-cgnat', source_kind: 'git', source: 'https://100.64.0.1/org/repo.git' },
      { name: 'g-short', source_kind: 'git', source: 'https://127.1/org/repo.git' },
      { name: 'gh-loop', source_kind: 'github', host: '127.0.0.1', repo: 'org/repo' },
      { name: 'gh-meta', source_kind: 'github', host: '169.254.169.254', repo: 'org/repo' },
      { name: 'gh-rfc1918', source_kind: 'github', host: '10.0.0.5', repo: 'org/repo' },
      { name: 'gh-hex', source_kind: 'github', source: 'https://0xa9fea9fe/org/repo.git' },
      { name: 'gl-loop', source_kind: 'gitlab', host: '127.0.0.1', repo: 'org/repo' },
      { name: 'gl-localhost', source_kind: 'gitlab', host: 'sub.localhost', repo: 'org/repo' },
      { name: 'gl-meta', source_kind: 'gitlab', host: '169.254.169.254', repo: 'org/repo' },
      { name: 'gl-octal', source_kind: 'gitlab', source: 'https://0177.0.0.1/org/repo.git' },
    ];
    for (const pl of bad) {
      assert.throws(() => normalizeContent({ plugins: [pl] }), err => err?.code === 'invalid-profile', `expected reject for ${pl.name}`);
    }
    // Self-hosted corporate GitLab on RFC1918 or internal hostname remains valid.
    assert.doesNotThrow(() => normalizeContent({
      plugins: [
        { name: 'gl-ip', source_kind: 'gitlab', host: '10.20.30.40:8443', repo: 'team/plugin' },
        { name: 'gl-dns', source_kind: 'gitlab', host: 'gitlab.corp.internal', repo: 'team/plugin' },
      ],
    }));
  });
});

describe('#209 control-plane concurrency, lifecycle, and transport fixes', () => {
  it('WorkspaceProvider.reconcile() and dispose() await in-flight connecting.promise and guard openAndBind vs reconnect', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-r2-wp-'));
    const store = new Store(dir);
    const router = new SessionRouter();
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,0,'{}',?,?)`,
    ).run('h1', store.principal, 'box1', 'ssh', 'box1', '[]', HostState.ready, 1, 'a'.repeat(64), at, at);
    const anchor = join(dir, 'anchors', 'ws1', 'proj');
    mkdirSync(anchor, { recursive: true });
    store.db.prepare(
      `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,1,?,0,?,?)`,
    ).run('ws1', store.principal, 'proj', 'h1', EnvironmentKind.host, '/srv/proj', anchor, EnvironmentState.ready, at, at);

    const openGate1 = deferred();
    let openCount = 0;
    const closedEnvs = [];
    const hosts = {
      environments: new Map(),
      onEvent: () => () => {},
      async openEnvironment(_p, { key, root }) {
        const idx = ++openCount;
        if (idx === 1) await openGate1.promise;
        const env = {
          id: idx, key, generation: 1, isolation: 'host',
          fs: { async resolve() { return root; }, async stat() { return { type: 'directory' }; } },
          subprocess: { spawn() {} }, lost: new Promise(() => {}),
          async close() { closedEnvs.push(idx); if (hosts.environments.get(key) === env) hosts.environments.delete(key); },
        };
        hosts.environments.set(key, env);
        return env;
      },
    };
    const wp = new WorkspaceProvider({
      store, hosts, router, anchorsRoot: join(dir, 'anchors'),
      registry: { async create() { return { id: 'd1' }; }, async delete() {} },
      profiles: { async refresh() {} },
    });

    // 1. Start in-flight connect -> reconcile().settled MUST wait for connecting.promise (not resolve immediately on wrapper object).
    const c1 = wp.connect('ws1');
    const rec = await wp.reconcile();
    let settledDone = false;
    const settledP = rec.settled.then(() => { settledDone = true; });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(settledDone, false, 'reconcile().settled must wait for in-flight connecting.promise');

    // 2. Concurrent reconnect() waits for c1, closes env1 cleanly, and binds fresh env2.
    const rP = wp.reconnect(store.principal, 'ws1');
    openGate1.resolve();
    await Promise.all([c1, settledP]);
    const view = await rP;
    assert.equal(settledDone, true);
    assert.equal(view.connection.state, 'connected');
    assert.equal(hosts.environments.get('ws:ws1')?.id, 2);
    assert.ok(closedEnvs.includes(1), 'env1 must be closed by reconnect');

    // 3. dispose() waits for in-flight connecting.promise too.
    const openGate3 = deferred();
    hosts.openEnvironment = async (_p, { key, root }) => {
      await openGate3.promise;
      const env = {
        id: 3, key, generation: 1, isolation: 'host',
        fs: { async resolve() { return root; }, async stat() { return { type: 'directory' }; } },
        subprocess: { spawn() {} }, lost: new Promise(() => {}),
        async close() { if (hosts.environments.get(key) === env) hosts.environments.delete(key); },
      };
      hosts.environments.set(key, env);
      return env;
    };
    await wp.close('ws1');
    const c3 = wp.connect('ws1');
    let disposedDone = false;
    const dispP = wp.dispose().then(() => { disposedDone = true; });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(disposedDone, false, 'dispose() must wait for in-flight connecting.promise');
    openGate3.resolve();
    const [c3Res] = await Promise.allSettled([c3, dispP]);
    assert.equal(c3Res.status, 'rejected');
    assert.equal(disposedDone, true);
  });

  it('DaemonDeployer.probeOccupancyClient ref-counts coalesced ephemeral client across concurrent callers', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-r2-probe-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const idA = 'a'.repeat(64);
    const at = now();
    store.db.prepare(
      `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,docker_ready,tools_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,'{"daemon_managed":true}',?,?)`,
    ).run('h-probe', store.principal, 'probe-host', 'ssh', 'probe-host', '[]', HostState.ready, 1, idA, at, at);

    const gate = deferred();
    let connectCalls = 0, closeCalls = 0, closed = false;
    const daemons = new DaemonDeployer({
      store,
      profiles: { hostProfileForExecution: () => null },
      connectFn: async () => {
        connectCalls += 1;
        await gate.promise;
        return {
          get closed() { return closed; },
          async info() { return { arch: HostArch.amd64, identity: idA }; },
          async listSandboxes() { assert.equal(closed, false, 'underlying client must stay open while leased'); return { containers: [] }; },
          close() { closeCalls += 1; closed = true; },
        };
      },
    });

    const p1 = daemons.probeOccupancyClient('h-probe');
    const p2 = daemons.probeOccupancyClient('h-probe');
    gate.resolve();
    const [lease1, lease2] = await Promise.all([p1, p2]);
    assert.equal(connectCalls, 1);
    assert.equal(lease1.ephemeral, true);
    assert.equal(lease2.ephemeral, true);

    // Caller 1 finishes and closes its lease (even twice) -> underlying client stays open for Caller 2.
    lease1.client.close();
    lease1.client.close();
    assert.equal(closeCalls, 0);
    await lease2.client.listSandboxes();

    // Caller 2 finishes -> underlying client closes exactly once.
    lease2.client.close();
    assert.equal(closeCalls, 1);
    assert.equal(closed, true);
  });

  it('DaemonProcess.stdin handles write errors without crashing & resolveExecutable runs inside container_id', async () => {
    const listeners = new Map();
    const starts = [];
    const daemon = {
      onNotification(m, fn) { listeners.set(m, fn); return () => listeners.delete(m); },
      onClose() { return () => {}; },
      async execWhich() { throw new Error('bare host execWhich must not be called for container_id'); },
      async execStart(params) {
        starts.push(params);
        if (params.argv[0] === '/bin/sh') {
          queueMicrotask(() => {
            const emit = listeners.get('exec.event');
            emit?.({ id: params.id, kind: 'stdout', data_b64: Buffer.from('/usr/bin/git\n').toString('base64') });
            emit?.({ id: params.id, kind: 'exit', exit_code: 0 });
          });
        }
        return { pid: 101 };
      },
      async execStdin() { throw new Error('broken-pipe'); },
      async execKill() { return { ok: true }; },
    };

    const sub = new DaemonSubprocess(daemon, { container_id: 'ctr-123', root: '/srv/proj' });
    const resolved = await sub.resolveExecutable('git');
    assert.equal(resolved, '/usr/bin/git');
    assert.equal(starts[0].container_id, 'ctr-123');
    assert.equal(starts[0].cwd, '/workspace');

    const proc = sub.spawn({ argv: ['cat'], cwd: '/workspace', stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } });
    await proc.started;
    // Writing to stdin when execStdin rejects must NOT throw uncaught 'error' event on Writable.
    await new Promise(resolve => proc.stdin.write('hi', () => resolve()));
    assert.ok(proc.stdinError?.message.includes('broken-pipe'));
    proc.terminate();
  });

  it('HostProvider.register() obeys K4 terminal state and cannot resurrect a removed host', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-r2-hp-'));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const verifyGate = deferred();
    const hp = new HostProvider({
      store,
      modules: dir,
      provision: async () => verifyGate.promise,
    });
    hp.localDigest = async () => ({ version: '0.1.0', sha256: '0'.repeat(64) });

    // Case 1: removed while verify() succeeds -> must throw host-not-found and remain removed.
    const reg1 = hp.register(store.principal, { name: 'box-term-1', alias: 'box-term-1' });
    const row1 = store.db.prepare('SELECT host_id FROM hosts WHERE name=?').get('box-term-1');
    hp.remove(store.principal, row1.host_id);
    verifyGate.resolve({
      identity: 'a'.repeat(64), hostname: 'box-term-1', platform: 'linux-x64',
      version: '0.1.0', helper: '/bin/h', sha256: '0'.repeat(64), node: '/bin/node', nodeVersion: 'v24.0.0', tools: {},
    });
    await assert.rejects(() => reg1, err => err.code === 'host-not-found');
    assert.equal(store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get(row1.host_id).state, HostState.removed);

    // Case 2: removed while verify() fails -> must remain removed (not overwritten to failed).
    const failGate = deferred();
    hp.provision = async () => failGate.promise;
    const reg2 = hp.register(store.principal, { name: 'box-term-2', alias: 'box-term-2' });
    const row2 = store.db.prepare('SELECT host_id FROM hosts WHERE name=?').get('box-term-2');
    hp.remove(store.principal, row2.host_id);
    failGate.reject(new Error('ssh-unreachable'));
    await assert.rejects(() => reg2, /ssh-unreachable/);
    assert.equal(store.db.prepare('SELECT state FROM hosts WHERE host_id=?').get(row2.host_id).state, HostState.removed);
  });

  it('upload.host.mjs re-checks parent symlink TOCTOU and handles mid-upload overwrite cleanly', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-r2-up-'));
    const ws = join(dir, 'ws');
    const outside = join(dir, 'outside');
    mkdirSync(join(ws, 'sub'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const uploadSource = readFileSync(UPLOAD_HOST_PATH, 'utf8');
    const runUpload = (spec, onReady) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', uploadSource, JSON.stringify(spec)], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      const events = [];
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          events.push(ev);
          if (ev.event === 'ready') onReady(child.stdin);
        }
      });
      child.on('error', reject);
      child.on('close', code => resolve({ code, events }));
    });

    // 1. overwrite: true succeeds even if a regular file appears between ready and complete.
    const res1 = await runUpload(
      { root: ws, dir: 'sub', name: 'race.txt', max: 1024, size: 5, overwrite: true },
      stdin => {
        writeFileSync(join(ws, 'sub', 'race.txt'), 'older');
        stdin.end('newer');
      },
    );
    assert.equal(res1.code, 0);
    assert.equal(readFileSync(join(ws, 'sub', 'race.txt'), 'utf8'), 'newer');

    // 2. overwrite: true refuses if a symlink appears at destination mid-upload.
    const res2 = await runUpload(
      { root: ws, dir: 'sub', name: 'sym.txt', max: 1024, size: 4, overwrite: true },
      stdin => {
        symlinkSync(join(outside, 'victim'), join(ws, 'sub', 'sym.txt'));
        stdin.end('data');
      },
    );
    assert.equal(res2.code, 1);
    assert.equal(res2.events.at(-1)?.code, 'not-a-file');

    // 3. Swapping intermediate dir 'sub' to an outside symlink mid-upload fails with outside-workspace.
    const res3 = await runUpload(
      { root: ws, dir: 'sub', name: 'escape.txt', max: 1024, size: 4, overwrite: true },
      stdin => {
        renameSync(join(ws, 'sub'), join(ws, 'sub-moved'));
        symlinkSync(outside, join(ws, 'sub'));
        stdin.end('data');
      },
    );
    assert.equal(res3.code, 1);
    assert.equal(res3.events.at(-1)?.code, 'outside-workspace');
  });

  it('bootstrap-service destroys binary read stream when response closes early', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-r2-boot-'));
    const binFile = join(dir, 'agent-studio-daemon-linux-amd64');
    writeFileSync(binFile, Buffer.alloc(64 * 1024, 0x41));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const routes = new Map();
    const dispose = installBootstrapRoutes({
      webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } },
      bootstrap: { binaryForToken: () => ({ fullPath: binFile }), renderScript: () => '', completeCallback: async () => ({}) },
    });
    t.after(dispose);

    const handler = routes.get('/agent-studio/bin/agent-studio-daemon-linux-amd64');
    let pipedStream = null;
    const res = Object.assign(new EventEmitter(), {
      statusCode: 0, headersSent: false,
      setHeader() {}, end() {}, write() { return false; },
      on(ev, fn) { return EventEmitter.prototype.on.call(this, ev, fn); },
      once(ev, fn) { return EventEmitter.prototype.once.call(this, ev, fn); },
      emit(ev, ...args) { return EventEmitter.prototype.emit.call(this, ev, ...args); },
    });
    res.on('pipe', src => { pipedStream = src; });
    handler({ method: 'GET', url: '/agent-studio/bin/agent-studio-daemon-linux-amd64?token=ok' }, res);
    assert.ok(pipedStream, 'binary stream piped to response');
    res.emit('close');
    assert.equal(pipedStream.destroyed, true, 'aborted response must destroy file stream to avoid FD leak');
  });
});
