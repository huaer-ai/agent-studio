// Zero-Node implementation of Sidebar file operations (`operate`) and streaming uploads (`DaemonUpload`)
// executed directly over Go Host Daemon `fs.*` RPCs — zero SSH and zero Node.js required on host.
import { posix } from 'node:path';
import { StudioError, requireThat } from '../store.mjs';

function mapDaemonFsError(err, fallback = 'fs-error') {
  if (err instanceof StudioError && err.code !== 'daemon-rpc-error') return err;
  const code = err?.fsCode;
  if (code === 'FS_NOT_FOUND') return new StudioError('not-found', err.message);
  if (code === 'FS_CONFLICT' || code === 'FS_ALREADY_EXISTS') return new StudioError('fs-conflict', err.message);
  if (code === 'FS_PERMISSION_DENIED') return new StudioError('permission-denied', err.message);
  if (code === 'FS_IS_DIRECTORY') return new StudioError('fs-directory', err.message);
  if (code && !code.startsWith('FS_')) return new StudioError(code, err.message);
  return new StudioError(fallback, err?.message ?? 'the operation failed');
}

// A newer Studio may connect to an older daemon. Only JSON-RPC method-not-found
// opts a live connection out of this extension. Never retry an I/O/policy failure.
const missingMethods = new WeakMap();
async function tryWorkspaceMethod(daemon, method, params, signal) {
  if (typeof daemon[method] !== 'function' || missingMethods.get(daemon)?.has(method)) return undefined;
  try {
    const result = await daemon[method](params, { signal });
    requireThat(result !== null && typeof result === 'object', 'fs-error', 'invalid workspace RPC result');
    return result;
  } catch (err) {
    if (err?.rpcCode !== -32601) throw mapDaemonFsError(err);
    let absent = missingMethods.get(daemon);
    if (!absent) missingMethods.set(daemon, absent = new Set());
    absent.add(method);
    return undefined;
  }
}

export function tryDaemonWorkspaceList(daemon, root, path, limit, strictRoot, signal) {
  return tryWorkspaceMethod(daemon, 'fsWorkspaceList', { root, path, limit, strictRoot }, signal);
}

function normalRel(relative) {
  requireThat(typeof relative === 'string' && !relative.includes('\0') && !/[\n\r]/.test(relative) && relative.length <= 4096, 'invalid-path');
  const trimmed = relative.replace(/\/+$/, '') || '.';
  const norm = posix.normalize(trimmed);
  requireThat(!norm.startsWith('/') && norm !== '..' && !norm.startsWith('../'), 'outside-workspace', 'the path leaves the workspace');
  return norm === '.' ? '' : norm;
}

function validName(name) {
  requireThat(typeof name === 'string' && /^[^/\0\n\r]{1,200}$/.test(name) && name !== '.' && name !== '..', 'invalid-name');
  return name;
}

function inside(rootKey, targetKey) {
  const rel = posix.relative(rootKey, targetKey);
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel));
}

function overlongLine(text, probe, limit) {
  const end = Math.min(text.length, probe);
  let start = 0;
  while (start < end) {
    const nl = text.indexOf('\n', start);
    const stop = nl === -1 || nl > end ? end : nl;
    if (stop - start >= limit) return true;
    if (nl === -1 || nl >= end) return false;
    start = nl + 1;
  }
  return false;
}

function decodeUtf8Strict(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { return undefined; }
}

async function resolveInside(daemon, root, rel, signal, strictRoot = false) {
  requireThat(typeof root === 'string' && root.startsWith('/'), 'invalid-path', 'managed workspace root is required');
  const rootOpt = { root };
  const rootTarget = await daemon.fsResolve('.', root, { ...rootOpt, signal });
  if (strictRoot) requireThat(posix.relative(root, rootTarget.targetKey) === '', 'outside-workspace', 'the sandbox root is not canonical');
  const target = rel === '' ? rootTarget : await daemon.fsResolve(rel, root, { ...rootOpt, signal });
  requireThat(inside(rootTarget.targetKey, target.targetKey), 'outside-workspace', 'the path resolves outside the workspace');
  return { rootTarget, target };
}

/**
 * Execute one Sidebar file operation (`read`, `readPage`, `stat`, `rename`, `mkdir`, `createFile`,
 * `remove`, `write` with strong CAS `expectedMtimeMs`, `search`) via Go Host Daemon with zero Node.js.
 */
