// Zero-dependency RFC 6455 Reverse WebSocket Hub on central dsh (/agent-studio/daemon-ws).
// Accepts outbound connections from static Go Host Daemons with per-host 256-bit Bearer tokens
// (stored hashed via SHA-256 in mode-0600 daemon-tokens.json), eliminating inbound SSH and NAT requirements.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostArch, HostState, now } from '../store.mjs';
import { mergeDaemonTools, recordIdentityMismatchOnce } from '../providers/host-view.mjs';
import { DaemonClient } from './daemon-client.mjs';

export const DAEMON_WS_PATH = '/agent-studio/daemon-ws';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_PER_HOST = 2;
const MAX_FRAGMENTS = 1024;
const PING_INTERVAL_MS = 20_000;
const VALID_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xA]);

const sha256Hex = value => createHash('sha256').update(String(value), 'utf8').digest('hex');
const safeEqualHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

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
  catch (err) { console.warn('daemon-hub: reject write failed:', err?.message ?? err); }
  socket.destroy();
}

/** O(N) chunked byte accumulator avoiding quadratic Buffer.concat copies on multi-megabyte WS frames. */
class ByteQueue {
  constructor(initial) {
    this.chunks = initial && initial.length > 0 ? [Buffer.from(initial)] : [];
    this.length = this.chunks.reduce((n, b) => n + b.length, 0);
  }
  push(chunk) { if (!chunk || chunk.length === 0) return; this.chunks.push(chunk); this.length += chunk.length; }
  peekHeader(n) {
    if (this.length < n) return null;
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    const flat = Buffer.concat(this.chunks, this.length); this.chunks = [flat]; return flat.subarray(0, n);
  }
  consume(n) {
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) {
      const first = this.chunks[0], out = Buffer.from(first.subarray(0, n));
      this.chunks = first.length > n ? [first.subarray(n)] : []; this.length -= n; return out;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0], take = Math.min(head.length, n - copied);
      head.copy(out, copied, 0, take); copied += take;
      if (take === head.length) this.chunks.shift(); else this.chunks[0] = head.subarray(take);
    }
    this.length -= n; return out;
  }
}

