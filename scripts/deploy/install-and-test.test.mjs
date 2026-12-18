// Exercise the shipped installer, including its copyable commands, with no real
// downloads, build tools, services, SSH or writable dependency cache.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import runtime from '../../packages/dsh-agent-studio/cli/check-node.cjs';

const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const write = (file, value, mode = 0o600) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
};

function fixture(t, { custom = false, shared = false, realSetup = false } = {}) {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'studio-install-'));
  t.after(() => {
    assert.equal(dirname(root), base);
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true });
  });
  const home = join(root, "user's home"), repo = join(root, 'repo "中文"'), tools = join(root, 'tools');
  const sdk = custom ? join(root, 'other sdk') : join(repo, '.deps/lib/node_modules/@deepseek-ai/dsh');
  const env = { HOME: home, PATH: `${tools}:/usr/bin:/bin`, TRACE: join(root, 'trace') };
  if (custom) Object.assign(env, { DSH_HOME: join(home, 'dsh data'), DSH_PROFILE_NAME: 'my-studio', AGENT_STUDIO_SDK: sdk });
  const dir = join(env.DSH_HOME ?? join(home, '.dsh'), 'profiles', env.DSH_PROFILE_NAME ?? 'agent-studio');
  const script = join(repo, 'scripts/deploy/install-and-test.sh');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(new URL('./install-and-test.sh', import.meta.url), script);
  if (shared) {
    mkdirSync(join(root, 'shared-cache'));
    symlinkSync(join(root, 'shared-cache'), join(repo, '.deps'));
  }
  const version = '1.2.3-rc.7'; // synthetic pin: the installer must not hard-code a release
  write(join(repo, 'scripts/ci/deps.lock.json'), { sdk: { version } });
  for (const kind of ['sdk', 'ssh', 'sidebar']) write(join(repo, `scripts/ci/locks/${kind}/package-lock.json`), { packages: {} });
  write(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version });
  write(join(sdk, 'lib/bin.js'), 'console.log(JSON.stringify([process.env.DSH_HOME, ...process.argv.slice(2)]))');
  for (const dep of ['dsh-base', 'dsh-web-app', 'dsh-api-workspace-files']) {
    write(join(sdk, 'node_modules/@deepseek-ai', dep, 'package.json'), { name: `@deepseek-ai/${dep}`, version });
  }
  for (const dep of ['ws', 'yaml']) mkdirSync(join(sdk, 'node_modules', dep));
  write(join(repo, '.deps/ssh/node_modules/@deepseek-ai/dsh-sandbox-ssh/package.json'),
    { name: '@deepseek-ai/dsh-sandbox-ssh', version });
  const source = join(repo, 'packages/dsh-agent-studio');
  write(join(source, 'package.json'), { name: 'agent-studio-dsh' });
  write(join(source, 'plugin.mjs'), '');
  write(join(source, 'node_modules/leftover'), 'must not shadow the pinned SDK');
  const helper = 'packages/dsh-agent-studio/cli/install-profile.mjs';
  mkdirSync(dirname(join(repo, helper)), { recursive: true });
  copyFileSync(new URL('../../packages/dsh-agent-studio/cli/check-node.cjs', import.meta.url), join(repo, 'packages/dsh-agent-studio/cli/check-node.cjs'));
  copyFileSync(new URL(`../../${helper}`, import.meta.url), join(repo, helper));
  write(join(source, 'cli/agent-studio.mjs'), `#!/usr/bin/env node
console.log(JSON.stringify([process.env.AGENT_STUDIO_ROOT, ...process.argv.slice(2)]));\n`, 0o755);

  // Only the cross-script regression runs setup-deps. Never allow downloads or service startup.
  for (const tool of ['make', 'bash', 'go', 'npm', 'docker', 'dsh', 'ssh', 'sshd']) {
    if (realSetup && tool === 'bash') continue;
    write(join(tools, tool), `#!/bin/sh
echo "${tool} $*" >> "$TRACE"
case "${tool} $*" in
  'make -C daemon build-all'|'bash scripts/ci/setup-deps.sh') exit 0;;
  *) exit 95;;
esac\n`, 0o755);
  }
  symlinkSync(process.execPath, join(tools, 'node'));
  const opts = { cwd: root, env, encoding: 'utf8' };
  const install = (...args) => spawnSync('/bin/bash', [script, '--install-only', ...args], opts);
  const shell = line => execFileSync('/bin/bash', ['-ec', line], opts).trim();
  return { home, repo, dir, sdk, env, install, shell, version };
}

