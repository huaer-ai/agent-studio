// Pure per-run replay & holdback batch helpers for DaemonClient (I11, #220).

export function isRangeTruncated(attached, reqFromSeq, wireFromSeq) {
  if (attached?.truncated !== true) return false;
  if (reqFromSeq <= wireFromSeq) return true;
  let minSeq = Infinity;
  for (const e of attached.events ?? []) {
    if (typeof e?.seq === 'number' && e.seq > 0 && e.seq < minSeq) minSeq = e.seq;
  }
  if (Number.isFinite(minSeq)) return minSeq > reqFromSeq + 1;
  return typeof attached.last_seq === 'number' ? reqFromSeq < attached.last_seq : true;
}

export const MAX_HOLDBACK_EVENTS = 256;
export const DEFAULT_GAP_RECOVER_MS = 2000;
export const ATTACH_ACTIVE_CONCURRENCY = 8;

export function createSubState() {
  return {
    initialized: false, cursor: 0, holdback: new Map(),
    active: 0, callers: new Set(), maxLastSeq: 0,
    truncated: false, hasBatchSeqs: false, batchBySeq: new Map(), noSeq: [], onAttachedHooks: [], onFlushedHooks: [],
    gapTimer: null, gapRecovering: false,
  };
}

export function clearSubGapTimer(sub) {
  if (sub?.gapTimer) {
    clearTimeout(sub.gapTimer);
    sub.gapTimer = null;
  }
}

export function recordHoldbackEvent(sub, ev, maxSize = MAX_HOLDBACK_EVENTS) {
  if (!sub.holdback.has(ev.seq)) sub.holdback.set(ev.seq, ev);
  let overflow = false;
  if (sub.holdback.size > maxSize) {
    overflow = true;
    const sorted = [...sub.holdback.keys()].sort((a, b) => a - b);
    const dropCount = sub.holdback.size - maxSize;
    for (let i = 0; i < dropCount; i += 1) sub.holdback.delete(sorted[i]);
  }
  return overflow;
}

export async function runBoundedConcurrent(items, limit, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstErr = null;
  const runWorker = async () => {
    while (!firstErr) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try { results[idx] = await worker(items[idx], idx); }
      catch (err) { if (!firstErr) firstErr = err; return; }
    }
  };
  await Promise.all(Array.from({ length: cap }, runWorker));
  if (firstErr) throw firstErr;
  return results;
}

export function resetSubBatch(sub) {
  sub.callers.clear(); sub.maxLastSeq = 0;
  sub.truncated = false; sub.hasBatchSeqs = false;
  sub.batchBySeq.clear(); sub.noSeq = []; sub.onAttachedHooks = []; sub.onFlushedHooks = [];
}

export function ingestAttachEvents(sub, run_id, attached) {
  if (attached?.truncated === true) sub.truncated = true;
  if (typeof attached?.last_seq === 'number' && attached.last_seq > sub.maxLastSeq) sub.maxLastSeq = attached.last_seq;
  for (const raw of attached?.events ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw.run_id ? raw : { ...raw, run_id };
    if (typeof ev.seq === 'number') {
      sub.hasBatchSeqs = true;
      if (!sub.batchBySeq.has(ev.seq)) sub.batchBySeq.set(ev.seq, ev);
    } else {
      sub.noSeq.push(ev);
    }
  }
}

export function prepareReattachCommit(sub) {
  let succeededFromSeq = Infinity;
  for (const caller of sub.callers) {
    if (caller.succeeded && caller.wireFromSeq < succeededFromSeq) succeededFromSeq = caller.wireFromSeq;
  }
  const requiredFromSeq = sub.initialized ? sub.cursor : succeededFromSeq;
  const canCommit = Number.isFinite(succeededFromSeq) && (succeededFromSeq <= requiredFromSeq || sub.truncated);
  if (!canCommit) {
    resetSubBatch(sub);
    return null;
  }
  let maxKnown = sub.maxLastSeq;
  for (const [seq, ev] of sub.batchBySeq) {
    if (seq > maxKnown) maxKnown = seq;
    if (!sub.holdback.has(seq)) sub.holdback.set(seq, ev);
  }
  if (!sub.initialized) {
    sub.initialized = true;
    sub.cursor = maxKnown > 0 ? Math.min(succeededFromSeq, maxKnown) : 0;
  }
  if (sub.truncated) {
    let maxBatchSeq = 0;
    for (const s of sub.batchBySeq.keys()) {
      if (s > maxBatchSeq) maxBatchSeq = s;
    }
    let base = maxBatchSeq > 0 ? maxBatchSeq : sub.maxLastSeq;
    while (base > sub.cursor && sub.holdback.has(base)) base -= 1;
    if (base > sub.cursor) sub.cursor = base;
  } else if (!sub.hasBatchSeqs && sub.maxLastSeq > sub.cursor) {
    sub.cursor = sub.maxLastSeq;
  }
  for (const s of [...sub.holdback.keys()]) { if (s <= sub.cursor) sub.holdback.delete(s); }
  const ordered = [];
  let probe = sub.cursor + 1;
  while (sub.holdback.has(probe)) {
    ordered.push(sub.holdback.get(probe));
    sub.holdback.delete(probe);
    probe += 1;
  }
  ordered.push(...sub.noSeq);
  const onAttachedHooks = sub.onAttachedHooks;
  const onFlushedHooks = sub.onFlushedHooks;
  resetSubBatch(sub);
  return { ordered, onAttachedHooks, onFlushedHooks };
}

export function getOrCreateSubState(subState, run_id) {
  let sub = subState.get(run_id);
  if (!sub) {
    sub = createSubState();
    subState.set(run_id, sub);
    if (subState.size > 1024) {
      for (const [k, s] of subState) {
        if (k !== run_id && s.active === 0 && s.holdback.size === 0) { clearSubGapTimer(s); subState.delete(k); if (subState.size <= 768) break; }
      }
      if (subState.size > 1024) {
        for (const [k, s] of subState) {
          if (k !== run_id && s.active === 0) { clearSubGapTimer(s); subState.delete(k); if (subState.size <= 768) break; }
        }
      }
    }
  }
  return sub;
}

export function setBoundedLastSeq(lastSeqByRun, subState, run_id, seq) {
  if (seq <= (lastSeqByRun.get(run_id) ?? 0)) return;
  lastSeqByRun.set(run_id, seq);
  if (lastSeqByRun.size > 2048) {
    for (const k of lastSeqByRun.keys()) {
      if (k !== run_id && !subState.has(k)) { lastSeqByRun.delete(k); if (lastSeqByRun.size <= 1536) break; }
    }
  }
}
