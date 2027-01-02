// v1.9 Worktree Handoff & One-Shot Session Context Persistence:
// Transfers uncommitted tracked diffs + bounded untracked files + recent session context into a fresh
// isolated managed Worktree / Sandbox Clone, with automatic undoable Git Checkpoint on source reset.
import { ChannelState, EnvironmentState, StudioError, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { createWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { sharedScriptRunner, triggerWorktreeSetupHooks } from './workspace-scripts.mjs';
import { hydrateWorktreeSharedCache } from './worktree-cache.mjs';

const HANDOFF_KV_PREFIX = 'workspace_handoff:';
const FORK_CARRY_KV_PREFIX = 'session_fork_carry:';
const ISSUE_LINK_KV_PREFIX = 'workspace_issue:';
const MAX_UNTRACKED_FILES = 30;
const MAX_UNTRACKED_TOTAL_BYTES = 512 * 1024;
const MAX_SINGLE_UNTRACKED_BYTES = 128 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const SKIP_UNTRACKED_RE = /^(?:\.git\/|node_modules\/|\.agent-studio-attachments\/)/;

const SAFE_READ_B64_SH = [
  'p="$1"; root="$(pwd -P)"',
  '[ ! -L "$p" ] && [ -f "$p" ] || exit 2',
  'real="$(readlink -f -- "$p" 2>/dev/null)" || exit 2',
  'case "$real" in "$root"/*) ;; *) exit 3 ;; esac',
  'base64 < "$p" 2>/dev/null | tr -d "\\n"',
].join('; ');

const SAFE_WRITE_B64_SH = [
  'set -efu',
  'p="$1"; root="$(pwd -P)"',
  'dir="$(dirname -- "$p")"',
  'if [ "$dir" != "." ]; then cur=""; oldifs="$IFS"; IFS="/"; for seg in $dir; do [ -n "$seg" ] || continue; cur="${cur:+$cur/}$seg"; if [ -L "$cur" ]; then exit 3; fi; if [ ! -d "$cur" ]; then mkdir -- "$cur"; fi; done; IFS="$oldifs"; fi',
  'realdir="$(cd -- "$dir" && pwd -P)"',
  'case "$realdir" in "$root"|"$root"/*) ;; *) exit 3 ;; esac',
  'if [ -L "$p" ]; then exit 3; fi',
  'tmp="$dir/.as-patch-$$.tmp"',
  'trap \'rm -f -- "$tmp"\' EXIT',
  'base64 -d > "$tmp"',
  'mv -f -- "$tmp" "$p"',
  'trap - EXIT',
].join('\n');

export function assertSafeRelativeRepoPath(rawPath) {
  requireThat(typeof rawPath === 'string' && rawPath.length > 0 && rawPath.length <= 1024, 'invalid-input', 'invalid relative path');
  requireThat(!rawPath.includes('\0') && !rawPath.includes('\\') && !/[\r\n]/.test(rawPath) && !rawPath.startsWith('/'), 'invalid-input', `unsafe relative path: ${rawPath}`);
  const segs = rawPath.split('/');
  for (const s of segs) {
    requireThat(Boolean(s) && s !== '.' && s !== '..' && s !== '.git', 'invalid-input', `unsafe relative path: ${rawPath}`);
  }
  return rawPath;
}

const PATCH_PATH_HEADER_RE = /^(?:diff --git |--- |\+\+\+ |rename from |rename to |copy from |copy to )/;
const PATCH_SYMLINK_MODE_RE = /^(?:(?:new file mode|old mode|new mode|deleted file mode)\s+120000\b|index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000\b)/;

export function assertSafePatchContent(patch) {
  if (typeof patch !== 'string' || !patch) return;
  let inHeader = true;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
    } else if (line.startsWith('@@ ') || line === 'GIT binary patch') {
      inHeader = false;
      continue;
    }
    if (!inHeader) continue;
    if (PATCH_SYMLINK_MODE_RE.test(line)) {
      throw new StudioError('unsafe-patch', 'symlink entries (mode 120000) in worktree patches are forbidden');
    }
    if (!PATCH_PATH_HEADER_RE.test(line)) continue;
    if (/"[^"]*\\[^"]*"/.test(line)) {
      throw new StudioError('unsafe-patch', 'escaped quoted paths in worktree patches are forbidden');
    }
    if (/(?:^|[\s"/])(?:\.\.|\\.git|\.git)(?:\/|$|")/.test(line)) {
      throw new StudioError('unsafe-patch', 'patch targets forbidden path (.git or parent traversal)');
    }
  }
}

export function markSessionForkCarry(store, sessionId) {
  if (!store?.db || !sessionId) return false;
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(`${FORK_CARRY_KV_PREFIX}${sessionId}`, new Date().toISOString());
  return true;
}

export function consumeSessionForkCarry(store, sessionId) {
  if (!store?.db || !sessionId) return false;
  const key = `${FORK_CARRY_KV_PREFIX}${sessionId}`;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return false;
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
    return true;
  } catch (err) {
    console.warn('agent-studio: consumeSessionForkCarry skipped:', err?.message ?? err);
    return false;
  }
}

