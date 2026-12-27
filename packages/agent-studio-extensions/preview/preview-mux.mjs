// Zero-dependency Node.js binary stream multiplexer matching Go daemon/internal/preview/{mux,stream}.go (M5-D1/D3).
// Wire format: fixed 9-byte big-endian header [type:1][stream_id:4][len:4] + payload (max 64 KiB).
import { Duplex } from 'node:stream';
import { StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';

export const FRAME_OPEN = 1;
export const FRAME_OPEN_OK = 2;
export const FRAME_OPEN_ERR = 3;
export const FRAME_DATA = 4;
export const FRAME_WINDOW_UPDATE = 5;
export const FRAME_HALF_CLOSE = 6;
export const FRAME_RESET = 7;
export const FRAME_PING = 8;
export const FRAME_PONG = 9;

const HEADER_SIZE = 9;
export const MAX_FRAME_PAYLOAD = 64 * 1024;
export const INITIAL_WINDOW = 256 * 1024;
const WINDOW_UPDATE_THRESHOLD = 64 * 1024;
const DEFAULT_MAX_STREAMS = 64;
const DEFAULT_OPEN_TIMEOUT_MS = 10_000;

export class ByteFifo {
  constructor() { this.chunks = []; this.length = 0; }
  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }
  peek(n) {
    if (this.length < n) return null;
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    const flat = Buffer.concat(this.chunks, this.length);
    this.chunks = [flat];
    return flat.subarray(0, n);
  }
  take(n) {
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) {
      const head = this.chunks[0];
      const out = Buffer.from(head.subarray(0, n));
      this.chunks = head.length > n ? [head.subarray(n)] : [];
      this.length -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const head = this.chunks[0];
      const take = Math.min(head.length, n - off);
      head.copy(out, off, 0, take);
      off += take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.length -= n;
    return out;
  }
}

class PreviewMuxStream extends Duplex {
  constructor(session, id) {
    super({ highWaterMark: INITIAL_WINDOW });
    this.session = session;
    this.streamId = id;
    this.sendWindow = INITIAL_WINDOW;
    this.recvConsumed = 0;
    this.deferredCredit = 0;
    this.remoteEOF = false;
    this.localWriteEOF = false;
    this.muxClosed = false;
    this.pendingWrite = null;
  }

