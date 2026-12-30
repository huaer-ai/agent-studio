// Phase 2 Layer 1 Overnight Checkpoint RPC Handlers (Q17, CP-CLI-05, CP-08, CP-03).
// Extracted from phase2-assistant-rpc.mjs to keep every control_plane module modular and <= 450 lines.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { resolveSessionWorkspaceAndProject } from './budget-ledger.mjs';
import { mergeDshModelsIntoProfile } from './dsh-model-sync-helpers.mjs';
import { resolveDefaultBackendModel } from './model-switch-helpers.mjs';
import { saveRunPromptDigest } from './collab-rpc.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';

const CHECKPOINT_BACKENDS = Object.freeze(['codex', 'claude-code', 'opencode', 'agy']);

export async function probeWorkspaceGitState(principal, envId, { workspaces, git, signal } = {}) {
  if (!envId || !workspaces?.get || !git?.for) return { gitRef: null, headSha: null };
  try {
    const ws = workspaces.get(principal, envId);
    if (!ws?.anchor_path) return { gitRef: null, headSha: null };
    const st = await git.for(ws.anchor_path).status(signal);
    const branch = st?.branch;
    const gitRef = branch ? (branch.head || '(detached)') : (ws.worktree?.branch ?? null);
    return { gitRef, headSha: branch?.oid ?? null };
  } catch (err) {
    console.warn('agent-studio: checkpoint git probe skipped:', err?.message ?? err);
    return { gitRef: null, headSha: null };
  }
}

async function resolveCheckpointDispatchTarget(principal, envId, { workspaces, profiles, dshModelSync } = {}) {
  let backend = 'codex';
  let model = undefined;
  let hostId = null;
  if (!workspaces?.get) return { backend, model, hostId };
  const ws = workspaces.get(principal, envId);
  hostId = ws?.host_id ?? null;
  if (!hostId || (!profiles?.assignedForExecution && !dshModelSync)) return { backend, model, hostId };
  try {
    const baseProf = profiles?.assignedForExecution?.(principal, hostId)?.content ?? null;
    if (dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
      await dshModelSync.refresh().catch(err => console.warn('agent-studio: checkpoint dshModelSync refresh skipped:', err?.message ?? err));
    }
    const prof = mergeDshModelsIntoProfile(baseProf, dshModelSync) ?? baseProf;
    const bindings = prof?.model_config?.backend_bindings;
    if (bindings && typeof bindings === 'object') {
      const bound = CHECKPOINT_BACKENDS.find(b => Object.hasOwn(bindings, b) && bindings[b]?.provider);
      if (bound) backend = bound;
    }
    model = resolveDefaultBackendModel(prof, backend);
    if (!model) {
      for (const cand of CHECKPOINT_BACKENDS) {
        const m = resolveDefaultBackendModel(prof, cand);
        if (m) { backend = cand; model = m; break; }
      }
    }
  } catch (err) {
    console.warn('agent-studio: checkpoint backend resolution fallback:', err?.message ?? err);
  }
  return { backend, model, hostId };
}

async function assertCheckpointNativeSessionScope({
  ctx, router, workspaces, hosts, projects, principal, getSessionPersistence,
  nativeSid, expectedProjectId, expectedEnvId, requireMounted = false, checkHost = false,
}) {
  if (!nativeSid) return null;
  if (requireMounted) {
    requireThat(Boolean(router && workspaces), 'central-session-relay-forbidden', 'cannot verify checkpoint native_session_id boundary without router and workspaces');
  }
  if (!router || !workspaces) return null;
  const sessInfo = await resolveSessionWorkspaceAndProject(
    { ctx, router, workspaces, projects, principal, sessionPersistence: getSessionPersistence },
    nativeSid,
  );
  requireThat(
    Boolean(sessInfo.workspace),
    'central-session-relay-forbidden',
    `checkpoint native_session_id "${nativeSid}" must belong to a managed workspace session (cannot target central host, I3)`,
  );
  if (expectedEnvId && sessInfo.workspace.workspace_id !== expectedEnvId) {
    throw new StudioError(
      'checkpoint-workspace-mismatch',
      `checkpoint native_session_id "${nativeSid}" belongs to workspace "${sessInfo.workspace.workspace_id}", not "${expectedEnvId}" (CP-CLI-05)`,
    );
  }
  if (expectedProjectId && sessInfo.projectId !== expectedProjectId) {
    throw new StudioError('cross-project-forbidden', `checkpoint native_session_id "${nativeSid}" is outside project "${expectedProjectId}" boundary (Q16)`);
  }
  if (checkHost) {
    projects?.assertWorkspaceHostAllowed?.(principal, sessInfo.workspace.workspace_id, { workspaces, hosts });
  }
  return sessInfo;
}

