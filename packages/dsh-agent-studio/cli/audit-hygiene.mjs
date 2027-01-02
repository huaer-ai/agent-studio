// Audit retention & RPC failure classification helpers (#175, I5, Q7=A).
// Keeps kernel store.mjs unmodified while pruning aged audit rows (preserving agent.dispatch
// fallback records read by router/agent-run-bindings.mjs::loadVerifiedRunBinding) and
// separating genuine authorization denials (rpc.denied) from ordinary mutating RPC failures (rpc.failed).

export const DEFAULT_AUDIT_RETENTION_DAYS = 30;
export const AUDIT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const READ_ONLY_RPC = /^(?:status|super_agent\.resume|state\.backup\.verify)$|\.(?:list|get|check|describe|browse|status|log|branches|diff|download|select|export|info|inspect|inspect_image|presets|history|replay|usage|diagnose|summary|analytics|catalog|telemetry|draft|ci_logs|threads|vapid_public_key|events|runs|search|read|image|images|ports|commits|show|suggest_commit|screenshot|wait|digest|review_guide|available|graph)$/;
// External write audit (`rpc.external` on success) skips read-only calls and per-chunk upload data windows
// (upload writes are audited at file.upload.begin / file.upload.commit), while failed chunks remain audited as rpc.failed (#200).
export const SKIP_EXTERNAL_AUDIT_RPC = /^(?:status|super_agent\.resume|state\.backup\.verify)$|\.(?:list|get|check|describe|browse|status|log|branches|diff|download|chunk|select|export|info|inspect|inspect_image|presets|history|replay|usage|diagnose|summary|analytics|catalog|telemetry|draft|ci_logs|threads|vapid_public_key|events|runs|search|read|image|images|ports|commits|show|suggest_commit|screenshot|wait|digest|review_guide|available|graph)$/;

export const AUTH_DENIED_CODES = Object.freeze(new Set([
  'unauthorized',
  'forbidden',
  'forbidden-in-workspace-session',
  'forbidden-parent-session',
  'approval-not-allowed',
  'approval-pending',
  'super-agent-approval-forbidden',
  'super-agent-governance-forbidden',
  'owner-only-governance',
  'cross-project-forbidden',
  'central-session-relay-forbidden',
  'triage-task-mutation-forbidden',
  'triage-memory-write-forbidden',
  'memory-global-write-forbidden',
  'memory-owner-overwrite-forbidden',
  'memory-confirm-owner-only',
  'memory-compact-owner-only',
  'triage-session-relay-forbidden',
  'host-tag-forbidden',
  'project-secret-rejected',
  'task-secret-rejected',
  'schedule-secret-rejected',
  'schedule-scope-forbidden',
  'memory-secret-forbidden',
  'subagent-mutation-forbidden',
  'session-create-rate-limited',
]));

export function isReadOnlyRpc(method, input) {
  const name = String(method ?? '');
  if (READ_ONLY_RPC.test(name)) return true;
  if (name === 'agent.control' && input !== null && typeof input === 'object' && input.command === 'attach') return true;
  return false;
}

export function shouldSkipExternalAudit(method, input) {
  const name = String(method ?? '');
  if (SKIP_EXTERNAL_AUDIT_RPC.test(name)) return true;
  if (name === 'agent.control' && input !== null && typeof input === 'object' && input.command === 'attach') return true;
  return false;
}

/**
 * Record RPC failure in audit_events without conflating ordinary/polling failures with auth denials (#175):
 * - Unauthenticated or permission-denied calls -> action='rpc.denied', outcome='denied'
 * - Non-read-only RPC failures -> action='rpc.failed', outcome='failed'
 * - Read-only / polling RPC failures (e.g. egress.status / host.list while daemon offline) -> skipped
 */
