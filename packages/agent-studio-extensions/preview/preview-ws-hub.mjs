// Zero-dependency dedicated RFC 6455 binary WebSocket Hub on central dsh (/agent-studio/preview-ws, M5-D3).
// Completely isolated from /agent-studio/daemon-ws so heavy dev-server / HMR traffic never HoL-blocks N2 / I11.
import { createHash } from 'node:crypto';
import { HostState, StudioError } from '../../dsh-agent-studio/ext-sdk.mjs';
import { ByteFifo, PreviewMuxSession } from './preview-mux.mjs';

export const PREVIEW_WS_PATH = '/agent-studio/preview-ws';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024;
const PING_INTERVAL_MS = 25_000;
const CHANNEL_CONNECT_TIMEOUT_MS = 10_000;
const VALID_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xA]);

function encodeServerFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let hdr;
  if (len < 126) { hdr = Buffer.allocUnsafe(2); hdr[0] = 0x80 | opcode; hdr[1] = len; }
  else if (len < 65536) { hdr = Buffer.allocUnsafe(4); hdr[0] = 0x80 | opcode; hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.allocUnsafe(10); hdr[0] = 0x80 | opcode; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([hdr, payloadBuf]);
}

function rejectUpgrade(socket, status, reason) {
  try { socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); }
  catch (err) { void err; }
  socket.destroy();
}

export function acceptBinaryWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || key.length === 0) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay?.(true);

  const fifo = new ByteFifo();
  if (head && head.length > 0) fifo.push(Buffer.from(head));
  let fragments = [];
  let fragBytes = 0;
  let inFragment = false;
  let closed = false;
  let binaryHandler = null;
  let closeHandler = null;
  const pendingFrames = [];

  const finish = reason => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    closeHandler?.(reason);
  };

  const emitBinary = payload => {
    if (binaryHandler) binaryHandler(payload);
    else pendingFrames.push(payload);
  };

  const drain = () => {
    while (!closed && fifo.length >= 2) {
      const h2 = fifo.peek(2);
      const b0 = h2[0], b1 = h2[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if (!VALID_OPCODES.has(opcode)) { finish('protocol-error'); socket.destroy(); return; }
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      if (opcode >= 0x8 && (!fin || len > 125)) { finish('protocol-error'); socket.destroy(); return; }
      let offset = 2;
      if (len === 126) { const h4 = fifo.peek(4); if (!h4) return; len = h4.readUInt16BE(2); offset = 4; }
      else if (len === 127) {
        const h10 = fifo.peek(10); if (!h10) return;
        const big = h10.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { finish('frame-too-large'); socket.destroy(); return; }
        len = Number(big); offset = 10;
      }
      if (len > MAX_FRAME_BYTES) { finish('frame-too-large'); socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (fifo.length < offset + maskLen + len) return;

      const frame = fifo.take(offset + maskLen + len);
      const mask = masked ? frame.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(frame.subarray(offset + maskLen));
      if (mask) { for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3]; }

      if (opcode === 0x8) {
        try { socket.write(encodeServerFrame(0x8, Buffer.alloc(0))); } catch (err) { void err; }
        finish('peer-close'); socket.end(); return;
      }
      if (opcode === 0x9) {
        try { socket.write(encodeServerFrame(0xA, payload)); } catch (err) { void err; }
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (inFragment) { finish('protocol-error'); socket.destroy(); return; }
        if (fin) { emitBinary(payload); }
        else { inFragment = true; fragments = [payload]; fragBytes = payload.length; }
      } else if (opcode === 0x0) {
        if (!inFragment) { finish('protocol-error'); socket.destroy(); return; }
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) { finish('frame-too-large'); socket.destroy(); return; }
        fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments, fragBytes);
          fragments = []; fragBytes = 0; inFragment = false;
          emitBinary(full);
        }
      }
    }
  };

  socket.on('data', chunk => {
    if (closed) return;
    fifo.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    drain();
  });
  // dsh's HTTP server upgrade sockets are half-open capable (allowHalfOpen=true):
  // a peer FIN (e.g. Go daemon 60s idle reap or daemon restart) must tear the channel down immediately, not linger into EPIPE.
  socket.once('end', () => { finish('peer-end'); socket.destroy(); });
  socket.on('error', err => finish(err?.message ?? 'socket-error'));
  socket.on('close', () => finish('socket-closed'));
  const pingTimer = setInterval(() => {
    if (closed) return;
    if (socket.destroyed || socket.writableEnded || socket.readableEnded) {
      finish('socket-closed');
      socket.destroy();
      return;
    }
    try { socket.write(encodeServerFrame(0x9, Buffer.alloc(0))); } catch (err) { finish(err?.message ?? 'ping-error'); socket.destroy(); }
  }, PING_INTERVAL_MS);
  pingTimer.unref?.();

  if (fifo.length > 0) queueMicrotask(drain);

  return {
    onBinary(fn) {
      binaryHandler = fn;
      while (pendingFrames.length > 0 && !closed) fn(pendingFrames.shift());
    },
    onClose(fn) { closeHandler = fn; if (closed) fn('closed'); },
    sendBinary(payload) {
      if (closed) return;
      if (socket.destroyed || socket.writableEnded || socket.readableEnded) {
        finish('socket-closed');
        socket.destroy();
        return;
      }
      if ((socket.writableLength ?? 0) > MAX_SOCKET_BACKPRESSURE_BYTES) {
        finish('write-backpressure-overflow');
        socket.destroy();
        return;
      }
      try {
        socket.write(encodeServerFrame(0x2, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)), err => {
          if (err) { finish(err?.message ?? 'write-error'); socket.destroy(); }
        });
      } catch (err) { finish(err?.message ?? 'write-error'); socket.destroy(); }
    },
    close() {
      if (closed) return;
      try { socket.write(encodeServerFrame(0x8, Buffer.alloc(0))); } catch (err) { void err; }
      finish('local-close');
      socket.destroy();
    },
  };
}

