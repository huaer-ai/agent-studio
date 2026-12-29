// R4 Wave 1 PR 2 security regression suite (control_plane):
// SEC-P1-1 Chromium capture proxy/env/sandbox, SEC-P1-4 SuperAgent PR policy/control gates,
// SEC-P1-5 DNS-pinned bounded fetch + IPv6 SSRF ranges, Sidebar POST CSRF, host clone & bootstrap hardening.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  buildChromiumEnv, buildChromiumLaunchConfig, isAllowedProxyTarget, startCaptureProxy,
} from './preview-screenshot-proxy.mjs';
import { createSuperAgentGuard, SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { isLoopbackOrMetadataPluginHost, isPrivateOrLoopbackPluginHost } from '../profiles/host-guard.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { installRawRoutes } from '../sidebar/raw-routes.mjs';
import { handleHostGitClone, handleHostMkdir, validateGitCloneUrl } from './host-onboarding-rpc.mjs';
import { runDaemonExecWithStdin } from './subscription-auth-exec.mjs';
import { renderBootstrapScript } from '../hosts/bootstrap-script.mjs';

describe('R4 Wave 1 PR 2: control_plane security hardening', () => {
  it('SEC-P1-1: capture proxy strictly allows only 127.0.0.1:<targetPort> and blocks CONNECT, Upgrade & other loopback ports', async () => {
    const allowedSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'leak=1' });
      res.end('preview-ok');
    });
    const forbiddenSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('dsh-secret');
    });
    await new Promise(r => allowedSrv.listen(0, '127.0.0.1', r));
    await new Promise(r => forbiddenSrv.listen(0, '127.0.0.1', r));
    const allowedPort = allowedSrv.address().port;
    const forbiddenPort = forbiddenSrv.address().port;
    const proxy = await startCaptureProxy(allowedPort);
    try {
      assert.equal(isAllowedProxyTarget(`http://127.0.0.1:${allowedPort}/app?x=1`, allowedPort), '/app?x=1');
      assert.equal(isAllowedProxyTarget(`http://127.0.0.1:${forbiddenPort}/`, allowedPort), null);
      assert.equal(isAllowedProxyTarget('https://example.com/', allowedPort), null);

      const rawProxyReq = reqLine => new Promise((resolve, reject) => {
        const sock = net.connect(proxy.port, '127.0.0.1', () => { sock.write(reqLine); });
        let data = '';
        sock.on('data', chunk => { data += chunk.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });

      const okResp = await rawProxyReq(`GET http://127.0.0.1:${allowedPort}/hello HTTP/1.1\r\nHost: 127.0.0.1:${allowedPort}\r\nConnection: close\r\n\r\n`);
      assert.match(okResp, /^HTTP\/1\.1 200 OK/);
      assert.match(okResp, /preview-ok/);
      assert.doesNotMatch(okResp, /set-cookie/i);

      const blockedPort = await rawProxyReq(`GET http://127.0.0.1:${forbiddenPort}/api HTTP/1.1\r\nHost: 127.0.0.1:${forbiddenPort}\r\nConnection: close\r\n\r\n`);
      assert.match(blockedPort, /^HTTP\/1\.1 403 Forbidden/);

      const blockedConnect = await rawProxyReq(`CONNECT 127.0.0.1:${forbiddenPort} HTTP/1.1\r\nHost: 127.0.0.1:${forbiddenPort}\r\n\r\n`);
      assert.match(blockedConnect, /^HTTP\/1\.1 403 Forbidden/);

      const blockedUpgrade = await rawProxyReq(`GET http://127.0.0.1:${allowedPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${allowedPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      assert.match(blockedUpgrade, /^HTTP\/1\.1 403 Forbidden/);

      assert.ok(proxy.getBlockedCount() >= 3);
    } finally {
      await proxy.close();
      await new Promise(r => allowedSrv.close(r));
      await new Promise(r => forbiddenSrv.close(r));
    }

    const cfg = buildChromiumLaunchConfig({
      proxyPort: 45678, userDataDir: '/tmp/as-prof', width: 1280, height: 800,
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', AGENT_STUDIO_TOKEN: 'tok' },
    });
    assert.equal(cfg.args.includes('--no-sandbox'), false, 'must NOT pass --no-sandbox by default');
    assert.ok(cfg.args.includes('--proxy-server=http://127.0.0.1:45678'));
    assert.ok(cfg.args.includes('--proxy-bypass-list=<-loopback>'));
    assert.ok(cfg.args.includes('--host-resolver-rules=MAP * ~NOTFOUND'));
    assert.equal(cfg.env.OPENAI_API_KEY, undefined);
    assert.equal(cfg.env.AGENT_STUDIO_TOKEN, undefined);
    assert.equal(buildChromiumEnv('/tmp/p', { PATH: '/bin', SECRET: 'x' }).SECRET, undefined);
  });

  it('SEC-P1-4: SuperAgent guard blocks pr.control resume/unbind and pr.bind policy escalations', () => {
    const guard = createSuperAgentGuard({
      ctx: {},
      coordinator: { list: () => [] },
      store: { principal: 'owner', audit() {} },
      principal: 'owner',
    });
    const superExec = { agent: { agentPreset: SUPER_AGENT_PRESET_ID } };

    for (const cmd of ['trigger_fix', 'reset_budget', 'resume', 'unbind']) {
      assert.throws(
        () => guard(superExec, { method: 'pr.control', args: { command: cmd } }),
        err => err?.code === 'super-agent-approval-forbidden',
        `pr.control ${cmd} must be blocked for Super Agent`,
      );
    }
    assert.doesNotThrow(() => guard(superExec, { method: 'pr.control', args: { command: 'pause' } }));

    for (const badPolicy of [
      { push_policy: 'auto_push_worktree' },
      { auto_push_on_fix: true },
      { trusted_reviewers: ['evil'] },
      { max_auto_rounds: 10 },
      { protected_paths: [] },
      { api_route: 'central_direct' },
    ]) {
      assert.throws(
        () => guard(superExec, { method: 'pr.bind', args: { environment_id: 'w1', policy: badPolicy } }),
        err => err?.code === 'super-agent-governance-forbidden',
      );
    }
    assert.doesNotThrow(() => guard(superExec, { method: 'pr.bind', args: { environment_id: 'w1', pr_number: 1 } }));
  });

  it('SEC-P1-5 & IPv6 SSRF: host-guard blocks IPv6 tunnel/site-local/IMDS and pinnedCentralFetch bounds response bytes', async () => {
    for (const bad of ['100.100.100.200', 'fd00:ec2::254', 'fec0::1', '2002:7f00:1::1', '2001::1', '2001:db8::1']) {
      assert.equal(isLoopbackOrMetadataPluginHost(bad), true, `${bad} must be blocked as loopback/metadata`);
      assert.equal(isPrivateOrLoopbackPluginHost(bad), true, `${bad} must be blocked as non-public`);
    }

    const bigBody = 'x'.repeat(5000);
    const mockFetch = async () => ({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => bigBody,
    });
    const res = await pinnedCentralFetch('https://api.example.com/v1/models', {
      maxBytes: 128, fetchImpl: mockFetch,
    });
    assert.equal(res.truncated, true);
    assert.equal((await res.text()).length, 128);

    await assert.rejects(
      () => pinnedCentralFetch('https://169.254.169.254/latest/meta-data/', { fetchImpl: mockFetch }),
      err => err?.code === 'forge-egress-denied',
    );
  });

  it('Sidebar POST /sidebar/write and /sidebar/upload reject cross-site Origin / Sec-Fetch-Site', async () => {
    const exact = new Map();
    const webServer = {
      exact, prefixes: new Map(), upgrades: new Map(),
      register(r) { exact.set(r.path, r); return () => exact.delete(r.path); },
      registerUpgrade() { return () => {}; },
    };
    webServer.register({ kind: 'exact', path: '/sidebar/write', handler: () => { throw new Error('must not reach original'); } });
    webServer.register({ kind: 'exact', path: '/sidebar/upload', handler: () => { throw new Error('must not reach original'); } });
    const dispose = installRawRoutes({
      webServer, admit: () => true, session: () => undefined, files: () => ({}), anchorsRoot: '/tmp/anchors',
    });
    try {
      for (const path of ['/sidebar/write', '/sidebar/upload']) {
        let status = 0;
        const res = { writeHead(s) { status = s; }, end() {}, headersSent: false };
        await exact.get(path).handler({
          method: 'POST', url: `${path}?sessionId=s1`,
          headers: { host: '127.0.0.1:3091', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        }, res);
        assert.equal(status, 403, `${path} must reject cross-site POST with 403`);
      }
    } finally {
      dispose();
    }
  });

  it('Host onboarding clone enforces SSRF/protected-dir guards, BASE_CONFIG and GIT_LFS_SKIP_SMUDGE=1', async () => {
    assert.throws(() => validateGitCloneUrl('http://169.254.169.254/latest/meta-data'), err => err?.code === 'egress-ssrf-blocked');
    assert.throws(() => validateGitCloneUrl('https://127.0.0.1/repo.git'), err => err?.code === 'egress-ssrf-blocked');

    const calls = [];
    const deps = {
      hosts: { get: () => ({ host_id: 'h1', name: 'box', state: 'ready' }) },
      daemons: { getClient: () => ({ closed: false }) },
      profiles: {},
      store: { audit() {} },
    };
    await assert.rejects(
      () => handleHostMkdir('owner', { host_id: 'h1', path: '/etc', name: 'evil' }, deps, async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      err => err?.code === 'unsafe-path',
    );
    await handleHostGitClone('owner', {
      host_id: 'h1', repo_url: 'https://github.com/org/repo.git', parent_dir: '/home/ubuntu/src',
    }, deps, async (_d, argv, opts) => {
      calls.push({ argv, opts });
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const cloneCall = calls.find(c => c.argv[0] === 'git');
    assert.ok(cloneCall, 'git clone invoked');
    assert.equal(cloneCall.opts.env.GIT_LFS_SKIP_SMUDGE, '1');
    assert.ok(cloneCall.argv.includes('core.hooksPath=/dev/null'));
    assert.ok(cloneCall.argv.includes('core.symlinks=false'));
  });

  it('runDaemonExecWithStdin kills timed-out exec and bootstrap script hardens sd_esc, KillMode=process & curl -K', async () => {
    const killed = [];
    const client = {
      onNotification: () => () => {},
      execStart: async () => ({}),
      execStdin: async () => ({}),
      execKill: async p => { killed.push(p.id); },
    };
    await assert.rejects(
      () => runDaemonExecWithStdin(client, { execId: 'exec-timeout-1', argv: ['sleep', '10'], stdinText: '', timeoutMs: 25 }),
      /timed out/,
    );
    assert.deepEqual(killed, ['exec-timeout-1']);

    const script = renderBootstrapScript({
      origin: 'https://studio.example.com', name: 'box1', allow_insecure: false,
      digests: { 'linux/amd64': 'a'.repeat(64), 'linux/arm64': 'b'.repeat(64) },
    }, 'f'.repeat(64));
    assert.match(script, /curl -qs --max-time 120 -K -/);
    assert.doesNotMatch(script, /\/agent-studio\/bin\/\$BIN_NAME\?token=/);
    assert.match(script, /KillMode=process/);
    assert.match(script, /sd_esc\(\)\s*\{[\s\S]*?\\r[\s\S]*?\\n[\s\S]*?\}/);
  });
});