test('preflight matches both pinned engines, including the unsupported 25.x gap', () => {
  for (const [tree, pkg] of [['sdk', '@deepseek-ai/dsh'], ['plugins', 'dsh-plugin-codex-app-server']]) {
    const lock = json(new URL(`../ci/locks/${tree}/package-lock.json`, import.meta.url));
    assert.equal(runtime.range, lock.packages[`node_modules/${pkg}`].engines.node);
  }
  for (const version of ['23.99.0', '24.22.2', '25.0.0', '26.12.9', '26.13.0', '26.13.1-rc.1']) {
    assert.equal(runtime.supported(version), false, version);
  }
  for (const version of ['24.22.3', '24.23.0', '26.13.1', '26.14.0', '27.0.0']) {
    assert.equal(runtime.supported(version), true, version);
  }
});

for (const custom of [false, true]) {
  test(`--install-only: copyable pinned launcher and CLI (${custom ? 'custom paths' : 'defaults'})`, t => {
    const { home, repo, dir, sdk, env, install, shell, version } = fixture(t, { custom });
    const result = install();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(version));
    assert.equal(read(env.TRACE), 'make -C daemon build-all\nbash scripts/ci/setup-deps.sh\n');
    assert.equal(existsSync(join(home, '.agent-studio/daemon')), false);
    const state = join(home, '.agent-studio/state');
    assert.equal(statSync(state).mode & 0o777, 0o700);
    const overlay = json(join(dir, 'cordis.patch.yml'));
    assert.deepEqual(overlay.at(-1).insert[0].config, {
      root: state, modules: join(repo, '.deps/ssh/node_modules'), daemonDistDir: join(repo, 'daemon/dist'),
    });
    for (const dep of ['@deepseek-ai', 'ws', 'yaml']) {
      assert.equal(realpathSync(join(dir, 'node_modules', dep)), join(sdk, 'node_modules', dep));
    }
    assert.equal(existsSync(join(dir, 'studio/node_modules')), false);
    const launch = result.stdout.match(/^Launch command: (.*)$/m)[1];
    assert.deepEqual(JSON.parse(shell(launch)), [env.DSH_HOME ?? join(home, '.dsh'), '--profile',
      env.DSH_PROFILE_NAME ?? 'agent-studio', '--host', '127.0.0.1', '--port', '3081', '--no-open']);
    const commands = result.stdout.match(/^  export PATH=.*\n  export AGENT_STUDIO_ROOT=.*\n  agent-studio status$/m)[0];
    assert.deepEqual(JSON.parse(shell(commands)), [state, 'status']);
    assert.equal(existsSync(join(home, '.bashrc')), false);
    assert.equal(install().status, 0, 'managed profiles can be reinstalled');
  });
}

test('headless Documents is opt-in, absolute, and does not replace the Studio state root', t => {
  const { home, dir, install, env } = fixture(t);
  const patch = join(dir, 'cordis.patch.yml');
  const plain = install();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(json(patch).some(row => row.id === 'workspace-controller'), false);
  env.AGENT_STUDIO_DOCUMENTS_DIR = 'relative';
  assert.match(install().stderr, /AGENT_STUDIO_DOCUMENTS_DIR must be absolute/);
  assert.equal(json(patch).some(row => row.id === 'workspace-controller'), false);
  const documentsDirectory = join(home, '本地 Documents');
  env.AGENT_STUDIO_DOCUMENTS_DIR = documentsDirectory;
  assert.equal(install().status, 0);
  assert.equal(existsSync(documentsDirectory), false, 'installer itself does not create a central workspace');
  assert.deepEqual(json(patch)[1], { id: 'workspace-controller', config: { documentsDirectory } });
  assert.equal(json(patch).at(-1).insert[0].config.root, join(home, '.agent-studio/state'));
});

test('a symlinked dependency cache is rejected before building or installing', t => {
  const { env, install } = fixture(t, { shared: true });
  const result = install();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\.deps is a symlink/);
  assert.equal(existsSync(env.TRACE), false);
});

