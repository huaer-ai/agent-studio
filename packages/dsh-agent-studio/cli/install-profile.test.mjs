import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { installProfile } from './install-profile.mjs';

function fixture(t) {
  const base = realpathSync(tmpdir());
  const temp = mkdtempDisposableSync(join(base, 'studio-profile-'));
  t.after(() => {
    assert.equal(dirname(temp.path), base);
    assert.equal(realpathSync(temp.path), temp.path);
    temp.remove();
  });
  const home = join(temp.path, 'home 中文'), repo = join(temp.path, 'repo "test"');
  function put(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  }
  const sdk = join(repo, 'sdk');
  put(join(repo, 'scripts/ci/deps.lock.json'), { sdk: { version: '1.2.3' } });
  const source = join(repo, 'packages/dsh-agent-studio');
  put(join(source, 'package.json'), { name: 'agent-studio-dsh' });
  put(join(source, 'plugin.mjs'), '');
  mkdirSync(join(source, 'cli'));
  writeFileSync(join(source, 'cli/agent-studio.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  put(join(repo, 'scripts/ci/locks/sdk/package-lock.json'), { packages: {
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-authentication-token': { version: '1.2.3' },
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-data-persisted': { version: '1.2.3' },
  } });
  put(join(repo, 'scripts/ci/locks/ssh/package-lock.json'), { packages: {} });
  put(join(repo, '.deps/ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh/package.json'),
    { name: '@deepseek-ai/dsh-sandbox-ssh', version: '1.2.3' });
  put(join(sdk, 'node_modules/@deepseek-ai/dsh-api-workspace-files/package.json'),
    { name: '@deepseek-ai/dsh-api-workspace-files', version: '1.2.3' });
  put(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' });
  put(join(sdk, 'lib/bin.js'), '');
  for (const dep of ['dsh-base', 'dsh-web-app', 'dsh-host-authentication-token', 'dsh-session-data-persisted']) {
    put(join(sdk, 'node_modules/@deepseek-ai', dep, 'package.json'), { name: `@deepseek-ai/${dep}`, version: '1.2.3' });
  }
  for (const name of ['ws', 'yaml']) mkdirSync(join(sdk, 'node_modules', name));
  return { options: { home, repo, sdk }, dir: join(home, '.dsh/profiles/agent-studio'), put };
}

test('#141: deployment preflight performs the same validation without writing a profile', t => {
  const { options, dir, put } = fixture(t);
  const check = () => installProfile({ ...options, checkOnly: true });
  assert.deepEqual(check(), { dir, root: options.sdk, version: '1.2.3' });
  assert.ok(!existsSync(options.home));
  put(join(dir, 'package.json'), { name: 'different-profile' });
  assert.throws(check, /Unmanaged profile/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).name, 'different-profile');
  assert.ok(!existsSync(join(dir, 'node_modules')));
});

test('#104: replacing a valid old SDK link selects the pinned tree, not a global default', t => {
  const { options, dir, put } = fixture(t);
  const previous = join(options.home, 'old-sdk');
  put(join(previous, 'dsh-web-app/package.json'), { version: '0.1.0' });
  put(join(dir, 'package.json'), { name: 'agent-studio-host-profile' });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(previous, join(dir, 'node_modules/@deepseek-ai'));
  assert.equal(installProfile(options).root, options.sdk);
  assert.equal(installProfile(options).version, '1.2.3');
  for (const name of ['@deepseek-ai', 'ws', 'yaml']) {
    assert.equal(realpathSync(join(dir, 'node_modules', name)), join(options.sdk, 'node_modules', name));
  }
  assert.ok(existsSync(join(previous, 'dsh-web-app/package.json')));
  const overlay = JSON.parse(readFileSync(join(dir, 'cordis.patch.yml')));
  assert.equal(overlay.some(row => row.id === 'workspace-controller'), false);
  assert.equal(overlay.at(-1).insert[0].config.modules, join(options.repo, '.deps/ssh/node_modules'));
});

