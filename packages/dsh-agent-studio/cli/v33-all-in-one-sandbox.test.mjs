import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { HostState } from '../store.mjs';
import { handleHostDockerImages, parseDockerCliLabels, parseDockerImagesOutput } from './host-onboarding-rpc.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const BUILD_SCRIPT = resolve(REPO_ROOT, 'daemon/sandbox/build-all-in-one.sh');
const DOCKERFILE_ALL = resolve(REPO_ROOT, 'daemon/sandbox/Dockerfile.all-in-one');

test('v3.3: build-all-in-one.sh rejects mutable push tags and invalid modes with exit code 2', () => {
  const badCases = [
    ['--npm', 'ghcr.io/org/agent-studio-sandbox:latest', '--push'],
    ['--npm', 'ghcr.io/org/agent-studio-sandbox:local', '--push'],
    ['--npm', 'ghcr.io/org/agent-studio-sandbox', '--push'],
    ['--npm', 'ghcr.io/org/agent-studio-sandbox:v1.0', '--badmode'],
    ['--invalid-source', 'agent-studio-sandbox:v1'],
  ];
  for (const args of badCases) {
    assert.throws(
      () => execFileSync('bash', [BUILD_SCRIPT, ...args], { stdio: 'pipe' }),
      err => err && err.status === 2,
      `expected exit 2 for args ${args.join(' ')}`,
    );
  }
});

test('v3.3: Dockerfile.all-in-one enforces non-root agent user, zero sshd, and baked CLI OCI labels', () => {
  const df = readFileSync(DOCKERFILE_ALL, 'utf8');
  const codeOnly = df.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');
  assert.match(codeOnly, /^USER agent$/m);
  assert.match(codeOnly, /org\.agent-studio\.sandbox\.variant="all-in-one"/);
  assert.match(codeOnly, /org\.agent-studio\.sandbox\.clis="\$\{BAKED_CLIS\}"/);
  assert.ok(!/openssh-server|sshd/i.test(codeOnly), 'all-in-one Dockerfile must never install sshd');
});

test('v3.3: parseDockerCliLabels & handleHostDockerImages attach baked CLI chips and rank all-in-one first', async () => {
  const imagesOut = [
    'ubuntu:24.04\t78MB\taaa111',
    'agent-studio-sandbox:local\t435MB\tbbb222',
    'agent-studio-sandbox:rb-agy-arm64\t1.3GB\tccc333',
    'agent-studio-sandbox:rb-all-arm64\t1.7GB\tddd444',
  ].join('\n');
  const inspectOut = [
    'sha256:bbb2220000\t{"Entrypoint":["/usr/bin/tini"]}',
    'sha256:ccc3330000\t{"Labels":{"org.agent-studio.sandbox.clis":"opencode,agy"}}',
    'sha256:ddd4440000\t{"Labels":{"org.agent-studio.sandbox.clis":"claude,codex,opencode,agy"}}',
  ].join('\n');

  const clisMap = parseDockerCliLabels(inspectOut);
  assert.deepEqual(clisMap.get('ddd4440000'), ['claude', 'codex', 'opencode', 'agy']);
  assert.equal(clisMap.has('bbb2220000'), false);

  const parsed = parseDockerImagesOutput(imagesOut, clisMap);
  assert.equal(parsed[0].image, 'agent-studio-sandbox:rb-all-arm64');
  assert.deepEqual(parsed[0].clis, ['claude', 'codex', 'opencode', 'agy']);
  assert.equal(parsed[1].image, 'agent-studio-sandbox:rb-agy-arm64');
  assert.deepEqual(parsed[1].clis, ['opencode', 'agy']);
  assert.equal(parsed[2].image, 'agent-studio-sandbox:local');
  assert.equal(parsed[2].clis, undefined);

  const res = await handleHostDockerImages('owner', { host_id: 'h1' }, {
    hosts: { get: () => ({ host_id: 'h1', name: 'rb-arm64', state: HostState.ready, docker_ready: true }) },
    daemons: { getClient: () => ({ closed: false }) },
  }, async (_daemon, argv) => {
    if (argv[1] === 'images') return { exitCode: 0, stdout: imagesOut, stderr: '', timedOut: false };
    return { exitCode: 0, stdout: inspectOut, stderr: '', timedOut: false };
  });
  assert.equal(res.images[0].image, 'agent-studio-sandbox:rb-all-arm64');
  assert.deepEqual(res.images[0].clis, ['claude', 'codex', 'opencode', 'agy']);
});

test('v3.3: agent.dispatch refreshes expired subscription tokens on-demand before dispatching to sandbox', async () => {
  const order = [];
  const run = await dispatchAgentRpc('agent.dispatch', {
    op_id: 'op-sub-1',
    environment_id: 'ws-sb-1',
    session_id: 'sess-sub-1',
    backend: 'agy',
    model: 'subscription/gemini-helium-high',
    prompt: 'hi',
  }, undefined, 'owner', {
    workspaces: { get: () => ({ workspace_id: 'ws-sb-1', host_id: 'host-arm64' }) },
    ensureFreshSubscription: async (hostId, backend) => { order.push(`refresh:${hostId}:${backend}`); },
    coordinator: {
      dispatchAgentRun: async (_p, req) => {
        order.push(`dispatch:${req.backend}:${req.model}`);
        return { run_id: 'run-sub-1', state: 'running' };
      },
    },
  });
  assert.equal(run.run_id, 'run-sub-1');
  assert.deepEqual(order, ['refresh:host-arm64:agy', 'dispatch:agy:subscription/gemini-helium-high']);
});
