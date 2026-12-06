// Control-plane + Zero-Node Data-plane JSON-RPC 2.0 NDJSON client for contract.daemon_rpc.
// Speaks to Go Host Daemon over Reverse WebSocket (primary, zero-SSH), UDS, or SSH stdio pipes.
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { StudioError } from '../store.mjs';

export const DAEMON_RPC_PROTOCOL = '1.0.0';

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
    this.deliveredSeqByRun = new Map();
    this.reattachState = new Map();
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

  /** Wrap a spawned child process (e.g. `ssh <alias> agent-studio-daemon`) speaking NDJSON on stdio. */
  static fromStdio(child) {
    return new DaemonClient({
      input: child.stdout,
      output: child.stdin,
      close: () => {
        try { child.stdin.end(); } catch (err) { console.warn('daemon stdio end ignored:', err?.message ?? err); }
      },
    });
  }

  /** Wrap a Reverse WebSocket frame transport speaking one JSON-RPC line per text message. */
  static fromTransport({ sendLine, onLine, onClose, close }) {
    return new DaemonClient({ sendLine, onLine, onClose, close });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNotification(method, listener) {
    let set = this.notificationListeners.get(method);
    if (!set) {
      set = new Set();
      this.notificationListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.notificationListeners.delete(method);
    };
  }

  onClose(listener) {
    if (this.closed) {
      queueMicrotask(() => listener('daemon-disconnected'));
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  lastSeqOf(runId) {
    return this.lastSeqByRun.get(runId) ?? 0;
  }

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
      timer.unref?.();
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
  createSandbox(params, opts) { return this.call('sandbox.create', params, opts); }
  inspectSandbox(container_id, opts) { return this.call('sandbox.inspect', { container_id }, opts); }
  listSandboxes(opts) { return this.call('sandbox.list', {}, opts); }
  removeSandbox(container_id, force = true, opts) { return this.call('sandbox.remove', { container_id, force }, opts); }
  startAgent(params, opts) { return this.call('agent.start', params, opts); }
  sendInput(params, opts) { return this.call('agent.input', params, opts); }
  approve(params, opts) { return this.call('agent.approve', params, opts); }
  switchModel(params, opts) { return this.call('agent.switch_model', params, opts); }
  cancelAgent(run_id, force = false, opts) { return this.call('agent.cancel', { run_id, force }, opts); }
  listAgents(env_id, opts) { return this.call('agent.list', env_id ? { env_id } : {}, opts); }

  // ---- Zero-Node Data Plane RPCs (FS, Browse, Resources, Exec)
  fsResolve(path, cwd, opts) { return this.call('fs.resolve', { path, cwd }, opts); }
  fsStat(target, opts) { return this.call('fs.stat', { target }, opts); }
  fsLstat(path, cwd, opts) { return this.call('fs.lstat', { path, cwd }, opts); }
  fsReadText(target, opts) { return this.call('fs.readText', { target }, opts); }
  fsReadBytes(target, maxBytes, opts) { return this.call('fs.readBytes', { target, maxBytes }, opts); }
  fsReadRange(target, offset, length, opts) { return this.call('fs.readRange', { target, offset, length }, opts); }
  fsList(target, opts) { return this.call('fs.list', { target }, opts); }
  fsWrite(target, content, expected, opts) { return this.call('fs.write', { target, content, expected }, opts); }
  fsWriteBytes(target, data_b64, overwrite = true, expectedMtimeMs, opts) {
    return this.call('fs.writeBytes', { target, data_b64, overwrite, ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}) }, opts);
  }
  fsEdit(target, edit, expectedVersion, opts) { return this.call('fs.edit', { target, edit, expectedVersion }, opts); }
  fsDelete(target, expectedVersion, opts) { return this.call('fs.delete', { target, expectedVersion }, opts); }
  fsMove(params, opts) { return this.call('fs.move', params, opts); }
  fsMkdir(path, exclusive = false, opts) { return this.call('fs.mkdir', { path, exclusive }, opts); }
  fsRename(from, to, noClobber = false, opts) { return this.call('fs.rename', { from, to, noClobber }, opts); }
  fsRemove(path, recursive = false, opts) { return this.call('fs.remove', { path, recursive }, opts); }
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
  execWhich(command, env, opts) { return this.call('exec.which', { command, env }, opts); }

  async attachAgent(run_id, last_seq = this.lastSeqOf(run_id)) {
    const res = await this.call('agent.attach', { run_id, last_seq });
    if (typeof res?.last_seq === 'number' && res.last_seq > this.lastSeqOf(run_id)) {
      this.lastSeqByRun.set(run_id, res.last_seq);
    }
    return res;
  }

  #emitAgentEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.run_id === 'string' && typeof ev.seq === 'number') {
      if (ev.seq > this.lastSeqOf(ev.run_id)) this.lastSeqByRun.set(ev.run_id, ev.seq);
      const cur = this.deliveredSeqByRun.get(ev.run_id) ?? 0;
      if (ev.seq > cur) this.deliveredSeqByRun.set(ev.run_id, ev.seq);
    }
    for (const listener of this.listeners) {
      try { listener(ev); } catch (err) { console.warn('daemon event listener error', err); }
    }
  }

  /** Attach a run while keeping each caller's history slice separate from the run's contiguous shared-subscriber stream (I11). */
  async attachAndReplay(run_id, fromSeq = this.lastSeqOf(run_id), { onAttached, onFlushed } = {}) {
    const hasDelivered = this.deliveredSeqByRun.has(run_id);
    const wireFromSeq = hasDelivered ? Math.min(fromSeq, this.deliveredSeqByRun.get(run_id)) : fromSeq;
    let st = this.reattachState.get(run_id);
    if (!st) {
      st = {
        active: 0, minFromSeq: wireFromSeq, succeededFromSeq: Infinity, maxLastSeq: 0,
        truncated: false, bySeq: new Map(), noSeq: [], onAttachedHooks: [], onFlushedHooks: [],
      };
      this.reattachState.set(run_id, st);
    }
    st.active += 1;
    if (wireFromSeq < st.minFromSeq) st.minFromSeq = wireFromSeq;
    let attached;
    try {
      attached = await this.call('agent.attach', { run_id, last_seq: wireFromSeq });
    } catch (err) {
      st.active -= 1;
      if (st.active === 0) this.#finishReattach(run_id, st);
      throw err;
    }
    if (attached?.truncated === true) st.truncated = true;
    if (typeof attached?.last_seq === 'number' && attached.last_seq > st.maxLastSeq) st.maxLastSeq = attached.last_seq;
    for (const raw of attached?.events ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      const ev = raw.run_id ? raw : { ...raw, run_id };
      if (typeof ev.seq === 'number') { if (!st.bySeq.has(ev.seq)) st.bySeq.set(ev.seq, ev); }
      else st.noSeq.push(ev);
    }
    if (wireFromSeq < st.succeededFromSeq) st.succeededFromSeq = wireFromSeq;
    if (onAttached) st.onAttachedHooks.push(ordered => onAttached(attached, ordered));
    if (onFlushed) st.onFlushedHooks.push(() => onFlushed(attached));
    st.active -= 1;
    if (st.active === 0) this.#finishReattach(run_id, st);
    if (wireFromSeq < fromSeq && Array.isArray(attached?.events)) {
      return { ...attached, events: attached.events.filter(e => typeof e?.seq !== 'number' || e.seq > fromSeq) };
    }
    return attached;
  }

  #finishReattach(run_id, st) {
    if (this.reattachState.get(run_id) === st) this.reattachState.delete(run_id);
    const hasDelivered = this.deliveredSeqByRun.has(run_id);
    const requiredFromSeq = hasDelivered ? this.deliveredSeqByRun.get(run_id) : st.minFromSeq;
    if (!Number.isFinite(st.succeededFromSeq) || (st.succeededFromSeq > requiredFromSeq && !st.truncated)) return;
    let maxKnown = st.maxLastSeq;
    for (const seq of st.bySeq.keys()) { if (seq > maxKnown) maxKnown = seq; }
    const initCursor = maxKnown > 0 ? Math.min(st.succeededFromSeq, maxKnown) : 0;
    const emitAfter = Math.max(hasDelivered ? this.deliveredSeqByRun.get(run_id) : 0, initCursor);
    const ordered = [
      ...[...st.bySeq.entries()].filter(([seq]) => seq > emitAfter).sort((a, b) => a[0] - b[0]).map(([, ev]) => ev),
      ...st.noSeq,
    ];
    if (st.truncated) {
      const seqs = ordered.map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
      const base = seqs.length > 0 ? Math.min(...seqs) - 1 : st.maxLastSeq;
      if (base > (this.deliveredSeqByRun.get(run_id) ?? 0)) this.deliveredSeqByRun.set(run_id, base);
    }
    if (maxKnown > this.lastSeqOf(run_id)) this.lastSeqByRun.set(run_id, maxKnown);
    if (!this.deliveredSeqByRun.has(run_id)) this.deliveredSeqByRun.set(run_id, initCursor);
    for (const hook of st.onAttachedHooks) hook(ordered);
    for (const ev of ordered) this.#emitAgentEvent(ev);
    for (const hook of st.onFlushedHooks) hook();
  }

  /** Reattach every surviving run for an environment after reconnect, preserving summary metadata & monotonic order (I11). */
  async attachActiveRuns(env_id, { fromSeqByRun, onAttached, onFlushed } = {}) {
    const { runs = [] } = await this.listAgents(env_id);
    const replayed = [];
    for (const run of runs) {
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
        const st = typeof msg.params.run_id === 'string' ? this.reattachState.get(msg.params.run_id) : undefined;
        if (st && st.active > 0) {
          if (typeof msg.params.seq === 'number') { if (!st.bySeq.has(msg.params.seq)) st.bySeq.set(msg.params.seq, msg.params); }
          else st.noSeq.push(msg.params);
        } else if (typeof msg.params.run_id !== 'string' || typeof msg.params.seq !== 'number' || msg.params.seq > (this.deliveredSeqByRun.get(msg.params.run_id) ?? 0)) {
          this.#emitAgentEvent(msg.params);
        }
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
    for (const listener of this.closeListeners) {
      try { listener(reason); } catch (err) { console.warn('daemon close listener error', err); }
    }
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
