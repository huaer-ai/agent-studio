import { strict as assert } from 'node:assert';
import test from 'node:test';
import { SessionRouter } from '../router/session-router.mjs';
import { guardCommandWorkdir } from './command-workdir.mjs';

const anchor = '/state/project-1', outside = { code: 'working-directory-outside-workspace' };

function fixture({ root = '/srv/project', current = anchor, canonical = path => path } = {}) {
  const router = new SessionRouter(), resolved = [], started = [];
  const controller = new AbortController();
  let dispatch;
  const ctx = {
    on(name, fn) { assert.equal(name, 'tools/execute'); dispatch = fn; },
    workingDirectory: { ensure: async () => current },
  };
  const raw = {
    async resolve(path, { signal }) {
      assert.equal(signal, controller.signal);
      resolved.push(path);
      return canonical(path);
    },
    contains(parent, child) { return child === parent || child.startsWith(`${parent}/`); },
  };
  const bind = () => router.bindWorkspace(anchor, { key: 'project', root, raw, fs: {}, subprocess: {}, accelerate: false });
  bind();
  guardCommandWorkdir(ctx, router);
  const call = (workdir, { name = 'bash', cwd = anchor, background = false } = {}) => {
    const exec = { agent: { session: { header: { cwd } } }, name, signal: controller.signal,
      arguments: { workdir, run_in_background: background } };
    return dispatch(exec, () => started.push(exec));
  };
  return { call, router, bind, controller, resolved, started };
}

test('S3 command cwd: keep nested sessions under the original binding, in the target namespace', async () => {
  for (const root of ['/srv/project', '/workspace']) {
    const cwd = `${anchor}/src`, f = fixture({ root, current: cwd });
    for (const [path, expected] of [['..', root], ['../文 档', `${root}/文 档`], ['.', `${root}/src`],
      [`${root}/tests`, `${root}/tests`], [`${anchor}/src`, `${root}/src`]]) {
      await f.call(path, { cwd });
      assert.deepEqual(f.resolved.splice(0), [root, expected]);
      assert.equal(f.started.pop().arguments.workdir, path, 'do not rewrite native arguments');
    }
  }
});

test('S3 command cwd: refuse a parent or sibling before starting a foreground or background job', async () => {
  const f = fixture();
  for (const background of [true, false]) {
    for (const workdir of ['..', 'src/../../other', '/srv/project-copy', '/state/project-2']) {
      await assert.rejects(f.call(workdir, { background }), outside);
    }
  }
  assert.deepEqual(f.started, []);
  assert.deepEqual(f.resolved, []);
});

test('S3 command cwd: compare fresh provider identities even when the project root is an alias', async () => {
  const f = fixture({ canonical: path => path === '/srv/project/docs' ? '/elsewhere' : path.replace('/srv', '/actual') });
  await f.call('src');
  await assert.rejects(f.call('docs', { name: 'pwsh' }), outside);
  assert.equal(f.started.length, 1);
});

test('I3/I4 command cwd: propagate suspension, replacement and cancellation instead of using a stale binding', async () => {
  const f = fixture();
  f.router.suspendWorkspace(anchor, 'workspace-removed');
  await assert.rejects(f.call('src'), { code: 'workspace-removed' });
  f.bind();
  const pending = f.call('/srv/project/src');
  f.bind();
  await assert.rejects(pending, { code: 'workspace-unavailable' });
  const aborted = f.call('/srv/project/src');
  f.controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.deepEqual(f.started, []);
});

test('ordinary local sessions, unrelated tools and omitted workdir retain native behavior', async () => {
  const f = fixture();
  await f.call('..', { cwd: '/local' });
  await f.call('..', { name: 'other' });
  await f.call(undefined);
  assert.equal(f.started.length, 3);
  assert.deepEqual(f.resolved, []);
});

test('#191 / #208 (I2/I3/I4): forbid central-only DSH tools inside managed workspace sessions', async () => {
  const f = fixture();
  const forbidden = [
    'cua', 'cua_run_code', 'web_fetch', 'web_search',
    'plugin_manager', 'plugin_market',
    'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
    'cordis_inspect', 'session_send_message',
  ];
  for (const name of forbidden) {
    await assert.rejects(f.call(undefined, { name }), { code: 'forbidden-in-workspace-session' });
    await assert.rejects(f.call('/srv/project', { name, cwd: `${anchor}/nested` }), { code: 'forbidden-in-workspace-session' });
  }
  assert.deepEqual(f.started, []);
  // Ordinary central-host local sessions remain unaffected.
  for (const name of forbidden) await f.call(undefined, { name, cwd: '/local' });
  assert.equal(f.started.length, forbidden.length);
});