export function saveWorkspaceHandoff(store, workspaceId, digest) {
  if (!store?.db || !workspaceId || !digest) return false;
  const payload = JSON.stringify({ digest: String(digest).slice(0, 6000), saved_at: new Date().toISOString() });
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(`${HANDOFF_KV_PREFIX}${workspaceId}`, payload);
  return true;
}

/** Read and atomically clear a pending one-shot handoff context digest for a newly handed-off worktree. */
export function consumeWorkspaceHandoff(store, workspaceId) {
  if (!store?.db || !workspaceId) return null;
  const key = `${HANDOFF_KV_PREFIX}${workspaceId}`;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return null;
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
    const parsed = JSON.parse(row.value);
    return typeof parsed?.digest === 'string' && parsed.digest.trim() ? parsed.digest : null;
  } catch (err) {
    console.warn('agent-studio: consumeWorkspaceHandoff skipped:', err?.message ?? err);
    return null;
  }
}

/** Persist or clear (when `issue === null`) a linked Forge Issue for a workspace so `pr.draft` auto-appends `Closes #N`. */
export function linkWorkspaceIssue(store, workspaceId, issue) {
  if (!store?.db || !workspaceId) return null;
  const key = `${ISSUE_LINK_KV_PREFIX}${workspaceId}`;
  if (issue === null) {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
    return null;
  }
  const num = Number(issue?.number);
  if (!Number.isInteger(num) || num <= 0) return null;
  const clean = {
    number: num,
    title: String(issue.title ?? '').trim().slice(0, 240),
    url: typeof issue.url === 'string' && /^https?:\/\//i.test(issue.url) ? issue.url.slice(0, 500) : null,
    provider: issue.provider === 'gitlab' ? 'gitlab' : (issue.provider === 'github' ? 'github' : null),
    repo: typeof issue.repo === 'string' ? issue.repo.slice(0, 200) : null,
    labels: Array.isArray(issue.labels) ? issue.labels.map(l => String(l).slice(0, 64)).filter(Boolean).slice(0, 10) : [],
    linked_at: new Date().toISOString(),
  };
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(clean));
  return clean;
}

export function getWorkspaceLinkedIssue(store, workspaceId) {
  if (!store?.db || !workspaceId) return null;
  const key = `${ISSUE_LINK_KV_PREFIX}${workspaceId}`;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    return Number.isInteger(parsed?.number) && parsed.number > 0 ? parsed : null;
  } catch (err) {
    console.warn('agent-studio: getWorkspaceLinkedIssue skipped:', err?.message ?? err);
    return null;
  }
}

async function runGit(gitSvc, args, { maxBytes = MAX_PATCH_BYTES, signal } = {}) {
  return gitSvc.run([gitSvc.git, ...BASE_CONFIG, ...args], {
    cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes, signal,
  });
}

