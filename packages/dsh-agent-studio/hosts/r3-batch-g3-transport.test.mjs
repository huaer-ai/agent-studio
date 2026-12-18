// Regression tests for Round-3 Batch G3 (#220): DaemonClient attachAndReplay, DaemonHub WebSocket parser, ssh-host guards, and real-host-check cleanup.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from '../store.mjs';
import { DaemonClient } from './daemon-client.mjs';
import { acceptWebSocket } from './daemon-hub.mjs';
import { openSshEnvironment, provisionHelper, uploadHelperTree } from './ssh-host.mjs';

function encodeClientFrame({ fin = true, opcode = 0x1, payload = Buffer.alloc(0), masked = true } = {}) {
  const b0 = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([b0, (masked ? 0x80 : 0) | len]);
  } else if (len < 65536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = b0;
    hdr[1] = (masked ? 0x80 : 0) | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = b0;
    hdr[1] = (masked ? 0x80 : 0) | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([hdr, payload]);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) out[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, out]);
}

function makeWsHarness(t) {
  const sock = new EventEmitter();
  sock.destroyed = false;
  const written = [];
  sock.write = chunk => { written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  sock.end = chunk => {
    if (chunk) written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    sock.destroyed = true;
    sock.emit('close');
  };
  sock.destroy = () => {
    if (sock.destroyed) return;
    sock.destroyed = true;
    sock.emit('close');
  };
  const key = Buffer.from('0123456789abcdef').toString('base64');
  const transport = acceptWebSocket({ headers: { 'sec-websocket-key': key } }, sock, Buffer.alloc(0));
  const lines = [];
  let closeReason = null;
  transport.onLine(line => lines.push(line));
  transport.onClose(reason => { closeReason = reason; });
  t.after(() => transport.close());
  return { sock, transport, lines, written, getCloseReason: () => closeReason };
}

describe('R3 Batch G3 (#220): DaemonClient.attachAndReplay concurrent failed lower-fromSeq caller', () => {
  it('commits succeeded caller hooks and subscriber state even when a concurrent lower-fromSeq caller fails or aborts', async t => {
    let onLineCb;
    const inflight = [];
    const client = DaemonClient.fromTransport({
      sendLine(raw) { inflight.push(JSON.parse(raw)); },
      onLine(fn) { onLineCb = fn; },
      onClose() {},
      close() {},
    });
    t.after(() => client.close());

    const delivered = [];
    client.onEvent(ev => delivered.push(`${ev.run_id}:${ev.seq}`));

    // Subcase A: Caller A (fromSeq=0) rejects with RPC error AFTER Caller B (fromSeq=5) succeeds.
    const hooksB = [];
    const pA = client.attachAndReplay('run-1', 0);
    const pB = client.attachAndReplay('run-1', 5, {
      onAttached: (_att, ordered) => hooksB.push(['attached', ordered.map(e => e.seq)]),
      onFlushed: () => hooksB.push(['flushed']),
    });
    assert.equal(inflight.length, 2);
    const reqA = inflight[0];
    const reqB = inflight[1];
    assert.equal(reqA.params.last_seq, 0);
    assert.equal(reqB.params.last_seq, 5);

    onLineCb(JSON.stringify({
      jsonrpc: '2.0',
      id: reqB.id,
      result: { last_seq: 7, events: [{ run_id: 'run-1', seq: 6 }, { run_id: 'run-1', seq: 7 }] },
    }));
    onLineCb(JSON.stringify({
      jsonrpc: '2.0',
      id: reqA.id,
      error: { code: -32000, message: 'caller-a-failed' },
    }));

    await assert.rejects(() => pA, err => err instanceof StudioError && err.code === 'daemon-rpc-error');
    const resB = await pB;
    assert.deepEqual(resB.events.map(e => e.seq), [6, 7]);
    assert.deepEqual(hooksB, [['attached', [6, 7]], ['flushed']]);
    assert.equal(client.subState.get('run-1').initialized, true);
    assert.equal(client.lastSeqOf('run-1'), 7);
    assert.deepEqual(delivered, ['run-1:6', 'run-1:7']);

    // Live seq 8 flows immediately because subscriber committed initialized=true.
    onLineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'run-1', seq: 8 } }));
    assert.deepEqual(delivered, ['run-1:6', 'run-1:7', 'run-1:8']);

    // Subcase B: Aborted lower-fromSeq caller also does not poison concurrent succeeded caller.
    inflight.length = 0;
    const ac = new AbortController();
    const hooksD = [];
    const pC = client.attachAndReplay('run-2', 0, { signal: ac.signal });
    const pD = client.attachAndReplay('run-2', 3, {
      onAttached: () => hooksD.push('attached'),
      onFlushed: () => hooksD.push('flushed'),
    });
    const reqD = inflight[1];
    ac.abort();
    onLineCb(JSON.stringify({
      jsonrpc: '2.0',
      id: reqD.id,
      result: { last_seq: 4, events: [{ run_id: 'run-2', seq: 4 }] },
    }));
    await assert.rejects(() => pC, err => err instanceof StudioError && err.code === 'cancelled');
    await pD;
    assert.deepEqual(hooksD, ['attached', 'flushed']);
    assert.equal(client.subState.get('run-2').initialized, true);
    assert.equal(client.lastSeqOf('run-2'), 4);
  });
});

