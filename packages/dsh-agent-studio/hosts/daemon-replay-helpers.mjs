// Pure per-run replay & holdback batch helpers for DaemonClient (I11, #220).

export function isRangeTruncated(attached, reqFromSeq, wireFromSeq) {
  if (attached?.truncated !== true) return false;
  if (reqFromSeq <= wireFromSeq) return true;
  const seqs = (attached.events ?? []).map(e => e?.seq).filter(s => typeof s === 'number' && s > 0);
  if (seqs.length > 0) return Math.min(...seqs) > reqFromSeq + 1;
  return typeof attached.last_seq === 'number' ? reqFromSeq < attached.last_seq : true;
}

export function createSubState() {
  return {
    initialized: false, cursor: 0, holdback: new Map(),
    active: 0, callers: new Set(), maxLastSeq: 0,
    truncated: false, hasBatchSeqs: false, batchBySeq: new Map(), noSeq: [], onAttachedHooks: [], onFlushedHooks: [],
  };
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
    const batchSeqs = [...sub.batchBySeq.keys()].filter(s => s > 0);
    let base = batchSeqs.length > 0 ? Math.min(...batchSeqs) - 1 : sub.maxLastSeq;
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
