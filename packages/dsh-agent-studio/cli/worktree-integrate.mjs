// Multi-worktree conflict preflight & checkpoint-backed atomic integration (`workspace.worktree.integrate`).
// Captures tracked + untracked patches from 1..16 managed worktrees, detects cross-worktree file overlaps,
// runs `git apply --check` preflight, and on dry_run=false creates an undoable checkpoint with automatic rollback on failure.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { createWorkspaceCheckpoint, restoreWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { applyWorkspacePatch, captureWorkspacePatch, checkWorkspacePatch } from './worktree-handoff.mjs';

const MAX_INTEGRATE_SOURCES = 16;

function normalizeSourceIds(raw, targetId) {
  requireThat(Array.isArray(raw) && raw.length >= 1 && raw.length <= MAX_INTEGRATE_SOURCES,
    'invalid-input', `source_workspace_ids must be an array of 1..${MAX_INTEGRATE_SOURCES} workspace ids`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = text(item, 'source_workspace_ids[]');
    requireThat(id !== targetId, 'invalid-input', `source workspace ${id} cannot equal target_workspace_id`);
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

/**
 * Preflight (`dry_run: true`, default) or atomically integrate patches from 1..16 parallel worktrees
 * onto a connected target workspace with an automatic undoable Git Checkpoint and rollback-on-error.
 */
export async function integrateWorktrees(principal, input, { workspaces, router, git, store, signal }) {
  fields(input, ['target_workspace_id', 'source_workspace_ids', 'dry_run', 'allow_overlap', 'label'], ['target_workspace_id', 'source_workspace_ids']);
  const targetId = text(input.target_workspace_id, 'target_workspace_id');
  const sourceIds = normalizeSourceIds(input.source_workspace_ids, targetId);
  const dryRun = input.dry_run !== false;
  const allowOverlap = input.allow_overlap === true;
  const customLabel = typeof input.label === 'string' ? input.label.trim().slice(0, 80) : '';

  const targetWs = workspaces.get(principal, targetId);
  requireThat(targetWs.state === EnvironmentState.ready && targetWs.connection?.state === ChannelState.connected,
    'environment-unavailable', `target workspace ${targetId} must be connected`);
  const targetGit = git.for(targetWs.anchor_path);
  await targetGit.guard(signal, { fresh: true });
  const targetEntry = router?.serving?.(targetWs.anchor_path) ?? null;
  requireThat(Boolean(targetEntry?.subprocess && targetEntry?.root),
    'environment-unavailable', `target workspace ${targetId} execution channel is unavailable`);

  const captured = [];
  const fileOwners = new Map();
  const perWorktree = [];
  const conflicts = [];

  for (const srcId of sourceIds) {
    const srcWs = workspaces.get(principal, srcId);
    requireThat(srcWs.state === EnvironmentState.ready && srcWs.connection?.state === ChannelState.connected,
      'environment-unavailable', `source workspace ${srcId} must be connected`);
    const srcGit = git.for(srcWs.anchor_path);
    await srcGit.guard(signal, { fresh: true });
    const srcEntry = router?.serving?.(srcWs.anchor_path) ?? null;
    const baseRef = srcWs.worktree?.base_commit || 'HEAD';
    const patchPack = await captureWorkspacePatch(srcGit, { baseRef, subprocess: srcEntry?.subprocess ?? null, signal });
    const check = await checkWorkspacePatch(targetEntry, patchPack, { signal });

    for (const file of patchPack.all_files) {
      const owners = fileOwners.get(file) ?? [];
      owners.push(srcId);
      fileOwners.set(file, owners);
    }
    if (!check.ok) {
      conflicts.push({ workspace_id: srcId, name: srcWs.name, branch: srcWs.worktree?.branch ?? null, error: check.error });
    }
    perWorktree.push({
      workspace_id: srcId,
      name: srcWs.name,
      branch: srcWs.worktree?.branch ?? null,
      files: patchPack.all_files,
      tracked_count: patchPack.tracked_files.length,
      untracked_count: patchPack.untracked.length,
      check_ok: check.ok,
      ...(check.error ? { check_error: check.error } : {}),
    });
    captured.push({ ws: srcWs, pack: patchPack, check });
  }

  const overlaps = [];
  for (const [path, owners] of fileOwners.entries()) {
    if (owners.length > 1) overlaps.push({ path, workspace_ids: owners });
  }
  overlaps.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const canApplyCleanly = conflicts.length === 0 && (allowOverlap || overlaps.length === 0);
  if (dryRun) {
    return {
      dry_run: true,
      target_workspace_id: targetId,
      target_name: targetWs.name,
      can_apply_cleanly: canApplyCleanly,
      total_files: fileOwners.size,
      overlaps,
      conflicts,
      per_worktree: perWorktree,
    };
  }

  if (!allowOverlap && overlaps.length > 0) {
    const err = new StudioError('worktree-overlap-conflict',
      `Cannot integrate cleanly: ${overlaps.length} file(s) modified by multiple worktrees (${overlaps.slice(0, 5).map(o => o.path).join(', ')}). Resolve overlaps first or pass allow_overlap: true.`);
    err.overlaps = overlaps;
    throw err;
  }
  if (conflicts.length > 0) {
    const err = new StudioError('worktree-apply-conflict',
      `Preflight git apply --check failed for ${conflicts.length} worktree(s): ${conflicts[0].name} (${conflicts[0].error}).`);
    err.conflicts = conflicts;
    throw err;
  }

  const nonEmpty = captured.filter(item => item.pack.all_files.length > 0);
  if (nonEmpty.length === 0) {
    return {
      dry_run: false,
      target_workspace_id: targetId,
      target_name: targetWs.name,
      backup_checkpoint: null,
      merged_worktrees: [],
      applied_files: [],
      overlaps,
    };
  }
  const cpLabel = customLabel || `Before integrating ${nonEmpty.length} worktree(s)`;
  const backup = await createWorkspaceCheckpoint(targetGit, store, targetId, { label: cpLabel, auto: true, signal });

  const appliedFiles = new Set();
  const mergedWorktrees = [];
  try {
    for (const item of nonEmpty) {
      const res = await applyWorkspacePatch(targetEntry, item.pack, { signal });
      for (const f of res.applied_files ?? []) appliedFiles.add(f);
      mergedWorktrees.push({
        workspace_id: item.ws.workspace_id,
        name: item.ws.name,
        branch: item.ws.worktree?.branch ?? null,
        applied_count: (res.applied_files ?? []).length,
      });
    }
  } catch (applyErr) {
    let rolledBack = false;
    try {
      await restoreWorkspaceCheckpoint(targetGit, store, targetId, { checkpoint_id: backup.id, confirm: true, signal });
      rolledBack = true;
    } catch (rbErr) {
      console.warn('agent-studio: worktree integrate rollback failed:', rbErr?.message ?? rbErr);
    }
    const msg = applyErr?.message ?? String(applyErr);
    throw new StudioError('worktree-integrate-failed',
      rolledBack
        ? `Integration failed mid-apply (${msg}); target workspace was atomically rolled back to checkpoint ${backup.id}.`
        : `Integration failed mid-apply (${msg}); automatic rollback failed — restore checkpoint ${backup.id} manually.`);
  }

  const allApplied = [...appliedFiles].sort();
  store?.audit?.(principal, 'workspace.worktree.integrate', targetId, 'integrated', {
    sources: sourceIds,
    applied_files: allApplied.length,
    backup_checkpoint_id: backup.id,
    overlaps: overlaps.length,
  });

  return {
    dry_run: false,
    target_workspace_id: targetId,
    target_name: targetWs.name,
    backup_checkpoint: backup,
    merged_worktrees: mergedWorktrees,
    applied_files: allApplied,
    overlaps,
  };
}
