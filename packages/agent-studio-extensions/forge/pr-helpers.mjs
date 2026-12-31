// Pure Git, event formatting, and M2 settle push helpers for PrReactionService (zero PrBindingState writes).
import { ChannelState, EnvironmentKind, EnvironmentState, RunState, id, now, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { PrBindingState } from '../schema.mjs';
import { formatBindingView, isProtectedDefaultBranch } from './forge-policy.mjs';
import { BASE_CONFIG, BASE_ENV, LIMITS } from '../../dsh-agent-studio/ext-sdk.mjs';
import { worktreeSettlePush, worktreeStatusOnTarget } from '../../dsh-agent-studio/ext-sdk.mjs';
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

const SAFE_COMMIT_SHA_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/;
const FULL_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export async function diffFilesSinceBase(targetGit, baseSha, targetRef = 'HEAD') {
  const sha = typeof baseSha === 'string' ? baseSha.trim() : '';
  const endRef = typeof targetRef === 'string' ? targetRef.trim() : 'HEAD';
  if (!SAFE_COMMIT_SHA_RE.test(sha)) return ['.github/workflows/_missing-base-sha-fail-closed'];
  if (endRef !== 'HEAD' && !SAFE_COMMIT_SHA_RE.test(endRef)) return ['.github/workflows/_invalid-target-sha-fail-closed'];
  try {
    const res = await targetGit.run([
      targetGit.git, ...BASE_CONFIG, '-c', 'core.quotePath=false', '-c', 'diff.renames=false', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', `${sha}..${endRef}`, '--',
    ], {
      cwd: targetGit.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: LIMITS.output,
    });
    if (res.exitCode !== 0 || res.truncated === true) {
      return [res.truncated === true ? '.github/workflows/_diff-truncated-fail-closed' : '.github/workflows/_diff-failed-fail-closed'];
    }
    const raw = String(res.stdout ?? '');
    if (!raw) return [];
    return (raw.includes('\0') ? raw.split('\0') : raw.split('\n')).filter(s => s.length > 0);
  } catch (err) {
    console.warn('pr protected-path diff probe failed:', err?.message ?? err);
    return ['.github/workflows/_diff-failed-fail-closed'];
  }
}

export async function resolveVerifiedBranchHead(targetGit, expectedBranch) {
  const runOpts = { cwd: targetGit.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 4096 };
  const headRes = await targetGit.run([targetGit.git, ...BASE_CONFIG, 'rev-parse', '--verify', '--quiet', 'HEAD'], runOpts);
  const headSha = headRes.exitCode === 0 ? String(headRes.stdout ?? '').trim() : '';
  if (!expectedBranch) return { ok: true, commitSha: FULL_OID_RE.test(headSha) ? headSha : null };
  const symRes = await targetGit.run([targetGit.git, ...BASE_CONFIG, 'symbolic-ref', '--quiet', '--short', 'HEAD'], runOpts);
  const symBranch = symRes.exitCode === 0 ? String(symRes.stdout ?? '').trim() : '';
  const branchRes = await targetGit.run([targetGit.git, ...BASE_CONFIG, 'rev-parse', '--verify', '--quiet', `refs/heads/${expectedBranch}`], runOpts);
  const branchSha = branchRes.exitCode === 0 ? String(branchRes.stdout ?? '').trim() : '';
  if (!FULL_OID_RE.test(headSha) || !FULL_OID_RE.test(branchSha) || symBranch !== expectedBranch || headSha !== branchSha) {
    return { ok: false, commitSha: null, reason: 'branch-mismatch' };
  }
  return { ok: true, commitSha: branchSha };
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
  const wantsAutoPush = policy.push_policy === 'auto_push_worktree'
    && ws.worktree?.has_upstream === true
    && !isProtectedDefaultBranch(ws.worktree.branch, ws.worktree.base_ref);
  const expectedBranch = ws.worktree?.branch || row.branch || '';
  let verifiedCommitSha = null;
  if (wantsAutoPush) {
    const verified = await resolveVerifiedBranchHead(targetGit, expectedBranch);
    if (!verified.ok || !verified.commitSha) {
      return { outcome: 'protected_blocked', files: ['.github/workflows/_branch-mismatch-fail-closed'] };
    }
    verifiedCommitSha = verified.commitSha;
  }
  const changedFiles = await diffFilesSinceBase(targetGit, row.last_head_sha, verifiedCommitSha ?? 'HEAD');
  const protectedHits = findProtectedPathChanges(changedFiles, policy.protected_paths);
  if (protectedHits.length > 0) {
    return { outcome: 'protected_blocked', files: protectedHits };
  }
  if (wantsAutoPush) {
    const wtStatus = await worktreeStatusOnTarget(targetGit, {
      baseCommit: row.last_head_sha || ws.worktree.base_commit,
      baseRef: ws.worktree.base_ref,
      hasUpstream: true,
      upstreamUrl: ws.worktree.upstream_url ?? null,
    });
    if (!wtStatus.dirty && wtStatus.head && wtStatus.head === verifiedCommitSha && wtStatus.head !== row.last_head_sha) {
      try {
        const isSandbox = ws.kind === EnvironmentKind.sandbox;
        await worktreeSettlePush(targetGit, {
          branch: ws.worktree.branch,
          commitSha: verifiedCommitSha,
          hasUpstream: true,
          gatewayHosts: isSandbox ? (profiles?.gitHosts?.(ws.host_id) ?? []) : undefined,
          credentials: isSandbox ? [] : (profiles?.gitCredentials?.(ws.host_id) ?? []),
        });
        return { outcome: 'pushed', head: verifiedCommitSha };
      } catch (err) {
        return { outcome: 'push_failed', code: err?.code ?? 'git-failed' };
      }
    }
  }
  return { outcome: 'ready_to_push' };
}

export function lookupCoordinatorRun(coordinator, principal, runId) {
  if (!coordinator || !runId) return null;
  try {
    return typeof coordinator.get === 'function' ? coordinator.get(principal, runId) : (coordinator.getRun?.(runId) ?? null);
  } catch {
    return null;
  }
}

/** Reconcile stuck `reacting` bindings across restarts or missed run exits (C-P1-7). */
export function reconcileReactingBindings({ store, workspaces, coordinator, runUnsubs, settlingBindings, watchRun, onComplete, setBindingState }) {
  if (!store?.db) return 0;
  const rows = store.db.prepare('SELECT binding_id, principal_id, environment_id, active_run_id FROM pr_bindings WHERE state=?').all(PrBindingState.reacting);
  let recovered = 0;
  for (const r of rows) {
    if (settlingBindings?.has(r.binding_id)) continue;
    if (!r.active_run_id) {
      setBindingState(r.binding_id, PrBindingState.awaitingHuman, { errorCode: 'pr-reaction-interrupted', activeRunId: null });
      recovered += 1;
      continue;
    }
    const run = lookupCoordinatorRun(coordinator, r.principal_id, r.active_run_id);
    if (!run) {
      let ws = null;
      if (workspaces?.get && r.environment_id) { try { ws = workspaces.get(r.principal_id, r.environment_id); } catch { ws = null; } }
      // Defer abandoning if workspace is ready but still reconnecting after restart (runs haven't reattached yet).
      if (ws && ws.state === EnvironmentState.ready && ws.connection?.state !== ChannelState.connected) continue;
      setBindingState(r.binding_id, PrBindingState.awaitingHuman, { errorCode: 'pr-reaction-interrupted', activeRunId: null });
      recovered += 1;
    } else if (run.state === RunState.running) {
      if (!runUnsubs.has(r.active_run_id)) watchRun(r.principal_id, r.binding_id, r.active_run_id);
    } else {
      recovered += 1;
      void onComplete(r.principal_id, r.binding_id, r.active_run_id, { kind: 'exited', state: run.state, exit_code: run.exit_code });
    }
  }
  return recovered;
}

const BINDING_COL_MAP = Object.freeze({
  headSha: 'last_head_sha', ciState: 'ci_state', reviewState: 'review_state',
  mergeableState: 'mergeable_state', etag: 'etag', lastPolledAt: 'last_polled_at',
  nextPollAt: 'next_poll_at', errorCode: 'error_code', activeRunId: 'active_run_id',
});

export function recordPrReactionEvent(db, bindingId, ev, disposition, summary) {
  const res = db.prepare(
    `INSERT OR IGNORE INTO pr_reaction_events(event_id,binding_id,event_kind,head_sha,source_id,actor_login,trusted,disposition,run_id,summary_json,created_at)
     VALUES(?,?,?,?,?,?,?,?,NULL,?,?)`,
  ).run(id('prev'), bindingId, ev.event_kind, ev.head_sha ?? '', ev.source_id, ev.actor_login ?? null, ev.trusted ? 1 : 0, disposition, JSON.stringify(summary ?? {}), now());
  return res.changes === 1;
}

export function updatePrBindingState(db, bindingId, state, patch = {}) {
  const sets = ['state=?', 'updated_at=?'], args = [state, now()];
  for (const [k, col] of Object.entries(BINDING_COL_MAP)) {
    if (patch[k] !== undefined) { sets.push(`${col}=?`); args.push(patch[k]); }
  }
  const where = ['binding_id=?'];
  args.push(bindingId);
  if (state !== PrBindingState.closed) { where.push('state!=?'); args.push(PrBindingState.closed); }
  if (patch.expectedState !== undefined) { where.push('state=?'); args.push(patch.expectedState); }
  if (patch.expectedActiveRunId !== undefined) { where.push('active_run_id=?'); args.push(patch.expectedActiveRunId); }
  const upd = db.prepare(`UPDATE pr_bindings SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).run(...args);
  if (upd.changes === 0) return null;
  const updated = db.prepare('SELECT * FROM pr_bindings WHERE binding_id=?').get(bindingId);
  return updated ? formatBindingView(updated) : null;
}

export function applySettledReactionOutcome({ settled, bindingId, principal, runId, store, nowFn, setBindingState }) {
  const cas = { expectedState: PrBindingState.reacting, expectedActiveRunId: runId };
  if (settled.outcome === 'protected_blocked') {
    if (setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: 'pr-protected-path-modified', activeRunId: null })) {
      store.audit(principal, 'pr.protected_path_blocked', bindingId, PrBindingState.awaitingHuman, { run_id: runId, files: settled.files });
    }
  } else if (settled.outcome === 'pushed') {
    if (setBindingState(bindingId, PrBindingState.watching, { ...cas, headSha: settled.head, activeRunId: null, errorCode: null, nextPollAt: nowFn() + 15000 })) {
      store.audit(principal, 'pr.auto_pushed', bindingId, PrBindingState.watching, { run_id: runId, head: settled.head });
    }
  } else if (settled.outcome === 'push_failed') {
    setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: settled.code, activeRunId: null });
  } else {
    setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: 'pr-round-ready-to-push', activeRunId: null });
  }
}