export async function operateViaDaemon(daemon, root, operation, { input, signal, strictRoot = false } = {}) {
  requireThat(typeof root === 'string' && root.startsWith('/'), 'invalid-path', 'managed workspace root is required');
  const op = operation.op;
  const rootOpt = { root };
  try {
    if (op === 'stat') {
      const rel = normalRel(operation.path);
      requireThat(rel !== '', 'invalid-path');
      const { target } = await resolveInside(daemon, root, rel, signal, strictRoot);
      const res = await daemon.fsStat(target, { ...rootOpt, signal });
      requireThat(res?.info != null, 'not-found');
      const info = res.info;
      return { isFile: info.type === 'file', isDirectory: info.type === 'directory', size: info.size ?? 0, mtimeMs: info.mtimeMs ?? 0, ...(info.version ? { version: info.version } : {}) };
    }

    if (op === 'realpath') {
      const rel = normalRel(operation.path);
      if (rel === '') return { path: '' };
      try {
        const { rootTarget, target } = await resolveInside(daemon, root, rel, signal, strictRoot);
        const resolvedRel = posix.relative(rootTarget.targetKey, target.targetKey);
        return { path: resolvedRel === '.' ? '' : resolvedRel };
      } catch (err) {
        const mapped = mapDaemonFsError(err);
        if (mapped.code !== 'not-found') throw mapped;
        for (let d = posix.dirname(rel); d && d !== '.'; d = posix.dirname(d)) {
          try { await resolveInside(daemon, root, d, signal, strictRoot); break; }
          catch (aErr) { const m = mapDaemonFsError(aErr); if (m.code !== 'not-found') throw m; }
        }
        return { path: rel };
      }
    }

    if (op === 'read') {
      const rel = normalRel(operation.path);
      requireThat(rel !== '', 'invalid-path');
      const headLen = operation.head ?? 4096, maxEditable = operation.maxEditable ?? 5 * 1024 * 1024;
      const combined = await tryWorkspaceMethod(daemon, 'fsWorkspaceRead', { root, path: rel, maxEditable, head: headLen, strictRoot }, signal);
      let target, info;
      if (combined === undefined) {
        ({ target } = await resolveInside(daemon, root, rel, signal, strictRoot));
        // On older daemons avoid a blocking byte read of a FIFO or other special file.
        info = (await daemon.fsStat(target, { ...rootOpt, signal }))?.info;
        requireThat(info != null, 'not-found');
        if (info.type === 'directory') throw new StudioError('fs-directory', `"${rel}" is a directory`);
        requireThat(info.type === 'file', 'not-a-file', 'expected a regular file');
      } else {
        info = combined.info;
        requireThat(info?.type === 'file' && Number.isSafeInteger(info.size) && info.size >= 0 && typeof info.version === 'string' && typeof combined.data_b64 === 'string', 'fs-error', 'invalid workspace read result');
      }
      const size = info.size ?? 0, mtimeMs = info.mtimeMs ?? 0, ver = info.version ? { version: info.version } : {};
      if (size > maxEditable) {
        const headB64 = combined ? combined.data_b64 : (await daemon.fsReadRange(target, 0, headLen, { ...rootOpt, signal })).data_b64;
        return { kind: 'too-large', size, mtimeMs, ...ver, head: headB64, reason: 'size' };
      }
      const encoded = combined ? combined.data_b64 : (await daemon.fsReadBytes(target, size + 1, { ...rootOpt, signal })).data_b64;
      const bytes = Buffer.from(encoded, 'base64');
      if (combined) requireThat(bytes.length === size, 'fs-error', 'incomplete workspace read');

      const head = bytes.subarray(0, headLen).toString('base64');
      if (bytes.subarray(0, 8000).includes(0)) return { kind: 'binary', size, mtimeMs, ...ver, head };
      let text = decodeUtf8Strict(bytes);
      if (text === undefined) return { kind: 'binary', size, mtimeMs, ...ver, head };
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      if (overlongLine(text, operation.lineProbe ?? 65536, operation.maxLine ?? 20000)) {
        return { kind: 'too-large', size, mtimeMs, ...ver, head, reason: 'line' };
      }
      return { kind: 'text', content: text, size, mtimeMs, ...ver };
    }

    if (op === 'readPage') {
      const rel = normalRel(operation.path);
      requireThat(rel !== '', 'invalid-path');
      const { target } = await resolveInside(daemon, root, rel, signal, strictRoot);
      const info = (await daemon.fsStat(target, { ...rootOpt, signal }))?.info;
      requireThat(info != null, 'not-found');
      if (info.type === 'directory') throw new StudioError('fs-directory', `"${rel}" is a directory`);
      requireThat(info.type === 'file', 'not-a-file', 'expected a regular file');
      const size = info.size ?? 0, mtimeMs = info.mtimeMs ?? 0;
      const offset = Math.max(0, Math.floor(Number(operation.offset) || 0));
      if (offset >= size) return { kind: 'text', text: '', offset, nextOffset: size, eof: true, size, mtimeMs, encoding: 'utf8' };
      const pageBytes = operation.pageBytes ?? 128 * 1024;
      let win = Buffer.from((await daemon.fsReadRange(target, offset, Math.min(pageBytes, size - offset), { ...rootOpt, signal })).data_b64, 'base64');
      let next = offset + win.length;
      if (next < size) {
        const last = win.lastIndexOf(0x0A);
        if (last >= 0) { win = win.subarray(0, last + 1); next = offset + last + 1; }
        else {
          let end = win.length;
          while (end > 0 && (win[end - 1] & 0xC0) === 0x80) end--;
          if (end > 0 && win[end - 1] >= 0xC0) end--;
          if (end > 0) { win = win.subarray(0, end); next = offset + end; }
        }
      }
      return { kind: 'text', text: new TextDecoder('utf-8').decode(win), offset, nextOffset: next, eof: next >= size, size, mtimeMs, encoding: 'utf8' };
    }

    if (op === 'write') {
      const rel = normalRel(operation.path);
      requireThat(rel !== '', 'invalid-path');
      const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
      if (operation.maxBytes && buf.length > operation.maxBytes) throw new StudioError('too-large', 'file exceeds write limit');
      const expectedMtimeMs = (operation.expectedMtimeMs !== undefined && operation.expectedMtimeMs !== null) ? operation.expectedMtimeMs : undefined;
      const expectedVersion = typeof operation.expectedVersion === 'string' && operation.expectedVersion ? operation.expectedVersion : undefined;
      const combined = await tryWorkspaceMethod(daemon, 'fsWorkspaceWrite', {
        root,
        path: rel,
        data_b64: buf.toString('base64'),
        maxBytes: operation.maxBytes ?? 0,
        ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
        ...(expectedVersion ? { expectedVersion } : {}),
        strictRoot,
      }, signal);
      if (combined !== undefined) {
        requireThat(combined.type === 'file' && typeof combined.version === 'string', 'fs-error', 'invalid workspace write result');
        return { mtimeMs: combined.mtimeMs ?? Date.now(), version: combined.version, size: combined.size ?? buf.length };
      }
      const { target } = await resolveInside(daemon, root, rel, signal, strictRoot);
      const existing = (await daemon.fsStat(target, { ...rootOpt, signal }))?.info;
      let outBuf = buf;
      if (existing) {
        requireThat(existing.type === 'file', 'not-a-file', 'that is not a regular file');
        const sample = Buffer.from((await daemon.fsReadRange(target, 0, Math.min(65536, existing.size ?? 0), { ...rootOpt, signal })).data_b64, 'base64');
        const bom = sample.length >= 3 && sample[0] === 0xEF && sample[1] === 0xBB && sample[2] === 0xBF;
        const latin = sample.toString('latin1');
        const crlf = (latin.match(/\r\n/g) ?? []).length, lf = (latin.match(/(?<!\r)\n/g) ?? []).length;
        let text = buf.toString('utf8');
        if (crlf > lf && !text.includes('\r')) text = text.replace(/\n/g, '\r\n');
        outBuf = Buffer.concat([bom ? Buffer.from([0xEF, 0xBB, 0xBF]) : Buffer.alloc(0), Buffer.from(text, 'utf8')]);
      }
      const saved = await daemon.fsWriteBytes(target, outBuf.toString('base64'), true, expectedMtimeMs, { ...rootOpt, signal, ...(expectedVersion ? { expectedVersion } : {}) });
      return { mtimeMs: saved.mtimeMs ?? Date.now(), ...(saved.version ? { version: saved.version } : {}), size: outBuf.length };
    }

    if (op === 'mkdir') {
      const dir = normalRel(operation.path ?? ''), name = validName(operation.name);
      const { target } = await resolveInside(daemon, root, dir === '' ? name : `${dir}/${name}`, signal, strictRoot);
      await daemon.fsMkdir(target.targetKey, true, { ...rootOpt, signal });
      return { path: dir === '' ? name : `${dir}/${name}` };
    }

    if (op === 'createFile') {
      const dir = normalRel(operation.path ?? ''), name = validName(operation.name);
      const rel = dir === '' ? name : `${dir}/${name}`;
      const { target } = await resolveInside(daemon, root, rel, signal, strictRoot);
      await daemon.fsWriteBytes(target, '', false, undefined, { ...rootOpt, signal });
      return { path: rel };
    }

    if (op === 'rename') {
      const rel = normalRel(operation.path), name = validName(operation.name);
      requireThat(rel !== '', 'invalid-path');
      const parentRel = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
      const { target: parentTarget } = await resolveInside(daemon, root, parentRel, signal, strictRoot);
      const srcPath = posix.join(parentTarget.targetKey, posix.basename(rel));
      const dstPath = posix.join(parentTarget.targetKey, name);
      await daemon.fsRename(srcPath, dstPath, true, { ...rootOpt, signal });
      return { path: parentRel === '' ? name : `${parentRel}/${name}` };
    }

    if (op === 'remove') {
      const rel = normalRel(operation.path);
      requireThat(rel !== '', 'invalid-path');
      const parentRel = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
      const { target: parentTarget } = await resolveInside(daemon, root, parentRel, signal, strictRoot);
      const itemPath = posix.join(parentTarget.targetKey, posix.basename(rel));
      const info = (await daemon.fsLstat(itemPath, root, { ...rootOpt, signal }))?.info;
      requireThat(info != null, 'not-found');
      await daemon.fsRemove(itemPath, info.type === 'directory', { ...rootOpt, signal });
      return { path: rel };
    }

    if (op === 'search') {
      const query = String(operation.query ?? '');
      requireThat(query.length > 0 && query.length <= 500, 'bad-request');
      return await daemon.fsSearch({
        root,
        query,
        excludeNames: operation.exclude?.names ?? [],
        excludePaths: operation.exclude?.paths ?? [],
        maxMatches: operation.maxMatches ?? 200,
        maxVisited: operation.maxVisited ?? 100000,
        ...(strictRoot ? { strictRoot: true } : {}),
      }, { signal });
    }

    throw new StudioError('bad-request', `unsupported fs op: ${String(op)}`);
  } catch (err) {
    throw mapDaemonFsError(err);
  }
}

