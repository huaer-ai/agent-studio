// v2.8 Git Hunk-Level Stage/Unstage/Revert & Commit History / Per-Commit Diff Browser:
// Pure unified diff hunk extraction + zero-SSH remote/sandbox `git apply` & `git log/show`.
import { createHash } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV, redact } from './git-parse.mjs';

const SAFE_HASH_RE = /^[0-9a-fA-F]{7,40}$/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const MAX_COMMIT_DIFF_BYTES = 96 * 1024;
const GIT_SAFE_ENV = Object.freeze({
  ...BASE_ENV,
  GIT_OPTIONAL_LOCKS: '0',
});

function enqueueGitWrite(gitSvc, fn) {
  if (gitSvc?.queue && typeof gitSvc.queue.then === 'function') {
    const queued = gitSvc.queue.then(fn, fn);
    gitSvc.queue = queued.then(() => undefined, () => undefined);
    return queued;
  }
  return fn();
}

function validateRepoRelPath(raw) {
  requireThat(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 1024, 'invalid-input', 'path is required');
  const clean = raw.replace(/\\/g, '/').trim();
  const segs = clean.split('/');
  requireThat(!clean.startsWith('/') && !clean.includes('\0') && !segs.includes('..') && !segs.includes('.git'),
    'invalid-input', 'path must be a safe repository-relative path');
  return clean;
}

/**
 * Parse a single-file unified diff into its file header lines and individual `@@ ... @@` hunks.
 * Preserves trailing `\ No newline at end of file` markers inside each hunk so `git apply` stays exact.
 */
