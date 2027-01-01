// Self-hosted authenticated Android APK release metadata & download endpoints (Wave T).
// Serves a fixed owner-staged APK with ZIP magic validation, SHA-256 caching, and owner-only auth (I5/I22).
import { createHash } from 'node:crypto';
import { createReadStream, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const ANDROID_RELEASE_META_PATH = '/agent-studio/android-release.json';
export const ANDROID_APK_DOWNLOAD_PATH = '/agent-studio/android.apk';

const MAX_APK_BYTES = 100 * 1024 * 1024;
const MAX_META_BYTES = 16 * 1024;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,80}\.apk$/;

function sendJson(res, status, payload, headOnly = false) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : JSON.stringify(payload));
}

function isOwnerAdmitted(req, admit) {
  const verdict = typeof admit === 'function' ? admit(req) : { rejection: 403 };
  const hasOwnerPeer = verdict?.peer?.principal?.kind === 'owner';
  const hasExplicitPrincipal = typeof verdict?.principal === 'string' && verdict.principal.length > 0;
  if (!verdict || typeof verdict !== 'object' || 'rejection' in verdict || (!hasOwnerPeer && !hasExplicitPrincipal)) {
    return { ok: false, status: typeof verdict?.rejection === 'number' ? verdict.rejection : 403 };
  }
  return { ok: true, status: 200 };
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

function hasZipMagic(filePath) {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const hdr = Buffer.alloc(4);
    const n = readSync(fd, hdr, 0, 4, 0);
    return n === 4 && hdr[0] === 0x50 && hdr[1] === 0x4b && hdr[2] === 0x03 && hdr[3] === 0x04;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function computeFileSha256Sync(filePath) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(256 * 1024);
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readSidecarMeta(apkPath) {
  const metaPath = join(dirname(apkPath), 'release.json');
  try {
    const st = statSync(metaPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_META_BYTES) return {};
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function inspectStagedApk({ root = '', env = process.env, hashCache = new Map() } = {}) {
  const apkPath = resolveStagedApkPath({ root, env });
  if (!apkPath) return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  let st;
  try {
    st = statSync(apkPath);
  } catch {
    return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  }
  if (!st.isFile() || st.size <= 4 || st.size > MAX_APK_BYTES) {
    return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  }
  if (!hasZipMagic(apkPath)) {
    return { available: false, download_path: ANDROID_APK_DOWNLOAD_PATH };
  }
  const cacheKey = `${apkPath}:${st.mtimeMs}:${st.size}`;
  let sha256 = hashCache.get(cacheKey);
  if (!sha256) {
    sha256 = computeFileSha256Sync(apkPath);
    if (hashCache.size > 8) hashCache.clear();
    hashCache.set(cacheKey, sha256);
  }
  const sidecar = readSidecarMeta(apkPath);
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
    apk_path: apkPath,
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

export function installMobileApkRoutes({ webServer, admit, root = '', env = process.env } = {}) {
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const hashCache = new Map();
  const disposers = [];

  disposers.push(webServer.register({
    kind: 'exact',
    path: ANDROID_RELEASE_META_PATH,
    auth: 'required',
    handler: (req, res) => {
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
      const info = inspectStagedApk({ root, env, hashCache });
      const { apk_path: _omit, ...publicInfo } = info;
      sendJson(res, 200, publicInfo, method === 'HEAD');
    },
  }));

  disposers.push(webServer.register({
    kind: 'exact',
    path: ANDROID_APK_DOWNLOAD_PATH,
    auth: 'required',
    handler: (req, res) => {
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
      const info = inspectStagedApk({ root, env, hashCache });
      if (!info.available || !info.apk_path) {
        sendJson(res, 404, { ok: false, error: 'apk-not-staged', message: 'Android APK is not staged on this server' }, method === 'HEAD');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/vnd.android.package-archive',
        'content-length': String(info.size_bytes),
        'content-disposition': `attachment; filename="${info.filename}"`,
        etag: `"${info.sha256}"`,
        'x-content-sha256': info.sha256,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(info.apk_path);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'apk-read-failed' });
        } else {
          try { res.destroy(); } catch { /* ignore */ }
        }
      });
      req?.on?.('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
    },
  }));

  return () => {
    for (const dispose of disposers) {
      try { dispose?.(); } catch { /* ignore */ }
    }
  };
}
