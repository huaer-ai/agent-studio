// Declarative Playbook extension validators (roles/stages/loops/isolation) & JSON Bundle Import/Export (Q15, Q16).
// Pure Node, zero DSH dependency (N1). Strictly zero-eval and subtractive-privilege only.
import { StudioError, fields, now, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { stripUnsafeText } from '../forge/forge-sanitize.mjs';

export const PLAYBOOK_BUNDLE_FORMAT = 'agent-studio-playbook-bundle/v1';
export const ParallelIsolation = Object.freeze({ shared: 'shared', worktree: 'worktree' });
export const ParallelMergeStrategy = Object.freeze({ none: 'none', diffSummary: 'diff_summary', cherryPick: 'cherry_pick' });

const VALID_ISOLATION = new Set(Object.values(ParallelIsolation));
const VALID_MERGE = new Set(Object.values(ParallelMergeStrategy));
const ARTIFACT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOOL_OR_MCP_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_OUTPUT_KEYS = 8;
const MAX_ALLOWED_TOOLS = 32;
const MAX_ALLOWED_MCP = 16;
const MAX_REVISION_ROUNDS = 5;
const MAX_BUNDLE_PLAYBOOKS = 32;

function normalizeStringAllowlist(raw, label, maxItems) {
  if (raw === undefined) return undefined;
  requireThat(Array.isArray(raw), 'playbook-invalid', `${label} must be an array`);
  requireThat(raw.length <= maxItems, 'playbook-invalid', `${label} supports at most ${maxItems} entries`);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = stripUnsafeText(text(item, label, 64)).trim();
    requireThat(TOOL_OR_MCP_RE.test(clean) && !FORBIDDEN_KEYS.has(clean.toLowerCase()), 'playbook-invalid', `${label} contains invalid entry "${clean}"`);
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

/** Validate optional subtractive tool/MCP restrictions on a Playbook role (Q15/Q16). */
export function validateRoleRestrictions(roleId, rSpec) {
  const allowedTools = normalizeStringAllowlist(rSpec.allowed_tools, `roles.${roleId}.allowed_tools`, MAX_ALLOWED_TOOLS);
  const allowedMcp = normalizeStringAllowlist(rSpec.allowed_mcp, `roles.${roleId}.allowed_mcp`, MAX_ALLOWED_MCP);
  return {
    ...(allowedTools !== undefined ? { allowed_tools: allowedTools } : {}),
    ...(allowedMcp !== undefined ? { allowed_mcp: allowedMcp } : {}),
  };
}

/** Validate optional Stage outputs, bounded revision loop-back, and parallel worktree isolation (Q15). */
export function validateStageExtensions(sid, kind, s, { stageKinds, priorStagesById }) {
  let outputs;
  if (s.outputs !== undefined) {
    requireThat(Array.isArray(s.outputs) && s.outputs.length <= MAX_OUTPUT_KEYS, 'playbook-invalid', `stage "${sid}" outputs must be an array of <= ${MAX_OUTPUT_KEYS} keys`);
    const seen = new Set();
    outputs = s.outputs.map(k => {
      const clean = text(k, `stage.${sid}.outputs`, 64);
      requireThat(ARTIFACT_KEY_RE.test(clean) && !FORBIDDEN_KEYS.has(clean.toLowerCase()) && !clean.startsWith('_'), 'playbook-invalid', `stage "${sid}" has invalid output key "${clean}"`);
      requireThat(!seen.has(clean), 'playbook-invalid', `stage "${sid}" has duplicate output key "${clean}"`);
      seen.add(clean);
      return clean;
    });
  }

  let onRejectStage;
  let maxRevisionRounds = 0;
  if (s.on_reject_stage !== undefined && s.on_reject_stage !== null && s.on_reject_stage !== '') {
    requireThat(kind === stageKinds.verifyRo || kind === stageKinds.agent, 'playbook-invalid', `stage "${sid}" kind "${kind}" cannot define on_reject_stage`);
    const target = text(s.on_reject_stage, `stage.${sid}.on_reject_stage`, 64);
    const prior = priorStagesById.get(target);
    requireThat(Boolean(prior), 'playbook-invalid', `stage "${sid}" on_reject_stage "${target}" must reference an earlier stage`);
    requireThat(prior.kind === stageKinds.agent || prior.kind === stageKinds.parallel, 'playbook-invalid', `stage "${sid}" on_reject_stage "${target}" must target an agent or parallel stage`);
    onRejectStage = target;
    const rawRounds = s.max_revision_rounds !== undefined ? Number(s.max_revision_rounds) : 2;
    requireThat(Number.isFinite(rawRounds) && rawRounds >= 1 && rawRounds <= MAX_REVISION_ROUNDS, 'playbook-invalid', `stage "${sid}" max_revision_rounds must be 1..${MAX_REVISION_ROUNDS}`);
    maxRevisionRounds = Math.round(rawRounds);
  } else if (s.max_revision_rounds !== undefined) {
    const rawRounds = Number(s.max_revision_rounds);
    requireThat(Number.isFinite(rawRounds) && rawRounds >= 0 && rawRounds <= MAX_REVISION_ROUNDS, 'playbook-invalid', `stage "${sid}" max_revision_rounds must be 0..${MAX_REVISION_ROUNDS}`);
    maxRevisionRounds = Math.round(rawRounds);
  }

  let isolation;
  let mergeStrategy;
  if (kind === stageKinds.parallel) {
    if (s.isolation !== undefined) {
      isolation = text(s.isolation, `stage.${sid}.isolation`, 32);
      requireThat(VALID_ISOLATION.has(isolation), 'playbook-invalid', `stage "${sid}" isolation must be shared or worktree`);
    } else {
      isolation = ParallelIsolation.shared;
    }
    if (s.merge_strategy !== undefined) {
      mergeStrategy = text(s.merge_strategy, `stage.${sid}.merge_strategy`, 32);
      requireThat(VALID_MERGE.has(mergeStrategy), 'playbook-invalid', `stage "${sid}" merge_strategy must be none, diff_summary, or cherry_pick`);
    } else {
      mergeStrategy = isolation === ParallelIsolation.worktree ? ParallelMergeStrategy.diffSummary : ParallelMergeStrategy.none;
    }
  }

  return {
    ...(outputs !== undefined ? { outputs } : {}),
    ...(onRejectStage ? { on_reject_stage: onRejectStage, max_revision_rounds: maxRevisionRounds } : {}),
    ...(isolation ? { isolation, merge_strategy: mergeStrategy } : {}),
  };
}

/** Intersect optional role `allowed_mcp` against Profile-declared MCP servers (subtractive-only). */
export function assertRoleMcpIntersection(playbook, profileMcpNames = null) {
  if (!Array.isArray(profileMcpNames)) return;
  const allowedSet = new Set(profileMcpNames.map(n => String(n ?? '').trim()).filter(Boolean));
  for (const [roleId, role] of Object.entries(playbook.roles ?? {})) {
    if (!Array.isArray(role.allowed_mcp) || role.allowed_mcp.length === 0) continue;
    for (const srv of role.allowed_mcp) {
      if (!allowedSet.has(srv)) {
        throw new StudioError('playbook-privilege-escalation', `role "${roleId}" requests MCP server "${srv}" not declared in Profile`);
      }
    }
  }
}

/** Export one or all Playbooks as a portable, zero-eval JSON bundle. */
export function exportPlaybookBundle(registry, principal, { playbook_id = null, include_builtin = false } = {}) {
  const list = playbook_id
    ? [registry.get(principal, playbook_id)]
    : registry.list(principal).filter(pb => include_builtin || !pb.builtin);
  return {
    format: PLAYBOOK_BUNDLE_FORMAT,
    exported_at: now(),
    playbooks: list.map(pb => {
      const copy = { ...pb };
      delete copy.created_at;
      delete copy.updated_at;
      delete copy.builtin;
      return copy;
    }),
  };
}

/** Import a portable JSON Playbook bundle (or single Playbook object) with dry-run preview & zero-eval validation. */
export function importPlaybookBundle(registry, principal, rawBundle, {
  validateSpec, defaultPlaybookId, overwrite = false, dry_run = false,
} = {}) {
  requireThat(rawBundle && typeof rawBundle === 'object' && !Array.isArray(rawBundle), 'playbook-invalid', 'bundle must be a JSON object');
  let rawItems;
  if (Array.isArray(rawBundle.playbooks)) {
    fields(rawBundle, ['format', 'exported_at', 'playbooks'], ['playbooks']);
    if (rawBundle.format !== undefined) {
      requireThat(rawBundle.format === PLAYBOOK_BUNDLE_FORMAT, 'playbook-invalid', `unsupported bundle format: ${rawBundle.format}`);
    }
    rawItems = rawBundle.playbooks;
  } else {
    rawItems = [rawBundle];
  }
  requireThat(rawItems.length >= 1 && rawItems.length <= MAX_BUNDLE_PLAYBOOKS, 'playbook-invalid', `bundle must contain 1..${MAX_BUNDLE_PLAYBOOKS} playbooks`);

  const isBundleArray = Array.isArray(rawBundle.playbooks);
  const existingIds = new Set(registry.list(principal).map(p => p.playbook_id));
  const validated = [];
  const seenInBundle = new Set();
  for (const item of rawItems) {
    const spec = validateSpec(item);
    if (spec.playbook_id === defaultPlaybookId) {
      if (isBundleArray && !overwrite) {
        if (!seenInBundle.has(spec.playbook_id)) {
          seenInBundle.add(spec.playbook_id);
          validated.push({ spec, action: 'skip', builtin: true });
        }
        continue;
      }
      requireThat(false, 'playbook-builtin-immutable', `bundle cannot overwrite built-in "${defaultPlaybookId}"`);
    }
    requireThat(!seenInBundle.has(spec.playbook_id), 'playbook-invalid', `duplicate playbook_id "${spec.playbook_id}" in bundle`);
    seenInBundle.add(spec.playbook_id);
    const exists = existingIds.has(spec.playbook_id);
    validated.push({ spec, action: exists ? (overwrite ? 'update' : 'skip') : 'create' });
  }

  if (dry_run) {
    return {
      dry_run: true,
      total: validated.length,
      items: validated.map(v => ({ playbook_id: v.spec.playbook_id, name: v.spec.name, stages: v.spec.stages.length, action: v.action })),
    };
  }

  const imported = [];
  const skipped = [];
  for (const { spec, action } of validated) {
    if (action === 'skip') { skipped.push(spec.playbook_id); continue; }
    imported.push(registry.register(principal, spec));
  }
  return { dry_run: false, imported, skipped, count: imported.length };
}
