// Self-hosted & cloud GitLab REST v4 ForgeAdapter (M4.2, I10, I12, I13).
// Routes strictly through host EgressGateway `forge.request` by default (PRIVATE-TOKEN injected outside sandbox)
// or opt-in `central_direct` HTTPS requester. Supports multi-level nested group paths (group/sub/repo -> %2F).
import { ForgeProvider } from '../schema.mjs';
import { StudioError, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { FORGE_SANITIZE_LIMITS } from './forge-sanitize.mjs';

const GL_PENDING_STATUSES = new Set([
  'created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled',
]);
const GL_FAILING_STATUSES = new Set(['failed', 'canceled']);
const GL_PASSING_STATUSES = new Set(['success', 'skipped']);
const SAFE_GL_ID_RE = /^\d{1,20}$/;
const GL_BLOCKED_MERGE_STATUSES = new Set([
  'not_approved', 'ci_must_pass', 'discussions_not_resolved', 'draft_status',
  'blocked_status', 'ci_still_running', 'checking', 'unchecked', 'approvals_syncing',
  'commits_status', 'jira_association_missing', 'need_rebase', 'not_open',
  'policies_denied', 'requested_changes',
]);

function parseJsonSafe(raw, context) {
  try { return JSON.parse(raw); } catch (err) {
    void err;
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
  if (status === 404) return new StudioError('pr-not-found', 'MR or project not found on GitLab');
  return new StudioError('forge-unavailable', `GitLab API returned HTTP ${status}`);
}

/** Encode a GitLab project path (`group/subgroup/repo`) strictly using `%2F` as required by host EgressGateway. */
export function encodeGitLabProject(repo) {
  const parts = String(repo ?? '').trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  requireThat(
    parts.length >= 2 && parts.every(p => p !== '.' && p !== '..' && !p.includes('..') && p !== '-' && /^[A-Za-z0-9._-]+$/.test(p)),
    'invalid-input',
    `invalid GitLab project path: ${repo}`,
  );
  return parts.join('%2F');
}

function resolveMergeable(mr) {
  const detailed = String(mr.detailed_merge_status ?? '').toLowerCase();
  const legacy = String(mr.merge_status ?? '').toLowerCase();
  if (mr.has_conflicts === true || detailed === 'conflict' || legacy === 'cannot_be_merged') return 'conflict';
  if (mr.draft === true || mr.work_in_progress === true || GL_BLOCKED_MERGE_STATUSES.has(detailed)) return 'blocked';
  if (detailed === 'mergeable' || legacy === 'can_be_merged') return 'clean';
  return 'unknown';
}

export class GitLabForgeAdapter {
  constructor(requester) { this.request = requester; }

  async findOpenPullRequest(ctx) {
    const proj = encodeGitLabProject(ctx.repo);
    const query = `state=opened&source_branch=${encodeURIComponent(ctx.branch)}&per_page=5`;
    const res = await this.request({
      ...ctx, provider: ForgeProvider.gitlab, path: `/api/v4/projects/${proj}/merge_requests`, query,
    });
    if (res.status !== 200) throw classifyHttpError(res.status, res.retry_after, res.rate_limit_remaining, res.rate_limit_reset);
    const list = parseJsonSafe(res.body, 'gitlab.merge_requests.list');
    if (!Array.isArray(list) || list.length === 0) return null;
    const mr = list.find(item => item?.source_branch === ctx.branch) ?? list[0];
    return {
      pr_number: mr.iid,
      branch: mr.source_branch ?? ctx.branch,
      head_sha: mr.sha ?? mr.diff_refs?.head_sha ?? null,
      base_ref: mr.target_branch ?? null,
      url: mr.web_url ?? null,
    };
  }

  async fetchPullRequestSnapshot(ctx) {
    const proj = encodeGitLabProject(ctx.repo);
    const mrRes = await this.request({
      ...ctx,
      provider: ForgeProvider.gitlab,
      path: `/api/v4/projects/${proj}/merge_requests/${ctx.prNumber}`,
      if_none_match: ctx.etag ?? '',
    });
    if (mrRes.status === 304) {
      return { unchanged: true, etag: mrRes.etag || ctx.etag || '', rate_limit_remaining: mrRes.rate_limit_remaining };
    }
    if (mrRes.status !== 200) throw classifyHttpError(mrRes.status, mrRes.retry_after, mrRes.rate_limit_remaining, mrRes.rate_limit_reset);

    const mr = parseJsonSafe(mrRes.body, 'gitlab.merge_requests.get');
    const headSha = mr.sha || mr.diff_refs?.head_sha || mr.head_pipeline?.sha || '';
    const mrLifecycle = String(mr['state'] ?? '').toLowerCase();
    const merged = mrLifecycle === 'merged' || Boolean(mr.merged_at);
    const closed = merged || (Boolean(mrLifecycle) && mrLifecycle !== 'opened');
    const isFork = Boolean(
      mr.source_project_id && mr.target_project_id && Number(mr.source_project_id) !== Number(mr.target_project_id),
    );
    const mergeableState = resolveMergeable(mr);

    if (closed || !headSha) {
      return {
        unchanged: false, etag: mrRes.etag || '', closed, merged,
        branch: mr.source_branch ?? '', base_ref: mr.target_branch ?? '', head_sha: headSha,
        is_fork: isFork, ci_state: 'unknown', review_state: 'none', mergeable_state: mergeableState,
        checks_in_progress: false, failed_checks: [], feedback: [],
      };
    }

    const [pipesRes, discRes] = await Promise.all([
      this.request({ ...ctx, provider: ForgeProvider.gitlab, path: `/api/v4/projects/${proj}/merge_requests/${ctx.prNumber}/pipelines`, query: 'per_page=10' }),
      this.request({ ...ctx, provider: ForgeProvider.gitlab, path: `/api/v4/projects/${proj}/merge_requests/${ctx.prNumber}/discussions`, query: 'per_page=50' }),
    ]);

    const pipelines = pipesRes.status === 200 ? parseJsonSafe(pipesRes.body, 'gitlab.mr.pipelines') : [];
    const matchingPipeline = (Array.isArray(pipelines) ? pipelines.find(p => p?.sha === headSha) : null)
      ?? (mr.head_pipeline?.sha === headSha ? mr.head_pipeline : null);

    let checksInProgress = false;
    let hasPassing = false;
    const failedChecks = [];

    if (matchingPipeline?.id && SAFE_GL_ID_RE.test(String(matchingPipeline.id))) {
      const pipeId = String(matchingPipeline.id);
      const pipeStatus = String(matchingPipeline.status ?? '').toLowerCase();
      if (GL_PENDING_STATUSES.has(pipeStatus)) checksInProgress = true;
      else if (GL_PASSING_STATUSES.has(pipeStatus)) hasPassing = true;

      const jobsRes = await this.request({
        ...ctx, provider: ForgeProvider.gitlab,
        path: `/api/v4/projects/${proj}/pipelines/${pipeId}/jobs`,
        query: 'per_page=100',
      });
      const jobs = jobsRes.status === 200 ? parseJsonSafe(jobsRes.body, 'gitlab.pipeline.jobs') : [];
      for (const job of Array.isArray(jobs) ? jobs : []) {
        if (job.allow_failure === true || job.retried === true) continue;
        const jobStatus = String(job.status ?? '').toLowerCase();
        if (GL_PENDING_STATUSES.has(jobStatus)) {
          checksInProgress = true;
        } else if (GL_FAILING_STATUSES.has(jobStatus)) {
          failedChecks.push({
            source_id: `gl_job:${job.id}`,
            job_id: job.id,
            name: job.stage ? `${job.stage}/${job.name ?? 'job'}` : (job.name ?? 'job'),
            conclusion: jobStatus,
            summary: job.failure_reason ? `failure_reason: ${job.failure_reason}` : `stage=${job.stage ?? 'default'}`,
            log_excerpt: '',
          });
        } else if (GL_PASSING_STATUSES.has(jobStatus)) {
          hasPassing = true;
        }
      }
      if (GL_FAILING_STATUSES.has(pipeStatus) && failedChecks.length === 0) {
        failedChecks.push({
          source_id: `gl_pipeline:${matchingPipeline.id}`,
          name: 'gitlab-pipeline',
          conclusion: pipeStatus,
          summary: `Pipeline #${matchingPipeline.id} finished with status ${pipeStatus}`,
          log_excerpt: '',
        });
      }
    }

    if (ctx.fetchLogs !== false && failedChecks.length > 0) {
      for (const chk of failedChecks.slice(0, FORGE_SANITIZE_LIMITS.maxFailedChecks)) {
        if (!chk.job_id || !SAFE_GL_ID_RE.test(String(chk.job_id))) continue;
        try {
          const traceRes = await this.request({
            ...ctx, provider: ForgeProvider.gitlab,
            path: `/api/v4/projects/${proj}/jobs/${String(chk.job_id)}/trace`,
            max_bytes: 128 * 1024,
          });
          if (traceRes.status === 200 && traceRes.body) chk.log_excerpt = traceRes.body;
        } catch (err) { void err; /* best-effort job trace fetch; failure summary preserved */ }
      }
    }

    const ciState = failedChecks.length > 0 ? 'failing' : checksInProgress ? 'pending' : hasPassing ? 'passing' : 'unknown';

    const discussions = discRes.status === 200 ? parseJsonSafe(discRes.body, 'gitlab.mr.discussions') : [];
    const feedback = [];
    let hasUnresolvedThread = false;
    for (const disc of Array.isArray(discussions) ? discussions : []) {
      for (const note of Array.isArray(disc.notes) ? disc.notes : []) {
        if (note.system === true) continue;
        if (note.resolvable === true && note.resolved === true) continue;
        if (note.resolvable === true && note.resolved === false) hasUnresolvedThread = true;
        const body = String(note.body ?? '').trim();
        if (!body) continue;
        const path = note.position?.new_path || note.position?.old_path || undefined;
        const rawLine = note.position?.new_line ?? note.position?.old_line;
        const line = Number.isInteger(rawLine) ? rawLine : undefined;
        feedback.push({
          event_kind: note.resolvable === true && note.resolved === false ? 'changes_requested' : 'review_comment',
          source_id: `gl_note:${note.id}`,
          actor_login: String(note.author?.username ?? '').toLowerCase(),
          body,
          ...(path ? { path } : {}),
          ...(line !== undefined ? { line } : {}),
          created_at: note.created_at ?? '',
        });
      }
    }

    const detailedMerge = String(mr.detailed_merge_status ?? '').toLowerCase();
    const reviewState = hasUnresolvedThread || mr.blocking_discussions_resolved === false || detailedMerge === 'requested_changes'
      ? 'changes_requested'
      : (mr.approved === true || detailedMerge === 'mergeable') ? 'approved' : 'none';

    return {
      unchanged: false, etag: mrRes.etag || '', closed: false, merged: false,
      branch: mr.source_branch ?? '', base_ref: mr.target_branch ?? '', head_sha: headSha,
      is_fork: isFork, ci_state: ciState, review_state: reviewState, mergeable_state: mergeableState,
      checks_in_progress: checksInProgress, failed_checks: failedChecks, feedback,
      rate_limit_remaining: mrRes.rate_limit_remaining,
    };
  }
}
