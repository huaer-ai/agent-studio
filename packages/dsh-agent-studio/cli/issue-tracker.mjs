// v2.1 GitHub / GitLab Issues Browser, Workspace Issue Linking & 1-Click Issue-to-Worktree Pipeline.
// Reuses HTTPS + SSRF-guarded forge routing and zero-plaintext CredentialStore token resolution from pr-delivery.mjs.
import { ChannelState, EnvironmentState, StudioError, requireThat, text } from '../store.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { parseForgeRemote, resolveForgeToken, resolveProfileHostSpec } from './pr-delivery.mjs';
import { hostEgressGetJson, shouldUseHostEgress } from './forge-egress.mjs';
import { getWorkspaceLinkedIssue, linkWorkspaceIssue, saveWorkspaceHandoff } from './worktree-handoff.mjs';
import { sharedScriptRunner, triggerWorktreeSetupHooks } from './workspace-scripts.mjs';
import { hydrateWorktreeSharedCache } from './worktree-cache.mjs';

const VALID_STATES = new Set(['open', 'closed', 'all']);
const FORGE_TIMEOUT_MS = 10_000;

async function readOriginUrl(gitSvc, ws, signal) {
  if (gitSvc && typeof gitSvc.run === 'function') {
    try {
      if (typeof gitSvc.guard === 'function') await gitSvc.guard(signal, { fresh: true });
      const res = await gitSvc.run([gitSvc.git, ...BASE_CONFIG, 'remote', 'get-url', 'origin'], {
        cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 8192, signal,
      });
      if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
    } catch (err) {
      console.warn('agent-studio: readOriginUrl git fallback:', err?.message ?? err);
    }
  }
  return String(ws?.worktree?.upstream_url ?? '').trim();
}

async function forgeReadJson({ provider, host, hostSpec, path, token, fetchImpl = globalThis.fetch, signal }) {
  requireThat(typeof fetchImpl === 'function', 'forge-unavailable', 'fetch API unavailable');
  const rawBase = hostSpec?.api_base
    || (provider === 'github' ? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`) : `https://${host}`);
  const apiBase = provider === 'gitlab' ? rawBase.replace(/\/api\/v4\/?$/i, '') : rawBase;
  const headers = {
    'User-Agent': 'agent-studio-central',
    Accept: provider === 'github' ? 'application/vnd.github+json' : 'application/json',
    ...(provider === 'github' ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}),
    ...(token ? (provider === 'github' ? { Authorization: `Bearer ${token}` } : { 'PRIVATE-TOKEN': token }) : {}),
  };
  const limit = AbortSignal.timeout(FORGE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const resp = await pinnedCentralFetch(`${apiBase.replace(/\/+$/, '')}${path}`, {
    method: 'GET',
    headers,
    redirect: 'manual',
    signal: combined,
    timeoutMs: FORGE_TIMEOUT_MS,
    maxBytes: 512 * 1024,
    allowPrivate: Boolean(hostSpec),
    allowHttp: false,
    code: 'forge-egress-denied',
    fetchImpl,
  });
  const raw = await resp.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; }
  catch (err) {
    console.warn('agent-studio: forgeReadJson non-JSON body:', err?.message ?? err);
    data = null;
  }
  return { status: resp.status, data, raw: raw.slice(0, 400) };
}

function normalizeGitHubIssue(item, { repo }) {
  const body = String(item?.body ?? '');
  return {
    number: Number(item.number),
    title: String(item.title ?? '').slice(0, 240),
    state: item.state === 'closed' ? 'closed' : 'open',
    url: typeof item.html_url === 'string' ? item.html_url : null,
    author: item.user?.login ? String(item.user.login) : '',
    labels: Array.isArray(item.labels) ? item.labels.map(l => (typeof l === 'string' ? l : l?.name)).filter(Boolean).slice(0, 10) : [],
    comments_count: Number(item.comments ?? 0),
    updated_at: item.updated_at ?? item.created_at ?? null,
    body_excerpt: body.replace(/\s+/g, ' ').trim().slice(0, 240),
    body: body.slice(0, 6000),
    provider: 'github',
    repo,
  };
}

function normalizeGitLabIssue(item, { repo }) {
  const body = String(item?.description ?? '');
  return {
    number: Number(item.iid),
    title: String(item.title ?? '').slice(0, 240),
    state: item.state === 'closed' ? 'closed' : 'open',
    url: typeof item.web_url === 'string' ? item.web_url : null,
    author: item.author?.username ? String(item.author.username) : '',
    labels: Array.isArray(item.labels) ? item.labels.map(String).filter(Boolean).slice(0, 10) : [],
    comments_count: Number(item.user_notes_count ?? 0),
    updated_at: item.updated_at ?? item.created_at ?? null,
    body_excerpt: body.replace(/\s+/g, ' ').trim().slice(0, 240),
    body: body.slice(0, 6000),
    provider: 'gitlab',
    repo,
  };
}

