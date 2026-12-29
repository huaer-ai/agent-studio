import test from 'node:test';
import assert from 'node:assert/strict';
import { HostState } from '../store.mjs';
import { BASE_CONFIG } from '../git/git-parse.mjs';
import {
  deriveCloneFolderName,
  handleHostDockerImages,
  handleHostGitClone,
  handleHostMkdir,
  parseDockerImagesOutput,
  validateGitCloneUrl,
} from './host-onboarding-rpc.mjs';
import { modelSetupHint } from '../client/model-setup.mjs';
import { woDeriveRepoName, woValidateGitUrl } from '../client/workspace-onboarding-helpers.mjs';

test('Stage 8: validateGitCloneUrl and deriveCloneFolderName enforce safe protocols and reject embedded credentials', () => {
  const ok1 = validateGitCloneUrl('https://github.com/huaer-ai/agent-studio.git');
  assert.equal(ok1.sanitized, 'https://github.com/huaer-ai/agent-studio.git');
  assert.equal(deriveCloneFolderName(ok1.url), 'agent-studio');
  assert.equal(woDeriveRepoName('git@github.com:org/my-app.git'), 'my-app');
  assert.equal(woValidateGitUrl('git@github.com:org/my-app.git'), null);
  assert.equal(validateGitCloneUrl('ssh://git@github.com/org/repo.git').sanitized, 'ssh://git@github.com/org/repo.git');

  for (const badCred of [
    'https://user:secret@github.com/huaer-ai/agent-studio.git',
    'https://ghp_secret123@github.com/huaer-ai/agent-studio.git',
    'ssh://git:secret@github.com/org/repo.git',
  ]) {
    assert.throws(() => validateGitCloneUrl(badCred), err => err?.code === 'secret-in-plain-value', `should reject ${badCred}`);
  }

  for (const bad of ['-u/bin/sh', 'file:///etc/passwd', 'ext::sh -c id', 'https://github.com/a b', '']) {
    assert.throws(() => validateGitCloneUrl(bad), `should reject ${bad}`);
    assert.notEqual(woValidateGitUrl(bad), null, `client validator should reject ${bad}`);
  }
});

test('Stage 8: handleHostMkdir creates directory safely and rejects traversal/invalid names', async () => {
  const calls = [];
  const deps = {
    hosts: { get: () => ({ host_id: 'h1', name: 'arm64', state: HostState.ready }) },
    daemons: { getClient: () => ({ closed: false }) },
    store: { audit: () => {} },
  };
  const execCmd = async (_d, argv) => { calls.push(argv); return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; };

  const res = await handleHostMkdir('owner', { host_id: 'h1', path: '/home/ubuntu', name: 'new-proj' }, deps, execCmd);
  assert.equal(res.path, '/home/ubuntu/new-proj');
  assert.deepEqual(calls[0], ['mkdir', '-p', '--', '/home/ubuntu/new-proj']);

  await assert.rejects(() => handleHostMkdir('owner', { host_id: 'h1', path: '/home/../etc', name: 'x' }, deps, execCmd));
  await assert.rejects(() => handleHostMkdir('owner', { host_id: 'h1', path: '/home/ubuntu', name: '../evil' }, deps, execCmd));
  await assert.rejects(() => handleHostMkdir('owner', { host_id: 'h1', path: '/home/ubuntu', name: 'a/b' }, deps, execCmd));
});

test('Stage 8: handleHostGitClone clones with profile proxy env, GIT_TERMINAL_PROMPT=0, and rejects non-empty target', async () => {
  const execs = [];
  let prepExit = 0;
  const deps = {
    hosts: { get: () => ({ host_id: 'h1', name: 'arm64', state: HostState.ready, profile_id: 'p1' }) },
    profiles: {
      assignedForExecution: () => ({
        content: { egress_rules: [{ action: 'proxy', match: 'github.com', upstream: 'http://127.0.0.1:10080' }] },
      }),
    },
    daemons: {
      getClient: () => ({
        closed: false,
        hostBrowse: async () => ({ path: '/home/ubuntu', home: '/home/ubuntu' }),
      }),
    },
    store: { audit: () => {} },
  };
  const execCmd = async (_d, argv, opts) => {
    execs.push({ argv, opts });
    if (argv[0] === '/bin/sh') return { exitCode: prepExit, stdout: '', stderr: prepExit === 2 ? 'TARGET_EXISTS' : '', timedOut: false };
    return { exitCode: 0, stdout: 'Cloning...', stderr: '', timedOut: false };
  };

  const cloned = await handleHostGitClone('owner', {
    host_id: 'h1', repo_url: 'https://github.com/huaer-ai/demo.git', branch: 'main', shallow: true,
  }, deps, execCmd);
  assert.equal(cloned.path, '/home/ubuntu/demo');
  assert.equal(cloned.name, 'demo');
  assert.equal(execs.length, 2);
  assert.deepEqual(execs[1].argv, ['git', ...BASE_CONFIG, '-c', 'core.symlinks=false', 'clone', '--no-recurse-submodules', '--depth', '1', '--branch', 'main', '--', 'https://github.com/huaer-ai/demo.git', '/home/ubuntu/demo']);
  assert.equal(execs[1].opts.env.HTTPS_PROXY, 'http://127.0.0.1:10080');
  assert.equal(execs[1].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(execs[1].opts.env.GIT_LFS_SKIP_SMUDGE, '1');

  prepExit = 2;
  await assert.rejects(
    () => handleHostGitClone('owner', { host_id: 'h1', repo_url: 'https://github.com/huaer-ai/demo.git' }, deps, execCmd),
    err => err.code === 'target-exists',
  );
});

test('Stage 8: parseDockerImagesOutput and handleHostDockerImages prioritize sandbox images and strip <none>', async () => {
  const sample = [
    'ubuntu:24.04\t78MB\taaa111',
    '<none>:<none>\t120MB\tbbb222',
    'agent-studio-sandbox:rb-agy-arm64\t1.9GB\tccc333',
    'agent-studio-sandbox:rb-agy-arm64\t1.9GB\tccc333',
    'node:22-alpine\t130MB\tddd444',
  ].join('\n');
  const parsed = parseDockerImagesOutput(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].image, 'agent-studio-sandbox:rb-agy-arm64');
  assert.equal(parsed[0].recommended, true);
  assert.equal(parsed[1].recommended, false);

  const res = await handleHostDockerImages('owner', { host_id: 'h1' }, {
    hosts: { get: () => ({ host_id: 'h1', name: 'arm64', state: HostState.ready, docker_ready: true }) },
    daemons: { getClient: () => ({ closed: false }) },
  }, async () => ({ exitCode: 0, stdout: sample, stderr: '', timedOut: false }));
  assert.equal(res.docker_ready, true);
  assert.equal(res.images[0].image, 'agent-studio-sandbox:rb-agy-arm64');
});

test('Stage 8: modelSetupHint suppresses false noModelProfile warning when a native DSH model is selected and configured', async () => {
  const call = async method => {
    if (method === 'workspace.list') return [{ host_id: 'h1', dsh_workspace_id: 'd1', kind: 'sandbox' }];
    if (method === 'host.get') return { host_id: 'h1', profile_id: null };
    if (method === 'dsh.models.list') return { providers: [{ route: 'deepseek-api', api: 'openai-completions', sync_enabled: false, configured: true, models: ['deepseek-v4.1-flash'] }] };
    return { agents: [] };
  };
  assert.equal(await modelSetupHint(call, 'd1', 'deepseek-api'), null);
  assert.equal(await modelSetupHint(call, 'd1', 'studio:codex'), 'noModelProfile');
});