describe('R3 Batch G3 (#220): DaemonHub acceptWebSocket RFC 6455 control frame & fragment bounds', () => {
  it('rejects fragmented control frames, oversized control frames, bad continuation sequences, and >1024 fragments while allowing valid interleaved pings', t => {
    // 1. Fragmented Ping (!fin) -> protocol-error.
    const h1 = makeWsHarness(t);
    h1.sock.emit('data', encodeClientFrame({ fin: false, opcode: 0x9, payload: Buffer.from('hi') }));
    assert.equal(h1.getCloseReason(), 'protocol-error');
    assert.equal(h1.sock.destroyed, true);

    // 2. Fragmented Close (!fin) -> protocol-error.
    const h2 = makeWsHarness(t);
    h2.sock.emit('data', encodeClientFrame({ fin: false, opcode: 0x8 }));
    assert.equal(h2.getCloseReason(), 'protocol-error');

    // 3. Control frame payload > 125 bytes -> protocol-error.
    const h3 = makeWsHarness(t);
    h3.sock.emit('data', encodeClientFrame({ fin: true, opcode: 0x9, payload: Buffer.alloc(126, 0x41) }));
    assert.equal(h3.getCloseReason(), 'protocol-error');

    // 4. Unsolicited continuation (opcode 0x0 without prior !fin data frame) -> protocol-error.
    const h4 = makeWsHarness(t);
    h4.sock.emit('data', encodeClientFrame({ fin: true, opcode: 0x0, payload: Buffer.from('bad') }));
    assert.equal(h4.getCloseReason(), 'protocol-error');

    // 5. New data opcode mid-fragment -> protocol-error.
    const h5 = makeWsHarness(t);
    h5.sock.emit('data', encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.from('part1') }));
    assert.equal(h5.getCloseReason(), null);
    h5.sock.emit('data', encodeClientFrame({ fin: true, opcode: 0x1, payload: Buffer.from('part2') }));
    assert.equal(h5.getCloseReason(), 'protocol-error');

    // 6. More than MAX_FRAGMENTS (1024) empty fragments -> too-many-fragments.
    const h6 = makeWsHarness(t);
    const frames = [encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.alloc(0) })];
    for (let i = 1; i < 1024; i += 1) {
      frames.push(encodeClientFrame({ fin: false, opcode: 0x0, payload: Buffer.alloc(0) }));
    }
    h6.sock.emit('data', Buffer.concat(frames));
    assert.equal(h6.getCloseReason(), null);
    h6.sock.emit('data', encodeClientFrame({ fin: true, opcode: 0x0, payload: Buffer.alloc(0) }));
    assert.equal(h6.getCloseReason(), 'too-many-fragments');

    // 7. Valid fragmented message with interleaved Ping succeeds and emits Pong.
    const h7 = makeWsHarness(t);
    h7.sock.emit('data', Buffer.concat([
      encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.from('{"ok":') }),
      encodeClientFrame({ fin: true, opcode: 0x9, payload: Buffer.from('hb') }),
      encodeClientFrame({ fin: true, opcode: 0x0, payload: Buffer.from('true}\n') }),
    ]));
    assert.equal(h7.getCloseReason(), null);
    assert.deepEqual(h7.lines, ['{"ok":true}']);
    const pong = h7.written.find(buf => buf.length >= 4 && buf[0] === 0x8a && buf[1] === 2 && buf.subarray(2).toString() === 'hb');
    assert.ok(pong, 'expected RFC 6455 Pong frame for interleaved Ping');
  });
});

