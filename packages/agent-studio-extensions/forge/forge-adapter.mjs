// Unified ForgeAdapter (M4-D1/D5): routes via host EgressGateway `forge.request` by default or opt-in central_direct.
// M4.1 ships GitHub REST v3; M4.2 plugs GitLab REST v4 behind the exact same adapter interface.
import { ForgeProvider } from '../schema.mjs';
import { StudioError, assertSafeCentralUrl, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { FORGE_SANITIZE_LIMITS } from './forge-sanitize.mjs';
import { GitLabForgeAdapter } from './gitlab-adapter.mjs';

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled']);
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const MAX_DIRECT_BYTES = 512 * 1024;
const MAX_STREAM_READ_BYTES = 16 * 1024 * 1024;

async function readBoundedResponseBody(resp, maxBytes, keepTail) {
  if (resp.status === 304) return { body: '', truncated: false };
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let bufferedBytes = 0;
    let totalRead = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        totalRead += buf.length;
        if (keepTail) {
          chunks.push(buf);
          bufferedBytes += buf.length;
          // Keep bounded rolling tail window so huge CI logs cannot OOM central dsh.
          while (bufferedBytes > Math.max(maxBytes * 2, 1024 * 1024) && chunks.length > 1) {
            bufferedBytes -= chunks.shift().length;
            truncated = true;
          }
          if (totalRead > MAX_STREAM_READ_BYTES) {
            truncated = true;
            try { await reader.cancel(); } catch (err) { console.warn('forge stream cancel failed:', err?.message ?? err); }
            break;
          }
        } else {
          if (bufferedBytes + buf.length <= maxBytes) {
            chunks.push(buf);
            bufferedBytes += buf.length;
          } else {
            const take = Math.max(0, maxBytes - bufferedBytes);
            if (take > 0) chunks.push(buf.subarray(0, take));
            truncated = true;
            try { await reader.cancel(); } catch (err) { console.warn('forge stream cancel failed:', err?.message ?? err); }
            break;
          }
        }
      }
    } finally {
      try { reader.releaseLock(); } catch (err) { console.warn('forge stream releaseLock failed:', err?.message ?? err); }
    }
    const combined = Buffer.concat(chunks);
    if (combined.length > maxBytes) {
      truncated = true;
      const sliced = keepTail ? combined.subarray(combined.length - maxBytes) : combined.subarray(0, maxBytes);
      return { body: sliced.toString('utf8'), truncated: true };
    }
    return { body: combined.toString('utf8'), truncated };
  }
  const rawBody = await resp.text();
  const buf = Buffer.from(rawBody, 'utf8');
  const truncated = buf.length > maxBytes;
  const body = truncated
    ? (keepTail ? buf.subarray(buf.length - maxBytes).toString('utf8') : buf.subarray(0, maxBytes).toString('utf8'))
    : rawBody;
  return { body, truncated };
}

function parseJsonSafe(raw, context) {
  try { return JSON.parse(raw); } catch {
    throw new StudioError('forge-invalid-response', `invalid JSON from forge (${context})`);
  }
}

function classifyHttpError(status, retryAfter, rateRemaining, rateReset) {
  if (status === 401 || status === 403) {
    if (rateRemaining === '0' || retryAfter) {
      return Object.assign(new StudioError('forge-rate-limited', `forge rate limit reached (${status})`), { retryAfter, rateReset });
    }
    return new StudioError('credential-missing', `forge rejected credentials with HTTP ${status}`);
  }
  if (status === 429) {
    return Object.assign(new StudioError('forge-rate-limited', 'forge API rate limit exceeded (429)'), { retryAfter, rateReset });
  }
  if (status === 404) return new StudioError('pr-not-found', 'PR or repository not found on forge');
  return new StudioError('forge-unavailable', `forge API returned HTTP ${status}`);
}

/**
 * Create a requester honoring M4-D1:
 * - Default `host_egress`: executes strictly via execution host Go Daemon `forge.request` (EgressGateway + memory secrets).
 * - Explicit `central_direct`: HTTPS-only direct fetch with SSRF host guard and cross-host Authorization strip on log redirects.
 */
