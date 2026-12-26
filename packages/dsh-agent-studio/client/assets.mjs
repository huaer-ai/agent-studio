// Serves the 5 browser panel assets under /agent-studio-assets/<name> with dsh's connection admission.
// Local helper modules (host-sync-feedback, editor-warning, runs-tab) are inlined at load time so
// source files stay modular while the HTTP surface preserves its exact 5-asset contract.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';

const PREFIX = '/agent-studio-assets/';
const ASSETS = new Map([
  ['styles.css', 'text/css; charset=utf-8'],
  ['i18n.mjs', 'text/javascript; charset=utf-8'],
  ['hosts-tab.mjs', 'text/javascript; charset=utf-8'],
  ['workspaces-tab.mjs', 'text/javascript; charset=utf-8'],
  ['profiles-tab.mjs', 'text/javascript; charset=utf-8'],
]);

const INLINE_RE = /^(?:import\s+\{[^}]+\}\s+from\s+'\.\/([a-z0-9-]+\.mjs)';(?:\nexport\s+\{[^}]+\};)?|export\s+\{[^}]+\}\s+from\s+'\.\/([a-z0-9-]+\.mjs)';)$/gm;

function inlineLocal(file, seen) {
  const raw = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
  return raw.replace(INLINE_RE, (match, impFile, expFile) => {
    const target = impFile ?? expFile;
    if (!target || ASSETS.has(target)) return match;
    if (seen.has(target)) return '';
    seen.add(target);
    return inlineLocal(target, seen).trimEnd();
  });
}

function loadAssetEntry(name) {
  const raw = name.endsWith('.mjs')
    ? Buffer.from(inlineLocal(name, new Set([name])), 'utf8')
    : readFileSync(new URL(`./${name}`, import.meta.url));
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const rawEtag = `"${hash}"`;
  const gzipped = raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : null;
  const gzipEtag = gzipped ? `"${hash}-gzip"` : null;
  return { raw, gzipped, rawEtag, gzipEtag };
}

function acceptsGzipEncoding(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return false;
  let gzipQ = null;
  let starQ = null;
  for (const part of headerValue.split(',')) {
    const segs = part.trim().split(';').map(s => s.trim());
    const coding = (segs[0] || '').toLowerCase();
    if (!coding) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].match(/^q\s*=\s*([0-9.]+)$/i);
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (coding === 'gzip' || coding === 'x-gzip') gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    else if (coding === '*') starQ = starQ === null ? q : Math.max(starQ, q);
  }
  if (gzipQ !== null) return gzipQ > 0;
  return starQ !== null && starQ > 0;
}

function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch.trim()) return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag);
}

export function installClientAssets({webServer, admit}) {
  const entries = new Map();
  for (const [name] of ASSETS) entries.set(name, loadAssetEntry(name));
  const disposers = [];
  for (const [name, contentType] of ASSETS) {
    disposers.push(webServer.register({
      kind: 'exact',
      path: PREFIX + name,
      handler: (req, res) => {
        const verdict = admit(req);
        if (!verdict || (typeof verdict === 'object' && 'rejection' in verdict)) {
          const status = typeof verdict === 'object' && typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
          res.statusCode = status;
          res.end(status === 401 ? 'unauthorized' : 'forbidden');
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('allow', 'GET, HEAD');
          res.statusCode = 405;
          res.end('method not allowed');
          return;
        }
        const entry = entries.get(name);
        const useGzip = Boolean(entry.gzipped && acceptsGzipEncoding(String(req.headers?.['accept-encoding'] ?? '')));
        const activeEtag = useGzip ? entry.gzipEtag : entry.rawEtag;
        const body = useGzip ? entry.gzipped : entry.raw;
        res.setHeader('content-type', contentType);
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('x-content-type-options', 'nosniff');
        res.setHeader('etag', activeEtag);
        res.setHeader('vary', 'Accept-Encoding');
        if (etagMatches(req.headers?.['if-none-match'], activeEtag)) {
          res.statusCode = 304;
          res.end();
          return;
        }
        if (useGzip) res.setHeader('content-encoding', 'gzip');
        res.setHeader('content-length', String(body.length));
        res.statusCode = 200;
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    }));
  }
  return () => { for (const dispose of disposers) dispose(); };
}
