// Pure-Node Layer 1 helpers: safe preference/decision draft extraction, memory deduplication/compaction & stalled-work radar (Q14, Q16, I17).
import { createHash } from 'node:crypto';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';

const DRAFT_RULES = [
  { category: 'preference', re: /(?:^|[\n。！？!?;；])\s*(?:记住|请记住|以后统一|以后都|偏好|我喜欢|默认使用|remember(?:\s+that)?|prefer|always\s+use|my\s+preference\s+is)\s*[:：]?\s*([^\n。！？!?;；]{6,220})/gi },
  { category: 'decision', re: /(?:^|[\n。！？!?;；])\s*(?:决定|确定方案|约定|拍板|decision|we\s+decided(?:\s+to)?|architecture\s+decision)\s*[:：]?\s*([^\n。！？!?;；]{6,220})/gi },
  { category: 'workflow_note', re: /(?:^|[\n。！？!?;；])\s*(?:流程约定|发布前必须|合并前必须|每次部署|workflow\s+rule|release\s+checklist)\s*[:：]?\s*([^\n。！？!?;；]{6,220})/gi },
];

function deriveDraftKey(category, valueText) {
  const prefix = category === 'decision' ? 'dec' : (category === 'workflow_note' ? 'wf' : 'pref');
  const slug = String(valueText)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  const hash = createHash('sha256').update(`${category}:${valueText.toLowerCase()}`).digest('hex').slice(0, 6);
  return `${prefix}_${slug || 'note'}_${hash}`.slice(0, 64);
}

/**
 * Deterministically extract high-signal candidate personal preferences, decisions, and workflow notes
 * from human conversation text into UNCONFIRMED drafts (never auto-confirms, skips plaintext secrets).
 */
export function extractMemoryDrafts(rawText, { containsSecretFn = () => false, maxDrafts = 6 } = {}) {
  const src = stripUnsafeText(String(rawText ?? '')).slice(0, 16_000);
  if (!src.trim()) return [];
  const cap = Math.max(1, Math.min(12, Math.round(Number(maxDrafts) || 6)));
  const seenVal = new Set();
  const out = [];
  for (const rule of DRAFT_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(src)) !== null) {
      const val = stripUnsafeText(String(m[1] ?? '')).replace(/\s+/g, ' ').trim();
      if (val.length < 6 || containsSecretFn(val)) continue;
      const norm = val.toLowerCase();
      if (seenVal.has(norm)) continue;
      seenVal.add(norm);
      const safeVal = redactForgeSecrets(val);
      out.push({ category: rule.category, key: deriveDraftKey(rule.category, safeVal), value: safeVal });
      if (out.length >= cap) return out;
    }
  }
  return out;
}

function normVal(v) {
  return String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function entryRank(e) {
  const confirmedScore = e.confirmed ? 4 : 0;
  const ownerScore = String(e.source_actor ?? '').toLowerCase() === 'owner' ? 2 : 0;
  const ts = Date.parse(e.updated_at || e.created_at || '') || 0;
  return { primary: confirmedScore + ownerScore, ts };
}

function compareKeepFirst(a, b) {
  const ra = entryRank(a);
  const rb = entryRank(b);
  if (rb.primary !== ra.primary) return rb.primary - ra.primary;
  return rb.ts - ra.ts;
}

/**
 * Identify duplicate or superseded active memory entries within the same `(scope, project_id)` bucket.
 * Always keeps the highest-authority (confirmed > owner > newest) entry and proposes archiving redundant copies.
 */
export function planMemoryCompaction(entries = []) {
  const active = (Array.isArray(entries) ? entries : []).filter(e => e && !e.archived);
  const sorted = [...active].sort(compareKeepFirst);
  const seenByKey = new Map();
  const seenByValue = new Map();
  const archiveCandidates = [];

  for (const e of sorted) {
    const bucket = `${e.scope}:${e.project_id ?? ''}`;
    const kSig = `${bucket}:k:${normVal(e.key)}`;
    const vSig = `${bucket}:v:${normVal(e.value)}`;
    const keyHit = seenByKey.get(kSig);
    if (keyHit) {
      archiveCandidates.push({ memory_id: e.memory_id, key: e.key, reason: 'duplicate_key', superseded_by: keyHit.memory_id });
      continue;
    }
    const valHit = seenByValue.get(vSig);
    if (valHit) {
      archiveCandidates.push({ memory_id: e.memory_id, key: e.key, reason: 'duplicate_value', superseded_by: valHit.memory_id });
      continue;
    }
    seenByKey.set(kSig, e);
    seenByValue.set(vSig, e);
  }
  return {
    total_active: active.length,
    keep_count: active.length - archiveCandidates.length,
    archive_candidates: archiveCandidates,
  };
}

/** Sanitize and rank cross-day stalled work items (workflows, checkpoints, PRs, runs) for Morning Digest (I17). */
export function compactStalledWorkItems(rawItems, sanitizeLine) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const clean = (s, n) => (typeof sanitizeLine === 'function' ? sanitizeLine(s, n) : stripUnsafeText(String(s ?? '')).slice(0, n));
  return rawItems
    .filter(it => it && typeof it === 'object')
    .map(it => ({
      kind: clean(it.kind || 'workflow', 32),
      ref_id: clean(it.ref_id || '', 128),
      project_id: it.project_id ? clean(it.project_id, 128) : null,
      environment_id: it.environment_id ? clean(it.environment_id, 128) : null,
      age_hours: Math.max(0, Math.round((Number(it.age_hours) || 0) * 10) / 10),
      severity: it.severity === 'urgent' ? 'urgent' : 'action',
      title: clean(it.title || it.ref_id || 'Stalled task', 100),
      suggested_action: clean(it.suggested_action || 'Inspect and resume or cancel.', 140),
    }))
    .sort((a, b) => (a.severity === b.severity ? b.age_hours - a.age_hours : (a.severity === 'urgent' ? -1 : 1)))
    .slice(0, 10);
}
