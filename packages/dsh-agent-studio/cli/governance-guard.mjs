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
  'triage.config.set', 'triage.promote', 'triage.digest.push',
  'assistant.home.bind', 'assistant.digest_schedule.set', 'assistant.patrol.set',
  'notify.channel.create', 'notify.channel.update', 'notify.channel.remove',
  'notify.channel.pause', 'notify.channel.resume',
  'notify.push.subscribe', 'notify.push.unsubscribe',
  'autopilot.create', 'autopilot.update', 'autopilot.remove', 'autopilot.pause', 'autopilot.resume',
  'session.policy.set', 'workspace.sandbox.rebuild',
  'workspace.scripts.run', 'workspace.scripts.save', 'workspace.scripts.remove', 'workspace.autocheck.set',
  'workspace.worktree.settle', 'pr.create', 'pr.merge', 'usage.budget.set',
  'ops.backup', 'ops.restore',
]));

export function isOwnerOnlyGovernanceMethod(method, via) {
  if (OWNER_ONLY_GOVERNANCE_METHODS.has(method)) return true;
  if (via === 'orchestrator' && method === 'host.remove') return true;
  return false;
}

export function assertOwnerGovernanceAllowed(method, via, { store, principal } = {}) {
  if (via !== 'mcp' && via !== 'orchestrator') return;
  if (!isOwnerOnlyGovernanceMethod(method, via)) return;
  const err = new StudioError(
    'owner-only-governance',
    `governance mutation "${method}" is owner-only (desktop panel or CLI) and cannot be invoked via ${via} (I5/K6/Q16)`,
  );
  if (store) {
    auditRpcFailure(store, {
      method: String(method || 'governance'),
      principal: principal ?? store.principal,
      code: 'owner-only-governance',
    });
    err.__governanceAudited = true;
  }
  throw err;
}
