// Pure Git, event formatting, and M2 settle push helpers for PrReactionService (zero PrBindingState writes).
import { EnvironmentKind, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { BASE_CONFIG, BASE_ENV, LIMITS } from '../../dsh-agent-studio/ext-sdk.mjs';
import { worktreeSettlePush, worktreeStatusOnTarget } from '../../dsh-agent-studio/ext-sdk.mjs';
import { isProtectedDefaultBranch } from './forge-policy.mjs';
import { findProtectedPathChanges, sanitizeCheckSummary, sanitizeCommentBody } from './forge-sanitize.mjs';

export function formatEventRow(r) {
  let summary = {};
  try { summary = JSON.parse(r.summary_json); } catch (err) { console.warn('pr event summary parse:', err?.message ?? err); }
  return {
    event_id: r.event_id, binding_id: r.binding_id, event_kind: r.event_kind,
    head_sha: r.head_sha, source_id: r.source_id, actor_login: r.actor_login ?? null,
    trusted: r.trusted === 1, disposition: r.disposition, run_id: r.run_id ?? null,
    summary, created_at: r.created_at,
  };
}

export function eventSummaryFor(ev) {
  if (ev.event_kind === 'ci_failure') {
    return {
      name: sanitizeCheckSummary(ev.payload?.name, { maxBytes: 128 }),
      conclusion: ev.payload?.conclusion ?? 'failure',
      summary: sanitizeCheckSummary(ev.payload?.summary),
    };
  }
  return {
    actor: ev.actor_login,
    body: sanitizeCommentBody(ev.payload?.body),
    path: ev.payload?.path,
    line: ev.payload?.line,
  };
}

export function buildDispatchFeedback(eventRows, snap) {
  const failedBySource = new Map((snap?.failed_checks ?? []).map(c => [String(c.source_id), c]));
  const feedbackBySource = new Map((snap?.feedback ?? []).map(c => [String(c.source_id), c]));
  const checks = [];
  const comments = [];
  for (const ev of eventRows) {
    let parsed = {};
    try { parsed = JSON.parse(ev.summary_json); } catch (err) { console.warn('event summary parse:', err?.message ?? err); }
    if (ev.event_kind === 'ci_failure') {
      const live = failedBySource.get(ev.source_id);
      checks.push({
        name: live?.name ?? parsed.name ?? 'check',
        conclusion: live?.conclusion ?? parsed.conclusion ?? 'failure',
        summary: live?.summary ?? parsed.summary ?? '',
        log_excerpt: live?.log_excerpt ?? '',
      });
    } else {
      const live = feedbackBySource.get(ev.source_id);
      comments.push({
        source_id: ev.source_id,
        actor_login: ev.actor_login ?? live?.actor_login ?? 'reviewer',
        path: live?.path ?? parsed.path,
        line: live?.line ?? parsed.line,
        body: live?.body ?? parsed.body ?? '',
      });
    }
  }
  if (eventRows.length === 0) {
    for (const live of (snap?.failed_checks ?? []).slice(0, 8)) {
      checks.push({
        name: live?.name ?? 'check',
        conclusion: live?.conclusion ?? 'failure',
        summary: live?.summary ?? '',
        log_excerpt: live?.log_excerpt ?? '',
      });
    }
    for (const live of (snap?.feedback ?? []).slice(0, 12)) {
      comments.push({
        source_id: live?.source_id ?? '',
        actor_login: live?.actor_login ?? 'reviewer',
        path: live?.path,
        line: live?.line,
        body: live?.body ?? '',
      });
    }
  }
  return { checks, comments };
}

export async function readLocalHead(git, ws, signal) {
  if (!git) return null;
  try {
    const g = git.for(ws.anchor_path);
    const res = await g.run([g.git, ...BASE_CONFIG, 'rev-parse', 'HEAD'], {
      cwd: g.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 1024, signal,
    });
    return res.exitCode === 0 ? String(res.stdout ?? '').trim() : null;
  } catch (err) {
    console.warn('pr local HEAD probe skipped:', err?.message ?? err);
    return null;
  }
}

export async function diffFilesSinceBase(targetGit, baseSha) {
  if (!baseSha) return [];
  try {
    const res = await targetGit.run([targetGit.git, ...BASE_CONFIG, 'diff', '--name-only', `${baseSha}..HEAD`], {
      cwd: targetGit.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: LIMITS.output,
    });
    if (res.exitCode !== 0) return ['.github/workflows/_diff-failed-fail-closed'];
    return String(res.stdout ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  } catch (err) {
    console.warn('pr protected-path diff probe failed:', err?.message ?? err);
    return ['.github/workflows/_diff-failed-fail-closed'];
  }
}

/**
 * Evaluate post-run diff against protected paths (I12) and optionally auto-push under strict M4-D3 invariants.
 * Returns { outcome: 'protected_blocked' | 'pushed' | 'ready_to_push' | 'push_failed', files?, head?, code? }.
 */
export function assertCentralDirectHostAllowed({ profiles, principal, hostId, hostSpec, target }) {
  const assigned = profiles?.assignedForExecution?.(principal, hostId)
    ?? (profiles?.assigned?.(hostId) ? profiles.get(principal, profiles.assigned(hostId)) : null);
  const gitHosts = Array.isArray(assigned?.content?.git?.hosts)
    ? assigned.content.git.hosts.map(h => String(h).trim().toLowerCase())
    : [];
  const forgeHosts = assigned?.content?.forge?.hosts ?? null;
  const hasPolicy = Boolean((forgeHosts && Object.keys(forgeHosts).length > 0) || gitHosts.length > 0);
  const allowedByProfile = Boolean(hostSpec) || gitHosts.includes(target.host);
  const canonicalPublic = (target.provider === 'github' && target.host === 'github.com')
    || (target.provider === 'gitlab' && target.host === 'gitlab.com');
  requireThat(
    allowedByProfile || (!hasPolicy && canonicalPublic),
    'forge-egress-denied',
    `central_direct PR binding requires "${target.host}" to be declared in the host profile (forge.hosts or git.hosts)`,
  );
}

export async function settleCompletedReactionRun({ ws, row, policy, targetGit, profiles }) {
  const changedFiles = await diffFilesSinceBase(targetGit, row.last_head_sha);
  const protectedHits = findProtectedPathChanges(changedFiles, policy.protected_paths);
  if (protectedHits.length > 0) {
    return { outcome: 'protected_blocked', files: protectedHits };
  }
  if (
    policy.push_policy === 'auto_push_worktree'
    && ws.worktree?.has_upstream === true
    && !isProtectedDefaultBranch(ws.worktree.branch, ws.worktree.base_ref)
  ) {
    const wtStatus = await worktreeStatusOnTarget(targetGit, {
      baseCommit: row.last_head_sha || ws.worktree.base_commit,
      baseRef: ws.worktree.base_ref,
      hasUpstream: true,
      upstreamUrl: ws.worktree.upstream_url ?? null,
    });
    if (!wtStatus.dirty && wtStatus.head && wtStatus.head !== row.last_head_sha) {
      try {
        const isSandbox = ws.kind === EnvironmentKind.sandbox;
        await worktreeSettlePush(targetGit, {
          branch: ws.worktree.branch,
          hasUpstream: true,
          gatewayHosts: isSandbox ? (profiles?.gitHosts?.(ws.host_id) ?? []) : undefined,
          credentials: isSandbox ? [] : (profiles?.gitCredentials?.(ws.host_id) ?? []),
        });
        return { outcome: 'pushed', head: wtStatus.head };
      } catch (err) {
        return { outcome: 'push_failed', code: err?.code ?? 'git-failed' };
      }
    }
  }
  return { outcome: 'ready_to_push' };
}