async function spawnPiped(subprocess, { argv, cwd, env, stdinBuf, maxStdoutBytes = 256 * 1024, timeoutMs = 20_000, signal }) {
  const limit = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const hasStdin = stdinBuf && stdinBuf.length > 0;
  const handle = subprocess.spawn({
    argv, cwd,
    ...(env ? { env } : {}),
    stdio: { stdin: hasStdin ? 'pipe' : 'ignore', stdout: { maxBytes: maxStdoutBytes }, stderr: { maxBytes: 32 * 1024 } },
    graceMs: 1500, signal: combined,
  });
  if (hasStdin && handle.stdin) {
    handle.stdin.on?.('error', err => console.warn('agent-studio: worktree-handoff stdin closed early:', err?.code ?? err?.message));
    handle.stdin.write(stdinBuf);
    handle.stdin.end();
  }
  const outcome = await handle.done;
  const outRead = handle.collected?.stdout?.readFrom?.(0);
  const stdout = outRead?.text ?? '';
  const truncated = Boolean(outRead?.truncated || outcome?.stdoutTruncated || Buffer.byteLength(stdout, 'utf8') >= maxStdoutBytes);
  const stderr = handle.collected?.stderr?.readFrom?.(0)?.text ?? '';
  return { exitCode: outcome?.exitCode ?? -1, stdout, stderr, truncated };
}

export async function readSafeWorkspaceFileB64({ subprocess, root }, relPath, { signal, timeoutMs = 4000, maxBytes = 256 * 1024 } = {}) {
  assertSafeRelativeRepoPath(relPath);
  const res = await spawnPiped(subprocess, {
    argv: ['/bin/sh', '-c', SAFE_READ_B64_SH, '--', relPath],
    cwd: root, stdinBuf: Buffer.alloc(0), maxStdoutBytes: maxBytes, timeoutMs, signal,
  });
  if (res.exitCode !== 0 || res.truncated) return null;
  return String(res.stdout ?? '').trim();
}

export async function writeSafeWorkspaceFileB64({ subprocess, root }, relPath, b64, { signal, timeoutMs = 8000 } = {}) {
  assertSafeRelativeRepoPath(relPath);
  const res = await spawnPiped(subprocess, {
    argv: ['/bin/sh', '-c', SAFE_WRITE_B64_SH, '--', relPath],
    cwd: root, stdinBuf: Buffer.from(b64, 'utf8'), timeoutMs, signal,
  });
  requireThat(res.exitCode === 0, 'patch-apply-failed', (res.stderr || `failed writing ${relPath} (symlink or root escape blocked)`).trim().slice(0, 300));
}

