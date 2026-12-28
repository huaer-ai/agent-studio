// N4: verify session-backend providers (in-repo fixture + Studio remote bridge adapters)
// against the locked dsh without SSH, local CLIs, a model request or a developer's account.
// The separate host acceptance verifies process routing and profile isolation.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { backendPlugins, startDsh } from '../dev/dsh-process.mjs';
import { REPO } from '../dev/test-env.mjs';

const sdk = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const modules = process.env.AGENT_STUDIO_SSH_MODULES ?? join(REPO, '.deps/ssh/node_modules');
const skip = !existsSync(join(sdk, 'lib/bin.js')) ? 'install the locked dsh with scripts/ci/setup-deps.sh' : false;

test('#97: session-backend providers register selectable defaults through the 0.4 models catalog',
  { skip, timeout: 90000 }, async t => {
    const base = realpathSync(tmpdir());
    const root = mkdtempSync(join(base, 'as-session-plugins-'));
    let dsh;
    t.after(async () => {
      await dsh?.stop();
      assert.equal(dirname(root), base);
      assert.equal(realpathSync(root), root);
      rmSync(root, { recursive: true });
    });
    // A catalog probe must not forward to any Claude/Codex binary on the test host.
    for (const name of ['claude', 'codex']) writeFileSync(join(root, name), '#!/bin/sh\nexit 127\n', { mode: 0o700 });
    dsh = await startDsh({ root, sdk, modules, extraPlugins: backendPlugins(root),
      env: { AGENT_STUDIO_DIAGNOSTICS: '1' } });
    const native = (namespace, method, args = {}) => dsh.rpc('diag.native', { namespace, method, args });
    const catalog = await native('models', 'catalog');
    assert.deepEqual(catalog.failures, []);
    for (const provider of ['codex', 'claude-code']) {
      assert.ok(catalog.routableProviders.includes(provider), `missing provider: ${provider}`);
      const group = catalog.groups.find(g => g.id === provider);
      assert.ok(group?.models.some(m => m.id === 'default'), `missing default: ${provider}`);
      const { sessionId } = await native('session', 'create', { request: {} });
      await native('session', 'selectModel', { request: { sessionId, provider, model: 'default' } });
    }
  });
