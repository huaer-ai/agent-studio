// Control-plane JSON-RPC 2.0 NDJSON client for contract.daemon_rpc (daemon/proto/daemon-rpc.v1.json).
// Speaks to Go Host Daemon over either a Unix Domain Socket (local/tunneled) or stdio pipes (SSH child).
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { StudioError } from '../store.mjs';

export const DAEMON_RPC_PROTOCOL = '1.0.0';

/**
 * Stateful JSON-RPC 2.0 client tracking per-run monotonic last_seq so reconnects
 * call agent.attach(last_seq) seamlessly without losing events (I11).
 */
export class DaemonClient {
  constructor({ input, output, close = () => {} }) {
    this.input = input;
    this.output = output;
    this.closeImpl = close;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.lastSeqByRun = new Map();
    this.closed = false;

    this.reader = createInterface({ input: this.input, crlfDelay: Infinity });
    this.reader.on('line', line => this.#onLine(line));
    this.input.once('close', () => this.#onClosed('daemon-disconnected'));
    this.input.once('error', err => this.#onClosed(err?.message ?? 'daemon-io-error'));
    if (this.output !== this.input && typeof this.output?.once === 'function') {
      this.output.once('error', err => this.#onClosed(err?.message ?? 'daemon-io-error'));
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
        try { child.stdin.end(); } catch { /* already closed */ }
      },
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  lastSeqOf(runId) {
    return this.lastSeqByRun.get(runId) ?? 0;
  }

  call(method, params, { timeoutMs = 30000 } = {}) {
    if (this.closed) return Promise.reject(new StudioError('daemon-disconnected', 'daemon connection closed'));
    const id = this.nextId++;
    const frame = params === undefined
      ? { jsonrpc: '2.0', id, method }
      : { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new StudioError('daemon-timeout', `daemon_rpc ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      this.output.write(`${JSON.stringify(frame)}\n`);
    });
  }

  info() { return this.call('daemon.info'); }
  syncProfile(params) { return this.call('profile.sync', params); }
  egressStatus() { return this.call('egress.status'); }
  createSandbox(params) { return this.call('sandbox.create', params); }
  inspectSandbox(container_id) { return this.call('sandbox.inspect', { container_id }); }
  listSandboxes() { return this.call('sandbox.list', {}); }
  removeSandbox(container_id, force = true) { return this.call('sandbox.remove', { container_id, force }); }
  startAgent(params) { return this.call('agent.start', params); }
  sendInput(params) { return this.call('agent.input', params); }
  approve(params) { return this.call('agent.approve', params); }
  switchModel(params) { return this.call('agent.switch_model', params); }
  cancelAgent(run_id, force = false) { return this.call('agent.cancel', { run_id, force }); }
  listAgents(env_id) { return this.call('agent.list', env_id ? { env_id } : {}); }

  async attachAgent(run_id, last_seq = this.lastSeqOf(run_id)) {
    const res = await this.call('agent.attach', { run_id, last_seq });
    if (typeof res?.last_seq === 'number' && res.last_seq > this.lastSeqOf(run_id)) {
      this.lastSeqByRun.set(run_id, res.last_seq);
    }
    return res;
  }

  /** Reattach every surviving run for an environment after reconnect, replaying seq > last_seq (I11). */
  async attachActiveRuns(env_id) {
    const { runs = [] } = await this.listAgents(env_id);
    const replayed = [];
    for (const run of runs) {
      replayed.push(await this.attachAgent(run.run_id, this.lastSeqOf(run.run_id)));
    }
    return replayed;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.reader.close();
    this.closeImpl();
    this.#rejectAll('daemon-closed');
  }

  #onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.method === 'agent.event' && msg.params) {
      const ev = msg.params;
      if (typeof ev.run_id === 'string' && typeof ev.seq === 'number') {
        if (ev.seq > this.lastSeqOf(ev.run_id)) this.lastSeqByRun.set(ev.run_id, ev.seq);
      }
      for (const listener of this.listeners) {
        try { listener(ev); } catch (err) { console.warn('daemon event listener error', err); }
      }
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new StudioError('daemon-rpc-error', `${entry.method}: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  #onClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    this.#rejectAll(reason);
  }

  #rejectAll(reason) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new StudioError('daemon-disconnected', reason));
    }
    this.pending.clear();
  }
}
