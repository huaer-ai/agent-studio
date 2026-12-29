// Owner RPC & Layer 2 orchestrator handlers for M2 workspace worktree inspection and settle flows.
import { ChannelState, EnvironmentKind, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { worktreeSettlePush, worktreeStatusOnTarget } from '../git/worktree-ops.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';

const SETTLE_ACTIONS = new Set(['push', 'push_and_remove', 'discard_and_remove']);

function safeWorktreeMeta(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function dispatchWorkspaceWorktreeRpc(method, input, signal, principal, {
  workspaces, profiles, daemons, router, git, transfers, coordinator, runLineage, projects = null, store,
}) {
  if (method === 'workspace.worktree.integrate') {
    return integrateWorktrees(principal, input, { workspaces, router, git, projects, store, signal });
  }
  if (method === 'workspace.worktree.status') {
    fields(input, ['workspace_id'], ['workspace_id']);
    const wsId = text(input.workspace_id, 'workspace_id');
    const row = workspaces.anyLiveRow(principal, wsId);
    const ws = row.state === EnvironmentState.ready ? workspaces.get(principal, wsId) : {
      workspace_id: row.workspace_id, host_id: row.host_id, kind: row.kind,
      anchor_path: row.anchor_path, state: row.state,
      worktree: safeWorktreeMeta(row.worktree_meta),
      connection: { state: ChannelState.disconnected },
    };
    requireThat(Boolean(ws.worktree), 'not-a-worktree', 'workspace does not have a managed worktree');

    const isConnected = ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected;
    if (isConnected && git) {
      try {
        const st = await worktreeStatusOnTarget(git.for(ws.anchor_path), {
          baseCommit: ws.worktree.base_commit,
          baseRef: ws.worktree.base_ref,
          hasUpstream: ws.worktree.has_upstream === true,
          upstreamUrl: ws.worktree.upstream_url ?? null,
          signal,
        });
        return { workspace_id: wsId, ...ws.worktree, ...st };
      } catch (err) {
        if (err?.code === 'unsafe-git-config') {
          return {
            workspace_id: wsId,
            ...ws.worktree,
            dirty: true,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            ahead: 0,
            behind: 0,
            commits: [],
            tampered: true,
            tamper_reason: err.message,
            execution_location: ws.kind === EnvironmentKind.sandbox ? 'container' : 'host',
          };
        }
        throw err;
      }
    }
    const daemon = daemons?.getClient?.(ws.host_id) ?? (typeof daemons?.ensureConnected === 'function' ? await daemons.ensureConnected(ws.host_id) : null);
    requireThat(Boolean(daemon && typeof daemon.worktreeStatus === 'function'), 'daemon-unavailable', `host daemon unavailable for ${ws.host_id}`);
    const st = await daemon.worktreeStatus(wsId, { signal });
    return { workspace_id: wsId, ...ws.worktree, ...st };
  }

  if (method === 'workspace.worktree.settle') {
    fields(input, ['workspace_id', 'action', 'remote', 'force_remove'], ['workspace_id']);
    const wsId = text(input.workspace_id, 'workspace_id');
    const action = input.action === undefined ? 'push' : text(input.action, 'action', 40);
    requireThat(SETTLE_ACTIONS.has(action), 'invalid-input', `unsupported settle action: ${action}`);
    const remote = input.remote === undefined ? 'origin' : text(input.remote, 'remote', 64);

    if (action === 'discard_and_remove') {
      requireThat(input.force_remove === true, 'invalid-input', 'discard_and_remove requires force_remove: true');
      const liveRow = workspaces.anyLiveRow(principal, wsId);
      requireThat(Boolean(safeWorktreeMeta(liveRow.worktree_meta)), 'not-a-worktree', 'workspace does not have a managed worktree');
      const anchor = liveRow.anchor_path;
      await workspaces.remove(principal, wsId, { force: true });
      git?.forget?.(anchor);
      transfers?.forget?.(anchor, wsId);
      coordinator?.pruneWorkspace?.(wsId);
      runLineage?.pruneWorkspace?.(wsId);
      store?.audit?.(principal, 'workspace.worktree.settle', wsId, 'discarded', { action });
      return { workspace_id: wsId, action, pushed: false, removed: true };
    }

    const ws = workspaces.get(principal, wsId);
    requireThat(Boolean(ws.worktree), 'not-a-worktree', 'workspace does not have a managed worktree');
    requireThat(ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected to push its worktree branch');

    const targetGit = git.for(ws.anchor_path);
    if (action === 'push_and_remove') {
      const pre = await worktreeStatusOnTarget(targetGit, {
        baseCommit: ws.worktree.base_commit,
        baseRef: ws.worktree.base_ref,
        hasUpstream: ws.worktree.has_upstream === true,
        upstreamUrl: ws.worktree.upstream_url ?? null,
        signal,
      });
      if (pre.dirty) {
        const err = new StudioError('worktree-dirty-or-unpushed', 'Commit or discard uncommitted changes before push_and_remove.');
        err.worktree_status = pre;
        throw err;
      }
    }

    const isSandbox = ws.kind === EnvironmentKind.sandbox;
    const pushed = await worktreeSettlePush(targetGit, {
      branch: ws.worktree.branch,
      hasUpstream: ws.worktree.has_upstream === true,
      remote,
      gatewayHosts: isSandbox ? (profiles?.gitHosts?.(ws.host_id) ?? []) : undefined,
      credentials: isSandbox ? [] : (profiles?.gitCredentials?.(ws.host_id) ?? []),
      signal,
    });
    store?.audit?.(principal, 'workspace.worktree.settle', wsId, 'pushed', { action, remote, branch: ws.worktree.branch });

    if (action === 'push_and_remove') {
      const anchor = ws.anchor_path;
      await workspaces.remove(principal, wsId, { force: true });
      git?.forget?.(anchor);
      transfers?.forget?.(anchor, wsId);
      coordinator?.pruneWorkspace?.(wsId);
      runLineage?.pruneWorkspace?.(wsId);
      return { workspace_id: wsId, action, ...pushed, removed: true };
    }
    return { workspace_id: wsId, action, ...pushed, removed: false };
  }
  return undefined;
}
