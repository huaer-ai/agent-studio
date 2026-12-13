import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageError } from './args.mjs';
import { execute } from './commands.mjs';
import { resolveTargets } from './targets.mjs';

const host = { name: 'lab', host_id: 'host-10101010-1111-4000-8000-123456789abc' };
const profile = { name: 'claude', profile_id: 'profile-10101010-1111-4000-8000-123456789abc' };
const workspace = { name: 'app', host_id: host.host_id, workspace_id: 'ws-10101010-1111-4000-8000-123456789abc', remote_root: '/srv/app' };

function run(args, overrides = {}) {
  const answers = { 'host.list': [host], 'profile.list': [profile], 'workspace.list': [workspace], ...overrides };
  const calls = [];
  const call = resolveTargets(async (method, params) => {
    calls.push([method, params]);
    return answers[method] ?? {};
  });
  return { calls, result: execute(args, { call }) };
}

test('#122: resolve CLI targets for nested options, data plane, and agent environments, not names being created', async () => {
  for (const [args, expected] of [
    [['host', 'profile', 'lab', 'claude'], ['host.profile', { host_id: host.host_id, profile_id: profile.profile_id }]],
    [['host', 'profile', 'lab', 'none'], ['host.profile', { host_id: host.host_id, profile_id: null }]],
    [['host', 'bootstrap', '--profile', 'claude', '--name', 'new'], ['host.bootstrap_token', { name: 'new', profile_id: profile.profile_id }]],
    [['workspace', 'list', '--host', 'lab', '--include-failed'], ['workspace.list', { host_id: host.host_id, include_failed: true }]],
    [['workspace', 'create', '--host', 'lab', '--name', 'new', '--root', '/srv/new'], ['workspace.create', { host_id: host.host_id, name: 'new', root: '/srv/new' }]],
    [['git', 'status', 'lab:/srv/app'], ['git.status', { workspace_id: workspace.workspace_id }]],
    [['files', 'list', `${host.host_id}:/srv/app`, 'docs'], ['file.list', { workspace_id: workspace.workspace_id, path: 'docs' }]],
    [['agent', 'list', '--env', 'app'], ['agent.list', { environment_id: workspace.workspace_id }]],
  ]) {
    const { result, calls } = run(args);
    await result;
    assert.deepEqual(calls.at(-1), expected);
  }
  const { result, calls } = run(['profile', 'export', 'claude', 'other'], { 'profile.list': [profile, { name: 'other', profile_id: 'p2' }] });
  await result;
  assert.deepEqual(calls, [['profile.list', {}], ['profile.export', { profile_ids: [profile.profile_id, 'p2'] }]]);
});

test('#122: IDs do not trigger list requests or retarget stale IDs, and destructive checks precede even lookup', async () => {
  for (const args of [
    ['host', 'profile', host.host_id, profile.profile_id],
    ['workspace', 'remove', workspace.workspace_id, '--yes'],
  ]) {
    const { result, calls } = run(args, { 'workspace.list': [{ ...workspace, workspace_id: 'other', name: workspace.workspace_id }] });
    await result;
    assert.equal(calls.length, 1);
    assert.ok(!calls[0][0].endsWith('.list'));
  }
  for (const kind of ['host', 'profile', 'workspace']) {
    const { result, calls } = run([kind, 'remove', 'anything']);
    await assert.rejects(result, UsageError);
    assert.deepEqual(calls, []);
  }
});

test('#122: refuse ambiguous or missing targets before any write, include failed workspace candidates and host paths', async () => {
  const other = { ...workspace, workspace_id: 'other', host_id: 'h2', remote_root: '/srv/project:2', state: 'failed' };
  const rows = { 'host.list': [host, { name: 'dev', host_id: 'h2' }], 'workspace.list': [workspace, other] };
  const ambiguous = run(['workspace', 'remove', 'app', '--yes'], rows);
  await assert.rejects(ambiguous.result, err => {
    assert.equal(err.code, 'ambiguous-workspace');
    for (const text of [workspace.workspace_id, 'other', 'lab:/srv/app', 'dev:/srv/project:2']) assert.ok(err.message.includes(text));
    return true;
  });
  assert.deepEqual(ambiguous.calls, [['workspace.list', { include_failed: true }], ['host.list', {}]]);
  const qualified = run(['workspace', 'remove', 'dev:/srv/project:2', '--yes'], rows);
  await qualified.result;
  assert.deepEqual(qualified.calls.at(-1), ['workspace.remove', { workspace_id: 'other' }]);
  const duplicate = run(['workspace', 'remove', 'lab:/srv/app', '--yes'], {
    'workspace.list': [workspace, { ...workspace, workspace_id: 'duplicate', remote_root: '/srv/app/' }],
  });
  await assert.rejects(duplicate.result, { code: 'ambiguous-workspace' });
  const shadow = run(['workspace', 'remove', 'lab:/srv/app', '--yes'], {
    ...rows, 'workspace.list': [workspace, { ...other, name: 'lab:/srv/app' }],
  });
  await assert.rejects(shadow.result, { code: 'ambiguous-workspace' });
  assert.ok(shadow.calls.every(([method]) => method.endsWith('.list')));
  for (const [args, answers, code] of [
    [['host', 'profile', 'Lab', 'claude'], {}, 'host-not-found'],
    [['host', 'profile', 'lab', 'clau'], {}, 'profile-not-found'],
    [['host', 'remove', 'lab', '--yes'], { 'host.list': [host, { ...host, host_id: 'h2' }] }, 'ambiguous-host'],
    [['workspace', 'remove', 'lab:/srv', '--yes'], {}, 'workspace-not-found'],
    [['host', 'remove', 'lab', '--yes'], { 'host.list': {} }, 'invalid-response'],
  ]) {
    const { result, calls } = run(args, answers);
    await assert.rejects(result, { code });
    assert.ok(calls.every(([method]) => method.endsWith('.list')));
  }
});

test('#122: a rejected lookup or mutation is never retried', async () => {
  for (const fail of ['host.list', 'host.remove']) {
    const calls = [];
    const call = resolveTargets(async method => {
      calls.push(method);
      if (method === fail) throw new Error('owner RPC failed');
      return [host];
    });
    await assert.rejects(execute(['host', 'remove', 'lab', '--yes'], { call }), /owner RPC failed/);
    assert.deepEqual(calls, fail === 'host.list' ? [fail] : ['host.list', fail]);
  }
});
