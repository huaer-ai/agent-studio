// Wave X1-A: Orca-grade Declarative Worktree & Parallel Race Shared Dependency Cache.
// Supports saved workspace cache policies (inherited by child worktrees), optional repo `.agent-studio.json`,
// and fast POSIX-safe CoW reflink (`cp -a --reflink=auto`) or shared symlink hydration via `entry.subprocess.spawn`.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { findParentWorkspace } from './workspace-scripts.mjs';

export const WORKTREE_CACHE_RPC_METHODS = Object.freeze([
  'workspace.cache.get',
  'workspace.cache.set',
]);

export const WORKTREE_CACHE_PRESETS = Object.freeze([
  { id: 'node', label: 'Node (node_modules)', paths: ['node_modules'] },
  { id: 'pnpm', label: 'pnpm (.pnpm-store)', paths: ['node_modules', '.pnpm-store'] },
  { id: 'python', label: 'Python (.venv)', paths: ['.venv'] },
  { id: 'rust', label: 'Rust (target)', paths: ['target'] },
  { id: 'android', label: 'Gradle (.gradle)', paths: ['.gradle', 'apps/android/.gradle'] },
]);

const CACHE_KV_PREFIX = 'workspace_cache_cfg:';
const ALLOWED_STRATEGIES = new Set(['reflink', 'symlink']);
const MAX_CACHE_PATHS = 16;
const MAX_PATH_LEN = 128;
const SAFE_SEG_RE = /^[A-Za-z0-9._@+-]+$/;

function cacheKvKey(workspaceId) { return `${CACHE_KV_PREFIX}${workspaceId}`; }

export function assertSafeCachePath(raw) {
  requireThat(typeof raw === 'string', 'invalid-input', 'cache path must be a string');
  const trimmed = raw.trim().replace(/\/+$/, '');
  requireThat(trimmed.length > 0 && trimmed.length <= MAX_PATH_LEN, 'invalid-input', `cache path length must be 1..${MAX_PATH_LEN}`);
  requireThat(!trimmed.startsWith('/') && !trimmed.includes('\\') && !trimmed.includes('\0'), 'invalid-input', `cache path must be relative: ${trimmed}`);
  const segs = trimmed.split('/');
  requireThat(segs.length <= 6, 'invalid-input', `cache path too deep: ${trimmed}`);
  for (const seg of segs) {
    requireThat(
      Boolean(seg) && seg !== '.' && seg !== '..' && seg !== '.git' && SAFE_SEG_RE.test(seg),
      'invalid-input',
      `unsafe cache path segment "${seg}" in "${trimmed}"`,
    );
  }
  return segs.join('/');
}

export function normalizeCacheConfig(input = {}) {
  const strategy = input?.strategy === undefined || input?.strategy === null || input?.strategy === ''
    ? 'reflink'
    : text(input.strategy, 'strategy', 16).trim().toLowerCase();
  requireThat(ALLOWED_STRATEGIES.has(strategy), 'invalid-input', 'strategy must be "reflink" or "symlink"');
  const rawPaths = Array.isArray(input?.paths) ? input.paths : [];
  requireThat(rawPaths.length <= MAX_CACHE_PATHS, 'invalid-input', `at most ${MAX_CACHE_PATHS} shared cache paths allowed`);
  const seen = new Set();
  const paths = [];
  for (const item of rawPaths) {
    const clean = assertSafeCachePath(item);
    if (!seen.has(clean)) { seen.add(clean); paths.push(clean); }
  }
  return { paths, strategy };
}

export function loadSavedWorktreeCache(store, workspaceId) {
  if (!store?.db || !workspaceId) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(cacheKvKey(workspaceId));
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object') return null;
    return normalizeCacheConfig(parsed);
  } catch (err) {
    console.warn('agent-studio: loadSavedWorktreeCache skipped:', err?.message ?? err);
    return null;
  }
}

export function saveWorktreeCache(store, workspaceId, input) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  const cfg = normalizeCacheConfig(input);
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(cacheKvKey(workspaceId), JSON.stringify(cfg));
  return cfg;
}

