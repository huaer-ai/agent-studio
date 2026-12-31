// Business Layer 2 Declarative Playbook Contract, Zero-Eval Validator, Subtractive Privilege Intersection,
// SQLite Registry (`studio_playbooks`) & Single Out-of-the-Box Default General Playbook (Q15, Q16).
// Pure Node, zero DSH dependency (N1). Never loads or executes third-party JS/code in control plane.
import { StudioError, fields, now, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { stripUnsafeText } from '../sanitize.mjs';
import {
  PLAYBOOK_BUNDLE_FORMAT, ParallelIsolation, ParallelMergeStrategy, assertRoleMcpIntersection,
  exportPlaybookBundle, importPlaybookBundle, validateRoleRestrictions, validateStageExtensions,
} from './playbook-bundle.mjs';

export { PLAYBOOK_BUNDLE_FORMAT, ParallelIsolation, ParallelMergeStrategy };

import { ASSISTANT_DDL, DEFAULT_PLAYBOOK_ID, PLAYBOOK_SCHEMA_VERSION, StageFailurePolicy, StageKind } from '../schema.mjs';
export { DEFAULT_PLAYBOOK_ID, PLAYBOOK_SCHEMA_VERSION, StageFailurePolicy, StageKind };

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HARNESS_RE = /^harness:[a-z0-9][a-z0-9_-]{0,63}$/;
const BUILTIN_REMOTE_BACKENDS = new Set(['claude-code', 'codex', 'opencode', 'agy']);
const VALID_STAGE_KINDS = new Set(Object.values(StageKind));
const VALID_FAIL_POLICIES = new Set(Object.values(StageFailurePolicy));
const MAX_STAGES = 16;
const MAX_ROLES = 16;
const MAX_PARALLEL_TASKS = 8;

// Forbidden executable / privilege-escalation / prototype-pollution keys anywhere in a Playbook object (zero-eval Q15).
const FORBIDDEN_EVAL_KEYS = new Set([
  'eval', 'script', 'scripts', 'code', 'js', 'javascript', 'handler', 'hook', 'hooks',
  'command', 'commands', 'shell', 'exec', 'spawn', 'module', 'import', 'require',
  'plugin', 'plugins', 'function', 'fn', 'env_override', 'egress_add', 'secrets', 'secret_values',
  '__proto__', 'constructor', 'prototype',
]);

// Safe whitelisted interpolation placeholders only (no arbitrary JS expressions or prototype keys).
const SAFE_PLACEHOLDER_RE = /^\{\{\s*(goal|project_name|input\.[a-z0-9_-]{1,64}|stage\.[a-z0-9_-]{1,64}\.(?:summary|output|verdict)|artifact\.[a-z0-9_-]{1,64})\s*\}\}$/;
const PROTO_SEGMENT_RE = /\b(?:__proto__|constructor|prototype)\b/i;
const ANY_TEMPLATE_RE = /\{\{[\s\S]*?\}\}/g;

export const DEFAULT_GENERAL_PLAYBOOK = Object.freeze({
  schema_version: PLAYBOOK_SCHEMA_VERSION,
  playbook_id: DEFAULT_PLAYBOOK_ID,
  name: 'Default General Engineering Workflow',
  description: 'Out-of-the-box general orchestration: implement in isolated sandbox -> mechanical :ro Verifier -> overnight-safe human sign-off gate.',
  builtin: true,
  roles: Object.freeze({
    builder: Object.freeze({
      backend: 'claude-code',
      prompt_prefix: 'Implement the requested change cleanly with focused tests inside the isolated workspace.',
      read_only: false,
    }),
    verifier: Object.freeze({
      backend: 'codex',
      prompt_prefix: 'Verify diffs, run tests, and emit a strict <verifier_verdict> JSON block in :ro mode.',
      read_only: true,
    }),
  }),
  stages: Object.freeze([
    Object.freeze({
      id: 'implement',
      name: 'Implement Change',
      kind: StageKind.agent,
      role: 'builder',
      prompt_template: 'Goal:\n{{goal}}\n\nDeliver minimal, well-tested changes and summarize files touched.',
      on_failure: StageFailurePolicy.retryStage,
      max_retries: 1,
      timeout_sec: 1800,
      depends_on: Object.freeze([]),
    }),
    Object.freeze({
      id: 'verify',
      name: 'Read-Only Verification',
      kind: StageKind.verifyRo,
      role: 'verifier',
      prompt_template: 'Independently verify the implementation for:\n{{goal}}\n\nBuilder summary:\n{{stage.implement.summary}}',
      on_failure: StageFailurePolicy.parkHuman,
      max_retries: 0,
      timeout_sec: 900,
      depends_on: Object.freeze(['implement']),
    }),
    Object.freeze({
      id: 'human_signoff',
      name: 'Human Sign-Off Gate',
      kind: StageKind.humanGate,
      prompt_template: 'Review verified outcome before integration.\nVerifier verdict: {{stage.verify.verdict}}\nSummary: {{stage.verify.summary}}',
      on_failure: StageFailurePolicy.parkHuman,
      max_retries: 0,
      timeout_sec: 3600,
      depends_on: Object.freeze(['verify']),
    }),
  ]),
  constraints: Object.freeze({
    max_budget_usd: 10,
    allowed_backends: Object.freeze(['claude-code', 'codex', 'opencode', 'agy']),
    allowed_host_tags: Object.freeze([]),
    require_ro_verifier: true,
    allow_auto_push: false,
  }),
});

function assertNoForbiddenEvalKeys(node, path = '$', depth = 0) {
  requireThat(depth <= 12, 'playbook-invalid', `playbook nesting too deep at ${path}`);
  if (node === null || node === undefined) return;
  if (typeof node === 'function') {
    throw new StudioError('playbook-eval-forbidden', `executable function forbidden at ${path} (Q15)`);
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) assertNoForbiddenEvalKeys(node[i], `${path}[${i}]`, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) {
      if (FORBIDDEN_EVAL_KEYS.has(k.toLowerCase())) {
        throw new StudioError('playbook-eval-forbidden', `declarative Playbook forbids executable/escalation key "${k}" at ${path} (Q15)`);
      }
      assertNoForbiddenEvalKeys(node[k], `${path}.${k}`, depth + 1);
    }
  }
}

