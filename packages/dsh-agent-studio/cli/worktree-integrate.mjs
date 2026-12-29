// Multi-worktree conflict preflight & checkpoint-backed atomic integration (`workspace.worktree.integrate`).
// Captures tracked + untracked patches from 1..16 managed worktrees, detects cross-worktree file overlaps,
// runs `git apply --check` preflight, and on dry_run=false creates an undoable checkpoint with automatic rollback on failure.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { createWorkspaceCheckpoint, restoreWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import {
  applyWorkspacePatch, assertSafeRelativeRepoPath, captureWorkspacePatch, checkWorkspacePatch,
  readSafeWorkspaceFileB64, writeSafeWorkspaceFileB64,
} from './worktree-handoff.mjs';

const MAX_INTEGRATE_SOURCES = 16;
const MAX_PREVIEW_FILES_PER_WT = 24;
const MAX_PREVIEW_CHARS_PER_FILE = 10_000;
const MAX_PREVIEW_TOTAL_CHARS = 64_000;

function extractPatchHeaderPaths(headerLine) {
  const m = headerLine.match(/^diff --git (?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/);
  const oldPath = (m?.[1] ?? m?.[2] ?? '').trim(), newPath = (m?.[3] ?? m?.[4] ?? oldPath).trim();
  return { oldPath, path: newPath || oldPath };
}
const extractPatchHeaderPath = headerLine => extractPatchHeaderPaths(headerLine).path;

function splitPatchSections(rawPatch) {
  if (typeof rawPatch !== 'string' || !rawPatch) return [];
  return rawPatch.split(/(?=^diff --git )/m).filter(s => s.startsWith('diff --git ')).map(sec => {
    const nl = sec.indexOf('\n');
    const { oldPath, path } = extractPatchHeaderPaths(nl >= 0 ? sec.slice(0, nl) : sec);
    return { oldPath, path, section: sec };
  }).filter(item => Boolean(item.path));
}

/** Filter a captured patch pack down to a caller-selected subset of relative file paths (per-file cherry-pick). */
export function filterWorkspacePatch(patchPack, selectedPaths) {
  if (!Array.isArray(selectedPaths)) return patchPack;
  const allow = new Set(selectedPaths.map(p => String(p ?? '').trim()).filter(Boolean));
  const keptSections = splitPatchSections(patchPack.patch).filter(s => allow.has(s.path) || (s.oldPath && allow.has(s.oldPath)));
  const tracked_files = (patchPack.tracked_files ?? []).filter(f => allow.has(f));
  const untracked = (patchPack.untracked ?? []).filter(u => allow.has(u.path));
  return { patch: keptSections.map(s => s.section).join(''), tracked_files, untracked, all_files: [...new Set([...tracked_files, ...untracked.map(u => u.path)])] };
}

/** Extract original-file line intervals touched by unified diff hunks (for 3-way auto-merge preflight). */
function parseHunkIntervals(section) {
  const ranges = [];
  for (const line of String(section ?? '').split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const end = count === 0 ? start : start + count - 1;
    ranges.push([start, end]);
  }
  return ranges;
}

/** Determine whether two worktrees modifying the same tracked file touch strictly disjoint line hunks (safe for git apply --3way). */
export function isAutoMergeableOverlap(filePath, ownerEntries) {
  if (ownerEntries.length < 2) return true;
  // Dual untracked creations or binary diffs on the same path always collide.
  const allIntervals = [];
  for (const entry of ownerEntries) {
    if ((entry.pack.untracked ?? []).some(u => u.path === filePath)) return false;
    const sec = splitPatchSections(entry.pack.patch).find(s => s.path === filePath)?.section ?? '';
    if (!sec || /^GIT binary patch$/m.test(sec) || /^Binary files /m.test(sec)) return false;
    const intervals = parseHunkIntervals(sec);
    if (intervals.length === 0) return false;
    for (const [s, e] of intervals) allIntervals.push({ start: s, end: e, owner: entry.ws.workspace_id });
  }
  allIntervals.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < allIntervals.length; i += 1) {
    const prev = allIntervals[i - 1];
    const cur = allIntervals[i];
    if (prev.owner !== cur.owner && cur.start <= prev.end + 1) return false;
  }
  return true;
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

function normalizeFileResolutions(raw, sourceIds) {
  const out = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const srcSet = new Set(sourceIds);
  for (const [rawPath, spec] of Object.entries(raw)) {
    const p = String(rawPath ?? '').trim();
    requireThat(p.length > 0 && p.length <= 512 && !p.startsWith('/') && !p.includes('..') && !/[\u0000-\u001f]/.test(p),
      'invalid-input', `invalid resolution path: ${p}`);
    requireThat(spec && typeof spec === 'object', 'invalid-input', `invalid resolution for ${p}`);
    if (spec.action === 'keep_target') {
      out.set(p, { action: 'keep_target' });
    } else if (spec.action === 'use_source') {
      const wid = text(spec.workspace_id, `file_resolutions[${p}].workspace_id`);
      requireThat(srcSet.has(wid), 'invalid-input', `resolution workspace_id ${wid} not in source_workspace_ids`);
      out.set(p, { action: 'use_source', workspace_id: wid });
    } else {
      throw new StudioError('invalid-input', `unsupported resolution action for ${p}`);
    }
  }
  return out;
}

const SAFE_OVERRIDE_READ_SH = [
  'p="$1"; root="$(pwd -P)"',
  'if [ -L "$p" ]; then exit 3; fi',
  'if [ -f "$p" ]; then real="$(readlink -f -- "$p" 2>/dev/null)" || exit 3; case "$real" in "$root"/*) ;; *) exit 3 ;; esac; printf "F:"; base64 < "$p" | tr -d "\\n"; elif [ ! -e "$p" ]; then printf "D"; else exit 3; fi',
].join('\n');

const SAFE_OVERRIDE_RM_SH = [
  'set -eu',
  'p="$1"; root="$(pwd -P)"',
  'dir="$(dirname -- "$p")"',
  '[ -d "$dir" ] || exit 0',
  'realdir="$(cd -- "$dir" && pwd -P)"',
  'case "$realdir" in "$root"|"$root"/*) ;; *) exit 3 ;; esac',
  'if [ -L "$p" ]; then exit 3; fi',
  'rm -f -- "$p"',
].join('\n');

async function applyDirectFileOverride(srcEntry, targetEntry, relPath, signal) {
  assertSafeRelativeRepoPath(relPath);
  const limit = AbortSignal.timeout(10_000);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const readHandle = srcEntry.subprocess.spawn({
    argv: ['/bin/sh', '-c', SAFE_OVERRIDE_READ_SH, '--', relPath],
    cwd: srcEntry.root,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4 * 1024 * 1024 }, stderr: { maxBytes: 16 * 1024 } },
    graceMs: 1500, signal: combined,
  });
  const readRes = await readHandle.done;
  requireThat((readRes?.exitCode ?? -1) === 0, 'patch-apply-failed', `failed reading resolved file ${relPath} (symlink or root escape blocked)`);
  const out = readHandle.collected?.stdout?.readFrom?.(0)?.text ?? '';
  if (out === 'D') {
    const rmHandle = targetEntry.subprocess.spawn({
      argv: ['/bin/sh', '-c', SAFE_OVERRIDE_RM_SH, '--', relPath],
      cwd: targetEntry.root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 8192 } },
      graceMs: 1500, signal: combined,
    });
    const rmRes = await rmHandle.done;
    requireThat((rmRes?.exitCode ?? -1) === 0, 'patch-apply-failed', `failed removing resolved file ${relPath}`);
    return;
  }
  requireThat(out.startsWith('F:'), 'patch-apply-failed', `unexpected read payload for ${relPath}`);
  const b64 = out.slice(2);
  await writeSafeWorkspaceFileB64(targetEntry, relPath, b64, { signal: combined, timeoutMs: 10_000 });
}

