// Owner RPC & Layer 2 orchestrator handlers for Phase B M4 PR / CI / Review Comment Reactions (`pr.*`).
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { attachTaskArtifact, validateTaskArtifactLink } from './assistant-tasks-rpc.mjs';
import { parseForgeRemote } from './pr-delivery.mjs';

const CONTROL_ALIASES = new Map([
  ['pr.pause', 'pause'],
  ['pr.resume', 'resume'],
  ['pr.reset_budget', 'reset_budget'],
  ['pr.trigger_fix', 'trigger_fix'],
  ['pr.sync_now', 'sync_now'],
  ['pr.unbind', 'unbind'],
]);

async function inferRemoteForBind(principal, envId, { workspaces, git, signal }) {
  if (!git || !workspaces?.get) return null;
  let ws = null;
  try { ws = workspaces.get(principal, envId); } catch (err) {
    console.warn('agent-studio: pr.bind workspace lookup skipped:', err?.message ?? err);
    return null;
  }
  if (!ws || ws.state !== EnvironmentState.ready || ws.connection?.state !== ChannelState.connected) return null;
  try {
    const gitSvc = git.for(ws.anchor_path);
    if (typeof gitSvc?.run !== 'function') return null;
    const opts = { cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 16 * 1024, signal };
    const remoteRes = await gitSvc.run([gitSvc.git || 'git', ...BASE_CONFIG, 'remote', 'get-url', 'origin'], opts);
    const parsed = remoteRes.exitCode === 0 ? parseForgeRemote(remoteRes.stdout) : null;
    const brRes = await gitSvc.run([gitSvc.git || 'git', ...BASE_CONFIG, 'rev-parse', '--abbrev-ref', 'HEAD'], opts);
    const branch = brRes.exitCode === 0 ? brRes.stdout.trim() : '';
    return { ...(parsed || {}), ...(branch && branch !== 'HEAD' ? { branch } : {}) };
  } catch (err) {
    console.warn('agent-studio: pr.bind remote inference skipped:', err?.message ?? err);
    return null;
  }
}

export async function dispatchPrRpc(method, input, signal, principal, { prReactions, assistantTasks, projects, workspaces, git = null, via = null }) {
  if (!method.startsWith('pr.')) return undefined;
  requireThat(Boolean(prReactions), 'pr-reactions-unavailable', 'PR reaction service is not mounted');

  if (method === 'pr.bind') {
    fields(input, ['environment_id', 'workspace_id', 'task_id', 'provider', 'host', 'repo', 'pr_number', 'pr_url', 'branch', 'policy'], []);
    const envId = text(input.environment_id ?? input.workspace_id, 'environment_id');
    const taskId = input.task_id ? text(input.task_id, 'task_id', 128) : null;
    if (taskId) validateTaskArtifactLink(principal, { taskId, environmentId: envId, assistantTasks, projects, workspaces });
    const needsRemote = !input.pr_url && (!input.host || !input.repo);
    const inferred = needsRemote ? await inferRemoteForBind(principal, envId, { workspaces, git, signal }) : null;
    const provider = input.provider !== undefined ? text(input.provider, 'provider', 20) : inferred?.provider;
    const host = input.host !== undefined ? text(input.host, 'host', 256) : inferred?.host;
    const repo = input.repo !== undefined ? text(input.repo, 'repo', 300) : inferred?.repo;
    const branch = input.branch !== undefined ? text(input.branch, 'branch', 200) : (!input.pr_url && input.pr_number === undefined ? inferred?.branch : undefined);
    const bound = await prReactions.bind(principal, {
      environment_id: envId,
      ...(provider ? { provider } : {}),
      ...(host ? { host } : {}),
      ...(repo ? { repo } : {}),
      ...(input.pr_number !== undefined ? { pr_number: input.pr_number } : {}),
      ...(input.pr_url !== undefined ? { pr_url: text(input.pr_url, 'pr_url', 512) } : {}),
      ...(branch ? { branch } : {}),
      ...(input.policy !== undefined ? { policy: input.policy } : {}),
    }, { signal });
    if (taskId && bound?.binding_id) {
      attachTaskArtifact(principal, { taskId, field: 'pr_binding_id', value: bound.binding_id, environmentId: envId, assistantTasks, projects, workspaces, via });
    }
    return bound;
  }

  if (method === 'pr.list') {
    fields(input ?? {}, ['environment_id', 'workspace_id', 'include_closed']);
    const envId = input?.environment_id ?? input?.workspace_id;
    return prReactions.list(principal, {
      ...(envId !== undefined ? { environment_id: text(envId, 'environment_id') } : {}),
      include_closed: input?.include_closed === true,
    });
  }

  if (method === 'pr.get') {
    fields(input, ['binding_id'], ['binding_id']);
    return prReactions.get(principal, text(input.binding_id, 'binding_id'));
  }

  if (method === 'pr.events') {
    fields(input, ['binding_id', 'limit'], ['binding_id']);
    return prReactions.listEvents(principal, text(input.binding_id, 'binding_id'), {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }

  if (method === 'pr.control') {
    fields(input, ['binding_id', 'command', 'max_auto_rounds'], ['binding_id', 'command']);
    return prReactions.control(principal, text(input.binding_id, 'binding_id'), {
      command: text(input.command, 'command', 40),
      ...(input.max_auto_rounds !== undefined ? { max_auto_rounds: input.max_auto_rounds } : {}),
    }, { signal });
  }

  if (CONTROL_ALIASES.has(method)) {
    const command = CONTROL_ALIASES.get(method);
    fields(input, ['binding_id', 'max_auto_rounds'], ['binding_id']);
    return prReactions.control(principal, text(input.binding_id, 'binding_id'), {
      command,
      ...(input.max_auto_rounds !== undefined ? { max_auto_rounds: input.max_auto_rounds } : {}),
    }, { signal });
  }

  throw new StudioError('unknown-method', `unknown PR RPC method: ${method}`);
}
