// Wave AA1-B: Outbound GitHub/GitLab Formal PR Review Submission (`pr.review.submit`).
// Submits APPROVE / REQUEST_CHANGES / COMMENT with optional inline line/range diff comments directly
// to GitHub REST or GitLab Discussions + Approvals, enforcing SSRF guards & expected_head_sha pinning.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { assertSafeCentralUrl } from '../profiles/host-guard.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { resolveForgeToken, resolveProfileHostSpec } from './pr-delivery.mjs';
import { explainHostEgressWriteError } from './forge-egress.mjs';

export const PR_REVIEW_SUBMIT_METHODS = Object.freeze(['pr.review.submit']);

const VALID_EVENTS = new Set(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);
const TIMEOUT_MS = 15_000;
const MAX_INLINE_COMMENTS = 30;
const MULTILINE_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function safeMultiline(raw, name, maxLen) {
  requireThat(typeof raw === 'string' && !MULTILINE_CTRL_RE.test(raw), 'invalid-input', `${name} must be a valid string`);
  const clean = raw.trim();
  requireThat(clean.length <= maxLen, 'invalid-input', `${name} exceeds ${maxLen} chars`);
  return clean;
}

async function safeForgeEndpoint(url, hostSpec, fetchImpl) {
  await assertSafeCentralUrl(url, {
    allowPrivate: Boolean(hostSpec),
    allowHttp: false,
    skipDns: fetchImpl !== globalThis.fetch,
    code: 'ssrf-blocked',
  });
  return url;
}

function githubApiBase(host, hostSpec) {
  const custom = hostSpec?.api_base ? String(hostSpec.api_base).replace(/\/+$/, '') : '';
  if (custom) return custom.replace(/\/graphql$/, '/v3');
  const h = String(host ?? '').trim().toLowerCase();
  return h === 'github.com' ? 'https://api.github.com' : `https://${h}/api/v3`;
}

function gitlabApiBase(host, hostSpec) {
  const custom = hostSpec?.api_base ? String(hostSpec.api_base).replace(/\/+$/, '') : '';
  if (custom) return custom.endsWith('/api/v4') ? custom : `${custom}/api/v4`;
  return `https://${String(host ?? '').trim().toLowerCase()}/api/v4`;
}

async function forgePost(fetchFn, url, { headers = {}, body, signal, allowPrivate = false } = {}) {
  const limit = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const res = await pinnedCentralFetch(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'agent-studio', ...headers },
    body: JSON.stringify(body ?? {}),
    redirect: 'error',
    signal: combined,
    timeoutMs: TIMEOUT_MS,
    maxBytes: 512 * 1024,
    allowPrivate,
    allowHttp: false,
    code: 'ssrf-blocked',
    fetchImpl: fetchFn,
  });
  const raw = await res.text();
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (!res.ok) {
    const detail = json?.message || json?.error || raw.slice(0, 220) || `HTTP ${res.status}`;
    throw new StudioError('forge-api-error', `Forge API ${res.status}: ${detail}`);
  }
  return json;
}

function validateInlineComments(rawList) {
  if (rawList === undefined || rawList === null) return [];
  requireThat(Array.isArray(rawList) && rawList.length <= MAX_INLINE_COMMENTS, 'invalid-input', `at most ${MAX_INLINE_COMMENTS} inline review comments`);
  return rawList.map((item, idx) => {
    requireThat(item && typeof item === 'object', 'invalid-input', `comments[${idx}] must be an object`);
    const path = text(item.path, `comments[${idx}].path`, 512).replace(/\\/g, '/').trim();
    requireThat(path && !path.startsWith('/') && !path.split('/').includes('..'), 'invalid-input', `invalid comment path: ${path}`);
    const body = safeMultiline(item.body, `comments[${idx}].body`, 4000);
    requireThat(body.length > 0, 'invalid-input', `comments[${idx}].body cannot be empty`);
    const line = item.line !== undefined && item.line !== null ? Number(item.line) : null;
    const endLine = item.end_line !== undefined && item.end_line !== null ? Number(item.end_line) : null;
    const side = String(item.side ?? 'new').toLowerCase() === 'old' ? 'LEFT' : 'RIGHT';
    if (line !== null) {
      requireThat(Number.isInteger(line) && line >= 1, 'invalid-input', `comments[${idx}].line must be >= 1`);
    }
    if (endLine !== null) {
      requireThat(line !== null && Number.isInteger(endLine) && endLine >= line, 'invalid-input', `comments[${idx}].end_line must be >= line`);
    }
    return { path, line, end_line: endLine, side, body };
  });
}