/** Upgrade one raw TCP/TLS socket to RFC 6455 WebSocket and return a DaemonClient transport adapter. */
export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || key.length === 0) { rejectUpgrade(socket, 400, 'Bad Request'); return null; }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

  const queue = new ByteQueue(head);
  let fragments = [], fragBytes = 0, inFragment = false, closed = false, lineHandler = null, closeHandler = null;
  const queuedLines = [];

  const finish = reason => {
    if (closed) return;
    closed = true; clearInterval(pingTimer);
    if (!socket.destroyed) socket.destroy();
    closeHandler?.(reason);
  };
  const safeWrite = (buf, label) => {
    if (closed || socket.destroyed || socket.writableEnded) return false;
    if ((socket.writableLength ?? 0) > MAX_SOCKET_BACKPRESSURE_BYTES) {
      finish('write-backpressure-overflow');
      return false;
    }
    try { socket.write(buf); return true; }
    catch (err) { console.warn(`daemon-hub: ${label} failed:`, err?.message ?? err); finish(`${label}-error`); return false; }
  };
  const emitMessage = text => {
    for (const part of text.split('\n')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (lineHandler) lineHandler(trimmed); else queuedLines.push(trimmed);
    }
  };
  const drain = () => {
    while (!closed && queue.length >= 2) {
      const h2 = queue.peekHeader(2), b0 = h2[0], b1 = h2[1], fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f;
      if (!VALID_OPCODES.has(opcode)) { finish('protocol-error'); socket.destroy(); return; }
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, offset = 2;
      if (opcode >= 0x8 && (!fin || len > 125)) { finish('protocol-error'); socket.destroy(); return; }
      if (len === 126) { const h4 = queue.peekHeader(4); if (!h4) return; len = h4.readUInt16BE(2); offset = 4; }
      else if (len === 127) {
        const h10 = queue.peekHeader(10); if (!h10) return;
        const big = h10.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { finish('frame-too-large'); socket.destroy(); return; }
        len = Number(big); offset = 10;
      }
      if (len > MAX_FRAME_BYTES) { finish('frame-too-large'); socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (queue.length < offset + maskLen + len) return;
      const frame = queue.consume(offset + maskLen + len);
      const mask = masked ? frame.subarray(offset, offset + 4) : null;
      const payload = frame.subarray(offset + maskLen);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (opcode === 0x8) {
        if (!socket.destroyed && !socket.writableEnded) { try { socket.end(encodeServerFrame(0x8, Buffer.alloc(0))); } catch (err) { console.warn('daemon-hub: peer close ack failed:', err?.message ?? err); } }
        finish('peer-closed'); return;
      }
      if (opcode === 0x9) { safeWrite(encodeServerFrame(0xA, payload), 'pong'); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x0 ? !inFragment : inFragment) { finish('protocol-error'); socket.destroy(); return; }
      if (fragments.length >= MAX_FRAGMENTS) { finish('too-many-fragments'); socket.destroy(); return; }
      fragments.push(payload); fragBytes += payload.length;
      if (fragBytes > MAX_FRAME_BYTES) { finish('message-too-large'); socket.destroy(); return; }
      if (fin) {
        const full = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, fragBytes);
        fragments = []; fragBytes = 0; inFragment = false; emitMessage(full.toString('utf8'));
      } else { inFragment = true; }
    }
  };
  let lastSeen = Date.now();
  const pingTimer = setInterval(() => {
    if (closed || socket.destroyed) return;
    if (Date.now() - lastSeen > PING_INTERVAL_MS * 3) { finish('ping-timeout'); return; }
    safeWrite(encodeServerFrame(0x9, Buffer.from('hb')), 'ping');
  }, PING_INTERVAL_MS);
  pingTimer.unref?.();
  socket.once('end', () => finish('peer-end'));
  socket.on('data', chunk => { lastSeen = Date.now(); queue.push(chunk); drain(); });
  socket.once('close', () => finish('socket-closed'));
  socket.on('error', err => finish(err?.message ?? 'socket-error'));
  if (queue.length > 0) queueMicrotask(drain);
  return {
    sendLine(line) {
      if (closed || socket.destroyed || socket.writableEnded) throw new Error('websocket closed');
      if ((socket.writableLength ?? 0) > MAX_SOCKET_BACKPRESSURE_BYTES) {
        finish('write-backpressure-overflow');
        throw new Error('websocket write backpressure overflow');
      }
      try { socket.write(encodeServerFrame(0x1, Buffer.from(line, 'utf8'))); }
      catch (err) { finish(err?.message ?? 'write-error'); throw err; }
    },
    onLine(fn) { lineHandler = fn; while (queuedLines.length > 0) fn(queuedLines.shift()); },
    onClose(fn) { closeHandler = fn; if (closed) queueMicrotask(() => fn('socket-closed')); },
    close() {
      if (closed) return;
      closed = true; clearInterval(pingTimer);
      try { if (!socket.destroyed) socket.end(encodeServerFrame(0x8, Buffer.alloc(0))); } catch (err) { console.warn('daemon-hub: close frame failed:', err?.message ?? err); }
      socket.destroy();
    },
  };
}

/**
 * Central Reverse WebSocket Hub managing per-host hashed Bearer tokens and live outbound Go Host Daemon sessions.
 */
export class DaemonHub {
  constructor({ root, store, daemons, logger, onHostOnline = async () => {}, onHostOffline = () => {}, onIdentityMismatch = async () => {} }) {
    this.tokenFile = join(root, 'daemon-tokens.json');
    this.store = store; this.daemons = daemons; this.logger = logger;
    this.onHostOnline = onHostOnline; this.onHostOffline = onHostOffline; this.onIdentityMismatch = onIdentityMismatch;
    this.tokenHashes = this.#loadTokens();
    this.live = new Map();
    this.pending = new Map();
    this.lastMismatchId = new Map();
  }

