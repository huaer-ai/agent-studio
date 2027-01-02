// Zero-dependency RFC 6455 Full-Duplex WebSocket route for interactive Workspace PTY terminals (UX-P1-4).
// Eliminates per-keystroke HTTP POST round-trips while reusing WorkspaceTerminalManager's strict owner/origin/principal checks.
import { createHash } from 'node:crypto';
import { sharedTerminalManager } from './workspace-terminal.mjs';

export const TERMINAL_WS_PATH = '/agent-studio-terminal/ws';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_CONTROL_BYTES = 125;
const MAX_PENDING_MSGS = 64;
const MAX_SOCKET_BACKLOG = 512 * 1024;
const HEARTBEAT_MS = 20_000;

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeClosePayload(code = 1000, reason = '') {
  const rBuf = Buffer.from(String(reason).slice(0, 120), 'utf8');
  const out = Buffer.allocUnsafe(2 + rBuf.length);
  out.writeUInt16BE(code, 0);
  rBuf.copy(out, 2);
  return out;
}

function rejectUpgrade(socket, status, reason) {
  socket?.on?.('error', () => {});
  if (!socket.destroyed) {
    try { socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\n\r\n`); } catch { /* ignore */ }
    socket.destroy();
  }
}

function httpReason(status) {
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status === 404) return 'Not Found';
  if (status === 429) return 'Too Many Requests';
  return 'Bad Request';
}

export function handleTerminalUpgrade(req, socket, head, { admit, manager = sharedTerminalManager } = {}) {
  const wsKey = String(req?.headers?.['sec-websocket-key'] ?? '').trim();
  const wsVer = String(req?.headers?.['sec-websocket-version'] ?? '').trim();
  if (String(req?.headers?.upgrade ?? '').trim().toLowerCase() !== 'websocket' || !WS_KEY_RE.test(wsKey) || wsVer !== '13') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return;
  }

  let closed = false;
  let hb = null;
  let detach = null;
  let peerSignal = null;
  let onData = null;

  const sendRaw = frame => {
    if (closed || socket.destroyed || !socket.writable) { cleanup(); return; }
    if (socket.writableLength > MAX_SOCKET_BACKLOG) { closeWs(1008, 'slow client'); return; }
    try { socket.write(frame); } catch { cleanup(); }
  };

  const sendJson = obj => sendRaw(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (hb !== null) { clearInterval(hb); hb = null; }
    detach?.();
    if (onData) socket.off?.('data', onData);
    socket.off?.('close', cleanup);
    socket.off?.('end', cleanup);
    peerSignal?.removeEventListener?.('abort', onPeerAbort);
  };

  const closeWs = (code = 1000, reason = '') => {
    if (closed) return;
    try {
      if (!socket.destroyed && socket.writable) socket.write(encodeWsFrame(0x8, encodeClosePayload(code, reason)));
    } catch { /* ignore */ }
    cleanup();
    try { socket.end(); } catch { /* ignore */ }
  };

  const onPeerAbort = () => closeWs(4001, 'session revoked');

  const attached = manager.attachClient(req, {
    admit,
    onEvent: (event, payload) => {
      if (event === 'chunk') sendJson({ type: 'chunk', ...payload });
      else if (event === 'exit') sendJson({ type: 'exit', terminal: payload });
      else if (event === 'closed') sendJson({ type: 'closed', ...payload });
    },
    onClose: () => closeWs(1000, 'terminal closed'),
  });
  if (!attached.ok) {
    rejectUpgrade(socket, attached.status, httpReason(attached.status));
    return;
  }

  detach = attached.detach;
  peerSignal = attached.peerSignal;
  // Attach error/close handlers & keepalive BEFORE writing 101 so an immediate peer RST never crashes the process.
  socket.on('error', cleanup);
  socket.on('close', cleanup);
  socket.on('end', cleanup);
  socket.setKeepAlive?.(true, 30_000);
  peerSignal?.addEventListener?.('abort', onPeerAbort, { once: true });

  const accept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  try {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  } catch {
    cleanup();
    return;
  }

  let rxBuf = Buffer.alloc(0);
  let fragChunks = [];
  let fragBytes = 0;
  let fragOpcode = 0;
  let msgChain = Promise.resolve();
  let pendingMsgs = 0;
  let awaitingPong = false;

  const dispatchClientMsg = text => {
    let msg;
    try { msg = JSON.parse(text); } catch { sendJson({ type: 'error', code: 'invalid-json', message: 'malformed JSON frame' }); return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') { sendJson({ type: 'pong' }); return; }
    if (pendingMsgs >= MAX_PENDING_MSGS) { closeWs(1008, 'input queue overflow'); return; }
    pendingMsgs += 1;
    msgChain = msgChain.then(async () => {
      pendingMsgs = Math.max(0, pendingMsgs - 1);
      if (closed) return;
      try {
        if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length > 0) {
          await manager.write(attached.principal, attached.termId, msg.data);
        } else if (msg.type === 'resize') {
          await manager.resize(attached.principal, attached.termId, msg.cols, msg.rows);
        } else if (msg.type === 'signal') {
          await manager.signal(attached.principal, attached.termId, msg.signal ?? 'SIGINT');
        }
      } catch (err) {
        if (!closed) sendJson({ type: 'error', code: err?.code ?? 'terminal-error', message: err?.message ?? String(err) });
      }
    });
  };

  const processBuffer = () => {
    while (!closed && rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (!masked) { closeWs(1002, 'client frame must be masked'); return; }
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (rxBuf.length < 4) return;
        len = rxBuf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (rxBuf.length < 10) return;
        const big = rxBuf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { closeWs(1009, 'frame too large'); return; }
        len = Number(big);
        off = 10;
      }
      if (opcode >= 0x8 && (len > MAX_CONTROL_BYTES || !fin)) { closeWs(1002, 'invalid control frame'); return; }
      if (len > MAX_FRAME_BYTES) { closeWs(1009, 'frame too large'); return; }
      if (rxBuf.length < off + 4 + len) return;
      const mask = rxBuf.subarray(off, off + 4);
      const raw = rxBuf.subarray(off + 4, off + 4 + len);
      rxBuf = rxBuf.subarray(off + 4 + len);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 1) payload[i] = raw[i] ^ mask[i & 3];
      awaitingPong = false;

      if (opcode === 0x8) { closeWs(1000, 'bye'); return; }
      if (opcode === 0x9) { sendRaw(encodeWsFrame(0xa, payload)); continue; }
      if (opcode === 0xa) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode !== 0) { closeWs(1002, 'interleaved data frame'); return; }
        if (fin) {
          if (opcode === 0x1) dispatchClientMsg(payload.toString('utf8'));
        } else {
          fragOpcode = opcode; fragChunks = [payload]; fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (!fragOpcode) { closeWs(1002, 'unexpected continuation'); return; }
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) { closeWs(1009, 'message too large'); return; }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0; fragChunks = []; fragBytes = 0;
          if (op === 0x1) dispatchClientMsg(full.toString('utf8'));
        }
      } else {
        closeWs(1002, 'unsupported opcode');
        return;
      }
    }
  };

  onData = chunk => {
    if (closed) return;
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
    processBuffer();
    if (!closed && rxBuf.length > MAX_FRAME_BYTES * 2) { closeWs(1009, 'buffer overflow'); }
  };

  socket.on('data', onData);

  sendJson({ type: 'init', terminal: attached.terminal, chunks: attached.chunks });
  if (!attached.running) { closeWs(1000, 'exited'); return; }
  hb = setInterval(() => {
    if (awaitingPong) { closeWs(1001, 'ping timeout'); return; }
    awaitingPong = true;
    sendRaw(encodeWsFrame(0x9, Buffer.alloc(0)));
  }, HEARTBEAT_MS);
  hb.unref?.();
  if (head && head.length > 0) onData(head);
}

export function installTerminalWsRoute({ webServer, admit, manager = sharedTerminalManager, path = TERMINAL_WS_PATH }) {
  if (!webServer || typeof webServer.registerUpgrade !== 'function') return () => {};
  const dispose = webServer.registerUpgrade({
    path,
    auth: 'required',
    handler: (req, socket, head) => handleTerminalUpgrade(req, socket, head, { admit, manager }),
  });
  return () => { dispose?.(); };
}
