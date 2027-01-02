// Unified 3-Business-Layer runtime assembler (Q13-Q17):
// Keeps plugin.mjs & rpc-dispatch.mjs thin while hosting:
// - Layer 3 Foundation: ProjectRegistry + BudgetLedger + DSH llm/stream hard breaker
// - Layer 1 Thin Personal Assistant: AssistantMemoryService + AssistantTriageService + DSH auxiliary slot + session followup
// - Layer 2 Generic Orchestration Shell: PlaybookRegistry + detached async WorkflowEngine with post-connect reconciliation
import { ChannelState } from '../store.mjs';
import {
  AssistantMemoryService, AssistantTaskService, AssistantTriageService, PlaybookRegistry, WorkflowEngine,
} from './extensions-port.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import {
  BudgetLedger, createSessionEnvScopeResolver, createSessionProjectResolver,
  getLoadedLlmErrorCtor, installCentralBudgetGuard, makeBudgetExceededError,
} from './budget-ledger.mjs';
import { dispatchProjectRpc, isProjectRpc } from './phase1-rpc.mjs';
import { createStudioTriageBridge } from './assistant-dsh-bridge.mjs';
import { installStudioMemoryContext } from './assistant-home.mjs';
import { installAssistantGoalsContext } from './assistant-tasks-rpc.mjs';
import { installTaskAutonomyRunWatcher } from './task-autonomy.mjs';
import { installTurnEndMemoryHook } from './assistant-turn-memory.mjs';
import { installWorkspaceModelMemory } from './workspace-model-memory.mjs';
import { dispatchAssistantRpc, isAssistantRpc } from './phase2-assistant-rpc.mjs';
import { createWorkflowEnginePorts, dispatchWorkflowRpc, isWorkflowRpc } from './phase3-workflow-rpc.mjs';

export function createThreeLayerRuntime({
  ctx, router, store, workspaces, hosts, profiles, daemons, runLineage, coordinator, sessionDefaults = null, git, getGit,
  dshModelSync = null, codeAgents = null, ensureFreshSubscription, deferWorkflowReconcile = false, logger,
} = {}) {
  const projects = new ProjectRegistry({ store });
  runLineage?.setProjectResolver?.((p, envId) => projects.resolveForWorkspace(p, envId, { workspaces })?.project_id ?? null);
  const budgetLedger = new BudgetLedger({ store, projects, workspaces, runLineage, coordinator });
  const centralBudgetPort = budgetLedger.createExtensionPort(store.principal);
  const dynamicBudgetPort = {
    checkAndReserve: opts => budgetLedger.createExtensionPort(opts?.principal ?? store.principal).checkAndReserve(opts),
    summarizeAndRecordEvents: opts => budgetLedger.createExtensionPort(opts?.principal ?? store.principal).summarizeAndRecordEvents(opts),
  };
  const assistantMemory = new AssistantMemoryService({ store });
  const assistantTriage = new AssistantTriageService({ store, budgetGuard: dynamicBudgetPort });
  const assistantTasks = new AssistantTaskService({ store });
  const memoryPromptHook = installStudioMemoryContext(ctx, {
    assistantMemory, router, workspaces, projects, principal: store.principal, logger,
  });
  const goalsPromptHook = installAssistantGoalsContext(ctx, {
    assistantTasks, store, principal: store.principal, logger,
  });
  let eventHub = null;
  const turnMemoryHook = installTurnEndMemoryHook(ctx, {
    assistantMemory, router, workspaces, principal: store.principal, getHub: () => eventHub, logger,
  });
  const modelMemoryHook = installWorkspaceModelMemory(ctx, {
    store, router, workspaces, sessionDefaults, principal: store.principal, logger,
  });
  const unsubTaskAutonomy = installTaskAutonomyRunWatcher({
    coordinator, assistantTasks, store, runLineage, principal: store.principal, getHub: () => eventHub,
  });
  const playbooks = new PlaybookRegistry({ store });
  const workflowEngine = new WorkflowEngine({
    store,
    playbooks,
    ...createWorkflowEnginePorts({
      store, workspaces, hosts, profiles, daemons, coordinator, runLineage, git, getGit,
      projects, budgetLedger, assistantTriage, dshModelSync, codeAgents, ensureFreshSubscription,
    }),
  });
  let triageBridge = null;
  let workflowReconcileReady = !deferWorkflowReconcile;

  // Gate workflow reconciliation until git & ownerEvents are mounted (prevents missing expected_head_sha & dropped startup SSE/triage events).
  const unsubWorkspaceConn = typeof workspaces?.onEvent === 'function'
    ? workspaces.onEvent(ev => {
      if (workflowReconcileReady && ev?.type === 'connection' && ev.state === ChannelState.connected && ev.workspace_id) {
        workflowEngine.reconcilePendingRuns(store.principal, { environment_id: ev.workspace_id });
      }
    })
    : null;

  function enableWorkflowReconciliation({ hub = null } = {}) {
    if (hub) eventHub = hub;
    workflowReconcileReady = true;
    workflowEngine.reconcilePendingRuns(store.principal, { envlessOnly: true });
    if (typeof workspaces?.list === 'function') {
      for (const ws of workspaces.list(store.principal) ?? []) {
        if (ws?.workspace_id && ws.connection?.state === ChannelState.connected) {
          workflowEngine.reconcilePendingRuns(store.principal, { environment_id: ws.workspace_id });
        }
      }
    }
  }

  function createRemoteBudgetChecker(workspaceId) {
    return opts => {
      try {
        return centralBudgetPort.checkAndReserve({ environment_id: workspaceId, ...opts });
      } catch (err) {
        if (err?.code === 'budget-limit-exceeded') {
          throw makeBudgetExceededError(getLoadedLlmErrorCtor(), err.message);
        }
        throw err;
      }
    };
  }

  function mountLlmScope(scope, { router } = {}) {
    const budgetGuard = installCentralBudgetGuard(scope, {
      ledger: budgetLedger,
      principal: store.principal,
      store,
      logger,
      resolveProjectId: createSessionProjectResolver({ ctx, router, workspaces, projects, principal: store.principal }),
      resolveSessionScope: createSessionEnvScopeResolver({ ctx, router, workspaces, projects, principal: store.principal }),
    });
    triageBridge?.dispose?.();
    triageBridge = createStudioTriageBridge(scope, { store, principal: store.principal, dshModelSync, logger });
    assistantTriage.setTriageRunner(triageBridge.runTriage);
    return {
      dispose() {
        assistantTriage.setTriageRunner(null);
        triageBridge?.dispose?.();
        triageBridge = null;
        budgetGuard.dispose();
      },
    };
  }

  return {
    projects,
    budgetLedger,
    centralBudgetPort,
    assistantMemory,
    assistantTriage,
    assistantTasks,
    playbooks,
    workflowEngine,
    mountLlmScope,
    enableWorkflowReconciliation,
    createRemoteBudgetChecker,
    getTriageStatus: signal => triageBridge?.getStatus?.(signal) ?? null,
    semanticRunner: opts => triageBridge?.runJsonPrompt?.(opts) ?? null,
    reconcilePendingWorkflows: opts => workflowEngine.reconcilePendingRuns(store.principal, opts),
    dispose() {
      workflowReconcileReady = false;
      try { unsubWorkspaceConn?.(); } catch (err) { logger?.debug?.('agent-studio: three-layer ws unsub skipped: %s', err?.message ?? err); }
      try { unsubTaskAutonomy?.(); } catch (err) { logger?.debug?.('agent-studio: task autonomy unsub skipped: %s', err?.message ?? err); }
      memoryPromptHook?.dispose?.();
      goalsPromptHook?.dispose?.();
      turnMemoryHook?.dispose?.();
      modelMemoryHook?.dispose?.();
      workflowEngine.dispose();
      assistantTriage.setTriageRunner(null);
      triageBridge?.dispose?.();
      triageBridge = null;
    },
  };
}

