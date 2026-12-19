import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { DaemonClient } from './daemon-client.mjs';

function makeStubClient({ info, createReply }) {
  const calls = [];
  const client = new DaemonClient({ input: new PassThrough(), output: new PassThrough(), hostId: 'h-ro' });
  client.call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'daemon.info') return info;
    if (method === 'sandbox.create') return createReply(params);
    return {};
  };
  return { client, calls };
}

describe('M6.1 DaemonClient mechanical read-only verifier capability guard (I15)', () => {
  it('fails closed with sandbox-read-only-unsupported on legacy daemon missing sandbox_read_only_support', async () => {
    const { client, calls } = makeStubClient({
      info: { sandbox_root_guard: true },
      createReply: () => ({ container_id: 'c1' }),
    });
    await assert.rejects(
      () => client.createSandbox({ env_id: 'env-v', workspace_root: '/srv/app', workspace_read_only: true, image: 'img:1' }),
      err => err?.code === 'sandbox-read-only-unsupported',
    );
    assert.equal(calls.filter(c => c.method === 'sandbox.create').length, 0);
  });

  it('fails closed when daemon claims support in info but omits workspace_read_only=true in create result', async () => {
    const { client } = makeStubClient({
      info: { sandbox_root_guard: true, sandbox_read_only_support: true },
      createReply: () => ({ env_id: 'env-v', container_id: 'c1', workspace_read_only: false }),
    });
    await assert.rejects(
      () => client.createSandbox({ env_id: 'env-v', workspace_root: '/srv/app', workspace_read_only: true, image: 'img:1' }),
      err => err?.code === 'sandbox-read-only-unsupported',
    );
  });

  it('passes workspace_read_only and verify_source_env_id when daemon advertises and confirms read-only mount', async () => {
    const { client, calls } = makeStubClient({
      info: { sandbox_root_guard: true, sandbox_read_only_support: true },
      createReply: p => ({ env_id: p.env_id, container_id: 'c-ro', workspace_read_only: true }),
    });
    const res = await client.createSandbox({
      env_id: 'env-v',
      workspace_root: '/home/u/.agent-studio/worktrees/env-c',
      workspace_read_only: true,
      verify_source_env_id: 'env-c',
      image: 'img:1',
    });
    assert.equal(res.workspace_read_only, true);
    const created = calls.find(c => c.method === 'sandbox.create');
    assert.equal(created.params.workspace_read_only, true);
    assert.equal(created.params.verify_source_env_id, 'env-c');
  });
});
