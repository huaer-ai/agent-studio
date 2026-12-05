// Path translation and patch-hunk helpers for Go Host Daemon environments (S2 / E4, S3 / E5).
import { posix } from 'node:path';

function normalizePosixDir(p) {
  const n = posix.normalize(p || '/');
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/**
 * Map a host workspace cwd into the Docker sandbox's /workspace mount.
 * Canonical paths under hostRoot are matched BEFORE container /workspace aliases so a hostRoot
 * located under /workspace (e.g. /workspace/project) maps /workspace/project/src -> /workspace/src.
 */
export function translateContainerCwd(hostRoot, cwd) {
  if (!cwd) return '/workspace';
  const cleanRoot = normalizePosixDir(hostRoot);
  const cleanCwd = normalizePosixDir(cwd);
  const rel = posix.relative(cleanRoot, cleanCwd);
  if (rel === '') return '/workspace';
  if (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel)) return posix.join('/workspace', rel);
  if (cleanCwd === '/workspace' || cleanCwd.startsWith('/workspace/')) return cleanCwd;
  return '/workspace';
}

/**
 * Map a path or cwd passed to DaemonFileSystem onto host namespace while strictly distinguishing
 * canonical hostRoot paths from container /workspace aliases (never double-mapping /workspace/project).
 * Does NOT relax confinement: paths that traverse out of hostRoot stay unmapped so confinement rejects them.
 */
export function mapSandboxPath(hostRoot, raw) {
  if (!hostRoot || typeof raw !== 'string' || !raw.startsWith('/')) return raw;
  const cleanRoot = normalizePosixDir(hostRoot);
  const rootPrefix = cleanRoot === '/' ? '/' : `${cleanRoot}/`;
  const collapsed = raw.replace(/\/+/g, '/');
  // Canonical host path explicitly rooted under hostRoot (including traversal attempts like hostRoot/../other).
  if (collapsed === cleanRoot || collapsed.startsWith(rootPrefix)) return normalizePosixDir(collapsed);
  const clean = normalizePosixDir(collapsed);
  if (clean === cleanRoot || clean.startsWith(rootPrefix)) return clean;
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
