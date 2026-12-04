// Zero-SSH, zero-Node dsh environment backed directly by Go Host Daemon RPC (Reverse WebSocket / UDS).
// Implements dsh FileSystem (incl. patchText), SubprocessRuntime (incl. Docker /workspace cwd mapping), and SandboxProvider.
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { StudioError } from '../store.mjs';

function makeFsError(err, signal, explicitCode) {
  if (signal?.aborted) {
    const e = new Error(err?.message ?? 'operation aborted', { cause: err });
    e.name = 'FsError';
    e.code = 'FS_ABORTED';
    return e;
  }
  const code = explicitCode ?? (typeof err?.fsCode === 'string' && err.fsCode.startsWith('FS_') ? err.fsCode : 'FS_IO_ERROR');
  const e = new Error(err?.message ?? String(err), { cause: err });
  e.name = 'FsError';
  e.code = code;
  return e;
}

/** Map a host workspace cwd into the Docker sandbox's /workspace mount (P0 #1). */
export function translateContainerCwd(hostRoot, cwd) {
  if (!cwd) return '/workspace';
  const cleanRoot = posix.normalize(hostRoot || '/');
  const cleanCwd = posix.normalize(cwd);
  if (cleanCwd === '/workspace' || cleanCwd.startsWith('/workspace/')) return cleanCwd;
  const rel = posix.relative(cleanRoot, cleanCwd);
  if (rel === '') return '/workspace';
  if (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel)) return posix.join('/workspace', rel);
  return '/workspace';
}

/** Built-in PatchHunk applier fallback when @deepseek-ai/dsh-fs-patch is not injected (unit tests). */
export function applyHunksFallback(before, hunks) {
  const lines = before.replace(/\r\n/g, '\n').split('\n');
  let cursor = 0;
  for (const hunk of hunks ?? []) {
    const oldLines = hunk.oldLines ?? [];
    const newLines = hunk.newLines ?? [];
    let searchStart = cursor;
    if (hunk.context) {
      const idx = lines.findIndex((l, i) => i >= cursor && l.includes(hunk.context));
      if (idx < 0) return { ok: false, failure: { hunkLineNumber: hunk.lineNumber ?? 0, stage: 'context' } };
      searchStart = idx;
    }
    let matchAt = -1;
    if (oldLines.length === 0) {
      matchAt = hunk.isEndOfFile ? lines.length : searchStart;
    } else {
      const start = hunk.isEndOfFile ? Math.max(0, lines.length - oldLines.length) : searchStart;
      for (let i = start; i <= lines.length - oldLines.length; i++) {
        let ok = true;
        for (let j = 0; j < oldLines.length; j++) {
          if (lines[i + j] !== oldLines[j]) { ok = false; break; }
        }
        if (ok) { matchAt = i; break; }
      }
    }
    if (matchAt < 0) return { ok: false, failure: { hunkLineNumber: hunk.lineNumber ?? 0, stage: 'oldLines' } };
    lines.splice(matchAt, oldLines.length, ...newLines);
    cursor = matchAt + newLines.length;
  }
  return { ok: true, after: lines.join('\n') };
}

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
    this.chunks.push(buf);
    this.stored += buf.length;
    if (this.stored > this.maxBytes) {
      this.lossy = true;
      const full = Buffer.concat(this.chunks);
      const tail = full.subarray(full.length - this.maxBytes);
      this.chunks = [tail];
      this.stored = tail.length;
    }
  }
  readFrom(offset = 0) {
    const base = this.total - this.stored;
    const start = Math.max(0, offset - base);
    const full = this.chunks.length === 0 ? Buffer.alloc(0) : (this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks));
    const slice = start >= full.length ? Buffer.alloc(0) : full.subarray(start);
    return {
      text: slice.toString('utf8'),
      nextOffset: this.total,
      lossy: this.lossy || offset < base,
    };
  }
}

