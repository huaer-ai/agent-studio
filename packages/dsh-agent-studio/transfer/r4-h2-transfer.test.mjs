// Round-4 Batch H2 regression tests for Upload.finish() and WorkspaceTransfers.commit() post-await checks (#228 item 10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SessionRouter } from '../router/session-router.mjs';
import { LIMITS, Upload, WorkspaceTransfers } from './file-transfer.mjs';

function makeFakeHandle({ onStdinEnd } = {}) {
  const stdout = new EventEmitter();
  stdout.readableEnded = false;
  stdout.destroyed = false;
  const stdin = new EventEmitter();
  const done = Promise.withResolvers();
  let terminated = false;
  stdin.write = (_bytes, cb) => cb(null);
  stdin.end = () => { onStdinEnd?.(); };
  return {
    stdin,
    stdout,
    done: done.promise,
    resolveDone: () => {
      stdout.readableEnded = true;
      stdout.emit('end');
      done.resolve({ exitCode: 0 });
    },
    terminate() { terminated = true; },
    get terminated() { return terminated; },
  };
}

test('#228 item 10: Upload.finish() throws upload-closed if abort() fires after finished resolves before resumption', async () => {
  let upload;
  const handle = makeFakeHandle({
    onStdinEnd() {
      // Emit done (resolving upload.finished) and synchronously abort before await resumes.
      handle.stdout.emit('data', Buffer.from('{"event":"done","size":3}\n'));
      upload.abort();
    },
  });
  upload = new Upload({ handle, size: 3, limits: LIMITS });
  handle.stdout.emit('data', Buffer.from('{"event":"ready"}\n'));
  await upload.ready;
  await upload.write(0, Buffer.from('abc'));

  await assert.rejects(upload.finish(), { code: 'upload-closed' });
  assert.equal(handle.terminated, true);
});

test('#228 item 10: Upload.finish() succeeds when host emits done and exits immediately before resumption', async () => {
  const handle = makeFakeHandle({
    onStdinEnd() {
      handle.stdout.emit('data', Buffer.from('{"event":"done","size":3}\n'));
      handle.resolveDone();
    },
  });
  const upload = new Upload({ handle, size: 3, limits: LIMITS });
  handle.stdout.emit('data', Buffer.from('{"event":"ready"}\n'));
  await upload.ready;
  await upload.write(0, Buffer.from('abc'));

  const result = await upload.finish();
  assert.deepEqual(result, { size: 3 });
  assert.equal(upload.closed, true);
});

test('#228 item 10: WorkspaceTransfers.commit() throws upload-closed if aborted/forgotten while finish() is awaiting', async () => {
  const router = new SessionRouter();
  let invalidated = 0;
  let commitDeferred;
  let abortCount = 0;
  const daemon = {
    closed: false,
    async fsUploadBegin() { return { upload_id: 'daemon-up-1' }; },
    async fsUploadChunk() { return { written: 3 }; },
    async fsUploadCommit() {
      commitDeferred = Promise.withResolvers();
      return commitDeferred.promise;
    },
    async fsUploadAbort() { abortCount += 1; },
  };
  const anchor = '/anchors/ws-1';
  router.bindWorkspace(anchor, {
    key: 'ws-1',
    generation: 1,
    root: '/srv/proj',
    fs: { invalidate() { invalidated += 1; } },
    subprocess: {},
    daemon,
  });
  const transfers = new WorkspaceTransfers(router);
  try {
    const started = await transfers.begin('owner-1', 'ws-1', anchor, { path: '', name: 'a.txt', size: 3 });
    await transfers.chunk('owner-1', started.upload_id, { offset: 0, data: Buffer.from('abc').toString('base64') });

    const commitPromise = transfers.commit('owner-1', started.upload_id);
    // Abort upload mid-commit before fsUploadCommit resolves.
    assert.deepEqual(transfers.abort('owner-1', started.upload_id), { aborted: true });
    commitDeferred.resolve({ size: 3 });

    await assert.rejects(commitPromise, { code: 'upload-closed' });
    assert.equal(invalidated, 0, 'aborted commit must not invalidate workspace cache or succeed');
    assert.ok(abortCount >= 1);
  } finally {
    transfers.dispose();
  }
});