test('an optional sidebar must match both its pin and the SDK release', t => {
  const { repo, dir, install, version } = fixture(t);
  const sidebar = { package: 'dsh-better-sidebar', version: '1.0.0' };
  const modules = join(repo, '.deps/sidebar/node_modules');
  write(join(repo, 'scripts/ci/deps.lock.json'), { sdk: { version }, sidebar });
  write(join(modules, sidebar.package, 'package.json'), { name: sidebar.package, version: sidebar.version });
  const entry = join(modules, sidebar.package, 'lib/index.js');
  write(entry, '');
  const name = '@deepseek-ai/dsh-client-ui-slots';
  write(join(modules, name, 'package.json'), { name, version: '0.1.0' });
  const rejected = install();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Expected @deepseek-ai\/dsh-client-ui-slots/);
  assert.equal(existsSync(dir), false);
  write(join(modules, name, 'package.json'), { name, version });
  const installed = install();
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(json(join(dir, 'cordis.patch.yml')).at(-1).insert[1].name, entry);
});

test('a stale global SDK link is replaced without altering its target', t => {
  const { home, dir, sdk, install } = fixture(t);
  const old = join(home, 'old-sdk');
  write(join(old, 'marker'), 'unchanged');
  write(join(dir, 'package.json'), { name: 'agent-studio-host-profile' });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(old, join(dir, 'node_modules/@deepseek-ai'));
  const result = install();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(realpathSync(join(dir, 'node_modules/@deepseek-ai')), join(sdk, 'node_modules/@deepseek-ai'));
  assert.equal(read(join(old, 'marker')), 'unchanged');
});

test('mismatched SDK or mixed nested release cannot generate a profile', t => {
  const { dir, sdk, install, version } = fixture(t, { custom: true });
  write(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3-rc.6' });
  assert.match(install().stderr, /Expected @deepseek-ai\/dsh@1\.2\.3-rc\.7/);
  write(join(sdk, 'package.json'), { name: '@deepseek-ai/dsh', version });
  write(join(sdk, 'node_modules/@deepseek-ai/dsh-base/package.json'), { name: '@deepseek-ai/dsh-base', version: '0.1.0' });
  assert.match(install().stderr, /Expected @deepseek-ai\/dsh-base/);
  assert.equal(existsSync(dir), false);
});

test('#141: required modules follow the checkout lock, not the global SDK or a hard-coded release', t => {
  const { repo, dir, sdk, install, version } = fixture(t, { custom: true });
  const prefix = 'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/';
  write(join(repo, 'scripts/ci/locks/sdk/package-lock.json'), { packages: {
    [prefix + 'dsh-session-data-persisted']: { version },
    [prefix + 'dsh-other-platform']: { version, optional: true },
  } });
  const missing = install();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /dsh-session-data-persisted/);
  assert.equal(existsSync(dir), false);
  write(join(sdk, 'node_modules/@deepseek-ai/dsh-session-data-persisted/package.json'),
    { name: '@deepseek-ai/dsh-session-data-persisted', version });
  assert.equal(install().status, 0);
});

test('#141: a failed profile check cannot switch an existing plugin link to a different SDK', t => {
  const { home, repo, sdk, dir, env, install } = fixture(t, { realSetup: true });
  // Run both shipped scripts. Provide only package metadata for the real lock, never run npm.
  const ci = join(repo, 'scripts/ci');
  for (const file of ['setup-deps.sh', 'deps.lock.json', 'locks']) {
    cpSync(new URL(`../ci/${file}`, import.meta.url), join(ci, file), { recursive: true });
  }
  for (const tree of ['sdk', 'ssh', 'sidebar', 'plugins']) {
    const root = join(repo, '.deps', tree === 'sdk' ? 'lib' : tree);
    const { packages } = json(join(ci, 'locks', tree, 'package-lock.json'));
    for (const [path, pkg] of Object.entries(packages)) {
      const name = path.split('node_modules/').at(-1);
      if (pkg.optional || !/^(?:@deepseek-ai\/)?dsh(?:-|$)/.test(name)) continue;
      write(join(root, path, 'package.json'), { name, version: pkg.version });
    }
  }
  const previous = join(home, 'previous-sdk'), link = join(repo, '.deps/plugins/node_modules/@deepseek-ai');
  write(join(previous, 'dsh-web-app/marker'), 'original');
  symlinkSync(previous, link);
  env.AGENT_STUDIO_DOCUMENTS_DIR = 'relative';
  const failed = install();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /AGENT_STUDIO_DOCUMENTS_DIR must be absolute/);
  assert.equal(realpathSync(link), previous);
  assert.equal(existsSync(dir), false);
  delete env.AGENT_STUDIO_DOCUMENTS_DIR;
  const installed = install();
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(realpathSync(link), join(sdk, 'node_modules/@deepseek-ai'));
  assert.equal(read(join(previous, 'dsh-web-app/marker')), 'original');
  assert.doesNotMatch(read(env.TRACE), /npm /);
});

