// Server-side owner-only governance boundary shared across rpc-dispatch, phase1-rpc, and super-agent (I5, K6, Q16).
import { StudioError } from '../store.mjs';
import { auditRpcFailure } from './audit-hygiene.mjs';

export const OWNER_ONLY_GOVERNANCE_METHODS = Object.freeze(new Set([
  'profile.apply', 'profile.create', 'profile.update', 'profile.remove', 'profile.import',
  'profile.quick_setup', 'profile.test_provider',
  'credential.set', 'credential.unset',
  'host.register', 'host.profile', 'host.bootstrap_token', 'host.daemon.upgrade',
  'project.create', 'project.update', 'project.archive', 'project.bind_workspace', 'project.unbind_workspace',
  'playbook.register', 'playbook.import', 'playbook.remove', 'workflow.resume',
  'checkpoint.resume', 'memory.confirm', 'memory.remove', 'task.remove',
  'triage.config.set', 'triage.ingest', 'triage.promote', 'triage.digest.push',
  'assistant.home.bind', 'assistant.digest_schedule.set', 'assistant.patrol.set',
  'assistant.schedule.create', 'assistant.schedule.update', 'assistant.schedule.delete',
  'session.chat.send', 'session.chat.cancel', 'session.fork', 'mobile.pair.info',
  'mobile.channels.list', 'mobile.channels.save',
  'notify.channel.create', 'notify.channel.update', 'notify.channel.remove',
  'notify.channel.pause', 'notify.channel.resume',
  'notify.push.subscribe', 'notify.push.unsubscribe',
  'autopilot.create', 'autopilot.update', 'autopilot.remove', 'autopilot.pause', 'autopilot.resume',
  'session.policy.set', 'workspace.sandbox.rebuild',
  'workspace.scripts.run', 'workspace.scripts.save', 'workspace.scripts.remove', 'workspace.autocheck.set',
  'workspace.worktree.settle', 'pr.create', 'pr.merge', 'usage.budget.set',
  'pr.trigger_fix', 'pr.reset_budget', 'pr.resume', 'pr.unbind',
  'pr.thread.reply', 'pr.thread.resolve',
  'race.start', 'race.adopt', 'race.cancel', 'race.cleanup',
  'git.hunk.apply', 'git.checkpoint.restore',
  'state.backup.run', 'state.backup.verify', 'state.backup.remove', 'state.backup.schedule.set',
  'ops.backup', 'ops.restore',
]));

const PR_OWNER_ONLY_COMMANDS = new Set(['trigger_fix', 'reset_budget', 'resume', 'unbind']);

export function isOwnerOnlyGovernanceMethod(method, via) {
  if (OWNER_ONLY_GOVERNANCE_METHODS.has(method)) return true;
  if (via === 'orchestrator' && method === 'host.remove') return true;
  return false;
}

function rejectGovernance(method, code, message, { store, principal } = {}) {
  const err = new StudioError(code, message);
  if (store) {
    auditRpcFailure(store, {
      method: String(method || 'governance'),
      principal: principal ?? store.principal,
      code,
    });
    err.__governanceAudited = true;
  }
  throw err;
}

export function assertOwnerGovernanceAllowed(method, via, { store, principal, input, coordinator } = {}) {
  if (via !== 'mcp' && via !== 'orchestrator') return;
  if (isOwnerOnlyGovernanceMethod(method, via)) {
    rejectGovernance(
      method,
      'owner-only-governance',
      `governance mutation "${method}" is owner-only (desktop panel or CLI) and cannot be invoked via ${via} (I5/K6/Q16)`,
      { store, principal },
    );
  }
  const args = input && typeof input === 'object' ? input : {};
  if (method === 'agent.dispatch' && args.bypass_budget === true) {
    rejectGovernance(
      method,
      'owner-only-governance',
      `bypass_budget=true on agent.dispatch is owner-only and cannot be invoked via ${via} (Q16)`,
      { store, principal },
    );
  }
  if (method === 'agent.control' && args.command === 'input' && typeof args.run_id === 'string') {
    let target = null;
    try { target = coordinator?.get?.(principal ?? store?.principal, args.run_id) ?? null; } catch { target = null; }
    if (target?.pending_approval_id) {
      rejectGovernance(
        method,
        'approval-pending',
        `Run ${args.run_id} has pending approval ${target.pending_approval_id}; cannot send stdin input via ${via} until a human resolves the approval (#162)`,
        { store, principal },
      );
    }
  }
  if (method === 'autopilot.trigger' && typeof args.ap_run_id === 'string' && args.ap_run_id.trim()) {
    rejectGovernance(
      method,
      'owner-only-governance',
      `releasing awaiting_human Autopilot run "${args.ap_run_id}" is owner-only and cannot be invoked via ${via} (#162)`,
      { store, principal },
    );
  }
  if (method === 'pr.control' && PR_OWNER_ONLY_COMMANDS.has(args.command)) {
    rejectGovernance(
      method,
      'owner-only-governance',
      `pr.control "${args.command}" is owner-only and cannot be invoked via ${via} (#162/M4)`,
      { store, principal },
    );
  }
  if (method === 'pr.bind' && args.policy && typeof args.policy === 'object') {
    const p = args.policy;
    if (p.push_policy === 'auto_push_worktree' || p.auto_push_on_fix === true || p.auto_react_trusted_reviewers === true
      || p.trusted_reviewers !== undefined || p.max_auto_rounds !== undefined || p.protected_paths !== undefined
      || p.api_route === 'central_direct') {
      rejectGovernance(
        method,
        'owner-only-governance',
        `PR automation policy escalation on pr.bind is owner-only and cannot be invoked via ${via} (#162/M4)`,
        { store, principal },
      );
    }
  }
}
