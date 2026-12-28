// Shared read-only host_egress Forge RPC router & GitHub REST review-thread grouper (Wave 3 · Product-P0-5).
// Routes private GitHub Enterprise / self-hosted GitLab read calls through Go Host Daemon `forge.request` (I10)
// so issues and PR review threads work seamlessly even when the central host cannot directly reach private forges.
import { StudioError, requireThat } from '../store.mjs';

const DEFAULT_HOST_EGRESS_MAX_BYTES = 512 * 1024;

/** Decide whether a read-only Forge API call should execute via the execution host's Go Daemon `forge.request`. */
export function shouldUseHostEgress({ hostSpec = null, hostId = '', daemons = null, fetchImpl = globalThis.fetch } = {}) {
  if (!hostSpec || !hostId || !daemons) return false;
  const route = String(hostSpec.api_route ?? 'host_egress').trim().toLowerCase();
  if (route === 'central_direct') return false;
  const hasClient = typeof daemons.getClient === 'function' || typeof daemons.ensureConnected === 'function';
  if (!hasClient) return false;
  // Honor explicit `host_egress` even when tests inject a custom fetchImpl; otherwise allow direct fetch mocks when no live daemon exists.
  if (fetchImpl !== globalThis.fetch && !daemons.getClient?.(hostId)) return false;
  return true;
}

/** Execute a bounded read-only GET call via Go Host Daemon `forge.request` and decode JSON. */
export async function hostEgressGetJson({
  daemons, hostId, provider, host, path, query = '', maxBytes = DEFAULT_HOST_EGRESS_MAX_BYTES, signal,
}) {
  requireThat(Boolean(daemons && hostId), 'daemon-unavailable', 'host daemon required for host_egress forge requests');
  const client = daemons.getClient?.(hostId)
    ?? (typeof daemons.ensureConnected === 'function' ? await daemons.ensureConnected(hostId) : null);
  requireThat(Boolean(client && typeof client.forgeRequest === 'function'), 'daemon-unavailable', `host daemon unavailable on ${hostId}`);
  const [cleanPath, inlineQuery = ''] = String(path ?? '').split('?', 2);
  const fullQuery = query || inlineQuery;
  const res = await client.forgeRequest({
    provider,
    host,
    method: 'GET',
    path: cleanPath,
    ...(fullQuery ? { query: fullQuery } : {}),
    max_bytes: maxBytes,
  }, { signal });
  const raw = String(res?.body ?? '');
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  return {
    status: Number(res?.status ?? 0),
    data,
    raw: raw.slice(0, 500),
    truncated: Boolean(res?.truncated),
    via: 'host_egress',
  };
}

/** Group GitHub REST `/pulls/:number/comments` items into the same normalized thread shape as GraphQL reviewThreads. */
export function groupGitHubPullCommentsToThreads(rawComments) {
  const list = Array.isArray(rawComments) ? rawComments.filter(Boolean) : [];
  const byRoot = new Map();
  const order = [];
  for (const c of list) {
    const rootId = String(c.in_reply_to_id ?? c.id ?? '');
    if (!rootId) continue;
    let bucket = byRoot.get(rootId);
    if (!bucket) {
      bucket = { root: c, comments: [] };
      byRoot.set(rootId, bucket);
      order.push(bucket);
    }
    if (!c.in_reply_to_id) bucket.root = c;
    bucket.comments.push(c);
  }
  return order.map(({ root, comments }) => {
    const rawHunk = comments.find(c => typeof c.diff_hunk === 'string' && c.diff_hunk.trim())?.diff_hunk ?? '';
    return {
      id: String(root.node_id || root.id),
      is_resolved: false,
      is_outdated: root.position === null && root.line === null,
      path: root.path || '',
      line: root.line ?? root.original_line ?? null,
      ...(rawHunk ? { diff_hunk: rawHunk.slice(-1200) } : {}),
      comments: comments.map(c => ({
        id: String(c.node_id || c.id),
        author: c.user?.login || 'reviewer',
        body: String(c.body ?? '').slice(0, 4000),
        created_at: c.created_at || '',
        url: c.html_url || '',
      })),
    };
  });
}

/** Provide an actionable hint when a mutating Forge call fails on a host_egress-only private forge. */
export function explainHostEgressWriteError(err, { hostSpec = null, host = '', action = 'Forge write', compareUrl = null } = {}) {
  const route = String(hostSpec?.api_route ?? '').trim().toLowerCase();
  if (route !== 'host_egress') return err;
  const code = String(err?.code ?? '');
  const msg = String(err?.message ?? err);
  const looksUnreachable = code === 'forge-egress-denied' || code === 'ssrf-blocked'
    || /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|Unable to resolve/i.test(msg);
  if (!looksUnreachable) return err;
  const hint = compareUrl
    ? ` Open ${compareUrl} directly, or set forge.hosts["${host}"].api_route="central_direct" if the central server can reach ${host}.`
    : ` Set forge.hosts["${host}"].api_route="central_direct" if the central server can reach ${host} for write operations.`;
  const wrapped = new StudioError(
    'forge-host-egress-read-only',
    `${action} requires direct HTTPS reachability from central because execution-host forge.request is strictly read-only (M4-D1).${hint}`,
  );
  wrapped.cause = err;
  if (compareUrl) wrapped.compare_url = compareUrl;
  return wrapped;
}