export async function submitPrReview(principal, input, deps = {}) {
  const { prReactions, workspaces, profiles, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal } = deps;
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  fields(input ?? {}, ['binding_id', 'event', 'body', 'comments', 'expected_head_sha'], ['binding_id', 'event']);

  const bindingId = text(input.binding_id, 'binding_id', 128);
  const event = text(input.event, 'event', 32).trim().toUpperCase();
  requireThat(VALID_EVENTS.has(event), 'invalid-input', 'event must be APPROVE, REQUEST_CHANGES, or COMMENT');
  const body = input.body !== undefined ? safeMultiline(input.body, 'body', 8000) : '';
  const comments = validateInlineComments(input.comments);
  if (event === 'REQUEST_CHANGES' || event === 'COMMENT') {
    requireThat(body.length > 0 || comments.length > 0, 'invalid-input', `${event} requires a review body or at least one inline comment`);
  }

  const binding = prReactions.get(principal, bindingId);
  const expectedSha = input.expected_head_sha ? text(input.expected_head_sha, 'expected_head_sha', 64).trim() : '';
  if (event === 'APPROVE') {
    requireThat(Boolean(expectedSha), 'expected-head-sha-required', 'APPROVE requires expected_head_sha to prevent reviewing a moved PR head');
    const knownSha = String(binding.last_head_sha ?? binding.head_sha ?? '').trim();
    if (knownSha && !knownSha.startsWith(expectedSha) && !expectedSha.startsWith(knownSha)) {
      throw new StudioError('head-sha-mismatch', `PR head moved (expected ${expectedSha.slice(0, 10)}, current ${knownSha.slice(0, 10)})`);
    }
  }

  let hostId = '';
  if (binding?.environment_id && typeof workspaces?.get === 'function') {
    try { hostId = workspaces.get(principal, binding.environment_id)?.host_id ?? ''; } catch { hostId = ''; }
  }
  const spec = hostId && profiles
    ? resolveProfileHostSpec(principal, hostId, binding.host, profiles)
    : { hostSpec: null, gitTokenRef: null, hostAllowed: false, hasConfiguredPolicy: false };
  const cred = await resolveForgeToken({
    host: binding.host, hostSpec: spec.hostSpec, gitTokenRef: spec.gitTokenRef,
    hostAllowed: spec.hostAllowed, hasConfiguredPolicy: spec.hasConfiguredPolicy,
    provider: binding.provider, getCredentialProvider,
  });
  const token = cred?.token ?? '';
  requireThat(Boolean(token), 'git-token-missing', 'AGENT_STUDIO_GIT_TOKEN is required to submit PR reviews');

  let reviewId = '';
  let htmlUrl = binding.pr_url ?? '';
  let postedComments = 0;

  try {
    if (binding.provider === 'gitlab') {
      const base = gitlabApiBase(binding.host, spec.hostSpec);
      const mrBase = `${base}/projects/${encodeURIComponent(binding.repo)}/merge_requests/${encodeURIComponent(String(binding.pr_number))}`;
      const summaryLines = [];
      if (body) summaryLines.push(body);
      for (const c of comments) {
        const loc = c.line ? `${c.path}:L${c.line}${c.end_line && c.end_line > c.line ? `-L${c.end_line}` : ''}` : c.path;
        summaryLines.push(`- \`${loc}\`: ${c.body}`);
        postedComments += 1;
      }
      if (summaryLines.length > 0) {
        const notesUrl = await safeForgeEndpoint(`${mrBase}/notes`, spec.hostSpec, fetchImpl);
        const noteRes = await forgePost(fetchImpl, notesUrl, {
          headers: { 'PRIVATE-TOKEN': token },
          body: { body: summaryLines.join('\n') },
          signal,
          allowPrivate: Boolean(spec.hostSpec),
        });
        reviewId = String(noteRes?.id ?? '');
      }
      if (event === 'APPROVE') {
        const approveUrl = await safeForgeEndpoint(`${mrBase}/approve`, spec.hostSpec, fetchImpl);
        await forgePost(fetchImpl, approveUrl, {
          headers: { 'PRIVATE-TOKEN': token },
          body: expectedSha ? { sha: expectedSha } : {},
          signal,
          allowPrivate: Boolean(spec.hostSpec),
        });
      }
    } else {
      const parts = String(binding.repo ?? '').split('/').filter(Boolean);
      requireThat(parts.length === 2, 'invalid-input', `expected owner/repo, got "${binding.repo}"`);
      const apiBase = githubApiBase(binding.host, spec.hostSpec);
      const url = await safeForgeEndpoint(`${apiBase}/repos/${parts[0]}/${parts[1]}/pulls/${encodeURIComponent(String(binding.pr_number))}/reviews`, spec.hostSpec, fetchImpl);

      const inline = [];
      const fileFallbackNotes = [];
      for (const c of comments) {
        if (c.line) {
          const entry = { path: c.path, body: c.body, side: c.side, line: c.end_line && c.end_line > c.line ? c.end_line : c.line };
          if (c.end_line && c.end_line > c.line) {
            entry.start_line = c.line;
            entry.start_side = c.side;
          }
          inline.push(entry);
        } else {
          fileFallbackNotes.push(`- **\`${c.path}\`**: ${c.body}`);
        }
      }
      const fullBody = [body, ...(fileFallbackNotes.length > 0 ? ['### File Comments', ...fileFallbackNotes] : [])].filter(Boolean).join('\n\n');
      const payload = {
        event,
        ...(fullBody ? { body: fullBody } : {}),
        ...(expectedSha ? { commit_id: expectedSha } : {}),
        ...(inline.length > 0 ? { comments: inline } : {}),
      };
      const res = await forgePost(fetchImpl, url, {
        headers: { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
        body: payload,
        signal,
        allowPrivate: Boolean(spec.hostSpec),
      });
      reviewId = String(res?.id ?? '');
      htmlUrl = res?.html_url || htmlUrl;
      postedComments = inline.length + fileFallbackNotes.length;
    }
  } catch (err) {
    throw explainHostEgressWriteError(err, { hostSpec: spec.hostSpec, host: binding.host, action: 'Submitting PR review' });
  }

  store?.audit?.(principal, 'pr.review.submit', bindingId, event.toLowerCase(), {
    pr_number: binding.pr_number,
    comments_count: postedComments,
  });
  return { binding_id: bindingId, event, review_id: reviewId, html_url: htmlUrl, comments_count: postedComments };
}
