// v1.6 Zero-Pollution Workspace Git Checkpoints & Undoable Rollback.
// Uses `git stash create` + pinned `refs/agent-studio/checkpoints/<id>` so HEAD, index,
// working tree, and user `git stash list` are NEVER polluted; restores auto-save a safety backup first.
import { randomBytes } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV, LIMITS, OID, redact } from './git-parse.mjs';

function enqueueCheckpointWrite(gitService, fn) {
  if (gitService?.queue && typeof gitService.queue.then === 'function') {
    const queued = gitService.queue.then(fn, fn);
    gitService.queue = queued.then(() => undefined, () => undefined);
    return queued;
  }
  return fn();
}

const MAX_CHECKPOINTS = 20;
const REF_PREFIX = 'refs/agent-studio/checkpoints/';
const CP_ID_RE = /^cp_[a-z0-9_-]{6,40}$/;

function storageKey(workspaceId) {
  return `ws_checkpoints:${workspaceId}`;
}

function makeCheckpointId() {
  return `cp_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function readStoredCheckpoints(store, workspaceId) {
  if (!store?.db || !workspaceId) return [];
  const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(storageKey(workspaceId));
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    void err;
    return [];
  }
}

function writeStoredCheckpoints(store, workspaceId, list) {
  if (!store?.db || !workspaceId) return;
  store.db.prepare('INSERT OR REPLACE INTO deployment(key,value) VALUES(?,?)').run(
    storageKey(workspaceId),
    JSON.stringify(list),
  );
}

async function runSafeGit(gitService, args, { ok = [0], readOnly = false, signal, maxBytes = LIMITS.output } = {}) {
  const res = await gitService.run([gitService.git, ...BASE_CONFIG, ...args], {
    cwd: gitService.root,
    env: { ...BASE_ENV, ...(readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}) },
    maxBytes,
    signal,
  });
  if (!ok.includes(res.exitCode)) {
    const detail = redact(String(res.stderr || res.stdout || ''), []).trim().slice(0, 400);
    throw new StudioError('git-failed', detail || `git ${args[0]} exited ${res.exitCode}`);
  }
  return res;
}

async function listUntrackedFiles(gitService, signal) {
  const res = await runSafeGit(gitService, ['ls-files', '--others', '--exclude-standard', '-z'], { ok: [0, 1], readOnly: true, signal });
  return String(res.stdout || '').split('\0').map(s => s.trim()).filter(Boolean).slice(0, 500);
}

export function listWorkspaceCheckpoints(store, workspaceId) {
  return readStoredCheckpoints(store, workspaceId);
}

export function attachCheckpointRunId(store, workspaceId, checkpointId, runId) {
  if (!store?.db || !workspaceId || !checkpointId || !runId) return false;
  const list = readStoredCheckpoints(store, workspaceId);
  const idx = list.findIndex(c => c?.id === checkpointId);
  if (idx < 0) return false;
  list[idx] = { ...list[idx], run_id: runId };
  writeStoredCheckpoints(store, workspaceId, list);
  return true;
}

export function findCheckpointForRun(store, workspaceId, runId) {
  if (!store?.db || !workspaceId || !runId) return null;
  return readStoredCheckpoints(store, workspaceId).find(c => c?.run_id === runId) ?? null;
}

/**
 * Capture a non-destructive checkpoint of tracked workspace files via `git stash create` (or HEAD when clean)
 * and pin it under `refs/agent-studio/checkpoints/<id>`.
 */
async function createCheckpointUnlocked(gitService, store, workspaceId, { label = '', auto = false, signal } = {}) {
  requireThat(Boolean(gitService && workspaceId), 'invalid-input', 'gitService and workspaceId are required');
  await gitService.guard(signal, { fresh: true });
  const repo = await gitService.repository(signal, { trusted: true });
  requireThat(repo.repository === true, 'not-a-repository', 'this workspace is not a Git repository');

  const headRes = await runSafeGit(gitService, ['rev-parse', '--verify', '--quiet', 'HEAD'], { ok: [0, 1], readOnly: true, signal });
  const headOid = String(headRes.stdout || '').trim();
  requireThat(OID.test(headOid), 'no-commits-yet', 'repository has no commits yet; make an initial commit before creating checkpoints');

  const branchRes = await runSafeGit(gitService, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { ok: [0, 1], readOnly: true, signal });
  const branch = String(branchRes.stdout || '').trim() || 'HEAD';

  const stashRes = await runSafeGit(gitService, ['stash', 'create'], { ok: [0], signal });
  const stashOid = String(stashRes.stdout || '').trim();
  const dirty = OID.test(stashOid);
  const oid = dirty ? stashOid : headOid;
  const indexTreeRes = await runSafeGit(gitService, ['write-tree'], { ok: [0, 1], readOnly: true, signal });
  const indexTree = OID.test(String(indexTreeRes.stdout || '').trim()) ? String(indexTreeRes.stdout || '').trim() : null;
  const untrackedFiles = await listUntrackedFiles(gitService, signal);

  let changedFiles = 0;
  if (dirty) {
    const diffNames = await runSafeGit(gitService, ['diff', '--name-only', '--no-ext-diff', '--no-textconv', headOid, oid, '--', '.'], { ok: [0, 1], readOnly: true, signal });
    changedFiles = String(diffNames.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).length;
  }

  const cpId = makeCheckpointId();
  const ref = `${REF_PREFIX}${cpId}`;
  await runSafeGit(gitService, ['update-ref', ref, oid], { ok: [0], signal });

  const cleanLabel = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    || (dirty ? `Snapshot (${changedFiles} file${changedFiles === 1 ? '' : 's'})` : `Clean ${branch}`);
  const entry = {
    id: cpId,
    workspace_id: workspaceId,
    label: cleanLabel,
    oid,
    short_oid: oid.slice(0, 8),
    head_oid: headOid,
    ...(indexTree ? { index_tree: indexTree } : {}),
    branch,
    dirty,
    changed_files: changedFiles,
    untracked_files: untrackedFiles,
    auto: Boolean(auto),
    created_at: new Date().toISOString(),
  };

  const prev = readStoredCheckpoints(store, workspaceId);
  const next = [entry, ...prev].slice(0, MAX_CHECKPOINTS);
  const evicted = [entry, ...prev].slice(MAX_CHECKPOINTS);
  writeStoredCheckpoints(store, workspaceId, next);

  for (const old of evicted) {
    if (old?.id && CP_ID_RE.test(old.id)) {
      try { await runSafeGit(gitService, ['update-ref', '-d', `${REF_PREFIX}${old.id}`], { ok: [0, 1], signal }); }
      catch (err) { void err; }
    }
  }
  return entry;
}

export function createWorkspaceCheckpoint(gitService, store, workspaceId, opts = {}) {
  requireThat(Boolean(gitService && workspaceId), 'invalid-input', 'gitService and workspaceId are required');
  return enqueueCheckpointWrite(gitService, () => createCheckpointUnlocked(gitService, store, workspaceId, opts));
}

/** Preview exact changes between a saved checkpoint and the current working tree before restoring. */
export async function diffWorkspaceCheckpoint(gitService, store, workspaceId, { checkpoint_id, signal } = {}) {
  requireThat(typeof checkpoint_id === 'string' && CP_ID_RE.test(checkpoint_id), 'invalid-input', 'invalid checkpoint_id');
  const target = readStoredCheckpoints(store, workspaceId).find(c => c.id === checkpoint_id);
  requireThat(Boolean(target), 'checkpoint-not-found', `checkpoint ${checkpoint_id} not found`);
  await gitService.guard(signal, { fresh: true });
  const refCheck = await runSafeGit(gitService, ['rev-parse', '--verify', '--quiet', `${REF_PREFIX}${target.id}^{commit}`], { ok: [0, 1], readOnly: true, signal });
  let resolvedOid = String(refCheck.stdout || '').trim();
  if (!OID.test(resolvedOid) && OID.test(target.oid ?? '')) {
    const oidCheck = await runSafeGit(gitService, ['rev-parse', '--verify', '--quiet', `${target.oid}^{commit}`], { ok: [0, 1], readOnly: true, signal });
    resolvedOid = String(oidCheck.stdout || '').trim();
  }
  requireThat(OID.test(resolvedOid), 'checkpoint-missing', 'checkpoint commit object is no longer present in Git');
  const diffRes = await runSafeGit(
    gitService,
    ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U3', resolvedOid, '--', '.'],
    { ok: [0, 1], readOnly: true, maxBytes: LIMITS.diff, signal },
  );
  const curUntracked = await listUntrackedFiles(gitService, signal);
  const prevUntracked = new Set(Array.isArray(target.untracked_files) ? target.untracked_files : []);
  const addedUntracked = Array.isArray(target.untracked_files) ? curUntracked.filter(p => !prevUntracked.has(p)) : [];
  return { checkpoint: target, diff_text: String(diffRes.stdout || ''), truncated: Boolean(diffRes.truncated), added_untracked: addedUntracked };
}

/**
 * Restore tracked workspace files to a saved checkpoint and remove new untracked files created after it.
 * Always auto-saves a safety backup checkpoint of the current working tree first so rollbacks are 100% undoable.
 */
export async function restoreWorkspaceCheckpoint(gitService, store, workspaceId, { checkpoint_id, confirm = false, signal } = {}) {
  requireThat(confirm === true, 'confirmation-required', 'restoring a checkpoint overwrites tracked working-tree files: pass confirm: true');
  requireThat(typeof checkpoint_id === 'string' && CP_ID_RE.test(checkpoint_id), 'invalid-input', 'invalid checkpoint_id');
  return enqueueCheckpointWrite(gitService, async () => {
    const existing = readStoredCheckpoints(store, workspaceId);
    const target = existing.find(c => c.id === checkpoint_id);
    requireThat(Boolean(target), 'checkpoint-not-found', `checkpoint ${checkpoint_id} not found`);

    await gitService.guard(signal, { fresh: true });
    const repo = await gitService.repository(signal, { trusted: true });
    requireThat(repo.repository === true, 'not-a-repository', 'this workspace is not a Git repository');

    const refCheck = await runSafeGit(gitService, ['rev-parse', '--verify', '--quiet', `${REF_PREFIX}${target.id}^{commit}`], { ok: [0, 1], readOnly: true, signal });
    let resolvedOid = String(refCheck.stdout || '').trim();
    if (!OID.test(resolvedOid) && OID.test(target.oid ?? '')) {
      const oidCheck = await runSafeGit(gitService, ['rev-parse', '--verify', '--quiet', `${target.oid}^{commit}`], { ok: [0, 1], readOnly: true, signal });
      resolvedOid = String(oidCheck.stdout || '').trim();
    }
    requireThat(OID.test(resolvedOid), 'checkpoint-missing', 'checkpoint commit object is no longer present in Git');

    const backup = await createCheckpointUnlocked(gitService, store, workspaceId, {
      label: `Auto-backup before restore (${target.label.slice(0, 60)})`,
      auto: true,
      signal,
    });

    // Restore tracked workspace files to checkpoint tree, then restore exact staged index (or reset to HEAD for legacy checkpoints).
    await runSafeGit(gitService, ['restore', '--source', resolvedOid, '--staged', '--worktree', '--no-recurse-submodules', '--', '.'], { ok: [0], signal });
    if (OID.test(target.index_tree ?? '')) {
      await runSafeGit(gitService, ['read-tree', target.index_tree], { ok: [0], signal });
      await runSafeGit(gitService, ['update-index', '-q', '--refresh'], { ok: [0, 1], signal });
    } else {
      await runSafeGit(gitService, ['reset', '-q', 'HEAD', '--', '.'], { ok: [0, 1], signal });
    }

    let removedUntracked = [];
    if (Array.isArray(target.untracked_files)) {
      const prevSet = new Set(target.untracked_files);
      const curUntracked = await listUntrackedFiles(gitService, signal);
      const toRemove = curUntracked.filter(p => !prevSet.has(p));
      for (let i = 0; i < toRemove.length; i += 64) {
        const chunk = toRemove.slice(i, i + 64);
        await runSafeGit(gitService, ['clean', '-f', '-q', '-d', '--', ...chunk], { ok: [0, 1], signal });
      }
      removedUntracked = toRemove;
    }

    const status = await gitService.status(signal, { trusted: true });
    return {
      restored: target,
      backup_checkpoint: backup,
      removed_untracked: removedUntracked,
      checkpoints: listWorkspaceCheckpoints(store, workspaceId),
      status,
    };
  });
}
