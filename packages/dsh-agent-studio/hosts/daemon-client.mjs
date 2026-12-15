// Control-plane + Zero-Node Data-plane JSON-RPC 2.0 NDJSON client for contract.daemon_rpc.
// Speaks to Go Host Daemon over Reverse WebSocket (primary, zero-SSH), UDS, or SSH stdio pipes.
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { StudioError } from '../store.mjs';
import { localHostIdentity } from './ssh-host.mjs';

export const DAEMON_RPC_PROTOCOL = '1.0.0';

function isRangeTruncated(attached, reqFromSeq, wireFromSeq) {
  if (attached?.truncated !== true) return false;
  if (reqFromSeq <= wireFromSeq) return true;
  const seqs = (attached.events ?? []).map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
  if (seqs.length > 0) return Math.min(...seqs) > reqFromSeq + 1;
  return typeof attached.last_seq === 'number' ? reqFromSeq < attached.last_seq : true;
}

const withRoot = (params, opts) => (typeof opts?.root === 'string' && opts.root ? { ...params, root: opts.root } : params);

/**
 * Stateful JSON-RPC 2.0 client tracking per-run monotonic last_seq so reconnects
 * call agent.attach(last_seq) seamlessly without losing events (I11).
 */
export class DaemonClient {
  constructor({ input, output, sendLine, onLine, onClose, close = () => {} }) {
    this.input = input;
    this.output = output;
    this.sendLineImpl = sendLine;
    this.closeImpl = close;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.notificationListeners = new Map();
    this.closeListeners = new Set();
    this.lastSeqByRun = new Map();
    this.subState = new Map();
    this.closed = false;

    if (typeof onLine === 'function') {
      onLine(line => this.#onLine(line));
      if (typeof onClose === 'function') onClose(reason => this.#onClosed(reason ?? 'daemon-disconnected'));
    } else {
      this.reader = createInterface({ input: this.input, crlfDelay: Infinity });
      this.reader.on('line', line => this.#onLine(line));
      this.input.once('close', () => this.#onClosed('daemon-disconnected'));
      this.input.once('error', err => this.#onClosed(err?.message ?? 'daemon-io-error'));
      if (this.output !== this.input && typeof this.output?.once === 'function') {
        this.output.once('error', err => this.#onClosed(err?.message ?? 'daemon-io-error'));
      }
    }
  }

  /** Connect to a persistent Go Host Daemon listening on a Unix Domain Socket. */
  static connectUDS(socketPath) {
    return new Promise((resolve, reject) => {
      const sock = createConnection(socketPath);
      const onErr = err => reject(new StudioError('daemon-unreachable', err.message));
      sock.once('error', onErr);
      sock.once('connect', () => {
        sock.off('error', onErr);
        resolve(new DaemonClient({ input: sock, output: sock, close: () => sock.destroy() }));
      });
    });
  }

  static fromStdio(child) {
    return new DaemonClient({ input: child.stdout, output: child.stdin, close: () => {
      try { child.stdin.end(); } catch (err) { console.warn('daemon stdio end ignored:', err?.message ?? err); }
    } });
  }
  /** Wrap a Reverse WebSocket frame transport speaking one JSON-RPC line per text message. */
  static fromTransport({ sendLine, onLine, onClose, close }) { return new DaemonClient({ sendLine, onLine, onClose, close }); }

  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  onNotification(method, listener) {
    let set = this.notificationListeners.get(method);
    if (!set) { set = new Set(); this.notificationListeners.set(method, set); }
    set.add(listener);
    return () => { set.delete(listener); if (set.size === 0) this.notificationListeners.delete(method); };
  }
  onClose(listener) {
    if (this.closed) { queueMicrotask(() => listener('daemon-disconnected')); return () => {}; }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  lastSeqOf(runId) { return this.lastSeqByRun.get(runId) ?? 0; }

  call(method, params, { timeoutMs = 30000, signal } = {}) {
    if (this.closed) {
      const err = new StudioError('daemon-disconnected', 'daemon connection closed');
      err.unsent = true;
      return Promise.reject(err);
    }
    if (signal?.aborted) {
      const err = new StudioError('cancelled', 'request aborted');
      err.unsent = true;
      return Promise.reject(err);
    }
    const id = this.nextId++;
    const frame = params === undefined
      ? { jsonrpc: '2.0', id, method }
      : { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        const err = new StudioError('cancelled', `daemon_rpc ${method} aborted`);
        err.sent = true;
        reject(err);
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        const err = new StudioError('daemon-timeout', `daemon_rpc ${method} timed out`);
        err.sent = true;
        reject(err);
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup, method });
      const raw = JSON.stringify(frame);
      try {
        if (this.sendLineImpl) this.sendLineImpl(raw);
        else this.output.write(`${raw}\n`);
      } catch (err) {
        if (this.pending.delete(id)) {
          cleanup();
          const out = new StudioError('daemon-disconnected', err?.message ?? 'write failed');
          out.unsent = true;
          reject(out);
        }
      }
    });
  }

  // ---- Control Plane RPCs
  info(opts) { return this.call('daemon.info', undefined, opts); }
  syncProfile(params, opts) { return this.call('profile.sync', params, opts); }
  egressStatus(opts) { return this.call('egress.status', undefined, opts); }
  async #sandbox(method, params, opts) {
    if (params.workspace_root || method === 'sandbox.start' || params.protected_roots?.length || params.protected_dsh_home) {
      const info = this.sandboxInfo ??= await this.info(opts);
      if (info?.sandbox_root_guard !== true) throw new StudioError('sandbox-guard-unavailable');
      if ((params.protected_roots?.length || params.protected_dsh_home) && info.identity !== await localHostIdentity()) throw new StudioError('host-identity-changed');
    }
    return this.call(method, params, opts).catch(err => {
      if (err?.code === 'daemon-rpc-error' && /\bunsafe-sandbox-root\b/.test(err.message)) {
        throw new StudioError('unsafe-sandbox-root', err.message);
      }
      throw err;
    });
  }
  createSandbox(params, opts) { return this.#sandbox('sandbox.create', params, opts); }
  inspectSandbox(container_id, { guard, ...opts } = {}) { return this.#sandbox('sandbox.inspect', { ...guard, container_id }, opts); }
  startSandbox(container_id, { guard, ...opts } = {}) { return this.#sandbox('sandbox.start', { ...guard, container_id }, { timeoutMs: 60000, ...opts }); }
  listSandboxes(opts) { return this.call('sandbox.list', {}, opts); }
  removeSandbox(container_id, force = true, opts) { return this.call('sandbox.remove', { container_id, force }, opts); }
  startAgent(params, opts) { return this.call('agent.start', params, opts); }
  sendInput(params, opts) { return this.call('agent.input', params, opts); }
  approve(params, opts) { return this.call('agent.approve', params, opts); }
  switchModel(params, opts) { return this.call('agent.switch_model', params, opts); }
  cancelAgent(run_id, force = false, opts) { return this.call('agent.cancel', { run_id, force }, opts); }
  listAgents(env_id, opts) { return this.call('agent.list', env_id ? { env_id } : {}, opts); }

  // ---- Zero-Node Data Plane RPCs (FS, Browse, Resources, Exec)
  fsWorkspaceRead(params, opts) { return this.call('fs.workspaceRead', params, opts); }
  fsWorkspaceList(params, opts) { return this.call('fs.workspaceList', params, opts); }
  fsWorkspaceWrite(params, opts) { return this.call('fs.workspaceWrite', params, opts); }
  fsResolve(path, cwd, opts) { return this.call('fs.resolve', withRoot({ path, cwd }, opts), opts); }
  fsStat(target, opts) { return this.call('fs.stat', withRoot({ target }, opts), opts); }
  fsLstat(path, cwd, opts) { return this.call('fs.lstat', withRoot({ path, cwd }, opts), opts); }
  fsReadText(target, opts) { return this.call('fs.readText', withRoot({ target }, opts), opts); }
  fsReadBytes(target, maxBytes, opts) { return this.call('fs.readBytes', withRoot({ target, maxBytes }, opts), opts); }
  fsReadRange(target, offset, length, opts) { return this.call('fs.readRange', withRoot({ target, offset, length }, opts), opts); }
  fsList(target, opts) { return this.call('fs.list', withRoot({ target }, opts), opts); }
  fsWrite(target, content, expected, opts) { return this.call('fs.write', withRoot({ target, content, expected }, opts), opts); }
  fsWriteBytes(target, data_b64, overwrite = true, expectedMtimeMs, opts) {
    const ev = typeof opts?.expectedVersion === 'string' && opts.expectedVersion ? opts.expectedVersion : undefined;
    const rpcOpts = opts ? { ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal !== undefined ? { signal: opts.signal } : {}) } : undefined;
    return this.call('fs.writeBytes', withRoot({ target, data_b64, overwrite, ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}), ...(ev ? { expectedVersion: ev } : {}) }, opts), rpcOpts);
  }
  fsEdit(target, edit, expectedVersion, opts) { return this.call('fs.edit', withRoot({ target, edit, expectedVersion }, opts), opts); }
  fsDelete(target, expectedVersion, opts) { return this.call('fs.delete', withRoot({ target, expectedVersion }, opts), opts); }
  fsMove(params, opts) { return this.call('fs.move', withRoot(params, opts), opts); }
  fsMkdir(path, exclusive = false, opts) { return this.call('fs.mkdir', withRoot({ path, exclusive }, opts), opts); }
  fsRename(from, to, noClobber = false, opts) { return this.call('fs.rename', withRoot({ from, to, noClobber }, opts), opts); }
  fsRemove(path, recursive = false, opts) { return this.call('fs.remove', withRoot({ path, recursive }, opts), opts); }
  fsSearch(params, opts) { return this.call('fs.search', params, opts); }
  fsUploadBegin(params, opts) { return this.call('fs.uploadBegin', params, opts); }
  fsUploadChunk(params, opts) { return this.call('fs.uploadChunk', params, opts); }
  fsUploadCommit(upload_id, opts) { return this.call('fs.uploadCommit', { upload_id }, opts); }
  fsUploadAbort(upload_id, opts) { return this.call('fs.uploadAbort', { upload_id }, opts); }
  hostBrowse(path, hidden = false, opts) { return this.call('host.browse', { ...(path ? { path } : {}), hidden }, opts); }
  hostResources(opts) { return this.call('host.resources', {}, opts); }
  execStart(params, opts) { return this.call('exec.start', params, opts); }
  execStdin(params, opts) { return this.call('exec.stdin', params, opts); }
  execKill(id, grace_ms = 1500, opts) { return this.call('exec.kill', { id, grace_ms }, opts); }
  execResize(id, cols, rows, opts) { return this.call('exec.resize', { id, cols, rows }, opts); }
  execSignal(id, signal = 'SIGINT', opts) { return this.call('exec.signal', { id, signal }, opts); }
  execForeground(id, opts) { return this.call('exec.foreground', { id }, opts); }
  execAttach(id, last_seq = 0, opts) { return this.call('exec.attach', { id, last_seq }, opts); }
  execList(opts) { return this.call('exec.list', {}, opts); }
  execWhich(command, env, opts) { return this.call('exec.which', { command, env }, opts); }

  async #attachPaged(run_id, startSeq, rpcOpts) {
    let cursor = startSeq;
    let first = null, last = null, truncated = false;
    const allEvents = [];
    for (let page = 0; page < 64; page += 1) {
      const res = await this.call('agent.attach', { run_id, last_seq: cursor }, rpcOpts);
      if (!first) first = res;
      last = res;
      if (res?.truncated === true) truncated = true;
      const batch = Array.isArray(res?.events) ? res.events : [];
      for (const ev of batch) allEvents.push(ev);
      if (res?.has_more !== true) break;
      let next = typeof res.next_seq === 'number' ? res.next_seq : cursor;
      for (const ev of batch) if (typeof ev?.seq === 'number' && ev.seq > next) next = ev.seq;
      if (next <= cursor) break;
      cursor = next;
    }
    return { ...(last ?? first ?? {}), truncated, events: allEvents };
  }

  async attachAgent(run_id, last_seq = this.lastSeqOf(run_id), opts) {
    const res = await this.#attachPaged(run_id, last_seq, opts);
    if (typeof res?.last_seq === 'number') {
      if (res.last_seq > this.lastSeqOf(run_id)) this.lastSeqByRun.set(run_id, res.last_seq);
      const sub = this.#sub(run_id);
      if (sub.active === 0) {
        sub.initialized = true;
        if (res.last_seq > sub.cursor) sub.cursor = res.last_seq;
        for (const s of [...sub.holdback.keys()]) { if (s <= sub.cursor) sub.holdback.delete(s); }
        this.#drainHoldback(sub);
      }
    }
    return res;
  }

  #sub(run_id) {
    let sub = this.subState.get(run_id);
    if (!sub) {
      sub = {
        initialized: false, cursor: 0, holdback: new Map(),
        active: 0, minFromSeq: Infinity, succeededFromSeq: Infinity, maxLastSeq: 0,
        truncated: false, hasBatchSeqs: false, batchBySeq: new Map(), noSeq: [], onAttachedHooks: [], onFlushedHooks: [],
      };
      this.subState.set(run_id, sub);
    }
    return sub;
  }

  #resetBatch(sub) {
    sub.minFromSeq = Infinity; sub.succeededFromSeq = Infinity; sub.maxLastSeq = 0;
    sub.truncated = false; sub.hasBatchSeqs = false;
    sub.batchBySeq.clear(); sub.noSeq = []; sub.onAttachedHooks = []; sub.onFlushedHooks = [];
  }

