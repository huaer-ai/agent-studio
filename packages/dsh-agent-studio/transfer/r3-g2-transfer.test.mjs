import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { FileTransfer, LIMITS, OPERATIONS_SOURCE, Upload, WorkspaceTransfers } from './file-transfer.mjs';
import { DaemonUpload, operateViaDaemon } from './daemon-fsops.mjs';

function makeFakeRouter(entry) {
  return {
    serving(anchor) {
      if (anchor !== '/anchors/ws1') throw new Error('unknown anchor');
      return entry;
    },
    workspaces: new Map([['/anchors/ws1', entry]]),
  };
}

test('#218-9a: WorkspaceTransfers.begin reserves slots synchronously and aborts uploads invalidated mid-open', async () => {
  const opens = [];
  const aborted = [];
  const daemon = {
    closed: false,
    fsUploadBegin() {
      const p = Promise.withResolvers();
      opens.push(p);
      return p.promise;
    },
    fsUploadAbort(id) { aborted.push(id); return Promise.resolve(); },
  };
  const entry = { key: 'k1', generation: 1, root: '/workspace', hostRoot: '/srv/ws', daemon, fs: {} };
  const transfers = new WorkspaceTransfers(makeFakeRouter(entry), { limits: { ...LIMITS, uploads: 2 } });

  const b1 = transfers.begin('owner', 'ws1', '/anchors/ws1', { path: '', name: 'a.txt', size: 1 });
  const b2 = transfers.begin('owner', 'ws1', '/anchors/ws1', { path: '', name: 'b.txt', size: 1 });
  assert.equal(opens.length, 2);
  await assert.rejects(
    transfers.begin('owner', 'ws1', '/anchors/ws1', { path: '', name: 'c.txt', size: 1 }),
    { code: 'too-many-uploads' },
  );

  // Invalidate workspace while b1 & b2 are awaiting openUpload -> newly opened uploads must be aborted!
  transfers.forget('/anchors/ws1', 'ws1');
  opens[0].resolve({ upload_id: 'up-1' });
  opens[1].resolve({ upload_id: 'up-2' });
  await assert.rejects(b1, { code: 'workspace-unavailable' });
  await assert.rejects(b2, { code: 'workspace-unavailable' });
  assert.deepEqual(aborted.sort(), ['up-1', 'up-2']);
  assert.equal(transfers.pending.size, 0);
  assert.equal(transfers.uploads.size, 0);

  // Also test dispose() invalidation while pending
  const b3 = transfers.begin('owner', 'ws1', '/anchors/ws1', { path: '', name: 'd.txt', size: 1 });
  transfers.dispose();
  opens[2].resolve({ upload_id: 'up-3' });
  await assert.rejects(b3, { code: 'workspace-unavailable' });
  assert.ok(aborted.includes('up-3'));
});