function assertValidRemoteBackend(backend, label) {
  const b = text(backend, label, 80);
  if (b === 'dsh') {
    throw new StudioError('playbook-invalid-backend', `${label} cannot use central "dsh" backend; use remote/sandbox backends or harness:<id>`);
  }
  if (!BUILTIN_REMOTE_BACKENDS.has(b) && !HARNESS_RE.test(b)) {
    throw new StudioError('playbook-invalid-backend', `${label} has unsupported backend "${b}"`);
  }
  return b;
}

function validateTemplateString(raw, label, declaredStageIds) {
  requireThat(typeof raw === 'string' && raw.length <= 8000, 'playbook-invalid-template', `${label} must be a string <= 8000 chars`);
  const cleaned = stripUnsafeText(raw);
  const matches = cleaned.match(ANY_TEMPLATE_RE) ?? [];
  for (const token of matches) {
    if (!SAFE_PLACEHOLDER_RE.test(token) || PROTO_SEGMENT_RE.test(token)) {
      throw new StudioError('playbook-invalid-template', `${label} contains disallowed template expression "${token.slice(0, 60)}" (zero-eval Q15)`);
    }
    const stageRef = token.match(/stage\.([a-z0-9_-]+)\./);
    if (stageRef && !declaredStageIds.has(stageRef[1])) {
      throw new StudioError('playbook-invalid-template', `${label} references undeclared stage "${stageRef[1]}"`);
    }
  }
  return cleaned;
}

