// Multi-worktree conflict preflight & checkpoint-backed atomic integration (`workspace.worktree.integrate`).
// Captures tracked + untracked patches from 1..16 managed worktrees, detects cross-worktree file overlaps,
// runs `git apply --check` preflight, and on dry_run=false creates an undoable checkpoint with automatic rollback on failure.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { createWorkspaceCheckpoint, restoreWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { applyWorkspacePatch, captureWorkspacePatch, checkWorkspacePatch } from './worktree-handoff.mjs';

const MAX_INTEGRATE_SOURCES = 16;
const MAX_PREVIEW_FILES_PER_WT = 24;
const MAX_PREVIEW_CHARS_PER_FILE = 10_000;
const MAX_PREVIEW_TOTAL_CHARS = 64_000;

function extractPatchHeaderPath(headerLine) {
  // Handle standard `diff --git a/foo b/foo` and quoted paths `diff --git "a/..." "b/..."`.
  const m = headerLine.match(/^diff --git (?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/);
  return (m?.[3] ?? m?.[4] ?? m?.[1] ?? m?.[2] ?? '').trim();
}

function countDiffLines(text) {
  let additions = 0, deletions = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('--- ')) deletions += 1;
  }
  return { additions, deletions };
}

/** Build bounded per-file diff previews from an already-captured patch pack (zero extra git RPCs). */
export function buildWorktreeFileDiffs(patchPack) {
  const byPath = new Map();
  const rawPatch = typeof patchPack?.patch === 'string' ? patchPack.patch : '';
  if (rawPatch) {
    const sections = rawPatch.split(/(?=^diff --git )/m).filter(s => s.startsWith('diff --git '));
    for (const sec of sections) {
      const nl = sec.indexOf('\n');
      const header = nl >= 0 ? sec.slice(0, nl) : sec;
      const path = extractPatchHeaderPath(header);
      if (path) byPath.set(path, { path, status: 'modified', raw: sec.trimEnd() });
    }
  }
  for (const u of Array.isArray(patchPack?.untracked) ? patchPack.untracked : []) {
    if (!u?.path || byPath.has(u.path)) continue;
    const buf = Buffer.from(String(u.b64 ?? ''), 'base64');
    const isBinary = buf.includes(0);
    if (isBinary) {
      byPath.set(u.path, { path: u.path, status: 'untracked', raw: `[binary new file · ${buf.length} bytes]`, additions: 0, deletions: 0, binary: true });
    } else {
      const content = buf.toString('utf8');
      const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
      const lines = trimmed.length > 0 ? trimmed.split('\n') : [];
      const body = `--- /dev/null\n+++ b/${u.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
      byPath.set(u.path, { path: u.path, status: 'untracked', raw: body });
    }
  }

  const out = [];
  let budget = MAX_PREVIEW_TOTAL_CHARS;
  for (const entry of [...byPath.values()].slice(0, MAX_PREVIEW_FILES_PER_WT)) {
    const counts = entry.binary ? { additions: 0, deletions: 0 } : countDiffLines(entry.raw);
    const cap = Math.min(MAX_PREVIEW_CHARS_PER_FILE, Math.max(0, budget));
    const truncated = entry.raw.length > cap;
    const patch = truncated ? `${entry.raw.slice(0, cap)}\n… [diff truncated]` : entry.raw;
    budget -= patch.length;
    out.push({
      path: entry.path,
      status: entry.status,
      additions: counts.additions,
      deletions: counts.deletions,
      patch,
      ...(entry.binary ? { binary: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }
  return out;
}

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
  fields(input, ['target_workspace_id', 'source_workspace_ids', 'dry_run', 'allow_overlap', 'label', 'include_diffs'], ['target_workspace_id', 'source_workspace_ids']);
  const targetId = text(input.target_workspace_id, 'target_workspace_id');
  const sourceIds = normalizeSourceIds(input.source_workspace_ids, targetId);
  const dryRun = input.dry_run !== false;
  const allowOverlap = input.allow_overlap === true;
  const includeDiffs = dryRun && input.include_diffs === true;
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
      ...(includeDiffs ? { file_diffs: buildWorktreeFileDiffs(patchPack) } : {}),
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
