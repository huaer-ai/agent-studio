// Micro-batch event writer and incremental per-run usage cache for RunJournal (DistSys-P0-10, P1-5).
// Collapses high-frequency streaming deltas/tool events into bounded SQLite transactions while
// preserving strict read-your-own-writes consistency via synchronous flush() on reads and critical events.
import { RunState } from '../router/agent-run.mjs';
import { now } from '../store.mjs';
import { applyEventToUsageAccumulator, createUsageAccumulator, finalizeUsageSummary } from './run-usage.mjs';

const TERMINAL_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const IMMEDIATE_FLUSH_KINDS = new Set(['exited', 'approval_request', 'approval_resolved', 'error', 'model_switched']);
const USAGE_EVENT_KINDS = new Set(['usage', 'tool_call', 'assistant_delta', 'stdout', 'result', 'exited']);
const DEFAULT_FLUSH_MS = 75;
const DEFAULT_MAX_BATCH = 128;
const MAX_USAGE_CACHE_ENTRIES = 1024;
const MAX_KNOWN_RUNS = 2048;

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

/**
 * Resolve host IDs eligible for stale-running reconciliation (DistSys-P1-6).
 * When DaemonDeployer tracks `reconciledHosts`, a reconnecting host is withheld until
 * post-connect workspace/run reattachment finishes so live remote runs are never marked interrupted.
 */
export function resolveReconciledHostIds(daemons) {
  if (!daemons) return null;
  if (daemons.reconciledHosts instanceof Set) {
    const out = new Set();
    for (const hid of daemons.reconciledHosts) {
      const c = typeof daemons.getClient === 'function' ? daemons.getClient(hid) : daemons.clients?.get?.(hid);
      if (c && !c.closed) out.add(hid);
    }
    return out;
  }
  if (daemons.clients instanceof Map) {
    return new Set([...daemons.clients.entries()].filter(([, c]) => c && !c.closed).map(([hid]) => hid));
  }
  return null;
}

export class RunJournalBuffer {
  #store; #runTx; #serializeEvent; #redactText; #hasTables;
  #flushMs; #maxBatch;
  #pending = [];
  #flushTimer = null;
  #knownRuns = new Set();
  #usageCache = new Map(); // runId -> { acc, lastSeq }
  #disposed = false;
  #flushedBatches = 0;

  constructor({
    store, runTx, serializeEvent, redactText, hasTables,
    flushMs = DEFAULT_FLUSH_MS, maxBatch = DEFAULT_MAX_BATCH,
  }) {
    this.#store = store;
    this.#runTx = runTx;
    this.#serializeEvent = serializeEvent;
    this.#redactText = redactText;
    this.#hasTables = hasTables;
    this.#flushMs = Math.max(5, Number(flushMs) || DEFAULT_FLUSH_MS);
    this.#maxBatch = Math.max(1, Number(maxBatch) || DEFAULT_MAX_BATCH);
  }

