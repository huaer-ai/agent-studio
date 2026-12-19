// Serves the 5 browser panel assets under /agent-studio-assets/<name> with dsh's connection admission.
// Local helper modules (host-sync-feedback, editor-warning, runs-tab) are inlined at load time so
// source files stay modular while the HTTP surface preserves its exact 5-asset contract.
import {readFileSync} from 'node:fs';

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

function loadAssetBody(name) {
  if (!name.endsWith('.mjs')) return readFileSync(new URL(`./${name}`, import.meta.url));
  return Buffer.from(inlineLocal(name, new Set([name])), 'utf8');
}

export function installClientAssets({webServer, admit}) {
  const bodies = new Map();
  for (const [name] of ASSETS) bodies.set(name, loadAssetBody(name));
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
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
        res.setHeader('content-type', contentType);
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('x-content-type-options', 'nosniff');
        res.statusCode = 200;
        res.end(req.method === 'HEAD' ? undefined : bodies.get(name));
      },
    }));
  }
  return () => { for (const dispose of disposers) dispose(); };
}