export async function dispatchCheckpointRpc(method, input, signal, principal, {
  ctx, router, store, hosts, workspaces, profiles, daemons, git, projects, budgetLedger,
  assistantTriage, workflowEngine, coordinator, runLineage, dshModelSync, ensureFreshSubscription,
  getSessionPersistence, serverActor, requireOwnerActor, resolveConsistentProjectId,
} = {}) {
  switch (method) {
    case 'checkpoint.park': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      requireThat(
        input?.workflow_run_id === undefined || input?.workflow_run_id === null || input?.workflow_run_id === '',
        'workflow-checkpoint-internal',
        'workflow_run_id is reserved for internal WorkflowEngine checkpoints and cannot be set via checkpoint.park',
      );
      let resolvedProject = resolveConsistentProjectId(principal, input ?? {}, { projects, workspaces });
      const envId = input?.environment_id ? text(input.environment_id, 'environment_id', 128) : null;
      const nativeSid = input?.native_session_id ? text(input.native_session_id, 'native_session_id', 160) : null;
      if (nativeSid) {
        const sessInfo = await assertCheckpointNativeSessionScope({
          ctx, router, workspaces, hosts, projects, principal, getSessionPersistence,
          nativeSid, expectedProjectId: resolvedProject, expectedEnvId: envId,
          requireMounted: serverActor !== 'owner', checkHost: true,
        });
        if (!resolvedProject && sessInfo?.projectId) resolvedProject = sessInfo.projectId;
      }
      // L1-03: auto-capture live (git_ref, expected_head_sha) on workspace checkpoint park when omitted.
      const gitProbe = (envId && (!input?.expected_head_sha || !input?.git_ref) && workspaces?.get && git?.for)
        ? await probeWorkspaceGitState(principal, envId, { workspaces, git, signal })
        : { gitRef: null, headSha: null };
      return {
        checkpoint: assistantTriage.parkCheckpoint(principal, {
          ...input,
          ...(resolvedProject ? { project_id: resolvedProject } : {}),
          ...(!input?.git_ref && gitProbe.gitRef ? { git_ref: gitProbe.gitRef } : {}),
          ...(!input?.expected_head_sha && gitProbe.headSha ? { expected_head_sha: gitProbe.headSha } : {}),
        }),
      };
    }
    case 'checkpoint.list': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['project_id', 'state', 'limit']);
      return {
        checkpoints: assistantTriage.listCheckpoints(principal, {
          project_id: input.project_id ? text(input.project_id, 'project_id', 128) : null,
          state: input.state ? text(input.state, 'state', 32) : 'sleeping_awaiting_human',
          limit: input.limit,
        }),
      };
    }
    case 'checkpoint.get': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id'], ['checkpoint_id']);
      return { checkpoint: assistantTriage.getCheckpoint(principal, text(input.checkpoint_id, 'checkpoint_id', 128)) };
    }
    case 'checkpoint.resume': {
      requireOwnerActor('checkpoint.resume');
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id', 'current_head_sha', 'current_git_ref', 'allow_head_drift'], ['checkpoint_id']);
      const cpId = text(input.checkpoint_id, 'checkpoint_id', 128);
      const existing = assistantTriage.getCheckpoint(principal, cpId);
      const canLiveProbe = Boolean(existing.environment_id && workspaces?.get && git?.for);
      const liveGit = canLiveProbe
        ? await probeWorkspaceGitState(principal, existing.environment_id, { workspaces, git, signal })
        : {
          gitRef: input.current_git_ref ? text(input.current_git_ref, 'current_git_ref', 200) : null,
          headSha: input.current_head_sha ? text(input.current_head_sha, 'current_head_sha', 64) : null,
        };
      if (existing.workflow_run_id) {
        requireThat(Boolean(workflowEngine), 'workflow-engine-unavailable', 'workflow engine is not mounted for workflow-owned checkpoint');
        const wf = workflowEngine.getRun(principal, existing.workflow_run_id);
        requireThat(
          wf.checkpoint_id === cpId && wf.status === 'sleeping_awaiting_human',
          'checkpoint-workflow-mismatch',
          `checkpoint ${cpId} is not the active sleeping checkpoint for workflow ${existing.workflow_run_id}`,
        );
        const wfRes = await workflowEngine.resumeWorkflow(principal, existing.workflow_run_id, {
          currentHeadSha: liveGit.headSha,
          currentGitRef: liveGit.gitRef,
          allow_head_drift: input.allow_head_drift === true,
        });
        assistantTriage.autoResolveByDedupePrefix?.(principal, `wf:workflow_sleeping:${existing.workflow_run_id}:`, { state: 'promoted', promoted_ref: existing.workflow_run_id });
        assistantTriage.autoResolveByDedupePrefix?.(principal, `cp:${cpId}`, { state: 'promoted', promoted_ref: cpId });
        return { checkpoint: assistantTriage.getCheckpoint(principal, cpId), workflow: wfRes.workflow, delegated_to_workflow: true };
      }
      const resumed = await assistantTriage.resumeCheckpoint(principal, cpId, {
        currentHeadSha: liveGit.headSha,
        currentGitRef: liveGit.gitRef,
        allow_head_drift: input.allow_head_drift === true,
        budgetGuard: budgetLedger?.createExtensionPort?.(principal) ?? null,
        onResume: async (cp, { hold, retainHold } = {}) => {
          const prompt = cp.resume_prompt || `Resuming checkpoint: ${cp.title}`;
          const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
          if (cp.native_session_id && controller && typeof controller.resolveAgent === 'function') {
            await assertCheckpointNativeSessionScope({
              ctx, router, workspaces, hosts, projects, principal, getSessionPersistence,
              nativeSid: cp.native_session_id, expectedProjectId: cp.project_id, expectedEnvId: cp.environment_id,
              requireMounted: false, checkHost: true,
            });
            const relayed = await deliverSessionFollowup({
              ctx, router, workspaces, projects, store, principal,
              sessionPersistence: getSessionPersistence,
              targetSessionId: cp.native_session_id,
              message: prompt,
              actor: 'owner',
              signal,
            });
            return { mode: 'session_followup', ...relayed };
          }
          if (cp.environment_id && cp.resume_prompt && coordinator && typeof coordinator.dispatchAgentRun === 'function') {
            projects?.assertWorkspaceHostAllowed?.(principal, cp.environment_id, { workspaces, hosts });
            const { backend, model, hostId } = await resolveCheckpointDispatchTarget(principal, cp.environment_id, { workspaces, profiles, dshModelSync });
            const harness = resolveDispatchHarness(principal, { backend, environment_id: cp.environment_id }, { workspaces, profiles, daemons });
            let subBinding = null;
            const modelStr = String(model ?? '');
            const usesSub = !harness && (modelStr.startsWith('subscription/') || modelStr.startsWith('subscription:')
              || (['agy', 'claude-code', 'codex'].includes(backend) && (!modelStr || !modelStr.includes('/'))));
            if (typeof ensureFreshSubscription === 'function' && hostId && usesSub) {
              subBinding = (await ensureFreshSubscription(hostId, backend)) ?? null;
            }
            const opId = `hcp-resume:${cp.checkpoint_id}`;
            const sessionId = `hcp-${cp.checkpoint_id}`;
            let holdAttached = false;
            const attachRunHold = rid => {
              if (!rid || holdAttached) return;
              subBinding?.recordRun?.(rid);
              if (hold?.attachRun) {
                retainHold?.();
                hold.attachRun(rid);
                holdAttached = true;
              }
            };
            const run = await coordinator.dispatchAgentRun(principal, {
              op_id: opId,
              environment_id: cp.environment_id,
              session_id: sessionId,
              backend,
              ...(harness ? { harness } : {}),
              ...(model ? { model } : {}),
              prompt,
              label: `checkpoint:${cp.checkpoint_id}`,
              onRunRegistered: attachRunHold,
            });
            attachRunHold(run?.run_id);
            runLineage?.recordDispatched?.(principal, run, { label: `checkpoint:${cp.checkpoint_id}` });
            if (run?.run_id) saveRunPromptDigest(store ?? runLineage?.store, principal, run.run_id, prompt);
            return { mode: 'agent_dispatch', run_id: run?.run_id ?? null, environment_id: cp.environment_id, backend };
          }
          return { mode: 'acknowledged' };
        },
      });
      assistantTriage.autoResolveByDedupePrefix?.(principal, `cp:${cpId}`, { state: 'promoted', promoted_ref: cpId });
      return resumed;
    }
    case 'checkpoint.cancel': {
      requireThat(Boolean(assistantTriage), 'assistant-triage-unavailable', 'assistant triage service is not mounted');
      fields(input, ['checkpoint_id'], ['checkpoint_id']);
      const cpId = text(input.checkpoint_id, 'checkpoint_id', 128);
      const existing = assistantTriage.getCheckpoint(principal, cpId);
      if (existing.workflow_run_id && workflowEngine) {
        const wf = workflowEngine.getRun(principal, existing.workflow_run_id);
        requireThat(
          wf.checkpoint_id === cpId,
          'checkpoint-workflow-mismatch',
          `checkpoint ${cpId} is not owned by workflow ${existing.workflow_run_id}`,
        );
        const wfRes = await workflowEngine.cancelWorkflow(principal, existing.workflow_run_id);
        assistantTriage.autoResolveByDedupePrefix?.(principal, `wf:workflow_sleeping:${existing.workflow_run_id}:`, { state: 'dismissed' });
        assistantTriage.autoResolveByDedupePrefix?.(principal, `cp:${cpId}`, { state: 'dismissed' });
        return { checkpoint: assistantTriage.getCheckpoint(principal, cpId), workflow: wfRes.workflow, delegated_to_workflow: true };
      }
      const cancelled = assistantTriage.cancelCheckpoint(principal, cpId);
      assistantTriage.autoResolveByDedupePrefix?.(principal, `cp:${cpId}`, { state: 'dismissed' });
      return { checkpoint: cancelled };
    }
    default:
      return undefined;
  }
}
