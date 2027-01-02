import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { dispatchMobileChatRpc } from './mobile-chat-rpc.mjs';
import { installMobileApkRoutes, inspectStagedApk } from './mobile-apk-route.mjs';
import { applyWorkspaceHunk } from '../git/hunk-ops.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test('Wave U1 SEC-P0-4: governance-guard blocks agent.control approve, host.refresh config mutations, diag.*, and sensitive RPCs via mcp/orchestrator', () => {
  for (const via of ['mcp', 'orchestrator']) {
    assert.throws(
      () => assertOwnerGovernanceAllowed('agent.control', via, { input: { run_id: 'r1', command: 'approve', decision: 'allow' } }),
      (e) => e?.code === 'owner-only-governance',
    );
    assert.throws(
      () => assertOwnerGovernanceAllowed('agent.control', via, { input: { run_id: 'r1', command: 'approve', decision: 'approve' } }),
      (e) => e?.code === 'owner-only-governance',
    );
    assert.doesNotThrow(
      () => assertOwnerGovernanceAllowed('agent.control', via, { input: { run_id: 'r1', command: 'approve', decision: 'deny' } }),
    );
    for (const key of ['profile_id', 'executables', 'install_root', 'node']) {
      assert.throws(
        () => assertOwnerGovernanceAllowed('host.refresh', via, { input: { host_id: 'h1', [key]: 'x' } }),
        (e) => e?.code === 'owner-only-governance',
      );
    }
    assert.doesNotThrow(
      () => assertOwnerGovernanceAllowed('host.refresh', via, { input: { host_id: 'h1' } }),
    );
    for (const method of [
      'diag.snapshot', 'host.remove', 'session.chat.history', 'terminal.open', 'terminal.write',
      'dsh.models.upsert', 'agent_auth.login_start', 'skills.save', 'queue.mutate', 'mission.abort',
      'host.mkdir', 'host.git.clone', 'workspace.sandbox.restart', 'workspace.scripts.stop',
    ]) {
      assert.throws(
        () => assertOwnerGovernanceAllowed(method, via, {}),
        (e) => e?.code === 'owner-only-governance',
        `expected ${method} blocked via ${via}`,
      );
    }
  }
  assert.doesNotThrow(
    () => assertOwnerGovernanceAllowed('agent.control', 'cli', { input: { run_id: 'r1', command: 'approve', decision: 'allow' } }),
  );
  assert.doesNotThrow(
    () => assertOwnerGovernanceAllowed('session.chat.history', 'panel', {}),
  );
});

test('Wave U1: session.chat.history enforces owner-only & session.chat.send checks decoded image magic bytes', async () => {
  await assert.rejects(
    () => dispatchMobileChatRpc('session.chat.history', { session_id: 's1' }, undefined, 'owner', { ctx: {}, via: 'orchestrator' }),
    (e) => e?.code === 'owner-only-governance',
  );
  await assert.rejects(
    () => dispatchMobileChatRpc('session.chat.history', { session_id: 's1' }, undefined, 'owner', { ctx: {}, via: 'mcp' }),
    (e) => e?.code === 'owner-only-governance',
  );

  const prompted = [];
  const fakeCtx = {
    get(name) {
      if (name === 'sessionController') return { prompt: async (arg) => { prompted.push(arg); } };
      return null;
    },
  };
  const forged = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  await assert.rejects(
    () => dispatchMobileChatRpc(
      'session.chat.send',
      { session_id: 's1', images: [{ media_type: 'image/png', data_base64: forged, name: 'x.png' }] },
      undefined,
      'owner',
      { ctx: fakeCtx, via: 'panel' },
    ),
    (e) => e?.code === 'invalid-input',
  );

  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]).toString('base64');
  await dispatchMobileChatRpc(
    'session.chat.send',
    { session_id: 's1', images: [{ media_type: 'image/png', data_base64: validPng, name: 'ok.png' }] },
    undefined,
    'owner',
    { ctx: fakeCtx, via: 'panel' },
  );
  assert.equal(prompted.length, 1);
  assert.equal(prompted[0].content[0].type, 'image');
});

test('Wave U1: mobile-apk-route rejects symlink APK (O_NOFOLLOW) and cross-origin requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-u1-apk-'));
  try {
    const apkDir = join(dir, 'android');
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'PK\x03\x04TOP-SECRET-KEY');
    mkdirSync(apkDir, { recursive: true });
    symlinkSync(secretFile, join(apkDir, 'agent-studio-latest.apk'));

    const info = inspectStagedApk({ root: dir });
    assert.equal(info.available, false);

    const routes = new Map();
    const webServer = {
      register({ path, handler }) {
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    };
    const dispose = installMobileApkRoutes({
      webServer,
      admit: () => ({ ok: true, principal: 'owner', peerSignal: new AbortController().signal }),
      root: dir,
    });
    const srv = http.createServer(async (req, res) => {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      const h = routes.get(path);
      if (!h) { res.writeHead(404); res.end(); return; }
      await h(req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/agent-studio/android.apk`);
      assert.equal(r1.status, 404);

      const r2 = await fetch(`http://127.0.0.1:${port}/agent-studio/android-release.json`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(r2.status, 403);
    } finally {
      dispose();
      await new Promise((r) => srv.close(r));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave U1: hunk-ops rejects short expected_diff_hash (<12 hex chars)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-u1-hunk-'));
  try {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    writeFileSync(join(dir, 'a.txt'), 'line1\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'a.txt'), 'line1\nline2\n');

    const entry = {
      root: dir,
      subprocess: {
        spawn({ argv, cwd, env, stdio }) {
          const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
          const outBufs = [], errBufs = [];
          child.stdout.on('data', (c) => outBufs.push(c));
          child.stderr.on('data', (c) => errBufs.push(c));
          const done = new Promise((r) => child.on('close', (exitCode) => r({ exitCode })));
          return {
            stdin: child.stdin,
            done,
            collected: {
              stdout: { truncated: false, readFrom: () => ({ text: Buffer.concat(outBufs).toString('utf8'), truncated: false }) },
              stderr: { readFrom: () => ({ text: Buffer.concat(errBufs).toString('utf8') }) },
            },
          };
        },
      },
    };
    await assert.rejects(
      () => applyWorkspaceHunk({
        entry,
        gitSvc: { git: 'git', root: dir },
        path: 'a.txt',
        hunk_index: 0,
        action: 'stage',
        expected_diff_hash: 'abc123',
      }),
      (e) => e?.code === 'invalid-input',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave U1 ops contracts: sync-android-apk avoids +100 version_code offset and nginx template includes hardening directives', () => {
  const syncScript = readFileSync(join(REPO_ROOT, 'scripts/sync-android-apk.sh'), 'utf8');
  assert.doesNotMatch(syncScript, /\+\s*100|100\s*\+/);
  assert.match(syncScript, /mktemp/);

  const nginxConf = readFileSync(join(REPO_ROOT, 'docs/ops/nginx-agent-studio.conf'), 'utf8');
  assert.match(nginxConf, /proxy_set_header\s+Host\s+\$http_host;/);
  assert.match(nginxConf, /agent-studio-terminal\/stream/);
  assert.match(nginxConf, /Strict-Transport-Security/);
  assert.match(nginxConf, /Referrer-Policy/);
  assert.match(nginxConf, /\/agent-studio\/android\.apk/);
  assert.match(nginxConf, /\/__agent-studio-preview\//);
});
