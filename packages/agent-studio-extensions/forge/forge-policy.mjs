// M4 PR binding policy normalization, URL/target parsing, and reviewer-trust event classification (M4-D2/D3/D4, I13).
import { ForgeProvider } from '../schema.mjs';
import { AgentBackend, StudioError, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { GIT_HOST, canonicalHttpsHost, normalizeGitRepoPath } from '../../dsh-agent-studio/ext-sdk.mjs';

const PUSH_POLICIES = new Set(['approval_required', 'auto_push_worktree']);
const REACT_KINDS = new Set(['ci_failure', 'review_comment', 'changes_requested']);
const API_ROUTES = new Set(['host_egress', 'central_direct']);
const REVIEWER_LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}(?:\[bot\])?$/;
const DEFAULT_BRANCHES = new Set(['main', 'master', 'HEAD']);

export function normalizeAutoPolicy(raw = {}, profileHostSpec = null) {
  requireThat(raw === null || raw === undefined || (typeof raw === 'object' && !Array.isArray(raw)), 'invalid-input', 'policy must be an object');
  const src = raw ?? {};
  const maxRounds = src.max_auto_rounds === undefined ? 3 : Number(src.max_auto_rounds);
  requireThat(Number.isInteger(maxRounds) && maxRounds >= 0 && maxRounds <= 10, 'invalid-input', 'max_auto_rounds must be an integer between 0 and 10');

  const pushPolicy = src.push_policy === undefined ? 'approval_required' : String(src.push_policy).trim();
  requireThat(PUSH_POLICIES.has(pushPolicy), 'invalid-input', `unsupported push_policy: ${pushPolicy}`);

  const apiRoute = src.api_route === undefined
    ? (profileHostSpec?.api_route ?? 'host_egress')
    : String(src.api_route).trim();
  requireThat(API_ROUTES.has(apiRoute), 'invalid-input', `unsupported api_route: ${apiRoute}`);

  const reactOnRaw = src.react_on === undefined ? ['ci_failure', 'review_comment'] : src.react_on;
  requireThat(Array.isArray(reactOnRaw) && reactOnRaw.length <= 4, 'invalid-input', 'react_on must be an array');
  const reactOn = [];
  for (const kind of reactOnRaw) {
    const clean = String(kind ?? '').trim();
    requireThat(REACT_KINDS.has(clean), 'invalid-input', `unsupported react_on kind: ${clean}`);
    reactOn.push(clean);
  }

  const rawReviewers = src.trusted_reviewers !== undefined
    ? src.trusted_reviewers
    : (profileHostSpec?.trusted_reviewers ?? []);
  requireThat(Array.isArray(rawReviewers) && rawReviewers.length <= 32, 'invalid-input', 'trusted_reviewers must be an array of at most 32 logins');
  const trustedReviewers = [];
  for (const login of rawReviewers) {
    requireThat(typeof login === 'string', 'invalid-input', 'trusted_reviewers entries must be strings');
    const clean = login.trim().toLowerCase();
    requireThat(REVIEWER_LOGIN.test(clean), 'invalid-input', `invalid trusted_reviewer login: ${login.slice(0, 64)}`);
    trustedReviewers.push(clean);
  }

  const clampInt = (v, def, min, max, label) => {
    const n = v === undefined ? def : Number(v);
    requireThat(Number.isInteger(n) && n >= min && n <= max, 'invalid-input', `${label} must be an integer between ${min} and ${max}`);
    return n;
  };
  const backend = src.backend === undefined ? AgentBackend.dsh : String(src.backend).trim();
  requireThat(Object.values(AgentBackend).includes(backend), 'invalid-input', `unsupported backend: ${backend}`);

  const protectedPaths = [];
  if (src.protected_paths !== undefined) {
    requireThat(Array.isArray(src.protected_paths) && src.protected_paths.length <= 32, 'invalid-input', 'protected_paths must be an array of at most 32 strings');
    for (const p of src.protected_paths) {
      requireThat(typeof p === 'string' && p.trim().length > 0 && p.length <= 200 && !p.includes('..'), 'invalid-input', 'invalid protected_paths entry');
      protectedPaths.push(p.trim());
    }
  }

  return {
    max_auto_rounds: maxRounds,
    push_policy: pushPolicy,
    api_route: apiRoute,
    react_on: [...new Set(reactOn)],
    trusted_reviewers: [...new Set(trustedReviewers)].sort(),
    allow_fork_ci: src.allow_fork_ci === true,
    coalesce_sec: clampInt(src.coalesce_sec, 30, 0, 300, 'coalesce_sec'),
    max_wait_checks_sec: clampInt(src.max_wait_checks_sec, 180, 0, 900, 'max_wait_checks_sec'),
    min_interval_sec: clampInt(src.min_interval_sec, 120, 0, 3600, 'min_interval_sec'),
    poll_interval_sec: clampInt(src.poll_interval_sec, 60, 15, 600, 'poll_interval_sec'),
    backend,
    ...(typeof src.model === 'string' && src.model.trim() ? { model: src.model.trim().slice(0, 160) } : {}),
    ...(typeof src.self_login === 'string' && src.self_login.trim() ? { self_login: src.self_login.trim().toLowerCase() } : {}),
    protected_paths: [...new Set(protectedPaths)],
  };
}

