// Wave X1-A / Y1: Orca-grade Declarative Worktree & Parallel Race Shared Dependency Cache.
// Supports saved workspace cache policies (inherited by child worktrees unless explicitly overridden),
// optional non-symlink repo `.agent-studio.json`, and safe POSIX atomic CoW reflink / symlink hydration
// on both bare hosts (`entry.subprocess.spawn`) and Docker sandboxes (host-side `daemonClient.execStart`).
import { randomUUID } from 'node:crypto';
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
// P0-1 (I10): Block secret/credential paths from ever being hydrated from host repos into worktrees/sandboxes.
const SENSITIVE_SEG_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|\.aws|\.ssh|\.gnupg|\.kube|\.docker|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore)|.*(?:secret|credential|password|token).*)$/i;
const MANIFEST_ALLOWED_DIRS = new Set([
  'node_modules', '.pnpm-store', '.yarn', '.venv', 'venv', 'target', '.gradle', '.cache',
  'vendor', '.cargo', '__pycache__', '.mypy_cache', '.pytest_cache', '.next', '.nuxt', '.turbo', 'build', 'dist',
]);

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
      Boolean(seg) && seg !== '.' && seg !== '..' && seg !== '.git' && SAFE_SEG_RE.test(seg) && !SENSITIVE_SEG_RE.test(seg),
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

export function deleteWorktreeCache(store, workspaceId) {
  if (!store?.db || !workspaceId) return;
  try { store.db.prepare('DELETE FROM deployment WHERE key=?').run(cacheKvKey(workspaceId)); }
  catch (err) { console.warn('agent-studio: deleteWorktreeCache skipped:', err?.message ?? err); }
}

