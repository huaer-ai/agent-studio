// v2.8 Inline PR Review Threads (Read, Reply, Resolve/Reopen) for GitHub GraphQL & GitLab Discussions.
// Enforces HTTPS-only SSRF guards and reads AGENT_STUDIO_GIT_TOKEN strictly from CredentialStore.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { isLoopbackOrMetadataPluginHost, isPrivateOrLoopbackPluginHost } from '../profiles/host-guard.mjs';
import { applyWorkspaceHunk, listWorkspaceCommits, showWorkspaceCommit } from '../git/hunk-ops.mjs';

export const GIT_PR_EXT_RPC_METHODS = Object.freeze([
  'git.hunk.apply',
  'git.commits',
  'git.commit.show',
  'pr.threads',
  'pr.thread.reply',
  'pr.thread.resolve',
]);

const GITHUB_THREADS_QUERY = `
query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      reviewThreads(first:50) {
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

function assertSafeForgeHost(host, provider) {
  const h = String(host ?? '').trim().toLowerCase();
  requireThat(Boolean(h) && !isLoopbackOrMetadataPluginHost(h), 'ssrf-blocked', `blocked forge host: ${h}`);
  if (provider === 'github' && h !== 'github.com' && isPrivateOrLoopbackPluginHost(h)) {
    throw new StudioError('ssrf-blocked', `private GitHub Enterprise host blocked: ${h}`);
  }
  return h;
}

function githubGraphqlEndpoint(host) {
  const h = assertSafeForgeHost(host, 'github');
  return h === 'github.com' ? 'https://api.github.com/graphql' : `https://${h}/api/graphql`;
}

function gitlabDiscussionsBase(host, repo, mrIid) {
  const h = assertSafeForgeHost(host, 'gitlab');
  return `https://${h}/api/v4/projects/${encodeURIComponent(repo)}/merge_requests/${encodeURIComponent(String(mrIid))}/discussions`;
}

async function resolveGitToken(getCredentialProvider) {
  const provider = typeof getCredentialProvider === 'function' ? getCredentialProvider() : getCredentialProvider;
  if (!provider) return '';
  for (const ref of ['AGENT_STUDIO_GIT_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN']) {
    try {
      const raw = typeof provider.resolve === 'function' ? await provider.resolve(ref) : await provider.get?.(ref);
      const val = typeof raw === 'string' ? raw : (raw && typeof raw.value === 'string' ? raw.value : '');
      if (val.trim()) return val.trim();
    } catch { /* try next */ }
  }
  return '';
}