class DaemonFileSystem {
  constructor(daemon, { sandboxMode = 'off', hostRoot = null, applyPatchHunks = applyHunksFallback } = {}) {
    this.daemon = daemon;
    this.sandboxMode = sandboxMode;
    this.hostRoot = hostRoot ? posix.normalize(hostRoot) : null;
    this.applyPatchHunks = applyPatchHunks;
  }
  #mapSandboxPath(raw) {
    if (!this.hostRoot || typeof raw !== 'string') return raw;
    if (raw === '/workspace') return this.hostRoot;
    if (raw.startsWith('/workspace/')) return posix.join(this.hostRoot, raw.slice('/workspace/'.length));
    return raw;
  }
  #assertConfined(resolvedPath, signal) {
    if (this.sandboxMode !== 'workspace-write' || !this.hostRoot) return;
    const rel = posix.relative(this.hostRoot, posix.normalize(String(resolvedPath)));
    if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
      throw makeFsError(new Error(`path escapes sandbox root: ${resolvedPath}`), signal, 'FS_PERMISSION_DENIED');
    }
  }
  processPath(target) { return String(target.targetKey); }
  fileUrl(target) { return pathToFileURL(this.processPath(target)).href; }
  contains(parent, child) {
    const rel = posix.relative(this.processPath(parent), this.processPath(child));
    return rel === '' || (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel));
  }
  async #call(fn, signal) {
    try { return await fn(); }
    catch (err) { throw makeFsError(err, signal); }
  }
  async resolve(path, opts) {
    const mappedPath = this.#mapSandboxPath(path);
    const mappedCwd = this.#mapSandboxPath(opts?.cwd ?? this.hostRoot ?? '/');
    const target = await this.#call(() => this.daemon.fsResolve(mappedPath, mappedCwd, { signal: opts?.signal }), opts?.signal);
    this.#assertConfined(target.targetKey, opts?.signal);
    return target;
  }
  async stat(target, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsStat(target, { signal }), signal);
    return res?.info ?? undefined;
  }
  async lstat(path, opts, signal) {
    const sig = signal ?? opts?.signal;
    const mappedPath = this.#mapSandboxPath(path);
    const mappedCwd = this.#mapSandboxPath(opts?.cwd ?? this.hostRoot ?? '/');
    if (this.sandboxMode === 'workspace-write' && this.hostRoot) {
      const candidate = posix.isAbsolute(mappedPath) ? posix.normalize(mappedPath) : posix.resolve(mappedCwd, mappedPath);
      this.#assertConfined(candidate, sig);
    }
    const res = await this.#call(() => this.daemon.fsLstat(mappedPath, mappedCwd, { signal: sig }), sig);
    return res?.info ?? undefined;
  }
  async readText(target, signal) {
    const res = await this.#call(() => this.daemon.fsReadText(target, { signal }), signal);
    return res.text;
  }
  async streamText(target, signal) {
    const text = await this.readText(target, signal);
    return (async function* () {
      if (text.length > 0) yield text;
    })();
  }
  async readBytes(target, signal, maxBytes) {
    const res = await this.#call(() => this.daemon.fsReadBytes(target, maxBytes ?? 10 * 1024 * 1024, { signal }), signal);
    return Buffer.from(res.data_b64, 'base64');
  }
  async readByteRange(target, range, signal) {
    const res = await this.#call(() => this.daemon.fsReadRange(target, range.offset, range.length, { signal }), signal);
    return Buffer.from(res.data_b64, 'base64');
  }
  async listDir(target, signal) {
    const res = await this.#call(() => this.daemon.fsList(target, { signal }), signal);
    return res.entries ?? [];
  }
  writeText(target, content, expected, signal) {
    return this.#call(() => this.daemon.fsWrite(target, content, expected ?? null, { signal }), signal);
  }
  editText(target, edit, expected, signal) {
    const ver = typeof expected === 'string' ? expected : (expected?.version ?? '');
    return this.#call(() => this.daemon.fsEdit(target, edit, ver, { signal }), signal);
  }
  async patchText(target, hunks, expected, signal) {
    const info = await this.stat(target, signal);
    if (!info) throw makeFsError(new Error(`cannot patch "${target.displayPath}": file not found`), signal, 'FS_STALE_VERSION');
    if (info.type !== 'file') throw makeFsError(new Error(`cannot patch "${target.displayPath}": not a regular file`), signal, 'FS_NOT_REGULAR_FILE');
    const ver = typeof expected === 'string' ? expected : expected?.version;
    if (ver && info.version !== ver) throw makeFsError(new Error('file changed since last read'), signal, 'FS_STALE_VERSION');
    const before = await this.readText(target, signal);
    const patched = this.applyPatchHunks(before, hunks);
    if (!patched.ok) {
      throw makeFsError(new Error(`cannot patch "${target.displayPath}": hunk at line ${patched.failure?.hunkLineNumber ?? 0} (${patched.failure?.stage ?? 'mismatch'}) does not match`), signal, 'FS_PATCH_MISMATCH');
    }
    const wr = await this.writeText(target, patched.after, { kind: 'replaceIfVersion', version: info.version }, signal);
    return { version: wr.version, before, after: patched.after };
  }
  deleteFile(target, expected, signal) {
    const ver = typeof expected === 'string' ? expected : (expected?.version ?? '');
    return this.#call(() => this.daemon.fsDelete(target, ver, { signal }), signal);
  }
  async moveFile(source, destination, options = {}, signal) {
    if (source.targetKey === destination.targetKey) {
      throw makeFsError(new Error(`cannot move "${source.displayPath}" to itself`), signal, 'FS_SAME_TARGET');
    }
    const srcVer = options?.expectedSource?.version ?? options?.expectedSourceVersion ?? '';
    if (Array.isArray(options?.hunks)) {
      const sInfo = await this.stat(source, signal);
      if (!sInfo || (srcVer && sInfo.version !== srcVer)) throw makeFsError(new Error('source changed since last read'), signal, 'FS_STALE_VERSION');
      const before = await this.readText(source, signal);
      const patched = this.applyPatchHunks(before, options.hunks);
      if (!patched.ok) throw makeFsError(new Error('patch hunk mismatch during moveFile'), signal, 'FS_PATCH_MISMATCH');
      const dstOutcome = await this.writeText(destination, patched.after, options.expectedDestination ?? null, signal);
      try {
        await this.deleteFile(source, { version: sInfo.version }, signal);
        return { sourceBefore: before, destination: dstOutcome, sourceDeleted: true };
      } catch (err) {
        return { sourceBefore: before, destination: dstOutcome, sourceDeleted: false, sourceFailure: { code: err?.code ?? 'FS_IO_ERROR', message: err?.message ?? String(err) } };
      }
    }
    return this.#call(() => this.daemon.fsMove({
      source,
      destination,
      expectedSourceVersion: srcVer,
      expectedDestination: options?.expectedDestination ?? null,
    }, { signal }), signal);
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
    this.startedReady = false;
    this.stdinQueue = [];
    this.stdinEnded = false;

    const stdio = spec.stdio ?? {};
    const outStream = new PassThrough();
    const errStream = new PassThrough();
    const inStream = new PassThrough();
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
        cleanup();
        finishStreams();
        doneRes.resolve({ exitCode: ev.exit_code ?? null, signal: ev.signal ?? null });
      }
    });

    const unsubClose = daemon.onClose(reason => {
      if (this.exited) return;
      this.exited = true;
      cleanup();
      finishStreams();
      doneRes.reject(new StudioError('channel-disconnected', reason));
    });

    const onAbort = () => this.terminate();
    spec.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { unsubEvent(); unsubClose(); spec.signal?.removeEventListener('abort', onAbort); };

    const flushStdin = () => {
      if (!this.startedReady || this.exited) return;
      while (this.stdinQueue.length > 0) {
        const item = this.stdinQueue.shift();
        void daemon.execStdin({ id: this.id, data_b64: item.b64, eof: item.eof }).catch(err => { void err; });
      }
    };

    if (this.stdin) {
      inStream.on('data', chunk => {
        this.stdinQueue.push({ b64: Buffer.from(chunk).toString('base64'), eof: false });
        flushStdin();
      });
      inStream.on('end', () => {
        if (this.stdinEnded) return;
        this.stdinEnded = true;
        this.stdinQueue.push({ b64: '', eof: true });
        flushStdin();
      });
    }

    const effectiveCwd = container_id ? translateContainerCwd(hostRoot, spec.cwd) : (spec.cwd ?? '/');
    this.started = daemon.execStart({
      id: this.id,
      argv: spec.argv,
      cwd: effectiveCwd,
      env: normalizeEnv(spec.env),
      ...(container_id ? { container_id } : {}),
      stdin_pipe: stdio.stdin === 'pipe',
    }, { signal: spec.signal }).then(res => {
      this.pid = res?.pid;
      this.startedReady = true;
      flushStdin();
    }).catch(err => {
      if (!this.exited) {
        this.exited = true;
        cleanup();
        finishStreams();
        doneRes.reject(err);
      }
    });
  }

  terminate() {
    if (this.exited) return;
    void this.daemon.execKill(this.id, this.spec.graceMs ?? 1500).catch(err => { void err; });
  }
  closeStreams() { this.stdin?.destroy(); this.stdout?.destroy(); this.stderr?.destroy(); }
  async waitForExit() { try { await this.done; } catch (err) { void err; } return true; }
}

