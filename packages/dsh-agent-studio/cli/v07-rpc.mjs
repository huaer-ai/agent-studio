// v0.7 Owner RPC handlers: M8 Declarative Harnesses, D6-B Persistent Run History/Replay/Diff, and Safe Batch Worktree Prune.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { isUnderAnchorsRoot } from './rpc-validators.mjs';
import {
  HARNESS_PRESETS, listAvailableHarnesses, resolveHarnessForDispatch,
} from '../profiles/harness-presets.mjs';
import { computeWorkspaceDiffSummary } from './run-journal.mjs';
import { aggregateFleetUsage } from './run-usage.mjs';
import { worktreeStatusOnTarget } from '../git/worktree-ops.mjs';
import { createWorkspaceCheckpoint, diffWorkspaceCheckpoint, listWorkspaceCheckpoints, restoreWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { suggestCommitMessage } from '../git/commit-suggest.mjs';
import {
  discoverProjectScripts, discoverWorkspacePorts, loadEffectiveSavedScripts, loadSavedScripts, removeWorkspaceScript,
  resolveServingWorkspace, saveWorkspaceScript, sharedScriptRunner,
} from './workspace-scripts.mjs';
import { createPullRequest, draftPullRequest, fetchPrCiLogs, mergePullRequest } from './pr-delivery.mjs';
import { STUDIO_UX_RPC_METHODS, dispatchStudioUxRpc, isStudioUxRpc } from './studio-ux-rpc.mjs';
import { buildSuperAgentResumeSummary } from './super-agent-cockpit.mjs';

export const V07_RPC_METHODS = new Set([
  'harness.presets',
  'harness.list',
  'agent.history',
  'agent.replay',
  'agent.mark_read',
  'agent.diff',
  'agent.usage',
  'workspace.worktree.batch_remove',
  'git.checkpoint.create',
  'git.checkpoint.list',
  'git.checkpoint.diff',
  'git.checkpoint.restore',
  'git.suggest_commit',
  'workspace.ports',
  'workspace.scripts.list',
  'workspace.scripts.save',
  'workspace.scripts.remove',
  'workspace.scripts.run',
  'workspace.scripts.stop',
  'pr.draft',
  'pr.create',
  'pr.ci_logs',
  'pr.merge',
  'super_agent.status',
  'super_agent.resume',
  'super_agent.ensure_workspace',
  ...STUDIO_UX_RPC_METHODS,
]);

export const isV07Rpc = method => V07_RPC_METHODS.has(method);

/**
 * Resolve optional M8 declarative HarnessSpec for `agent.dispatch` when backend matches `harness:<id>`.
 * Fails closed if the harness is undefined or if a connected host daemon explicitly lacks `harness_support`.
 */
export function resolveDispatchHarness(principal, input, { workspaces, profiles, daemons } = {}) {
  const backend = typeof input?.backend === 'string' ? input.backend : '';
  if (!backend.startsWith('harness:')) return null;
  let profileContent = null;
  let hostId = null;
  if (workspaces && input?.environment_id) {
    try {
      const ws = workspaces.get(principal, input.environment_id);
      hostId = ws?.host_id ?? null;
      if (hostId && profiles?.assignedForExecution) {
        profileContent = profiles.assignedForExecution(principal, hostId)?.content ?? null;
      }
    } catch (err) {
      // Let coordinator.dispatchAgentRun report canonical environment errors unless profile lookup threw a domain error
      if (err?.code && err.code !== 'workspace-not-found') throw err;
    }
  }
  const harness = resolveHarnessForDispatch(backend, profileContent);
  if (hostId && daemons?.getClient) {
    const client = daemons.getClient(hostId);
    const info = client?.sandboxInfo ?? client?.lastInfo ?? null;
    if (info && info.harness_support !== true) {
      throw new StudioError('daemon-harness-unsupported', 'host daemon does not advertise M8 harness_support; upgrade host daemon');
    }
  }
  return harness;
}

async function handleBatchRemoveWorktrees(principal, input, signal, { workspaces, daemons, git, transfers, coordinator, runLineage, store }) {
  fields(input, ['workspace_ids', 'host_id', 'dry_run', 'force'], []);
  const dryRun = input.dry_run === true;
  const force = input.force === true;
  const filterHost = input.host_id !== undefined ? text(input.host_id, 'host_id') : null;
  let filterIds = null;
  if (input.workspace_ids !== undefined) {
    requireThat(Array.isArray(input.workspace_ids) && input.workspace_ids.length <= 100, 'invalid-input', 'workspace_ids must be an array of at most 100 IDs');
    filterIds = new Set(input.workspace_ids.map(v => text(v, 'workspace_ids')));
  }

  const allWs = workspaces.list(principal, { include_failed: true });
  const activeRuns = coordinator?.list?.(principal) ?? [];
  const activeEnvs = new Set(activeRuns.filter(r => r.state === RunState.running).map(r => r.environment_id));

  const eligible = [];
  const skipped = [];
  for (const ws of allWs) {
    if (signal?.aborted) throw new StudioError('cancelled', 'batch worktree remove aborted');
    if (filterHost && ws.host_id !== filterHost) continue;
    if (filterIds && !filterIds.has(ws.workspace_id)) continue;
    if (!ws.worktree) {
      if (filterIds) skipped.push({ workspace_id: ws.workspace_id, name: ws.name, reason: 'not-a-worktree' });
      continue;
    }
    if (activeEnvs.has(ws.workspace_id)) {
      skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: 'active-run' });
      continue;
    }
    let st = null;
    const connected = ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected;
    try {
      if (connected && git) {
        st = await worktreeStatusOnTarget(git.for(ws.anchor_path), {
          baseCommit: ws.worktree.base_commit,
          baseRef: ws.worktree.base_ref,
          hasUpstream: ws.worktree.has_upstream === true,
          upstreamUrl: ws.worktree.upstream_url ?? null,
          signal,
        });
      } else {
        const daemon = daemons?.getClient?.(ws.host_id);
        if (daemon && typeof daemon.worktreeStatus === 'function') {
          st = await daemon.worktreeStatus(ws.workspace_id, { signal });
        }
      }
    } catch (err) {
      if (!force) {
        skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: err?.code || 'status-unavailable' });
        continue;
      }
    }
    if (!force) {
      if (!st) {
        skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: 'status-unavailable' });
        continue;
      }
      if (st.tampered) {
        skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: 'tampered' });
        continue;
      }
      if (st.dirty) {
        skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: 'dirty' });
        continue;
      }
      if ((st.ahead ?? 0) > 0) {
        skipped.push({ workspace_id: ws.workspace_id, name: ws.name, branch: ws.worktree.branch, reason: 'unpushed' });
        continue;
      }
    }
    eligible.push({
      workspace_id: ws.workspace_id,
      name: ws.name,
      host_id: ws.host_id,
      branch: ws.worktree.branch,
      dirty: Boolean(st?.dirty),
      ahead: st?.ahead ?? 0,
      anchor_path: ws.anchor_path,
    });
  }

  if (dryRun) {
    return {
      dry_run: true,
      eligible: eligible.map(({ anchor_path: _a, ...rest }) => rest),
      skipped,
      removed: [],
      failed: [],
    };
  }

  const removed = [];
  const failed = [];
  for (const item of eligible) {
    if (signal?.aborted) throw new StudioError('cancelled', 'batch worktree remove aborted');
    const liveNow = coordinator?.list?.(principal, { environment_id: item.workspace_id }) ?? [];
    if (liveNow.some(r => r.environment_id === item.workspace_id && r.state === RunState.running)) {
      skipped.push({ workspace_id: item.workspace_id, name: item.name, branch: item.branch, reason: 'active-run' });
      continue;
    }
    try {
      await workspaces.remove(principal, item.workspace_id, { force });
      git?.forget?.(item.anchor_path);
      transfers?.forget?.(item.anchor_path, item.workspace_id);
      coordinator?.pruneWorkspace?.(item.workspace_id);
      runLineage?.pruneWorkspace?.(item.workspace_id);
      removed.push({ workspace_id: item.workspace_id, name: item.name, branch: item.branch });
    } catch (err) {
      if (err?.code === 'workspace-in-use') {
        skipped.push({ workspace_id: item.workspace_id, name: item.name, branch: item.branch, reason: 'active-run' });
      } else {
        failed.push({ workspace_id: item.workspace_id, name: item.name, code: err?.code ?? 'remove-failed', message: err?.message ?? String(err) });
      }
    }
  }
  store?.audit?.(principal, 'workspace.worktree.batch_remove', filterHost ?? 'all', 'done', {
    force, removed: removed.length, skipped: skipped.length, failed: failed.length,
  });
  return { dry_run: false, eligible: removed, removed, skipped, failed };
}

