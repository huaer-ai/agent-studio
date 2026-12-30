// Bridge delegating M6 Autopilot rules with `template.playbook_id` to Business Layer 2 WorkflowEngine (Q15, I15/I16).
// Pure Node, zero DSH dependency (N1). Does NOT write `autopilot_runs.state` directly (K4 FSM stays in autopilot-executor).
import { StudioError, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { AutopilotRunState } from '../schema.mjs';
import { WorkflowStatus } from './workflow-helpers.mjs';

/**
 * Execute an Autopilot trigger through the detached persistent Layer 2 WorkflowEngine.
 * Uses deterministic `op_id = ap:<apRunId>`, propagates cancellation, and returns a normalized outcome
 * for `autopilot-executor.mjs` to commit along legal `AutopilotRunState` edges.
 */
export async function runAutopilotViaWorkflow({
  workflowEngine, principal, rule, apRunId, envId, contextBlock = '', signal,
}) {
  requireThat(Boolean(workflowEngine && typeof workflowEngine.startWorkflow === 'function'), 'workflow-engine-unavailable', 'Layer 2 WorkflowEngine is not mounted for playbook-backed Autopilot rule');
  const playbookId = rule?.template?.playbook_id;
  requireThat(Boolean(playbookId), 'invalid-input', 'template.playbook_id is required');
  const goal = [rule.template.prompt, contextBlock].filter(Boolean).join('\n\n').slice(0, 4000);
  const started = await workflowEngine.startWorkflow(principal, {
    op_id: `ap:${apRunId}`,
    playbook_id: playbookId,
    ...(rule.template.project_id ? { project_id: rule.template.project_id } : {}),
    environment_id: envId,
    goal,
    ...(rule.template.workflow_inputs ? { inputs: rule.template.workflow_inputs } : {}),
  });
  const wfId = started?.workflow?.workflow_run_id;
  requireThat(Boolean(wfId), 'workflow-start-failed', 'WorkflowEngine did not return workflow_run_id');

  const onAbort = () => {
    void workflowEngine.cancelWorkflow?.(principal, wfId)?.catch(err => console.warn('autopilot workflow cancel skipped:', err?.message ?? err));
  };
  if (signal?.aborted) {
    onAbort();
    throw new StudioError('cancelled', 'autopilot run cancelled');
  }
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    if (typeof workflowEngine.waitForSettled === 'function') {
      await workflowEngine.waitForSettled(wfId);
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }

  const wf = workflowEngine.getRun(principal, wfId);
  const wfStatus = wf.status ?? wf.workflow_status;
  const lastStage = [...(wf.stages ?? [])].reverse().find(s => s.output_summary || s.error_message || s.verdict) ?? null;
  const note = lastStage?.output_summary || lastStage?.error_message || wf.error_message || '';
  const summary = [`[workflow:${wfId} playbook:${playbookId} status:${wfStatus}]`, wf.checkpoint_id ? `checkpoint:${wf.checkpoint_id}` : '', note]
    .filter(Boolean).join(' ').slice(0, 1200);

  if (wfStatus === WorkflowStatus.completed) {
    return { targetState: AutopilotRunState.completed, workflow_run_id: wfId, checkpoint_id: null, verdict: 'pass', summary, error_code: null };
  }
  if (wfStatus === WorkflowStatus.sleepingAwaitingHuman) {
    return { targetState: AutopilotRunState.awaitingHuman, workflow_run_id: wfId, checkpoint_id: wf.checkpoint_id ?? null, verdict: 'needs_human', summary, error_code: 'workflow-awaiting-human' };
  }
  if (wfStatus === WorkflowStatus.cancelled) {
    return { targetState: AutopilotRunState.cancelled, workflow_run_id: wfId, checkpoint_id: null, verdict: null, summary, error_code: 'cancelled' };
  }
  return { targetState: AutopilotRunState.failed, workflow_run_id: wfId, checkpoint_id: null, verdict: lastStage?.verdict ?? 'fail', summary, error_code: wf.error_code ?? 'workflow-failed' };
}
