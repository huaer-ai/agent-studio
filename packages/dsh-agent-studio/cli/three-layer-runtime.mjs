// Unified 3-Business-Layer runtime assembler (Q13-Q17):
// Keeps plugin.mjs & rpc-dispatch.mjs thin while hosting:
// - Layer 3 Foundation: ProjectRegistry + BudgetLedger + DSH llm/stream hard breaker
// - Layer 1 Thin Personal Assistant: AssistantMemoryService + AssistantTriageService + DSH auxiliary slot + session followup
// - Layer 2 Generic Orchestration Shell: wired cleanly here in Phase 3
import { AssistantMemoryService, AssistantTriageService } from '../../agent-studio-extensions/index.mjs';
import { ProjectRegistry } from './project-registry.mjs';
import { BudgetLedger, createSessionProjectResolver, installCentralBudgetGuard } from './budget-ledger.mjs';
import { dispatchProjectRpc, isProjectRpc } from './phase1-rpc.mjs';
import { createStudioTriageBridge } from './assistant-dsh-bridge.mjs';
import { dispatchAssistantRpc, isAssistantRpc } from './phase2-assistant-rpc.mjs';

export function createThreeLayerRuntime({ ctx, store, workspaces, runLineage, coordinator, logger } = {}) {
  const projects = new ProjectRegistry({ store });
  const budgetLedger = new BudgetLedger({ store, projects, workspaces, runLineage, coordinator });
  const centralBudgetPort = budgetLedger.createExtensionPort(store.principal);
  const assistantMemory = new AssistantMemoryService({ store });
  const assistantTriage = new AssistantTriageService({ store, budgetGuard: centralBudgetPort });
  let triageBridge = null;

  function mountLlmScope(scope, { router } = {}) {
    const budgetGuard = installCentralBudgetGuard(scope, {
      ledger: budgetLedger,
      principal: store.principal,
      store,
      logger,
      resolveProjectId: createSessionProjectResolver({ ctx, router, workspaces, projects, principal: store.principal }),
    });
    triageBridge?.dispose?.();
    triageBridge = createStudioTriageBridge(scope, { logger });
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
    mountLlmScope,
    dispose() {
      assistantTriage.setTriageRunner(null);
      triageBridge?.dispose?.();
      triageBridge = null;
    },
  };
}

export function isThreeLayerRpc(method) {
  return isProjectRpc(method) || isAssistantRpc(method);
}

export async function dispatchThreeLayerRpc(method, input, signal, principal, deps = {}) {
  if (isProjectRpc(method)) {
    return dispatchProjectRpc(method, input, principal, {
      projects: deps.projects,
      budgetLedger: deps.budgetLedger,
      workspaces: deps.workspaces,
      store: deps.store,
    });
  }
  if (isAssistantRpc(method)) {
    return dispatchAssistantRpc(method, input, signal, principal, {
      ctx: deps.ctx,
      router: deps.router,
      store: deps.store,
      workspaces: deps.workspaces,
      git: deps.git,
      projects: deps.projects,
      budgetLedger: deps.budgetLedger,
      assistantMemory: deps.assistantMemory,
      assistantTriage: deps.assistantTriage,
    });
  }
  return undefined;
}