  #sendWindowCredit(force = false) {
    if (this.muxClosed || this.destroyed || this.session.closed) return;
    if (this.recvConsumed <= 0) return;
    if (!force && this.recvConsumed < WINDOW_UPDATE_THRESHOLD) return;
    const credit = this.recvConsumed;
    this.recvConsumed = 0;
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(credit, 0);
    this.session._writeFrame(FRAME_WINDOW_UPDATE, this.streamId, b);
  }

  _read() {
    // True backpressure (DistSys-P0-12): window credits are accounted in pushIncoming/read on actual byte consumption.
  }

  read(n) {
    const chunk = super.read(n);
    if (chunk && chunk.length > 0 && this.deferredCredit > 0 && !this.muxClosed && !this.destroyed) {
      const release = Math.min(this.deferredCredit, chunk.length);
      this.deferredCredit -= release;
      this.recvConsumed += release;
      this.#sendWindowCredit(false);
    }
    return chunk;
  }

  // Node http.ClientRequest socket compatibility shims (used with agent: false).
  setTimeout(_ms, _cb) { return this; }
  setNoDelay(_noDelay) { return this; }
  setKeepAlive(_enable, _delay) { return this; }
  ref() { return this; }
  unref() { return this; }

  pushIncoming(chunk) {
    if (this.muxClosed || this.destroyed) return;
    const before = this.readableLength;
    this.push(chunk);
    const bufferedDelta = Math.max(0, this.readableLength - before);
    const deliveredNow = Math.max(0, chunk.length - bufferedDelta);
    if (bufferedDelta > 0) this.deferredCredit += bufferedDelta;
    if (deliveredNow > 0) {
      this.recvConsumed += deliveredNow;
      this.#sendWindowCredit(false);
    }
  }

  markRemoteEOF() {
    if (this.remoteEOF) return;
    this.remoteEOF = true;
    this.push(null);
    if (this.localWriteEOF) this.session._dropStream(this.streamId);
  }

  addSendWindow(delta) {
    this.sendWindow += delta;
    this.#flushPendingWrite();
  }

  _write(chunk, _enc, cb) {
    if (this.muxClosed || this.localWriteEOF || this.session.closed) {
      cb(new Error('preview stream closed'));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.pendingWrite = { buf, offset: 0, cb };
    this.#flushPendingWrite();
  }

  #flushPendingWrite() {
    const pw = this.pendingWrite;
    if (!pw) return;
    while (pw.offset < pw.buf.length && this.sendWindow > 0) {
      if (this.muxClosed || this.session.closed) {
        this.pendingWrite = null;
        pw.cb(new Error('preview stream closed'));
        return;
      }
      const take = Math.min(pw.buf.length - pw.offset, MAX_FRAME_PAYLOAD, this.sendWindow);
      const slice = pw.buf.subarray(pw.offset, pw.offset + take);
      this.sendWindow -= take;
      pw.offset += take;
      this.session._writeFrame(FRAME_DATA, this.streamId, slice);
    }
    if (pw.offset >= pw.buf.length) {
      this.pendingWrite = null;
      pw.cb();
    }
  }

  _final(cb) {
    if (!this.localWriteEOF && !this.muxClosed && !this.session.closed) {
      this.localWriteEOF = true;
      this.session._writeFrame(FRAME_HALF_CLOSE, this.streamId, Buffer.alloc(0));
      if (this.remoteEOF) this.session._dropStream(this.streamId);
    }
    cb();
  }

  _destroy(err, cb) {
    const clean = this.remoteEOF && this.localWriteEOF;
    const wasClosed = this.muxClosed;
    this.muxClosed = true;
    if (this.pendingWrite) {
      const pw = this.pendingWrite;
      this.pendingWrite = null;
      pw.cb(err ?? new Error('preview stream destroyed'));
    }
    this.session._dropStream(this.streamId);
    if (!wasClosed && !clean && !this.session.closed) {
      this.session._writeFrame(FRAME_RESET, this.streamId, Buffer.alloc(0));
    }
    cb(err);
  }

  forceReset(err) {
    this.muxClosed = true;
    if (this.pendingWrite) {
      const pw = this.pendingWrite;
      this.pendingWrite = null;
      pw.cb(err ?? new Error('preview stream closed'));
    }
    if (!this.destroyed) {
      if (err && this.listenerCount('error') > 0) this.destroy(err);
      else this.destroy();
    }
  }
}