async function forgeJson(fetchFn, url, { method = 'GET', headers = {}, body, signal } = {}) {
  const res = await fetchFn(url, {
    method,
    headers: { accept: 'application/json', 'user-agent': 'agent-studio', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal,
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
  return json;
}

function splitOwnerRepo(repo) {
  const parts = String(repo ?? '').split('/').filter(Boolean);
  requireThat(parts.length === 2, 'invalid-input', `expected owner/repo, got "${repo}"`);
  return { owner: parts[0], name: parts[1] };
}

/** List inline review threads for a bound PR/MR (supports GitHub GraphQL and GitLab MR discussions). */
export async function listPrReviewThreads(principal, input, { prReactions, getCredentialProvider, fetchImpl = globalThis.fetch, signal } = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const includeResolved = input.include_resolved === true;
  const binding = prReactions.get(principal, bindingId);
  const token = await resolveGitToken(getCredentialProvider);
  if (!token) {
    return { binding_id: bindingId, needs_token: true, threads: [], unresolved_count: 0, total_count: 0 };
  }

  let threads = [];
  if (binding.provider === 'gitlab') {
    const url = `${gitlabDiscussionsBase(binding.host, binding.repo, binding.pr_number)}?per_page=50`;
    const list = await forgeJson(fetchImpl, url, { headers: { 'PRIVATE-TOKEN': token }, signal });
    for (const d of (Array.isArray(list) ? list : [])) {
      const notes = (Array.isArray(d?.notes) ? d.notes : []).filter(n => !n?.system);
      if (notes.length === 0) continue;
      const resolvable = notes.some(n => n?.resolvable === true);
      if (!resolvable && !notes[0]?.position?.new_path) continue;
      const isResolved = resolvable && notes.every(n => !n.resolvable || n.resolved === true);
      const pos = notes[0]?.position ?? {};
      threads.push({
        id: String(d.id),
        is_resolved: isResolved,
        is_outdated: false,
        path: pos.new_path || pos.old_path || '',
        line: pos.new_line ?? pos.old_line ?? null,
        comments: notes.map(n => ({
          id: String(n.id),
          author: n.author?.username || n.author?.name || 'reviewer',
          body: String(n.body ?? '').slice(0, 4000),
          created_at: n.created_at || '',
          url: '',
        })),
      });
    }
  } else {
    const { owner, name } = splitOwnerRepo(binding.repo);
    const data = await forgeJson(fetchImpl, githubGraphqlEndpoint(binding.host), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: { query: GITHUB_THREADS_QUERY, variables: { owner, name, number: Number(binding.pr_number) } },
      signal,
    });
    const nodes = data?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
    threads = nodes.filter(Boolean).map(th => {
      const commentNodes = (th.comments?.nodes ?? []).filter(Boolean);
      const rawHunk = commentNodes.find(c => typeof c.diffHunk === 'string' && c.diffHunk.trim())?.diffHunk ?? '';
      return {
        id: String(th.id),
        is_resolved: Boolean(th.isResolved),
        is_outdated: Boolean(th.isOutdated),
        path: th.path || '',
        line: th.line ?? th.originalLine ?? null,
        ...(rawHunk ? { diff_hunk: rawHunk.slice(-1200) } : {}),
        comments: commentNodes.map(c => ({
          id: String(c.id),
          author: c.author?.login || 'reviewer',
          body: String(c.body ?? '').slice(0, 4000),
          created_at: c.createdAt || '',
          url: c.url || '',
        })),
      };
    });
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
export async function replyToPrReviewThread(principal, input, { prReactions, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal } = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const threadId = text(input.thread_id, 'thread_id', 200);
  const body = text(input.body, 'body', 8000);
  const binding = prReactions.get(principal, bindingId);
  const token = await resolveGitToken(getCredentialProvider);
  requireThat(Boolean(token), 'git-token-missing', 'AGENT_STUDIO_GIT_TOKEN is required to reply to PR review threads');

  let comment;
  if (binding.provider === 'gitlab') {
    const url = `${gitlabDiscussionsBase(binding.host, binding.repo, binding.pr_number)}/${encodeURIComponent(threadId)}/notes`;
    const created = await forgeJson(fetchImpl, url, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' },
      body: { body },
      signal,
    });
    comment = {
      id: String(created?.id ?? ''),
      author: created?.author?.username || 'you',
      body: String(created?.body ?? body),
      created_at: created?.created_at || new Date().toISOString(),
    };
  } else {
    const data = await forgeJson(fetchImpl, githubGraphqlEndpoint(binding.host), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: { query: GITHUB_REPLY_MUTATION, variables: { threadId, body } },
      signal,
    });
    const c = data?.data?.addPullRequestReviewThreadReply?.comment ?? {};
    comment = {
      id: String(c.id ?? ''),
      author: c.author?.login || 'you',
      body: String(c.body ?? body),
      created_at: c.createdAt || new Date().toISOString(),
      url: c.url || '',
    };
  }
  store?.audit?.(principal, 'pr.thread.reply', bindingId, 'replied', { thread_id: threadId });
  return { binding_id: bindingId, thread_id: threadId, comment };
}

/** Resolve or reopen an inline PR/MR review thread. */
export async function setPrReviewThreadResolved(principal, input, { prReactions, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal } = {}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const threadId = text(input.thread_id, 'thread_id', 200);
  const resolved = input.resolved !== false;
  const binding = prReactions.get(principal, bindingId);
  const token = await resolveGitToken(getCredentialProvider);
  requireThat(Boolean(token), 'git-token-missing', 'AGENT_STUDIO_GIT_TOKEN is required to resolve PR review threads');

  if (binding.provider === 'gitlab') {
    const url = `${gitlabDiscussionsBase(binding.host, binding.repo, binding.pr_number)}/${encodeURIComponent(threadId)}`;
    await forgeJson(fetchImpl, url, {
      method: 'PUT',
      headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' },
      body: { resolved },
      signal,
    });
  } else {
    await forgeJson(fetchImpl, githubGraphqlEndpoint(binding.host), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: { query: resolved ? GITHUB_RESOLVE_MUTATION : GITHUB_UNRESOLVE_MUTATION, variables: { threadId } },
      signal,
    });
  }
  store?.audit?.(principal, 'pr.thread.resolve', bindingId, resolved ? 'resolved' : 'reopened', { thread_id: threadId });
  return { binding_id: bindingId, thread_id: threadId, resolved };
}

export async function dispatchGitPrExtRpc(method, input, signal, principal, deps = {}) {
  const { workspaces, router, git, store } = deps;
  switch (method) {
    case 'git.hunk.apply': {
      fields(input, ['workspace_id', 'path', 'hunk_index', 'action', 'confirm'], ['workspace_id', 'path', 'hunk_index', 'action']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      const entry = router.serving(ws.anchor_path);
      const gitSvc = git?.for ? git.for(ws.anchor_path) : null;
      const res = await applyWorkspaceHunk({
        entry, gitSvc, path: input.path, hunk_index: input.hunk_index, action: input.action, confirm: input.confirm === true, signal,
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