/** Validate and normalize a pure declarative, zero-eval PlaybookSpec (Q15). */
export function validatePlaybookSpec(raw) {
  requireThat(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'playbook-invalid', 'playbook must be a plain object');
  assertNoForbiddenEvalKeys(raw);
  fields(raw, ['schema_version', 'playbook_id', 'name', 'description', 'roles', 'stages', 'constraints', 'builtin'], ['playbook_id', 'name', 'stages']);

  const schemaVersion = raw.schema_version ?? PLAYBOOK_SCHEMA_VERSION;
  requireThat(schemaVersion === PLAYBOOK_SCHEMA_VERSION, 'playbook-invalid', `unsupported schema_version: ${schemaVersion}`);
  const playbookId = text(raw.playbook_id, 'playbook_id', 64);
  requireThat(SLUG_RE.test(playbookId), 'playbook-invalid', 'playbook_id must match ^[a-z0-9][a-z0-9_-]{1,63}$');
  const name = stripUnsafeText(text(raw.name, 'name', 120)).trim();
  const description = raw.description !== undefined ? stripUnsafeText(String(raw.description ?? '')).trim().slice(0, 1000) : '';

  const roles = {};
  const rawRoles = raw.roles ?? {};
  requireThat(rawRoles !== null && typeof rawRoles === 'object' && !Array.isArray(rawRoles), 'playbook-invalid', 'roles must be an object');
  const roleEntries = Object.entries(rawRoles);
  requireThat(roleEntries.length <= MAX_ROLES, 'playbook-invalid', `at most ${MAX_ROLES} roles allowed`);
  for (const [roleId, rSpec] of roleEntries) {
    requireThat(SLUG_RE.test(roleId), 'playbook-invalid', `invalid role id "${roleId}"`);
    requireThat(rSpec && typeof rSpec === 'object' && !Array.isArray(rSpec), 'playbook-invalid', `role "${roleId}" must be an object`);
    fields(rSpec, ['backend', 'model', 'prompt_prefix', 'read_only', 'allowed_tools', 'allowed_mcp'], ['backend']);
    roles[roleId] = {
      backend: assertValidRemoteBackend(rSpec.backend, `roles.${roleId}.backend`),
      ...(rSpec.model ? { model: text(rSpec.model, `roles.${roleId}.model`, 160) } : {}),
      prompt_prefix: rSpec.prompt_prefix ? stripUnsafeText(String(rSpec.prompt_prefix)).trim().slice(0, 2000) : '',
      read_only: Boolean(rSpec.read_only),
      ...validateRoleRestrictions(roleId, rSpec),
    };
  }

  requireThat(Array.isArray(raw.stages) && raw.stages.length >= 1 && raw.stages.length <= MAX_STAGES, 'playbook-invalid', `stages must have 1..${MAX_STAGES} items`);
  const seenStages = new Set();
  const priorStagesById = new Map();
  const stages = [];
  for (const s of raw.stages) {
    requireThat(s && typeof s === 'object' && !Array.isArray(s), 'playbook-invalid', 'each stage must be an object');
    fields(s, ['id', 'name', 'kind', 'role', 'tasks', 'prompt_template', 'on_failure', 'max_retries', 'timeout_sec', 'depends_on', 'outputs', 'on_reject_stage', 'max_revision_rounds', 'isolation', 'merge_strategy'], ['id', 'kind']);
    const sid = text(s.id, 'stage.id', 64);
    requireThat(SLUG_RE.test(sid) && !seenStages.has(sid), 'playbook-invalid', `invalid or duplicate stage id "${sid}"`);
    const kind = text(s.kind, 'stage.kind', 32);
    requireThat(VALID_STAGE_KINDS.has(kind), 'playbook-invalid', `stage "${sid}" has invalid kind "${kind}"`);
    const deps = Array.isArray(s.depends_on) ? s.depends_on.map(d => text(d, 'depends_on', 64)) : [];
    for (const d of deps) {
      requireThat(seenStages.has(d), 'playbook-invalid', `stage "${sid}" depends_on "${d}" which must appear earlier (acyclic DAG)`);
    }
    let role = null;
    if (kind === StageKind.agent || kind === StageKind.verifyRo) {
      role = text(s.role, `stage.${sid}.role`, 64);
      requireThat(Object.hasOwn(roles, role), 'playbook-invalid', `stage "${sid}" references undeclared role "${role}"`);
      if (kind === StageKind.verifyRo && !BUILTIN_REMOTE_BACKENDS.has(roles[role].backend)) {
        throw new StudioError('playbook-invalid-backend', `verify_ro stage "${sid}" requires a built-in backend (claude-code/codex/opencode/agy), got "${roles[role].backend}"`);
      }
    }
    let tasks = [];
    if (kind === StageKind.parallel) {
      requireThat(Array.isArray(s.tasks) && s.tasks.length >= 1 && s.tasks.length <= MAX_PARALLEL_TASKS, 'playbook-invalid', `parallel stage "${sid}" requires 1..${MAX_PARALLEL_TASKS} tasks`);
      const seenTask = new Set();
      tasks = s.tasks.map(tk => {
        requireThat(tk && typeof tk === 'object' && !Array.isArray(tk), 'playbook-invalid', 'parallel task must be an object');
        fields(tk, ['id', 'role', 'prompt_template'], ['id', 'role', 'prompt_template']);
        const tid = text(tk.id, 'task.id', 64);
        requireThat(SLUG_RE.test(tid) && !seenTask.has(tid), 'playbook-invalid', `duplicate/invalid task id "${tid}"`);
        seenTask.add(tid);
        const tRole = text(tk.role, 'task.role', 64);
        requireThat(Object.hasOwn(roles, tRole), 'playbook-invalid', `task "${tid}" references undeclared role "${tRole}"`);
        return { id: tid, role: tRole, prompt_template: validateTemplateString(tk.prompt_template, `stage.${sid}.tasks.${tid}`, seenStages) };
      });
    }
    const promptTemplate = s.prompt_template !== undefined
      ? validateTemplateString(s.prompt_template, `stage.${sid}.prompt_template`, seenStages)
      : (kind === StageKind.humanGate ? 'Human review checkpoint for {{goal}}' : '{{goal}}');
    const onFailure = s.on_failure ? text(s.on_failure, 'on_failure', 32) : StageFailurePolicy.fail;
    requireThat(VALID_FAIL_POLICIES.has(onFailure), 'playbook-invalid', `invalid on_failure "${onFailure}"`);
    const maxRetries = s.max_retries !== undefined ? Math.max(0, Math.min(3, Math.round(Number(s.max_retries) || 0))) : 0;
    const timeoutSec = s.timeout_sec !== undefined ? Math.max(30, Math.min(7200, Math.round(Number(s.timeout_sec) || 1800))) : 1800;
    const stageExt = validateStageExtensions(sid, kind, s, { stageKinds: StageKind, priorStagesById });

    const stageObj = {
      id: sid, name: s.name ? stripUnsafeText(text(s.name, 'stage.name', 120)).trim() : sid,
      kind, ...(role ? { role } : {}), ...(tasks.length > 0 ? { tasks } : {}),
      prompt_template: promptTemplate, on_failure: onFailure, max_retries: maxRetries, timeout_sec: timeoutSec, depends_on: deps,
      ...stageExt,
    };
    seenStages.add(sid);
    priorStagesById.set(sid, stageObj);
    stages.push(stageObj);
  }

  const rawC = raw.constraints ?? {};
  requireThat(rawC && typeof rawC === 'object' && !Array.isArray(rawC), 'playbook-invalid', 'constraints must be an object');
  fields(rawC, ['max_budget_usd', 'allowed_backends', 'allowed_host_tags', 'require_ro_verifier', 'allow_auto_push']);
  if (rawC.allow_auto_push === true) {
    throw new StudioError('playbook-privilege-escalation', 'Playbook cannot enable allow_auto_push (subtractive privilege Q15)');
  }
  if (rawC.allowed_backends !== undefined) {
    requireThat(Array.isArray(rawC.allowed_backends), 'playbook-invalid', 'constraints.allowed_backends must be an array');
  }
  if (rawC.allowed_host_tags !== undefined) {
    requireThat(Array.isArray(rawC.allowed_host_tags), 'playbook-invalid', 'constraints.allowed_host_tags must be an array');
  }
  const allowedBackends = Array.isArray(rawC.allowed_backends)
    ? [...new Set(rawC.allowed_backends.map(b => assertValidRemoteBackend(b, 'constraints.allowed_backends')))]
    : [...BUILTIN_REMOTE_BACKENDS];
  const allowedSet = new Set(allowedBackends);
  for (const [roleId, rSpec] of Object.entries(roles)) {
    if (!allowedSet.has(rSpec.backend)) {
      throw new StudioError('playbook-privilege-escalation', `role "${roleId}" backend "${rSpec.backend}" is not listed in constraints.allowed_backends`);
    }
  }
  const requireRoVerifier = Boolean(rawC.require_ro_verifier);
  if (requireRoVerifier) {
    const lastMutatingIdx = stages.reduce((acc, st, idx) => (st.kind === StageKind.agent || st.kind === StageKind.parallel ? idx : acc), -1);
    const hasVerifyAfter = stages.some((st, idx) => st.kind === StageKind.verifyRo && idx > lastMutatingIdx);
    requireThat(hasVerifyAfter, 'playbook-invalid', 'constraints.require_ro_verifier=true requires a verify_ro stage after all agent/parallel stages');
  }
  const allowedHostTags = Array.isArray(rawC.allowed_host_tags)
    ? [...new Set(rawC.allowed_host_tags.map(t => text(t, 'constraints.allowed_host_tags', 64)))]
    : [];
  const maxBudgetUsd = rawC.max_budget_usd !== undefined ? Number(rawC.max_budget_usd) : 0;
  requireThat(Number.isFinite(maxBudgetUsd) && maxBudgetUsd >= 0 && maxBudgetUsd <= 10_000, 'playbook-invalid', 'constraints.max_budget_usd must be 0..10000');

  return {
    schema_version: PLAYBOOK_SCHEMA_VERSION,
    playbook_id: playbookId,
    name,
    description,
    builtin: raw.builtin === true && playbookId === DEFAULT_PLAYBOOK_ID,
    roles,
    stages,
    constraints: {
      max_budget_usd: Math.round(maxBudgetUsd * 1e6) / 1e6,
      allowed_backends: allowedBackends,
      allowed_host_tags: allowedHostTags,
      require_ro_verifier: requireRoVerifier,
      allow_auto_push: false,
    },
  };
}