test('#104: reject mixed runtime trees and foreign or redirected targets before modifying a profile', t => {
  const { options, dir, put } = fixture(t);
  const foreign = join(options.home, 'existing');
  put(join(foreign, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.1.0' });
  assert.throws(() => installProfile({ ...options, sdk: foreign }), /Expected @deepseek-ai\/dsh@1.2.3/);
  assert.throws(() => installProfile({ ...options, name: '../../escaped' }), /DSH_PROFILE_NAME/);
  assert.ok(!existsSync(dir));
  put(join(dir, 'package.json'), { name: 'different-profile' });
  assert.throws(() => installProfile(options), /Unmanaged profile/);
  put(join(dir, 'package.json'), { name: 'agent-studio-host-profile' });
  symlinkSync(foreign, join(dir, 'studio'));
  assert.throws(() => installProfile(options), /Refusing profile symlink/);
  assert.ok(!existsSync(join(dir, 'node_modules')));
  put(join(options.sdk, 'node_modules/@deepseek-ai/dsh-base/package.json'), { name: '@deepseek-ai/dsh-base', version: '1.1.0' });
  assert.throws(() => installProfile(options), /Expected @deepseek-ai\/dsh-base/);
});

test('#105: first-use documents location is opt-in, absolute and passed to the SDK without shell quoting', t => {
  const { options, dir } = fixture(t);
  assert.throws(() => installProfile({ ...options, documentsDirectory: 'relative' }), /must be absolute/);
  const documentsDirectory = join(options.home, 'docs 中文');
  installProfile({ ...options, documentsDirectory });
  const overlay = JSON.parse(readFileSync(join(dir, 'cordis.patch.yml')));
  assert.deepEqual(overlay.find(row => row.id === 'workspace-controller')?.config, { documentsDirectory });
  assert.ok(!existsSync(documentsDirectory), 'the SDK alone owns default workspace creation');
});

test('#191: generated host profile explicitly disables ui-cua and cua-runtime on all platforms', t => {
  const { options, dir } = fixture(t);
  installProfile(options);
  const overlay = JSON.parse(readFileSync(join(dir, 'cordis.patch.yml')));
  assert.deepEqual(overlay.find(row => row.id === 'ui-cua'), { id: 'ui-cua', disabled: true });
  assert.deepEqual(overlay.find(row => row.id === 'cua-runtime'), { id: 'cua-runtime', disabled: true });
});

test('deploys sibling agent-studio-extensions with ext-sdk shim and enforces preflight symlink guards', async t => {
  const { options, dir, put } = fixture(t);
  const extSrc = join(options.repo, 'packages/agent-studio-extensions');
  const studioSrc = join(options.repo, 'packages/dsh-agent-studio');
  put(join(extSrc, 'package.json'), { name: 'agent-studio-extensions', type: 'module' });
  writeFileSync(join(studioSrc, 'ext-sdk.mjs'), 'export const CORE_TOKEN = "ok-from-studio";\n');
  mkdirSync(join(extSrc, 'sub'), { recursive: true });
  writeFileSync(join(extSrc, 'sub/mod.mjs'), 'export { CORE_TOKEN } from "../../dsh-agent-studio/ext-sdk.mjs";\n');
  writeFileSync(join(extSrc, 'index.mjs'), 'export { CORE_TOKEN } from "./sub/mod.mjs";\n');

  // Preflight symlink guard rejects redirected extensions target before creating profile files.
  const foreign = join(options.home, 'foreign-ext');
  mkdirSync(foreign, { recursive: true });
  put(join(dir, 'package.json'), { name: 'agent-studio-host-profile' });
  symlinkSync(foreign, join(dir, 'agent-studio-extensions'));
  assert.throws(() => installProfile({ ...options, checkOnly: true }), /Refusing profile symlink/);
  assert.equal(existsSync(join(dir, 'node_modules')), false);

  // Clean install copies extensions + writes ext-sdk shim so relative ESM imports resolve identically.
  const { rmSync } = await import('node:fs');
  rmSync(join(dir, 'agent-studio-extensions'));
  installProfile(options);
  assert.equal(existsSync(join(dir, 'agent-studio-extensions/index.mjs')), true);
  assert.equal(existsSync(join(dir, 'dsh-agent-studio/ext-sdk.mjs')), true);
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(join(dir, 'agent-studio-extensions/index.mjs')).href);
  assert.equal(mod.CORE_TOKEN, 'ok-from-studio');
});

test('deploys sibling agent-studio-assistant with ext-sdk shim and enforces preflight symlink guards (Q19)', async t => {
  const { options, dir, put } = fixture(t);
  const astSrc = join(options.repo, 'packages/agent-studio-assistant');
  const studioSrc = join(options.repo, 'packages/dsh-agent-studio');
  put(join(astSrc, 'package.json'), { name: 'agent-studio-assistant', type: 'module' });
  writeFileSync(join(studioSrc, 'ext-sdk.mjs'), 'export const AST_TOKEN = "ok-from-studio-ast";\n');
  mkdirSync(join(astSrc, 'l1'), { recursive: true });
  writeFileSync(join(astSrc, 'l1/mod.mjs'), 'export { AST_TOKEN } from "../../dsh-agent-studio/ext-sdk.mjs";\n');
  writeFileSync(join(astSrc, 'index.mjs'), 'export { AST_TOKEN } from "./l1/mod.mjs";\n');

  const foreign = join(options.home, 'foreign-ast');
  mkdirSync(foreign, { recursive: true });
  put(join(dir, 'package.json'), { name: 'agent-studio-host-profile' });
  symlinkSync(foreign, join(dir, 'agent-studio-assistant'));
  assert.throws(() => installProfile({ ...options, checkOnly: true }), /Refusing profile symlink/);

  const { rmSync } = await import('node:fs');
  rmSync(join(dir, 'agent-studio-assistant'));
  installProfile(options);
  assert.equal(existsSync(join(dir, 'agent-studio-assistant/index.mjs')), true);
  assert.equal(existsSync(join(dir, 'dsh-agent-studio/ext-sdk.mjs')), true);
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(join(dir, 'agent-studio-assistant/index.mjs')).href);
  assert.equal(mod.AST_TOKEN, 'ok-from-studio-ast');
});

