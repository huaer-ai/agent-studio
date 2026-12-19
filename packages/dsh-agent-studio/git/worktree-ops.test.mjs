import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { GitService } from './git-service.mjs';
import {
  parseWorktreeInitConfig,
  requireWorktreeInitApproval,
  worktreeInitDigest,
  worktreeSettlePush,
  worktreeStatusOnTarget,
} from './worktree-ops.mjs';
import { isManagedWorktreePath, validateWorkspaceCreate } from '../providers/workspace-helpers.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';

const execFileAsync = promisify(execFile);

function localRun() {
  return async (argv, { cwd, env, maxBytes = 1 << 20 } = {}) => {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...env },
        maxBuffer: maxBytes,
      });
      return { exitCode: 0, stdout, stderr, truncated: false };
    } catch (err) {
      return {
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: String(err.stdout ?? ''),
        stderr: String(err.stderr ?? err.message ?? ''),
        truncated: false,
      };
    }
  };
}

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  return stdout.trim();
}

test('worktreeStatusOnTarget computes dirty counts and commits ahead of baseCommit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-ops-status-'));
  try {
    await git(dir, 'init', '-b', 'main');
    writeFileSync(join(dir, 'a.txt'), 'v1\n');
    await git(dir, 'add', 'a.txt');
    await git(dir, 'commit', '-m', 'base commit');
    const baseCommit = await git(dir, 'rev-parse', 'HEAD');

    await git(dir, 'checkout', '-b', 'task/demo');
    writeFileSync(join(dir, 'a.txt'), 'v2\n');
    await git(dir, 'add', 'a.txt');
    await git(dir, 'commit', '-m', 'feat: task change');
    writeFileSync(join(dir, 'untracked.txt'), 'wip\n');

    const svc = new GitService({ run: localRun(), root: dir, sandbox: false });
    const st = await worktreeStatusOnTarget(svc, {
      baseCommit,
      hasUpstream: true,
      upstreamUrl: 'https://github.com/acme/repo.git',
    });

    assert.equal(st.branch, 'task/demo');
    assert.equal(st.dirty, true);
    assert.equal(st.untracked, 1);
    assert.equal(st.ahead, 1);
    assert.equal(st.behind, 0);
    assert.equal(st.commits.length, 1);
    assert.equal(st.commits[0].subject, 'feat: task change');
    assert.equal(st.has_upstream, true);
    assert.equal(st.upstream_url, 'https://github.com/acme/repo.git');
    assert.equal(st.execution_location, 'host');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worktreeSettlePush fails with worktree-no-upstream when hasUpstream=false and routes sandbox via gateway with zero secrets', async () => {
  let called = false;
  const seenInvocations = [];
  const fakeRun = async (argv, opts) => {
    called = true;
    seenInvocations.push({ argv, opts });
    if (argv.includes('config')) return { exitCode: 0, stdout: '', stderr: '' };
    return { exitCode: 0, stdout: 'Everything up-to-date\n', stderr: '' };
  };
  const sandboxGit = new GitService({ run: fakeRun, root: '/workspace', sandbox: true });

  await assert.rejects(
    () => worktreeSettlePush(sandboxGit, { branch: 'task/no-remote', hasUpstream: false }),
    err => err?.code === 'worktree-no-upstream',
  );
  assert.equal(called, false, 'git must never be invoked when hasUpstream=false');

  // Even if caller passes credentials with a real token, sandbox mode MUST route via gateway and NEVER pass token into argv or env.
  const secretToken = 'ghp_super_secret_token_never_in_container';
  const res = await worktreeSettlePush(sandboxGit, {
    branch: 'task/gateway-push',
    hasUpstream: true,
    gatewayHosts: ['github.com'],
    credentials: [{ host: 'github.com', username: 'x-access-token', token: secretToken }],
  });
  assert.equal(res.pushed, true);
  assert.equal(res.branch, 'task/gateway-push');
  const pushCall = seenInvocations.find(c => c.argv.includes('push'));
  assert.ok(pushCall, 'expected git push invocation');
  const joinedArgv = pushCall.argv.join(' ');
  const serializedEnv = JSON.stringify(pushCall.opts.env ?? {});
  assert.match(joinedArgv, /url\.http:\/\/127\.0\.0\.1:18080\/_git\/github\.com\/\.insteadOf=https:\/\/github\.com\//);
  assert.equal(joinedArgv.includes(secretToken), false, 'secret token must never appear in sandbox argv');
  assert.equal(serializedEnv.includes(secretToken), false, 'secret token must never appear in sandbox env');
});

