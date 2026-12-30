// Layer 2 Structured Artifact Blackboard, Review Verdict Parser & Bounded Revision Loop-Back (Q15, Q16, I1/I17).
// Pure Node, zero DSH dependency (N1). Never executes arbitrary expressions or persists plaintext secrets.
import { now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { containsForgeSecret, redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARTIFACT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_ARTIFACT_VALUE_CHARS = 8192;
const MAX_BLACKBOARD_BYTES = 32_768;

function sanitizeArtifactValue(val) {
  const raw = typeof val === 'string' ? val : JSON.stringify(val);
  const cleaned = stripUnsafeText(String(raw ?? '')).trim();
  if (!cleaned) return '';
  const safe = containsForgeSecret(cleaned) ? redactForgeSecrets(cleaned) : cleaned;
  return safe.length > MAX_ARTIFACT_VALUE_CHARS ? `${safe.slice(0, MAX_ARTIFACT_VALUE_CHARS)}… [truncated]` : safe;
}

function parseJsonTag(rawText, tagName) {
  const re = new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*</${tagName}>`, 'gi');
  let last = null;
  let m;
  while ((m = re.exec(rawText)) !== null) last = m[1];
  if (!last) return null;
  try {
    const parsed = JSON.parse(last.trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract declared stage output artifacts from `<workflow_artifacts>{...}</workflow_artifacts>` JSON blocks
 * (or auto-bind summary when exactly 1 output key is declared and no structured tag was emitted).
 */
export function extractStageArtifacts(rawSummary, declaredOutputs = []) {
  if (!Array.isArray(declaredOutputs) || declaredOutputs.length === 0) return {};
  const text = String(rawSummary ?? '');
  const allowed = new Set(declaredOutputs.filter(k => ARTIFACT_KEY_RE.test(k) && !FORBIDDEN_KEYS.has(k) && !k.startsWith('_')));
  if (allowed.size === 0) return {};

  const parsed = parseJsonTag(text, 'workflow_artifacts');
  const out = {};
  if (parsed) {
    for (const key of allowed) {
      if (!Object.hasOwn(parsed, key)) continue;
      const clean = sanitizeArtifactValue(parsed[key]);
      if (clean) out[key] = clean;
    }
    return out;
  }
  if (allowed.size === 1) {
    const onlyKey = [...allowed][0];
    const clean = sanitizeArtifactValue(text);
    if (clean) out[onlyKey] = clean;
  }
  return out;
}

/** Merge new sanitized artifact entries into existing blackboard while enforcing total byte budget. */
export function mergeBlackboardArtifacts(existing, updates) {
  const next = { ...(existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}) };
  if (!updates || typeof updates !== 'object') return next;
  for (const [k, v] of Object.entries(updates)) {
    if (!Object.hasOwn(updates, k) || FORBIDDEN_KEYS.has(k)) continue;
    if (k.startsWith('_')) { next[k] = v; continue; }
    if (!ARTIFACT_KEY_RE.test(k)) continue;
    const clean = sanitizeArtifactValue(v);
    if (!clean) continue;
    const candidate = { ...next, [k]: clean };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_BLACKBOARD_BYTES) {
      next[k] = clean;
    }
  }
  return next;
}

/**
 * Parse an optional `<review_verdict>{"verdict":"approve|request_changes","summary":"...","issues":[...]}</review_verdict>`
 * emitted by an agent review stage to drive declarative cross-stage revision loops.
 */
export function parseReviewVerdict(rawSummary) {
  const parsed = parseJsonTag(String(rawSummary ?? ''), 'review_verdict');
  if (!parsed) return null;
  const rawVerdict = String(parsed.verdict ?? '').trim().toLowerCase();
  if (rawVerdict !== 'approve' && rawVerdict !== 'request_changes' && rawVerdict !== 'pass' && rawVerdict !== 'fail') {
    return null;
  }
  const rejected = rawVerdict === 'request_changes' || rawVerdict === 'fail';
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.slice(0, 12).map(it => sanitizeArtifactValue(typeof it === 'string' ? it : JSON.stringify(it))).filter(Boolean)
    : [];
  const summary = sanitizeArtifactValue(parsed.summary ?? '');
  return { rejected, verdict: rejected ? 'request_changes' : 'pass', summary, issues };
}

/** Build structured role contract prefix (prompt_prefix + subtractive tool/MCP guardrails + revision feedback). */
export function buildRolePrompt(role, renderedPrompt, { revisionFeedback = null, revisionRound = 0, maxRevisionRounds = 0, declaredOutputs = [] } = {}) {
  const parts = [];
  if (role?.prompt_prefix) parts.push(role.prompt_prefix);
  if (role?.read_only === true) {
    parts.push('[Role Read-Only]: Do not modify files, apply patches, or execute mutating shell commands.');
  }
  if (Array.isArray(role?.allowed_tools) && role.allowed_tools.length > 0) {
    parts.push(`[Role Tool Allowlist (subtractive)]: Limit tool usage strictly to: ${role.allowed_tools.join(', ')}.`);
  }
  if (Array.isArray(role?.allowed_mcp) && role.allowed_mcp.length > 0) {
    parts.push(`[Role MCP Allowlist (subtractive)]: Limit MCP servers strictly to: ${role.allowed_mcp.join(', ')}.`);
  }
  if (revisionFeedback) {
    const hdr = maxRevisionRounds > 0
      ? `[Revision Round ${revisionRound}/${maxRevisionRounds} — Address Prior Review Findings]`
      : '[Revision Feedback — Address Prior Review Findings]';
    parts.push(`${hdr}\n${revisionFeedback}`);
  }
  parts.push(renderedPrompt);
  if (Array.isArray(declaredOutputs) && declaredOutputs.length > 0) {
    parts.push(`[Required Blackboard Outputs]: At the end of your response, emit a <workflow_artifacts>{"${declaredOutputs[0]}":"..."}</workflow_artifacts> JSON block containing keys: ${declaredOutputs.join(', ')}.`);
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * Reset target stage (`on_reject_stage`) and all intermediate stages through `currentStageRow` back to `pending`
 * while keeping `attempt` monotonic so deterministic `op_id` never collides with prior rounds.
 */
export function applyRevisionLoopback(store, workflowRunId, { stages, targetStageId, currentStageRow, artifacts, feedback, nextRound, maxRounds }) {
  const targetRow = stages.find(s => s.stage_id === targetStageId);
  if (!targetRow || targetRow.stage_index >= currentStageRow.stage_index) return null;
  const ts = now();
  const revCounts = { ...(artifacts._revisions && typeof artifacts._revisions === 'object' ? artifacts._revisions : {}), [currentStageRow.stage_id]: nextRound };
  const feedbackMap = { ...(artifacts._feedback && typeof artifacts._feedback === 'object' ? artifacts._feedback : {}), [targetStageId]: { round: nextRound, max_rounds: maxRounds, from_stage: currentStageRow.stage_id, detail: sanitizeArtifactValue(feedback) } };
  const nextArtifacts = mergeBlackboardArtifacts(artifacts, {
    _revisions: revCounts,
    _feedback: feedbackMap,
    [`${currentStageRow.stage_id}_feedback`]: feedback,
  });

  const resetSlice = () => {
    store.db.prepare(
      "UPDATE studio_workflow_runs SET artifacts_json=?, current_stage_id=?, updated_at=? WHERE workflow_run_id=? AND workflow_status='running'",
    ).run(JSON.stringify(nextArtifacts), targetStageId, ts, workflowRunId);
    store.db.prepare(`
      UPDATE studio_workflow_stages
         SET stage_status='pending', remote_run_id=NULL, deterministic_op_id=NULL,
             task_state_json='{}', verdict=NULL, error_message=NULL, finished_at=NULL, updated_at=?
       WHERE workflow_run_id=? AND stage_index >= ? AND stage_index <= ?
    `).run(ts, workflowRunId, targetRow.stage_index, currentStageRow.stage_index);
  };
  if (typeof store.transaction === 'function') store.transaction(resetSlice);
  else resetSlice();
  return nextArtifacts;
}
