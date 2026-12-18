// Zero-SSH, zero-Node SubprocessRuntime & Linux PTY handle backed by Go Host Daemon exec.* RPCs.
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { StudioError } from '../store.mjs';
import { translateContainerCwd } from './daemon-paths.mjs';

/**
 * Head-preserving bounded output collector (#54): retains bytes [0..maxBytes) matching SSH CollectedStream
 * so structured Git headers (# branch.head, diff --git, OID records) stay intact when output exceeds maxBytes,
 * and decodes UTF-8 across chunk boundaries with StringDecoder.
 */
class BoundedCollector {
  constructor(maxBytes) {
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.chunks = [];
    this.stored = 0;
    this.total = 0;
    this.lossy = false;
  }
  push(buf) {
    this.total += buf.length;
    if (this.maxBytes === 0) {
      if (buf.length > 0) this.lossy = true;
      return;
    }
    const remaining = this.maxBytes - this.stored;
    if (remaining <= 0) {
      if (buf.length > 0) this.lossy = true;
      return;
    }
    if (buf.length > remaining) {
      this.chunks.push(buf.subarray(0, remaining));
      this.stored += remaining;
      this.lossy = true;
      return;
    }
    this.chunks.push(buf);
    this.stored += buf.length;
  }
  readFrom(offset = 0) {
    const start = Math.max(0, offset);
    const full = this.chunks.length === 0 ? Buffer.alloc(0) : (this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks));
    const slice = start >= full.length ? Buffer.alloc(0) : full.subarray(start);
    const dec = new StringDecoder('utf8');
    // Trim incomplete trailing UTF-8 sequence when truncated mid-character so callers never see stray U+FFFD at cut boundary.
    const text = this.lossy ? dec.write(slice) : (dec.write(slice) + dec.end());
    return {
      text,
      nextOffset: this.stored,
      lossy: this.lossy || offset > this.stored,
    };
  }
}

function normalizeEnv(env) {
  if (!env || typeof env !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(env)) out[k] = v === undefined ? null : (v === null ? null : String(v));
  return out;
}