export class PreviewMuxSession {
  constructor(transport, { maxStreams = DEFAULT_MAX_STREAMS } = {}) {
    this.transport = transport;
    this.maxStreams = maxStreams;
    this.nextId = 1; // Central is client/initiator -> odd stream IDs
    this.streams = new Map();
    this.opening = new Map();
    this.fifo = new ByteFifo();
    this.closed = false;
    this.closeListeners = new Set();

    transport.onBinary(buf => this.#onBytes(buf));
    transport.onClose(reason => this.close(reason));
  }

  get activeStreams() { return this.streams.size; }
  onClose(fn) {
    if (this.closed) { fn('closed'); return () => {}; }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  _writeFrame(type, streamId, payload) {
    if (this.closed) return;
    const body = payload ?? Buffer.alloc(0);
    const frame = Buffer.allocUnsafe(HEADER_SIZE + body.length);
    frame[0] = type;
    frame.writeUInt32BE(streamId >>> 0, 1);
    frame.writeUInt32BE(body.length >>> 0, 5);
    if (body.length > 0) body.copy(frame, HEADER_SIZE);
    this.transport.sendBinary(frame);
  }

  _dropStream(id) { this.streams.delete(id); }

  openStream(meta, { signal, timeoutMs = DEFAULT_OPEN_TIMEOUT_MS } = {}) {
    if (this.closed) return Promise.reject(new StudioError('preview-unavailable', 'preview channel is closed'));
    if (this.streams.size >= this.maxStreams) {
      return Promise.reject(new StudioError('preview-quota-exceeded', 'preview channel stream quota reached'));
    }
    const id = this.nextId;
    this.nextId = (this.nextId + 2) >>> 0;
    if (this.nextId === 0) this.nextId = 1;
    const stream = new PreviewMuxStream(this, id);
    this.streams.set(id, stream);
    const payload = Buffer.from(JSON.stringify(meta), 'utf8');

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        this.opening.delete(id);
      };
      const fail = err => {
        cleanup();
        this.streams.delete(id);
        stream.forceReset(null); // Error is delivered to caller via reject(err); never emit unhandled Duplex 'error'.
        reject(err);
      };
      const onAbort = () => {
        this._writeFrame(FRAME_RESET, id, Buffer.from('aborted'));
        fail(new StudioError('cancelled', 'preview open cancelled'));
      };
      const timer = setTimeout(() => {
        this._writeFrame(FRAME_RESET, id, Buffer.from('open-timeout'));
        fail(new StudioError('preview-unavailable', 'timed out opening preview stream'));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener?.('abort', onAbort, { once: true });

      this.opening.set(id, {
        resolve: () => { cleanup(); resolve(stream); },
        reject: err => fail(err),
      });
      this._writeFrame(FRAME_OPEN, id, payload);
    });
  }

  #onBytes(buf) {
    if (this.closed) return;
    this.fifo.push(buf);
    while (!this.closed && this.fifo.length >= HEADER_SIZE) {
      const hdr = this.fifo.peek(HEADER_SIZE);
      const type = hdr[0];
      const streamId = hdr.readUInt32BE(1);
      const len = hdr.readUInt32BE(5);
      if (len > MAX_FRAME_PAYLOAD) { this.close('mux-frame-too-large'); return; }
      if (this.fifo.length < HEADER_SIZE + len) return;
      const full = this.fifo.take(HEADER_SIZE + len);
      const payload = full.subarray(HEADER_SIZE);
      this.#handleFrame(type, streamId, payload);
    }
  }

  #handleFrame(type, id, payload) {
    if (type === FRAME_PING) { this._writeFrame(FRAME_PONG, 0, payload); return; }
    if (type === FRAME_PONG) return;
    if (type === FRAME_OPEN_OK) { this.opening.get(id)?.resolve(); return; }
    if (type === FRAME_OPEN_ERR) {
      const code = payload.toString('utf8').trim() || 'preview-open-failed';
      this.opening.get(id)?.reject(new StudioError(code, `preview target rejected stream: ${code}`));
      return;
    }
    const stream = this.streams.get(id);
    if (!stream) return;
    if (type === FRAME_DATA) stream.pushIncoming(payload);
    else if (type === FRAME_WINDOW_UPDATE && payload.length === 4) stream.addSendWindow(payload.readUInt32BE(0));
    else if (type === FRAME_HALF_CLOSE) stream.markRemoteEOF();
    else if (type === FRAME_RESET) {
      this.streams.delete(id);
      const reason = payload.toString('utf8').trim() || 'stream reset';
      stream.forceReset(new Error(reason));
    }
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    const err = new StudioError('preview-unavailable', `preview channel closed: ${reason}`);
    for (const pending of this.opening.values()) pending.reject(err);
    this.opening.clear();
    for (const stream of this.streams.values()) stream.forceReset(err);
    this.streams.clear();
    try { this.transport.close(); } catch (e) { void e; }
    for (const fn of this.closeListeners) { try { fn(reason); } catch (e) { void e; } }
    this.closeListeners.clear();
  }
}
