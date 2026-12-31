// v1.8 Full PR Delivery Closure: offline-capable PR Draft, HTTPS SSRF-guarded PR Create + Auto-Bind,
// Live Failing CI Job Log Tail viewer (`pr.ci_logs`), and SHA-pinned Confirmed PR Merge (`pr.merge`).
import { EnvironmentKind, EnvironmentState, StudioError, requireThat, text } from '../store.mjs';
import { pinnedCentralFetch } from '../profiles/pinned-fetch.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { suggestCommitMessage } from '../git/commit-suggest.mjs';
import { explainHostEgressWriteError } from './forge-egress.mjs';
import { getWorkspaceLinkedIssue } from './worktree-handoff.mjs';
import { attachTaskArtifact, validateTaskArtifactLink } from './assistant-tasks-rpc.mjs';

const MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const LOG_TAIL_LINES = 80;
const MAX_FAILED_CHECKS = 5;
const FORGE_WRITE_TIMEOUT_MS = 15_000;
const CANONICAL_PUBLIC_FORGE_HOSTS = Object.freeze({
  github: 'github.com',
  gitlab: 'gitlab.com',
});

const FORGE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const FORGE_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;

export function parseForgeRemote(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return null;
  let host = '', repo = '';
  const ssh = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(raw);
  if (ssh) { host = ssh[1].toLowerCase(); repo = ssh[2].replace(/^\/+|\/+$/g, ''); }
  else {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'ssh:') {
        host = u.hostname.toLowerCase();
        repo = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
      }
    } catch { return null; }
  }
  if (!host || !FORGE_HOST_RE.test(host) || !repo || /[?#%\s\\]/.test(repo)) return null;
  const segments = repo.split('/');
  const provider = host.includes('gitlab') ? 'gitlab' : 'github';
  const maxSegments = provider === 'gitlab' ? 10 : 2;
  if (segments.length < 2 || segments.length > maxSegments) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !FORGE_REPO_SEG_RE.test(seg)) return null;
  }
  return { provider, host, repo: segments.join('/') };
}

export function buildCompareUrl(parsed, branch, base = '') {
  if (!parsed || !branch || branch === 'HEAD') return null;
  if (parsed.provider === 'gitlab') {
    const baseQ = base ? `&merge_request[target_branch]=${encodeURIComponent(base)}` : '';
    return `https://${parsed.host}/${parsed.repo}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(branch)}${baseQ}`;
  }
  const ref = base && base !== branch ? `${encodeURIComponent(base)}...${encodeURIComponent(branch)}` : encodeURIComponent(branch);
  return `https://${parsed.host}/${parsed.repo}/compare/${ref}?expand=1`;
}

async function runGitSafe(gitSvc, args, { signal } = {}) {
  const res = await gitSvc.run([gitSvc.git, ...BASE_CONFIG, ...args], {
    cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 128 * 1024, signal,
  });
  return res;
}

