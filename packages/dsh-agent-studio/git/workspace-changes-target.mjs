// Target-isolated execution primitives for pre-turn snapshots and captures (#50).
// Every filesystem & Git operation runs strictly on the execution target via entry.subprocess and entry.fs:
// zero central node:fs calls, zero central temp paths, zero central GIT_* leakage.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { StudioError } from '../store.mjs';
import { BASE_CONFIG, parseConfigList, unsafeConfigKeys } from './git-parse.mjs';
import { isInside, parseNumstat } from './line-diff.mjs';

const SCRATCH_DIR_RE = /^\/[^\0\r\n]*\/as-ws-changes-[A-Za-z0-9._-]+$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._-]{1,40}$/;
const GIT_SCRUB_ENV = Object.freeze({
  GIT_CONFIG_COUNT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_PAGER: 'cat',
  GIT_EDITOR: ':',
  GIT_ASKPASS: '/bin/false',
  GIT_SSH_COMMAND: '/bin/false',
  GIT_PROXY_COMMAND: '/bin/false',
  GIT_ALLOW_PROTOCOL: '',
  LC_ALL: 'C',
});
const SAFE_GIT_SH_FLAGS = '-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.alternateRefsCommand= -c core.pager=cat -c core.editor=: -c credential.helper= -c protocol.ext.allow=never -c submodule.recurse=false';
const STDERR_CAP = 16 * 1024;
const GRACE_MS = 2000;
const BINARY_PROBE_BYTES = 8000;

const INIT_WORKSPACE_SH = `
canon_path() {
  p="$1"
  if [ -d "$p" ]; then (cd -- "$p" 2>/dev/null && pwd -P) && return 0; fi
  d="$(dirname -- "$p")"; b="$(basename -- "$p")"
  if [ -d "$d" ]; then c="$(cd -- "$d" 2>/dev/null && pwd -P)" || c="$d"; printf '%s/%s\\n' "\${c%/}" "$b"; else printf '%s\\n' "$p"; fi
}
tag="$1"; cwd="$2"; git_hint="$3"
cwd_c="$(canon_path "$cwd")"
home_c="$(canon_path "\${HOME:-$cwd_c}")"
raw_tmp="\${TMPDIR:-/tmp}"
mkdir -p -- "$raw_tmp" 2>/dev/null || true
tmp_c="$(canon_path "$raw_tmp")"
umask 077
scratch="$(mktemp -d "\${tmp_c%/}/as-ws-changes-\${tag}-XXXXXX")" || exit 1
chmod 700 -- "$scratch" 2>/dev/null || true
mkdir -p -- "$scratch/objects" || { rm -rf -- "$scratch"; exit 1; }
chmod 700 -- "$scratch/objects" 2>/dev/null || true
git_bin=""
if [ -n "$git_hint" ]; then
  if [ "\${git_hint#/}" != "$git_hint" ]; then [ -x "$git_hint" ] && git_bin="$git_hint"; else git_bin="$(command -v -- "$git_hint" 2>/dev/null || true)"; fi
fi
[ -z "$git_bin" ] && git_bin="$(command -v git 2>/dev/null || true)"
printf 'CWD=%s\\nHOME=%s\\nTMP=%s\\nSCRATCH=%s\\nGIT=%s\\n' "$cwd_c" "$home_c" "$tmp_c" "$scratch" "$git_bin"
[ -n "$git_bin" ] || exit 0
rp_out="$("$git_bin" ${SAFE_GIT_SH_FLAGS} -C "$cwd_c" rev-parse --show-toplevel --absolute-git-dir --git-path objects 2>&1)"
rc=$?
if [ "$rc" -eq 128 ]; then printf 'NOT_GIT=1\\n'; exit 0; fi
if [ "$rc" -ne 0 ]; then printf '%s\\n' "$rp_out" >&2; exit "$rc"; fi
i=0
printf '%s\\n' "$rp_out" | while IFS= read -r line; do
  case "$line" in /*) abs="$line" ;; *) abs="$cwd_c/$line" ;; esac
  case "$i" in
    0) printf 'REPO_ROOT=%s\\n' "$(canon_path "$abs")" ;;
    1) printf 'GIT_DIR=%s\\n' "$(canon_path "$abs")" ;;
    2) printf 'REPO_OBJECTS=%s\\n' "$(canon_path "$abs")" ;;
  esac
  i=$((i + 1))
done
`;

