// Self-hosted authenticated Android APK release metadata & download endpoints (Wave T + Wave U1 hardened).
// Uses async single-flight SHA-256 + O_NOFOLLOW pinned file descriptors (zero event-loop freeze, zero TOCTOU/symlink).
import { createHash } from 'node:crypto';
import { constants as fsConst, createReadStream, fstatSync, openSync, closeSync, readSync } from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isTrustedOrigin } from './workspace-terminal.mjs';

export const ANDROID_RELEASE_META_PATH = '/agent-studio/android-release.json';
export const ANDROID_APK_DOWNLOAD_PATH = '/agent-studio/android.apk';

const MAX_APK_BYTES = 100 * 1024 * 1024;
const MAX_META_BYTES = 16 * 1024;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,80}\.apk$/;
const NOFOLLOW_FLAGS = fsConst.O_RDONLY | (fsConst.O_NOFOLLOW || 0);

function sendJson(res, status, payload, headOnly = false) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : JSON.stringify(payload));
}

function isOwnerAdmitted(req, admit) {
  if (!isTrustedOrigin(req)) return { ok: false, status: 403, peerSignal: null };
  const verdict = typeof admit === 'function' ? admit(req) : { rejection: 403 };
  const hasOwnerPeer = verdict?.peer?.principal?.kind === 'owner';
  const hasExplicitPrincipal = typeof verdict?.principal === 'string' && verdict.principal.length > 0;
  if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict || (!hasOwnerPeer && !hasExplicitPrincipal)) {
    return { ok: false, status: typeof verdict?.rejection === 'number' ? verdict.rejection : 403, peerSignal: null };
  }
  const peerSignal = verdict.peer?.signal ?? null;
  if (peerSignal?.aborted) return { ok: false, status: 401, peerSignal };
  return { ok: true, status: 200, peerSignal };
}

export function resolveStagedApkPath({ root = '', env = process.env } = {}) {
  const override = String(env?.AGENT_STUDIO_ANDROID_APK_PATH ?? '').trim();
  if (override) {
    if (!isAbsolute(override) || !override.toLowerCase().endsWith('.apk') || override.includes('\0')) return '';
    return resolve(override);
  }
  if (typeof root === 'string' && root.trim() && isAbsolute(root.trim())) {
    return join(resolve(root.trim()), 'android', 'agent-studio-latest.apk');
  }
  return '';
}

function isZipHeader(buf, len) {
  return len >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

async function closeHandleSafe(fh) {
  if (!fh) return;
  try {
    await fh.close();
  } catch (err) {
    if (err?.code !== 'EBADF') {
      console.warn('[agent-studio] mobile-apk fd close failed:', err?.message ?? String(err));
    }
  }
}

async function readSidecarMetaAsync(apkPath) {
  const metaPath = join(dirname(apkPath), 'release.json');
  let fh;
  try {
    fh = await openAsync(metaPath, NOFOLLOW_FLAGS);
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > MAX_META_BYTES) return {};
    const buf = Buffer.allocUnsafe(st.size);
    const { bytesRead } = await fh.read(buf, 0, st.size, 0);
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  } finally {
    await closeHandleSafe(fh);
  }
}

async function computeSha256FromHandle(fh) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(256 * 1024);
  let pos = 0;
  while (true) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (bytesRead <= 0) break;
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest('hex');
}

function buildPublicMeta(apkPath, st, sha256, rawSidecar) {
  const sidecarSha = typeof rawSidecar?.sha256 === 'string' ? rawSidecar.sha256.trim().toLowerCase() : '';
  const sidecar = sidecarSha && sidecarSha !== sha256 ? {} : (rawSidecar ?? {});
  const rawCode = Number(sidecar.version_code);
  const versionCode = Number.isInteger(rawCode) && rawCode > 0 ? rawCode : 1;
  const versionName = typeof sidecar.version_name === 'string' && sidecar.version_name.trim()
    ? sidecar.version_name.trim().slice(0, 32)
    : '0.2.0-lite';
  const rawName = typeof sidecar.filename === 'string' && SAFE_FILENAME_RE.test(sidecar.filename.trim())
    ? sidecar.filename.trim()
    : (SAFE_FILENAME_RE.test(basename(apkPath)) ? basename(apkPath) : 'agent-studio-android.apk');
  const updatedAt = typeof sidecar.updated_at === 'string' && sidecar.updated_at.trim()
    ? sidecar.updated_at.trim().slice(0, 40)
    : new Date(st.mtimeMs).toISOString();
  const runId = typeof sidecar.run_id === 'string' || typeof sidecar.run_id === 'number'
    ? String(sidecar.run_id).trim().slice(0, 32)
    : '';
  return {
    available: true,
    version_code: versionCode,
    version_name: versionName,
    filename: rawName,
    size_bytes: st.size,
    sha256,
    updated_at: updatedAt,
    ...(runId ? { run_id: runId } : {}),
    download_path: ANDROID_APK_DOWNLOAD_PATH,
  };
}