function filterByQuery(issues, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return issues;
  const numNeedle = q.startsWith('#') ? q.slice(1) : q;
  return issues.filter(it =>
    String(it.number) === numNeedle
    || it.title.toLowerCase().includes(q)
    || it.author.toLowerCase().includes(q)
    || it.labels.some(l => l.toLowerCase().includes(q))
    || it.body_excerpt.toLowerCase().includes(q));
}

export function buildIssueBranchName(issue) {
  const num = Number(issue?.number);
  const labels = Array.isArray(issue?.labels) ? issue.labels.map(l => String(l).toLowerCase()) : [];
  const title = String(issue?.title ?? '').trim();
  const isFix = labels.some(l => l.includes('bug') || l.includes('fix')) || /\b(?:fix|bug|crash|error|broken)\b/i.test(title);
  const prefix = isFix ? 'fix' : 'feat';
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/, '');
  const slug = ascii || 'task';
  return `${prefix}/issue-${num}-${slug}`.slice(0, 64);
}

export function buildIssueHandoffDigest(issue, { repo, branch, comments = [] } = {}) {
  const lines = [
    `Started isolated worktree branch "${branch}" for Issue #${issue.number}: ${issue.title}`,
  ];
  if (repo) lines.push(`Repository: ${repo}`);
  if (issue.url) lines.push(`Issue URL: ${issue.url}`);
  if (Array.isArray(issue.labels) && issue.labels.length > 0) lines.push(`Labels: ${issue.labels.join(', ')}`);
  if (issue.body && String(issue.body).trim()) {
    lines.push('', 'Issue description:', String(issue.body).trim().slice(0, 3200));
  }
  const recent = (Array.isArray(comments) ? comments : []).slice(-4);
  if (recent.length > 0) {
    lines.push('', 'Recent issue comments:');
    for (const c of recent) {
      const who = c.author ? `@${c.author}` : 'comment';
      lines.push(`- ${who}: ${String(c.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 320)}`);
    }
  }
  lines.push('', `When opening a PR from this worktree, reference "Closes #${issue.number}".`);
  return lines.join('\n').slice(0, 5800);
}

/** List GitHub or GitLab Issues for a workspace's origin remote (PRs excluded; works via host_egress or central_direct). */
export async function listWorkspaceIssues(principal, input, {
  workspaces, profiles, git, store, daemons, getCredentialProvider, fetchImpl = globalThis.fetch, signal,
}) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, wsId);
  const linkedIssue = getWorkspaceLinkedIssue(store, ws.workspace_id);
  const state = input.state ? text(input.state, 'state', 16) : 'open';
  requireThat(VALID_STATES.has(state), 'invalid-input', 'state must be open, closed, or all');
  const query = input.query ? text(input.query, 'query', 160).trim() : '';
  const limit = Math.max(1, Math.min(50, Number(input.limit ?? 25) || 25));

  const gitSvc = ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected ? git.for(ws.anchor_path) : null;
  const remoteUrl = await readOriginUrl(gitSvc, ws, signal);
  const parsed = parseForgeRemote(remoteUrl);
  if (!parsed) {
    return {
      workspace_id: ws.workspace_id,
      provider: null,
      host: null,
      repo: null,
      token_configured: false,
      linked_issue: linkedIssue,
      issues: [],
      remote_error: 'no-forge-remote',
    };
  }

  const { hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy } = resolveProfileHostSpec(principal, ws.host_id, parsed.host, profiles);
  requireThat(!hasConfiguredPolicy || hostAllowed, 'forge-egress-denied', `forge host ${parsed.host} is not allowed by host profile egress policy`);
  const useEgress = shouldUseHostEgress({ hostSpec, hostId: ws.host_id, daemons, fetchImpl });
  const cred = useEgress ? null : await resolveForgeToken({
    host: parsed.host, hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy,
    provider: parsed.provider, getCredentialProvider,
  });
  const isGitLab = parsed.provider === 'gitlab';
  const apiPath = isGitLab
    ? `/api/v4/projects/${encodeURIComponent(parsed.repo)}/issues?state=${state === 'open' ? 'opened' : state}&per_page=${limit}&order_by=updated_at&sort=desc${query ? `&search=${encodeURIComponent(query)}` : ''}`
    : `/repos/${parsed.repo}/issues?state=${state}&per_page=${Math.min(100, limit * 2)}&sort=updated&direction=desc`;

  const res = useEgress
    ? await hostEgressGetJson({ daemons, hostId: ws.host_id, provider: parsed.provider, host: parsed.host, path: apiPath, signal })
    : await forgeReadJson({
      provider: parsed.provider, host: parsed.host, hostSpec, path: apiPath, token: cred?.token ?? '', fetchImpl, signal,
    });
  if (res.status !== 200 || !Array.isArray(res.data)) {
    const msg = res.data?.message || `forge returned HTTP ${res.status}`;
    const code = res.status === 401 || res.status === 403 || res.status === 404
      ? (cred || useEgress ? 'forge-unavailable' : 'credential-missing')
      : 'forge-unavailable';
    throw new StudioError(code, String(msg).slice(0, 300));
  }

  const rawItems = isGitLab
    ? res.data.map(it => normalizeGitLabIssue(it, parsed))
    : res.data.filter(it => !it?.pull_request).map(it => normalizeGitHubIssue(it, parsed));
  const filtered = filterByQuery(rawItems, query).slice(0, limit);

  return {
    workspace_id: ws.workspace_id,
    provider: parsed.provider,
    host: parsed.host,
    repo: parsed.repo,
    token_configured: Boolean(cred || hostSpec?.token_ref),
    linked_issue: linkedIssue,
    issues: filtered,
  };
}

