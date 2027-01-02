// Owner RPC dispatcher for Phase B · M6 Autopilot & Read-Only Verifier, plus unified Phase B router.
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { dispatchPrRpc } from './pr-rpc.mjs';
import { dispatchPreviewRpc } from './preview-rpc.mjs';
import { dispatchNotifyRpc } from './notify-rpc.mjs';

const RULE_FIELDS = [
  'name', 'trigger_kind', 'schedule_expr', 'timezone', 'webhook_provider', 'webhook_secret_ref',
  'filter', 'target_host_id', 'target_repo_root', 'target_env_id', 'template_kind', 'template',
  'approval_timeout_sec', 'approval_on_timeout', 'max_concurrent_runs', 'daily_run_cap',
  'min_interval_sec', 'paused',
];

export async function dispatchAutopilotRpc(method, input, signal, principal, { autopilot, dshModelSync } = {}) {
  requireThat(Boolean(autopilot), 'autopilot-unavailable', 'autopilot runtime is not enabled');
  switch (method) {
    case 'autopilot.create':
      fields(input, RULE_FIELDS, ['name']);
      return autopilot.createRule(principal, input);
    case 'autopilot.update':
      fields(input, ['rule_id', ...RULE_FIELDS], ['rule_id']);
      return autopilot.updateRule(principal, text(input.rule_id, 'rule_id'), input);
    case 'autopilot.list':
      fields(input, []);
      return autopilot.listRules(principal);
    case 'autopilot.get':
      fields(input, ['rule_id'], ['rule_id']);
      return autopilot.getRule(principal, text(input.rule_id, 'rule_id'));
    case 'autopilot.pause':
      fields(input, ['rule_id'], ['rule_id']);
      return autopilot.pauseRule(principal, text(input.rule_id, 'rule_id'));
    case 'autopilot.resume':
      fields(input, ['rule_id'], ['rule_id']);
      return autopilot.resumeRule(principal, text(input.rule_id, 'rule_id'));
    case 'autopilot.remove':
      fields(input, ['rule_id'], ['rule_id']);
      return autopilot.removeRule(principal, text(input.rule_id, 'rule_id'));
    case 'autopilot.trigger':
      fields(input, ['rule_id', 'ap_run_id', 'context']);
      requireThat(Boolean(input.rule_id || input.ap_run_id), 'missing-field', 'rule_id or ap_run_id');
      return autopilot.triggerManual(principal, {
        ...(input.rule_id ? { rule_id: text(input.rule_id, 'rule_id') } : {}),
        ...(input.ap_run_id ? { ap_run_id: text(input.ap_run_id, 'ap_run_id') } : {}),
        ...(input.context !== undefined ? { context: text(input.context, 'context', 4000) } : {}),
      });
    case 'autopilot.runs':
      fields(input, ['rule_id', 'limit']);
      return autopilot.listRuns(principal, {
        ...(input.rule_id ? { rule_id: text(input.rule_id, 'rule_id') } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    case 'autopilot.cancel_run':
      fields(input, ['ap_run_id'], ['ap_run_id']);
      return autopilot.cancelRun(principal, text(input.ap_run_id, 'ap_run_id'));
    case 'verifier.run':
      fields(input, [
        'workspace_id', 'host_id', 'workspace_root', 'image', 'backend', 'model',
        'prompt', 'approval_timeout_sec', 'approval_on_timeout', 'retain_on_fail',
      ]);
      if (!input?.model && dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
        await dshModelSync.refresh().catch(err => console.warn('verifier.run dshModelSync refresh skipped:', err?.message ?? err));
      }
      return autopilot.runStandaloneVerifier(principal, input, { signal });
    default:
      throw new StudioError('unknown-method', `unknown autopilot RPC method: ${method}`);
  }
}

export function isPhaseBRpc(method) {
  return method.startsWith('pr.') || method.startsWith('preview.') || method.startsWith('autopilot.') || method === 'verifier.run' || method.startsWith('notify.');
}

export async function dispatchPhaseBRpc(method, input, signal, principal, { prReactions, previews, autopilot, notify, dshModelSync, assistantTasks, projects, workspaces, git, via = null }) {
  if (method.startsWith('pr.')) return dispatchPrRpc(method, input, signal, principal, { prReactions, assistantTasks, projects, workspaces, git, via });
  if (method.startsWith('preview.')) return dispatchPreviewRpc(method, input, signal, principal, { previews });
  if (method.startsWith('notify.')) return dispatchNotifyRpc(method, input, signal, principal, { notify });
  return dispatchAutopilotRpc(method, input, signal, principal, { autopilot, dshModelSync });
}
