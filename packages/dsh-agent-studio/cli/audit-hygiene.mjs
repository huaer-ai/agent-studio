// Audit retention & RPC failure classification helpers (#175, I5, Q7=A).
// Keeps kernel store.mjs unmodified while pruning aged audit rows (preserving agent.dispatch
// fallback records read by router/agent-run-bindings.mjs::loadVerifiedRunBinding) and
// separating genuine authorization denials (rpc.denied) from ordinary mutating RPC failures (rpc.failed).

export const DEFAULT_AUDIT_RETENTION_DAYS = 30;
export const AUDIT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const READ_ONLY_RPC = /^status$|\.(?:list|get|check|describe|browse|status|log|branches|diff|download|select|export|info|inspect|presets|history|replay|usage|diagnose)$/;
// External write audit (`rpc.external` on success) skips read-only calls and per-chunk upload data windows
// (upload writes are audited at file.upload.begin / file.upload.commit), while failed chunks remain audited as rpc.failed (#200).
export const SKIP_EXTERNAL_AUDIT_RPC = /^status$|\.(?:list|get|check|describe|browse|status|log|branches|diff|download|chunk|select|export|info|inspect|presets|history|replay|usage|diagnose)$/;

export const AUTH_DENIED_CODES = Object.freeze(new Set([
  'unauthorized',
  'forbidden',
  'forbidden-in-workspace-session',
  'forbidden-parent-session',
  'approval-not-allowed',
  'approval-pending',
  'super-agent-approval-forbidden',
  'super-agent-governance-forbidden',
]));

export function isReadOnlyRpc(method, input) {
  const name = String(method ?? '');
  if (READ_ONLY_RPC.test(name)) return true;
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