/** Generate an offline-capable PR title, Markdown body, base branch & compare URL from live workspace git history. */
export async function draftPullRequest(gitSvc, { ws = null, store = null, signal } = {}) {
  if (typeof gitSvc?.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const linkedIssue = getWorkspaceLinkedIssue(store, ws?.workspace_id);
  const branchRes = await runGitSafe(gitSvc, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal });
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : (ws?.worktree?.branch ?? '');
  const remoteRes = await runGitSafe(gitSvc, ['remote', 'get-url', 'origin'], { signal });
  const remoteUrl = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : (ws?.worktree?.upstream_url ?? '');
  const parsed = parseForgeRemote(remoteUrl);

  let base = '';
  const symRes = await runGitSafe(gitSvc, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { signal });
  if (symRes.exitCode === 0 && symRes.stdout.trim()) {
    base = symRes.stdout.trim().replace(/^origin\//, '');
  }
  if (!base && ws?.worktree?.base_ref) base = String(ws.worktree.base_ref).replace(/^origin\//, '');
  if (!base) {
    const mainCheck = await runGitSafe(gitSvc, ['rev-parse', '--verify', 'refs/heads/main'], { signal });
    base = mainCheck.exitCode === 0 ? 'main' : 'master';
  }

  let commits = [];
  if (branch && branch !== base) {
    const refRange = `origin/${base}..HEAD`;
    let logRes = await runGitSafe(gitSvc, ['log', refRange, '--format=%s', '-n', '20'], { signal });
    if (logRes.exitCode !== 0) logRes = await runGitSafe(gitSvc, ['log', `${base}..HEAD`, '--format=%s', '-n', '20'], { signal });
    if (logRes.exitCode === 0) commits = logRes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  }

  let title = '';
  if (commits.length === 1) title = commits[0];
  else if (commits.length > 1) title = commits[0];
  else {
    try {
      const suggested = await suggestCommitMessage(gitSvc, { signal });
      title = suggested?.message ?? '';
    } catch { /* ignore */ }
    if (!title && linkedIssue?.title) {
      title = `${linkedIssue.title} (#${linkedIssue.number})`;
    }
    if (!title && branch && branch !== 'HEAD') {
      title = branch.replace(/^(?:feat|fix|chore|docs|refactor)\//, '').replace(/[-_]+/g, ' ').trim();
    }
  }
  if (!title) title = `Update ${branch || 'workspace'}`;

  let diffStat = '';
  if (branch && branch !== base) {
    let statRes = await runGitSafe(gitSvc, ['diff', '--no-ext-diff', '--no-textconv', '--stat', `origin/${base}...HEAD`], { signal });
    if (statRes.exitCode !== 0) statRes = await runGitSafe(gitSvc, ['diff', '--no-ext-diff', '--no-textconv', '--stat', `${base}...HEAD`], { signal });
    if (statRes.exitCode === 0) diffStat = statRes.stdout.trim().split('\n').slice(0, 15).join('\n');
  }

  const bodyLines = ['## Summary'];
  if (commits.length > 0) {
    for (const c of commits.slice(0, 10)) bodyLines.push(`- ${c}`);
  } else {
    bodyLines.push(`- Changes from branch \`${branch || 'HEAD'}\``);
  }
  if (diffStat) bodyLines.push('', '## Files', '```', diffStat, '```');
  if (linkedIssue?.number && !bodyLines.some(l => new RegExp(`(?:closes|fixes|resolves)\\s+#${linkedIssue.number}\\b`, 'i').test(l))) {
    bodyLines.push('', `Closes #${linkedIssue.number}`);
  }

  return {
    provider: parsed?.provider ?? null,
    host: parsed?.host ?? null,
    repo: parsed?.repo ?? null,
    branch,
    base,
    title: title.slice(0, 140),
    body: bodyLines.join('\n').slice(0, 4000),
    commits,
    ahead: commits.length,
    compare_url: buildCompareUrl(parsed, branch, base),
    ...(linkedIssue ? { linked_issue: linkedIssue } : {}),
  };
}

export function resolveProfileHostSpec(principal, hostId, host, profiles) {
  const normHost = String(host ?? '').trim().toLowerCase();
  try {
    const assigned = profiles?.assignedForExecution?.(principal, hostId)
      ?? (profiles?.assigned?.(hostId) ? profiles.get(principal, profiles.assigned(hostId)) : null);
    const forgeHosts = assigned?.content?.forge?.hosts ?? null;
    const gitHosts = Array.isArray(assigned?.content?.git?.hosts)
      ? assigned.content.git.hosts.map(h => String(h).trim().toLowerCase())
      : [];
    const hostSpec = (forgeHosts && normHost && Object.hasOwn(forgeHosts, normHost)) ? forgeHosts[normHost] : null;
    const inGitHosts = Boolean(normHost) && gitHosts.includes(normHost);
    const gitTokenRef = inGitHosts ? (assigned?.content?.git?.credentials?.token ?? null) : null;
    const hasConfiguredPolicy = Boolean(
      (forgeHosts && Object.keys(forgeHosts).length > 0) || gitHosts.length > 0,
    );
    const hostAllowed = Boolean(hostSpec) || inGitHosts;
    return { hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy };
  } catch (err) {
    console.warn('agent-studio: resolveProfileHostSpec failed:', err?.message ?? err);
    return { hostSpec: null, gitTokenRef: null, hostAllowed: false, hasConfiguredPolicy: false };
  }
}

export function isHostEligibleForCentralToken({ host, provider, hostSpec, hostAllowed = false, hasConfiguredPolicy = false }) {
  if (hostSpec || hostAllowed) return true;
  if (hasConfiguredPolicy) return false;
  const normHost = String(host ?? '').trim().toLowerCase();
  return Boolean(normHost) && CANONICAL_PUBLIC_FORGE_HOSTS[provider] === normHost;
}

export async function resolveForgeToken({
  host = '', hostSpec = null, gitTokenRef = null, hostAllowed = false, hasConfiguredPolicy = false, provider, getCredentialProvider,
}) {
  const providerObj = typeof getCredentialProvider === 'function' ? getCredentialProvider() : getCredentialProvider;
  if (!providerObj || typeof providerObj.resolve !== 'function') return null;
  // I10: never send central Forge/Git tokens to arbitrary sandbox-controlled remote origins.
  if (!isHostEligibleForCentralToken({ host, provider, hostSpec, hostAllowed, hasConfiguredPolicy })) {
    return null;
  }
  const refs = [];
  if (hostSpec?.token_ref) refs.push(hostSpec.token_ref);
  if (gitTokenRef) refs.push(gitTokenRef);
  if (refs.length === 0) {
    refs.push(
      'AGENT_STUDIO_GIT_TOKEN',
      provider === 'gitlab' ? 'AGENT_STUDIO_GITLAB_TOKEN' : 'AGENT_STUDIO_GITHUB_TOKEN',
    );
  }
  for (const ref of new Set(refs.filter(Boolean))) {
    try {
      const hit = await providerObj.resolve(ref);
      const val = typeof hit === 'string' ? hit : (hit && typeof hit.value === 'string' ? hit.value : '');
      if (val.trim()) return { ref, token: val.trim() };
    } catch (err) {
      console.warn(`agent-studio: resolveForgeToken(${ref}) skipped:`, err?.message ?? err);
    }
  }
  return null;
}

async function forgeWriteJson({ provider, host, hostSpec, path, method, payload, token, fetchImpl = globalThis.fetch, signal }) {
  requireThat(typeof fetchImpl === 'function', 'forge-unavailable', 'fetch API unavailable');
  const rawBase = hostSpec?.api_base
    || (provider === 'github' ? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`) : `https://${host}`);
  let apiBase = String(rawBase).replace(/\/+$/, '');
  if (provider === 'gitlab' && apiBase.endsWith('/api/v4') && path.startsWith('/api/v4/')) {
    apiBase = apiBase.slice(0, -'/api/v4'.length);
  }
  const headers = {
    'User-Agent': 'agent-studio-central',
    'Content-Type': 'application/json',
    Accept: provider === 'github' ? 'application/vnd.github+json' : 'application/json',
    ...(provider === 'github' ? { 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${token}` } : { 'PRIVATE-TOKEN': token }),
  };
  const limit = AbortSignal.timeout(FORGE_WRITE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const resp = await pinnedCentralFetch(`${apiBase}${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    redirect: 'manual',
    signal: combined,
    timeoutMs: FORGE_WRITE_TIMEOUT_MS,
    maxBytes: 512 * 1024,
    allowPrivate: Boolean(hostSpec),
    allowHttp: false,
    code: 'forge-egress-denied',
    fetchImpl,
  });
  const raw = await resp.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  return { status: resp.status, data, raw: raw.slice(0, 500) };
}

/** Push branch (optional), create PR/MR via Forge API, and auto-bind to the workspace. */
export async function createPullRequest(principal, input, {
  workspaces, profiles, git, prReactions, assistantTasks, projects, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal,
}) {
  const wsId = text(input.workspace_id ?? input.environment_id, 'workspace_id');
  const taskId = input.task_id ? text(input.task_id, 'task_id', 128) : null;
  if (taskId) validateTaskArtifactLink(principal, { taskId, environmentId: wsId, assistantTasks, projects, workspaces });
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready, 'environment-unavailable', 'workspace must be ready');
  const gitSvc = git.for(ws.anchor_path);
  const draftInfo = await draftPullRequest(gitSvc, { ws, store, signal });
  requireThat(Boolean(draftInfo.provider && draftInfo.host && draftInfo.repo), 'forge-unavailable', 'could not detect GitHub/GitLab origin remote for this workspace');
  const branch = input.branch ? text(input.branch, 'branch', 200) : draftInfo.branch;
  const base = input.base ? text(input.base, 'base', 200) : draftInfo.base;
  const title = input.title ? text(input.title, 'title', 200) : draftInfo.title;
  const body = input.body !== undefined ? String(input.body).slice(0, 8000) : draftInfo.body;
  requireThat(Boolean(branch && branch !== 'HEAD'), 'invalid-input', 'cannot create PR from detached HEAD');
  requireThat(branch !== base, 'invalid-input', `source branch (${branch}) must differ from base branch (${base})`);

  const { hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy } = resolveProfileHostSpec(principal, ws.host_id, draftInfo.host, profiles);
  if (input.push !== false && typeof gitSvc.push === 'function' && (!hasConfiguredPolicy || hostAllowed)) {
    const pushCreds = ws.kind === EnvironmentKind.sandbox
      ? (typeof profiles?.gitHosts === 'function' ? profiles.gitHosts(ws.host_id).map(host => ({ host })) : [])
      : (typeof profiles?.gitCredentials === 'function' ? await profiles.gitCredentials(ws.host_id) : []);
    await gitSvc.push({ credentials: pushCreds, setUpstream: true }, signal);
  }

  const cred = await resolveForgeToken({
    host: draftInfo.host, hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy,
    provider: draftInfo.provider, getCredentialProvider,
  });
  if (!cred) {
    return {
      created: false,
      needs_token: true,
      compare_url: buildCompareUrl(draftInfo, branch, base),
      draft: { ...draftInfo, branch, base, title, body },
    };
  }

  const isGitLab = draftInfo.provider === 'gitlab';
  const apiPath = isGitLab
    ? `/api/v4/projects/${encodeURIComponent(draftInfo.repo)}/merge_requests`
    : `/repos/${draftInfo.repo}/pulls`;
  const mrTitle = isGitLab && input.draft === true && !/^draft:\s*/i.test(title) ? `Draft: ${title}` : title;
  const payload = isGitLab
    ? { source_branch: branch, target_branch: base, title: mrTitle, description: body }
    : { head: branch, base, title, body, draft: input.draft === true };

  let res;
  try {
    res = await forgeWriteJson({
      provider: draftInfo.provider, host: draftInfo.host, hostSpec, path: apiPath,
      method: 'POST', payload, token: cred.token, fetchImpl, signal,
    });
  } catch (err) {
    throw explainHostEgressWriteError(err, { hostSpec, host: draftInfo.host, action: 'Creating PR/MR', compareUrl: buildCompareUrl(draftInfo, branch, base) });
  }
  if (res.status !== 200 && res.status !== 201) {
    const msg = res.data?.message || res.data?.errors?.[0]?.message || `forge returned HTTP ${res.status}`;
    throw new StudioError(res.status === 401 || res.status === 403 ? 'credential-missing' : 'forge-unavailable', String(msg).slice(0, 300));
  }
  const prNumber = isGitLab ? res.data?.iid : res.data?.number;
  const prUrl = isGitLab ? res.data?.web_url : res.data?.html_url;
  const headSha = isGitLab ? (res.data?.diff_refs?.head_sha ?? res.data?.sha) : res.data?.head?.sha;

  let binding = null;
  if (prReactions && Number.isInteger(prNumber)) {
    try {
      binding = await prReactions.bind(principal, {
        environment_id: ws.workspace_id, provider: draftInfo.provider, host: draftInfo.host,
        repo: draftInfo.repo, pr_number: prNumber, branch,
      }, { signal });
    } catch { /* best-effort auto-bind; PR was still created */ }
  }
  if (taskId && binding?.binding_id) {
    attachTaskArtifact(principal, { taskId, field: 'pr_binding_id', value: binding.binding_id, environmentId: ws.workspace_id, assistantTasks, projects, workspaces });
  }
  store?.audit?.(principal, 'pr.create', `${draftInfo.repo}#${prNumber}`, 'created', { workspace_id: ws.workspace_id, branch, base, ...(taskId ? { task_id: taskId } : {}) });
  return { created: true, pr_number: prNumber, url: prUrl ?? null, head_sha: headSha ?? null, branch, base, binding };
}

/** Fetch live failing CI check summaries and bounded tail logs for a bound PR (works via host_egress or central_direct). */
export async function fetchPrCiLogs(principal, input, { workspaces, profiles, prReactions, signal }) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  const bindingId = text(input.binding_id, 'binding_id');
  const binding = prReactions.get(principal, bindingId);
  const ws = workspaces.get(principal, binding.environment_id);
  const { hostSpec } = resolveProfileHostSpec(principal, ws.host_id, binding.host, profiles);
  const snap = typeof prReactions.fetchBindingSnapshot === 'function'
    ? await prReactions.fetchBindingSnapshot(principal, bindingId, { fetchLogs: true, signal })
    : await prReactions.adapterFactory(binding.provider, prReactions.requester).fetchPullRequestSnapshot({
      host_id: ws.host_id, host: binding.host, repo: binding.repo,
      prNumber: binding.pr_number, api_route: binding.policy?.api_route ?? binding.auto_policy?.api_route ?? 'host_egress',
      hostSpec, fetchLogs: true, signal,
    });
  const failedChecks = (snap.failed_checks ?? []).slice(0, MAX_FAILED_CHECKS).map(chk => {
    const rawLines = String(chk.log_excerpt ?? '').replace(/\r\n/g, '\n').split('\n');
    const tail = rawLines.slice(-LOG_TAIL_LINES).join('\n').slice(-12_000);
    return {
      source_id: chk.source_id,
      name: chk.name,
      conclusion: chk.conclusion,
      summary: String(chk.summary ?? '').slice(0, 600),
      log_tail: tail,
    };
  });
  const feedback = (snap.feedback ?? []).slice(0, 12).map(fb => ({
    event_kind: fb.event_kind,
    actor_login: fb.actor_login ?? '',
    path: fb.path ?? null,
    line: fb.line ?? null,
    body: String(fb.body ?? '').slice(0, 500),
  }));
  return {
    binding_id: bindingId,
    pr_number: binding.pr_number,
    head_sha: snap.head_sha ?? binding.last_head_sha ?? null,
    ci_state: snap.ci_state ?? binding.ci_state ?? 'unknown',
    review_state: snap.review_state ?? binding.review_state ?? 'none',
    mergeable_state: snap.mergeable_state ?? binding.mergeable_state ?? 'unknown',
    checks_in_progress: Boolean(snap.checks_in_progress),
    failed_checks: failedChecks,
    feedback,
  };
}

/** Merge a bound PR with explicit human confirmation and atomic `expected_head_sha` guard. */
export async function mergePullRequest(principal, input, {
  workspaces, profiles, prReactions, getCredentialProvider, store, fetchImpl = globalThis.fetch, signal,
}) {
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');
  requireThat(input.confirm === true, 'confirmation-required', 'explicit confirm: true is required to merge a PR');
  const bindingId = text(input.binding_id, 'binding_id');
  const expectedSha = text(input.expected_head_sha, 'expected_head_sha', 64);
  const method = input.method ? text(input.method, 'method', 16) : 'squash';
  requireThat(MERGE_METHODS.has(method), 'invalid-input', 'merge method must be squash, merge, or rebase');

  const binding = prReactions.get(principal, bindingId);
  if (binding.last_head_sha && binding.last_head_sha !== expectedSha) {
    throw new StudioError('head-sha-mismatch', `PR head moved (${binding.last_head_sha.slice(0, 8)} != ${expectedSha.slice(0, 8)}); sync and review before merging`);
  }
  const ws = workspaces.get(principal, binding.environment_id);
  const { hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy } = resolveProfileHostSpec(principal, ws.host_id, binding.host, profiles);
  const cred = await resolveForgeToken({
    host: binding.host, hostSpec, gitTokenRef, hostAllowed, hasConfiguredPolicy,
    provider: binding.provider, getCredentialProvider,
  });
  requireThat(Boolean(cred), 'credential-missing', 'configure AGENT_STUDIO_GIT_TOKEN (or host forge token_ref) to merge PRs');

  const isGitLab = binding.provider === 'gitlab';
  if (isGitLab && method === 'rebase') {
    const rebasePath = `/api/v4/projects/${encodeURIComponent(binding.repo)}/merge_requests/${binding.pr_number}/rebase`;
    const reb = await forgeWriteJson({
      provider: binding.provider, host: binding.host, hostSpec, path: rebasePath,
      method: 'PUT', payload: {}, token: cred.token, fetchImpl, signal,
    });
    if (reb.status !== 200 && reb.status !== 202) {
      const msg = reb.data?.message || `GitLab rebase returned HTTP ${reb.status}`;
      throw new StudioError('forge-unavailable', String(msg).slice(0, 300));
    }
    try { await prReactions.control(principal, bindingId, { command: 'sync_now' }, { signal }); } catch { /* ignore */ }
    store?.audit?.(principal, 'pr.merge', bindingId, 'rebase_requested', { pr_number: binding.pr_number, method, expected_head_sha: expectedSha });
    return {
      merged: false,
      rebase_in_progress: true,
      pr_number: binding.pr_number,
      method,
      sha: expectedSha,
      message: reb.data?.message ?? 'GitLab MR rebase triggered; re-sync and merge once rebase completes.',
    };
  }
  const apiPath = isGitLab
    ? `/api/v4/projects/${encodeURIComponent(binding.repo)}/merge_requests/${binding.pr_number}/merge`
    : `/repos/${binding.repo}/pulls/${binding.pr_number}/merge`;
  const payload = isGitLab
    ? { sha: expectedSha, squash: method === 'squash' }
    : { sha: expectedSha, merge_method: method };

  let res;
  try {
    res = await forgeWriteJson({
      provider: binding.provider, host: binding.host, hostSpec, path: apiPath,
      method: 'PUT', payload, token: cred.token, fetchImpl, signal,
    });
  } catch (err) {
    throw explainHostEgressWriteError(err, { hostSpec, host: binding.host, action: 'Merging PR/MR' });
  }
  if (res.status !== 200) {
    const msg = res.data?.message || `forge merge returned HTTP ${res.status}`;
    throw new StudioError(res.status === 409 ? 'head-sha-mismatch' : 'forge-unavailable', String(msg).slice(0, 300));
  }
  try { await prReactions.control(principal, bindingId, { command: 'sync_now' }, { signal }); } catch { /* ignore */ }
  store?.audit?.(principal, 'pr.merge', bindingId, 'merged', { pr_number: binding.pr_number, method, expected_head_sha: expectedSha });
  return { merged: true, pr_number: binding.pr_number, method, sha: res.data?.merge_commit_sha ?? res.data?.sha ?? expectedSha, message: res.data?.message ?? 'Pull request merged.' };
}