/** Parse a GitHub PR / GitLab MR URL or explicit fields, auto-filling repo/host/branch from M2 worktree metadata when omitted. */
export function parsePrTarget(input = {}, workspace = null) {
  let provider = input.provider ? String(input.provider).trim().toLowerCase() : '';
  let host = input.host ? canonicalHttpsHost(input.host, 'host') : '';
  let repo = input.repo ? String(input.repo).trim() : '';
  let prNumber = input.pr_number !== undefined && input.pr_number !== null ? Number(input.pr_number) : null;
  let branch = input.branch ? String(input.branch).trim() : (workspace?.worktree?.branch ?? '');

  if (typeof input.pr_url === 'string' && input.pr_url.trim()) {
    let u;
    try { u = new URL(input.pr_url.trim()); } catch { throw new StudioError('invalid-input', 'invalid pr_url'); }
    requireThat(u.protocol === 'https:', 'invalid-input', 'pr_url must use https://');
    host = host || canonicalHttpsHost(u.host, 'pr_url');
    const ghMatch = u.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/.*)?$/);
    const glMatch = u.pathname.match(/^\/(.+)\/-\/merge_requests\/(\d+)(?:\/.*)?$/);
    if (ghMatch) {
      provider = provider || ForgeProvider.github;
      repo = repo || ghMatch[1];
      prNumber = prNumber ?? Number(ghMatch[2]);
    } else if (glMatch) {
      provider = provider || ForgeProvider.gitlab;
      repo = repo || glMatch[1];
      prNumber = prNumber ?? Number(glMatch[2]);
    } else {
      throw new StudioError('invalid-input', 'pr_url must be a GitHub /pull/<n> or GitLab /-/merge_requests/<n> URL');
    }
  }

  if ((!host || !repo) && typeof workspace?.worktree?.upstream_url === 'string') {
    try {
      const up = new URL(workspace.worktree.upstream_url);
      if (!host) host = canonicalHttpsHost(up.host, 'upstream_url');
      if (!repo) repo = up.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    } catch { /* ignore malformed upstream_url; explicit validation below fails cleanly */ }
  }

  if (!provider) {
    provider = host === 'github.com' || host.endsWith('.github.com') ? ForgeProvider.github : ForgeProvider.gitlab;
  }
  requireThat(provider === ForgeProvider.github || provider === ForgeProvider.gitlab, 'invalid-input', `unsupported provider: ${provider}`);
  requireThat(Boolean(host) && GIT_HOST.test(host), 'invalid-input', `invalid forge host: ${host}`);
  repo = normalizeGitRepoPath(repo, 'repo', provider);
  if (prNumber !== null) {
    requireThat(Number.isInteger(prNumber) && prNumber > 0, 'invalid-input', 'pr_number must be a positive integer');
  }
  return { provider, host, repo, pr_number: prNumber, branch };
}

