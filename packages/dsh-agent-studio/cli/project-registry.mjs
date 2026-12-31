// Business Layer 3 first-class `Project` registry & cross-project isolation boundary (Q16).
// Groups repos/workspaces/derived worktrees, per-project USD budgets, allowed host tags, and allowed playbooks
// inside the single `bindings.sqlite` database (N2 VACUUM INTO + foreign-key safe).
import { StudioError, fields, id, now, requireThat, text } from '../store.mjs';
import { PROJECT_TABLES_DDL } from '../store-migrations.mjs';
import { containsPlaintextSecret, stripUnsafeText } from './extensions-port.mjs';

export const ProjectState = Object.freeze({
  active: 'active',
  archived: 'archived',
});

const MAX_PROJECTS = 200;
const MAX_LIST_ITEMS = 64;
const MAX_TAG_LEN = 64;
const MAX_PLAYBOOK_LEN = 128;

function cleanProjectText(raw, fieldName, maxLen, { allowEmpty = false } = {}) {
  requireThat(typeof raw === 'string', 'invalid-input', `${fieldName} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed) {
    requireThat(allowEmpty, 'invalid-input', `${fieldName} must be non-empty`);
    return '';
  }
  requireThat(trimmed.length <= maxLen && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed), 'invalid-input', `${fieldName}`);
  const cleaned = stripUnsafeText(trimmed).trim();
  requireThat(allowEmpty || cleaned.length > 0, 'invalid-input', `${fieldName} must be non-empty`);
  requireThat(!containsPlaintextSecret(trimmed) && !containsPlaintextSecret(cleaned), 'project-secret-rejected', `plaintext secrets cannot be stored in project ${fieldName} (I1/I17)`);
  return cleaned;
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function safeJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); }
  catch (err) { console.warn('agent-studio: project JSON parse fallback:', err?.message ?? err); return fallback; }
}

function normalizeStringList(raw, fieldName, maxLen) {
  if (raw === undefined) return undefined;
  requireThat(Array.isArray(raw) && raw.length <= MAX_LIST_ITEMS, 'invalid-input', `${fieldName} must be an array of at most ${MAX_LIST_ITEMS} items`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = cleanProjectText(text(item, fieldName, maxLen), fieldName, maxLen);
    if (!seen.has(val)) { seen.add(val); out.push(val); }
  }
  return out;
}

export function normalizeProjectBudget(input, prev = null) {
  const base = prev ?? { daily_usd: 0, monthly_usd: 0, hard_daily_usd: 0, hard_monthly_usd: 0, enforce_hard_limit: false };
  if (input === undefined) return base;
  requireThat(input !== null && typeof input === 'object' && !Array.isArray(input), 'invalid-input', 'budget must be an object');
  fields(input, ['daily_usd', 'monthly_usd', 'hard_daily_usd', 'hard_monthly_usd', 'enforce_hard_limit']);
  const daily = input.daily_usd !== undefined ? Number(input.daily_usd) : base.daily_usd;
  const monthly = input.monthly_usd !== undefined ? Number(input.monthly_usd) : base.monthly_usd;
  const hardDaily = input.hard_daily_usd !== undefined ? Number(input.hard_daily_usd) : base.hard_daily_usd;
  const hardMonthly = input.hard_monthly_usd !== undefined ? Number(input.hard_monthly_usd) : base.hard_monthly_usd;
  requireThat(Number.isFinite(daily) && daily >= 0 && daily <= 100_000, 'invalid-input', 'budget.daily_usd must be 0..100000');
  requireThat(Number.isFinite(monthly) && monthly >= 0 && monthly <= 1_000_000, 'invalid-input', 'budget.monthly_usd must be 0..1000000');
  requireThat(Number.isFinite(hardDaily) && hardDaily >= 0 && hardDaily <= 100_000, 'invalid-input', 'budget.hard_daily_usd must be 0..100000');
  requireThat(Number.isFinite(hardMonthly) && hardMonthly >= 0 && hardMonthly <= 1_000_000, 'invalid-input', 'budget.hard_monthly_usd must be 0..1000000');
  const nextHardDaily = roundUsd(hardDaily);
  const nextHardMonthly = roundUsd(hardMonthly);
  const enforce = input.enforce_hard_limit !== undefined
    ? Boolean(input.enforce_hard_limit)
    : (input.hard_daily_usd !== undefined || input.hard_monthly_usd !== undefined
      ? (nextHardDaily > 0 || nextHardMonthly > 0)
      : base.enforce_hard_limit);
  return {
    daily_usd: roundUsd(daily),
    monthly_usd: roundUsd(monthly),
    hard_daily_usd: nextHardDaily,
    hard_monthly_usd: nextHardMonthly,
    enforce_hard_limit: enforce,
  };
}

export function ensureProjectTables(store) {
  if (!store?.db || typeof store.db.exec !== 'function') return false;
  store.db.exec(PROJECT_TABLES_DDL);
  return true;
}

function formatProjectRow(row, workspaceIds = []) {
  if (!row) return null;
  const rawBudget = safeJson(row.budget_json, {});
  const hardDaily = posNum(Number(rawBudget?.hard_daily_usd));
  const hardMonthly = posNum(Number(rawBudget?.hard_monthly_usd));
  return {
    project_id: row.project_id,
    principal_id: row.principal_id,
    name: row.name,
    description: row.description ?? '',
    default_profile_id: row.default_profile_id ?? null,
    allowed_host_tags: safeJson(row.allowed_host_tags_json, []),
    allowed_playbooks: safeJson(row.allowed_playbooks_json, []),
    budget: {
      daily_usd: posNum(Number(rawBudget?.daily_usd)),
      monthly_usd: posNum(Number(rawBudget?.monthly_usd)),
      hard_daily_usd: hardDaily,
      hard_monthly_usd: hardMonthly,
      enforce_hard_limit: typeof rawBudget?.enforce_hard_limit === 'boolean'
        ? rawBudget.enforce_hard_limit
        : (hardDaily > 0 || hardMonthly > 0),
    },
    state: row.state,
    workspace_ids: workspaceIds,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class ProjectRegistry {
  #store;
  #ready = false;

  constructor({ store } = {}) {
    this.#store = store;
    if (store?.db) this.#ensure();
  }

  #ensure() {
    if (this.#ready) return true;
    requireThat(Boolean(this.#store?.db), 'store-unavailable', 'SQLite store is not mounted');
    ensureProjectTables(this.#store);
    this.#ready = true;
    return true;
  }

  #workspaceIdsFor(principal, projectId) {
    return this.#store.db
      .prepare('SELECT workspace_id FROM studio_project_workspaces WHERE principal_id=? AND project_id=? ORDER BY bound_at ASC')
      .all(principal, projectId)
      .map(r => r.workspace_id);
  }

  #rawRow(principal, projectId) {
    this.#ensure();
    const row = this.#store.db
      .prepare('SELECT * FROM studio_projects WHERE project_id=? AND principal_id=?')
      .get(projectId, principal);
    requireThat(Boolean(row), 'project-not-found', `project ${projectId} not found`);
    return row;
  }

  create(principal, input = {}) {
    this.#ensure();
    fields(input, ['name', 'description', 'default_profile_id', 'allowed_host_tags', 'allowed_playbooks', 'budget', 'workspace_ids'], ['name']);
    const name = cleanProjectText(text(input.name, 'name', 120), 'name', 120);
    const activeCnt = Number(this.#store.db.prepare('SELECT COUNT(*) AS cnt FROM studio_projects WHERE principal_id=? AND state=?').get(principal, ProjectState.active)?.cnt ?? 0);
    requireThat(activeCnt < MAX_PROJECTS, 'project-limit-reached', `active project cap (${MAX_PROJECTS}) reached`);
    const dup = this.#store.db
      .prepare('SELECT project_id FROM studio_projects WHERE principal_id=? AND lower(name)=lower(?) AND state=?')
      .get(principal, name, ProjectState.active);
    requireThat(!dup, 'duplicate-project-name', `active project "${name}" already exists`);
    const description = input.description !== undefined && input.description !== null
      ? cleanProjectText(input.description, 'description', 1000, { allowEmpty: true })
      : '';
    const defaultProfileId = input.default_profile_id ? text(input.default_profile_id, 'default_profile_id', 128) : null;
    const tags = normalizeStringList(input.allowed_host_tags, 'allowed_host_tags', MAX_TAG_LEN) ?? [];
    const playbooks = normalizeStringList(input.allowed_playbooks, 'allowed_playbooks', MAX_PLAYBOOK_LEN) ?? [];
    const budget = normalizeProjectBudget(input.budget);
    const projectId = id('prj');
    const ts = now();
    const wsIds = normalizeStringList(input.workspace_ids, 'workspace_ids', 128) ?? [];

    const write = () => {
      this.#store.db.prepare(`
        INSERT INTO studio_projects(
          project_id, principal_id, name, description, default_profile_id,
          allowed_host_tags_json, allowed_playbooks_json, budget_json, state, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        projectId, principal, name, description, defaultProfileId,
        JSON.stringify(tags), JSON.stringify(playbooks), JSON.stringify(budget), ProjectState.active, ts, ts,
      );
      for (const wsId of wsIds) {
        this.#store.db.prepare(`
          INSERT INTO studio_project_workspaces(project_id, principal_id, workspace_id, bound_at)
          VALUES(?,?,?,?)
          ON CONFLICT(principal_id, workspace_id) DO UPDATE SET project_id=excluded.project_id, bound_at=excluded.bound_at
        `).run(projectId, principal, wsId, ts);
      }
    };
    if (typeof this.#store.transaction === 'function') this.#store.transaction(write);
    else write();
    this.#store.audit?.(principal, 'project.create', projectId, ProjectState.active, { name, workspace_count: wsIds.length });
    return this.get(principal, projectId);
  }

  update(principal, projectId, patch = {}) {
    const prevRow = this.#rawRow(principal, projectId);
    requireThat(prevRow.state !== ProjectState.archived, 'project-archived', `project ${projectId} is archived`);
    fields(patch, ['name', 'description', 'default_profile_id', 'allowed_host_tags', 'allowed_playbooks', 'budget']);
    const prev = formatProjectRow(prevRow);
    const name = patch.name !== undefined ? cleanProjectText(text(patch.name, 'name', 120), 'name', 120) : prev.name;
    if (name.toLowerCase() !== prev.name.toLowerCase()) {
      const dup = this.#store.db
        .prepare('SELECT project_id FROM studio_projects WHERE principal_id=? AND lower(name)=lower(?) AND state=? AND project_id!=?')
        .get(principal, name, ProjectState.active, projectId);
      requireThat(!dup, 'duplicate-project-name', `active project "${name}" already exists`);
    }
    const description = patch.description !== undefined
      ? (patch.description === null ? '' : cleanProjectText(patch.description, 'description', 1000, { allowEmpty: true }))
      : prev.description;
    const defaultProfileId = patch.default_profile_id === null
      ? null
      : (patch.default_profile_id !== undefined ? text(patch.default_profile_id, 'default_profile_id', 128) : prev.default_profile_id);
    const tags = patch.allowed_host_tags !== undefined
      ? normalizeStringList(patch.allowed_host_tags, 'allowed_host_tags', MAX_TAG_LEN)
      : prev.allowed_host_tags;
    const playbooks = patch.allowed_playbooks !== undefined
      ? normalizeStringList(patch.allowed_playbooks, 'allowed_playbooks', MAX_PLAYBOOK_LEN)
      : prev.allowed_playbooks;
    const budget = normalizeProjectBudget(patch.budget, prev.budget);
    const ts = now();
    this.#store.db.prepare(`
      UPDATE studio_projects
         SET name=?, description=?, default_profile_id=?, allowed_host_tags_json=?,
             allowed_playbooks_json=?, budget_json=?, updated_at=?
       WHERE project_id=? AND principal_id=?
    `).run(name, description, defaultProfileId, JSON.stringify(tags), JSON.stringify(playbooks), JSON.stringify(budget), ts, projectId, principal);
    this.#store.audit?.(principal, 'project.update', projectId, ProjectState.active, { name });
    return this.get(principal, projectId);
  }

  archive(principal, projectId) {
    const row = this.#rawRow(principal, projectId);
    if (row.state === ProjectState.archived) return this.get(principal, projectId);
    const ts = now();
    const write = () => {
      this.#store.db.prepare('UPDATE studio_projects SET state=?, updated_at=? WHERE project_id=? AND principal_id=?')
        .run(ProjectState.archived, ts, projectId, principal);
      this.#store.db.prepare('DELETE FROM studio_project_workspaces WHERE principal_id=? AND project_id=?')
        .run(principal, projectId);
    };
    if (typeof this.#store.transaction === 'function') this.#store.transaction(write);
    else write();
    this.#store.audit?.(principal, 'project.archive', projectId, ProjectState.archived, {});
    return this.get(principal, projectId);
  }

  get(principal, projectId) {
    const row = this.#rawRow(principal, projectId);
    return formatProjectRow(row, this.#workspaceIdsFor(principal, projectId));
  }

  list(principal, { include_archived = false } = {}) {
    if (!this.#store?.db) return [];
    this.#ensure();
    const rows = include_archived
      ? this.#store.db.prepare('SELECT * FROM studio_projects WHERE principal_id=? ORDER BY created_at DESC').all(principal)
      : this.#store.db.prepare('SELECT * FROM studio_projects WHERE principal_id=? AND state=? ORDER BY created_at DESC').all(principal, ProjectState.active);
    const wsRows = this.#store.db.prepare('SELECT project_id, workspace_id FROM studio_project_workspaces WHERE principal_id=? ORDER BY bound_at ASC').all(principal);
    const byProject = new Map();
    for (const r of wsRows) {
      const list = byProject.get(r.project_id) ?? [];
      list.push(r.workspace_id);
      byProject.set(r.project_id, list);
    }
    return rows.map(r => formatProjectRow(r, byProject.get(r.project_id) ?? []));
  }

  bindWorkspace(principal, projectId, workspaceId) {
    const row = this.#rawRow(principal, projectId);
    requireThat(row.state === ProjectState.active, 'project-archived', `cannot bind workspace to archived project ${projectId}`);
    const wsId = text(workspaceId, 'workspace_id', 128);
    this.#store.db.prepare(`
      INSERT INTO studio_project_workspaces(project_id, principal_id, workspace_id, bound_at)
      VALUES(?,?,?,?)
      ON CONFLICT(principal_id, workspace_id) DO UPDATE SET project_id=excluded.project_id, bound_at=excluded.bound_at
    `).run(projectId, principal, wsId, now());
    this.#store.audit?.(principal, 'project.bind_workspace', projectId, 'bound', { workspace_id: wsId });
    return this.get(principal, projectId);
  }

  unbindWorkspace(principal, workspaceId) {
    if (!this.#store?.db) return false;
    this.#ensure();
    const wsId = text(workspaceId, 'workspace_id', 128);
    const changes = this.#store.db
      .prepare('DELETE FROM studio_project_workspaces WHERE principal_id=? AND workspace_id=?')
      .run(principal, wsId).changes;
    if (changes > 0) this.#store.audit?.(principal, 'project.unbind_workspace', wsId, 'unbound', {});
    return changes > 0;
  }

  /**
   * Resolve the owning Project for a workspace_id, transparently inheriting from its parent repo
   * workspace when `workspaceId` is an ephemeral derived git worktree.
   */
  resolveForWorkspace(principal, workspaceId, { workspaces, visited = new Set() } = {}) {
    if (!this.#store?.db || !workspaceId || visited.has(workspaceId)) return null;
    visited.add(workspaceId);
    this.#ensure();
    const direct = this.#store.db
      .prepare('SELECT project_id FROM studio_project_workspaces WHERE principal_id=? AND workspace_id=?')
      .get(principal, workspaceId);
    if (direct?.project_id) {
      const row = this.#store.db
        .prepare('SELECT * FROM studio_projects WHERE project_id=? AND principal_id=? AND state=?')
        .get(direct.project_id, principal, ProjectState.active);
      return row ? formatProjectRow(row, this.#workspaceIdsFor(principal, row.project_id)) : null;
    }
    if (!workspaces) return null;
    let ws = null;
    try { ws = workspaces.get?.(principal, workspaceId) ?? null; }
    catch (err) { console.warn('agent-studio: workspace lookup skipped during project resolve:', err?.message ?? err); ws = null; }
    const parentWsId = ws?.worktree?.parent_workspace_id;
    if (parentWsId && parentWsId !== workspaceId) {
      const inherited = this.resolveForWorkspace(principal, parentWsId, { workspaces, visited });
      if (inherited) return inherited;
    }
    const parentRoot = ws?.worktree?.parent_repo_root;
    if (!parentRoot || !ws?.host_id) return null;
    return this.resolveForHostAndRoot(principal, ws.host_id, parentRoot, { workspaces, excludeWorkspaceId: workspaceId, visited });
  }

  /** Resolve owning Project for `(host_id, repo_root)` (handles standalone verifiers & derived worktrees whose base moved). */
  resolveForHostAndRoot(principal, hostId, repoRoot, { workspaces, excludeWorkspaceId = null, visited = new Set() } = {}) {
    if (!this.#store?.db || !hostId || !repoRoot || !workspaces?.list) return null;
    const allWs = workspaces.list(principal, { include_failed: true }) ?? [];
    const baseWs = allWs.find(w => w && w.workspace_id !== excludeWorkspaceId && w.host_id === hostId && !w.worktree && w.remote_root === repoRoot);
    if (baseWs) {
      const found = this.resolveForWorkspace(principal, baseWs.workspace_id, { workspaces, visited });
      if (found) return found;
    }
    const siblingWt = allWs.find(w => w && w.workspace_id !== excludeWorkspaceId && w.host_id === hostId && w.worktree?.parent_repo_root === repoRoot);
    if (siblingWt) return this.resolveForWorkspace(principal, siblingWt.workspace_id, { workspaces, visited });
    return null;
  }

  /** Enforce `Project.allowed_host_tags` against a target host's tags (no-op when project has no tag restriction). */
  assertHostAllowed(project, hostTags = []) {
    const allowed = Array.isArray(project?.allowed_host_tags) ? project.allowed_host_tags : [];
    if (allowed.length === 0) return true;
    const have = new Set((Array.isArray(hostTags) ? hostTags : []).map(t => String(t ?? '').trim().toLowerCase()).filter(Boolean));
    const ok = allowed.some(t => have.has(String(t ?? '').trim().toLowerCase()));
    requireThat(
      ok,
      'host-tag-forbidden',
      `host does not satisfy project "${project.name || project.project_id}" allowed_host_tags [${allowed.join(', ')}]`,
    );
    return true;
  }

  /** Resolve a workspace's owning Project and enforce its `allowed_host_tags` against the workspace's host. */
  assertWorkspaceHostAllowed(principal, workspaceOrId, { workspaces, hosts } = {}) {
    if (!hosts?.get) return null;
    const ws = typeof workspaceOrId === 'string'
      ? (workspaces?.get ? workspaces.get(principal, workspaceOrId) : null)
      : workspaceOrId;
    if (!ws?.workspace_id || !ws?.host_id) return null;
    const proj = this.resolveForWorkspace(principal, ws.workspace_id, { workspaces });
    if (!proj || !proj.allowed_host_tags?.length) return proj;
    const host = hosts.get(principal, ws.host_id);
    this.assertHostAllowed(proj, host?.tags ?? []);
    return proj;
  }

  /** Enforce strict project-scoped isolation (Q14/Q16) before cross-session or pipeline operations. */
  assertSameProject(principal, { sourceProjectId, targetWorkspaceId, workspaces } = {}) {
    if (!sourceProjectId) return null;
    const targetProject = this.resolveForWorkspace(principal, targetWorkspaceId, { workspaces });
    if (!targetProject || targetProject.project_id !== sourceProjectId) {
      throw new StudioError(
        'cross-project-forbidden',
        `target workspace ${targetWorkspaceId} is outside project ${sourceProjectId} boundary (Q16)`,
      );
    }
    return targetProject;
  }
}