class DaemonProcess {
  constructor(daemon, spec, container_id, hostRoot) {
    this.daemon = daemon;
    this.spec = spec;
    this.id = `exec-${randomUUID()}`;
    this.exited = false;
    this.remoteExited = false;
    this.terminating = false;
    this.startedReady = false;
    this.stdinError = null;

    const stdio = spec.stdio ?? {};
    const outStream = new PassThrough();
    const errStream = new PassThrough();
    const inStream = new Writable({
      write: (chunk, _enc, cb) => {
        Promise.resolve(this.started)
          .then(() => {
            if (this.exited) throw new StudioError('stdin-closed', 'process already exited');
            return daemon.execStdin({ id: this.id, data_b64: Buffer.from(chunk).toString('base64'), eof: false });
          })
          .then(() => cb(), err => { this.stdinError = err; cb(err); });
      },
      final: cb => {
        Promise.resolve(this.started)
          .then(() => {
            if (this.exited) return;
            return daemon.execStdin({ id: this.id, data_b64: '', eof: true });
          })
          .then(() => cb(), err => { this.stdinError = err; cb(err); });
      },
    });
    this.stdin = stdio.stdin === 'pipe' ? inStream : undefined;
    this.stdout = stdio.stdout === 'pipe' ? outStream : undefined;
    this.stderr = stdio.stderr === 'pipe' ? errStream : undefined;
    for (const s of [inStream, outStream, errStream]) s.on('error', err => { void err; });

    this.outCollector = (stdio.stdout && typeof stdio.stdout === 'object') ? new BoundedCollector(stdio.stdout.maxBytes) : undefined;
    this.errCollector = (stdio.stderr && typeof stdio.stderr === 'object') ? new BoundedCollector(stdio.stderr.maxBytes) : undefined;
    this.collected = {
      ...(this.outCollector ? { stdout: this.outCollector } : {}),
      ...(this.errCollector ? { stderr: this.errCollector } : {}),
    };

    const doneRes = Promise.withResolvers();
    const closedRes = Promise.withResolvers();
    this.done = doneRes.promise;
    this.streamsClosed = closedRes.promise;
    this.done.catch(err => { void err; });

    const finishStreams = () => {
      if (!outStream.writableEnded) outStream.end();
      if (!errStream.writableEnded) errStream.end();
      closedRes.resolve();
    };

    const unsubEvent = daemon.onNotification('exec.event', ev => {
      if (!ev || ev.id !== this.id) return;
      if (ev.kind === 'stdout' && ev.data_b64) {
        const chunk = Buffer.from(ev.data_b64, 'base64');
        if (this.outCollector) this.outCollector.push(chunk);
        else if (stdio.stdout === 'pipe') outStream.write(chunk);
        else if (stdio.stdout === 'inherit') process.stdout.write(chunk);
      } else if (ev.kind === 'stderr' && ev.data_b64) {
        const chunk = Buffer.from(ev.data_b64, 'base64');
        if (this.errCollector) this.errCollector.push(chunk);
        else if (stdio.stderr === 'pipe') errStream.write(chunk);
        else if (stdio.stderr === 'inherit') process.stderr.write(chunk);
      } else if (ev.kind === 'exit') {
        this.exited = true;
        this.remoteExited = true;
        cleanup();
        finishStreams();
        doneRes.resolve({ exitCode: ev.exit_code ?? null, signal: ev.signal ?? null });
      }
    });

    const unsubClose = daemon.onClose(reason => {
      if (this.exited) return;
      this.exited = true;
      this.remoteExited = true;
      cleanup();
      finishStreams();
      doneRes.reject(new StudioError('channel-disconnected', reason));
    });

    const onAbort = () => this.terminate();
    spec.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { unsubEvent(); unsubClose(); spec.signal?.removeEventListener('abort', onAbort); };

    const failStart = err => {
      if (!this.exited) {
        this.exited = true;
        cleanup();
        finishStreams();
        doneRes.reject(err);
      }
      throw err;
    };

    const effectiveCwd = container_id ? translateContainerCwd(hostRoot, spec.cwd) : (spec.cwd ?? '/');
    this.started = daemon.execStart({
      id: this.id,
      argv: spec.argv,
      cwd: effectiveCwd,
      env: normalizeEnv(spec.env),
      ...(container_id ? { container_id } : {}),
      stdin_pipe: stdio.stdin === 'pipe',
      ...(spec.pty ? { pty: true, cols: spec.cols ?? 80, rows: spec.rows ?? 24 } : {}),
    }, { signal: spec.signal }).then(res => {
      if (!Number.isInteger(res?.pid) || res.pid <= 0) {
        throw new StudioError('terminal-start-failed', 'daemon did not return a valid process PID');
      }
      this.pid = res.pid;
      this.startedReady = true;
      return res;
    }).catch(failStart);
    // Suppress unhandled rejection for plain spawn() callers that only await handle.done;
    // spawnTerminal() awaits this.started directly and observes startup failure immediately (#13).
    this.started.catch(err => { void err; });
  }

  terminate() {
    if (this.remoteExited || this.terminating) return;
    this.terminating = true;
    // B2: wait for exec.start to settle before sending exec.kill so kill cannot race ahead of start on the wire.
    void Promise.resolve(this.started)
      .catch(err => { void err; })
      .then(() => {
        if (this.remoteExited) return;
        return this.daemon.execKill(this.id, this.spec.graceMs ?? 1500);
      })
      .catch(err => { void err; });
  }
  closeStreams() { this.stdin?.destroy(); this.stdout?.destroy(); this.stderr?.destroy(); }
  async waitForExit() { try { await this.done; } catch (err) { void err; } return true; }
}