export function loadEffectiveWorktreeCache(store, ws, { workspaces, principal } = {}) {
  const own = loadSavedWorktreeCache(store, ws?.workspace_id);
  // Explicit workspace override (including paths: []) takes precedence over parent inheritance & repo manifest.
  if (own !== null) return { ...own, explicit: true, inherited: false, inherited_from: null };
  if (ws?.worktree && workspaces) {
    const parent = findParentWorkspace(principal, ws, workspaces);
    if (parent) {
      const parentCfg = loadSavedWorktreeCache(store, parent.workspace_id);
      if (parentCfg !== null) {
        return { ...parentCfg, explicit: true, inherited: true, inherited_from: parent.workspace_id };
      }
    }
  }
  return { paths: [], strategy: 'reflink', explicit: false, inherited: false, inherited_from: null };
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
      try {
        const clean = assertSafeCachePath(p);
        const leaf = clean.split('/').pop();
        if (MANIFEST_ALLOWED_DIRS.has(leaf)) valid.push(clean);
      } catch (err) {
        void err;
      }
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

// Security-hardened POSIX hydrator:
// - Rejects source or destination symlink traversal outside $real_parent / $real_child.
// - Copies into a sibling temp path and atomically renames into $dst so failed reflink/timeouts never nest or corrupt $dst.
const HYDRATE_CACHE_SH = [
  'set -eu',
  'parent_root="$1"; child_root="$2"; strategy="$3"; shift 3',
  'real_parent="$(cd -- "$parent_root" 2>/dev/null && pwd -P)" || exit 0',
  'real_child="$(cd -- "$child_root" 2>/dev/null && pwd -P)" || exit 0',
  '[ "$real_parent" != "$real_child" ] || exit 0',
  'for rel in "$@"; do',
  '  src="$real_parent/$rel"; dst="$real_child/$rel"',
  '  [ -d "$src" ] && [ ! -L "$src" ] || continue',
  '  [ ! -e "$dst" ] && [ ! -L "$dst" ] || continue',
  '  real_src="$(readlink -f -- "$src" 2>/dev/null || true)"',
  '  case "$real_src" in "$real_parent"/*) ;; *) continue ;; esac',
  '  rel_dir="$(dirname -- "$rel")"',
  '  cur="$real_child"; bad=0',
  '  if [ "$rel_dir" != "." ]; then',
  '    oldifs="$IFS"; IFS="/"',
  '    for seg in $rel_dir; do',
  '      [ -n "$seg" ] || continue',
  '      cur="$cur/$seg"',
  '      if [ -L "$cur" ]; then bad=1; break; fi',
  '      if [ ! -d "$cur" ]; then mkdir -- "$cur" || { bad=1; break; }; fi',
  '    done',
  '    IFS="$oldifs"',
  '  fi',
  '  [ "$bad" = 0 ] || continue',
  '  real_dst_dir="$(cd -- "$cur" 2>/dev/null && pwd -P)" || continue',
  '  case "$real_dst_dir" in "$real_child"|"$real_child"/*) ;; *) continue ;; esac',
  '  if [ "$strategy" = "symlink" ]; then',
  '    ln -s -- "$src" "$dst" && printf "LINKED:%s\\n" "$rel"',
  '  else',
  '    tmp="$real_dst_dir/.as-cache-tmp-$$"',
  '    rm -rf -- "$tmp" 2>/dev/null || true',
  '    copied=0',
  '    if cp -a --reflink=auto -- "$src" "$tmp" 2>/dev/null; then copied=1; else rm -rf -- "$tmp" 2>/dev/null || true; if cp -a -- "$src" "$tmp" 2>/dev/null; then copied=1; fi; fi',
  '    if [ "$copied" = 1 ] && mv -- "$tmp" "$dst" 2>/dev/null; then',
  '      printf "COPIED:%s\\n" "$rel"',
  '    else',
  '      rm -rf -- "$tmp" 2>/dev/null || true',
  '    fi',
  '  fi',
  'done',
].join('\n');

async function runHostDaemonShell(daemonClient, argv, cwd, timeoutMs, signal = null) {
  if (!daemonClient || daemonClient.closed || typeof daemonClient.onNotification !== 'function') return null;
  if (typeof daemonClient.execStart !== 'function' && typeof daemonClient.call !== 'function') return null;
  if (signal?.aborted) return null;
  const execId = `cache-hyd-${randomUUID().slice(0, 8)}`;
  let out = '';
  let exitCode = 0;
  let settled = false;
  let started = false;
  const killExec = () => {
    if (!started) return;
    if (typeof daemonClient.execKill === 'function') {
      daemonClient.execKill(execId).catch(err => console.warn('agent-studio: cache execKill skipped:', err?.message ?? err));
    } else if (typeof daemonClient.call === 'function') {
      daemonClient.call('exec.kill', { id: execId }).catch(err => console.warn('agent-studio: cache exec.kill skipped:', err?.message ?? err));
    }
  };
  await new Promise(resolve => {
    const done = ({ kill = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      unsubClose?.();
      if (signal) signal.removeEventListener('abort', onAbort);
      if (kill) killExec();
      resolve();
    };
    const onAbort = () => done({ kill: true });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => done({ kill: true }), timeoutMs);
    timer.unref?.();
    const unsubClose = typeof daemonClient.onClose === 'function' ? daemonClient.onClose(() => done()) : null;
    const unsub = daemonClient.onNotification('exec.event', ev => {
      if (!ev || (ev.id ?? ev.exec_id) !== execId) return;
      if (ev.kind === 'stdout') {
        const b64 = typeof ev.data_b64 === 'string' ? ev.data_b64 : (typeof ev.data?.base64 === 'string' ? ev.data.base64 : '');
        out += b64 ? Buffer.from(b64, 'base64').toString('utf8') : (typeof ev.data?.text === 'string' ? ev.data.text : '');
      } else if (ev.kind === 'exit' || ev.kind === 'exited') {
        exitCode = ev.exit_code ?? ev.data?.exit_code ?? 0;
        done();
      }
    });
    const params = { id: execId, argv, cwd };
    const p = typeof daemonClient.execStart === 'function'
      ? daemonClient.execStart(params, { timeoutMs })
      : daemonClient.call('exec.start', params, { timeoutMs });
    p.then(() => { started = true; if (settled) killExec(); }, () => done());
  });
  return { out, exitCode };
}

/**
 * Hydrate declared shared cache paths from the parent checkout into a newly created worktree.
 * Never throws or blocks worktree creation on missing paths or container boundary differences.
 */
export async function hydrateWorktreeSharedCache(principal, createdWs, { store, workspaces, router, daemons = null, signal, timeoutMs = 20_000 } = {}) {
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
  if (!effective.explicit && effective.paths.length === 0) {
    try {
      const readTimeout = AbortSignal.timeout(2500);
      const comb = signal ? AbortSignal.any([signal, readTimeout]) : readTimeout;
      const h = entry.subprocess.spawn({
        argv: ['/bin/sh', '-c', '[ ! -L .agent-studio.json ] && [ -f .agent-studio.json ] && cat .agent-studio.json 2>/dev/null || true'],
        cwd: entry.root,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 16 * 1024 }, stderr: { maxBytes: 2048 } },
        graceMs: 500,
        signal: comb,
      });
      await h.done;
      const raw = h.collected?.stdout?.readFrom?.(0)?.text ?? '';
      const fromManifest = parseRepoCacheManifest(raw);
      if (fromManifest) effective = { ...fromManifest, explicit: false, inherited: false, inherited_from: 'manifest' };
    } catch { /* ignore manifest probe error */ }
  }
  if (effective.paths.length === 0) return { hydrated: [], skipped: true, strategy: effective.strategy };

  // Inside Docker sandboxes only childRoot is bind-mounted at /workspace; run hydration on the host via daemon
  // and force `reflink` (never host-absolute symlinks that would dangle inside the container).
  const isSandbox = createdWs.kind === 'sandbox';
  const effectiveStrategy = isSandbox ? 'reflink' : effective.strategy;
  const argv = ['/bin/sh', '-c', HYDRATE_CACHE_SH, '--', parentRoot, childRoot, effectiveStrategy, ...effective.paths];

  try {
    let out = '';
    let exitCode = 0;
    if (isSandbox) {
      const daemonClient = daemons?.getClient?.(createdWs.host_id) ?? null;
      const hostRes = await runHostDaemonShell(daemonClient, argv, parentRoot, timeoutMs, signal);
      if (!hostRes) return { hydrated: [], skipped: true, strategy: effectiveStrategy };
      out = hostRes.out;
      exitCode = hostRes.exitCode;
    } else {
      const limit = AbortSignal.timeout(timeoutMs);
      const comb = signal ? AbortSignal.any([signal, limit]) : limit;
      const handle = entry.subprocess.spawn({
        argv,
        cwd: entry.root,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 16 * 1024 }, stderr: { maxBytes: 8192 } },
        graceMs: 1500,
        signal: comb,
      });
      const outcome = await handle.done;
      out = handle.collected?.stdout?.readFrom?.(0)?.text ?? '';
      exitCode = outcome?.exitCode ?? 0;
    }
    const hydrated = out.split('\n')
      .map(line => /^(LINKED|COPIED):(.+)$/.exec(line.trim()))
      .filter(Boolean)
      .map(m => ({ mode: m[1].toLowerCase(), path: m[2] }));
    if (hydrated.length > 0) {
      store?.audit?.(principal, 'worktree.cache_hydrate', createdWs.workspace_id, 'hydrated', {
        strategy: effectiveStrategy,
        count: hydrated.length,
        paths: hydrated.map(h => h.path),
      });
    }
    return { hydrated, skipped: false, strategy: effectiveStrategy, exit_code: exitCode };
  } catch (err) {
    console.warn('agent-studio: worktree cache hydration skipped:', err?.message ?? err);
    return { hydrated: [], skipped: true, strategy: effectiveStrategy, error: err?.message ?? String(err) };
  }
}

export function dispatchWorktreeCacheRpc(method, input, principal, { workspaces, store }) {
  if (method === 'workspace.cache.get') {
    fields(input ?? {}, ['workspace_id'], ['workspace_id']);
    const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const cfg = loadEffectiveWorktreeCache(store, ws, { workspaces, principal });
    return { workspace_id: ws.workspace_id, ...cfg, presets: WORKTREE_CACHE_PRESETS };
  }
  if (method === 'workspace.cache.set') {
    fields(input ?? {}, ['workspace_id', 'paths', 'strategy'], ['workspace_id']);
    const ws = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const saved = saveWorktreeCache(store, ws.workspace_id, { paths: input.paths ?? [], strategy: input.strategy });
    store?.audit?.(principal, 'workspace.cache.set', ws.workspace_id, 'saved', {
      strategy: saved.strategy,
      paths: saved.paths,
    });
    return { workspace_id: ws.workspace_id, ...saved, explicit: true, inherited: false, inherited_from: null };
  }
  throw new StudioError('unknown-method', `unknown worktree cache method: ${method}`);
}
