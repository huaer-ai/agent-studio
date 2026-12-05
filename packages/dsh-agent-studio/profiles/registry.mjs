// Docker-compatible registry domain parsing (distribution/reference v0.6.0 + docker/cli v29.4.3).
// Distinguishes:
//   - canonical: normalized same-origin key for credential binding comparison (lowercase, :443 stripped, Hub aliases unified)
//   - authKey:   actual Docker CLI `config.json` auths lookup key for the validated target image (preserves explicit ports & case)

const HUB_DOMAINS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const VALID_DOMAIN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::(\d{1,5}))?$/;
const VALID_IMAGE_CHAR = /^[^\s\u0000-\u001f\u007f?#]+$/;

function validDomain(host) {
  const match = VALID_DOMAIN.exec(host);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function normalizeCanonicalHost(rawHost) {
  const lower = rawHost.toLowerCase().replace(/:443$/, '');
  return HUB_DOMAINS.has(lower) ? 'registry-1.docker.io' : lower;
}

/** Parse a Profile's explicit `sandbox_spec.registry_server` into { canonical, authKey }, or null if invalid. */
export function parseRegistryServer(rawServer) {
  if (typeof rawServer !== 'string') return null;
  const trimmed = rawServer.trim();
  if (!trimmed || /\s|[?#]/.test(trimmed)) return null;
  const noScheme = trimmed.replace(/^https?:\/\//i, '');
  if (noScheme.includes('://')) return null;
  const host = noScheme.split('/')[0] ?? '';
  if (!host || !validDomain(host)) return null;
  const canonical = normalizeCanonicalHost(host);
  const authKey = HUB_DOMAINS.has(host) ? 'registry-1.docker.io' : host;
  return { canonical, authKey };
}

/**
 * Parse a Docker image reference using distribution/reference splitDockerDomain rules:
 * a leading path component is a registry domain if it contains '.' or ':', equals 'localhost',
 * or contains any uppercase character (Docker Hub repository namespaces are strictly lowercase).
 * Returns { canonical, authKey } or null if the reference cannot be safely parsed.
 */
export function parseImageRegistry(imageRef) {
  if (typeof imageRef !== 'string') return null;
  const trimmed = imageRef.trim();
  if (
    !trimmed ||
    !VALID_IMAGE_CHAR.test(trimmed) ||
    trimmed.includes('://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('@') ||
    trimmed.startsWith(':')
  ) {
    return null;
  }
  const slash = trimmed.indexOf('/');
  if (slash === -1) {
    const repo = trimmed.split(/[@:]/)[0];
    if (!repo || repo !== repo.toLowerCase()) return null;
    return { canonical: 'registry-1.docker.io', authKey: 'registry-1.docker.io' };
  }
  const first = trimmed.slice(0, slash);
  const remainder = trimmed.slice(slash + 1);
  if (!first || !remainder) return null;

  const isRegistryDomain =
    first.includes('.') ||
    first.includes(':') ||
    first === 'localhost' ||
    first.toLowerCase() !== first;
  if (!isRegistryDomain) {
    return { canonical: 'registry-1.docker.io', authKey: 'registry-1.docker.io' };
  }
  if (!validDomain(first)) return null;
  const canonical = normalizeCanonicalHost(first);
  // Docker CLI maps exact lowercase docker.io/index.docker.io/registry-1.docker.io to the Hub auth key,
  // while mixed-case explicit Hub spellings (e.g. Docker.IO) are looked up verbatim by raw domain.
  const authKey = HUB_DOMAINS.has(first) ? 'registry-1.docker.io' : first;
  return { canonical, authKey };
}