describe('R3 Batch G3 (#220): ssh-host.mjs safePath trailing /.. & uploadHelperTree SSH error classification', () => {
  it('rejects trailing /.. paths and preserves ssh-auth-failed / ssh-host-key-failed when ssh exits 255 mid-pipe', async t => {
    assert.throws(
      () => uploadHelperTree('box', { modules: '/tmp/node_modules', version: '1.0.0', installRoot: '/tmp/foo/..' }),
      err => err instanceof StudioError && err.code === 'invalid-install-root',
    );
    await assert.rejects(
      () => provisionHelper('box', { version: '1.0.0', expectedSha256: 'a'.repeat(64), node: '/usr/bin/..' }),
      err => err instanceof StudioError && err.code === 'invalid-node-path',
    );
    await assert.rejects(
      () => openSshEnvironment({
        alias: 'box',
        workspace: '/srv/..',
        helper: { helper: '/h/helper.js', sha256: 'a'.repeat(64), node: '/usr/bin/node' },
        modules: '/tmp/node_modules',
      }),
      err => err instanceof StudioError && err.code === 'invalid-workspace-root',
    );

    // Prepare an uncompressible 2 MiB node_modules payload so tar reliably encounters EPIPE/SIGPIPE when ssh exits 255.
    const dir = mkdtempSync(join(tmpdir(), 'as-r3-g3-ssh-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const modDir = join(dir, 'node_modules');
    mkdirSync(modDir, { recursive: true });
    writeFileSync(join(modDir, 'payload.bin'), randomBytes(2 * 1024 * 1024));

    const fakeAuthSsh = join(dir, 'ssh-auth');
    writeFileSync(fakeAuthSsh, '#!/bin/sh\necho "Permission denied (publickey)." >&2\nexit 255\n');
    chmodSync(fakeAuthSsh, 0o755);

    const fakeKeySsh = join(dir, 'ssh-hostkey');
    writeFileSync(fakeKeySsh, '#!/bin/sh\necho "Host key verification failed." >&2\nexit 255\n');
    chmodSync(fakeKeySsh, 0o755);

    await assert.rejects(
      () => uploadHelperTree('box', { modules: modDir, version: '1.0.0', ssh: fakeAuthSsh }),
      err => err instanceof StudioError && err.code === 'ssh-auth-failed',
    );
    await assert.rejects(
      () => uploadHelperTree('box', { modules: modDir, version: '1.0.0', ssh: fakeKeySsh }),
      err => err instanceof StudioError && err.code === 'ssh-host-key-failed',
    );
  });
});

describe('R3 Batch G3 (#220): scripts/real-host-check.mjs temp dir cleanup', () => {
  it('hoists stateRoot, deletes it in cleanup(), and runs cleanup() before early exit on scratch creation failure', () => {
    const src = readFileSync(new URL('../../../scripts/real-host-check.mjs', import.meta.url), 'utf8');
    assert.match(src, /let\s+dsh,hostRow,workspace,profile,cleaned=false,control,stateRoot;/);
    assert.match(src, /if\(stateRoot\)\s+rmSync\(stateRoot,\{recursive:true,force:true\}\);/);
    assert.match(src, /create the scratch directory on the host',false,made\.stderr\);await cleanup\(\);process\.exit\(3\);/);
    assert.equal(/\bconst\s+stateRoot\s*=/.test(src), false, 'stateRoot must not be re-declared with const below cleanup()');
  });
});