/**
 * Preflight (`dry_run: true`, default) or atomically integrate patches from 1..16 parallel worktrees
 * onto a connected target workspace with an automatic undoable Git Checkpoint and rollback-on-error.
 */
export async function integrateWorktrees(principal, input, { workspaces, router, git, projects = null, store, signal }) {
  fields(
    input,
    ['target_workspace_id', 'source_workspace_ids', 'dry_run', 'allow_overlap', 'label', 'include_diffs', 'file_selections', 'file_resolutions', 'merge_strategy'],
    ['target_workspace_id', 'source_workspace_ids'],
  );
  const targetId = text(input.target_workspace_id, 'target_workspace_id');
  const sourceIds = normalizeSourceIds(input.source_workspace_ids, targetId);
  const dryRun = input.dry_run !== false;
  const allowOverlap = input.allow_overlap === true;
  const includeDiffs = dryRun && input.include_diffs === true;
  const mergeStrategy = input.merge_strategy === 'strict' ? 'strict' : '3way';
  const fileSelections = input.file_selections && typeof input.file_selections === 'object' && !Array.isArray(input.file_selections)
    ? input.file_selections
    : null;
  const fileResolutions = normalizeFileResolutions(input.file_resolutions, sourceIds);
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
  const directOverrides = [];
  const perWorktree = [];
  const conflicts = [];

  const targetProjId = projects?.resolveForWorkspace ? (projects.resolveForWorkspace(principal, targetId, { workspaces })?.project_id ?? null) : null;
  const targetRepoRoot = targetWs.worktree?.parent_repo_root || targetWs.remote_root || '';
  for (const srcId of sourceIds) {
    const srcWs = workspaces.get(principal, srcId);
    requireThat(srcWs.state === EnvironmentState.ready && srcWs.connection?.state === ChannelState.connected,
      'environment-unavailable', `source workspace ${srcId} must be connected`);
    // CP-CLI-06: enforce same-Project isolation and worktree lineage before reading or applying patches.
    if (projects?.resolveForWorkspace) {
      const srcProjId = projects.resolveForWorkspace(principal, srcId, { workspaces })?.project_id ?? null;
      requireThat(srcProjId === targetProjId, 'cross-project-forbidden', `source worktree ${srcId} is outside target workspace ${targetId} project boundary (Q16)`);
    }
    requireThat(Boolean(srcWs.worktree), 'worktree-lineage-mismatch', `source workspace ${srcId} is not a managed worktree`);
    if (srcWs.host_id && targetWs.host_id) {
      requireThat(srcWs.host_id === targetWs.host_id, 'worktree-lineage-mismatch', `source worktree ${srcId} is on a different host than target ${targetId}`);
    }
    const srcParentId = srcWs.worktree?.parent_workspace_id ?? null;
    if (srcParentId) {
      const sameFamily = srcParentId === targetWs.workspace_id || (targetWs.worktree?.parent_workspace_id && srcParentId === targetWs.worktree.parent_workspace_id);
      requireThat(sameFamily, 'worktree-lineage-mismatch', `source worktree ${srcId} is derived from ${srcParentId}, not ${targetId}`);
    }
    const srcParentRoot = srcWs.worktree?.parent_repo_root ?? null;
    if (srcParentRoot && targetRepoRoot) {
      requireThat(srcParentRoot === targetRepoRoot, 'worktree-lineage-mismatch', `source worktree ${srcId} belongs to a different repository root than ${targetId}`);
    }
    const srcGit = git.for(srcWs.anchor_path);
    await srcGit.guard(signal, { fresh: true });
    const srcEntry = router?.serving?.(srcWs.anchor_path) ?? null;
    const baseRef = srcWs.worktree?.base_commit || 'HEAD';
    const rawPack = await captureWorkspacePatch(srcGit, { baseRef, subprocess: srcEntry?.subprocess ?? null, signal });
    const selected = fileSelections && Array.isArray(fileSelections[srcId]) ? fileSelections[srcId] : null;
    const previewPack = selected ? filterWorkspacePatch(rawPack, selected) : rawPack;
    const patchFiles = [];
    for (const file of previewPack.all_files) {
      const resSpec = fileResolutions.get(file);
      if (resSpec?.action === 'keep_target') continue;
      if (resSpec?.action === 'use_source') {
        if (resSpec.workspace_id === srcId) {
          requireThat(Boolean(srcEntry?.subprocess && srcEntry?.root), 'environment-unavailable', `source workspace ${srcId} execution channel is unavailable`);
          directOverrides.push({ ws: srcWs, entry: srcEntry, path: file });
        }
        continue;
      }
      patchFiles.push(file);
    }
    const patchPack = fileResolutions.size > 0 ? filterWorkspacePatch(previewPack, patchFiles) : previewPack;
    const check = await checkWorkspacePatch(targetEntry, patchPack, { signal });

    const touchedPaths = new Set(patchPack.all_files);
    for (const sec of splitPatchSections(patchPack.patch)) {
      if (sec.path) touchedPaths.add(sec.path);
      if (sec.oldPath && sec.oldPath !== sec.path) touchedPaths.add(sec.oldPath);
    }
    for (const file of touchedPaths) {
      const owners = fileOwners.get(file) ?? []; owners.push(srcId); fileOwners.set(file, owners);
    }
    if (!check.ok) {
      conflicts.push({ workspace_id: srcId, name: srcWs.name, branch: srcWs.worktree?.branch ?? null, error: check.error });
    }
    perWorktree.push({
      workspace_id: srcId,
      name: srcWs.name,
      branch: srcWs.worktree?.branch ?? null,
      files: previewPack.all_files,
      tracked_count: previewPack.tracked_files.length,
      untracked_count: previewPack.untracked.length,
      check_ok: check.ok,
      ...(check.error ? { check_error: check.error } : {}),
      ...(includeDiffs ? { file_diffs: buildWorktreeFileDiffs(previewPack) } : {}),
    });
    captured.push({ ws: srcWs, pack: patchPack, check });
  }

  const capturedById = new Map(captured.map(c => [c.ws.workspace_id, c]));
  const overlaps = [];
  for (const [path, owners] of fileOwners.entries()) {
    if (owners.length > 1) {
      const ownerEntries = owners.map(id => capturedById.get(id)).filter(Boolean);
      const autoMergeable = mergeStrategy === '3way' && isAutoMergeableOverlap(path, ownerEntries);
      overlaps.push({ path, workspace_ids: owners, ...(autoMergeable ? { auto_mergeable: true } : {}) });
    }
  }
  overlaps.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const blockingOverlaps = overlaps.filter(o => !o.auto_mergeable);
  const usesThreeWay = mergeStrategy === '3way' && overlaps.some(o => o.auto_mergeable);
  const canApplyCleanly = conflicts.length === 0 && (allowOverlap || blockingOverlaps.length === 0);
  const totalEffectiveFiles = new Set([...fileOwners.keys(), ...directOverrides.map(d => d.path)]).size;
  const resolutionsApplied = Object.fromEntries(fileResolutions.entries());
  if (dryRun) {
    return {
      dry_run: true,
      target_workspace_id: targetId,
      target_name: targetWs.name,
      merge_mode: usesThreeWay ? '3way' : 'standard',
      can_apply_cleanly: canApplyCleanly,
      total_files: totalEffectiveFiles,
      overlaps,
      conflicts,
      ...(fileResolutions.size > 0 ? { resolutions_applied: resolutionsApplied } : {}),
      per_worktree: perWorktree,
    };
  }

  if (!allowOverlap && blockingOverlaps.length > 0) {
    const err = new StudioError('worktree-overlap-conflict',
      `Cannot integrate cleanly: ${blockingOverlaps.length} file(s) have colliding edits across worktrees (${blockingOverlaps.slice(0, 5).map(o => o.path).join(', ')}). Resolve overlaps first or pass allow_overlap: true.`);
    err.overlaps = blockingOverlaps;
    throw err;
  }
  if (conflicts.length > 0) {
    const err = new StudioError('worktree-apply-conflict',
      `Preflight git apply --check failed for ${conflicts.length} worktree(s): ${conflicts[0].name} (${conflicts[0].error}).`);
    err.conflicts = conflicts;
    throw err;
  }

  const nonEmpty = captured.filter(item => item.pack.all_files.length > 0);
  if (nonEmpty.length === 0 && directOverrides.length === 0) {
    return {
      dry_run: false,
      target_workspace_id: targetId,
      target_name: targetWs.name,
      merge_mode: usesThreeWay ? '3way' : 'standard',
      backup_checkpoint: null,
      merged_worktrees: [],
      applied_files: [],
      overlaps,
    };
  }
  const touchedCount = new Set([...nonEmpty.map(i => i.ws.workspace_id), ...directOverrides.map(d => d.ws.workspace_id)]).size;
  const cpLabel = customLabel || `Before integrating ${touchedCount} worktree(s)`;
  const backup = await createWorkspaceCheckpoint(targetGit, store, targetId, { label: cpLabel, auto: true, signal });

  // P0-10: Snapshot any existing target untracked files that would be overwritten during apply so rollback never destroys them.
  const targetUntrackedSet = new Set(Array.isArray(backup.untracked_files) ? backup.untracked_files : []);
  const candidateTargets = new Set([
    ...nonEmpty.flatMap(item => item.pack.all_files ?? []),
    ...directOverrides.map(ov => ov.path),
  ]);
  const savedUntracked = [];
  for (const rel of candidateTargets) {
    if (!targetUntrackedSet.has(rel)) continue;
    try {
      const b64 = await readSafeWorkspaceFileB64(targetEntry, rel, { signal, maxBytes: 4 * 1024 * 1024 });
      if (b64 !== null) savedUntracked.push({ path: rel, b64 });
    } catch { /* best-effort snapshot */ }
  }

  const appliedFiles = new Set();
  const mergedCounts = new Map();
  try {
    for (const item of nonEmpty) {
      const res = await applyWorkspacePatch(targetEntry, item.pack, { threeWay: usesThreeWay || allowOverlap, signal });
      for (const f of res.applied_files ?? []) appliedFiles.add(f);
      mergedCounts.set(item.ws.workspace_id, (mergedCounts.get(item.ws.workspace_id) ?? 0) + (res.applied_files ?? []).length);
    }
    for (const ov of directOverrides) {
      await applyDirectFileOverride(ov.entry, targetEntry, ov.path, signal);
      appliedFiles.add(ov.path);
      mergedCounts.set(ov.ws.workspace_id, (mergedCounts.get(ov.ws.workspace_id) ?? 0) + 1);
    }
  } catch (applyErr) {
    let rolledBack = false;
    // P0-10: Always use a fresh bounded rollback signal — NEVER pass caller's possibly-aborted signal into rollback!
    const rbSignal = AbortSignal.timeout(25_000);
    try {
      // Clear any unmerged index entries (`U`) that a failed `git apply --3way` may have staged before restoring checkpoint.
      await targetGit.run([targetGit.git, ...BASE_CONFIG, 'reset', '--hard', 'HEAD'], {
        cwd: targetGit.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, signal: rbSignal,
      });
      await restoreWorkspaceCheckpoint(targetGit, store, targetId, { checkpoint_id: backup.id, confirm: true, signal: rbSignal });
      for (const prev of savedUntracked) {
        await writeSafeWorkspaceFileB64(targetEntry, prev.path, prev.b64, { signal: rbSignal });
      }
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

  const mergedWorktrees = captured
    .filter(item => (mergedCounts.get(item.ws.workspace_id) ?? 0) > 0)
    .map(item => ({
      workspace_id: item.ws.workspace_id,
      name: item.ws.name,
      branch: item.ws.worktree?.branch ?? null,
      applied_count: mergedCounts.get(item.ws.workspace_id) ?? 0,
    }));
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
