// Short-lived, session-bound, folder-scoped read-only capability tokens for sandboxed `/sidebar/html` previews.
// Fixes opaque-origin (`Origin: null`) sibling asset loads (e.g. `<script src="data.js">`, `fetch('data.json')`)
// when DSH sets `SameSite=Strict` on the browser session cookie, without weakening iframe `sandbox` isolation.
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TOKENS = 512;

function normalizeDirPrefix(dirPath) {
  const raw = String(dirPath ?? '').trim();
  if (!raw || !raw.startsWith('/')) return null;
  const norm = posix.normalize(raw);
  if (!norm.startsWith('/')) return null;
  return norm.endsWith('/') ? norm : `${norm}/`;
}

function isPathInsideDir(targetPath, dirPrefix) {
  if (typeof targetPath !== 'string' || !targetPath.startsWith('/')) return false;
  // Reject any literal `..` segment before normalization so traversal attempts fail closed.
  if (targetPath.split('/').includes('..')) return false;
  const norm = posix.normalize(targetPath);
  return norm.startsWith(dirPrefix) && norm.length > dirPrefix.length;
}

export function encodeHtmlLocation(token, sessionId, absolutePath, search = '') {
  const segs = String(absolutePath).split('/').filter(s => s.length > 0).map(s => encodeURIComponent(s));
  const qs = typeof search === 'string' && search.startsWith('?') ? search : '';
  return `/sidebar/html/~${encodeURIComponent(token)}/${encodeURIComponent(sessionId)}/${segs.join('/')}${qs}`;
}

export function createHtmlPreviewTokens({ ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_TOKENS, now = () => Date.now() } = {}) {
  const entries = new Map();

  function prune(ts) {
    for (const [k, v] of entries) {
      if (v.expMs <= ts) entries.delete(k);
    }
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    mint(sessionId, htmlPath) {
      const sid = String(sessionId ?? '').trim();
      const dirPrefix = normalizeDirPrefix(posix.dirname(String(htmlPath ?? '')));
      if (!sid || !dirPrefix) return null;
      const ts = now();
      prune(ts);
      const token = randomBytes(18).toString('base64url');
      entries.set(token, { sessionId: sid, dirPrefix, expMs: ts + ttlMs });
      return token;
    },
    verify(token, sessionId, targetPath) {
      if (typeof token !== 'string' || token.length < 16 || token.length > 64) return false;
      const rec = entries.get(token);
      if (!rec) return false;
      if (now() > rec.expMs) {
        entries.delete(token);
        return false;
      }
      if (rec.sessionId !== sessionId) return false;
      return isPathInsideDir(targetPath, rec.dirPrefix);
    },
    clear() {
      entries.clear();
    },
  };
}