export function isThreeLayerRpc(method) {
  return isProjectRpc(method) || isAssistantRpc(method) || isWorkflowRpc(method);
}

export async function dispatchThreeLayerRpc(method, input, signal, principal, deps = {}) {
  if (isProjectRpc(method)) {
    return dispatchProjectRpc(method, input, principal, {
      projects: deps.projects,
      budgetLedger: deps.budgetLedger,
      workspaces: deps.workspaces,
      hosts: deps.hosts,
      store: deps.store,
      via: deps.via ?? null,
    });
  }
  if (isAssistantRpc(method)) {
    return dispatchAssistantRpc(method, input, signal, principal, {
      ctx: deps.ctx,
      router: deps.router,
      store: deps.store,
      hosts: deps.hosts,
      workspaces: deps.workspaces,
      profiles: deps.profiles,
      daemons: deps.daemons,
      git: deps.git,
      projects: deps.projects,
      budgetLedger: deps.budgetLedger,
      assistantMemory: deps.assistantMemory,
      assistantTriage: deps.assistantTriage,
      assistantTasks: deps.assistantTasks,
      workflowEngine: deps.workflowEngine,
      coordinator: deps.coordinator,
      runLineage: deps.runLineage,
      sessionDefaults: deps.sessionDefaults,
      notify: deps.notify,
      prReactions: deps.prReactions,
      dshModelSync: deps.dshModelSync,
      codeAgents: deps.codeAgents,
      ensureFreshSubscription: deps.ensureFreshSubscription,
      getTriageStatus: deps.getTriageStatus,
      semanticRunner: deps.semanticRunner,
      getSessionPersistence: deps.getSessionPersistence,
      via: deps.via ?? null,
    });
  }
  if (isWorkflowRpc(method)) {
    return dispatchWorkflowRpc(method, input, signal, principal, {
      playbooks: deps.playbooks,
      workflowEngine: deps.workflowEngine,
      workspaces: deps.workspaces,
      git: deps.git,
      assistantTasks: deps.assistantTasks,
      via: deps.via ?? null,
    });
  }
  return undefined;
}