  #loadTokens() {
    const jsonMap = new Map();
    if (existsSync(this.tokenFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.tokenFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) jsonMap.set(k, v);
        }
      } catch (err) { this.logger?.warn?.('agent-studio: failed reading daemon-tokens.json: %s', err?.message ?? String(err)); }
    }
    if (!this.store?.db) return jsonMap;
    // 4-state authoritative SQLite load (#4817595153, #4817645089, #4817705860):
    // unreadable DB -> fail-closed empty map; per-row corrupt tools_json / invalid daemon_token_hash -> reject that host only;
    // explicit null -> revoked; valid 64-hex -> authoritative hash; valid tools object omitting key -> legacy jsonMap fallback.
    let rows;
    try { rows = this.store.db.prepare('SELECT host_id, tools_json FROM hosts WHERE state!=?').all(HostState.removed); }
    catch (err) { this.logger?.warn?.('agent-studio: failed querying authoritative host tokens (fail-closed): %s', err?.message ?? String(err)); return new Map(); }
    const map = new Map();
    for (const row of rows) {
      let tools;
      try { tools = JSON.parse(row.tools_json ?? '{}'); }
      catch (err) { this.logger?.warn?.('agent-studio: ignoring host %s with corrupt tools_json: %s', row.host_id, err?.message ?? String(err)); continue; }
      if (!tools || typeof tools !== 'object' || Array.isArray(tools)) continue;
      if (Object.hasOwn(tools, 'daemon_token_hash')) {
        if (typeof tools.daemon_token_hash === 'string' && /^[a-f0-9]{64}$/.test(tools.daemon_token_hash)) map.set(row.host_id, tools.daemon_token_hash);
        else if (tools.daemon_token_hash !== null) this.logger?.warn?.('agent-studio: ignoring host %s with invalid daemon_token_hash', row.host_id);
        continue;
      }
      if (jsonMap.has(row.host_id)) map.set(row.host_id, jsonMap.get(row.host_id));
    }
    return map;
  }

  /** Synchronously persist daemon_token_hash (or null when revoked) in authoritative SQLite; throws on DB failure (#4817645089). */
  #syncStoreTokenHash(host_id, hash) {
    if (!this.store?.db) return undefined;
    const row = this.store.db.prepare('SELECT tools_json FROM hosts WHERE host_id=? AND state!=?').get(host_id, HostState.removed);
    if (!row) return undefined;
    const tools = JSON.parse(row.tools_json ?? '{}') ?? {};
    tools.daemon_token_hash = hash ?? null;
    this.store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(JSON.stringify(tools), host_id);
    return row.tools_json;
  }

  #saveTokens() {
    const tmp = `${this.tokenFile}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.tokenHashes), null, 2), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.tokenFile);
    } catch (err) {
      try { unlinkSync(tmp); } catch (cleanErr) { void cleanErr; }
      throw err;
    }
  }

  /** Pre-flight stage a host token without mutating daemon-tokens.json or this.tokenHashes until SQLite commits (#4817595153). */
  stageHostToken(host_id) {
    if (existsSync(this.tokenFile) && lstatSync(this.tokenFile).isDirectory()) throw new Error(`token path is a directory: ${this.tokenFile}`);
    const token = randomBytes(32).toString('hex');
    const hash = sha256Hex(token);
    const probe = `${this.tokenFile}.stage.${process.pid}.${randomBytes(4).toString('hex')}`;
    writeFileSync(probe, '', { mode: 0o600 });
    try { chmodSync(probe, 0o600); } catch (err) { try { unlinkSync(probe); } catch (e) { void e; } throw err; }
    let done = false;
    const cleanProbe = () => { try { unlinkSync(probe); } catch (e) { void e; } };
    return {
      token, hash,
      commit: () => {
        if (done) return;
        done = true; cleanProbe();
        this.tokenHashes.set(host_id, hash);
        try { this.#saveTokens(); } catch (err) { this.logger?.warn?.('daemon-hub: post-commit token file sync failed: %s', err?.message ?? err); }
        this.#disconnectHost(host_id);
      },
      rollback: () => { if (done) return; done = true; cleanProbe(); },
    };
  }

  issueHostToken(host_id) {
    const staged = this.stageHostToken(host_id);
    try { this.#syncStoreTokenHash(host_id, staged.hash); }
    catch (err) { staged.rollback(); throw err; }
    staged.commit();
    return staged.token;
  }

  verifyToken(host_id, rawToken) {
    if (typeof host_id !== 'string' || typeof rawToken !== 'string' || rawToken.length < 32) return false;
    const expected = this.tokenHashes.get(host_id);
    return Boolean(expected && safeEqualHex(expected, sha256Hex(rawToken)));
  }

  revokeHostToken(host_id) {
    const prevStoreTools = this.#syncStoreTokenHash(host_id, null);
    if (this.tokenHashes.has(host_id)) {
      const prevHash = this.tokenHashes.get(host_id);
      this.tokenHashes.delete(host_id);
      try { this.#saveTokens(); } catch (err) {
        this.tokenHashes.set(host_id, prevHash);
        if (prevStoreTools !== undefined) {
          try { this.store.db.prepare('UPDATE hosts SET tools_json=? WHERE host_id=?').run(prevStoreTools, host_id); }
          catch (rbErr) { this.logger?.warn?.('daemon-hub: revoke store rollback failed: %s', rbErr?.message ?? String(rbErr)); }
        }
        throw err;
      }
    }
    this.lastMismatchId.delete(host_id);
    this.#disconnectHost(host_id);
  }

  #disconnectHost(host_id) {
    const pend = this.pending.get(host_id);
    if (pend) { for (const c of [...pend]) c.close(); this.pending.delete(host_id); }
    const cur = this.live.get(host_id);
    if (cur) this.live.delete(host_id);
    this.daemons?.disconnectHost?.(host_id);
    cur?.close();
  }

  isOnline(host_id) { const c = this.live.get(host_id); return Boolean(c && !c.closed); }

  /** Register `/agent-studio/daemon-ws` on dsh's official `webServer.registerUpgrade` API (N4). */
  mount(webServer) { return webServer.registerUpgrade({ path: DAEMON_WS_PATH, auth: 'anonymous', handler: (req, socket, head) => this.#handleUpgrade(req, socket, head) }); }

  #trackPending(host_id, client) {
    let set = this.pending.get(host_id);
    if (!set) { set = new Set(); this.pending.set(host_id, set); }
    while (set.size >= MAX_PENDING_PER_HOST) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
      oldest.close();
    }
    set.add(client);
    return () => {
      const cur = this.pending.get(host_id);
      if (!cur) return;
      cur.delete(client);
      if (cur.size === 0) this.pending.delete(host_id);
    };
  }

  #handleUpgrade(req, socket, head) {
    const match = /^Bearer\s+([A-Za-z0-9._~+/-]{32,256})$/i.exec(String(req.headers.authorization ?? ''));
    const host_id = String(req.headers['x-agent-studio-host-id'] ?? '').trim();
    if (!match || !host_id || !this.verifyToken(host_id, match[1])) { rejectUpgrade(socket, 401, 'Unauthorized'); return; }
    const row = this.store.db.prepare('SELECT host_id,principal_id,state,generation,identity,arch,daemon_sha256,tools_json FROM hosts WHERE host_id=? AND state!=?')
      .get(host_id, HostState.removed);
    if (!row) { rejectUpgrade(socket, 403, 'Forbidden'); return; }
    const transport = acceptWebSocket(req, socket, head);
    if (!transport) return;
    const client = DaemonClient.fromTransport(transport);
    const untrack = this.#trackPending(host_id, client);
    client.onClose(() => untrack());
    const authHash = sha256Hex(match[1]);
    const hdrArch = String(req.headers['x-agent-studio-arch'] ?? '').trim();
    const hdrSha = String(req.headers['x-agent-studio-daemon-sha'] ?? '').trim();
    void this.#initializeHost(host_id, client, hdrArch, hdrSha, untrack, authHash);
  }

  async #initializeHost(host_id, client, hdrArch, hdrSha, untrack, authHash) {
    try {
      const info = await client.info({ timeoutMs: 15_000 });
      const liveId = typeof info?.identity === 'string' && /^[a-f0-9]{64}$/.test(info.identity) ? info.identity : null;
      if (!liveId) {
        this.logger?.warn?.('agent-studio: rejecting host %s Reverse WS due to missing/invalid identity (I4)', host_id);
        untrack(); client.close(); return;
      }
      const row = this.store.db.prepare('SELECT host_id,principal_id,state,generation,identity,arch,daemon_sha256,tools_json FROM hosts WHERE host_id=? AND state!=?')
        .get(host_id, HostState.removed);
      const tokenValid = () => { const cur = this.tokenHashes.get(host_id); return Boolean(cur && safeEqualHex(cur, authHash)); };
      if (!row || client.closed || !tokenValid()) { untrack(); client.close(); return; }
      // I4 / #37 / #172: verify identity BEFORE promoting to live/registerClient or closing existing verified connection.
      // Repeated Reverse-WS reconnects during an active mismatch episode still fail closed but never re-bump generation or spam audits.
      if (row.identity && liveId !== row.identity) {
        untrack(); client.close();
        this.logger?.warn?.('agent-studio: rejecting host %s Reverse WS due to identity mismatch (I4)', host_id);
        if (this.isOnline(host_id)) {
          this.store.audit(row.principal_id, 'host.identity', host_id, 'mismatch', { expected: row.identity.slice(0, 12), found: liveId.slice(0, 12), transport: 'daemon' });
          return;
        }
        const auditRepeated = this.lastMismatchId.get(host_id) !== liveId;
        const { nextGen, repeated } = recordIdentityMismatchOnce(this.store, {
          host_id, principal_id: row.principal_id, expected: row.identity, found: liveId, transport: 'daemon', auditRepeated,
        });
        this.lastMismatchId.set(host_id, liveId);
        if (!repeated && nextGen !== null) await this.onIdentityMismatch(host_id, nextGen);
        return;
      }
      this.lastMismatchId.delete(host_id);
      const arch = Object.values(HostArch).includes(info.arch) ? info.arch : (Object.values(HostArch).includes(hdrArch) ? hdrArch : row.arch);
      const infoSha = typeof info?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(info.sha256) ? info.sha256 : null;
      const sha = /^[a-f0-9]{64}$/.test(hdrSha) ? hdrSha : (infoSha ?? row.daemon_sha256);
      const mergedTools = mergeDaemonTools(row.tools_json, info.tools, info.docker?.rootless === true);
      // K4 (B3/#37/#60): never write hosts.state or wipe unrelated error_code; clear ONLY host-identity-changed once liveId === row.identity.
      this.store.db.prepare(
        "UPDATE hosts SET identity=COALESCE(identity,?),arch=?,daemon_sha256=?,docker_ready=?,managed_config_dir=?,hostname=COALESCE(?,hostname),tools_json=?,error_code=CASE WHEN error_code='host-identity-changed' THEN NULL ELSE error_code END,updated_at=? WHERE host_id=?",
      ).run(liveId, arch ?? null, sha ?? null, info.docker?.available ? 1 : 0, info.managed_config_dir ?? null,
        typeof info.hostname === 'string' && info.hostname ? info.hostname.slice(0, 255) : null, JSON.stringify(mergedTools), now(), host_id);
      untrack();
      if (client.closed || !tokenValid()) { client.close(); return; }
      client._verifiedIdentity = liveId;
      const prev = this.live.get(host_id);
      this.live.set(host_id, client);
      this.daemons.registerClient(host_id, client);
      if (prev && prev !== client) prev.close();
      client.onClose(() => {
        if (this.live.get(host_id) === client) {
          this.live.delete(host_id);
          if (this.daemons.clients?.get(host_id) === client) this.daemons.clients.delete(host_id);
          this.onHostOffline(host_id, client);
        }
      });
      this.logger?.info?.('agent-studio: host %s online via Reverse WebSocket (%s, docker=%s)', host_id, arch ?? 'unknown', Boolean(info.docker?.available));
      try { await this.onHostOnline(host_id, client); }
      catch (err) { this.logger?.warn?.('agent-studio: host %s onHostOnline callback failed: %s', host_id, err?.message ?? String(err)); }
    } catch (err) {
      untrack();
      client.close();
      this.logger?.warn?.('agent-studio: host %s Reverse WebSocket init failed: %s', host_id, err?.message ?? String(err));
    }
  }

  dispose() {
    for (const set of this.pending.values()) for (const client of set) client.close();
    this.pending.clear();
    for (const client of this.live.values()) client.close();
    this.live.clear();
    this.lastMismatchId.clear();
  }
}