export class DaemonSubprocess {
  constructor(daemon, { container_id, root } = {}) {
    this.daemon = daemon;
    this.container_id = container_id;
    this.root = root;
    this.live = new Set();
  }
  async resolveExecutable(command, env, signal) {
    if (this.container_id) {
      const cmd = String(command ?? '');
      if (cmd && !/[\u0000\r\n]/.test(cmd)) {
        const script = 'case "$1" in */*) [ -f "$1" ] && [ -x "$1" ] && printf "%s\\n" "$1" && exit 0; exit 1 ;; esac; IFS=:; for d in $PATH; do [ -n "$d" ] || d=.; [ -f "$d/$1" ] && [ -x "$d/$1" ] && printf "%s\\n" "$d/$1" && exit 0; done; exit 1';
        const handle = this.spawn({
          argv: ['/bin/sh', '-c', script, 'which', cmd],
          cwd: '/workspace',
          env,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 1024 } },
          signal,
        });
        const exit = await handle.done;
        const found = handle.collected.stdout.readFrom(0).text.trim().split('\n')[0]?.trim() ?? '';
        if (exit?.exitCode === 0 && found) return found;
      }
      const err = new Error(`executable not found in sandbox container: ${command}`);
      err.name = 'SubprocessExecutableNotFoundError';
      err.code = 'SUBPROCESS_EXECUTABLE_NOT_FOUND';
      throw err;
    }
    const res = await this.daemon.execWhich(command, normalizeEnv(env), { signal });
    if (!res?.path) {
      const err = new Error(`executable not found on host: ${command}`);
      err.name = 'SubprocessExecutableNotFoundError';
      err.code = 'SUBPROCESS_EXECUTABLE_NOT_FOUND';
      throw err;
    }
    return res.path;
  }
  async terminalEnvironment() { return { platform: 'posix', defaultShell: '/bin/bash' }; }
  spawn(spec) {
    spec.signal?.throwIfAborted();
    const handle = new DaemonProcess(this.daemon, spec, this.container_id, this.root);
    this.live.add(handle);
    const drop = () => { this.live.delete(handle); };
    handle.done.then(drop, drop);
    return handle;
  }
  async spawnTerminal(spec) {
    const cols = Number.isInteger(spec.cols) && spec.cols > 0 ? spec.cols : 80;
    const rows = Number.isInteger(spec.rows) && spec.rows > 0 ? spec.rows : 24;
    const proc = this.spawn({
      argv: spec.argv?.length ? spec.argv : ['/bin/bash', '-i'],
      cwd: spec.cwd ?? '/',
      env: { TERM: spec.terminalType ?? 'xterm-256color', ...(spec.env ?? {}) },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      pty: true,
      cols,
      rows,
      graceMs: spec.graceMs ?? 1500,
      signal: spec.signal,
    });
    const output = new PassThrough();
    proc.stdout?.pipe(output, { end: false });
    proc.stderr?.pipe(output, { end: false });
    void proc.streamsClosed.then(() => { if (!output.writableEnded) output.end(); });
    try {
      await proc.started;
    } catch (err) {
      output.destroy();
      throw err;
    }
    let activityRevision = 0;
    let activityKey = '';
    const inspectForeground = async () => {
      if (proc.exited) return undefined;
      try {
        const info = await this.daemon.execForeground(proc.id);
        const pgid = info?.process_group_id ?? info?.pid;
        if (!Number.isInteger(pgid) || pgid <= 0) return undefined;
        return { processGroupId: pgid, inputWaiting: info?.input_waiting === true };
      } catch (err) {
        if (proc.exited || /not found|already exited|unsupported/i.test(err?.message ?? '')) return undefined;
        throw err;
      }
    };
    return {
      pid: proc.pid,
      output,
      done: proc.done,
      resize: async (nextCols, nextRows) => {
        if (proc.exited) throw new StudioError('terminal-exited', 'terminal process has already exited');
        await this.daemon.execResize(proc.id, nextCols, nextRows);
      },
      write: async data => {
        if (proc.exited) throw new StudioError('terminal-exited', 'terminal process has already exited');
        activityRevision += 1;
        await new Promise((resolve, reject) => proc.stdin.write(data, err => (err ? reject(err) : resolve())));
      },
      inspectForeground,
      inspectActivity: async () => {
        let state = 'unknown';
        let fgId = 0;
        if (!proc.exited) {
          const fg = await inspectForeground().catch(err => { void err; return undefined; });
          if (fg) {
            fgId = fg.processGroupId;
            if (fg.processGroupId !== proc.pid) state = 'busy';
          }
        }
        const key = `${state}:${fgId}:${proc.exited ? 1 : 0}`;
        if (key !== activityKey) { activityKey = key; activityRevision += 1; }
        return { state, revision: activityRevision };
      },
      signalForeground: async (signal = 'SIGINT') => {
        if (proc.exited) throw new StudioError('terminal-exited', 'terminal process has already exited');
        activityRevision += 1;
        const res = await this.daemon.execSignal(proc.id, signal);
        return res.pid;
      },
      terminate: async () => { proc.terminate(); await proc.waitForExit(); output.destroy(); },
    };
  }
  close() { for (const handle of this.live) handle.terminate(); this.live.clear(); }
}
