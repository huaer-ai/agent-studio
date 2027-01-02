// v2.7 Interactive Remote/Sandbox PTY Terminal Manager & Authenticated SSE Stream:
// Reuses Go Host Daemon's Linux PTY (`exec.start { pty: true }`, `exec.stdin`, `exec.resize`, `exec.signal`, `exec.kill`)
// over Reverse WebSocket with zero SSH, zero kernel changes, and strict principal/workspace isolation.
import { StringDecoder } from 'node:string_decoder';
import { ChannelState, EnvironmentState, StudioError, fields, id, requireThat, text } from '../store.mjs';

export const TERMINAL_STREAM_PATH = '/agent-studio-terminal/stream';
export const TERMINAL_RPC_METHODS = Object.freeze([
  'terminal.list',
  'terminal.open',
  'terminal.read',
  'terminal.write',
  'terminal.resize',
  'terminal.signal',
  'terminal.close',
]);

const MAX_PER_WORKSPACE = 4;
const MAX_TOTAL = 24;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 32 * 1024;
const MAX_SSE_CLIENTS_PER_TERM = 6;
const IDLE_REAP_MS = 60 * 60 * 1000;
const HEARTBEAT_MS = 20_000;
const ALLOWED_SIGNALS = new Set(['SIGINT', 'SIGTSTP', 'SIGTERM', 'SIGKILL', 'SIGHUP']);
const PORT_URL_RE = /\bhttps?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d{4,5})\b/i;