export function parseUnifiedHunks(diffText) {
  const raw = String(diffText ?? '');
  if (!raw.trim()) return { header: [], hunks: [] };
  // Split ONLY on `\n` so CRLF lines preserve trailing `\r` for exact `git apply` matching.
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const header = [];
  const hunks = [];
  let current = null;

  for (const line of lines) {
    const cleanHeaderLine = line.endsWith('\r') ? line.slice(0, -1) : line;
    const hm = HUNK_HEADER_RE.exec(cleanHeaderLine);
    if (hm) {
      current = {
        index: hunks.length,
        header: cleanHeaderLine,
        old_start: Number(hm[1]),
        old_count: hm[2] === undefined ? 1 : Number(hm[2]),
        new_start: Number(hm[3]),
        new_count: hm[4] === undefined ? 1 : Number(hm[4]),
        context: (hm[5] || '').trim(),
        lines: [cleanHeaderLine],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      header.push(cleanHeaderLine);
    } else {
      current.lines.push(line);
    }
  }
  return { header, hunks };
}

/** Build a minimal apply-ready unified patch containing ONLY hunk `hunkIndex` of a file's diff. */
export function buildSingleHunkPatch(diffText, hunkIndex) {
  const idx = Number(hunkIndex);
  requireThat(Number.isInteger(idx) && idx >= 0, 'invalid-input', 'hunk_index must be a non-negative integer');
  const { header, hunks } = parseUnifiedHunks(diffText);
  requireThat(idx < hunks.length, 'hunk-not-found', `hunk #${idx} not found (file has ${hunks.length} hunk${hunks.length === 1 ? '' : 's'})`);
  const hasFromTo = header.some(l => l.startsWith('--- ')) && header.some(l => l.startsWith('+++ '));
  requireThat(hasFromTo, 'hunk-patch-invalid', 'diff header missing --- / +++ markers (binary or mode-only change)');
  const filteredHeader = header.filter(l => !l.startsWith('new file mode ') && !l.startsWith('deleted file mode '));
  return `${filteredHeader.join('\n')}\n${hunks[idx].lines.join('\n')}\n`;
}

async function runPipedGit(subprocess, cwd, gitArgs, { gitBin = 'git', stdinText = '', timeoutMs = 20_000, maxBytes = 256 * 1024, signal } = {}) {
  requireThat(Boolean(subprocess && typeof subprocess.spawn === 'function'), 'subprocess-unavailable', 'workspace subprocess runtime unavailable');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const hasStdin = typeof stdinText === 'string' && stdinText.length > 0;
    const handle = subprocess.spawn({
      argv: [gitBin, ...BASE_CONFIG, ...gitArgs],
      cwd,
      env: GIT_SAFE_ENV,
      stdio: {
        stdin: hasStdin ? 'pipe' : 'ignore',
        stdout: { maxBytes },
        stderr: { maxBytes: 32 * 1024 },
      },
      graceMs: 1500,
      signal: ctrl.signal,
    });
    if (hasStdin && handle.stdin) {
      handle.stdin.on?.('error', err => { void err; });
      handle.stdin.write(Buffer.from(stdinText, 'utf8'));
      handle.stdin.end();
    }
    const done = await handle.done;
    const stdoutView = handle.collected?.stdout?.readFrom?.(0);
    const stdout = stdoutView?.text ?? '';
    const truncated = Boolean(stdoutView?.truncated || handle.collected?.stdout?.truncated);
    const stderr = handle.collected?.stderr?.readFrom?.(0)?.text ?? '';
    return { exitCode: done?.exitCode ?? -1, stdout, stderr, truncated };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/**
 * Stage, unstage, or revert a single unified diff hunk on a tracked file in the workspace.
 * - action="stage": extracts hunk from unstaged diff -> `git apply --cached -`
 * - action="unstage": extracts hunk from staged diff -> `git apply --cached -R -`
 * - action="revert": requires confirm=true; extracts hunk from unstaged diff -> `git apply -R -`
 */
export async function applyWorkspaceHunk({ entry, gitSvc, path, hunk_index, action, confirm = false, expected_diff_hash = '', signal }) {
  const relPath = validateRepoRelPath(path);
  const act = String(action ?? '').trim().toLowerCase();
  requireThat(act === 'stage' || act === 'unstage' || act === 'revert', 'invalid-input', 'action must be stage, unstage, or revert');
  if (act === 'revert') {
    requireThat(confirm === true, 'confirm-required', 'reverting a hunk discards working tree changes and requires confirm: true');
  }
  const subprocess = entry?.subprocess;
  const cwd = entry?.root ?? gitSvc?.root;
  requireThat(Boolean(subprocess && cwd), 'environment-unavailable', 'workspace runtime unavailable');
  return enqueueGitWrite(gitSvc, async () => {
    signal?.throwIfAborted();
    if (typeof gitSvc?.guard === 'function') await gitSvc.guard(signal, { fresh: true });
    const diffArgs = act === 'unstage'
      ? ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', '--', relPath]
      : ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', '--', relPath];
    const gitBin = typeof gitSvc?.git === 'string' && gitSvc.git.trim() ? gitSvc.git.trim() : 'git';
    const diffRes = await runPipedGit(subprocess, cwd, diffArgs, { gitBin, maxBytes: 512 * 1024, signal });
    requireThat(diffRes.exitCode === 0, 'git-diff-failed', redact(diffRes.stderr || 'git diff failed', []).trim().slice(0, 300));
    requireThat(!diffRes.truncated, 'diff-too-large', 'file diff exceeds 512 KiB limit; stage or revert the full file instead');

    const patch = buildSingleHunkPatch(diffRes.stdout, hunk_index);
    const wantHash = typeof expected_diff_hash === 'string' ? expected_diff_hash.trim().toLowerCase() : '';
    if (wantHash) {
      requireThat(wantHash.length >= 12 && /^[0-9a-f]{12,64}$/.test(wantHash), 'invalid-input', 'expected_diff_hash must be 12..64 hex chars');
      const actualHash = createHash('sha256').update(patch.replace(/\r\n/g, '\n')).digest('hex');
      requireThat(actualHash.startsWith(wantHash), 'file-changed', 'hunk content changed before apply; refresh diff and retry');
    }
    const applyArgs = act === 'stage'
      ? ['apply', '--cached', '--whitespace=nowarn', '-']
      : act === 'unstage'
        ? ['apply', '--cached', '-R', '--whitespace=nowarn', '-']
        : ['apply', '-R', '--whitespace=nowarn', '-'];
    const applyRes = await runPipedGit(subprocess, cwd, applyArgs, { gitBin, stdinText: patch, signal });
    if (applyRes.exitCode !== 0) {
      throw new StudioError('hunk-apply-failed', redact(applyRes.stderr || applyRes.stdout || `git apply (${act}) failed`, []).trim().slice(0, 320));
    }

    const status = gitSvc && typeof gitSvc.status === 'function' ? await gitSvc.status(signal) : null;
    return { applied: true, action: act, path: relPath, hunk_index: Number(hunk_index), ...(status ? { status } : {}) };
  });
}

function parseShortStat(line) {
  const s = String(line ?? '');
  const files = Number(/(\d+)\s+files?\s+changed/.exec(s)?.[1] ?? 0);
  const insertions = Number(/(\d+)\s+insertions?\(\+\)/.exec(s)?.[1] ?? 0);
  const deletions = Number(/(\d+)\s+deletions?\(-\)/.exec(s)?.[1] ?? 0);
  return { files, insertions, deletions };
}

/** List recent Git commits with shortstat counts and branch/tag decorations. */
export async function listWorkspaceCommits(gitSvc, { limit = 25, signal } = {}) {
  requireThat(Boolean(gitSvc && typeof gitSvc.run === 'function'), 'invalid-git-service');
  if (typeof gitSvc.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const n = Math.max(1, Math.min(60, Math.floor(Number(limit) || 25)));
  const res = await gitSvc.run(
    [gitSvc.git, ...BASE_CONFIG, 'log', '--no-ext-diff', '--no-textconv', `-n`, String(n), '--format=__COMMIT__%x1f%H%x1f%h%x1f%an%x1f%ar%x1f%s%x1f%D', '--shortstat'],
    { cwd: gitSvc.root, env: GIT_SAFE_ENV, maxBytes: 256 * 1024, signal },
  );
  if (res.exitCode !== 0) {
    const errText = (res.stderr || '').toLowerCase();
    if (errText.includes('does not have any commits') || errText.includes('bad default revision')) {
      return { commits: [] };
    }
    throw new StudioError('git-log-failed', (res.stderr || 'git log failed').trim().slice(0, 300));
  }
  const commits = [];
  let cur = null;
  for (const rawLine of String(res.stdout ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('__COMMIT__\x1f')) {
      const [, hash, short_hash, author, relative_time, subject, refsRaw = ''] = line.split('\x1f');
      const refs = refsRaw ? refsRaw.split(',').map(r => r.trim()).filter(Boolean).slice(0, 6) : [];
      cur = { hash, short_hash, author, relative_time, subject, refs, files_changed: 0, insertions: 0, deletions: 0 };
      commits.push(cur);
    } else if (cur && line.includes('changed')) {
      const st = parseShortStat(line);
      cur.files_changed = st.files;
      cur.insertions = st.insertions;
      cur.deletions = st.deletions;
    }
  }
  return { commits };
}

/** Inspect a single commit's full metadata, changed files list, and bounded unified diff. */
export async function showWorkspaceCommit(gitSvc, { hash, path = '', signal } = {}) {
  requireThat(Boolean(gitSvc && typeof gitSvc.run === 'function'), 'invalid-git-service');
  if (typeof gitSvc.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const cleanHash = String(hash ?? '').trim();
  requireThat(SAFE_HASH_RE.test(cleanHash), 'invalid-input', 'hash must be a 7-40 char hex commit SHA');
  const relPath = path ? validateRepoRelPath(path) : '';

  const metaRes = await gitSvc.run(
    [gitSvc.git, ...BASE_CONFIG, 'show', '--no-patch', '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ai%x1f%s%x1f%b', cleanHash],
    { cwd: gitSvc.root, env: GIT_SAFE_ENV, maxBytes: 64 * 1024, signal },
  );
  requireThat(metaRes.exitCode === 0, 'commit-not-found', (metaRes.stderr || `commit ${cleanHash} not found`).trim().slice(0, 240));
  const [fullHash, shortHash, author, email, date, subject, ...bodyRest] = String(metaRes.stdout ?? '').split('\x1f');
  const body = bodyRest.join('\x1f').trim();

  const numRes = await gitSvc.run(
    [gitSvc.git, ...BASE_CONFIG, 'show', '--no-ext-diff', '--no-textconv', '--format=', '--numstat', cleanHash],
    { cwd: gitSvc.root, env: GIT_SAFE_ENV, maxBytes: 64 * 1024, signal },
  );
  const files = [];
  if (numRes.exitCode === 0) {
    for (const line of String(numRes.stdout ?? '').split('\n')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!m) continue;
      files.push({
        path: m[3],
        additions: m[1] === '-' ? 0 : Number(m[1]),
        deletions: m[2] === '-' ? 0 : Number(m[2]),
        binary: m[1] === '-' || m[2] === '-',
      });
    }
  }

  const diffArgs = [gitSvc.git, ...BASE_CONFIG, 'show', '--format=', '--no-ext-diff', '--no-textconv', '--no-color', cleanHash];
  if (relPath) diffArgs.push('--', relPath);
  const diffRes = await gitSvc.run(diffArgs, { cwd: gitSvc.root, env: GIT_SAFE_ENV, maxBytes: MAX_COMMIT_DIFF_BYTES, signal });
  return {
    hash: fullHash || cleanHash,
    short_hash: shortHash || cleanHash.slice(0, 7),
    author: author || '',
    email: email || '',
    date: date || '',
    subject: subject || '',
    body,
    files,
    diff: diffRes.exitCode === 0 ? String(diffRes.stdout ?? '') : '',
    truncated: Boolean(diffRes.truncated),
  };
}