class DaemonSubprocess {
  constructor(daemon, { container_id, root } = {}) {
    this.daemon = daemon;
    this.container_id = container_id;
    this.root = root;
    this.live = new Set();
  }
  async resolveExecutable(command, env, signal) {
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
    void handle.done.finally(() => this.live.delete(handle)).catch(err => { void err; });
    return handle;
  }
  async spawnTerminal(spec) {
    const proc = this.spawn({
      argv: spec.argv?.length ? spec.argv : ['/bin/bash', '-i'],
      cwd: spec.cwd ?? '/',
      env: { TERM: spec.terminalType ?? 'xterm-256color', ...(spec.env ?? {}) },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.graceMs ?? 1500,
      signal: spec.signal,
    });
    const output = new PassThrough();
    proc.stdout?.pipe(output, { end: false });
    proc.stderr?.pipe(output, { end: false });
    void proc.streamsClosed.then(() => { if (!output.writableEnded) output.end(); });
    await proc.started;
    return {
      pid: proc.pid ?? 1,
      output,
      done: proc.done,
      resize: async () => {},
      write: async data => { if (!proc.exited) proc.stdin?.write(data); },
      inspectForeground: async () => undefined,
      inspectActivity: async () => ({ active: !proc.exited }),
      signalForeground: async () => proc.pid ?? 1,
      terminate: async () => { proc.terminate(); await proc.waitForExit(); output.destroy(); },
    };
  }
  close() { for (const handle of this.live) handle.terminate(); this.live.clear(); }
}