export function loadEffectiveWorktreeCache(store, ws, { workspaces, principal } = {}) {
  const own = loadSavedWorktreeCache(store, ws?.workspace_id);
  if (own && own.paths.length > 0) return { ...own, inherited: false, inherited_from: null };
  if (ws?.worktree && workspaces) {
    const parent = findParentWorkspace(principal, ws, workspaces);
    if (parent) {
      const parentCfg = loadSavedWorktreeCache(store, parent.workspace_id);
      if (parentCfg && parentCfg.paths.length > 0) {
        return { ...parentCfg, inherited: true, inherited_from: parent.workspace_id };
      }
    }
  }
  return { ...(own ?? { paths: [], strategy: 'reflink' }), inherited: false, inherited_from: null };
}

/** Parse optional repo-root `.agent-studio.json` (shared_cache_paths / cache_strategy) safely. */
export function parseRepoCacheManifest(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawPaths = Array.isArray(parsed.shared_cache_paths)
      ? parsed.shared_cache_paths
      : (Array.isArray(parsed.worktree_cache?.paths) ? parsed.worktree_cache.paths : []);
    if (rawPaths.length === 0) return null;
    const strategy = parsed.cache_strategy ?? parsed.worktree_cache?.strategy ?? 'reflink';
    const valid = [];
    for (const p of rawPaths.slice(0, MAX_CACHE_PATHS)) {
      try { valid.push(assertSafeCachePath(p)); } catch { /* skip unsafe manifest path */ }
    }
    if (valid.length === 0) return null;
    return {
      paths: [...new Set(valid)],
      strategy: ALLOWED_STRATEGIES.has(String(strategy).toLowerCase()) ? String(strategy).toLowerCase() : 'reflink',
    };
  } catch {
    return null;
  }
}

const HYDRATE_CACHE_SH = [
  'set -eu',
  'parent_root="$1"; child_root="$2"; strategy="$3"; shift 3',
  'real_parent="$(cd -- "$parent_root" 2>/dev/null && pwd -P)" || exit 0',
  'real_child="$(cd -- "$child_root" 2>/dev/null && pwd -P)" || exit 0',
  '[ "$real_parent" != "$real_child" ] || exit 0',
  'for rel in "$@"; do',
  '  src="$real_parent/$rel"; dst="$real_child/$rel"',
  '  [ -e "$src" ] || continue',
  '  [ ! -e "$dst" ] && [ ! -L "$dst" ] || continue',
  '  real_src="$(readlink -f -- "$src" 2>/dev/null || true)"',
  '  case "$real_src" in "$real_parent"/*) ;; *) continue ;; esac',
  '  dst_dir="$(dirname -- "$dst")"',
  '  [ -d "$dst_dir" ] || mkdir -p -- "$dst_dir"',
  '  if [ "$strategy" = "symlink" ]; then',
  '    ln -s -- "$src" "$dst" && printf "LINKED:%s\\n" "$rel"',
  '  else',
  '    if cp -a --reflink=auto -- "$src" "$dst" 2>/dev/null; then',
  '      printf "COPIED:%s\\n" "$rel"',
  '    elif cp -a -- "$src" "$dst" 2>/dev/null; then',
  '      printf "COPIED:%s\\n" "$rel"',
  '    fi',
  '  fi',
  'done',
].join('\n');

/**
 * Hydrate declared shared cache paths from the parent checkout into a newly created worktree.
 * Never throws or blocks worktree creation on missing paths or container boundary differences.
 */
