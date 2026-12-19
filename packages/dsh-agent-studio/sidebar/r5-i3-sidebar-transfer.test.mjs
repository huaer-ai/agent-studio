// Round-5 Batch I3 (#239 items 6, 7, 8) regression tests: ws head frame buffering,
// raw-routes backpressure listener cleanup, and Upload.finish timeout rejection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { acceptWebSocket } from './ws.mjs';
import { installRawRoutes } from './raw-routes.mjs';
import { LIMITS, Upload } from '../transfer/file-transfer.mjs';

function maskedFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  const first = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let header;
  if (data.length < 126) header = Buffer.from([first, 0x80 | data.length]);
  else header = Buffer.from([first, 0x80 | 126, data.length >> 8, data.length & 0xff]);
  return Buffer.concat([header, mask, masked]);
}

function makeFakeSocket() {
  const sock = new EventEmitter();
  sock.written = [];
  sock.destroyed = false;
  sock.writable = true;
  sock.ended = false;
  sock.write = chunk => { sock.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  sock.end = cb => { sock.ended = true; if (typeof cb === 'function') cb(); };
  sock.destroy = () => { sock.destroyed = true; sock.writable = false; };
  return sock;
}

const upgradeReq = (url = '/ws') => ({
  url,
  headers: {
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'sec-websocket-version': '13',
  },
});

test('#239 item 6: ws.mjs buffers pipelined head frames until first onMessage and still rejects bad/overflow frames immediately', () => {
  // 1. Multiple valid text frames pipelined in upgrade head are delivered in order on first onMessage.
  const sock1 = makeFakeSocket();
  const head1 = Buffer.concat([maskedFrame(0x1, 'first'), maskedFrame(0x1, 'second')]);
  const conn1 = acceptWebSocket(upgradeReq(), sock1, head1);
  assert.ok(conn1 && !conn1.closed);
  const seen1 = [];
  conn1.onMessage(msg => seen1.push(msg));
  assert.deepEqual(seen1, ['first', 'second']);
  sock1.emit('data', maskedFrame(0x1, 'third'));
  assert.deepEqual(seen1, ['first', 'second', 'third']);
  conn1.close();

  // 2. Closing inside onMessage stops draining remaining pending frames.
  const sock2 = makeFakeSocket();
  const conn2 = acceptWebSocket(upgradeReq(), sock2, Buffer.concat([maskedFrame(0x1, 'stop'), maskedFrame(0x1, 'never')]));
  const seen2 = [];
  conn2.onMessage(msg => { seen2.push(msg); conn2.close(); });
  assert.deepEqual(seen2, ['stop']);

  // 3. Invalid unmasked pipelined frame in head closes synchronously with 1002.
  const sock3 = makeFakeSocket();
  const conn3 = acceptWebSocket(upgradeReq(), sock3, Buffer.from([0x81, 0x02, 0x68, 0x69]));
  assert.equal(conn3.closed, true);
  const out3 = Buffer.concat(sock3.written);
  const tail3 = out3.subarray(out3.indexOf('\r\n\r\n') + 4);
  assert.deepEqual([tail3[0], tail3.readUInt16BE(2)], [0x88, 1002]);

  // 4. Exceeding pending frame cap (>64 frames before onMessage) closes with 1009.
  const sock4 = makeFakeSocket();
  const flood = Buffer.concat(Array.from({ length: 65 }, (_, i) => maskedFrame(0x1, `m${i}`)));
  const conn4 = acceptWebSocket(upgradeReq(), sock4, flood);
  assert.equal(conn4.closed, true);
  const out4 = Buffer.concat(sock4.written);
  const tail4 = out4.subarray(out4.indexOf('\r\n\r\n') + 4);
  assert.deepEqual([tail4[0], tail4.readUInt16BE(2)], [0x88, 1009]);

  // 5. End-to-end with raw-routes /sidebar/ws/fs-watch: pipelined watch command receives ack frame.
  const exact = new Map(), prefixes = new Map(), upgrades = new Map();
  const webServer = {
    exact, prefixes, upgrades,
    register(r) { (r.kind === 'prefix' ? prefixes : exact).set(r.path, r); return () => {}; },
    registerUpgrade(r) { upgrades.set(r.path, r); return () => {}; },
  };
  webServer.registerUpgrade({ path: '/sidebar/ws/fs-watch', handler: () => {} });
  const live = { sessionId: 's1', cwd: '/anchors/ws-1', anchor: '/anchors/ws-1', workspace: { name: 'p', remote_root: '/srv/p' } };
  const dispose = installRawRoutes({
    webServer,
    admit: () => true,
    session: id => (id === 's1' ? live : undefined),
    files: () => ({ list: async () => ({ entries: [] }) }),
  });
  try {
    const wsSock = makeFakeSocket();
    const watchHead = maskedFrame(0x1, JSON.stringify({ op: 'watch', path: '/srv/p' }));
    upgrades.get('/sidebar/ws/fs-watch').handler(upgradeReq('/sidebar/ws/fs-watch?sessionId=s1'), wsSock, watchHead);
    const writtenText = Buffer.concat(wsSock.written).toString('utf8');
    assert.ok(writtenText.includes('"dir":"/srv/p"') && writtenText.includes('"ok":true'), 'pipelined watch frame must be answered');
  } finally {
    dispose();
  }
  assert.equal(Object.hasOwn(webServer, 'register'), false);
  assert.equal(Object.hasOwn(webServer, 'registerUpgrade'), false);
});

test('#239 item 7: raw-routes streamFile cleans up backpressure close/drain listeners and stops on premature close', async () => {
  const WINDOW = 512 * 1024;
  const CHUNKS = 20;
  const totalSize = WINDOW * CHUNKS;
  const chunkB64 = Buffer.alloc(WINDOW, 0x61).toString('base64');

  const makeHarness = ({ closeAtChunk = null } = {}) => {
    const exact = new Map(), prefixes = new Map(), upgrades = new Map();
    const webServer = {
      exact, prefixes, upgrades,
      register(r) { (r.kind === 'prefix' ? prefixes : exact).set(r.path, r); return () => {}; },
      registerUpgrade(r) { upgrades.set(r.path, r); return () => {}; },
    };
    webServer.register({ kind: 'prefix', path: '/sidebar/file', handler: () => {} });
    let downloads = 0;
    const live = { sessionId: 's1', cwd: '/anchors/ws-1', anchor: '/anchors/ws-1', workspace: { name: 'p', remote_root: '/srv/p' } };
    const dispose = installRawRoutes({
      webServer,
      admit: () => true,
      session: id => (id === 's1' ? live : undefined),
      files: () => ({
        async operate({ op }) {
          assert.equal(op, 'stat');
          return { isFile: true, size: totalSize };
        },
        async download({ offset, length }) {
          downloads += 1;
          return { data: length === WINDOW ? chunkB64 : Buffer.alloc(length, 0x61).toString('base64'), offset, length, size: totalSize, version: 'v1' };
        },
      }),
    });

    const res = new EventEmitter();
    let maxClose = 0;
    let maxDrain = 0;
    let bytesWritten = 0;
    let writeCount = 0;
    res.headersSent = false;
    res.destroyed = false;
    res.writableEnded = false;
    res.writeHead = status => { res.status = status; res.headersSent = true; };
    res.write = buf => {
      bytesWritten += buf.length;
      writeCount += 1;
      process.nextTick(() => {
        maxClose = Math.max(maxClose, res.listenerCount('close'));
        maxDrain = Math.max(maxDrain, res.listenerCount('drain'));
        if (closeAtChunk !== null && writeCount === closeAtChunk) {
          res.destroyed = true;
          res.emit('close');
        } else {
          res.emit('drain');
        }
      });
      return false;
    };
    res.end = () => { res.writableEnded = true; };
    res.destroy = () => { res.destroyed = true; };
    return {
      run: () => prefixes.get('/sidebar/file').handler({ method: 'GET', url: '/sidebar/file?sessionId=s1&path=/srv/p/big.bin', headers: {} }, res),
      stats: () => ({ downloads, bytesWritten, maxClose, maxDrain, res }),
      dispose,
    };
  };

  // Full 20-chunk backpressured stream must never accumulate close listeners.
  const full = makeHarness();
  try {
    await full.run();
    const s = full.stats();
    assert.equal(s.res.status, 200);
    assert.equal(s.bytesWritten, totalSize);
    assert.equal(s.res.writableEnded, true);
    assert.ok(s.maxClose <= 2, `close listeners leaked under backpressure: max=${s.maxClose}`);
    assert.ok(s.maxDrain <= 1, `drain listeners leaked under backpressure: max=${s.maxDrain}`);
    assert.equal(s.res.listenerCount('drain'), 0);
  } finally {
    full.dispose();
  }

  // Premature close during backpressure must stop streaming immediately without calling end().
  const aborted = makeHarness({ closeAtChunk: 3 });
  try {
    await aborted.run();
    const s = aborted.stats();
    assert.equal(s.downloads, 3, 'must stop downloading once response closes during backpressure');
    assert.equal(s.res.writableEnded, false);
    assert.equal(s.res.listenerCount('drain'), 0);
  } finally {
    aborted.dispose();
  }
});

test('#239 item 8: Upload.finish() timeout rejects immediately even when handle.done never settles', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let terminateCalls = 0;
  const handle = {
    stdin,
    stdout,
    done: new Promise(() => {}), // Stalled child process that never exits after terminate()
    terminate() { terminateCalls += 1; },
  };
  const upload = new Upload({ handle, size: 3, limits: { ...LIMITS, finishMs: 30 } });
  stdout.write('{"event":"ready"}\n');
  await upload.ready;
  await upload.write(0, Buffer.from('abc'));

  const guard = new Promise((_res, rej) => {
    const t = setTimeout(() => rej(new Error('Upload.finish() hung past timeout')), 2000);
    t.unref?.();
  });
  await assert.rejects(Promise.race([upload.finish(), guard]), { code: 'upload-timeout' });
  assert.ok(terminateCalls >= 1);
  assert.equal(upload.closed, true);
});