const SNAPSHOT_TREE_SH = `
scratch="$1"; git_dir="$2"; obj_dir="$3"; alt_dir="$4"; git_bin="$5"; repo_root="$6"; excl="$7"
umask 077
snap="$(mktemp -d "\${scratch%/}/index-XXXXXX")" || exit 1
chmod 700 -- "$snap" 2>/dev/null || true
trap 'rm -rf -- "$snap"' EXIT INT TERM
idx="$snap/index"
if [ -f "$git_dir/index" ]; then cp -p -- "$git_dir/index" "$idx" 2>/dev/null || cp -- "$git_dir/index" "$idx" || exit 1; fi
export GIT_INDEX_FILE="$idx"
export GIT_OBJECT_DIRECTORY="$obj_dir"
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$alt_dir"
export GIT_CONFIG_COUNT=0 GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
if [ -n "$excl" ]; then
  "$git_bin" ${SAFE_GIT_SH_FLAGS} -C "$repo_root" --git-dir="$git_dir" --work-tree="$repo_root" add --all --ignore-errors -- . ":(exclude)$excl" >/dev/null
else
  "$git_bin" ${SAFE_GIT_SH_FLAGS} -C "$repo_root" --git-dir="$git_dir" --work-tree="$repo_root" add --all --ignore-errors >/dev/null
fi
rc=$?
if [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then exit "$rc"; fi
"$git_bin" ${SAFE_GIT_SH_FLAGS} -C "$repo_root" --git-dir="$git_dir" write-tree
`;

async function runTargetCommand(subprocess, { argv, cwd, env = {}, stdinData, maxBytes = 8 * 1024 * 1024, timeoutMs = 30000, signal }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  combined.throwIfAborted();
  const handle = subprocess.spawn({
    argv,
    cwd,
    stdio: {
      stdin: stdinData !== undefined ? 'pipe' : 'ignore',
      stdout: { maxBytes },
      stderr: { maxBytes: STDERR_CAP },
    },
    graceMs: GRACE_MS,
    env: { ...GIT_SCRUB_ENV, ...env },
    signal: combined,
  });
  if (stdinData !== undefined && handle.stdin) {
    handle.stdin.on('error', () => {});
    handle.stdin.end(stdinData);
  }
  const outcome = await handle.done;
  if (combined.aborted) {
    throw new StudioError('cancelled', timeout.aborted ? `target command timed out after ${timeoutMs}ms` : 'target command aborted');
  }
  const stdout = handle.collected?.stdout?.readFrom(0) ?? { text: '', lossy: false };
  const stderr = handle.collected?.stderr?.readFrom(0)?.text ?? '';
  return { exitCode: outcome.exitCode ?? -1, stdout: stdout.text, stderr, truncated: stdout.lossy === true };
}