/**
 * SandboxProvider over Go Host Daemon: Docker --network none sandboxes achieve 'full' container isolation;
 * bare-host environments (EnvironmentKind.host) are explicitly unisolated per kernel K2 ('partial').
 */
class DaemonSandbox {
  constructor({ container_id } = {}) { this.container_id = container_id; }
  async confine(argv, _policy, signal) {
    signal?.throwIfAborted();
    return { argv, enforcement: this.container_id ? 'full' : 'partial', denialSignatures: [], runnerFailureRules: [] };
  }
}

/** Open a zero-SSH, zero-Node dsh environment on a host with a live Go Host Daemon connection. */
export function openDaemonEnvironment({ daemon, host_id, root, key, generation, container_id, applyPatchHunks }) {
  const fs = new DaemonFileSystem(daemon, { sandboxMode: container_id ? 'workspace-write' : 'off', hostRoot: container_id ? root : null, applyPatchHunks });
  const subprocess = new DaemonSubprocess(daemon, { container_id, root });
  const sandbox = new DaemonSandbox({ container_id });
  const lost = Promise.withResolvers();
  let closed = false;
  const unsubClose = daemon.onClose(reason => {
    if (closed) return;
    lost.resolve(new StudioError('channel-disconnected', reason));
  });
  return {
    key, host_id, generation, root,
    isolation: container_id ? 'docker-sandbox' : 'none',
    fs, subprocess, sandbox, daemon,
    lost: lost.promise,
    close: async () => {
      if (closed) return;
      closed = true;
      unsubClose();
      subprocess.close();
    },
  };
}