/**
 * Streaming atomic upload session backed directly by Go Host Daemon `fs.upload*` RPCs (zero Node on host).
 */
export class DaemonUpload {
  #daemon; #id; #size; #written = 0; #closed = false; #busy = false; #aborted = false; #committed = false; #limits;
  constructor({ daemon, id, size, limits }) {
    this.#daemon = daemon;
    this.#id = id;
    this.#size = size;
    this.#limits = limits;
  }
  get written() { return this.#written; }
  get closed() { return this.#closed; }

  #sendAbortOnce() {
    if (this.#aborted || this.#committed) return Promise.resolve();
    this.#aborted = true;
    this.#closed = true;
    return Promise.resolve().then(() => this.#daemon.fsUploadAbort(this.#id)).catch(err => { void err; });
  }

  async write(offset, bytes) {
    requireThat(!this.#closed, 'upload-closed');
    requireThat(!this.#busy, 'upload-busy', 'another upload operation is already in progress');
    requireThat(offset === this.#written, 'upload-out-of-order', `expected offset ${this.#written}`);
    requireThat(bytes.length >= 1 && bytes.length <= this.#limits.chunk, 'invalid-chunk');
    requireThat(this.#written + bytes.length <= this.#size, 'size-mismatch', 'more data than was announced');
    this.#busy = true;
    try {
      const res = await this.#daemon.fsUploadChunk({
        upload_id: this.#id,
        offset,
        data_b64: Buffer.from(bytes).toString('base64'),
      });
      if (this.#closed) throw new StudioError('upload-closed', 'upload was closed while writing');
      this.#written = res.written ?? (this.#written + bytes.length);
    } catch (err) {
      await this.#sendAbortOnce();
      throw mapDaemonFsError(err, 'upload-failed');
    } finally {
      this.#busy = false;
    }
  }

  async finish() {
    requireThat(!this.#closed, 'upload-closed');
    requireThat(!this.#busy, 'upload-busy', 'another upload operation is already in progress');
    requireThat(this.#written === this.#size, 'size-mismatch', `${this.#written} of ${this.#size} bytes were sent`);
    this.#busy = true;
    try {
      const res = await this.#daemon.fsUploadCommit(this.#id);
      if (this.#aborted) throw new StudioError('upload-closed', 'upload was aborted while committing');
      this.#committed = true;
      this.#closed = true;
      return { size: res.size };
    } catch (err) {
      await this.#sendAbortOnce();
      throw mapDaemonFsError(err, 'upload-failed');
    } finally {
      this.#busy = false;
    }
  }

  abort() {
    this.#closed = true;
    void this.#sendAbortOnce();
  }
}