/** Capture tracked diff (relative to baseRef or HEAD) and bounded untracked non-ignored files from a workspace. */
export async function captureWorkspacePatch(gitSvc, { baseRef = 'HEAD', subprocess = null, signal } = {}) {
  if (typeof gitSvc?.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const ref = baseRef || 'HEAD';
  const diffRes = await runGit(gitSvc, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--binary', ref], { maxBytes: MAX_PATCH_BYTES, signal });
  requireThat(diffRes.exitCode === 0, 'git-failed', diffRes.stderr?.trim() || 'failed to capture git diff');
  requireThat(diffRes.truncated !== true, 'patch-too-large', `captured git diff exceeds ${MAX_PATCH_BYTES} byte transfer limit`);
  const patch = diffRes.stdout ?? '';
  assertSafePatchContent(patch);

  const nameRes = await runGit(gitSvc, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--name-only', ref], { maxBytes: 64 * 1024, signal });
  const trackedFiles = nameRes.exitCode === 0 ? nameRes.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];

  const untrackedRes = await runGit(gitSvc, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'], { maxBytes: 64 * 1024, signal });
  const rawUntracked = untrackedRes.exitCode === 0
    ? untrackedRes.stdout.split('\0').map(s => s.trim()).filter(p => p && !SKIP_UNTRACKED_RE.test(p) && !p.startsWith('/') && !p.includes('..') && !p.split('/').includes('.git'))
    : [];

  const untracked = [];
  let totalBytes = 0;
  for (const relPath of rawUntracked.slice(0, MAX_UNTRACKED_FILES)) {
    const readRes = subprocess
      ? await spawnPiped(subprocess, {
          argv: ['/bin/sh', '-c', SAFE_READ_B64_SH, '--', relPath],
          cwd: gitSvc.root, stdinBuf: Buffer.alloc(0), timeoutMs: 4000, signal,
        })
      : await gitSvc.run(['/bin/sh', '-c', SAFE_READ_B64_SH, '--', relPath], { cwd: gitSvc.root, env: {}, maxBytes: MAX_SINGLE_UNTRACKED_BYTES * 2, signal });
    if (readRes.exitCode !== 0) continue;
    const bytes = Buffer.from(String(readRes.stdout ?? '').trim(), 'base64');
    if (bytes.length > MAX_SINGLE_UNTRACKED_BYTES || totalBytes + bytes.length > MAX_UNTRACKED_TOTAL_BYTES) continue;
    totalBytes += bytes.length;
    untracked.push({ path: relPath, b64: bytes.toString('base64'), bytes: bytes.length });
  }
  return {
    patch,
    tracked_files: trackedFiles,
    untracked,
    all_files: [...new Set([...trackedFiles, ...untracked.map(u => u.path)])],
  };
}

/** Preflight-verify a captured patch against a target workspace via `git apply --check` without mutating files. */
export async function checkWorkspacePatch({ subprocess, root }, patchPack, { signal } = {}) {
  requireThat(Boolean(subprocess && root), 'environment-unavailable', 'target workspace subprocess is unavailable');
  if (!patchPack?.patch || patchPack.patch.trim().length === 0) return { ok: true };
  assertSafePatchContent(patchPack.patch);
  const res = await spawnPiped(subprocess, {
    argv: ['git', ...BASE_CONFIG, 'apply', '--check', '--whitespace=nowarn', '-'],
    cwd: root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, stdinBuf: Buffer.from(patchPack.patch, 'utf8'), timeoutMs: 20_000, signal,
  });
  if (res.exitCode === 0) return { ok: true };
  return { ok: false, error: (res.stderr || res.stdout || 'git apply --check failed').trim().slice(0, 400) };
}

/** Apply captured tracked binary patch + untracked files onto a target workspace cleanly (zero temp files left). */
export async function applyWorkspacePatch({ subprocess, root }, patchPack, { threeWay = false, signal } = {}) {
  requireThat(Boolean(subprocess && root), 'environment-unavailable', 'target workspace subprocess is unavailable');
  if (patchPack.patch && patchPack.patch.trim().length > 0) {
    assertSafePatchContent(patchPack.patch);
    const argv = ['git', ...BASE_CONFIG, 'apply', ...(threeWay ? ['--3way'] : []), '--whitespace=nowarn', '-'];
    const res = await spawnPiped(subprocess, {
      argv, cwd: root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, stdinBuf: Buffer.from(patchPack.patch, 'utf8'), timeoutMs: 25_000, signal,
    });
    requireThat(res.exitCode === 0, 'patch-apply-failed', (res.stderr || res.stdout || 'git apply failed').trim().slice(0, 400));
  }
  for (const file of patchPack.untracked ?? []) {
    await writeSafeWorkspaceFileB64({ subprocess, root }, file.path, file.b64, { signal });
  }
  return { applied_files: patchPack.all_files ?? [] };
}

function buildHandoffDigest({ sourceWs, sourceBranch, targetBranch, transferredFiles, note, sessionRuns }) {
  const lines = [
    `Handed off from workspace "${sourceWs.name}" (branch: ${sourceBranch || 'HEAD'}) to isolated worktree branch "${targetBranch}".`,
  ];
  if (transferredFiles.length > 0) {
    lines.push(`Transferred ${transferredFiles.length} uncommitted file(s): ${transferredFiles.slice(0, 15).join(', ')}${transferredFiles.length > 15 ? '…' : ''}.`);
  }
  if (note) lines.push(`Operator handoff note: ${note}`);
  const recent = (Array.isArray(sessionRuns) ? sessionRuns : []).slice(0, 4);
  if (recent.length > 0) {
    lines.push('Recent session activity:');
    for (const r of recent) {
      const promptSnippet = String(r.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
      lines.push(`- [${r.backend}/${r.state}] ${promptSnippet || r.run_id}`);
    }
  }
  return lines.join('\n');
}

/** Create an isolated Worktree/Sandbox Clone and hand off uncommitted changes + session context cleanly. */
export async function handoffToWorktree(principal, input, { workspaces, router, git, store, daemons = null, runLineage, scriptRunner, signal }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'source workspace must be connected');
  const gitSvc = git.for(ws.anchor_path);
  if (typeof gitSvc?.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const srcEntry = router?.serving?.(ws.anchor_path) ?? null;

  const branchRes = await runGit(gitSvc, ['rev-parse', '--abbrev-ref', 'HEAD'], { maxBytes: 1024, signal });
  const sourceBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : (ws.worktree?.branch ?? 'HEAD');

  const transferChanges = input.transfer_changes !== false;
  const cleanSource = input.clean_source === true;
  const patchPack = transferChanges ? await captureWorkspacePatch(gitSvc, { baseRef: 'HEAD', subprocess: srcEntry?.subprocess ?? null, signal }) : { patch: '', tracked_files: [], untracked: [], all_files: [] };

  const parentRoot = ws.worktree?.parent_repo_root || ws.remote_root;
  const cleanBranch = input.branch ? text(input.branch, 'branch', 190) : '';
  const cleanBase = input.base_ref ? text(input.base_ref, 'base_ref', 190) : '';
  const stem = ws.name.replace(/-wt-[a-z0-9._-]+$/i, '');
  const slug = cleanBranch
    ? cleanBranch.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(-28)
    : `ho-${Math.random().toString(36).slice(2, 6)}`;

  const created = await workspaces.create(principal, {
    host_id: ws.host_id,
    root: parentRoot,
    name: `${stem}-${slug}`.slice(0, 96),
    kind: ws.kind ?? 'host',
    ...(ws.kind === 'sandbox' && ws.image ? { image: ws.image } : {}),
    worktree: {
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(cleanBase ? { base_ref: cleanBase } : {}),
    },
  });

  let appliedFiles = [];
  let checkpointBackupId = null;
  let sourceMutated = false;
  try {
    if (transferChanges && patchPack.all_files.length > 0) {
      const dstEntry = router?.serving?.(created.anchor_path) ?? { subprocess: srcEntry?.subprocess, root: created.remote_root };
      const applied = await applyWorkspacePatch(dstEntry, patchPack, { signal });
      appliedFiles = applied.applied_files;
      if (cleanSource) {
        const cp = await createWorkspaceCheckpoint(gitSvc, store, ws.workspace_id, {
          label: `Before handoff to ${created.worktree?.branch ?? created.name}`, auto: true, signal,
        });
        checkpointBackupId = cp.id;
        sourceMutated = true;
        await runGit(gitSvc, ['reset', '-q', 'HEAD'], { signal });
        await runGit(gitSvc, ['checkout', '--', '.'], { signal });
        if (patchPack.untracked.length > 0) {
          await runGit(gitSvc, ['clean', '-fd', '--', ...patchPack.untracked.map(u => u.path)], { signal });
        }
      }
    }
  } catch (err) {
    if (!sourceMutated && created?.workspace_id && typeof workspaces.remove === 'function') {
      await workspaces.remove(principal, created.workspace_id, { force: true }).catch(cleanupErr => {
        console.warn(`[worktree-handoff] rollback worktree ${created.workspace_id} failed:`, cleanupErr?.message || cleanupErr);
      });
    }
    throw err;
  }

  const sessionRuns = input.session_id && runLineage?.journal?.hasTables?.()
    ? runLineage.journal.listHistory(principal, { session_id: text(input.session_id, 'session_id', 120), limit: 6 })
    : [];
  const digest = buildHandoffDigest({
    sourceWs: ws, sourceBranch, targetBranch: created.worktree?.branch ?? created.name,
    transferredFiles: appliedFiles, note: input.note ? text(input.note, 'note', 1000) : '', sessionRuns,
  });
  saveWorkspaceHandoff(store, created.workspace_id, digest);
  await hydrateWorktreeSharedCache(principal, created, { store, workspaces, router, daemons, signal });
  const setupRuns = triggerWorktreeSetupHooks(principal, created, {
    store, workspaces, router, runner: scriptRunner ?? sharedScriptRunner,
  });
  store?.audit?.(principal, 'worktree.handoff', created.workspace_id, 'done', {
    source_workspace_id: ws.workspace_id, transferred_files: appliedFiles.length, clean_source: cleanSource,
    checkpoint_backup_id: checkpointBackupId, setup_hooks_started: setupRuns.length,
  });

  return {
    workspace: created,
    transferred_files: appliedFiles,
    checkpoint_backup_id: checkpointBackupId,
    handoff_saved: true,
    setup_runs: setupRuns,
  };
}
