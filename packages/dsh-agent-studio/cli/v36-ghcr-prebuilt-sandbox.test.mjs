import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostState } from '../store.mjs';
import {
  DEFAULT_PREBUILT_SANDBOX_IMAGES,
  getPrebuiltSandboxImages,
  handleHostDockerImages,
  handleHostDockerPull,
  validatePullImageRef,
} from './host-onboarding-rpc.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('v3.6: sandbox-images.yml pins all Actions to commit SHAs, tests both amd64+arm64 under --network none & merges multi-arch GHCR index', () => {
  const wf = readFileSync(resolve(REPO_ROOT, '.github/workflows/sandbox-images.yml'), 'utf8');
  const usesLines = wf.split('\n').map(l => l.trim()).filter(l => l.startsWith('uses:') || l.startsWith('- uses:'));
  assert.ok(usesLines.length >= 5, 'expected pinned action uses entries');
  for (const line of usesLines) {
    assert.match(line, /@[a-f0-9]{40}\b/, `action must be pinned to 40-char SHA: ${line}`);
  }
  assert.match(wf, /platform:\s*linux\/amd64/);
  assert.match(wf, /platform:\s*linux\/arm64/);
  assert.match(wf, /runner:\s*ubuntu-24\.04-arm/);
  assert.match(wf, /docker run --rm --network none/);
  assert.match(wf, /docker buildx imagetools create/);
  assert.match(wf, /Refusing mutable or empty tag/);
});

test('v3.6: Dockerfile.all-in-one pins multi-arch Node 22 LTS for npm mode and keeps staged mode offline', () => {
  const df = readFileSync(resolve(REPO_ROOT, 'daemon/sandbox/Dockerfile.all-in-one'), 'utf8');
  assert.match(df, /FROM node:22-bookworm-slim@sha256:[a-f0-9]{64} AS node22/);
  assert.match(df, /FROM base AS source-staged/);
  assert.match(df, /FROM base AS source-npm/);
  assert.match(df, /FROM source-\$\{CLI_SOURCE\} AS final/);
  assert.match(df, /unset HTTP_PROXY http_proxy/);
  assert.match(df, /org\.opencontainers\.image\.source="https:\/\/github\.com\/huaer-ai\/agent-studio"/);
});

test('v3.6: validatePullImageRef enforces immutable tags/digests and rejects latest/local/injection', () => {
  assert.equal(
    validatePullImageRef('ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0'),
    'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0',
  );
  const digestRef = `ghcr.io/huaer-ai/agent-studio-sandbox@sha256:${'a'.repeat(64)}`;
  assert.equal(validatePullImageRef(digestRef), digestRef);

  for (const bad of [
    'ghcr.io/huaer-ai/agent-studio-sandbox:latest',
    'agent-studio-sandbox:local',
    'ghcr.io/huaer-ai/agent-studio-sandbox',
    '-o=evil:v1',
    'ghcr.io/a/../b:v1',
    'ghcr.io/a/b:v1; rm -rf /',
    'ghcr.io/a/b@sha256:short',
  ]) {
    assert.throws(() => validatePullImageRef(bad), err => err?.code === 'invalid-input', `should reject ${bad}`);
  }
});

test('v3.6: getPrebuiltSandboxImages supports AGENT_STUDIO_PREBUILT_SANDBOX_IMAGE override', () => {
  const def = getPrebuiltSandboxImages({});
  assert.equal(def.length, DEFAULT_PREBUILT_SANDBOX_IMAGES.length);
  assert.equal(def[0].image, 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0');

  const custom = getPrebuiltSandboxImages({ AGENT_STUDIO_PREBUILT_SANDBOX_IMAGE: 'registry.corp.internal/studio/sandbox:v2.1' });
  assert.equal(custom[0].image, 'registry.corp.internal/studio/sandbox:v2.1');
  assert.equal(custom[0].variant, 'custom');
  assert.equal(custom[1].image, 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0');

  // Invalid custom env falls back cleanly
  const badEnv = getPrebuiltSandboxImages({ AGENT_STUDIO_PREBUILT_SANDBOX_IMAGE: 'evil:latest' });
  assert.equal(badEnv[0].image, 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0');
});

test('v3.6: handleHostDockerPull runs docker pull with proxy env, audits & refreshes local images with CLI labels', async () => {
  const calls = [];
  const audits = [];
  const targetImg = 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0';
  const deps = {
    hosts: { get: () => ({ host_id: 'h1', name: 'rb-arm64', state: HostState.ready, docker_ready: true }) },
    daemons: { getClient: () => ({ closed: false }) },
    profiles: {
      assignedForExecution: () => ({ content: { egress_rules: [{ action: 'proxy', upstream: 'http://127.0.0.1:10080' }] } }),
    },
    store: { audit: (...args) => audits.push(args) },
  };
  const execCmd = async (_daemon, argv, opts) => {
    calls.push({ argv, env: opts?.env });
    if (argv[1] === 'pull') return { exitCode: 0, stdout: 'Status: Downloaded newer image', stderr: '', timedOut: false };
    if (argv[1] === 'images') return { exitCode: 0, stdout: `${targetImg}\t1.8GB\tabc123def456`, stderr: '', timedOut: false };
    if (argv[1] === 'image' && argv[2] === 'inspect') {
      return { exitCode: 0, stdout: 'sha256:abc123def4560000\t{"Labels":{"org.agent-studio.sandbox.clis":"claude,codex,opencode"}}', stderr: '', timedOut: false };
    }
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
  };

  const before = await handleHostDockerImages('owner', { host_id: 'h1' }, deps, execCmd);
  assert.ok(Array.isArray(before.prebuilt) && before.prebuilt.length >= 2);

  const res = await handleHostDockerPull('owner', { host_id: 'h1', image: targetImg }, deps, execCmd);
  assert.equal(res.pulled, true);
  assert.equal(res.image, targetImg);
  assert.equal(res.images[0].image, targetImg);
  assert.deepEqual(res.images[0].clis, ['claude', 'codex', 'opencode']);
  const pullCall = calls.find(c => c.argv[1] === 'pull');
  assert.deepEqual(pullCall.argv, ['docker', 'pull', targetImg]);
  assert.equal(pullCall.env.HTTPS_PROXY, 'http://127.0.0.1:10080');
  assert.equal(audits.length, 1);
  assert.equal(audits[0][1], 'host.docker.pull');
});