export async function hydrateWorktreeSharedCache(principal, createdWs, { store, workspaces, router, signal, timeoutMs = 20_000 } = {}) {
  if (!createdWs?.worktree || !router?.serving) return { hydrated: [], skipped: true, strategy: 'reflink' };
  if (createdWs.state !== EnvironmentState.ready || createdWs.connection?.state !== ChannelState.connected) {
    return { hydrated: [], skipped: true, strategy: 'reflink' };
  }
  const parentRoot = String(createdWs.worktree.parent_repo_root || '').trim();
  const childRoot = String(createdWs.remote_root || '').trim();
  if (!parentRoot || !childRoot || parentRoot === childRoot) {
    return { hydrated: [], skipped: true, strategy: 'reflink' };
  }
  let entry;
  try { entry = router.serving(createdWs.anchor_path); } catch { return { hydrated: [], skipped: true, strategy: 'reflink' }; }
  if (!entry?.subprocess) return { hydrated: [], skipped: true, strategy: 'reflink' };

  let effective = loadEffectiveWorktreeCache(store, createdWs, { workspaces, principal });
  if (effective.paths.length === 0) {
    // Check optional repo-root `.agent-studio.json` inside the new worktree.
    try {
      const readTimeout = AbortSignal.timeout(2500);
      const comb = signal ? AbortSignal.any([signal, readTimeout]) : readTimeout;
      const h = entry.subprocess.spawn({
        argv: ['/bin/sh', '-c', 'cat .agent-studio.json 2>/dev/null || true'],
        cwd: entry.root,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 16 * 1024 }, stderr: { maxBytes: 2048 } },
        graceMs: 500,
        signal: comb,
      });
      await h.done;
      const raw = h.collected?.stdout?.readFrom?.(0)?.text ?? '';
      const fromManifest = parseRepoCacheManifest(raw);
      if (fromManifest) effective = { ...fromManifest, inherited: false, inherited_from: 'manifest' };
    } catch { /* ignore manifest probe error */ }
  }
  if (effective.paths.length === 0) return { hydrated: [], skipped: true, strategy: effective.strategy };

  try {
    const limit = AbortSignal.timeout(timeoutMs);
    const comb = signal ? AbortSignal.any([signal, limit]) : limit;
    const handle = entry.subprocess.spawn({
      argv: ['/bin/sh', '-c', HYDRATE_CACHE_SH, '--', parentRoot, childRoot, effective.strategy, ...effective.paths],
      cwd: entry.root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 16 * 1024 }, stderr: { maxBytes: 8192 } },
      graceMs: 1500,
      signal: comb,
    });
    const outcome = await handle.done;
    const out = handle.collected?.stdout?.readFrom?.(0)?.text ?? '';
    const hydrated = out.split('\n')
      .map(line => /^(LINKED|COPIED):(.+)$/.exec(line.trim()))
      .filter(Boolean)
      .map(m => ({ mode: m[1].toLowerCase(), path: m[2] }));
    if (hydrated.length > 0) {
      store?.audit?.(principal, 'worktree.cache_hydrate', createdWs.workspace_id, 'hydrated', {
        strategy: effective.strategy,
        count: hydrated.length,
        paths: hydrated.map(h => h.path),
      });
    }
    return { hydrated, skipped: false, strategy: effective.strategy, exit_code: outcome?.exitCode ?? 0 };
  } catch (err) {
    console.warn('agent-studio: worktree cache hydration skipped:', err?.message ?? err);
    return { hydrated: [], skipped: true, strategy: effective.strategy, error: err?.message ?? String(err) };
  }
}

export function dispatchWorktreeCacheRpc(method, input, principal, { workspaces, store }) {
  if (method === 'workspace.cache.get') {
    fields(input ?? {}, ['workspace_id'], ['workspace_id']);
    const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const cfg = loadEffectiveWorktreeCache(store, ws, { workspaces, principal });
    return {
      workspace_id: ws.workspace_id,
      ...cfg,
      presets: WORKTREE_CACHE_PRESETS,
    };
  }
  if (method === 'workspace.cache.set') {
    fields(input ?? {}, ['workspace_id', 'paths', 'strategy'], ['workspace_id']);
    const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const saved = saveWorktreeCache(store, ws.workspace_id, { paths: input.paths ?? [], strategy: input.strategy });
    store?.audit?.(principal, 'workspace.cache.set', ws.workspace_id, 'saved', {
      strategy: saved.strategy,
      paths: saved.paths,
    });
    return { workspace_id: ws.workspace_id, ...saved, inherited: false, inherited_from: null };
  }
  throw new StudioError('unknown-method', `unknown worktree cache method: ${method}`);
}