export function createForgeRequester({ daemons, profiles, credentials, fetchImpl = globalThis.fetch } = {}) {
  return async function request({
    host_id, provider, host, path, query = '', if_none_match = '', api_route = 'host_egress',
    hostSpec = null, max_bytes = MAX_DIRECT_BYTES, signal,
  }) {
    if (api_route === 'host_egress') {
      requireThat(Boolean(daemons && host_id), 'daemon-unavailable', 'host daemon required for host_egress forge requests');
      const client = daemons.getClient?.(host_id) ?? (typeof daemons.ensureConnected === 'function' ? await daemons.ensureConnected(host_id) : null);
      requireThat(Boolean(client && typeof client.forgeRequest === 'function'), 'daemon-unavailable', `host daemon unavailable on ${host_id}`);
      return client.forgeRequest({
        provider, host, method: 'GET', path,
        ...(query ? { query } : {}),
        ...(if_none_match ? { if_none_match } : {}),
        max_bytes,
      }, { signal });
    }

    requireThat(api_route === 'central_direct', 'invalid-input', `unsupported api_route: ${api_route}`);
    requireThat(typeof fetchImpl === 'function', 'forge-unavailable', 'fetch API unavailable for central_direct');
    const apiBase = hostSpec?.api_base
      || (provider === ForgeProvider.github ? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`) : `https://${host}`);
    const skipDns = fetchImpl !== globalThis.fetch;
    const { url: baseUrl } = await assertSafeCentralUrl(apiBase, {
      allowPrivate: provider !== ForgeProvider.github,
      allowHttp: false,
      skipDns,
      code: 'forge-egress-denied',
    });

    const headers = {
      'User-Agent': 'agent-studio-central',
      Accept: provider === ForgeProvider.github ? 'application/vnd.github+json' : 'application/json',
      ...(provider === ForgeProvider.github ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}),
    };
    if (hostSpec?.token_ref) {
      const providerFn = typeof credentials === 'function' ? credentials() : credentials;
      const hit = providerFn ? await providerFn.resolve(hostSpec.token_ref) : null;
      requireThat(Boolean(hit?.value), 'credential-missing', `missing forge credential ${hostSpec.token_ref}`);
      if (provider === ForgeProvider.github) headers.Authorization = `Bearer ${hit.value}`;
      else headers['PRIVATE-TOKEN'] = hit.value;
    }
    if (if_none_match) headers['If-None-Match'] = if_none_match;

    const isLogs = /\/actions\/jobs\/\d+\/logs$|\/jobs\/\d+\/trace$/.test(path);
    const targetUrl = `${apiBase.replace(/\/+$/, '')}${path}${query ? `?${query}` : ''}`;
    let cur = targetUrl, curHeaders = { ...headers }, redirected = false;
    for (let hop = 0; hop <= 2; hop += 1) {
      const resp = await fetchImpl(cur, { method: 'GET', headers: curHeaders, redirect: 'manual', signal });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers?.get?.('location');
        if (!isLogs || hop >= 2 || !loc) throw new StudioError('forge-redirect-blocked', `redirect blocked (${resp.status})`);
        let next;
        try { next = new URL(loc, cur); } catch { throw new StudioError('forge-redirect-blocked', 'invalid redirect URL'); }
        // Validate every redirect hop against the exact same HTTPS + DNS SSRF guard as hop 0.
        // Cross-host redirects must NEVER allow private/RFC1918 targets even for self-hosted GitLab.
        await assertSafeCentralUrl(next.toString(), {
          allowPrivate: next.host === baseUrl.host && provider !== ForgeProvider.github,
          allowHttp: false,
          skipDns,
          code: 'forge-redirect-blocked',
        });
        if (next.host !== baseUrl.host) {
          delete curHeaders.Authorization;
          delete curHeaders['PRIVATE-TOKEN'];
        }
        cur = next.toString();
        redirected = true;
        continue;
      }
      const { body, truncated } = await readBoundedResponseBody(resp, max_bytes, isLogs);
      return {
        status: resp.status,
        etag: resp.headers?.get?.('etag') ?? '',
        content_type: resp.headers?.get?.('content-type') ?? '',
        body,
        truncated,
        rate_limit_remaining: resp.headers?.get?.('x-ratelimit-remaining') ?? '',
        rate_limit_reset: resp.headers?.get?.('x-ratelimit-reset') ?? '',
        retry_after: resp.headers?.get?.('retry-after') ?? '',
        redirected,
      };
    }
    throw new StudioError('forge-redirect-blocked', 'too many redirects');
  };
}