/** Fetch one Issue's full body and bounded recent comments from GitHub or GitLab (supports host_egress and central_direct). */
export async function getWorkspaceIssue(principal, input, {
  workspaces, profiles, git, daemons, getCredentialProvider, fetchImpl = globalThis.fetch, signal,
}) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const num = Number(input.issue_number);
  requireThat(Number.isInteger(num) && num > 0, 'invalid-input', 'issue_number must be a positive integer');
  const ws = workspaces.get(principal, wsId);
  const gitSvc = ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected ? git.for(ws.anchor_path) : null;
  const parsed = parseForgeRemote(await readOriginUrl(gitSvc, ws, signal));
  requireThat(Boolean(parsed), 'forge-unavailable', 'could not detect GitHub/GitLab origin remote for this workspace');

  const { hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy } = resolveProfileHostSpec(principal, ws.host_id, parsed.host, profiles);
  requireThat(!hasConfiguredPolicy || hostAllowed, 'forge-egress-denied', `forge host ${parsed.host} is not allowed by host profile egress policy`);
  const useEgress = shouldUseHostEgress({ hostSpec, hostId: ws.host_id, daemons, fetchImpl });
  const cred = useEgress ? null : await resolveForgeToken({
    host: parsed.host, hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy,
    provider: parsed.provider, getCredentialProvider,
  });
  const isGitLab = parsed.provider === 'gitlab';
  const issuePath = isGitLab
    ? `/api/v4/projects/${encodeURIComponent(parsed.repo)}/issues/${num}`
    : `/repos/${parsed.repo}/issues/${num}`;
  const commentsPath = isGitLab
    ? `/api/v4/projects/${encodeURIComponent(parsed.repo)}/issues/${num}/notes?per_page=10&sort=asc`
    : `/repos/${parsed.repo}/issues/${num}/comments?per_page=10`;

  const issueRes = useEgress
    ? await hostEgressGetJson({ daemons, hostId: ws.host_id, provider: parsed.provider, host: parsed.host, path: issuePath, signal })
    : await forgeReadJson({
      provider: parsed.provider, host: parsed.host, hostSpec, path: issuePath, token: cred?.token ?? '', fetchImpl, signal,
    });
  if (issueRes.status !== 200 || !issueRes.data || issueRes.data.pull_request) {
    const msg = issueRes.data?.message || `issue #${num} not found (HTTP ${issueRes.status})`;
    throw new StudioError(issueRes.status === 401 || issueRes.status === 403 ? 'credential-missing' : 'forge-unavailable', String(msg).slice(0, 300));
  }
  const issue = isGitLab ? normalizeGitLabIssue(issueRes.data, parsed) : normalizeGitHubIssue(issueRes.data, parsed);

  let comments = [];
  try {
    const cRes = useEgress
      ? await hostEgressGetJson({ daemons, hostId: ws.host_id, provider: parsed.provider, host: parsed.host, path: commentsPath, signal })
      : await forgeReadJson({
        provider: parsed.provider, host: parsed.host, hostSpec, path: commentsPath, token: cred?.token ?? '', fetchImpl, signal,
      });
    if (cRes.status === 200 && Array.isArray(cRes.data)) {
      comments = cRes.data.filter(c => !c?.system).slice(-10).map(c => ({
        author: isGitLab ? String(c.author?.username ?? '') : String(c.user?.login ?? ''),
        body: String(c.body ?? '').slice(0, 1000),
        created_at: c.created_at ?? null,
      }));
    }
  } catch (err) {
    console.warn('agent-studio: getWorkspaceIssue comments skipped:', err?.message ?? err);
  }
  return { workspace_id: ws.workspace_id, issue, comments };
}