/**
 * Compute subtractive-privilege intersection between a Playbook and the owning Project / Profile policy (Q15/Q16).
 * Fails closed if the Playbook requests any backend, host tag, or playbook ID disallowed by the Project.
 */
export function intersectPlaybookWithPolicy(playbook, { project = null, profileBackends = null, profileMcpNames = null, isEphemeral = false } = {}) {
  if (project?.allowed_playbooks?.length > 0) {
    if (isEphemeral) {
      throw new StudioError(
        'playbook-not-allowed-for-project',
        `ephemeral playbook "${playbook.playbook_id}" is forbidden when project "${project.name}" restricts allowed_playbooks`,
      );
    }
    if (!project.allowed_playbooks.includes(playbook.playbook_id)) {
      throw new StudioError(
        'playbook-not-allowed-for-project',
        `playbook "${playbook.playbook_id}" is not in project "${project.name}" allowed_playbooks`,
      );
    }
  }
  assertRoleMcpIntersection(playbook, profileMcpNames);
  let allowedBackends = new Set(playbook.constraints?.allowed_backends ?? BUILTIN_REMOTE_BACKENDS);
  if (Array.isArray(profileBackends)) {
    const profSet = new Set(profileBackends.map(b => (b === 'claude' ? 'claude-code' : b)));
    allowedBackends = new Set([...allowedBackends].filter(b => profSet.has(b)));
  }
  for (const [roleId, role] of Object.entries(playbook.roles ?? {})) {
    if (!allowedBackends.has(role.backend)) {
      throw new StudioError(
        'playbook-privilege-escalation',
        `role "${roleId}" requests backend "${role.backend}" outside allowed backend intersection`,
      );
    }
  }
  const projectTags = project?.allowed_host_tags ?? [];
  const pbTags = playbook.constraints?.allowed_host_tags ?? [];
  const normTag = t => String(t ?? '').trim().toLowerCase();
  if (projectTags.length > 0 && pbTags.length > 0) {
    const projTagSet = new Set(projectTags.map(normTag));
    for (const t of pbTags) {
      if (!projTagSet.has(normTag(t))) {
        throw new StudioError(
          'playbook-privilege-escalation',
          `playbook requests host tag "${t}" outside project "${project.name}" allowed_host_tags`,
        );
      }
    }
  }
  const projTagLower = new Set(projectTags.map(normTag));
  const effectiveHostTags = projectTags.length > 0
    ? (pbTags.length > 0 ? pbTags.filter(t => projTagLower.has(normTag(t))) : [...projectTags])
    : [...pbTags];
  const caps = [playbook.constraints?.max_budget_usd, project?.budget?.hard_daily_usd]
    .filter(v => typeof v === 'number' && v > 0);
  return {
    allowed_backends: [...allowedBackends],
    allowed_host_tags: effectiveHostTags,
    effective_max_budget_usd: caps.length > 0 ? Math.min(...caps) : 0,
    allow_auto_push: false,
  };
}

