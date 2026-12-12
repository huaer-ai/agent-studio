// Workspace-removal and terminal-op TTL garbage collection for AgentRunCoordinator (#59).
import { hasDurableStore } from './agent-run-bindings.mjs';

const RUN_BINDING_PREFIX = 'agent_run_binding:';
const DISPATCH_OP_PREFIX = 'agent_dispatch_op:';
const CONTROL_OP_PREFIX = 'agent_control_op:';
const TERMINAL_OP_STATUSES = new Set(['completed', 'failed']);

function parseSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch (err) { console.warn('agent-run-gc parse ignored', err?.name ?? 'Error'); return null; }
}

/** Remove in-memory and durable SQLite run bindings/ops belonging to a removed workspace (#59). */
export function pruneWorkspaceAgentData({ store, environment_id, runs, owners, listeners, dispatchOps, controlOps, uncertainControls }) {
  if (typeof environment_id !== 'string' || !environment_id) return { runsRemoved: 0, opsRemoved: 0 };
  const targetRuns = new Set();
  for (const [id, run] of runs) {
    if (run.environment_id === environment_id) {
      targetRuns.add(id);
      runs.delete(id);
      owners.delete(id);
      listeners.delete(id);
    }
  }
  let opsRemoved = 0;
  for (const [k, rec] of [...dispatchOps]) {
    if (rec?.environment_id === environment_id || targetRuns.has(rec?.run_id)) { dispatchOps.delete(k); opsRemoved += 1; }
  }
  for (const map of [controlOps, uncertainControls]) {
    for (const [k, entry] of [...map]) {
      const rid = entry?.result?.run?.run_id ?? entry?.error?.run_id;
      if (rid && targetRuns.has(rid)) { map.delete(k); opsRemoved += 1; }
    }
  }
  if (hasDurableStore(store)) {
    const runInTx = fn => typeof store.transaction === 'function' ? store.transaction(fn) : fn();
    runInTx(() => {
      const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
      for (const row of store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${RUN_BINDING_PREFIX}%`)) {
        const rec = parseSafe(row.value);
        if (rec?.environment_id === environment_id) { targetRuns.add(rec.run_id ?? row.key.slice(RUN_BINDING_PREFIX.length)); del.run(row.key); }
      }
      for (const prefix of [DISPATCH_OP_PREFIX, CONTROL_OP_PREFIX]) {
        for (const row of store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${prefix}%`)) {
          const rec = parseSafe(row.value);
          if (rec?.environment_id === environment_id || (rec?.run_id && targetRuns.has(rec.run_id))) { del.run(row.key); opsRemoved += 1; }
        }
      }
    });
  }
  return { runsRemoved: targetRuns.size, opsRemoved };
}

/** Reclaim expired terminal (completed/failed) dispatch & control idempotency records past maxAgeMs (#59). */
export function pruneExpiredAgentOps({ store, nowMs = Date.now(), maxAgeMs = 24 * 3600 * 1000 }) {
  if (!hasDurableStore(store) || !(maxAgeMs > 0)) return 0;
  const cutoff = nowMs - maxAgeMs;
  let pruned = 0;
  const runInTx = fn => typeof store.transaction === 'function' ? store.transaction(fn) : fn();
  runInTx(() => {
    const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
    for (const prefix of [DISPATCH_OP_PREFIX, CONTROL_OP_PREFIX]) {
      for (const row of store.db.prepare('SELECT key, value FROM deployment WHERE key LIKE ?').all(`${prefix}%`)) {
        const rec = parseSafe(row.value);
        if (rec && TERMINAL_OP_STATUSES.has(rec.status) && typeof rec.updated_at === 'number' && rec.updated_at < cutoff) {
          del.run(row.key);
          pruned += 1;
        }
      }
    }
  });
  return pruned;
}