export function auditRpcFailure(store, { method, input, principal, code }) {
  const resource = String(method ?? '').slice(0, 100);
  if (principal === undefined || AUTH_DENIED_CODES.has(code)) {
    store.audit(principal ?? 'unauthenticated', 'rpc.denied', resource, 'denied', { code });
    return 'rpc.denied';
  }
  if (isReadOnlyRpc(resource, input)) return null;
  store.audit(principal, 'rpc.failed', resource, 'failed', { code });
  return 'rpc.failed';
}

/**
 * Prune aged audit_events rows older than `days`, preserving 'agent.dispatch' rows so legacy runs
 * without a deployment binding record retain their loadVerifiedRunBinding fallback (#175).
 */
export function pruneAuditEvents(store, days = DEFAULT_AUDIT_RETENTION_DAYS, nowMs = Date.now()) {
  const retentionDays = Number.isFinite(days) && days > 0 ? days : DEFAULT_AUDIT_RETENTION_DAYS;
  const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
  const res = store.db.prepare("DELETE FROM audit_events WHERE created_at < ? AND action != 'agent.dispatch'").run(cutoff);
  return res?.changes ?? 0;
}

export const MUTATING_RPC_TOPIC = Object.freeze(new Map([
  ['host.register', 'host'], ['host.refresh', 'host'], ['host.tags', 'host'],
  ['host.profile', 'host'], ['host.remove', 'host'], ['host.daemon.upgrade', 'host'],
  ['host.mkdir', 'host'], ['host.git.clone', 'host'], ['host.docker.pull', 'host'], ['daemon.sync_profile', 'host'],
  ['workspace.create', 'workspace'], ['workspace.reconnect', 'workspace'], ['workspace.remove', 'workspace'],
  ['workspace.reconcile', 'workspace'], ['workspace.worktree.settle', 'workspace'], ['workspace.worktree.integrate', 'workspace'],
  ['workspace.worktree.batch_remove', 'workspace'], ['workspace.autocheck.set', 'workspace'], ['workspace.autocheck.run', 'workspace'],
  ['workspace.sandbox.restart', 'workspace'], ['workspace.sandbox.rebuild', 'workspace'],
  ['workspace.scripts.save', 'workspace'], ['workspace.scripts.remove', 'workspace'], ['workspace.scripts.run', 'workspace'], ['workspace.scripts.stop', 'workspace'], ['workspace.cache.set', 'workspace'],
  ['git.checkpoint.create', 'workspace'], ['git.checkpoint.restore', 'workspace'], ['git.hunk.apply', 'workspace'],
  ['git.stash.push', 'workspace'], ['git.stash.pop', 'workspace'], ['git.stash.apply', 'workspace'], ['git.stash.drop', 'workspace'],
  ['git.cherry_pick', 'workspace'], ['git.revert', 'workspace'], ['git.branch.delete', 'workspace'],
  ['pr.review.submit', 'pr'],
  ['worktree.handoff', 'workspace'], ['race.start', 'workspace'], ['race.adopt', 'workspace'], ['race.cleanup', 'workspace'],
  ['race.verify', 'workspace'], ['race.decision_card', 'workspace'],
  ['profile.create', 'profile'], ['profile.update', 'profile'], ['profile.apply', 'profile'], ['profile.quick_setup', 'profile'],
  ['profile.remove', 'profile'], ['profile.import', 'profile'], ['credential.set', 'profile'], ['credential.unset', 'profile'],
  ['dsh.models.sync_toggle', 'profile'], ['dsh.models.upsert', 'profile'],
  ['agent_auth.logout', 'profile'], ['agent_auth.adopt_cluster', 'profile'], ['agent_auth.refresh_cluster', 'profile'],
  ['agent_auth.pool.save_slot', 'profile'], ['agent_auth.pool.activate', 'profile'], ['agent_auth.pool.failover', 'profile'], ['agent_auth.pool.remove_slot', 'profile'],
  ['agent.dispatch', 'run'], ['agent.control', 'run'], ['agent.retry', 'run'], ['agent.mark_read', 'run'], ['agent.cancel_tree', 'run'],
  ['session.switch_model', 'run'], ['session.policy.set', 'run'], ['session.pin', 'run'], ['inbox.settle', 'run'], ['queue.mutate', 'run'],
  ['mission.steer', 'mission'], ['mission.abort', 'mission'],
  ['pr.bind', 'pr'], ['pr.control', 'pr'], ['pr.pause', 'pr'], ['pr.resume', 'pr'], ['pr.reset_budget', 'pr'],
  ['pr.trigger_fix', 'pr'], ['pr.sync_now', 'pr'], ['pr.unbind', 'pr'], ['pr.create', 'pr'], ['pr.merge', 'pr'],
  ['pr.thread.reply', 'pr'], ['pr.thread.resolve', 'pr'], ['issues.link', 'pr'], ['issues.start_worktree', 'workspace'],
  ['preview.open', 'preview'], ['preview.extend', 'preview'], ['preview.close', 'preview'],
  ['autopilot.create', 'autopilot'], ['autopilot.update', 'autopilot'], ['autopilot.pause', 'autopilot'],
  ['autopilot.resume', 'autopilot'], ['autopilot.remove', 'autopilot'], ['autopilot.trigger', 'autopilot'],
  ['autopilot.cancel_run', 'autopilot'], ['verifier.run', 'autopilot'],
  ['notify.push.subscribe', 'notify'], ['notify.push.unsubscribe', 'notify'],
  ['notify.channel.create', 'notify'], ['notify.channel.update', 'notify'],
  ['notify.channel.pause', 'notify'], ['notify.channel.resume', 'notify'], ['notify.channel.remove', 'notify'], ['mobile.channels.save', 'notify'],
  ['fleet.broadcast.start', 'run'], ['fleet.broadcast.cancel', 'run'],
  ['skills.save', 'profile'], ['skills.remove', 'profile'], ['skills.sync_workspace', 'workspace'],
  ['usage.budget.set', 'profile'], ['state.backup.run', 'host'], ['state.backup.remove', 'host'], ['state.backup.schedule.set', 'host'],
  ['host.sandbox.prewarm', 'host'], ['host.sandbox.prewarm_policy', 'host'],
  ['project.create', 'project'], ['project.update', 'project'], ['project.archive', 'project'],
  ['project.bind_workspace', 'project'], ['project.unbind_workspace', 'project'],
  ['memory.put', 'assistant'], ['memory.confirm', 'assistant'], ['memory.propose', 'assistant'], ['memory.compact', 'assistant'], ['memory.archive', 'assistant'], ['memory.remove', 'assistant'],
  ['triage.ingest', 'assistant'], ['triage.resolve', 'assistant'], ['triage.promote', 'assistant'],
  ['triage.config.set', 'assistant'], ['triage.digest.push', 'assistant'],
  ['assistant.home.open', 'assistant'], ['assistant.home.bind', 'assistant'], ['assistant.patrol.set', 'assistant'], ['assistant.digest_schedule.set', 'assistant'],
  ['assistant.schedule.create', 'assistant'], ['assistant.schedule.update', 'assistant'], ['assistant.schedule.delete', 'assistant'],
  ['checkpoint.park', 'assistant'], ['checkpoint.resume', 'assistant'], ['checkpoint.cancel', 'assistant'],
  ['session.followup', 'assistant'], ['session.create_managed', 'assistant'],
  ['session.chat.send', 'assistant'], ['session.chat.cancel', 'assistant'], ['session.fork', 'assistant'],
  ['task.create', 'assistant'], ['task.update', 'assistant'], ['task.remove', 'assistant'],
  ['task.dispatch', 'assistant'], ['task.comment.add', 'assistant'], ['task.subtask.mutate', 'assistant'],
  ['playbook.register', 'workflow'], ['playbook.import', 'workflow'], ['playbook.remove', 'workflow'],
  ['workflow.start', 'workflow'], ['workflow.resume', 'workflow'], ['workflow.cancel', 'workflow'], ['workflow.reconcile', 'workflow'],
]));
