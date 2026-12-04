// Zero-dependency RFC 6455 Reverse WebSocket Hub on central dsh (/agent-studio/daemon-ws).
// Accepts outbound connections from static Go Host Daemons with per-host 256-bit Bearer tokens
// (stored hashed via SHA-256 in mode-0600 daemon-tokens.json), eliminating inbound SSH and NAT requirements.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostArch, HostState, now } from '../store.mjs';
import { DaemonClient } from './daemon-client.mjs';

export const DAEMON_WS_PATH = '/agent-studio/daemon-ws';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const PING_INTERVAL_MS = 20_000;

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function encodeServerFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.allocUnsafe(2);
    hdr[0] = 0x80 | opcode;
    hdr[1] = len;
  } else if (len < 65536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payloadBuf]);
}

function rejectUpgrade(socket, status, reason) {
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch (err) {
    console.warn('daemon-hub: reject write failed:', err?.message ?? err);
  }
  socket.destroy();
}

/**
 * Upgrade one raw TCP/TLS socket to RFC 6455 WebSocket and return a DaemonClient transport adapter.
 * Supports masked client frames up to 16 MiB, fragmented messages, ping/pong, and clean teardown.
 */
export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || key.length === 0) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let fragBytes = 0;
  let closed = false;
  let lineHandler = null;
  let closeHandler = null;
  const queuedLines = [];

  const finish = reason => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    closeHandler?.(reason);
  };

  const emitMessage = text => {
    for (const part of text.split('\n')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (lineHandler) lineHandler(trimmed);
      else queuedLines.push(trimmed);
    }
  };

  const drain = () => {
    while (!closed && buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          socket.destroy();
          finish('frame-too-large');
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME_BYTES) {
        socket.destroy();
        finish('frame-too-large');
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;

      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);

      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x8) {
        if (!socket.destroyed) socket.end(encodeServerFrame(0x8, Buffer.alloc(0)));
        socket.destroy();
        finish('peer-closed');
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeServerFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        fragments.push(payload);
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) {
          socket.destroy();
          finish('message-too-large');
          return;
        }
        if (fin) {
          const full = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
          fragments = [];
          fragBytes = 0;
          emitMessage(full.toString('utf8'));
        }
      }
    }
  };

  let lastSeen = Date.now();
  const pingTimer = setInterval(() => {
    if (closed || socket.destroyed) return;
    // Half-dead link (NAT dropped, host powered off): nothing, not even a pong, for 3 ping periods.
    if (Date.now() - lastSeen > PING_INTERVAL_MS * 3) { socket.destroy(); return; }
    socket.write(encodeServerFrame(0x9, Buffer.from('hb')));
  }, PING_INTERVAL_MS);
  pingTimer.unref?.();

  // dsh's HTTP server sockets are half-open capable: a peer FIN (daemon killed) must tear the link down, not linger.
  socket.once('end', () => socket.destroy());
  socket.on('data', chunk => {
    lastSeen = Date.now();
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    drain();
  });
  socket.once('close', () => finish('socket-closed'));
  socket.once('error', err => finish(err?.message ?? 'socket-error'));
  if (buf.length > 0) queueMicrotask(drain);

  return {
    sendLine(line) {
      if (closed || socket.destroyed) throw new Error('websocket closed');
      socket.write(encodeServerFrame(0x1, Buffer.from(line, 'utf8')));
    },
    onLine(fn) {
      lineHandler = fn;
      while (queuedLines.length > 0) fn(queuedLines.shift());
    },
    onClose(fn) {
      closeHandler = fn;
      if (closed) queueMicrotask(() => fn('socket-closed'));
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      try {
        if (!socket.destroyed) socket.end(encodeServerFrame(0x8, Buffer.alloc(0)));
      } catch (err) {
        console.warn('daemon-hub: close frame failed:', err?.message ?? err);
      }
      socket.destroy();
    },
  };
}

/**
 * Central Reverse WebSocket Hub managing per-host hashed Bearer tokens and live outbound Go Host Daemon sessions.
 */
export class DaemonHub {
  constructor({ root, store, daemons, logger, onHostOnline = async () => {}, onHostOffline = () => {} }) {
    this.tokenFile = join(root, 'daemon-tokens.json');
    this.store = store;
    this.daemons = daemons;
    this.logger = logger;
    this.onHostOnline = onHostOnline;
    this.onHostOffline = onHostOffline;
    this.tokenHashes = this.#loadTokens();
    this.live = new Map();
  }

