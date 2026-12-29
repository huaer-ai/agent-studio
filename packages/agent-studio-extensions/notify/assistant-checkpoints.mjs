// Zero-process overnight human checkpoints (`sleeping_awaiting_human`, Q17):
// Pure-Node SQLite persistence with expected_head_sha TOCTOU guard, morning budget verification,
// atomic CAS transition, and expiry tracking (zero live processes or held concurrency slots overnight).
import { StudioError, fields, id, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';
import { NOTIFY_LIMITS } from './constants.mjs';

export const HumanCheckpointState = Object.freeze({
  sleepingAwaitingHuman: 'sleeping_awaiting_human',
  resumed: 'resumed',
  cancelled: 'cancelled',
  expired: 'expired',
});

export function ensureHumanCheckpointsTable(store) {
  if (!store?.db || typeof store.db.exec !== 'function') return false;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS studio_human_checkpoints(
      checkpoint_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      project_id TEXT,
      environment_id TEXT,
      workflow_run_id TEXT,
      source_run_id TEXT,
      git_ref TEXT,
      expected_head_sha TEXT,
      native_session_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      resume_prompt TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'sleeping_awaiting_human'
        CHECK(state IN ('sleeping_awaiting_human','resumed','cancelled','expired')),
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS studio_checkpoints_principal_state ON studio_human_checkpoints(principal_id, state, updated_at);
  `);
  return true;
}

export function sanitizeDigestLine(raw, maxChars = NOTIFY_LIMITS.maxImSummaryChars) {
  return redactForgeSecrets(stripUnsafeText(raw)).replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function formatCheckpointRow(row) {
  if (!row) return null;
  return {
    checkpoint_id: row.checkpoint_id,
    principal_id: row.principal_id,
    project_id: row.project_id ?? null,
    environment_id: row.environment_id ?? null,
    workflow_run_id: row.workflow_run_id ?? null,
    source_run_id: row.source_run_id ?? null,
    git_ref: row.git_ref ?? null,
    expected_head_sha: row.expected_head_sha ?? null,
    native_session_id: row.native_session_id ?? null,
    title: row.title,
    summary: row.summary,
    resume_prompt: row.resume_prompt ?? '',
    state: row.state,
    expires_at: row.expires_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at ?? null,
  };
}

export function parkHumanCheckpoint(store, principal, input = {}, { nowMsFn = () => Date.now() } = {}) {
  fields(input, [
    'project_id', 'environment_id', 'workflow_run_id', 'source_run_id',
    'git_ref', 'expected_head_sha', 'native_session_id', 'title', 'summary', 'resume_prompt', 'ttl_hours',
  ], ['title', 'summary']);
  const nowMs = nowMsFn();
  const ts = new Date(nowMs).toISOString();
  const ttlHours = input.ttl_hours !== undefined ? Math.max(1, Math.min(168, Number(input.ttl_hours) || 24)) : 24;
  const expiresAt = new Date(nowMs + ttlHours * 3600_000).toISOString();
  const cpId = id('hcp');
  store.db.prepare(`
    INSERT INTO studio_human_checkpoints(
      checkpoint_id, principal_id, project_id, environment_id, workflow_run_id, source_run_id,
      git_ref, expected_head_sha, native_session_id, title, summary, resume_prompt,
      state, expires_at, created_at, updated_at, resolved_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'sleeping_awaiting_human',?,?,?,NULL)
  `).run(
    cpId, principal,
    input.project_id ? text(input.project_id, 'project_id', 128) : null,
    input.environment_id ? text(input.environment_id, 'environment_id', 128) : null,
    input.workflow_run_id ? text(input.workflow_run_id, 'workflow_run_id', 128) : null,
    input.source_run_id ? text(input.source_run_id, 'source_run_id', 128) : null,
    input.git_ref ? text(input.git_ref, 'git_ref', 200) : null,
    input.expected_head_sha ? text(input.expected_head_sha, 'expected_head_sha', 64) : null,
    input.native_session_id ? text(input.native_session_id, 'native_session_id', 128) : null,
    sanitizeDigestLine(text(input.title, 'title', 200), 200),
    sanitizeDigestLine(typeof input.summary === 'string' ? input.summary.slice(0, 1000) : text(input.summary, 'summary', 1000), 1000),
    input.resume_prompt !== undefined
      ? (requireThat(typeof input.resume_prompt === 'string' && input.resume_prompt.length <= 4000, 'invalid-input', 'resume_prompt'), redactForgeSecrets(stripUnsafeText(input.resume_prompt)).trim())
      : '',
    expiresAt, ts, ts,
  );
  store.audit?.(principal, 'checkpoint.park', cpId, HumanCheckpointState.sleepingAwaitingHuman, {
    project_id: input.project_id ?? null, environment_id: input.environment_id ?? null,
  });
  return getHumanCheckpoint(store, principal, cpId);
}

export function getHumanCheckpoint(store, principal, checkpointId) {
  const row = store.db
    .prepare('SELECT * FROM studio_human_checkpoints WHERE checkpoint_id=? AND principal_id=?')
    .get(text(checkpointId, 'checkpoint_id', 128), principal);
  requireThat(Boolean(row), 'checkpoint-not-found', `checkpoint ${checkpointId} not found`);
  return formatCheckpointRow(row);
}

export function listHumanCheckpoints(store, principal, { project_id = null, state: statusFilter = HumanCheckpointState.sleepingAwaitingHuman, limit = 50 } = {}) {
  const clauses = ['principal_id=?'];
  const params = [principal];
  if (statusFilter && statusFilter !== 'all') { clauses.push('state=?'); params.push(statusFilter); }
  if (project_id) { clauses.push('project_id=?'); params.push(project_id); }
  const safeLimit = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
  return store.db
    .prepare(`SELECT * FROM studio_human_checkpoints WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params, safeLimit)
    .map(formatCheckpointRow);
}

export async function resumeHumanCheckpoint(store, principal, checkpointId, {
  currentHeadSha = null, currentGitRef = null, allow_head_drift = false,
  budgetGuard = null, onResume = null, beforeCommit = null, onExpired = null, nowMsFn = () => Date.now(),
} = {}) {
  const cp = getHumanCheckpoint(store, principal, checkpointId);
  requireThat(cp.state === HumanCheckpointState.sleepingAwaitingHuman, 'checkpoint-not-sleeping', `checkpoint ${cp.checkpoint_id} is ${cp.state}`);
  const nowMs = nowMsFn();
  const ts = new Date(nowMs).toISOString();
  if (cp.expires_at && Date.parse(cp.expires_at) < nowMs) {
    const expireTx = () => {
      store.db.prepare(
        'UPDATE studio_human_checkpoints SET state=?, resolved_at=?, updated_at=? WHERE checkpoint_id=? AND state=?',
      ).run(HumanCheckpointState.expired, ts, ts, cp.checkpoint_id, HumanCheckpointState.sleepingAwaitingHuman);
      if (typeof onExpired === 'function') onExpired(cp, ts);
    };
    if (typeof store.transaction === 'function') store.transaction(expireTx);
    else expireTx();
    throw new StudioError('checkpoint-expired', `checkpoint ${cp.checkpoint_id} expired at ${cp.expires_at}`);
  }
  if (allow_head_drift !== true) {
    if (cp.environment_id && !cp.expected_head_sha) {
      throw new StudioError(
        'checkpoint-head-unverified',
        `workspace checkpoint ${cp.checkpoint_id} has no expected_head_sha snapshot; inspect workspace or pass allow_head_drift: true (Q17)`,
      );
    }
    if (cp.expected_head_sha) {
      if (!currentHeadSha) {
        throw new StudioError(
          'checkpoint-head-unverified',
          `cannot verify current branch HEAD against expected ${cp.expected_head_sha.slice(0, 12)}; reconnect workspace or pass allow_head_drift: true`,
        );
      }
      if (currentHeadSha !== cp.expected_head_sha) {
        throw new StudioError(
          'checkpoint-head-drift',
          `branch head moved from ${cp.expected_head_sha.slice(0, 12)} to ${String(currentHeadSha).slice(0, 12)}; review changes or pass allow_head_drift: true`,
        );
      }
    }
    if (cp.git_ref && currentGitRef && currentGitRef !== cp.git_ref) {
      throw new StudioError(
        'checkpoint-branch-drift',
        `branch switched from "${cp.git_ref}" to "${currentGitRef}"; review changes or pass allow_head_drift: true (Q17)`,
      );
    }
  }
  const hold = budgetGuard?.checkAndReserve?.({
    principal, project_id: cp.project_id, environment_id: cp.environment_id, source: 'checkpoint_resume', ref_id: cp.checkpoint_id,
  });
  let transferHold = false;
  try {
    const commit = () => {
      const changes = store.db.prepare(
        'UPDATE studio_human_checkpoints SET state=?, resolved_at=?, updated_at=? WHERE checkpoint_id=? AND principal_id=? AND state=?',
      ).run(HumanCheckpointState.resumed, ts, ts, cp.checkpoint_id, principal, HumanCheckpointState.sleepingAwaitingHuman).changes;
      requireThat(changes === 1, 'checkpoint-not-sleeping', `checkpoint ${cp.checkpoint_id} was already resolved`);
      if (typeof beforeCommit === 'function') beforeCommit(ts);
    };
    if (typeof store.transaction === 'function') store.transaction(commit);
    else commit();
    store.audit?.(principal, 'checkpoint.resume', cp.checkpoint_id, HumanCheckpointState.resumed, {
      project_id: cp.project_id, head_sha: currentHeadSha ?? cp.expected_head_sha,
    });
    const updated = getHumanCheckpoint(store, principal, cp.checkpoint_id);
    let outcome = null;
    if (typeof onResume === 'function') {
      try {
        outcome = await onResume(updated, { hold, retainHold: () => { transferHold = true; } });
      } catch (resumeErr) {
        // Standalone checkpoints (no external beforeCommit transaction) roll back to sleeping so operators can retry.
        if (typeof beforeCommit !== 'function') {
          store.db.prepare(
            'UPDATE studio_human_checkpoints SET state=?, resolved_at=NULL, updated_at=? WHERE checkpoint_id=? AND principal_id=? AND state=?',
          ).run(HumanCheckpointState.sleepingAwaitingHuman, new Date(nowMsFn()).toISOString(), cp.checkpoint_id, principal, HumanCheckpointState.resumed);
        }
        throw resumeErr;
      }
    }
    return { checkpoint: updated, ...(outcome ? { outcome } : {}), ...(transferHold ? { hold } : {}) };
  } finally {
    if (!transferHold) hold?.release?.();
  }
}

export function cancelHumanCheckpoint(store, principal, checkpointId, { nowMsFn = () => Date.now() } = {}) {
  const cp = getHumanCheckpoint(store, principal, checkpointId);
  const ts = new Date(nowMsFn()).toISOString();
  const changes = store.db.prepare(
    'UPDATE studio_human_checkpoints SET state=?, resolved_at=?, updated_at=? WHERE checkpoint_id=? AND principal_id=? AND state=?',
  ).run(HumanCheckpointState.cancelled, ts, ts, cp.checkpoint_id, principal, HumanCheckpointState.sleepingAwaitingHuman).changes;
  requireThat(changes === 1, 'checkpoint-not-sleeping', `checkpoint ${cp.checkpoint_id} is ${cp.state}`);
  store.audit?.(principal, 'checkpoint.cancel', cp.checkpoint_id, HumanCheckpointState.cancelled, {});
  return getHumanCheckpoint(store, principal, cp.checkpoint_id);
}
