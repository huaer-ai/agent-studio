// Path translation and patch-hunk helpers for Go Host Daemon environments (S2 / E4, S3 / E5).
import { posix } from 'node:path';

function normalizePosixDir(p) {
  const n = posix.normalize(p || '/');
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/**
 * Translate a host path inside hostRoot back to the Docker sandbox's /workspace namespace.
 */
export function hostToContainerPath(hostRoot, hostPath) {
  if (!hostRoot || typeof hostPath !== 'string' || !hostPath.startsWith('/')) return hostPath;
  const cleanRoot = normalizePosixDir(hostRoot);
  const cleanPath = normalizePosixDir(hostPath);
  const rel = posix.relative(cleanRoot, cleanPath);
  if (rel === '') return '/workspace';
  if (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel)) return posix.join('/workspace', rel);
  return cleanPath;
}

/**
 * Map a sandbox cwd into the Docker container's /workspace namespace.
 * Callers routed through SessionRouter already pass container-namespace paths (/workspace/...),
 * so /workspace paths are preserved verbatim (never collapsing nested /workspace/project to /workspace);
 * non-overlapping host paths under hostRoot (e.g. /home/user/project/src) are mapped into /workspace/src.
 */
export function translateContainerCwd(hostRoot, cwd) {
  if (!cwd) return '/workspace';
  const cleanCwd = normalizePosixDir(cwd);
  if (cleanCwd === '/workspace' || cleanCwd.startsWith('/workspace/')) return cleanCwd;
  const cleanRoot = normalizePosixDir(hostRoot);
  const rel = posix.relative(cleanRoot, cleanCwd);
  if (rel === '') return '/workspace';
  if (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel)) return posix.join('/workspace', rel);
  return '/workspace';
}

/**
 * Map a container-namespace path (/workspace/...) passed to DaemonFileSystem onto hostRoot on the host.
 * Because sandbox routes use /workspace as their canonical root at the router boundary, /workspace/project/notes.md
 * ALWAYS resolves to <hostRoot>/project/notes.md even when hostRoot itself is /workspace/project.
 * Paths that normalize outside /workspace are left unmapped so confinement rejects escapes with FS_PERMISSION_DENIED.
 */
export function mapSandboxPath(hostRoot, raw) {
  if (!hostRoot || typeof raw !== 'string' || !raw.startsWith('/')) return raw;
  const cleanRoot = normalizePosixDir(hostRoot);
  const clean = normalizePosixDir(raw);
  if (clean === '/workspace') return cleanRoot;
  if (clean.startsWith('/workspace/')) return posix.join(cleanRoot, clean.slice('/workspace/'.length));
  return raw;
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