function assertOk(result, what) {
  if (result.exitCode !== 0) throw new Error(`${what} failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
  return result;
}

function parseFacts(text) {
  const facts = {};
  for (const line of String(text ?? '').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) facts[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return facts;
}

async function isSafeTargetRepoConfig({ subprocess, gitExe, repoRoot, gitDir, cwd, timeoutMs = 30000, signal }) {
  // #190 / #217: inspect the discovered repo's exact gitDir via --git-dir + --no-includes so core.worktree
  // pointing outside targetCwd cannot redirect `git -C repoRoot config` away from the real .git/config.
  if (typeof gitDir !== 'string' || !gitDir.startsWith('/')) return false;
  const cfgRes = await runTargetCommand(subprocess, {
    argv: [gitExe, ...BASE_CONFIG, '--git-dir', gitDir, 'config', '--no-includes', '--show-scope', '--list', '-z'],
    cwd: cwd || repoRoot,
    maxBytes: 1 << 20,
    timeoutMs,
    signal,
  });
  return cfgRes.exitCode === 0 && !cfgRes.truncated && unsafeConfigKeys(parseConfigList(cfgRes.stdout)).length === 0;
}

export async function initTargetWorkspace({ subprocess, gitHint = 'git', targetCwd, tag, timeoutMs = 30000, signal }) {
  const safeTag = SAFE_TAG_RE.test(String(tag ?? '')) ? String(tag) : 'session';
  const res = assertOk(
    await runTargetCommand(subprocess, {
      argv: ['/bin/sh', '-c', INIT_WORKSPACE_SH, 'as-ws', safeTag, targetCwd, gitHint],
      cwd: targetCwd,
      maxBytes: 65536,
      timeoutMs,
      signal,
    }),
    'workspace-changes target init',
  );
  const f = parseFacts(res.stdout);
  const cwd = f.CWD || posix.normalize(targetCwd);
  const home = f.HOME || '';
  const tmp = f.TMP || '/tmp';
  const scratchDir = f.SCRATCH;
  if (!scratchDir || !SCRATCH_DIR_RE.test(scratchDir)) throw new Error(`unexpected target scratch directory: ${String(scratchDir)}`);
  const paths = { cwd, home, temporaryRoots: [...new Set(['/tmp', tmp])] };
  if (!f.GIT || f.NOT_GIT === '1' || !f.REPO_ROOT || !f.GIT_DIR || !f.REPO_OBJECTS) {
    return { paths, scratchDir, gitExe: f.GIT || '', repo: null };
  }
  if (!isInside(f.REPO_ROOT, cwd)) {
    return { paths, scratchDir, gitExe: f.GIT, repo: null };
  }
  if (!await isSafeTargetRepoConfig({ subprocess, gitExe: f.GIT, repoRoot: f.REPO_ROOT, gitDir: f.GIT_DIR, cwd, timeoutMs, signal })) {
    return { paths, scratchDir, gitExe: f.GIT, repo: null };
  }
  const excludes = isInside(f.REPO_ROOT, scratchDir) ? posix.relative(f.REPO_ROOT, scratchDir) : '';
  return {
    paths,
    scratchDir,
    gitExe: f.GIT,
    repo: {
      root: f.REPO_ROOT,
      gitDir: f.GIT_DIR,
      repoObjects: f.REPO_OBJECTS,
      objectsDir: `${scratchDir.replace(/\/+$/, '')}/objects`,
      excludes,
    },
  };
}

export async function snapshotTargetTree({ subprocess, workspace, targetCwd, timeoutMs = 30000, signal }) {
  const { scratchDir, gitExe, repo } = workspace;
  if (!await isSafeTargetRepoConfig({ subprocess, gitExe, repoRoot: repo.root, gitDir: repo.gitDir, cwd: targetCwd, timeoutMs, signal })) {
    throw new StudioError('git-unsafe-config', 'refusing automatic git snapshot: unsafe repository git configuration');
  }
  const res = assertOk(
    await runTargetCommand(subprocess, {
      argv: [
        '/bin/sh', '-c', SNAPSHOT_TREE_SH, 'as-ws',
        scratchDir, repo.gitDir, repo.objectsDir, repo.repoObjects, gitExe, repo.root, repo.excludes,
      ],
      cwd: targetCwd,
      maxBytes: 4096,
      timeoutMs,
      signal,
    }),
    'workspace-changes snapshot',
  );
  const tree = res.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`invalid snapshot tree id: ${tree}`);
  return tree;
}

const gitEnv = repo => ({ GIT_OBJECT_DIRECTORY: repo.objectsDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.repoObjects });

export async function diffTargetTrees({ subprocess, gitExe, repo, before, after, outputMaxBytes, timeoutMs, signal }) {
  if (before === after) return [];
  const res = assertOk(
    await runTargetCommand(subprocess, {
      argv: [gitExe, ...BASE_CONFIG, '-C', repo.root, '--git-dir', repo.gitDir, 'diff-tree', '-r', '-M', '-z', '--numstat', before, after],
      cwd: repo.root,
      env: gitEnv(repo),
      maxBytes: outputMaxBytes,
      timeoutMs,
      signal,
    }),
    'git diff-tree',
  );
  if (res.truncated) throw new Error('git diff-tree output exceeded configured cap');
  return parseNumstat(res.stdout);
}

export async function readTargetSnapshotBlob({ subprocess, gitExe, repo, tree, path, maxFileBytes, timeoutMs, signal }) {
  const lsRes = assertOk(
    await runTargetCommand(subprocess, {
      argv: [gitExe, ...BASE_CONFIG, '-C', repo.root, '--git-dir', repo.gitDir, 'ls-tree', '-z', '-l', tree, '--', path],
      cwd: repo.root,
      env: { ...gitEnv(repo), GIT_LITERAL_PATHSPECS: '1' },
      maxBytes: 65536,
      timeoutMs,
      signal,
    }),
    'git ls-tree',
  );
  const entry = lsRes.stdout.split('\0')[0] ?? '';
  const match = /^\d+ (\S+) ([0-9a-f]+) +(\d+)\t/.exec(entry);
  if (match === null || match[1] !== 'blob') return { kind: 'absent' };
  const size = Number(match[3]);
  if (size > maxFileBytes) return { kind: 'oversized' };
  const blobRes = assertOk(
    await runTargetCommand(subprocess, {
      argv: [gitExe, ...BASE_CONFIG, '-C', repo.root, '--git-dir', repo.gitDir, 'cat-file', 'blob', match[2]],
      cwd: repo.root,
      env: gitEnv(repo),
      maxBytes: maxFileBytes + 1,
      timeoutMs,
      signal,
    }),
    'git cat-file',
  );
  if (blobRes.truncated) return { kind: 'oversized' };
  return { kind: 'text', text: blobRes.stdout };
}

export async function targetGitlinkPaths({ subprocess, gitExe, repo, outputMaxBytes, timeoutMs, signal }) {
  const res = assertOk(
    await runTargetCommand(subprocess, {
      argv: [gitExe, ...BASE_CONFIG, '-C', repo.root, '--git-dir', repo.gitDir, '--work-tree', repo.root, 'ls-files', '-z', '--stage'],
      cwd: repo.root,
      env: gitEnv(repo),
      maxBytes: outputMaxBytes,
      timeoutMs,
      signal,
    }),
    'git ls-files',
  );
  const links = new Set();
  for (const entry of res.stdout.split('\0')) {
    if (entry.startsWith('160000 ')) links.add(entry.slice(entry.indexOf('\t') + 1));
  }
  return links;
}

export async function targetIgnoredPaths({ subprocess, gitExe, repo, relPaths, outputMaxBytes, timeoutMs, signal }) {
  if (relPaths.length === 0) return new Set();
  const res = await runTargetCommand(subprocess, {
    argv: [gitExe, ...BASE_CONFIG, '-C', repo.root, '--git-dir', repo.gitDir, '--work-tree', repo.root, 'check-ignore', '-z', '--stdin'],
    cwd: repo.root,
    env: gitEnv(repo),
    stdinData: `${relPaths.join('\0')}\0`,
    maxBytes: outputMaxBytes,
    timeoutMs,
    signal,
  });
  if (res.exitCode === 1) return new Set();
  return new Set(assertOk(res, 'git check-ignore').stdout.split('\0').filter(Boolean));
}

export async function captureTargetFile({ fs, targetPath, cwd, maxBytes, signal }) {
  let target;
  try {
    target = await fs.resolve(targetPath, { cwd, signal });
  } catch (err) {
    if (err?.code === 'FS_NOT_FOUND' || err?.code === 'ENOENT') {
      return { canonical: posix.resolve(cwd, targetPath), capture: { kind: 'absent' } };
    }
    throw err;
  }
  const canonical = fs.processPath(target);
  const info = await fs.stat(target, signal);
  if (!info) return { canonical, capture: { kind: 'absent' } };
  if (info.type !== 'file') return { canonical, capture: undefined };
  if (Number.isSafeInteger(info.size) && info.size > maxBytes) return { canonical, capture: { kind: 'oversized' } };
  const raw = await fs.readBytes(target, signal, maxBytes + 1);
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length > maxBytes) return { canonical, capture: { kind: 'oversized' } };
  return {
    canonical,
    capture: {
      kind: 'file',
      hash: createHash('sha1').update(bytes).digest('hex'),
      binary: bytes.subarray(0, BINARY_PROBE_BYTES).includes(0),
      text: bytes.subarray(0, BINARY_PROBE_BYTES).includes(0) ? undefined : bytes.toString('utf8'),
    },
  };
}

export function sameTargetCapture(a, b) {
  if (a.kind === 'absent' || b.kind === 'absent') return a.kind === b.kind;
  return a.kind === 'file' && b.kind === 'file' && a.hash === b.hash;
}

export async function removeTargetScratch({ subprocess, targetCwd, scratchDir }) {
  if (!subprocess || !scratchDir || !SCRATCH_DIR_RE.test(scratchDir)) return;
  try {
    await runTargetCommand(subprocess, {
      argv: ['/bin/rm', '-rf', '--', scratchDir],
      cwd: targetCwd || '/',
      maxBytes: 4096,
      timeoutMs: 10000,
    });
  } catch (err) {
    void err;
  }
}