/** Link or unlink a Forge Issue to a workspace (controls auto `Closes #N` in `pr.draft`). */
export function handleLinkWorkspaceIssue(principal, input, { workspaces, store }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, wsId);
  if (input.unlink === true || input.issue_number === null) {
    linkWorkspaceIssue(store, ws.workspace_id, null);
    store?.audit?.(principal, 'issues.link', ws.workspace_id, 'unlinked', {});
    return { workspace_id: ws.workspace_id, linked_issue: null };
  }
  const num = Number(input.issue_number);
  requireThat(Number.isInteger(num) && num > 0, 'invalid-input', 'issue_number must be a positive integer');
  const linked = linkWorkspaceIssue(store, ws.workspace_id, {
    number: num,
    title: input.title ? text(input.title, 'title', 240) : `Issue #${num}`,
    url: typeof input.url === 'string' ? input.url : null,
    provider: input.provider ?? null,
    repo: typeof input.repo === 'string' ? input.repo : null,
    labels: Array.isArray(input.labels) ? input.labels : [],
  });
  store?.audit?.(principal, 'issues.link', ws.workspace_id, 'linked', { issue_number: num });
  return { workspace_id: ws.workspace_id, linked_issue: linked };
}

/** Spawn an isolated Worktree for an Issue, link it for auto `Closes #N`, inject Issue handoff context & run setup hooks. */
export async function startIssueWorktree(principal, input, deps) {
  const { workspaces, router, store, daemons = null, scriptRunner, signal } = deps;
  const wsId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'source workspace must be connected');

  let issue = null;
  let comments = [];
  if (input.issue && typeof input.issue === 'object' && Number.isInteger(Number(input.issue.number)) && Number(input.issue.number) > 0) {
    issue = {
      number: Number(input.issue.number),
      title: text(input.issue.title ?? `Issue #${input.issue.number}`, 'issue.title', 240),
      url: typeof input.issue.url === 'string' ? input.issue.url.slice(0, 500) : null,
      labels: Array.isArray(input.issue.labels) ? input.issue.labels.map(l => String(l).slice(0, 64)).filter(Boolean).slice(0, 10) : [],
      body: typeof input.issue.body === 'string' ? input.issue.body.slice(0, 6000) : '',
      provider: input.issue.provider ?? null,
      repo: typeof input.issue.repo === 'string' ? input.issue.repo.slice(0, 200) : null,
    };
  } else {
    const fetched = await getWorkspaceIssue(principal, { workspace_id: wsId, issue_number: input.issue_number }, { ...deps, signal });
    issue = fetched.issue;
    comments = fetched.comments ?? [];
  }

  const branch = input.branch ? text(input.branch, 'branch', 190) : buildIssueBranchName(issue);
  const baseRef = input.base_ref ? text(input.base_ref, 'base_ref', 190) : '';
  const parentRoot = ws.worktree?.parent_repo_root || ws.remote_root;
  const stem = ws.name.replace(/-wt-[a-z0-9._-]+$/i, '');
  const wsName = `${stem}-issue-${issue.number}`.slice(0, 96);

  const created = await workspaces.create(principal, {
    host_id: ws.host_id,
    root: parentRoot,
    name: wsName,
    kind: ws.kind ?? 'host',
    ...(ws.kind === 'sandbox' && ws.image ? { image: ws.image } : {}),
    worktree: {
      branch,
      ...(baseRef ? { base_ref: baseRef } : {}),
    },
  });

  const linkedIssue = linkWorkspaceIssue(store, created.workspace_id, issue);
  const digest = buildIssueHandoffDigest(issue, { repo: issue.repo, branch: created.worktree?.branch ?? branch, comments });
  saveWorkspaceHandoff(store, created.workspace_id, digest);
  await hydrateWorktreeSharedCache(principal, created, { store, workspaces, router, daemons, signal });
  const setupRuns = triggerWorktreeSetupHooks(principal, created, {
    store, workspaces, router, runner: scriptRunner ?? sharedScriptRunner,
  });

  store?.audit?.(principal, 'issues.start_worktree', created.workspace_id, 'done', {
    source_workspace_id: ws.workspace_id,
    issue_number: issue.number,
    branch: created.worktree?.branch ?? branch,
    setup_hooks_started: setupRuns.length,
  });

  return {
    workspace: created,
    issue,
    linked_issue: linkedIssue,
    branch: created.worktree?.branch ?? branch,
    handoff_saved: true,
    setup_runs: setupRuns,
  };
}