  #emitAgentEvent(ev, sub) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.run_id === 'string' && typeof ev.seq === 'number') {
      if (ev.seq > this.lastSeqOf(ev.run_id)) this.lastSeqByRun.set(ev.run_id, ev.seq);
      if (sub && ev.seq > sub.cursor) sub.cursor = ev.seq;
    }
    for (const listener of this.listeners) {
      try { listener(ev); } catch (err) { console.warn('daemon event listener error', err); }
    }
  }

  #drainHoldback(sub) {
    while (sub.holdback.has(sub.cursor + 1)) {
      const next = sub.holdback.get(sub.cursor + 1);
      sub.holdback.delete(sub.cursor + 1);
      this.#emitAgentEvent(next, sub);
    }
  }

  #onAgentEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.run_id !== 'string' || typeof ev.seq !== 'number' || ev.seq <= 0) {
      this.#emitAgentEvent(ev);
      return;
    }
    const sub = this.#sub(ev.run_id);
    if (sub.active > 0) {
      if (!sub.holdback.has(ev.seq)) sub.holdback.set(ev.seq, ev);
      return;
    }
    if (!sub.initialized) {
      if (ev.seq === 1) {
        sub.initialized = true;
        this.#emitAgentEvent(ev, sub);
        this.#drainHoldback(sub);
      } else if (!sub.holdback.has(ev.seq)) {
        sub.holdback.set(ev.seq, ev);
      }
      return;
    }
    if (ev.seq <= sub.cursor) return;
    if (ev.seq === sub.cursor + 1) {
      this.#emitAgentEvent(ev, sub);
      this.#drainHoldback(sub);
    } else if (!sub.holdback.has(ev.seq)) {
      // Gap detected (ev.seq > sub.cursor + 1): hold until missing seqs are filled without advancing cursor.
      sub.holdback.set(ev.seq, ev);
    }
  }

  /** Attach a run while keeping each caller's history slice separate from the run's contiguous shared-subscriber stream (I11). */
  async attachAndReplay(run_id, fromSeq = this.lastSeqOf(run_id), { onAttached, onFlushed, timeoutMs, signal } = {}) {
    const sub = this.#sub(run_id);
    const wireFromSeq = sub.initialized ? Math.min(fromSeq, sub.cursor) : fromSeq;
    sub.active += 1;
    if (wireFromSeq < sub.minFromSeq) sub.minFromSeq = wireFromSeq;
    let attached;
    try {
      const rpcOpts = timeoutMs !== undefined || signal !== undefined ? { ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(signal !== undefined ? { signal } : {}) } : undefined;
      attached = await this.#attachPaged(run_id, wireFromSeq, rpcOpts);
    } catch (err) {
      sub.active -= 1;
      if (sub.active === 0) this.#finishReattach(run_id, sub);
      throw err;
    }
    if (attached?.truncated === true) sub.truncated = true;
    if (typeof attached?.last_seq === 'number' && attached.last_seq > sub.maxLastSeq) sub.maxLastSeq = attached.last_seq;
    for (const raw of attached?.events ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      const ev = raw.run_id ? raw : { ...raw, run_id };
      if (typeof ev.seq === 'number') {
        sub.hasBatchSeqs = true;
        if (!sub.batchBySeq.has(ev.seq)) sub.batchBySeq.set(ev.seq, ev);
      } else {
        sub.noSeq.push(ev);
      }
    }
    if (wireFromSeq < sub.succeededFromSeq) sub.succeededFromSeq = wireFromSeq;
    if (onAttached) sub.onAttachedHooks.push(ordered => onAttached(attached, ordered));
    if (onFlushed) sub.onFlushedHooks.push(() => onFlushed(attached));
    sub.active -= 1;
    if (sub.active === 0) this.#finishReattach(run_id, sub);
    if (wireFromSeq < fromSeq && Array.isArray(attached?.events)) {
      return {
        ...attached,
        truncated: isRangeTruncated(attached, fromSeq, wireFromSeq),
        events: attached.events.filter(e => typeof e?.seq !== 'number' || e.seq > fromSeq),
      };
    }
    return attached;
  }

  #finishReattach(run_id, sub) {
    const requiredFromSeq = sub.initialized ? sub.cursor : sub.minFromSeq;
    const canCommit = Number.isFinite(sub.succeededFromSeq) && (sub.succeededFromSeq <= requiredFromSeq || sub.truncated);
    if (!canCommit) {
      this.#resetBatch(sub);
      return;
    }
    let maxKnown = sub.maxLastSeq;
    for (const [seq, ev] of sub.batchBySeq) {
      if (seq > maxKnown) maxKnown = seq;
      if (!sub.holdback.has(seq)) sub.holdback.set(seq, ev);
    }
    if (!sub.initialized) {
      sub.initialized = true;
      sub.cursor = maxKnown > 0 ? Math.min(sub.succeededFromSeq, maxKnown) : 0;
    }
    if (sub.truncated) {
      const batchSeqs = [...sub.batchBySeq.keys()].filter(s => s > 0);
      let base = batchSeqs.length > 0 ? Math.min(...batchSeqs) - 1 : sub.maxLastSeq;
      while (base > sub.cursor && sub.holdback.has(base)) base -= 1;
      if (base > sub.cursor) sub.cursor = base;
    } else if (!sub.hasBatchSeqs && sub.maxLastSeq > sub.cursor) {
      sub.cursor = sub.maxLastSeq;
    }
    for (const s of [...sub.holdback.keys()]) { if (s <= sub.cursor) sub.holdback.delete(s); }
    const ordered = [];
    let probe = sub.cursor + 1;
    while (sub.holdback.has(probe)) {
      ordered.push(sub.holdback.get(probe));
      sub.holdback.delete(probe);
      probe += 1;
    }
    ordered.push(...sub.noSeq);
    if (sub.cursor > this.lastSeqOf(run_id)) this.lastSeqByRun.set(run_id, sub.cursor);
    const onAttachedHooks = sub.onAttachedHooks;
    const onFlushedHooks = sub.onFlushedHooks;
    this.#resetBatch(sub);
    for (const hook of onAttachedHooks) hook(ordered);
    for (const ev of ordered) this.#emitAgentEvent(ev, sub);
    for (const hook of onFlushedHooks) hook();
  }

  /** Reattach surviving runs for an environment after reconnect, gating discovery via optional onDiscovered (I11). */
  async attachActiveRuns(env_id, { fromSeqByRun, onDiscovered, onAttached, onFlushed } = {}) {
    const { runs = [] } = await this.listAgents(env_id);
    const replayed = [];
    for (const run of runs) {
      if (onDiscovered && onDiscovered(run) === false) continue;
      const fromSeq = fromSeqByRun?.get(run.run_id) ?? this.lastSeqOf(run.run_id);
      const attached = await this.attachAndReplay(run.run_id, fromSeq, {
        onAttached: onAttached ? (att, ordered) => onAttached(run.run_id, att, ordered, run) : undefined,
        onFlushed: onFlushed ? att => onFlushed(run.run_id, { ...att, summary: run }) : undefined,
      });
      replayed.push({ ...attached, summary: run });
    }
    return replayed;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.reader?.close();
    this.closeImpl();
    this.#rejectAll('daemon-closed');
    this.#notifyClose('daemon-closed');
  }

  #onLine(line) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'agent.event' && msg.params) {
        this.#onAgentEvent(msg.params);
      }
      const handlers = this.notificationListeners.get(msg.method);
      if (handlers) {
        for (const fn of handlers) {
          try { fn(msg.params); } catch (err) { console.warn(`daemon notification ${msg.method} listener error`, err); }
        }
      }
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) {
        const err = new StudioError('daemon-rpc-error', `${entry.method}: ${msg.error.message}`);
        err.rpcCode = msg.error.code;
        err.data = msg.error.data;
        if (typeof msg.error.data?.fs_code === 'string') err.fsCode = msg.error.data.fs_code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  #onClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    this.#rejectAll(reason);
    this.#notifyClose(reason);
  }

  #notifyClose(reason) {
    for (const listener of this.closeListeners) { try { listener(reason); } catch (err) { console.warn('daemon close listener error', err); } }
    this.closeListeners.clear();
  }
  #rejectAll(reason) {
    for (const [, entry] of this.pending) {
      entry.cleanup();
      const err = new StudioError('daemon-disconnected', reason);
      err.sent = true;
      entry.reject(err);
    }
    this.pending.clear();
  }
}