test('reject remote execution, path traversal, unmanaged profiles and redirected plugin destinations', t => {
  const { home, dir, env, install } = fixture(t);
  assert.equal(install('--remote', 'host.example.com').status, 2);
  assert.equal(existsSync(env.TRACE), false);
  env.DSH_PROFILE_NAME = '../../elsewhere';
  assert.match(install().stderr, /Invalid DSH_PROFILE_NAME/);
  delete env.DSH_PROFILE_NAME;
  const pkg = join(dir, 'package.json');
  write(pkg, { name: 'mine' });
  assert.match(install().stderr, /Unmanaged profile/);
  assert.equal(json(pkg).name, 'mine');
  write(pkg, { name: 'agent-studio-host-profile' });
  symlinkSync(home, join(dir, 'studio'));
  assert.match(install().stderr, /Refusing profile symlink/);
  assert.equal(existsSync(join(dir, 'bin')), false);
});

test('#210: --remote expands default $HOME/agent-studio, rejects leading-dash target, and passes -- to ssh', t => {
  const { repo, env } = fixture(t);
  const script = join(repo, 'scripts/deploy/install-and-test.sh');
  const tools = join(repo, '../tools');
  write(join(tools, 'git'), '#!/bin/sh\necho "git $*" >> "$TRACE"\nif [ "$1" = "rev-parse" ]; then echo "deadbee"; exit 0; fi\nexit 0\n', 0o755);
  write(join(tools, 'ssh'), '#!/bin/sh\nprintf "ssh:" >> "$TRACE"\nfor a in "$@"; do printf " [%s]" "$a" >> "$TRACE"; done\nprintf "\\n" >> "$TRACE"\nexit 0\n', 0o755);
  const runRemote = (...args) => spawnSync('/bin/bash', [script, ...args], { cwd: repo, env, encoding: 'utf8' });

  const bad = runRemote('--remote', '-oProxyCommand=id');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid --remote target/);
  assert.equal(existsSync(env.TRACE), false);

  const ok = runRemote('--remote', 'alice@box.example');
  assert.equal(ok.status, 0, ok.stderr);
  const trace = read(env.TRACE);
  assert.match(trace, /ssh: \[-o\] \[BatchMode=yes\] \[--\] \[alice@box\.example\] \[mkdir -p -- "\$HOME\/agent-studio"\]/);
  assert.match(trace, /ssh: \[-t\] \[--\] \[alice@box\.example\] \[cd -- "\$HOME\/agent-studio" && bash scripts\/deploy\/install-and-test\.sh/);
  assert.doesNotMatch(trace, /\\\$HOME/);
});

test('#210: ssh-host-fixture.sh emits literal wrapper without root expansion and exits non-zero when sshd never becomes ready', t => {
  const base = realpathSync(tmpdir()), root = mkdtempSync(join(base, 'as-ssh-fix-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'repo $(id) dir');
  const script = join(work, 'scripts/ci/ssh-host-fixture.sh');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(new URL('../ci/ssh-host-fixture.sh', import.meta.url), script);
  const fakeBin = join(root, 'fakebin');
  mkdirSync(fakeBin, { recursive: true });
  // Fake sshd exits cleanly without listening; fake sleep exits immediately so readiness probes fail fast.
  write(join(fakeBin, 'sshd'), '#!/bin/sh\nexit 0\n', 0o755);
  write(join(fakeBin, 'sleep'), '#!/bin/sh\nexit 0\n', 0o755);
  const res = spawnSync('/bin/bash', [script, 'start', '1'], {
    cwd: work,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(res.status, 1, `expected readiness failure exit 1, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /failed readiness probe/);
  const wrap = read(join(work, '.fixtures/ssh/bin/ssh'));
  assert.doesNotMatch(wrap, /\$\(id\)/, 'wrapper must never interpolate $root');
  assert.match(wrap, /dirname -- "\$0"/);
  const sshdCfg = read(join(work, '.fixtures/ssh/host-1/sshd_config'));
  assert.match(sshdCfg, /HostKey ".*repo \$\(id\) dir\/\.fixtures\/ssh\/host_key"/);
});