test('#218-9b: per-upload serialization rejects overlapping chunk/commit with upload-busy without corrupting or aborting', async () => {
  const chunkWait = Promise.withResolvers();
  let abortCalls = 0, chunkCalls = 0;
  const daemon = {
    closed: false,
    fsUploadBegin: async () => ({ upload_id: 'up-serial' }),
    fsUploadChunk: async ({ offset, data_b64 }) => {
      chunkCalls++;
      if (chunkCalls === 1) await chunkWait.promise;
      return { written: offset + Buffer.from(data_b64, 'base64').length };
    },
    fsUploadCommit: async () => ({ size: 6 }),
    fsUploadAbort: async () => { abortCalls++; },
  };
  const entry = { key: 'k1', generation: 1, root: '/workspace', hostRoot: '/srv/ws', daemon, fs: {} };
  const transfers = new WorkspaceTransfers(makeFakeRouter(entry));

  const { upload_id } = await transfers.begin('owner', 'ws1', '/anchors/ws1', { path: '', name: 'f.bin', size: 6 });
  const first = transfers.chunk('owner', upload_id, { offset: 0, data: Buffer.from('abc').toString('base64') });
  await assert.rejects(
    transfers.chunk('owner', upload_id, { offset: 3, data: Buffer.from('def').toString('base64') }),
    { code: 'upload-busy' },
  );
  await assert.rejects(transfers.commit('owner', upload_id), { code: 'upload-busy' });
  assert.equal(abortCalls, 0, 'upload-busy must NOT abort the in-flight upload');

  chunkWait.resolve();
  assert.deepEqual(await first, { written: 3 });
  assert.deepEqual(await transfers.chunk('owner', upload_id, { offset: 3, data: Buffer.from('def').toString('base64') }), { written: 6 });
  assert.deepEqual(await transfers.commit('owner', upload_id), { size: 6 });
  assert.equal(abortCalls, 0);

  // Direct DaemonUpload & Upload serialization checks
  const duWait = Promise.withResolvers();
  const du = new DaemonUpload({
    daemon: {
      fsUploadChunk: async () => { await duWait.promise; return { written: 2 }; },
      fsUploadCommit: async () => ({ size: 2 }),
      fsUploadAbort: async () => { abortCalls++; },
    },
    id: 'du-1', size: 2, limits: LIMITS,
  });
  const duFirst = du.write(0, Buffer.from('hi'));
  await assert.rejects(du.write(0, Buffer.from('hi')), { code: 'upload-busy' });
  await assert.rejects(du.finish(), { code: 'upload-busy' });
  duWait.resolve();
  await duFirst;
  assert.deepEqual(await du.finish(), { size: 2 });

  const stdin = new EventEmitter();
  let writeCb;
  stdin.write = (_bytes, cb) => { writeCb = cb; return true; };
  stdin.end = () => {};
  const stdout = new PassThrough();
  const up = new Upload({
    handle: { stdin, stdout, done: new Promise(() => {}), terminate: () => {} },
    size: 2, limits: LIMITS,
  });
  const upFirst = up.write(0, Buffer.from('ab'));
  await assert.rejects(up.write(0, Buffer.from('ab')), { code: 'upload-busy' });
  await assert.rejects(up.finish(), { code: 'upload-busy' });
  writeCb();
  await upFirst;
  assert.equal(up.written, 2);
});

test('#218-9c & #218-9d: SSH fallback operate() StringDecoder + stdout/done race, and openUpload() abort cleanup', async () => {
  // Multi-byte UTF-8 JSON split mid-character AND handle.done resolves BEFORE final stdout chunk arrives.
  const payload = Buffer.from(`${JSON.stringify({ ok: true, value: { text: '你好世界🚀' } })}\n`, 'utf8');
  const splitIdx = payload.indexOf(0xE4) + 2; // split inside 3-byte '你'
  const transfer = new FileTransfer({
    fs: {},
    root: '/srv/ws',
    node: '/usr/bin/node',
    subprocess: {
      spawn() {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const done = Promise.resolve({ exitCode: 0 });
        setTimeout(() => {
          stdout.write(payload.subarray(0, splitIdx));
          setTimeout(() => {
            stdout.end(payload.subarray(splitIdx));
          }, 5);
        }, 5);
        return { stdin, stdout, done, terminate() {}, collected: { stderr: { readFrom: () => ({ text: '' }) } } };
      },
    },
  });
  const res = await transfer.operate({ op: 'stat', path: 'x' });
  assert.deepEqual(res, { text: '你好世界🚀' });

  // openUpload: pre-aborted signal must NOT spawn subprocess
  let spawns = 0, terminates = 0;
  const controller1 = new AbortController();
  controller1.abort(new Error('already aborted'));
  const tAbort = new FileTransfer({
    fs: {},
    root: '/srv/ws',
    node: '/usr/bin/node',
    subprocess: {
      spawn() {
        spawns++;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const done = Promise.withResolvers();
        return { stdin, stdout, done: done.promise, terminate() { terminates++; done.resolve({ exitCode: 0 }); } };
      },
    },
  });
  await assert.rejects(
    tAbort.openUpload({ path: '', name: 'a.txt', size: 1 }, controller1.signal),
    /already aborted/,
  );
  assert.equal(spawns, 0, 'pre-aborted openUpload must not spawn');

  // openUpload: abort right as ready resolves must abort upload inside try/catch
  let readyAbortController;
  const tPostBanner = new FileTransfer({
    fs: {},
    root: '/srv/ws',
    node: '/usr/bin/node',
    subprocess: {
      spawn() {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const done = Promise.withResolvers();
        queueMicrotask(() => {
          stdout.write(`${JSON.stringify({ event: 'ready' })}\n`);
          readyAbortController.abort(new Error('late abort'));
        });
        return { stdin, stdout, done: done.promise, terminate() { terminates++; done.resolve({ exitCode: 0 }); } };
      },
    },
  });
  readyAbortController = new AbortController();
  await assert.rejects(
    tPostBanner.openUpload({ path: '', name: 'b.txt', size: 1 }, readyAbortController.signal),
    /late abort/,
  );
  assert.ok(terminates >= 1, 'post-banner abort must terminate spawned upload helper');
});

