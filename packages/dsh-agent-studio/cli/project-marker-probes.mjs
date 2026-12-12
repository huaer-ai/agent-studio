import { posix } from 'node:path';

function ancestorMarker(anchor, path, cwd) {
  // No process cwd fallback: relative names alone belong to the routed provider.
  const absolute = posix.isAbsolute(path) ? posix.resolve(path)
    : typeof cwd === 'string' && posix.isAbsolute(cwd) ? posix.resolve(cwd, path) : undefined;
  if (!absolute?.endsWith('/.git')) return undefined;
  const parent = posix.dirname(absolute);
  return anchor !== parent && (parent === '/' || anchor.startsWith(parent + '/')) ? absolute : undefined;
}

/** The Harness instruction/skill walkers resolve absolute `.git` paths, then stat the targets.
 * Above this act's registered anchor the directory tree is a central mount namespace, not a
 * host project. Install outside routeAgentServices so neither provider sees these probes (I3).
 */
export function routeProjectMarkerProbes(fs, router, acts, FsError) {
  const raw = fs[Symbol.for('cordis.original')] ?? fs;
  const descriptor = Object.getOwnPropertyDescriptor(raw, 'resolve');
  const original = raw.resolve;

  async function resolve(path, options) {
    const cwd = options?.cwd;
    if (typeof path === 'string' && (path.includes('.git') || (typeof cwd === 'string' && cwd.includes('.git')))) {
      const act = acts.current();
      const marker = act?.strict === false ? ancestorMarker(act.anchor, path, cwd) : undefined;
      if (marker !== undefined) {
        router.serving(act.anchor); // Explicit acts can outlive a suspended/removed binding; propagate the real error.
        if (options?.signal?.aborted) throw new FsError('Project marker probe aborted', 'FS_ABORTED', { cause: options.signal.reason });
        // Normalization is only used to detect aliases, never to grant them discovery semantics.
        // In particular, `..` must not redirect a request into a configured central root.
        if (path !== marker) throw new FsError('Non-canonical project marker outside workspace', 'FS_PERMISSION_DENIED');
        throw new FsError('Project marker outside workspace namespace', 'FS_NOT_FOUND');
      }
    }
    return original.apply(this, arguments);
  }

  Object.defineProperty(raw, 'resolve', { configurable: true, writable: true, value: resolve });
  return { dispose() {
    if (descriptor) Object.defineProperty(raw, 'resolve', descriptor);
    else delete raw.resolve;
  } };
}