export class GitHubForgeAdapter {
  constructor(requester) { this.request = requester; }

  async findOpenPullRequest(ctx) {
    const [owner] = ctx.repo.split('/');
    const query = `state=open&head=${encodeURIComponent(`${owner}:${ctx.branch}`)}&per_page=5`;
    const res = await this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/pulls`, query });
    if (res.status !== 200) throw classifyHttpError(res.status, res.retry_after, res.rate_limit_remaining, res.rate_limit_reset);
    const list = parseJsonSafe(res.body, 'github.pulls.list');
    if (!Array.isArray(list) || list.length === 0) return null;
    const pr = list[0];
    return {
      pr_number: pr.number,
      branch: pr.head?.ref ?? ctx.branch,
      head_sha: pr.head?.sha ?? null,
      base_ref: pr.base?.ref ?? null,
      url: pr.html_url ?? null,
    };
  }

  async fetchPullRequestSnapshot(ctx) {
    const prRes = await this.request({
      ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/pulls/${ctx.prNumber}`,
      if_none_match: ctx.etag ?? '',
    });
    if (prRes.status === 304) {
      return { unchanged: true, etag: prRes.etag || ctx.etag || '', rate_limit_remaining: prRes.rate_limit_remaining };
    }
    if (prRes.status !== 200) throw classifyHttpError(prRes.status, prRes.retry_after, prRes.rate_limit_remaining, prRes.rate_limit_reset);
    const pr = parseJsonSafe(prRes.body, 'github.pulls.get');
    const headSha = pr.head?.sha ?? '';
    const merged = pr.merged === true || Boolean(pr.merged_at);
    const prLifecycle = String(pr['state'] ?? '').toLowerCase();
    const closed = merged || (Boolean(prLifecycle) && prLifecycle !== 'open');
    const isFork = Boolean(
      pr.head?.repo?.full_name && pr.base?.repo?.full_name
      && String(pr.head.repo.full_name).toLowerCase() !== String(pr.base.repo.full_name).toLowerCase(),
    );
    const rawMerge = String(pr.mergeable_state ?? '').toLowerCase();
    const mergeableState = pr.mergeable === false || rawMerge === 'dirty'
      ? 'conflict'
      : rawMerge === 'clean' ? 'clean' : rawMerge === 'blocked' || rawMerge === 'unstable' ? 'blocked' : 'unknown';

    if (closed || !headSha) {
      return {
        unchanged: false, etag: prRes.etag || '', closed, merged,
        branch: pr.head?.ref ?? '', base_ref: pr.base?.ref ?? '', head_sha: headSha,
        is_fork: isFork, ci_state: 'unknown', review_state: 'none', mergeable_state: mergeableState,
        checks_in_progress: false, failed_checks: [], feedback: [],
      };
    }

    const [checksRes, statusRes, reviewsRes, prCommRes, issueCommRes] = await Promise.all([
      this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/commits/${headSha}/check-runs`, query: 'per_page=100' }),
      this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/commits/${headSha}/status` }),
      this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/pulls/${ctx.prNumber}/reviews`, query: 'per_page=50' }),
      this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/pulls/${ctx.prNumber}/comments`, query: 'per_page=50' }),
      this.request({ ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/issues/${ctx.prNumber}/comments`, query: 'per_page=50' }),
    ]);

    const checkRuns = checksRes.status === 200 ? (parseJsonSafe(checksRes.body, 'check-runs').check_runs ?? []) : [];
    const commitStatus = statusRes.status === 200 ? parseJsonSafe(statusRes.body, 'status') : { statuses: [] };
    let checksInProgress = false, hasPassing = false;
    const failedChecks = [];
    for (const run of checkRuns) {
      if (run.status !== 'completed') { checksInProgress = true; continue; }
      const conc = String(run.conclusion ?? '').toLowerCase();
      if (FAILING_CONCLUSIONS.has(conc)) {
        failedChecks.push({
          source_id: `check_run:${run.id}`,
          job_id: run.id,
          name: run.name ?? 'check',
          conclusion: conc,
          summary: [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join('\n'),
          log_excerpt: '',
        });
      } else if (PASSING_CONCLUSIONS.has(conc)) hasPassing = true;
    }
    for (const st of commitStatus.statuses ?? []) {
      const checkStatus = String(st['state'] ?? '').toLowerCase();
      if (checkStatus === 'pending') checksInProgress = true;
      else if (checkStatus === 'failure' || checkStatus === 'error') {
        failedChecks.push({
          source_id: `status:${st.context ?? 'ci'}:${st.id ?? headSha.slice(0, 8)}`,
          name: st.context ?? 'status',
          conclusion: checkStatus,
          summary: st.description ?? '',
          log_excerpt: '',
        });
      } else if (checkStatus === 'success') hasPassing = true;
    }
    if (ctx.fetchLogs !== false && failedChecks.length > 0) {
      for (const chk of failedChecks.slice(0, FORGE_SANITIZE_LIMITS.maxFailedChecks)) {
        if (!chk.job_id) continue;
        try {
          const logRes = await this.request({
            ...ctx, provider: ForgeProvider.github, path: `/repos/${ctx.repo}/actions/jobs/${chk.job_id}/logs`,
            max_bytes: 128 * 1024,
          });
          if (logRes.status === 200 && logRes.body) chk.log_excerpt = logRes.body;
        } catch (err) { void err; /* best-effort job log fetch; check summary still preserved */ }
      }
    }
    const ciState = failedChecks.length > 0 ? 'failing' : checksInProgress ? 'pending' : hasPassing ? 'passing' : 'unknown';

    const reviews = reviewsRes.status === 200 ? parseJsonSafe(reviewsRes.body, 'reviews') : [];
    const latestReviewByUser = new Map();
    const feedback = [];
    for (const rev of Array.isArray(reviews) ? reviews : []) {
      const login = String(rev.user?.login ?? '').toLowerCase();
      const reviewDecision = String(rev['state'] ?? '').toUpperCase();
      if (login && (reviewDecision === 'APPROVED' || reviewDecision === 'CHANGES_REQUESTED' || reviewDecision === 'DISMISSED')) {
        latestReviewByUser.set(login, reviewDecision);
      }
      if (reviewDecision === 'CHANGES_REQUESTED' || (reviewDecision === 'COMMENTED' && String(rev.body ?? '').trim())) {
        feedback.push({
          event_kind: reviewDecision === 'CHANGES_REQUESTED' ? 'changes_requested' : 'review_comment',
          source_id: `review:${rev.id}`,
          actor_login: login,
          body: String(rev.body ?? ''),
          created_at: rev.submitted_at ?? '',
        });
      }
    }
    const reviewValues = [...latestReviewByUser.values()];
    const reviewState = reviewValues.includes('CHANGES_REQUESTED')
      ? 'changes_requested'
      : reviewValues.includes('APPROVED') ? 'approved' : 'none';

    const pushComments = (res, prefix) => {
      if (res.status !== 200) return;
      const items = parseJsonSafe(res.body, prefix);
      for (const c of Array.isArray(items) ? items : []) {
        const body = String(c.body ?? '').trim();
        if (!body) continue;
        feedback.push({
          event_kind: 'review_comment',
          source_id: `${prefix}:${c.id}`,
          actor_login: String(c.user?.login ?? '').toLowerCase(),
          body,
          path: c.path ?? undefined,
          line: Number.isInteger(c.line) ? c.line : undefined,
          created_at: c.created_at ?? '',
        });
      }
    };
    pushComments(prCommRes, 'pr_comment');
    pushComments(issueCommRes, 'issue_comment');

    return {
      unchanged: false, etag: prRes.etag || '', closed: false, merged: false,
      branch: pr.head?.ref ?? '', base_ref: pr.base?.ref ?? '', head_sha: headSha,
      is_fork: isFork, ci_state: ciState, review_state: reviewState, mergeable_state: mergeableState,
      checks_in_progress: checksInProgress, failed_checks: failedChecks, feedback,
      rate_limit_remaining: prRes.rate_limit_remaining,
    };
  }
}

export function getForgeAdapter(provider, requester) {
  if (provider === ForgeProvider.github) return new GitHubForgeAdapter(requester);
  if (provider === ForgeProvider.gitlab) return new GitLabForgeAdapter(requester);
  throw new StudioError('invalid-input', `unsupported forge provider: ${provider}`);
}