test('worktreeSettlePush pushes real task branch to upstream in host mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-ops-push-'));
  try {
    const bare = join(dir, 'origin.git');
    const work = join(dir, 'work');
    await execFileAsync('git', ['init', '--bare', bare]);
    await execFileAsync('git', ['clone', bare, work]);
    await git(work, 'checkout', '-b', 'main');
    writeFileSync(join(work, 'f.txt'), 'init\n');
    await git(work, 'add', 'f.txt');
    await git(work, 'commit', '-m', 'init');
    await git(work, 'push', '-u', 'origin', 'main');

    await git(work, 'checkout', '-b', 'task/settle-test');
    writeFileSync(join(work, 'f.txt'), 'settled\n');
    await git(work, 'add', 'f.txt');
    await git(work, 'commit', '-m', 'feat: settle');

    const svc = new GitService({ run: localRun(), root: work, sandbox: false, protocols: 'file:https:ssh' });
    const out = await worktreeSettlePush(svc, { branch: 'task/settle-test', hasUpstream: true });
    assert.equal(out.pushed, true);
    const remoteHeads = await git(bare, 'branch', '--list');
    assert.match(remoteHeads, /task\/settle-test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseWorktreeInitConfig enforces strict whitelist and host confirmation digest', () => {
  const parsed = parseWorktreeInitConfig(JSON.stringify({
    setup_commands: ['npm ci'],
    readonly_caches: ['node_modules', '.cache/yarn'],
  }));
  assert.deepEqual(parsed.setup_commands, ['npm ci']);
  assert.deepEqual(parsed.readonly_caches, ['node_modules', '.cache/yarn']);

  // Unknown keys or escaping paths must be rejected.
  assert.throws(
    () => parseWorktreeInitConfig(JSON.stringify({ setup_commands: ['echo ok'], env: { SECRET: '1' } })),
    err => err?.code === 'invalid-worktree-config',
  );
  assert.throws(
    () => parseWorktreeInitConfig(JSON.stringify({ readonly_caches: ['../etc/passwd'] })),
    err => err?.code === 'invalid-git-path',
  );

  // Sandbox allows repo-authored setup_commands; host requires exact SHA-256 digest confirmation.
  const digest = worktreeInitDigest(parsed);
  assert.equal(requireWorktreeInitApproval(parsed, { kind: 'sandbox' }).approved, true);
  assert.throws(
    () => requireWorktreeInitApproval(parsed, { kind: 'host' }),
    err => err?.code === 'worktree-init-confirmation-required' && err.digest === digest,
  );
  assert.equal(requireWorktreeInitApproval(parsed, { kind: 'host', confirmedDigest: digest }).approved, true);
});

test('validateWorkspaceCreate forbids manually registering .agent-studio/worktrees paths', () => {
  assert.equal(isManagedWorktreePath('/home/alice/.agent-studio/worktrees'), true);
  assert.equal(isManagedWorktreePath('/home/alice/.agent-studio/worktrees/env-1'), true);
  assert.equal(isManagedWorktreePath('/srv/projects/app'), false);

  const fakeHosts = { get: () => ({ state: 'ready', docker_ready: true, transport: 'daemon', daemon_online: true }) };
  for (const badRoot of ['/home/alice/.agent-studio/worktrees', '/home/alice/.agent-studio/worktrees/env-other']) {
    assert.throws(
      () => validateWorkspaceCreate({
        principal: 'owner',
        host_id: 'h1',
        root: badRoot,
        name: 'sneaky',
        kind: 'host',
        hosts: fakeHosts,
      }),
      err => err?.code === 'unsafe-sandbox-root',
    );
  }
});

test('DaemonClient maps structured worktree_code errors and round-trips worktree.* RPCs', async () => {
  const fromDaemon = new PassThrough();
  const toDaemon = new PassThrough();
  const client = new DaemonClient({ input: fromDaemon, output: toDaemon });

  toDaemon.on('data', chunk => {
    const req = JSON.parse(String(chunk).trim());
    if (req.method === 'worktree.remove') {
      fromDaemon.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32020, message: 'worktree-dirty-or-unpushed: ahead=1', data: { worktree_code: 'worktree-dirty-or-unpushed' } },
      }) + '\n');
    } else if (req.method === 'worktree.list') {
      fromDaemon.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { worktrees_root: '/home/u/.agent-studio/worktrees', records: [], orphans: [] },
      }) + '\n');
    }
  });

  const listed = await client.listWorktrees();
  assert.equal(listed.worktrees_root, '/home/u/.agent-studio/worktrees');

  await assert.rejects(
    () => client.removeWorktree('env-1', false),
    err => err?.code === 'worktree-dirty-or-unpushed' && err.worktreeCode === 'worktree-dirty-or-unpushed',
  );
  client.close();
});