/** Sync helper retained for CLI / offline tests; HTTP routes use async O_NOFOLLOW inspection below. */
export function inspectStagedApk({ root = '', env = process.env, hashCache = new Map() } = {}) {
  const apkPath = resolveStagedApkPath({ root, env });
  if (!apkPath) return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  let fd = -1;
  try {
    fd = openSync(apkPath, NOFOLLOW_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 4 || st.size > MAX_APK_BYTES) return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
    const hdr = Buffer.alloc(4);
    const n = readSync(fd, hdr, 0, 4, 0);
    if (!isZipHeader(hdr, n)) return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
    const cacheKey = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
    let sha256 = hashCache.get(cacheKey);
    if (!sha256) {
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(256 * 1024);
      let pos = 0;
      while (true) {
        const readN = readSync(fd, buf, 0, buf.length, pos);
        if (readN <= 0) break;
        hash.update(buf.subarray(0, readN));
        pos += readN;
      }
      sha256 = hash.digest('hex');
      if (hashCache.size > 8) hashCache.clear();
      hashCache.set(cacheKey, sha256);
    }
    let sidecar = {};
    try {
      const mfd = openSync(join(dirname(apkPath), 'release.json'), NOFOLLOW_FLAGS);
      try {
        const mbuf = Buffer.allocUnsafe(MAX_META_BYTES);
        const mn = readSync(mfd, mbuf, 0, MAX_META_BYTES, 0);
        const parsed = JSON.parse(mbuf.subarray(0, mn).toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sidecar = parsed;
      } finally { closeSync(mfd); }
    } catch { /* optional sidecar */ }
    return buildPublicMeta(apkPath, st, sha256, sidecar);
  } catch {
    return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

async function openVerifiedApkAsync({ root = '', env = process.env, hashCache = new Map(), inflight = new Map(), keepOpen = false } = {}) {
  const apkPath = resolveStagedApkPath({ root, env });
  if (!apkPath) return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH, fh: null };
  let fh;
  try {
    fh = await openAsync(apkPath, NOFOLLOW_FLAGS);
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 4 || st.size > MAX_APK_BYTES) {
      await closeHandleSafe(fh);
      return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH, fh: null };
    }
    const hdr = Buffer.alloc(4);
    const { bytesRead } = await fh.read(hdr, 0, 4, 0);
    if (!isZipHeader(hdr, bytesRead)) {
      await closeHandleSafe(fh);
      return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH, fh: null };
    }
    const cacheKey = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
    let sha256 = hashCache.get(cacheKey);
    if (!sha256) {
      let pending = inflight.get(cacheKey);
      if (!pending) {
        pending = computeSha256FromHandle(fh).finally(() => inflight.delete(cacheKey));
        inflight.set(cacheKey, pending);
      }
      sha256 = await pending;
      if (hashCache.size > 8) hashCache.clear();
      hashCache.set(cacheKey, sha256);
    }
    const sidecar = await readSidecarMetaAsync(apkPath);
    const meta = buildPublicMeta(apkPath, st, sha256, sidecar);
    if (!keepOpen) {
      await closeHandleSafe(fh);
      fh = null;
    }
    return { ...meta, fh };
  } catch {
    await closeHandleSafe(fh);
    return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH, fh: null };
  }
}

export function installMobileApkRoutes({ webServer, admit, root = '', env = process.env } = {}) {
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const hashCache = new Map();
  const inflight = new Map();
  const disposers = [];

  disposers.push(webServer.register({
    kind: 'exact',
    path: ANDROID_RELEASE_META_PATH,
    auth: 'required',
    handler: async (req, res) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      const auth = isOwnerAdmitted(req, admit);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.status === 401 ? 'unauthorized' : 'forbidden' }, method === 'HEAD');
        return;
      }
      const { fh: _unused, ...publicInfo } = await openVerifiedApkAsync({ root, env, hashCache, inflight, keepOpen: false });
      sendJson(res, 200, publicInfo, method === 'HEAD');
    },
  }));

  disposers.push(webServer.register({
    kind: 'exact',
    path: ANDROID_APK_DOWNLOAD_PATH,
    auth: 'required',
    handler: async (req, res) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      const auth = isOwnerAdmitted(req, admit);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.status === 401 ? 'unauthorized' : 'forbidden' }, method === 'HEAD');
        return;
      }
      const info = await openVerifiedApkAsync({ root, env, hashCache, inflight, keepOpen: method === 'GET' });
      if (!info.available) {
        sendJson(res, 404, { ok: false, error: 'apk-not-staged', message: 'Android APK is not staged on this server' }, method === 'HEAD');
        return;
      }
      if (req?.destroyed || res?.destroyed || auth.peerSignal?.aborted) {
        await closeHandleSafe(info.fh);
        return;
      }
      let stream = null;
      try {
        res.writeHead(200, {
          'content-type': 'application/vnd.android.package-archive',
          'content-length': String(info.size_bytes),
          'content-disposition': `attachment; filename="${info.filename}"`,
          etag: `"${info.sha256}"`,
          'x-content-sha256': info.sha256,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        if (method === 'HEAD' || !info.fh) {
          await closeHandleSafe(info.fh);
          res.end();
          return;
        }
        // Stream directly from the verified O_NOFOLLOW file descriptor (start=0) to eliminate TOCTOU.
        stream = info.fh.createReadStream({ start: 0, autoClose: true });
      } catch (err) {
        await closeHandleSafe(info.fh);
        throw err;
      }
      const abortDownload = () => {
        try { stream.destroy(); } catch (err) { void err; }
        if (!res.writableEnded) { try { res.destroy(); } catch (err) { void err; } }
      };
      auth.peerSignal?.addEventListener?.('abort', abortDownload, { once: true });
      stream.on('error', () => {
        auth.peerSignal?.removeEventListener?.('abort', abortDownload);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'apk-read-failed' });
        else { try { res.destroy(); } catch (err) { void err; } }
      });
      stream.on('close', () => auth.peerSignal?.removeEventListener?.('abort', abortDownload));
      res?.on?.('close', () => { if (!res.writableEnded) abortDownload(); });
      stream.pipe(res);
    },
  }));

  return () => {
    for (const dispose of disposers) {
      try { dispose?.(); } catch { /* ignore */ }
    }
  };
}
