// v2.8 Inline PR Review Threads (Read, Reply, Resolve/Reopen) for GitHub GraphQL & GitLab Discussions.
// Enforces HTTPS-only DNS SSRF guards, Profile host allowlist scoping, pagination, and zero-plaintext CredentialStore resolution.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { assertSafeCentralUrl } from '../profiles/host-guard.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { applyWorkspaceHunk, listWorkspaceCommits, showWorkspaceCommit } from '../git/hunk-ops.mjs';
import { resolveForgeToken, resolveProfileHostSpec } from './pr-delivery.mjs';
import { explainHostEgressWriteError, groupGitHubPullCommentsToThreads, hostEgressGetJson, shouldUseHostEgress } from './forge-egress.mjs';

export const GIT_PR_EXT_RPC_METHODS = Object.freeze([
  'git.hunk.apply',
  'git.commits',
  'git.commit.show',
  'pr.threads',
  'pr.thread.reply',
  'pr.thread.resolve',
]);

const FORGE_THREAD_TIMEOUT_MS = 12_000;
const MAX_THREAD_PAGES = 4;

const GITHUB_THREADS_QUERY = `
query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      reviewThreads(first:50, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first:20) {
            nodes {
              id
              body
              diffHunk
              createdAt
              url
              author { login }
            }
          }
        }
      }
    }
  }
}`;

const GITHUB_REPLY_MUTATION = `
mutation($threadId:ID!, $body:String!) {
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) {
    comment { id body createdAt url author { login } }
  }
}`;

const GITHUB_RESOLVE_MUTATION = `
mutation($threadId:ID!) {
  resolveReviewThread(input:{threadId:$threadId}) {
    thread { id isResolved }
  }
}`;

const GITHUB_UNRESOLVE_MUTATION = `
mutation($threadId:ID!) {
  unresolveReviewThread(input:{threadId:$threadId}) {
    thread { id isResolved }
  }
}`;

async function resolveSafeEndpoint(url, hostSpec, fetchImpl, { skipDns = false } = {}) {
  await assertSafeCentralUrl(url, {
    allowPrivate: Boolean(hostSpec),
    allowHttp: false,
    skipDns: skipDns || fetchImpl !== globalThis.fetch,
    code: 'ssrf-blocked',
  });
  return url;
}

async function githubGraphqlEndpoint(host, hostSpec, fetchImpl, opts = {}) {
  const custom = hostSpec?.api_base ? String(hostSpec.api_base).replace(/\/+$/, '') : '';
  let url;
  if (custom) {
    url = custom.endsWith('/graphql') ? custom : `${custom.replace(/\/api\/v3$/, '/api')}/graphql`;
  } else {
    const h = String(host ?? '').trim().toLowerCase();
    url = h === 'github.com' ? 'https://api.github.com/graphql' : `https://${h}/api/graphql`;
  }
  return resolveSafeEndpoint(url, hostSpec, fetchImpl, opts);
}

async function gitlabDiscussionsBase(host, hostSpec, repo, mrIid, fetchImpl, opts = {}) {
  const custom = hostSpec?.api_base ? String(hostSpec.api_base).replace(/\/+$/, '') : '';
  const base = custom
    ? (custom.endsWith('/api/v4') ? custom : `${custom}/api/v4`)
    : `https://${String(host ?? '').trim().toLowerCase()}/api/v4`;
  const url = `${base}/projects/${encodeURIComponent(repo)}/merge_requests/${encodeURIComponent(String(mrIid))}/discussions`;
  return resolveSafeEndpoint(url, hostSpec, fetchImpl, opts);
}

async function resolveScopedThreadAuth(principal, binding, { workspaces, profiles, getCredentialProvider }) {
  let hostId = '';
  if (binding?.environment_id) {
    if (typeof workspaces?.get === 'function') {
      try { hostId = workspaces.get(principal, binding.environment_id)?.host_id ?? ''; } catch { hostId = ''; }
    }
    if (!hostId && typeof workspaces?.list === 'function') {
      try { hostId = workspaces.list(principal, { include_failed: true })?.find(w => w.workspace_id === binding.environment_id)?.host_id ?? ''; } catch { hostId = ''; }
    }
  }
  const spec = hostId && profiles
    ? resolveProfileHostSpec(principal, hostId, binding.host, profiles)
    : { hostSpec: null, gitTokenRef: null, hostAllowed: false, hasConfiguredPolicy: false };
  const cred = await resolveForgeToken({
    host: binding.host,
    hostSpec: spec.hostSpec,
    gitTokenRef: spec.gitTokenRef,
    hostAllowed: spec.hostAllowed,
    hasConfiguredPolicy: spec.hasConfiguredPolicy,
    provider: binding.provider,
    getCredentialProvider,
  });
  return { token: cred?.token ?? '', hostSpec: spec.hostSpec, hostId };
}

