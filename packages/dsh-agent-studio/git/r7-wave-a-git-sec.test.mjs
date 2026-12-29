import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseConfigList, redact, unsafeConfigKeys } from './git-parse.mjs';
import { blameArgs } from './git-extra.mjs';
import { GitService } from './git-service.mjs';
import { BootstrapService } from '../hosts/bootstrap-service.mjs';
import { renderBootstrapCommand } from '../hosts/bootstrap-script.mjs';
import { SSH_ALIAS, sshScript } from '../hosts/ssh-host.mjs';
import { validateGitCloneUrl } from '../cli/host-onboarding-rpc.mjs';
import { Store } from '../store.mjs';

const execFileAsync = promisify(execFile);
const FSOPS_SRC = readFileSync(fileURLToPath(new URL('../transfer/fsops.host.mjs', import.meta.url)), 'utf8');
const UPLOAD_SRC = readFileSync(fileURLToPath(new URL('../transfer/upload.host.mjs', import.meta.url)), 'utf8');

describe('R7 Wave A (#382) Git & Transport Security Regressions', () => {
  it('SEC-01/02/11: rejects U+2028/U+2029/control-char config keys, diff.*.textconv, protocol.allow, http.sslKey', () => {
    const lineSepPayload = 'local\x00core.sshcommand\u2028x\nevil\x00local\x00diff.evil.textconv\n/bin/sh\x00local\x00protocol.file.allow\nalways\x00local\x00http.sslkey\n/etc/shadow\x00';
    const hits = unsafeConfigKeys(parseConfigList(lineSepPayload), { network: true });
    assert.ok(hits.some(k => k.includes('core.sshcommand')), `expected U+2028 key rejected: ${hits}`);
    assert.ok(hits.includes('diff.evil.textconv'), `expected diff.evil.textconv rejected: ${hits}`);
    assert.ok(hits.includes('protocol.file.allow'), `expected protocol.file.allow rejected: ${hits}`);
    assert.ok(hits.includes('http.sslkey'), `expected http.sslkey rejected: ${hits}`);
    assert.ok(blameArgs('a.txt').includes('--no-textconv'), 'blameArgs must include --no-textconv');
  });

  it('SEC-05: redact strips URL-encoded secrets, Authorization headers, and GitHub/JWT/LLM tokens', () => {
    const sec = 'ghp_1234567890abcdef1234567890+=/';
    const raw = `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig1234567890 url=https://user:pass123@git.example/r.git enc=${encodeURIComponent(sec)} raw=${sec}`;
    const out = redact(raw, [sec]);
    assert.equal(out.includes('pass123'), false);
    assert.equal(out.includes('sig1234567890'), false);
    assert.equal(out.includes(encodeURIComponent(sec)), false);
    assert.equal(out.includes(sec), false);
  });

  it('SEC-04: bootstrap script_url omits ?token= and renderBootstrapCommand passes Bearer via curl -K stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-boot-'));
    const store = new Store(join(dir, 'db.sqlite'));
    try {
      writeFileSync(join(dir, 'agent-studio-daemon-linux-amd64'), Buffer.from('ELF-dummy'));
      const svc = new BootstrapService({
        store, distDir: dir,
        hosts: { list: () => [], get: () => { throw new Error('nope'); } },
        profiles: { get: () => null },
        getOrigin: () => 'https://studio.example',
      });
      const issued = await svc.issueToken(store.principal, { name: 'node-1', origin: 'https://studio.example' });
      assert.equal(issued.script_url.includes('token='), false, 'script_url must not carry ?token=');
      assert.ok(issued.command.includes('curl -qs --max-time 30 -K -'), 'bootstrap command must pipe Authorization header via curl -K -');
      assert.equal(issued.command.includes('?token='), false);
      const rendered = renderBootstrapCommand('https://studio.example/s', '#!/bin/sh\necho ok\n', 'tok123');
      assert.equal(rendered.includes('?token='), false);
      assert.ok(rendered.includes('Authorization: Bearer'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SEC-06: fsops and upload strip SUID/SGID/sticky bits and never create world-writable files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-fsops-'));
    try {
      const target = join(dir, 'suid.txt');
      writeFileSync(target, 'old');
      chmodSync(target, 0o4755);
      const runFsops = (spec, input = '') => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', FSOPS_SRC, JSON.stringify(spec)], { input, encoding: 'utf8' }));
      const st = runFsops({ op: 'stat', root: dir, path: 'suid.txt' });
      assert.equal(st.ok, true);
      const wr = runFsops({ op: 'write', root: dir, path: 'suid.txt', expectedVersion: st.value.version }, 'new');
      assert.equal(wr.ok, true);
      assert.equal(statSync(target).mode & 0o7000, 0, 'fsops.write must strip special mode bits');

      const wrFresh = runFsops({ op: 'write', root: dir, path: 'fresh.txt' }, 'secret-text');
      assert.equal(wrFresh.ok, true);
      assert.equal(statSync(join(dir, 'fresh.txt')).mode & 0o7022, 0, 'new files created by fsops.write must not be group/world-writable or special');

      const upOut = execFileSync(process.execPath, ['--input-type=module', '-e', UPLOAD_SRC, JSON.stringify({ root: dir, dir: '', name: 'up.bin', size: 3, max: 1024, overwrite: true })], { input: Buffer.from('abc'), encoding: 'utf8' });
      assert.ok(upOut.includes('"event":"done"'));
      assert.equal(statSync(join(dir, 'up.bin')).mode & 0o7022, 0, 'uploaded files must not be group/world-writable or special');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SEC-07 & CP-CLI-10: validates SSH alias and rejects embedded URL credentials in host.clone_repo', async () => {
    assert.equal(SSH_ALIAS.test('-oProxyCommand=id'), false);
    assert.equal(SSH_ALIAS.test('host;id'), false);
    assert.equal(SSH_ALIAS.test('gpu-node_01.internal'), true);
    assert.throws(() => sshScript('-oProxyCommand=id', 'true'), err => err?.code === 'invalid-ssh-alias');

    assert.throws(
      () => validateGitCloneUrl('https://user:ghp_secret123456@github.com/acme/repo.git'),
      err => err?.code === 'secret-in-plain-value',
    );
    assert.throws(
      () => validateGitCloneUrl('https://ghp_tokenonly@github.com/acme/repo.git'),
      err => err?.code === 'secret-in-plain-value',
    );
    assert.equal(validateGitCloneUrl('ssh://git@github.com/acme/repo.git').url, 'ssh://git@github.com/acme/repo.git');
  });

  it('SEC-02 E2E: GitService.guard rejects repo-local diff.*.textconv before any git command runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['config', 'diff.evil.textconv', 'touch /tmp/pwn'], { cwd: dir });
      const run = async (argv, { cwd, env = {}, maxBytes = 1 << 20 }) => {
        try {
          const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, maxBuffer: maxBytes + 1, encoding: 'utf8' });
          return { exitCode: 0, stdout, stderr, truncated: false };
        } catch (err) {
          return { exitCode: typeof err.code === 'number' ? err.code : -1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message), truncated: false };
        }
      };
      const svc = new GitService({ root: dir, run });
      await assert.rejects(() => svc.status(), err => err?.code === 'git-unsafe-config');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
