import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostsTab } from './hosts-tab.mjs';
import { createProfilesTab } from './profiles-tab.mjs';
import { dictionary } from './i18n.mjs';

// The panel injects React and its RPC client. Shallow-render the actual row, drive its
// event handlers, and render its updated state without an SDK, network, or DOM fixture.
function* elements(node) {
  if (!node || typeof node !== 'object') return;
  yield node;
  for (const child of node.children) yield* elements(child);
}
const byId = (node, id) => [...elements(node)].find(({ props }) => (props['data-testid'] ?? props.testId) === id);
const byHost = (node, id) => [...elements(node)].find(({ props }) => props['data-host-id'] === id);
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join(' ');
const pending = { host_id: 'a', status: 'pending', reason: 'daemon-not-connected', retryable: true, retry_method: 'daemon.sync_profile' };
const failed = { host_id: 'b', status: 'failed', phase: 'refresh', code: 'profile-refresh-failed', message: 'config directory unavailable', retryable: true, retry_method: 'daemon.sync_profile' };
const synced = { host_id: 'c', status: 'synced' };
const result = hosts => ({ host_sync: { central_saved: true, all_synced: hosts.every(h => h.status === 'synced'), hosts } });

function rowHarness(kind, respond) {
  let state = [], index = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useEffect() {},
    useState(initial) {
      const i = index++;
      if (!(i in state)) state[i] = initial;
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
    },
  };
  const host = { host_id: 'a', name: 'builder', tags: [], state: 'ready' };
  const profile = { profile_id: 'p', name: 'team', hosts: ['a', 'b', 'c'], content: {} };
  const calls = [];
  const call = async (method, payload) => { calls.push([method, payload]); return respond(method, payload); };
  const t = dictionary();
  const createTab = kind === 'host' ? createHostsTab : createProfilesTab;
  const tab = createTab({ React, Button: 'button', call })({ t, run: (_, action) => action(), busy: null, load: async () => {},
    data: { loaded: true, hosts: [host], profiles: [profile], checks: {}, workspaces: [] }, hostName: id => id === 'a' ? 'builder' : undefined });
  const row = [...elements(tab)].find(({ props }) => kind === 'host' ? props.host === host : props.profile === profile);
  state = [];
  return { render: () => { index = 0; return row.type(row.props); }, calls, t };
}

test('host binding separates central save from offline sync and retries the host without rebinding', async () => {
  const { render, calls, t } = rowHarness('host', method => method === 'host.profile' ? result([pending]) : result([{ host_id: 'a', status: 'synced' }]));
  await byId(render(), 'host-profile').props.onChange({ target: { value: 'p' } });
  const report = byId(render(), 'profile-sync-report');
  assert.equal(report.props['data-tone'], 'warn');
  assert.ok(text(report).includes(t.profileSync.centralSaved));
  assert.ok(text(byHost(report, 'a')).includes('daemon-not-connected'));
  assert.ok(text(byHost(report, 'a')).includes(`builder: ${t.profileSync.status.pending}`));
  await byId(report, 'profile-sync-retry').props.onClick();
  assert.equal(byHost(render(), 'a').props['data-status'], 'synced');
  assert.equal(byId(render(), 'profile-sync-retry'), undefined);
  assert.deepEqual(calls, [['host.profile', { host_id: 'a', profile_id: 'p' }], ['daemon.sync_profile', { host_id: 'a', reconnect: true }]]);
});

test('refreshing gets a fresh sync result without claiming a central save or issuing an extra RPC', async () => {
  const responses = [result([pending]), { profile_id: null }];
  const { render, calls, t } = rowHarness('host', () => responses.shift());
  await byId(render(), 'host-refresh').props.onClick();
  const report = byId(render(), 'profile-sync-report');
  assert.ok(text(report).includes(t.profileSync.onRefresh));
  assert.ok(!text(report).includes(t.profileSync.centralSaved));
  assert.ok(byId(byHost(report, 'a'), 'profile-sync-retry'));
  await byId(render(), 'host-refresh').props.onClick();
  assert.equal(byId(render(), 'profile-sync-report'), undefined, 'refresh with no profile to sync stays quiet');
  assert.deepEqual(calls, [['host.refresh', { host_id: 'a' }], ['host.refresh', { host_id: 'a' }]]);
});

test('saving profile content shows mixed host outcomes; a one-host retry preserves the others', async () => {
  const { render, calls } = rowHarness('profile', method => method === 'profile.update' ? result([pending, failed, synced]) : result([{ host_id: 'b', status: 'synced' }]));
  byId(render(), 'profile-edit').props.onClick();
  byId(render(), 'profile-content').props.onChange({ target: { value: '{"env":{"TEAM":"test"}}' } });
  await byId(render(), 'profile-save').props.onClick();
  assert.equal(byId(render(), 'profile-content'), undefined);
  assert.equal(byId(render(), 'profile-sync-report').props['data-tone'], 'bad');
  assert.ok(text(byHost(render(), 'b')).includes('refresh · profile-refresh-failed · config directory unavailable'));
  assert.equal(byId(byHost(render(), 'c'), 'profile-sync-retry'), undefined);
  await byId(byHost(render(), 'b'), 'profile-sync-retry').props.onClick();
  assert.deepEqual(['a', 'b', 'c'].map(id => byHost(render(), id).props['data-status']), ['pending', 'synced', 'synced']);
  assert.equal(byId(render(), 'profile-sync-report').props['data-tone'], 'warn');
  assert.deepEqual(calls, [['profile.update', { profile_id: 'p', content: { env: { TEAM: 'test' } } }], ['daemon.sync_profile', { host_id: 'b', reconnect: true }]]);
});

test('a central save without a host confirmation never implies a host synced', async () => {
  const responses = [result([]), {}, new Error('not saved')];
  const { render, t } = rowHarness('profile', () => { const value = responses.shift(); if (value instanceof Error) throw value; return value; });
  const editAndSave = async () => { byId(render(), 'profile-edit').props.onClick(); await byId(render(), 'profile-save').props.onClick(); };
  await editAndSave();
  assert.ok(text(byId(render(), 'profile-sync-report')).includes(t.profileSync.noHosts));
  await editAndSave();
  assert.ok(text(byId(render(), 'profile-sync-report')).includes(t.profileSync.unreported));
  assert.equal(byId(render(), 'profile-sync-host'), undefined);
  await assert.rejects(editAndSave(), /not saved/);
  assert.equal(byId(render(), 'profile-sync-report'), undefined);
  assert.ok(byId(render(), 'profile-content'), 'failed save keeps the editor open');
});