  get pendingCount() { return this.#pending.length; }
  get flushedBatches() { return this.#flushedBatches; }

  noteKnownRun(runId) {
    if (!runId) return;
    if (this.#knownRuns.has(runId)) this.#knownRuns.delete(runId);
    this.#knownRuns.add(runId);
    if (this.#knownRuns.size > MAX_KNOWN_RUNS) {
      const oldest = this.#knownRuns.values().next().value;
      if (oldest !== undefined) this.#knownRuns.delete(oldest);
    }
  }

  invalidateUsage(runId = null) {
    if (runId) {
      this.#usageCache.delete(runId);
      return;
    }
    this.#usageCache.clear();
  }

  #touchUsageCache(runId, entry) {
    if (this.#usageCache.has(runId)) this.#usageCache.delete(runId);
    this.#usageCache.set(runId, entry);
    if (this.#usageCache.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = this.#usageCache.values().next().value;
      const oldestKey = this.#usageCache.keys().next().value;
      void oldest;
      if (oldestKey !== undefined) this.#usageCache.delete(oldestKey);
    }
  }

  enqueue(runId, ev) {
    if (this.#disposed || !this.#hasTables() || !runId || !ev) return false;
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
    if (seq <= 0) return false;
    if (!this.#knownRuns.has(runId)) {
      const row = this.#store.db.prepare('SELECT 1 FROM run_history WHERE run_id=?').get(runId);
      if (!row) return false;
      this.noteKnownRun(runId);
    }
    const ts = typeof ev.timestamp === 'string' && ev.timestamp ? ev.timestamp : now();
    const kind = String(ev.kind ?? 'event').slice(0, 64);
    const payload = this.#serializeEvent(kind, ev.data ?? {});
    const item = { runId, seq, kind, payload, ts, data: ev.data ?? {} };
    this.#pending.push(item);

    if (IMMEDIATE_FLUSH_KINDS.has(kind) || this.#pending.length >= this.#maxBatch) {
      return this.flush() > 0;
    }
    this.#scheduleFlush();
    return true;
  }

  #scheduleFlush() {
    if (this.#flushTimer || this.#disposed) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      try { this.flush(); }
      catch (err) { console.warn('run_journal micro-batch flush failed:', err?.message ?? err); }
    }, this.#flushMs);
    this.#flushTimer.unref?.();
  }

  flush() {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#pending.length === 0 || !this.#hasTables()) {
      this.#pending.length = 0;
      return 0;
    }
    const batch = this.#pending.splice(0, this.#pending.length);
    const db = this.#store.db;
    let insertedCount = 0;
    const touchedUsage = [];

    try {
      this.#runTx(() => {
        const selectHist = db.prepare('SELECT run_id, state, error_code, last_seq, finished_at FROM run_history WHERE run_id=?');
        const insertEv = db.prepare('INSERT OR IGNORE INTO run_events(run_id, seq, kind, payload_json, created_at) VALUES(?,?,?,?,?)');
        const updateExit = db.prepare('UPDATE run_history SET last_seq=?, state=?, exit_code=?, error_code=?, finished_at=?, updated_at=? WHERE run_id=?');
        const updateSeq = db.prepare('UPDATE run_history SET last_seq=?, updated_at=? WHERE run_id=?');

        const stateByRun = new Map();
        const pendingSeqOnly = new Map();
        const updatedAt = now();

        for (const item of batch) {
          let existing = stateByRun.get(item.runId);
          if (existing === undefined) {
            existing = selectHist.get(item.runId) ?? null;
            stateByRun.set(item.runId, existing);
          }
          if (!existing) continue;
          const ins = insertEv.run(item.runId, item.seq, item.kind, item.payload, item.ts);
          const inserted = (ins?.changes ?? 0) > 0;
          if (inserted) insertedCount += 1;
          const nextSeq = Math.max(Number(existing.last_seq ?? 0), item.seq);
          const canSupersede = !TERMINAL_STATES.has(existing.state)
            || (existing.state === RunState.interrupted && existing.error_code === 'daemon-restarted');
          if (item.kind === 'exited' && canSupersede) {
            const exitCode = typeof item.data?.exit_code === 'number' ? item.data.exit_code : null;
            const explicitState = TERMINAL_STATES.has(item.data?.state) ? item.data.state : null;
            const termState = explicitState ?? (exitCode === 0 ? RunState.completed : RunState.failed);
            const errText = item.data?.error ? this.#redactText(String(item.data.error)).slice(0, 500) : null;
            const nextErr = errText ?? (existing.error_code === 'daemon-restarted' ? null : existing.error_code);
            updateExit.run(nextSeq, termState, exitCode, nextErr, item.ts, updatedAt, item.runId);
            existing.last_seq = nextSeq;
            existing.state = termState;
            existing.error_code = nextErr;
            existing.finished_at = item.ts;
            pendingSeqOnly.delete(item.runId);
          } else if (nextSeq > Number(existing.last_seq ?? 0)) {
            existing.last_seq = nextSeq;
            pendingSeqOnly.set(item.runId, nextSeq);
          }
          if (inserted) {
            touchedUsage.push({ runId: item.runId, kind: item.kind, payload: item.payload, lastSeq: existing.last_seq });
          }
        }
        for (const [runId, nextSeq] of pendingSeqOnly) {
          updateSeq.run(nextSeq, updatedAt, runId);
        }
      });
    } catch (err) {
      // Restore pending batch on transient SQLite errors (SQLITE_BUSY) preserving critical terminal/usage events.
      const combined = [...batch, ...this.#pending];
      const MAX_REQUEUE = 4096;
      this.#pending = combined.length <= MAX_REQUEUE
        ? combined
        : combined.filter((it, idx) => idx >= combined.length - MAX_REQUEUE || IMMEDIATE_FLUSH_KINDS.has(it.kind) || it.kind === 'usage' || it.kind === 'result');
      this.#scheduleFlush();
      throw err;
    }

    this.#flushedBatches += 1;
    for (const item of touchedUsage) {
      const cached = this.#usageCache.get(item.runId);
      if (cached) {
        if (USAGE_EVENT_KINDS.has(item.kind)) {
          applyEventToUsageAccumulator(cached.acc, { kind: item.kind, data: safeJsonParse(item.payload, {}) });
        }
        if (item.lastSeq > cached.lastSeq) cached.lastSeq = item.lastSeq;
        this.#touchUsageCache(item.runId, cached);
      }
    }
    return insertedCount;
  }

  attachUsageSummaries(formattedRows) {
    this.flush();
    if (!this.#hasTables() || formattedRows.length === 0) return formattedRows;
    const resolvedAcc = new Map();
    const missing = [];
    for (const r of formattedRows) {
      const cached = this.#usageCache.get(r.run_id);
      if (cached && cached.lastSeq === Number(r.last_seq ?? 0)) {
        resolvedAcc.set(r.run_id, cached.acc);
      } else {
        missing.push(r);
      }
    }
    if (missing.length > 0) {
      const accMap = new Map();
      const CHUNK = 400;
      for (let i = 0; i < missing.length; i += CHUNK) {
        const ids = missing.slice(i, i + CHUNK).map(r => r.run_id);
        const placeholders = ids.map(() => '?').join(',');
        const evRows = this.#store.db.prepare(
          `SELECT run_id, kind, payload_json FROM run_events WHERE run_id IN (${placeholders}) AND kind IN ('usage','tool_call','assistant_delta','stdout','result','exited') ORDER BY run_id ASC, seq ASC`,
        ).all(...ids);
        for (const evRow of evRows) {
          let acc = accMap.get(evRow.run_id);
          if (!acc) { acc = createUsageAccumulator(); accMap.set(evRow.run_id, acc); }
          applyEventToUsageAccumulator(acc, { kind: evRow.kind, data: safeJsonParse(evRow.payload_json, {}) });
        }
      }
      for (const r of missing) {
        const acc = accMap.get(r.run_id) ?? createUsageAccumulator();
        resolvedAcc.set(r.run_id, acc);
        this.#touchUsageCache(r.run_id, { acc, lastSeq: Number(r.last_seq ?? 0) });
      }
    }
    return formattedRows.map(r => ({
      ...r,
      usage_summary: finalizeUsageSummary(resolvedAcc.get(r.run_id), r),
    }));
  }

  dispose() {
    try { this.flush(); }
    catch (err) { console.warn('run_journal dispose flush failed:', err?.message ?? err); }
    this.#disposed = true;
    this.#pending.length = 0;
    this.#knownRuns.clear();
    this.#usageCache.clear();
  }
}