async function forgeJson(fetchFn, url, { method = 'GET', headers = {}, body, signal, returnHeaders = false, allowPrivate = false } = {}) {
  const limit = AbortSignal.timeout(FORGE_THREAD_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const res = await pinnedCentralFetch(url, {
    method,
    headers: { accept: 'application/json', 'user-agent': 'agent-studio', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal: combined,
    timeoutMs: FORGE_THREAD_TIMEOUT_MS,
    maxBytes: 1024 * 1024,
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
  if (Array.isArray(json?.errors) && json.errors.length > 0) {
    throw new StudioError('forge-api-error', json.errors[0]?.message || 'GraphQL error');
  }
  return returnHeaders ? { data: json, headers: res.headers } : json;
}

function splitOwnerRepo(repo) {
  const parts = String(repo ?? '').split('/').filter(Boolean);
  requireThat(parts.length === 2, 'invalid-input', `expected owner/repo, got "${repo}"`);
  return { owner: parts[0], name: parts[1] };
}

function parseGitLabDiscussions(items) {
  const out = [];
  for (const d of Array.isArray(items) ? items : []) {
    const notes = (Array.isArray(d?.notes) ? d.notes : []).filter(n => !n?.system);
    if (notes.length === 0) continue;
    const resolvable = notes.some(n => n?.resolvable === true);
    if (!resolvable && !notes[0]?.position?.new_path) continue;
    const isResolved = resolvable && notes.every(n => !n.resolvable || n.resolved === true);
    const pos = notes[0]?.position ?? {};
    out.push({
      id: String(d.id), is_resolved: isResolved, is_outdated: false,
      path: pos.new_path || pos.old_path || '', line: pos.new_line ?? pos.old_line ?? null,
      comments: notes.map(n => ({ id: String(n.id), author: n.author?.username || n.author?.name || 'reviewer', body: String(n.body ?? '').slice(0, 4000), created_at: n.created_at || '', url: '' })),
    });
  }
  return out;
}

/** List inline review threads for a bound PR/MR (supports host_egress for private forges & central_direct GraphQL/REST). */
export async function listPrReviewThreads(principal, input, {
  prReactions, workspaces, profiles, daemons, getCredentialProvider, fetchImpl = globalThis.fetch, signal,
} = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const includeResolved = input.include_resolved === true;
  const binding = prReactions.get(principal, bindingId);
  const { token, hostSpec, hostId } = await resolveScopedThreadAuth(principal, binding, { workspaces, profiles, getCredentialProvider });
  const useEgress = shouldUseHostEgress({ hostSpec, hostId, daemons, fetchImpl });

  let threads = [];
  if (useEgress) {
    const isGitLab = binding.provider === 'gitlab';
    const path = isGitLab
      ? `/api/v4/projects/${encodeURIComponent(binding.repo)}/merge_requests/${encodeURIComponent(String(binding.pr_number))}/discussions`
      : `/repos/${binding.repo}/pulls/${encodeURIComponent(String(binding.pr_number))}/comments`;
    const res = await hostEgressGetJson({ daemons, hostId, provider: binding.provider, host: binding.host, path, query: 'per_page=100', signal });
    if (res.status !== 200 || !Array.isArray(res.data)) {
      const detail = res.data?.message || res.data?.error || `HTTP ${res.status}`;
      throw new StudioError('forge-api-error', `Forge API ${res.status}: ${String(detail).slice(0, 220)}`);
    }
    threads = isGitLab ? parseGitLabDiscussions(res.data) : groupGitHubPullCommentsToThreads(res.data);
  } else {
    // Validate static host/IP SSRF guard upfront; perform DNS lookup only when actually fetching with a token.
    const endpoint = binding.provider === 'gitlab'
      ? await gitlabDiscussionsBase(binding.host, hostSpec, binding.repo, binding.pr_number, fetchImpl, { skipDns: !token })
      : await githubGraphqlEndpoint(binding.host, hostSpec, fetchImpl, { skipDns: !token });
    if (!token) {
      return { binding_id: bindingId, needs_token: true, threads: [], unresolved_count: 0, total_count: 0 };
    }
    if (binding.provider === 'gitlab') {
      for (let page = 1; page <= MAX_THREAD_PAGES; page += 1) {
        const url = `${endpoint}?per_page=50&page=${page}`;
        const { data: list, headers } = await forgeJson(fetchImpl, url, { headers: { 'PRIVATE-TOKEN': token }, signal, returnHeaders: true, allowPrivate: Boolean(hostSpec) });
        threads.push(...parseGitLabDiscussions(list));
        const nextPage = Number(headers?.get?.('x-next-page') || 0);
        if (!nextPage || nextPage <= page) break;
      }
    } else {
      const { owner, name } = splitOwnerRepo(binding.repo);
      let after = null;
      for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
        const data = await forgeJson(fetchImpl, endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { query: GITHUB_THREADS_QUERY, variables: { owner, name, number: Number(binding.pr_number), after } },
          signal,
          allowPrivate: Boolean(hostSpec),
        });
        const conn = data?.data?.repository?.pullRequest?.reviewThreads;
        for (const th of (conn?.nodes ?? []).filter(Boolean)) {
          const commentNodes = (th.comments?.nodes ?? []).filter(Boolean);
          const rawHunk = commentNodes.find(c => typeof c.diffHunk === 'string' && c.diffHunk.trim())?.diffHunk ?? '';
          threads.push({
            id: String(th.id), is_resolved: Boolean(th.isResolved), is_outdated: Boolean(th.isOutdated),
            path: th.path || '', line: th.line ?? th.originalLine ?? null,
            ...(rawHunk ? { diff_hunk: rawHunk.slice(-1200) } : {}),
            comments: commentNodes.map(c => ({ id: String(c.id), author: c.author?.login || 'reviewer', body: String(c.body ?? '').slice(0, 4000), created_at: c.createdAt || '', url: c.url || '' })),
          });
        }
        if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
        after = conn.pageInfo.endCursor;
      }
    }
  }

  const totalCount = threads.length;
  const unresolvedCount = threads.filter(t => !t.is_resolved).length;
  const visible = includeResolved ? threads : threads.filter(t => !t.is_resolved);
  return {
    binding_id: bindingId,
    needs_token: false,
    threads: visible,
    unresolved_count: unresolvedCount,
    total_count: totalCount,
  };
}

/** Post a reply to a specific inline PR/MR review thread. */
export async function replyToPrReviewThread(principal, input, {
  prReactions, workspaces, profiles, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal,
} = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const threadId = text(input.thread_id, 'thread_id', 200);
  const body = text(input.body, 'body', 8000);
  const binding = prReactions.get(principal, bindingId);
  const { token, hostSpec } = await resolveScopedThreadAuth(principal, binding, { workspaces, profiles, getCredentialProvider });
  requireThat(Boolean(token), 'git-token-missing', 'AGENT_STUDIO_GIT_TOKEN is required to reply to PR review threads');

  let comment;
  try {
    if (binding.provider === 'gitlab') {
      const base = await gitlabDiscussionsBase(binding.host, hostSpec, binding.repo, binding.pr_number, fetchImpl);
      const url = `${base}/${encodeURIComponent(threadId)}/notes`;
      const created = await forgeJson(fetchImpl, url, { method: 'POST', headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' }, body: { body }, signal, allowPrivate: Boolean(hostSpec) });
      comment = { id: String(created?.id ?? ''), author: created?.author?.username || 'you', body: String(created?.body ?? body), created_at: created?.created_at || new Date().toISOString() };
    } else {
      const endpoint = await githubGraphqlEndpoint(binding.host, hostSpec, fetchImpl);
      const data = await forgeJson(fetchImpl, endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: { query: GITHUB_REPLY_MUTATION, variables: { threadId, body } }, signal, allowPrivate: Boolean(hostSpec) });
      const c = data?.data?.addPullRequestReviewThreadReply?.comment ?? {};
      comment = { id: String(c.id ?? ''), author: c.author?.login || 'you', body: String(c.body ?? body), created_at: c.createdAt || new Date().toISOString(), url: c.url || '' };
    }
  } catch (err) {
    throw explainHostEgressWriteError(err, { hostSpec, host: binding.host, action: 'Replying to PR review thread' });
  }
  store?.audit?.(principal, 'pr.thread.reply', bindingId, 'replied', { thread_id: threadId });
  return { binding_id: bindingId, thread_id: threadId, comment };
}

/** Resolve or reopen an inline PR/MR review thread. */
export async function setPrReviewThreadResolved(principal, input, {
  prReactions, workspaces, profiles, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal,
} = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const threadId = text(input.thread_id, 'thread_id', 200);
  const resolved = input.resolved !== false;
  const binding = prReactions.get(principal, bindingId);
  const { token, hostSpec } = await resolveScopedThreadAuth(principal, binding, { workspaces, profiles, getCredentialProvider });
  requireThat(Boolean(token), 'git-token-missing', 'AGENT_STUDIO_GIT_TOKEN is required to resolve PR review threads');

  try {
    if (binding.provider === 'gitlab') {
      const base = await gitlabDiscussionsBase(binding.host, hostSpec, binding.repo, binding.pr_number, fetchImpl);
      const url = `${base}/${encodeURIComponent(threadId)}`;
      await forgeJson(fetchImpl, url, { method: 'PUT', headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' }, body: { resolved }, signal, allowPrivate: Boolean(hostSpec) });
    } else {
      const endpoint = await githubGraphqlEndpoint(binding.host, hostSpec, fetchImpl);
      await forgeJson(fetchImpl, endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: { query: resolved ? GITHUB_RESOLVE_MUTATION : GITHUB_UNRESOLVE_MUTATION, variables: { threadId } }, signal, allowPrivate: Boolean(hostSpec) });
    }
  } catch (err) {
    throw explainHostEgressWriteError(err, { hostSpec, host: binding.host, action: 'Resolving PR review thread' });
  }
  store?.audit?.(principal, 'pr.thread.resolve', bindingId, resolved ? 'resolved' : 'reopened', { thread_id: threadId });
  return { binding_id: bindingId, thread_id: threadId, resolved };
}

export async function dispatchGitPrExtRpc(method, input, signal, principal, deps = {}) {
  const { workspaces, router, git, store } = deps;
  switch (method) {
    case 'git.hunk.apply': {
      fields(input, ['workspace_id', 'path', 'hunk_index', 'action', 'confirm', 'expected_diff_hash'], ['workspace_id', 'path', 'hunk_index', 'action']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      const entry = router.serving(ws.anchor_path);
      const gitSvc = git?.for ? git.for(ws.anchor_path) : null;
      const res = await applyWorkspaceHunk({
        entry, gitSvc, path: input.path, hunk_index: input.hunk_index, action: input.action, confirm: input.confirm === true,
        ...(input.expected_diff_hash ? { expected_diff_hash: text(input.expected_diff_hash, 'expected_diff_hash', 64) } : {}),
        signal,
      });
      store?.audit?.(principal, 'git.hunk.apply', ws.workspace_id, res.action, { path: res.path, hunk_index: res.hunk_index });
      return res;
    }
    case 'git.commits': {
      fields(input, ['workspace_id', 'limit'], ['workspace_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(Boolean(git?.for), 'git-unavailable', 'git service unavailable');
      return listWorkspaceCommits(git.for(ws.anchor_path), { limit: input.limit, signal });
    }
    case 'git.commit.show': {
      fields(input, ['workspace_id', 'hash', 'path'], ['workspace_id', 'hash']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(Boolean(git?.for), 'git-unavailable', 'git service unavailable');
      return showWorkspaceCommit(git.for(ws.anchor_path), { hash: input.hash, path: input.path ?? '', signal });
    }
    case 'pr.threads':
      fields(input, ['binding_id', 'include_resolved'], ['binding_id']);
      return listPrReviewThreads(principal, input, { ...deps, signal });
    case 'pr.thread.reply':
      fields(input, ['binding_id', 'thread_id', 'body'], ['binding_id', 'thread_id', 'body']);
      return replyToPrReviewThread(principal, input, { ...deps, signal });
    case 'pr.thread.resolve':
      fields(input, ['binding_id', 'thread_id', 'resolved'], ['binding_id', 'thread_id']);
      return setPrReviewThreadResolved(principal, input, { ...deps, signal });
    default:
      throw new StudioError('unknown-method', `unknown git/pr method: ${method}`);
  }
}