function clampInt(raw, fallback, min, max) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function formatSse(event, payload, eventId) {
  const head = eventId !== undefined ? `id: ${eventId}\n` : '';
  return `${head}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function isTrustedOrigin(req) {
  const headers = req?.headers ?? {};
  const fetchSite = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return false;
  const origin = headers.origin;
  if (!origin) return true;
  const host = headers.host;
  if (!host) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.host.toLowerCase() !== String(host).toLowerCase()) return false;
    const fwdProto = String(headers['x-forwarded-proto'] ?? '').split(',', 1)[0].trim().toLowerCase();
    const expectedHttps = Boolean(req?.socket?.encrypted) || fwdProto === 'https';
    if (expectedHttps && u.protocol !== 'https:') return false;
    return true;
  } catch {
    return false;
  }
}

export class WorkspaceTerminalManager {
  constructor({ maxPerWorkspace = MAX_PER_WORKSPACE, maxTotal = MAX_TOTAL, idleReapMs = IDLE_REAP_MS } = {}) {
    this.maxPerWorkspace = maxPerWorkspace;
    this.maxTotal = maxTotal;
    this.idleReapMs = idleReapMs;
    this.terms = new Map();
    this.pendingTotal = 0;
    this.pendingByWs = new Map();
    this.wsGeneration = new Map();
    this.disposed = false;
    this.seqCounter = 0;
    this.reapTimer = setInterval(() => this.#reapIdle(), 5 * 60 * 1000);
    this.reapTimer.unref?.();
  }

  #reapIdle() {
    const cutoff = Date.now() - this.idleReapMs;
    for (const [termId, rec] of [...this.terms]) {
      if (rec.clients.size > 0) continue;
      if (rec.last_activity_ms < cutoff) {
        void this.#destroyRecord(termId, rec, 'idle-timeout');
      }
    }
  }

  #view(rec) {
    return {
      term_id: rec.term_id, workspace_id: rec.workspace_id, workspace_name: rec.workspace_name,
      workspace_kind: rec.workspace_kind, name: rec.name, state: rec.state, pid: rec.pid,
      cols: rec.cols, rows: rec.rows, last_seq: rec.last_seq, detected_port: rec.detected_port,
      exit_code: rec.exit_code, signal: rec.signal, started_at: rec.started_at, ended_at: rec.ended_at,
    };
  }

  #owned(principal, termId) {
    const rec = this.terms.get(termId);
    const okPrincipal = typeof principal === 'string' && principal.length > 0;
    requireThat(Boolean(rec && okPrincipal && rec.principal === principal), 'terminal-not-found', `terminal ${termId} not found`);
    return rec;
  }

  #pushChunk(rec, chunkText) {
    if (!chunkText) return;
    const bytes = Buffer.byteLength(chunkText, 'utf8');
    rec.last_seq += 1;
    rec.last_activity_ms = Date.now();
    rec.chunks.push({ seq: rec.last_seq, data: chunkText, bytes });
    rec.buffered_bytes += bytes;
    while (rec.buffered_bytes > MAX_BUFFER_BYTES && rec.chunks.length > 1) {
      rec.buffered_bytes -= rec.chunks.shift().bytes;
    }
    if (!rec.detected_port) {
      const m = PORT_URL_RE.exec(chunkText);
      const p = m ? Number(m[1]) : 0;
      if (Number.isInteger(p) && p >= 1024 && p <= 65535 && p !== 18080) rec.detected_port = p;
    }
    const payload = {
      term_id: rec.term_id, seq: rec.last_seq, data: chunkText, detected_port: rec.detected_port,
    };
    for (const c of [...rec.clients]) c.emit('chunk', payload, rec.last_seq);
  }

  #broadcastState(rec, eventName = 'exit') {
    const payload = this.#view(rec);
    for (const c of [...rec.clients]) c.emit(eventName, payload, rec.last_seq);
  }

  async #destroyRecord(termId, rec, reason = 'closed') {
    this.terms.delete(termId);
    if (rec.state === 'running') {
      rec.state = 'exited'; rec.ended_at = new Date().toISOString(); rec.signal = rec.signal ?? reason;
    }
    const payload = { term_id: termId, reason };
    for (const c of [...rec.clients]) {
      c.emit('closed', payload, rec.last_seq);
      c.close();
    }
    rec.clients.clear();
    try { await rec.handle?.terminate?.(); } catch (err) { void err; }
  }

  list(principal, workspaceId = '') {
    if (typeof principal !== 'string' || !principal) return [];
    const out = [];
    for (const rec of this.terms.values()) {
      if (rec.principal !== principal) continue;
      if (workspaceId && rec.workspace_id !== workspaceId) continue;
      out.push(this.#view(rec));
    }
    return out.sort((a, b) => (a.state !== b.state ? (a.state === 'running' ? -1 : 1) : a.started_at.localeCompare(b.started_at)));
  }

  async open(principal, ws, entry, { cols = 96, rows = 28, name = '' } = {}) {
    requireThat(!this.disposed, 'terminal-unavailable', 'terminal manager is disposed');
    requireThat(typeof principal === 'string' && principal.length > 0, 'unauthorized', 'principal is required');
    requireThat(Boolean(ws && ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected),
      'environment-unavailable', 'workspace must be connected before opening a terminal');
    requireThat(Boolean(entry?.subprocess && typeof entry.subprocess.spawnTerminal === 'function'),
      'terminal-unavailable', 'interactive PTY terminal is unavailable on this workspace');

    const wsKey = `${principal}:${ws.workspace_id}`;
    const wsTerms = [...this.terms.values()].filter(r => r.workspace_id === ws.workspace_id && r.principal === principal);
    if (wsTerms.length + (this.pendingByWs.get(wsKey) ?? 0) >= this.maxPerWorkspace) {
      const stale = wsTerms.find(r => r.state !== 'running');
      if (stale) await this.#destroyRecord(stale.term_id, stale, 'evicted');
    }
    if (this.terms.size + this.pendingTotal >= this.maxTotal) {
      const oldestExited = [...this.terms.values()].find(r => r.state !== 'running');
      if (oldestExited) await this.#destroyRecord(oldestExited.term_id, oldestExited, 'evicted');
    }
    const activeWsCount = [...this.terms.values()].filter(r => r.workspace_id === ws.workspace_id && r.principal === principal).length;
    const pendingWs = this.pendingByWs.get(wsKey) ?? 0;
    requireThat(activeWsCount + pendingWs < this.maxPerWorkspace, 'terminal-quota-exceeded', `at most ${this.maxPerWorkspace} terminals per workspace`);
    requireThat(this.terms.size + this.pendingTotal < this.maxTotal, 'terminal-quota-exceeded', `at most ${this.maxTotal} active terminals across fleet`);

    const c = clampInt(cols, 96, 20, 300), r = clampInt(rows, 28, 6, 120);
    const openGen = this.wsGeneration.get(ws.workspace_id) ?? 0;
    this.pendingTotal += 1;
    this.pendingByWs.set(wsKey, pendingWs + 1);
    let handle;
    try {
      handle = await entry.subprocess.spawnTerminal({
        argv: ['/bin/sh', '-c', 'if [ -x /bin/bash ]; then exec /bin/bash -i; else exec /bin/sh -i; fi'],
        cwd: entry.root, cols: c, rows: r, env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      });
    } finally {
      this.pendingTotal = Math.max(0, this.pendingTotal - 1);
      const nextP = (this.pendingByWs.get(wsKey) ?? 1) - 1;
      if (nextP <= 0) this.pendingByWs.delete(wsKey);
      else this.pendingByWs.set(wsKey, nextP);
    }
    if (this.disposed || (this.wsGeneration.get(ws.workspace_id) ?? 0) !== openGen) {
      try { await handle?.terminate?.(); } catch { /* ignore */ }
      throw new StudioError('terminal-unavailable', 'workspace closed while opening terminal');
    }

    this.seqCounter += 1;
    const termId = id('term');
    const rec = {
      term_id: termId, principal, workspace_id: ws.workspace_id, workspace_name: ws.name ?? ws.workspace_id,
      workspace_kind: ws.kind ?? 'host', name: String(name ?? '').trim().slice(0, 40) || `Shell ${activeWsCount + 1}`,
      state: 'running', pid: handle.pid ?? null, cols: c, rows: r, last_seq: 0, chunks: [], buffered_bytes: 0,
      detected_port: null, exit_code: null, signal: null, started_at: new Date().toISOString(), ended_at: null,
      last_activity_ms: Date.now(), handle, clients: new Set(), decoder: new StringDecoder('utf8'),
    };
    this.terms.set(termId, rec);

    handle.output?.on?.('data', buf => { this.#pushChunk(rec, Buffer.isBuffer(buf) ? rec.decoder.write(buf) : String(buf ?? '')); });
    handle.output?.on?.('end', () => { const tail = rec.decoder.end(); if (tail) this.#pushChunk(rec, tail); });
    void Promise.resolve(handle.done).then(res => {
      if (rec.state !== 'running') return;
      rec.state = 'exited'; rec.exit_code = res?.exitCode ?? null; rec.signal = res?.signal ?? null;
      rec.ended_at = new Date().toISOString(); this.#broadcastState(rec, 'exit');
    }, err => {
      if (rec.state !== 'running') return;
      rec.state = 'exited'; rec.signal = err?.code || 'disconnected';
      rec.ended_at = new Date().toISOString(); this.#broadcastState(rec, 'exit');
    });
    return this.#view(rec);
  }

  read(principal, termId, { after_seq = 0 } = {}) {
    const rec = this.#owned(principal, termId);
    rec.last_activity_ms = Date.now();
    const after = Math.max(0, Math.floor(Number(after_seq) || 0));
    const chunks = rec.chunks.filter(c => c.seq > after).map(c => ({ seq: c.seq, data: c.data }));
    return { terminal: this.#view(rec), chunks, reset: after > 0 && rec.chunks.length > 0 && after < rec.chunks[0].seq - 1 };
  }

  async write(principal, termId, data) {
    const rec = this.#owned(principal, termId);
    requireThat(rec.state === 'running', 'terminal-exited', 'terminal has already exited');
    requireThat(typeof data === 'string', 'invalid-input', 'data must be a string');
    requireThat(Buffer.byteLength(data, 'utf8') <= MAX_WRITE_BYTES, 'invalid-input', `input exceeds ${MAX_WRITE_BYTES} bytes`);
    rec.last_activity_ms = Date.now();
    await rec.handle.write(data);
    return { term_id: rec.term_id, written: Buffer.byteLength(data, 'utf8') };
  }

  async resize(principal, termId, cols, rows) {
    const rec = this.#owned(principal, termId);
    const c = clampInt(cols, rec.cols, 20, 300);
    const r = clampInt(rows, rec.rows, 6, 120);
    rec.cols = c;
    rec.rows = r;
    rec.last_activity_ms = Date.now();
    if (rec.state === 'running' && typeof rec.handle?.resize === 'function') {
      await rec.handle.resize(c, r);
    }
    return { term_id: rec.term_id, cols: c, rows: r };
  }

  async signal(principal, termId, sig = 'SIGINT') {
    const rec = this.#owned(principal, termId);
    requireThat(rec.state === 'running', 'terminal-exited', 'terminal has already exited');
    const clean = String(sig || 'SIGINT').trim().toUpperCase();
    requireThat(ALLOWED_SIGNALS.has(clean), 'invalid-input', `unsupported signal: ${clean}`);
    rec.last_activity_ms = Date.now();
    if (typeof rec.handle?.signalForeground === 'function') {
      try {
        await rec.handle.signalForeground(clean);
        return { term_id: rec.term_id, signal: clean };
      } catch (err) {
        if (clean === 'SIGINT' && typeof rec.handle?.write === 'function') {
          await rec.handle.write('\x03');
          return { term_id: rec.term_id, signal: clean, fallback: 'ctrl-c' };
        }
        throw err;
      }
    }
    if (clean === 'SIGINT' && typeof rec.handle?.write === 'function') {
      await rec.handle.write('\x03');
      return { term_id: rec.term_id, signal: clean, fallback: 'ctrl-c' };
    }
    throw new StudioError('terminal-unavailable', 'foreground signaling is unavailable');
  }

  async close(principal, termId) {
    const rec = this.#owned(principal, termId);
    await this.#destroyRecord(termId, rec, 'closed');
    return { term_id: termId, closed: true };
  }

  closeWorkspace(workspaceId) {
    if (!workspaceId) return 0;
    this.wsGeneration.set(workspaceId, (this.wsGeneration.get(workspaceId) ?? 0) + 1);
    let count = 0;
    for (const [termId, rec] of [...this.terms]) {
      if (rec.workspace_id === workspaceId) {
        count += 1;
        void this.#destroyRecord(termId, rec, 'workspace-closed');
      }
    }
    return count;
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.reapTimer);
    for (const [termId, rec] of [...this.terms]) {
      void this.#destroyRecord(termId, rec, 'disposed');
    }
  }

  attachClient(req, { admit, onEvent, onClose, allowHead = false } = {}) {
    if (!isTrustedOrigin(req)) return { ok: false, status: 403, message: 'forbidden' };
    const verdict = typeof admit === 'function' ? admit(req) : { rejection: 403 };
    const hasOwnerPeer = verdict?.peer?.principal?.kind === 'owner';
    const hasExplicitPrincipal = typeof verdict?.principal === 'string' && verdict.principal.length > 0;
    const rejected = !verdict || typeof verdict !== 'object' || 'rejection' in verdict || (!hasOwnerPeer && !hasExplicitPrincipal);
    if (rejected) {
      const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
      return { ok: false, status, message: status === 401 ? 'unauthorized' : 'forbidden' };
    }
    let termId = '', afterSeq = 0;
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      termId = String(u.searchParams.get('term_id') ?? '').trim();
      afterSeq = Math.max(0, Math.floor(Number(u.searchParams.get('after_seq') ?? req.headers?.['last-event-id'] ?? 0) || 0));
    } catch { /* invalid URL */ }
    const rec = termId ? this.terms.get(termId) : null;
    const peerPrincipal = verdict.peer?.principal?.id ?? verdict.principal ?? null;
    if (!rec || !rec.principal || (peerPrincipal !== null && rec.principal !== peerPrincipal)) {
      return { ok: false, status: 404, message: 'terminal not found' };
    }
    if (allowHead && String(req?.method ?? '').toUpperCase() === 'HEAD') return { ok: true, headOnly: true };
    if (rec.clients.size >= MAX_SSE_CLIENTS_PER_TERM) {
      return { ok: false, status: 429, message: 'too many terminal stream clients' };
    }
    const peerSignal = verdict.peer?.signal;
    if (peerSignal?.aborted) return { ok: false, status: 401, message: 'session revoked' };
    const client = {
      emit(event, payload, eventId) { onEvent?.(event, payload, eventId); },
      close() { onClose?.(); },
    };
    rec.clients.add(client);
    const missed = rec.chunks.filter(c => c.seq > afterSeq).map(c => ({ seq: c.seq, data: c.data }));
    return {
      ok: true,
      termId: rec.term_id,
      principal: rec.principal,
      terminal: this.#view(rec),
      chunks: missed,
      lastSeq: rec.last_seq,
      running: rec.state === 'running',
      peerSignal,
      detach: () => { rec.clients.delete(client); },
    };
  }

  handleStreamRequest(req, res, { admit } = {}) {
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }); res.end('method not allowed'); return;
    }
    let closed = false;
    let hb = null;
    let detach = null;
    let peerSignal = null;
    const writeRaw = chunk => {
      if (closed || res.writableEnded || res.destroyed) { cleanup(); return; }
      try { res.write(chunk); } catch { cleanup(); }
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (hb !== null) { clearInterval(hb); hb = null; }
      detach?.();
      req?.off?.('close', cleanup); res?.off?.('close', cleanup); res?.off?.('error', cleanup);
      peerSignal?.removeEventListener?.('abort', closeStream);
    };
    const closeStream = () => {
      cleanup();
      if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
    };
    const attached = this.attachClient(req, {
      admit,
      allowHead: true,
      onEvent: (event, payload, eventId) => writeRaw(formatSse(event, payload, eventId)),
      onClose: closeStream,
    });
    if (!attached.ok) {
      res.writeHead(attached.status, { 'cache-control': 'no-store' }); res.end(attached.message); return;
    }
    if (attached.headOnly) { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return; }
    detach = attached.detach;
    peerSignal = attached.peerSignal;

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    res.flushHeaders?.();
    req?.on?.('close', cleanup); res?.on?.('close', cleanup); res?.on?.('error', cleanup);
    peerSignal?.addEventListener?.('abort', closeStream, { once: true });

    writeRaw(formatSse('init', { terminal: attached.terminal, chunks: attached.chunks }, attached.lastSeq));
    if (closed || !attached.running) { closeStream(); return; }
    hb = setInterval(() => { writeRaw(': ping\n\n'); }, HEARTBEAT_MS);
    hb.unref?.();
  }
}

export const sharedTerminalManager = new WorkspaceTerminalManager();

export function installTerminalStreamRoute({ webServer, admit, manager = sharedTerminalManager, path = TERMINAL_STREAM_PATH }) {
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const dispose = webServer.register({
    kind: 'exact',
    path,
    auth: 'required',
    handler: (req, res) => manager.handleStreamRequest(req, res, { admit }),
  });
  return () => { dispose?.(); };
}

export async function dispatchTerminalRpc(method, input, principal, { workspaces, router, store, terminalManager = sharedTerminalManager } = {}) {
  switch (method) {
    case 'terminal.list': {
      fields(input, ['workspace_id'], []);
      const wsId = input.workspace_id ? text(input.workspace_id, 'workspace_id') : '';
      if (wsId && workspaces) workspaces.get(principal, wsId);
      return { terminals: terminalManager.list(principal, wsId) };
    }
    case 'terminal.open': {
      fields(input, ['workspace_id', 'cols', 'rows', 'name'], ['workspace_id']);
      const wsId = text(input.workspace_id, 'workspace_id');
      const ws = workspaces.get(principal, wsId);
      const entry = router.serving(ws.anchor_path);
      const term = await terminalManager.open(principal, ws, entry, {
        cols: input.cols, rows: input.rows, name: input.name,
      });
      store?.audit?.(principal, 'terminal.open', term.term_id, 'running', { workspace_id: wsId, kind: ws.kind });
      return term;
    }
    case 'terminal.read': {
      fields(input, ['term_id', 'after_seq'], ['term_id']);
      return terminalManager.read(principal, text(input.term_id, 'term_id'), { after_seq: input.after_seq });
    }
    case 'terminal.write': {
      fields(input, ['term_id', 'data'], ['term_id', 'data']);
      return terminalManager.write(principal, text(input.term_id, 'term_id'), input.data);
    }
    case 'terminal.resize': {
      fields(input, ['term_id', 'cols', 'rows'], ['term_id', 'cols', 'rows']);
      return terminalManager.resize(principal, text(input.term_id, 'term_id'), input.cols, input.rows);
    }
    case 'terminal.signal': {
      fields(input, ['term_id', 'signal'], ['term_id']);
      return terminalManager.signal(principal, text(input.term_id, 'term_id'), input.signal ?? 'SIGINT');
    }
    case 'terminal.close': {
      fields(input, ['term_id'], ['term_id']);
      const termId = text(input.term_id, 'term_id');
      const res = await terminalManager.close(principal, termId);
      store?.audit?.(principal, 'terminal.close', termId, 'closed', {});
      return res;
    }
    default:
      throw new StudioError('unknown-method', `unknown terminal method: ${method}`);
  }
}