test('#218-9e & #218-9f: fsops.host.mjs self-contained, FIFO non-blocking refusal, large write, and daemon readPage non-file refusal', async t => {
  // Verify fsops.host.mjs remains 100% self-contained (zero relative imports)
  assert.equal(/from\s+['"]\.\.?\//.test(OPERATIONS_SOURCE), false, 'fsops.host.mjs must not have relative imports');

  // Real execution of fsops.host.mjs against a FIFO and large write
  const dir = mkdtempSync(join(tmpdir(), 'r3-g2-fsops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifoPath = join(dir, 'my-fifo');
  execFileSync('mkfifo', [fifoPath]);

  const runFsops = (spec, input = Buffer.alloc(0)) => {
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', OPERATIONS_SOURCE, JSON.stringify({ root: dir, ...spec })], {
        input, timeout: 5000, encoding: 'utf8',
      });
      return JSON.parse(out.trim());
    } catch (err) {
      return JSON.parse(String(err.stdout).trim());
    }
  };

  const readFifo = runFsops({ op: 'read', path: 'my-fifo', maxEditable: 1024, head: 64, lineProbe: 1024, maxLine: 1000 });
  assert.equal(readFifo.ok, false);
  assert.equal(readFifo.code, 'not-a-file');

  const pageFifo = runFsops({ op: 'readPage', path: 'my-fifo', offset: 0, pageBytes: 1024 });
  assert.equal(pageFifo.ok, false);
  assert.equal(pageFifo.code, 'not-a-file');

  // Large new-file write exercises writeAllSync & parent-dir re-verification inside lock
  const payload = Buffer.from('A'.repeat(256 * 1024), 'utf8');
  const writeRes = runFsops({ op: 'write', path: 'large.txt', maxBytes: 1024 * 1024 }, payload);
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.value.size, payload.length);
  assert.equal(readFileSync(join(dir, 'large.txt')).length, payload.length);

  // #218-9f: operateViaDaemon readPage rejects non-file before calling fsReadRange
  let readRangeCalls = 0;
  const daemon = {
    fsResolve: async rel => ({ targetKey: rel === '.' ? '/srv/ws' : `/srv/ws/${rel}` }),
    fsStat: async () => ({ info: { type: 'other', size: 0, mtimeMs: 1 } }),
    fsReadRange: async () => { readRangeCalls++; return { data_b64: '' }; },
  };
  await assert.rejects(
    operateViaDaemon(daemon, '/srv/ws', { op: 'readPage', path: 'fifo' }),
    { code: 'not-a-file' },
  );
  assert.equal(readRangeCalls, 0);
});