export class PreviewWsHub {
  constructor({ store, daemonHub, logger } = {}) {
    this.store = store;
    this.daemonHub = daemonHub;
    this.logger = logger;
    this.sessions = new Map(); // host_id -> PreviewMuxSession
    this.waiters = new Map();  // host_id -> Set<{resolve, reject, timer}>
    this.opening = new Map();  // host_id -> Promise<PreviewMuxSession>
    this.disposed = false;
  }

  mount(webServer) {
    return webServer.registerUpgrade({
      path: PREVIEW_WS_PATH,
      auth: 'anonymous',
      handler: (req, socket, head) => this.#handleUpgrade(req, socket, head),
    });
  }

  getSession(hostId) {
    const s = this.sessions.get(hostId);
    return s && !s.closed ? s : null;
  }

  async ensureHostChannel(hostId, daemonClient, { signal, idleTimeoutSec = 60 } = {}) {
    if (signal?.aborted) throw new StudioError('cancelled', 'preview channel open cancelled');
    const existing = this.getSession(hostId);
    if (existing) return existing;

    let task = this.opening.get(hostId);
    if (!task) {
      task = (async () => {
        const waitPromise = this.#waitForSession(hostId);
        // Prevent unhandledRejection if previewChannelOpen fails before waitPromise.promise is awaited (P0-9).
        waitPromise.promise.catch(err => this.logger?.debug?.('preview-ws waiter cancelled: %s', err?.message ?? err));
        try {
          await daemonClient.previewChannelOpen({ idle_timeout_sec: idleTimeoutSec }, { timeoutMs: CHANNEL_CONNECT_TIMEOUT_MS });
        } catch (err) {
          waitPromise.cancel(err);
          throw err;
        }
        return waitPromise.promise;
      })().finally(() => { if (this.opening.get(hostId) === task) this.opening.delete(hostId); });
      this.opening.set(hostId, task);
    }

    if (!signal) return task;
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new StudioError('cancelled', 'preview channel open cancelled')); return; }
      const onAbort = () => reject(new StudioError('cancelled', 'preview channel open cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      task.then(
        sess => { signal.removeEventListener('abort', onAbort); resolve(sess); },
        err => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  }

  #waitForSession(hostId, signal) {
    if (signal?.aborted) {
      return { promise: Promise.reject(new StudioError('cancelled', 'preview channel open cancelled')), cancel() {} };
    }
    const existing = this.getSession(hostId);
    if (existing) return { promise: Promise.resolve(existing), cancel() {} };
    let entry;
    const promise = new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener?.('abort', onAbort);
        const set = this.waiters.get(hostId);
        if (set) { set.delete(entry); if (set.size === 0) this.waiters.delete(hostId); }
      };
      const onAbort = () => { cleanup(); reject(new StudioError('cancelled', 'preview channel open cancelled')); };
      const timer = setTimeout(() => {
        cleanup();
        reject(new StudioError('preview-unavailable', 'host daemon did not connect to /agent-studio/preview-ws in time'));
      }, CHANNEL_CONNECT_TIMEOUT_MS);
      timer.unref?.();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      entry = {
        resolve: sess => { cleanup(); resolve(sess); },
        reject: err => { cleanup(); reject(err); },
        timer,
      };
      if (!this.waiters.has(hostId)) this.waiters.set(hostId, new Set());
      this.waiters.get(hostId).add(entry);
    });
    return { promise, cancel: err => entry.reject(err) };
  }

  #handleUpgrade(req, socket, head) {
    if (this.disposed) { rejectUpgrade(socket, 503, 'Service Unavailable'); return; }
    const match = /^Bearer\s+([A-Za-z0-9._~+/-]{32,256})$/i.exec(String(req.headers.authorization ?? ''));
    const hostId = String(req.headers['x-agent-studio-host-id'] ?? '').trim();
    if (!match || !hostId || !this.daemonHub?.verifyToken(hostId, match[1])) {
      rejectUpgrade(socket, 401, 'Unauthorized'); return;
    }
    const row = this.store?.db?.prepare('SELECT host_id FROM hosts WHERE host_id=? AND state!=?').get(hostId, HostState.removed);
    if (!row) { rejectUpgrade(socket, 403, 'Forbidden'); return; }
    const transport = acceptBinaryWebSocket(req, socket, head);
    if (!transport) return;
    const sess = new PreviewMuxSession(transport);
    const prev = this.sessions.get(hostId);
    this.sessions.set(hostId, sess);
    sess.onClose(() => { if (this.sessions.get(hostId) === sess) this.sessions.delete(hostId); });
    if (prev && !prev.closed) prev.close('replaced');

    const waiters = this.waiters.get(hostId);
    if (waiters) {
      for (const w of [...waiters]) w.resolve(sess);
    }
  }

  disconnectHost(hostId) {
    const sess = this.sessions.get(hostId);
    if (sess) { this.sessions.delete(hostId); sess.close('host-disconnected'); }
    const waiters = this.waiters.get(hostId);
    if (waiters) {
      const err = new StudioError('preview-unavailable', 'host disconnected');
      for (const w of [...waiters]) w.reject(err);
    }
  }

  dispose() {
    this.disposed = true;
    for (const hostId of [...this.sessions.keys()]) this.disconnectHost(hostId);
    for (const hostId of [...this.waiters.keys()]) this.disconnectHost(hostId);
  }
}