  #loadTokens() {
    if (!existsSync(this.tokenFile)) return new Map();
    try {
      const parsed = JSON.parse(readFileSync(this.tokenFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return new Map(Object.entries(parsed).filter(([, v]) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)));
      }
    } catch (err) {
      this.logger?.warn?.('agent-studio: failed reading daemon-tokens.json: %s', err?.message ?? String(err));
    }
    return new Map();
  }

  #saveTokens() {
    const tmp = `${this.tokenFile}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.tokenHashes), null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.tokenFile);
  }

  /** Mint and persist a hashed 256-bit persistent Bearer token for a host; returns the plaintext token once. */
  issueHostToken(host_id) {
    const token = randomBytes(32).toString('hex');
    this.tokenHashes.set(host_id, sha256Hex(token));
    this.#saveTokens();
    return token;
  }

  verifyToken(host_id, rawToken) {
    if (typeof host_id !== 'string' || typeof rawToken !== 'string' || rawToken.length < 32) return false;
    const expected = this.tokenHashes.get(host_id);
    if (!expected) return false;
    return safeEqualHex(expected, sha256Hex(rawToken));
  }

  revokeHostToken(host_id) {
    if (this.tokenHashes.delete(host_id)) this.#saveTokens();
    const cur = this.live.get(host_id);
    if (cur) {
      this.live.delete(host_id);
      cur.close();
    }
  }

  isOnline(host_id) {
    const client = this.live.get(host_id);
    return Boolean(client && !client.closed);
  }

  /** Register `/agent-studio/daemon-ws` on dsh's official `webServer.registerUpgrade` API (N4). */
  mount(webServer) {
    return webServer.registerUpgrade({
      path: DAEMON_WS_PATH,
      handler: (req, socket, head) => this.#handleUpgrade(req, socket, head),
    });
  }

  #handleUpgrade(req, socket, head) {
    const auth = String(req.headers.authorization ?? '');
    const match = /^Bearer\s+([A-Za-z0-9._~+/-]{32,256})$/i.exec(auth);
    const host_id = String(req.headers['x-agent-studio-host-id'] ?? '').trim();
    if (!match || !host_id || !this.verifyToken(host_id, match[1])) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    const row = this.store.db.prepare('SELECT host_id,state,arch,daemon_sha256 FROM hosts WHERE host_id=? AND state!=?')
      .get(host_id, HostState.removed);
    if (!row) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const transport = acceptWebSocket(req, socket, head);
    if (!transport) return;
    const client = DaemonClient.fromTransport(transport);

    const prev = this.live.get(host_id);
    this.live.set(host_id, client);
    this.daemons.registerClient(host_id, client);
    if (prev && prev !== client) prev.close();

    const hdrArch = String(req.headers['x-agent-studio-arch'] ?? '').trim();
    const hdrSha = String(req.headers['x-agent-studio-daemon-sha'] ?? '').trim();

    client.onClose(() => {
      if (this.live.get(host_id) === client) {
        this.live.delete(host_id);
        this.onHostOffline(host_id, client);
      }
    });

    void this.#initializeHost(host_id, row, client, hdrArch, hdrSha);
  }

  async #initializeHost(host_id, row, client, hdrArch, hdrSha) {
    try {
      const info = await client.info({ timeoutMs: 15_000 });
      const arch = Object.values(HostArch).includes(info.arch)
        ? info.arch
        : (Object.values(HostArch).includes(hdrArch) ? hdrArch : row.arch);
      const sha = /^[a-f0-9]{64}$/.test(hdrSha) ? hdrSha : row.daemon_sha256;
      this.store.db.prepare(
        'UPDATE hosts SET arch=?,daemon_sha256=?,docker_ready=?,managed_config_dir=?,updated_at=? WHERE host_id=?',
      ).run(
        arch ?? null,
        sha ?? null,
        info.docker?.available ? 1 : 0,
        info.managed_config_dir ?? null,
        now(),
        host_id,
      );
      this.logger?.info?.('agent-studio: host %s online via Reverse WebSocket (%s, docker=%s)', host_id, arch ?? 'unknown', Boolean(info.docker?.available));
      await this.onHostOnline(host_id, client);
    } catch (err) {
      this.logger?.warn?.('agent-studio: host %s Reverse WebSocket init failed: %s', host_id, err?.message ?? String(err));
    }
  }

  dispose() {
    for (const client of this.live.values()) client.close();
    this.live.clear();
  }
}
