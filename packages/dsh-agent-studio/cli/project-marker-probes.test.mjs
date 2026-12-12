import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActs } from '../router/agent-act.mjs';
import { routeAgentServices } from '../router/agent-routing.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { routeProjectMarkerProbes } from './project-marker-probes.mjs';

const anchor = '/central/studio/anchors/id', root = '/workspace';
class TestFsError extends Error {
  constructor(message, code, options) { super(message, options); this.code = code; }
}

function fixture(t, { FsError = TestFsError, centralRoots = ['/dsh', '/agents'], hostFiles = new Map(), centralFiles = new Map(), bound = anchor } = {}) {
  const calls = [], denied = new FsError('provider denied', 'FS_PERMISSION_DENIED');
  function provider(world, files) {
    return {
      async resolve(path) {
        calls.push([world, 'resolve', path]);
        if (world === 'host' && !(path === root || path.startsWith(root + '/'))) throw denied;
        return { path };
      },
      async lstat(path) { calls.push([world, 'lstat', path]); throw denied; },
      async stat({ path }) { calls.push([world, 'stat', path]); return files.has(path) ? { type: 'file', size: files.get(path).length } : undefined; },
      async *streamText({ path }) { yield files.get(path); },
    };
  }
  const router = new SessionRouter();
  router.bindWorkspace(bound, { key: 'ws', root, fs: provider('host', hostFiles), subprocess: {}, accelerate: false });
  const fs = provider('central', centralFiles), agent = { session: { header: { cwd: bound } } };
  const acts = createActs({ router, initiator: () => agent });
  const services = routeAgentServices({ fs }, router, acts, { centralRoots });
  const routedResolve = fs.resolve;
  const probes = routeProjectMarkerProbes(fs, router, acts, FsError);
  t.after(() => { probes.dispose(); services.dispose(); });
  return { fs, acts, agent, router, denied, calls, probes, routedResolve };
}

test('root walk over the strict ancestors needs no host/central I/O; real workspace metadata remains routable', async t => {
  const { fs, calls } = fixture(t);
  for (const marker of ['/central/studio/anchors/.git', '/central/studio/.git', '/central/.git', '/.git']) {
    await assert.rejects(fs.resolve(marker), e => e instanceof TestFsError && e.code === 'FS_NOT_FOUND');
  }
  assert.deepEqual(calls, []);
  for (const suffix of ['/.git', '/sub/.git', '/.git/config']) {
    assert.deepEqual(await fs.resolve(anchor + suffix), { path: root + suffix });
  }
  assert.deepEqual(calls.map(row => row[2]), [root + '/.git', root + '/sub/.git', root + '/.git/config']);
});

test('no prefix guesses, permission downgrades, cross-workspace hits, or changes to lstat / global data roots', async t => {
  const { fs, calls, denied, router } = fixture(t);
  router.bindWorkspace('/other/mount/b', { key: 'other', root, fs: {}, subprocess: {}, accelerate: false });
  for (const path of ['/centra/.git', '/central/studio2/.git', '/else/.git', '/other/mount/.git', '/central/.git/config', '/central/.gitattributes']) {
    await assert.rejects(fs.resolve(path), e => e === denied);
  }
  await assert.rejects(fs.lstat('/central/.git'), e => e === denied);
  await fs.resolve('/dsh/AGENTS.md');
  await fs.resolve('/agents/skills/my-skill/SKILL.md');
  assert.deepEqual(calls.slice(-3), [['host', 'lstat', '/central/.git'], ['central', 'resolve', '/dsh/AGENTS.md'], ['central', 'resolve', '/agents/skills/my-skill/SKILL.md']]);
});

test('no `..`, relative, slash, or dot alias of a virtual marker becomes discovery or central access', async t => {
  // Even at a site that keeps its anchor tree under a configured central data root.
  const { fs, calls } = fixture(t, { centralRoots: ['/central'] });
  for (const [path, options] of [[anchor + '/../.git'], ['/central/studio/./.git'], ['/central//.git'], ['/central/.git/'], ['../.git', { cwd: anchor }], ['.', { cwd: '/central/.git' }]]) {
    await assert.rejects(fs.resolve(path, options), { code: 'FS_PERMISSION_DENIED' });
  }
  await assert.rejects(fs.resolve('/central/.git'), { code: 'FS_NOT_FOUND' });
  assert.deepEqual(calls, []);
});

test('a strict tool retains the provider error, a central session retains central data', async t => {
  const { fs, calls, denied, acts, agent } = fixture(t, { centralRoots: ['/central'] });
  const path = '/central/studio/.git';
  await acts.run(acts.of(agent, { strict: true }), () => assert.rejects(fs.resolve(path), e => e === denied));
  await acts.run(undefined, () => fs.resolve(path));
  assert.deepEqual(calls, [['host', 'resolve', path], ['central', 'resolve', path]]);
});

test('cancellation, suspension and removal never become marker absence', async t => {
  const { fs, router, acts, agent, calls } = fixture(t, { centralRoots: ['/central'] });
  const reason = new Error('cancelled'), signal = AbortSignal.abort(reason);
  await assert.rejects(fs.resolve('/.git', { signal }), e => e.code === 'FS_ABORTED' && e.cause === reason);
  const active = acts.of(agent);
  router.suspendWorkspace(anchor, 'channel-disconnected');
  await assert.rejects(fs.resolve('/central/.git'), { code: 'channel-disconnected' });
  router.unbindWorkspace(anchor);
  await acts.run(active, () => assert.rejects(fs.resolve('/central/.git'), { code: 'workspace-not-found' }));
  assert.deepEqual(calls, []);
});

test('a root-mounted anchor has no strict ancestors; unloading restores the inner router', async t => {
  const { fs, probes, routedResolve } = fixture(t, { bound: '/' });
  assert.deepEqual(await fs.resolve('/.git'), { path: root + '/.git' });
  probes.dispose();
  assert.equal(fs.resolve, routedResolve);
});

// Exercise the real consumer when the repo's normal offline SDK fixture is installed; no network or dsh process.
const sdk = process.env.AGENT_STUDIO_SDK ?? fileURLToPath(new URL('../../../.deps/lib/node_modules/@deepseek-ai/dsh/', import.meta.url));
const hasSdk = existsSync(join(sdk, 'node_modules/@deepseek-ai/dsh-agent-instructions/package.json'));
test('pinned dsh loads project instructions in a non-Git workspace without probing host or central ancestors', { skip: !hasSdk && 'offline SDK fixture not installed' }, async t => {
  const require = createRequire(join(sdk, 'package.json'));
  const { FsError } = await import(require.resolve('@deepseek-ai/dsh-fs'));
  const { loadBaselineInstructions } = await import(require.resolve('@deepseek-ai/dsh-agent-instructions'));
  const { fs, calls } = fixture(t, { FsError, hostFiles: new Map([[root + '/AGENTS.md', 'From this workspace.']]) });
  await assert.rejects(fs.resolve('/central/.git'), e => e instanceof FsError && e.code === 'FS_NOT_FOUND');
  const result = await loadBaselineInstructions({ cwd: anchor, dshHome: '/dsh', agentsHome: '/agents', maxBytes: 8192 }, fs);
  assert.match(result.text, /From this workspace\./);
  assert.deepEqual(calls.filter(([, , path]) => path.endsWith('/.git')), [['host', 'resolve', root + '/.git'], ['host', 'stat', root + '/.git']]);
});