export function ensurePlaybookTable(store) {
  if (!store?.db || typeof store.db.exec !== 'function') return false;
  store.db.exec(ASSISTANT_DDL.playbooks);
  return true;
}

export class PlaybookRegistry {
  #store;
  #ready = false;

  constructor({ store } = {}) {
    this.#store = store;
    if (store?.db) this.#ensure();
  }

  #ensure() {
    if (this.#ready) return true;
    requireThat(Boolean(this.#store?.db && typeof this.#store.db.exec === 'function'), 'store-unavailable', 'SQLite store is not mounted');
    ensurePlaybookTable(this.#store);
    this.#ready = true;
    return true;
  }

  register(principal, spec) {
    this.#ensure();
    const valid = validatePlaybookSpec(spec);
    requireThat(valid.playbook_id !== DEFAULT_PLAYBOOK_ID, 'playbook-builtin-immutable', `built-in playbook "${DEFAULT_PLAYBOOK_ID}" cannot be overwritten`);
    const ts = now();
    const existing = this.#store.db
      .prepare('SELECT created_at FROM studio_playbooks WHERE principal_id=? AND playbook_id=?')
      .get(principal, valid.playbook_id);
    this.#store.db.prepare(`
      INSERT INTO studio_playbooks(playbook_id, principal_id, name, spec_json, created_at, updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(principal_id, playbook_id) DO UPDATE SET name=excluded.name, spec_json=excluded.spec_json, updated_at=excluded.updated_at
    `).run(valid.playbook_id, principal, valid.name, JSON.stringify(valid), existing?.created_at ?? ts, ts);
    this.#store.audit?.(principal, 'playbook.register', valid.playbook_id, 'saved', { stages: valid.stages.length });
    return this.get(principal, valid.playbook_id);
  }

  static #cachedDefault = null;

  static #getDefaultClone() {
    if (!PlaybookRegistry.#cachedDefault) PlaybookRegistry.#cachedDefault = validatePlaybookSpec(DEFAULT_GENERAL_PLAYBOOK);
    return structuredClone(PlaybookRegistry.#cachedDefault);
  }

  has(principal, playbookId) {
    const pid = String(playbookId ?? '').trim();
    if (!pid) return false;
    if (pid === DEFAULT_PLAYBOOK_ID) return true;
    if (!this.#store?.db || typeof this.#store.db.prepare !== 'function') return false;
    this.#ensure();
    return Boolean(this.#store.db.prepare('SELECT 1 FROM studio_playbooks WHERE principal_id=? AND playbook_id=?').get(principal, pid));
  }

  get(principal, playbookId) {
    const pid = text(playbookId, 'playbook_id', 64);
    if (pid === DEFAULT_PLAYBOOK_ID) return PlaybookRegistry.#getDefaultClone();
    this.#ensure();
    const row = this.#store.db
      .prepare('SELECT spec_json, created_at, updated_at FROM studio_playbooks WHERE principal_id=? AND playbook_id=?')
      .get(principal, pid);
    requireThat(Boolean(row), 'playbook-not-found', `playbook "${pid}" not found`);
    return { ...validatePlaybookSpec(JSON.parse(row.spec_json)), created_at: row.created_at, updated_at: row.updated_at };
  }

  list(principal) {
    const out = [PlaybookRegistry.#getDefaultClone()];
    if (!this.#store?.db || typeof this.#store.db.exec !== 'function') return out;
    this.#ensure();
    const rows = this.#store.db
      .prepare('SELECT spec_json, created_at, updated_at FROM studio_playbooks WHERE principal_id=? ORDER BY updated_at DESC')
      .all(principal);
    for (const r of rows) {
      try {
        out.push({ ...validatePlaybookSpec(JSON.parse(r.spec_json)), created_at: r.created_at, updated_at: r.updated_at });
      } catch (err) {
        console.warn('agent-studio: skipping corrupt playbook row:', err?.message ?? err);
      }
    }
    return out;
  }

  exportBundle(principal, opts = {}) {
    return exportPlaybookBundle(this, principal, opts);
  }

  importBundle(principal, rawBundle, { overwrite = false, dry_run = false } = {}) {
    return importPlaybookBundle(this, principal, rawBundle, {
      validateSpec: validatePlaybookSpec, defaultPlaybookId: DEFAULT_PLAYBOOK_ID, overwrite, dry_run,
    });
  }

  remove(principal, playbookId) {
    const pid = text(playbookId, 'playbook_id', 64);
    requireThat(pid !== DEFAULT_PLAYBOOK_ID, 'playbook-builtin-immutable', `built-in playbook "${DEFAULT_PLAYBOOK_ID}" cannot be removed`);
    this.#ensure();
    const changes = this.#store.db
      .prepare('DELETE FROM studio_playbooks WHERE principal_id=? AND playbook_id=?')
      .run(principal, pid).changes;
    requireThat(changes > 0, 'playbook-not-found', `playbook "${pid}" not found`);
    this.#store.audit?.(principal, 'playbook.remove', pid, 'removed', {});
    return { playbook_id: pid, removed: true };
  }
}