/**
 * Classify incoming CI failures and review comments into auto-dispatchable vs human-held events (M4-D2, I13):
 * - PR author / fork contributors are NEVER implicitly trusted.
 * - `ci_failure` auto-reacts ONLY on same-repo non-fork PRs (unless allow_fork_ci=true) whose branch matches the binding.
 * - `review_comment` / `changes_requested` auto-react ONLY when actor_login is explicitly in `trusted_reviewers`.
 */
export function classifyForgeEvents({ binding, policy, snapshot }) {
  const reactSet = new Set(policy.react_on ?? []);
  const trusted = new Set((policy.trusted_reviewers ?? []).map(s => s.toLowerCase()));
  const selfLogin = policy.self_login ? policy.self_login.toLowerCase() : null;
  const autoEvents = [];
  const humanEvents = [];

  if (snapshot.ci_state === 'failing' && Array.isArray(snapshot.failed_checks)) {
    const forkBlocked = snapshot.is_fork === true && policy.allow_fork_ci !== true;
    const branchMismatch = Boolean(binding.branch && snapshot.branch && binding.branch !== snapshot.branch);
    for (const chk of snapshot.failed_checks) {
      const ev = {
        event_kind: 'ci_failure',
        head_sha: snapshot.head_sha,
        source_id: String(chk.source_id),
        actor_login: null,
        trusted: !forkBlocked && !branchMismatch,
        payload: chk,
      };
      if (!forkBlocked && !branchMismatch && reactSet.has('ci_failure')) autoEvents.push(ev);
      else humanEvents.push(ev);
    }
  }

  for (const item of snapshot.feedback ?? []) {
    const login = String(item.actor_login ?? '').trim().toLowerCase();
    if (!login || (selfLogin && login === selfLogin)) continue;
    const isTrusted = trusted.has(login);
    const ev = {
      event_kind: item.event_kind === 'changes_requested' ? 'changes_requested' : 'review_comment',
      head_sha: snapshot.head_sha,
      source_id: String(item.source_id),
      actor_login: login,
      trusted: isTrusted,
      payload: item,
    };
    const kindEnabled = reactSet.has(ev.event_kind) || (ev.event_kind === 'changes_requested' && reactSet.has('review_comment'));
    if (isTrusted && kindEnabled) autoEvents.push(ev);
    else humanEvents.push(ev);
  }

  return { autoEvents, humanEvents };
}

export function isProtectedDefaultBranch(branch, baseRef) {
  const b = String(branch ?? '').trim();
  if (!b || DEFAULT_BRANCHES.has(b)) return true;
  return Boolean(baseRef && b === String(baseRef).trim());
}

export function formatBindingView(row) {
  if (!row) return null;
  let policy = {};
  try { policy = JSON.parse(row.auto_policy_json); } catch { policy = {}; }
  return {
    binding_id: row.binding_id,
    environment_id: row.environment_id,
    provider: row.provider,
    host: row.host,
    repo: row.repo,
    pr_number: row.pr_number,
    branch: row.branch,
    last_head_sha: row.last_head_sha ?? null,
    state: row.state,
    ci_state: row.ci_state,
    review_state: row.review_state,
    mergeable_state: row.mergeable_state,
    policy,
    auto_rounds_used: row.auto_rounds_used,
    max_auto_rounds: policy.max_auto_rounds ?? 3,
    active_run_id: row.active_run_id ?? null,
    last_polled_at: row.last_polled_at ?? null,
    error_code: row.error_code ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
