// Phase 1 RPC handlers for first-class `Project` management & unified `BudgetLedger` status (Q16).
import { fields, requireThat, text } from '../store.mjs';
import { readGlobalBudgetConfig } from './budget-ledger.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';

export const PROJECT_RPC_METHODS = Object.freeze([
  'project.list',
  'project.get',
  'project.create',
  'project.update',
  'project.archive',
  'project.bind_workspace',
  'project.unbind_workspace',
  'budget.ledger.status',
]);

const PROJECT_METHOD_SET = new Set(PROJECT_RPC_METHODS);
export const isProjectRpc = method => PROJECT_METHOD_SET.has(method);

export function dispatchProjectRpc(method, input, principal, { projects, budgetLedger, workspaces, hosts, store, via = null } = {}) {
  assertOwnerGovernanceAllowed(method, via, { store, principal });
  switch (method) {
    case 'project.list': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      fields(input, ['include_archived']);
      return { projects: projects.list(principal, { include_archived: input.include_archived === true }) };
    }
    case 'project.get': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      fields(input, ['project_id'], ['project_id']);
      return { project: projects.get(principal, text(input.project_id, 'project_id', 128)) };
    }
    case 'project.create': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      if (Array.isArray(input?.workspace_ids) && workspaces?.get) {
        const draftTags = Array.isArray(input?.allowed_host_tags) ? input.allowed_host_tags : [];
        for (const wsId of input.workspace_ids) {
          const ws = workspaces.get(principal, text(wsId, 'workspace_ids', 128));
          if (draftTags.length > 0 && hosts?.get && ws?.host_id) {
            projects.assertHostAllowed({ name: input.name || 'new-project', allowed_host_tags: draftTags }, hosts.get(principal, ws.host_id)?.tags ?? []);
          }
        }
      }
      return { project: projects.create(principal, input) };
    }
    case 'project.update': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      const { project_id, ...patch } = input ?? {};
      return { project: projects.update(principal, text(project_id, 'project_id', 128), patch) };
    }
    case 'project.archive': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      fields(input, ['project_id'], ['project_id']);
      return { project: projects.archive(principal, text(input.project_id, 'project_id', 128)) };
    }
    case 'project.bind_workspace': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      fields(input, ['project_id', 'workspace_id'], ['project_id', 'workspace_id']);
      const projectId = text(input.project_id, 'project_id', 128);
      const wsId = text(input.workspace_id, 'workspace_id', 128);
      const ws = workspaces?.get ? workspaces.get(principal, wsId) : null;
      if (ws?.host_id && hosts?.get) {
        const proj = projects.get(principal, projectId);
        projects.assertHostAllowed(proj, hosts.get(principal, ws.host_id)?.tags ?? []);
      }
      return { project: projects.bindWorkspace(principal, projectId, wsId) };
    }
    case 'project.unbind_workspace': {
      requireThat(Boolean(projects), 'project-registry-unavailable', 'project registry is not mounted');
      fields(input, ['workspace_id'], ['workspace_id']);
      const wsId = text(input.workspace_id, 'workspace_id', 128);
      return { workspace_id: wsId, unbound: projects.unbindWorkspace(principal, wsId) };
    }
    case 'budget.ledger.status': {
      fields(input, ['project_id', 'workspace_id']);
      const projectId = input.project_id ? text(input.project_id, 'project_id', 128) : null;
      const envId = input.workspace_id ? text(input.workspace_id, 'workspace_id', 128) : null;
      const resolvedProjectId = budgetLedger?.resolveProjectId?.(principal, { project_id: projectId, environment_id: envId }) ?? projectId;
      const ledgerSpend = budgetLedger?.getLedgerSpend?.(principal, { project_id: resolvedProjectId }) ?? { today_usd: 0, month_usd: 0, all_time_usd: 0, by_source: {} };
      const remoteSpend = budgetLedger?.getRemoteRunSpend?.(principal, { project_id: resolvedProjectId }) ?? { today_usd: 0, month_usd: 0 };
      const globalBudget = readGlobalBudgetConfig(store, principal);
      const project = resolvedProjectId && projects?.get ? projects.get(principal, resolvedProjectId) : null;
      return {
        scope: resolvedProjectId ? 'project' : 'global',
        project_id: resolvedProjectId,
        project_name: project?.name ?? null,
        today_usd: Math.round((ledgerSpend.today_usd + remoteSpend.today_usd) * 1e6) / 1e6,
        month_usd: Math.round((ledgerSpend.month_usd + remoteSpend.month_usd) * 1e6) / 1e6,
        ledger_today_usd: ledgerSpend.today_usd,
        ledger_month_usd: ledgerSpend.month_usd,
        remote_today_usd: remoteSpend.today_usd,
        remote_month_usd: remoteSpend.month_usd,
        by_source: ledgerSpend.by_source,
        budget: project?.budget ?? globalBudget,
      };
    }
    default:
      return undefined;
  }
}