export async function dispatchV07Rpc(method, input, signal, principal, deps) {
  if (isStudioUxRpc(method)) return dispatchStudioUxRpc(method, input, signal, principal, deps);
  const { hosts, workspaces, profiles, daemons, git, transfers, coordinator, runLineage, store } = deps;
  const journal = runLineage?.journal ?? null;

  switch (method) {
    case 'harness.presets': {
      fields(input, []);
      return { presets: Object.values(HARNESS_PRESETS) };
    }
    case 'harness.list': {
      fields(input, ['host_id', 'profile_id']);
      let profileContent = null;
      let hostTools = {};
      if (input.host_id !== undefined) {
        const host = hosts?.get?.(principal, text(input.host_id, 'host_id'));
        hostTools = host?.tools ?? {};
        profileContent = profiles?.assignedForExecution?.(principal, host.host_id)?.content ?? null;
      }
      if (input.profile_id !== undefined) {
        profileContent = profiles?.get?.(principal, text(input.profile_id, 'profile_id'))?.content ?? null;
      }
      return { harnesses: listAvailableHarnesses(profileContent, hostTools) };
    }
    case 'agent.history': {
      fields(input, ['environment_id', 'session_id', 'parent_session_id', 'parent_run_id', 'root_run_id', 'state', 'include_read', 'limit', 'tree']);
      requireThat(Boolean(journal?.hasTables()), 'journal-unavailable', 'run journal tables are not initialized');
      const liveRunningIds = new Set((coordinator?.list?.(principal) ?? []).filter(r => r?.state === RunState.running).map(r => r.run_id));
      try { journal.reconcileStaleRunning?.(principal, liveRunningIds); }
      catch (err) { console.warn('agent.history reconcileStaleRunning skipped:', err?.message ?? err); }
      const opts = {
        ...(input.environment_id !== undefined ? { environment_id: text(input.environment_id, 'environment_id') } : {}),
        ...(input.session_id !== undefined ? { session_id: text(input.session_id, 'session_id') } : {}),
        ...(input.parent_session_id !== undefined ? { parent_session_id: text(input.parent_session_id, 'parent_session_id') } : {}),
        ...(input.parent_run_id !== undefined ? { parent_run_id: text(input.parent_run_id, 'parent_run_id') } : {}),
        ...(input.root_run_id !== undefined ? { root_run_id: text(input.root_run_id, 'root_run_id') } : {}),
        ...(input.state !== undefined ? { state: text(input.state, 'state', 32) } : {}),
        ...(input.include_read !== undefined ? { include_read: input.include_read !== false } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      if (input.tree === true) return journal.getTree(principal, opts);
      return { runs: journal.listHistory(principal, opts) };
    }
    case 'agent.replay': {
      fields(input, ['run_id', 'after_seq', 'limit'], ['run_id']);
      requireThat(Boolean(journal?.hasTables()), 'journal-unavailable', 'run journal tables are not initialized');
      return journal.replayEvents(principal, text(input.run_id, 'run_id'), {
        after_seq: input.after_seq ?? 0,
        limit: input.limit ?? 200,
      });
    }
    case 'agent.mark_read': {
      fields(input, ['run_id', 'read'], ['run_id']);
      requireThat(Boolean(journal?.hasTables()), 'journal-unavailable', 'run journal tables are not initialized');
      const updated = journal.markRead(principal, text(input.run_id, 'run_id'), input.read !== false);
      return { run: updated };
    }
    case 'agent.diff': {
      fields(input, ['run_id', 'workspace_id', 'refresh']);
      requireThat(Boolean(input.run_id || input.workspace_id), 'missing-field', 'run_id or workspace_id is required');
      let runId = input.run_id ? text(input.run_id, 'run_id') : null;
      let envId = input.workspace_id ? text(input.workspace_id, 'workspace_id') : null;
      let cached = null;
      if (runId) {
        const hist = journal?.hasTables() ? journal.getRun(principal, runId) : null;
        if (!hist && coordinator) {
          const live = coordinator.get(principal, runId);
          if (envId) requireThat(live.environment_id === envId, 'invalid-input', 'run_id does not belong to workspace_id');
          envId = live.environment_id;
        } else if (hist) {
          if (envId) requireThat(hist.environment_id === envId, 'invalid-input', 'run_id does not belong to workspace_id');
          envId = hist.environment_id;
          cached = hist.diff_summary ?? null;
        } else {
          throw new StudioError('run-not-found', `run ${runId} not found`);
        }
      }
      if (cached && input.refresh !== true) {
        return { ...(runId ? { run_id: runId } : {}), workspace_id: envId, cached: true, diff_summary: cached };
      }
      requireThat(Boolean(envId), 'workspace-not-found', 'cannot resolve workspace for run diff');
      const ws = workspaces.get(principal, envId);
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to compute diff');
      const summary = await computeWorkspaceDiffSummary(git.for(ws.anchor_path), { signal });
      if (runId && journal?.hasTables()) journal.saveDiffSummary(principal, runId, summary);
      return { ...(runId ? { run_id: runId } : {}), workspace_id: envId, cached: false, diff_summary: summary };
    }
    case 'agent.usage': {
      fields(input, ['run_id', 'environment_id', 'host_id', 'limit']);
      if (input.run_id !== undefined) {
        const runId = text(input.run_id, 'run_id');
        const hist = journal?.hasTables() ? journal.getRun(principal, runId) : null;
        if (hist) return { run_id: runId, run: hist, usage_summary: hist.usage_summary };
        if (coordinator) {
          const live = runLineage ? runLineage.decorateRun(coordinator.get(principal, runId)) : coordinator.get(principal, runId);
          return { run_id: runId, run: live, usage_summary: live.usage_summary ?? null };
        }
        throw new StudioError('run-not-found', `run ${runId} not found`);
      }
      const envFilter = input.environment_id !== undefined ? text(input.environment_id, 'environment_id') : undefined;
      const hostFilter = input.host_id !== undefined ? text(input.host_id, 'host_id') : undefined;
      const histRuns = journal?.hasTables()
        ? journal.listHistory(principal, { environment_id: envFilter, host_id: hostFilter, limit: input.limit ?? 200 })
        : [];
      const byId = new Map(histRuns.map(r => [r.run_id, r]));
      const liveList = coordinator?.list ? (runLineage ? runLineage.decorateRuns(coordinator.list(principal)) : coordinator.list(principal)) : [];
      for (const r of liveList) {
        if (envFilter && r.environment_id !== envFilter) continue;
        if (hostFilter && r.host_id !== hostFilter) continue;
        if (!byId.has(r.run_id)) byId.set(r.run_id, r);
      }
      const merged = [...byId.values()];
      return { totals: aggregateFleetUsage(merged), runs: merged };
    }
    case 'workspace.worktree.batch_remove':
      return handleBatchRemoveWorktrees(principal, input, signal, deps);
    case 'git.checkpoint.list': {
      fields(input, ['workspace_id'], ['workspace_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      return { workspace_id: ws.workspace_id, checkpoints: listWorkspaceCheckpoints(store, ws.workspace_id) };
    }
    case 'git.checkpoint.create': {
      fields(input, ['workspace_id', 'label'], ['workspace_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to create a checkpoint');
      const label = input.label !== undefined ? text(input.label, 'label', 120) : '';
      const checkpoint = await createWorkspaceCheckpoint(git.for(ws.anchor_path), store, ws.workspace_id, { label, auto: false, signal });
      store?.audit?.(principal, 'git.checkpoint.create', ws.workspace_id, 'done', { checkpoint_id: checkpoint.id, oid: checkpoint.short_oid });
      return { workspace_id: ws.workspace_id, checkpoint, checkpoints: listWorkspaceCheckpoints(store, ws.workspace_id) };
    }
    case 'git.checkpoint.diff': {
      fields(input, ['workspace_id', 'checkpoint_id'], ['workspace_id', 'checkpoint_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to diff a checkpoint');
      const res = await diffWorkspaceCheckpoint(git.for(ws.anchor_path), store, ws.workspace_id, { checkpoint_id: text(input.checkpoint_id, 'checkpoint_id', 64), signal });
      return { workspace_id: ws.workspace_id, ...res };
    }
    case 'git.checkpoint.restore': {
      fields(input, ['workspace_id', 'checkpoint_id', 'confirm'], ['workspace_id', 'checkpoint_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to restore a checkpoint');
      const res = await restoreWorkspaceCheckpoint(git.for(ws.anchor_path), store, ws.workspace_id, {
        checkpoint_id: text(input.checkpoint_id, 'checkpoint_id', 64),
        confirm: input.confirm === true,
        signal,
      });
      store?.audit?.(principal, 'git.checkpoint.restore', ws.workspace_id, 'done', { checkpoint_id: res.restored.id, backup_id: res.backup_checkpoint.id });
      return { workspace_id: ws.workspace_id, ...res };
    }
    case 'git.suggest_commit': {
      fields(input, ['workspace_id'], ['workspace_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to suggest a commit message');
      return { workspace_id: ws.workspace_id, ...(await suggestCommitMessage(git.for(ws.anchor_path), { signal })) };
    }
    case 'workspace.ports': {
      fields(input, ['workspace_id'], ['workspace_id']);
      const { ws, entry } = resolveServingWorkspace(principal, text(input.workspace_id, 'workspace_id'), { workspaces, router: deps.router });
      const ports = await discoverWorkspacePorts(entry, { workspaceId: ws.workspace_id, runner: deps.scriptRunner ?? sharedScriptRunner, signal });
      return { workspace_id: ws.workspace_id, ports };
    }
    case 'workspace.scripts.list': {
      fields(input, ['workspace_id'], ['workspace_id']);
      const { ws, entry } = resolveServingWorkspace(principal, text(input.workspace_id, 'workspace_id'), { workspaces, router: deps.router });
      const detected = await discoverProjectScripts(entry, { signal });
      const saved = loadEffectiveSavedScripts(store, ws, { workspaces, principal });
      const runner = deps.scriptRunner ?? sharedScriptRunner;
      return { workspace_id: ws.workspace_id, scripts: [...saved, ...detected], runs: runner.list(ws.workspace_id) };
    }
    case 'workspace.scripts.save': {
      fields(input, ['workspace_id', 'id', 'name', 'command', 'preview_port', 'run_on_worktree'], ['workspace_id', 'name', 'command']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      const saved = saveWorkspaceScript(store, ws.workspace_id, input);
      return { workspace_id: ws.workspace_id, script: saved, scripts: loadSavedScripts(store, ws.workspace_id) };
    }
    case 'workspace.scripts.remove': {
      fields(input, ['workspace_id', 'script_id'], ['workspace_id', 'script_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      return { workspace_id: ws.workspace_id, ...removeWorkspaceScript(store, ws.workspace_id, text(input.script_id, 'script_id', 64)) };
    }
    case 'workspace.scripts.run': {
      fields(input, ['workspace_id', 'script_id', 'name', 'command', 'preview_port'], ['workspace_id', 'command']);
      const { ws, entry } = resolveServingWorkspace(principal, text(input.workspace_id, 'workspace_id'), { workspaces, router: deps.router });
      const runner = deps.scriptRunner ?? sharedScriptRunner;
      const run = runner.start(entry, {
        workspace_id: ws.workspace_id,
        script_id: input.script_id ? text(input.script_id, 'script_id', 64) : '',
        name: input.name ? text(input.name, 'name', 64) : text(input.command, 'command', 64),
        command: text(input.command, 'command', 1000),
        preview_port: input.preview_port ?? null,
      });
      store?.audit?.(principal, 'workspace.scripts.run', ws.workspace_id, 'started', { run_id: run.run_id, name: run.name });
      return run;
    }
    case 'workspace.scripts.stop': {
      fields(input, ['run_id'], ['run_id']);
      const runner = deps.scriptRunner ?? sharedScriptRunner;
      return runner.stop(text(input.run_id, 'run_id', 64));
    }
    case 'pr.draft': {
      fields(input, ['workspace_id'], ['workspace_id']);
      const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected');
      return { workspace_id: ws.workspace_id, ...(await draftPullRequest(git.for(ws.anchor_path), { ws, store, signal })) };
    }
    case 'pr.create': {
      fields(input, ['workspace_id', 'environment_id', 'title', 'body', 'base', 'branch', 'draft', 'push'], []);
      return createPullRequest(principal, input, { workspaces, profiles, git, prReactions: deps.prReactions, getCredentialProvider: deps.getCredentialProvider, store, fetchImpl: deps.fetchImpl, signal });
    }
    case 'pr.ci_logs': {
      fields(input, ['binding_id'], ['binding_id']);
      return fetchPrCiLogs(principal, input, { workspaces, profiles, prReactions: deps.prReactions, signal });
    }
    case 'pr.merge': {
      fields(input, ['binding_id', 'expected_head_sha', 'method', 'confirm'], ['binding_id', 'expected_head_sha']);
      return mergePullRequest(principal, input, { workspaces, profiles, prReactions: deps.prReactions, getCredentialProvider: deps.getCredentialProvider, store, fetchImpl: deps.fetchImpl, signal });
    }
    case 'super_agent.status': {
      fields(input, []);
      if (typeof deps.getSuperAgentStatus === 'function') return deps.getSuperAgentStatus(principal);
      return { preset_id: 'super-agent', registered: false, approval_self_allow: false, central_host_writes: false };
    }
    case 'super_agent.resume': {
      fields(input, ['limit']);
      const limit = input.limit === undefined ? 30 : Math.max(1, Math.min(100, Math.round(Number(input.limit) || 30)));
      return buildSuperAgentResumeSummary(principal, { hosts, workspaces, coordinator, runLineage, prReactions: deps.prReactions, getSuperAgentStatus: deps.getSuperAgentStatus, limit });
    }
    case 'super_agent.ensure_workspace': {
      fields(input, []);
      const registry = deps.ctx?.workspaceRegistry;
      requireThat(Boolean(registry && typeof registry.list === 'function'), 'workspace-registry-unavailable', 'dsh workspaceRegistry is not mounted');
      const studioRows = workspaces?.list?.(principal, { include_failed: true }) ?? [];
      const studioDshIds = new Set(studioRows.map(w => w?.dsh_workspace_id).filter(Boolean));
      const anchorsRoot = workspaces?.anchorsRoot ?? '';
      const existing = (registry.list() ?? []).find(item => {
        const id = item?.id ?? item?.workspaceId;
        const cwd = item?.cwd ?? item?.root ?? item?.path ?? '';
        return Boolean(id) && !studioDshIds.has(id) && (!cwd || !isUnderAnchorsRoot(anchorsRoot, cwd));
      });
      if (existing) return { dsh_workspace_id: existing.id ?? existing.workspaceId, created: false };
      const rootDir = typeof store?.path === 'string' && store.path.length > 0 ? dirname(store.path) : (typeof store?.root === 'string' ? store.root : '');
      requireThat(typeof registry.create === 'function' && rootDir.length > 0, 'workspace-create-unavailable', 'cannot create Super Agent central workspace');
      const superDir = join(rootDir, 'super-agent');
      mkdirSync(superDir, { recursive: true, mode: 0o700 });
      const created = await registry.create(superDir, 'Super Agent');
      return { dsh_workspace_id: created?.id ?? created?.workspaceId, created: true };
    }
    default:
      return undefined;
  }
}
