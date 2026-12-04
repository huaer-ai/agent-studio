// Serves the modular browser panel assets under /agent-studio-assets/<name> with dsh's connection admission.
import {readFileSync} from 'node:fs';

const PREFIX = '/agent-studio-assets/';
const ASSETS = new Map([
  ['styles.css', 'text/css; charset=utf-8'],
  ['i18n.mjs', 'text/javascript; charset=utf-8'],
  ['hosts-tab.mjs', 'text/javascript; charset=utf-8'],
  ['workspaces-tab.mjs', 'text/javascript; charset=utf-8'],
  ['profiles-tab.mjs', 'text/javascript; charset=utf-8'],
]);

export function installClientAssets({webServer, admit}) {
  const bodies = new Map();
  for (const [name] of ASSETS) bodies.set(name, readFileSync(new URL(`./${name}`, import.meta.url)));
  const disposers = [];
  for (const [name, contentType] of ASSETS) {
    disposers.push(webServer.register({
      kind: 'exact',
      path: PREFIX + name,
      handler: (req, res) => {
        if (!admit(req)) { res.statusCode = 403; res.end('forbidden'); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return; }
        res.setHeader('content-type', contentType);
        res.setHeader('cache-control', 'no-cache');
        res.statusCode = 200;
        res.end(req.method === 'HEAD' ? undefined : bodies.get(name));
      },
    }));
  }
  return () => { for (const dispose of disposers) dispose(); };
}
