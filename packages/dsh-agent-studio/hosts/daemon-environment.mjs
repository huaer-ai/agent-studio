// Zero-SSH, zero-Node dsh environment backed directly by Go Host Daemon RPC (Reverse WebSocket / UDS).
// Implements dsh FileSystem (incl. patchText), SubprocessRuntime (incl. Docker /workspace cwd mapping), and SandboxProvider.
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StudioError } from '../store.mjs';
import { applyHunksFallback, hostToContainerPath, mapSandboxPath, translateContainerCwd } from './daemon-paths.mjs';
import { DaemonSubprocess } from './daemon-subprocess.mjs';

export { applyHunksFallback, hostToContainerPath, mapSandboxPath, translateContainerCwd };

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

class DaemonFileSystem {
  constructor(daemon, { sandboxMode = 'off', hostRoot = null, applyPatchHunks = applyHunksFallback } = {}) {
    this.daemon = daemon;
    this.sandboxMode = sandboxMode;
    this.hostRoot = hostRoot ? posix.normalize(hostRoot) : null;
    this.applyPatchHunks = applyPatchHunks;
  }
  #mapSandboxPath(raw) {
    return mapSandboxPath(this.hostRoot, raw);
  }
  #rootOpt() {
    return this.sandboxMode === 'workspace-write' && this.hostRoot ? { root: this.hostRoot } : {};
  }
  #assertConfined(resolvedPath, signal) {
    if (this.sandboxMode !== 'workspace-write' || !this.hostRoot) return;
    const rel = posix.relative(this.hostRoot, posix.normalize(String(resolvedPath)));
    if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
      throw makeFsError(new Error(`path escapes sandbox root: ${resolvedPath}`), signal, 'FS_PERMISSION_DENIED');
    }
  }
  processPath(target) {
    const hostPath = String(target.targetKey);
    return this.sandboxMode === 'workspace-write' && this.hostRoot ? hostToContainerPath(this.hostRoot, hostPath) : hostPath;
  }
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
    const defaultCwd = this.sandboxMode === 'workspace-write' && this.hostRoot ? '/workspace' : (this.hostRoot ?? '/');
    const mappedPath = this.#mapSandboxPath(path);
    const mappedCwd = this.#mapSandboxPath(opts?.cwd ?? defaultCwd);
    const target = await this.#call(() => this.daemon.fsResolve(mappedPath, mappedCwd, { ...this.#rootOpt(), signal: opts?.signal }), opts?.signal);
    this.#assertConfined(target.targetKey, opts?.signal);
    return target;
  }
  async stat(target, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsStat(target, { ...this.#rootOpt(), signal }), signal);
    return res?.info ?? undefined;
  }
  async lstat(path, opts, signal) {
    const sig = signal ?? opts?.signal;
    const defaultCwd = this.sandboxMode === 'workspace-write' && this.hostRoot ? '/workspace' : (this.hostRoot ?? '/');
    const mappedPath = this.#mapSandboxPath(path);
    const mappedCwd = this.#mapSandboxPath(opts?.cwd ?? defaultCwd);
    if (this.sandboxMode === 'workspace-write' && this.hostRoot) {
      const candidate = posix.isAbsolute(mappedPath) ? posix.normalize(mappedPath) : posix.resolve(mappedCwd, mappedPath);
      this.#assertConfined(candidate, sig);
    }
    const res = await this.#call(() => this.daemon.fsLstat(mappedPath, mappedCwd, { ...this.#rootOpt(), signal: sig }), sig);
    return res?.info ?? undefined;
  }
  async readText(target, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsReadText(target, { ...this.#rootOpt(), signal }), signal);
    return res.text;
  }
  async streamText(target, signal) {
    const text = await this.readText(target, signal);
    return (async function* () {
      if (text.length > 0) yield text;
    })();
  }
  async readBytes(target, signal, maxBytes) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsReadBytes(target, maxBytes ?? 10 * 1024 * 1024, { ...this.#rootOpt(), signal }), signal);
    return Buffer.from(res.data_b64, 'base64');
  }
  async readByteRange(target, range, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsReadRange(target, range.offset, range.length, { ...this.#rootOpt(), signal }), signal);
    return Buffer.from(res.data_b64, 'base64');
  }
  async listDir(target, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const res = await this.#call(() => this.daemon.fsList(target, { ...this.#rootOpt(), signal }), signal);
    return res.entries ?? [];
  }
  writeText(target, content, expected, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    return this.#call(() => this.daemon.fsWrite(target, content, expected ?? null, { ...this.#rootOpt(), signal }), signal);
  }
  editText(target, edit, expected, signal) {
    this.#assertConfined(target?.targetKey ?? '', signal);
    const ver = typeof expected === 'string' ? expected : (expected?.version ?? '');
    return this.#call(() => this.daemon.fsEdit(target, edit, ver, { ...this.#rootOpt(), signal }), signal);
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
    this.#assertConfined(target?.targetKey ?? '', signal);
    const ver = typeof expected === 'string' ? expected : (expected?.version ?? '');
    return this.#call(() => this.daemon.fsDelete(target, ver, { ...this.#rootOpt(), signal }), signal);
  }
  async moveFile(source, destination, options = {}, signal) {
    this.#assertConfined(source?.targetKey ?? '', signal);
    this.#assertConfined(destination?.targetKey ?? '', signal);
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
    }, { ...this.#rootOpt(), signal }), signal);
  }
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
    close: async ({ preserveProcesses = false } = {}) => {
      if (closed) return;
      closed = true;
      unsubClose();
      if (!preserveProcesses) subprocess.close();
    },
  };
}