test('upgrades an existing v0.5 profile without extensions cleanly to v0.6 sibling layout', async t => {
  const { options, dir, put } = fixture(t);
  // 1) Initial v0.5 install before packages/agent-studio-extensions existed.
  installProfile(options);
  assert.equal(existsSync(join(dir, 'agent-studio-extensions')), false);
  assert.equal(existsSync(join(dir, 'dsh-agent-studio')), false);

  // 2) Add v0.6 sibling extensions package + ext-sdk and reinstall in place.
  const extSrc = join(options.repo, 'packages/agent-studio-extensions');
  const studioSrc = join(options.repo, 'packages/dsh-agent-studio');
  put(join(extSrc, 'package.json'), { name: 'agent-studio-extensions', type: 'module' });
  writeFileSync(join(studioSrc, 'ext-sdk.mjs'), 'export const UPGRADE_VER = "v0.6";\n');
  writeFileSync(join(extSrc, 'schema.mjs'), 'export const EXT_SCHEMA_VER = 18;\n');
  writeFileSync(join(extSrc, 'index.mjs'), 'export { UPGRADE_VER } from "../dsh-agent-studio/ext-sdk.mjs";\nexport { EXT_SCHEMA_VER } from "./schema.mjs";\n');
  writeFileSync(join(studioSrc, 'store-migrations.mjs'), 'export { EXT_SCHEMA_VER } from "../agent-studio-extensions/schema.mjs";\n');

  const upgraded = installProfile(options);
  assert.equal(upgraded.dir, dir);
  const { pathToFileURL } = await import('node:url');
  const mig = await import(pathToFileURL(join(dir, 'studio/store-migrations.mjs')).href);
  const ext = await import(pathToFileURL(join(dir, 'agent-studio-extensions/index.mjs')).href);
  assert.equal(mig.EXT_SCHEMA_VER, 18);
  assert.equal(ext.UPGRADE_VER, 'v0.6');
});
