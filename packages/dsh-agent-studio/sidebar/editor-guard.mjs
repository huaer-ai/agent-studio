// SC-15 & #45: the native editor sends sessionId + mtime but cannot echo the environment generation
// or content-hashed file version. Resolve the actual session (including cold persisted sessions after restart),
// never a browser-selected workspace. Persist only an integer generation in SQLite; keep bounded per-session
// read-time file version fingerprints in memory so even mtime-only Save rejects in-place same-length edits.
import { posix } from 'node:path';
import { WireError, normalizeAnchorPath, pathUnderAnchors } from './wire.mjs';

const MAX_VERSION_ENTRIES = 2048;

export function resolveSidebarSession({ctx, router, workspaces, sessionPersistence, anchorsRoot}, principal, sessionId) {
  const live = ctx.sessions.get(sessionId);
  const liveWorkdir = live ? ctx.workingDirectory?.get(live) : undefined;
  const liveHeader = live?.header?.cwd;
  const effectiveAnchorsRoot = anchorsRoot ?? workspaces?.anchorsRoot;
  const resolveFromCwd = cwd => {
    const hit = cwd ? router.locate(cwd) : undefined;
    if (!hit) {
      if (effectiveAnchorsRoot && pathUnderAnchors(effectiveAnchorsRoot, cwd)) {
        const normRoot = posix.normalize(effectiveAnchorsRoot.replace(/^\/+/, '/')).replace(/\/+$/, '') || '/';
        const normCwd = normalizeAnchorPath(cwd) ?? posix.normalize(String(cwd).replace(/^\/+/, '/'));
        const rel = posix.relative(normRoot, normCwd);
        const firstSeg = rel && rel !== '..' && !rel.startsWith('../') ? rel.split('/')[0] : '';
        const anchor = firstSeg ? posix.join(normRoot, firstSeg) : normCwd;
        return {sessionId, cwd, anchor, workspace: {anchor_path: anchor, host_id: null, state: 'removed', tombstone: true}};
      }
      return undefined;
    }
    const workspace = workspaces.byAnchor(principal, hit.anchor)
      ?? {anchor_path: hit.anchor, host_id: null, state: 'removed'};
    return {sessionId, cwd, anchor: hit.anchor, workspace};
  };
  if (liveWorkdir || liveHeader) {
    const primary = liveWorkdir ?? liveHeader;
    const resolved = resolveFromCwd(primary);
    if (resolved !== undefined) return resolved;
    if (liveHeader && liveHeader !== primary) return resolveFromCwd(liveHeader);
    return undefined;
  }
  const persistence = typeof sessionPersistence === 'function' ? sessionPersistence() : sessionPersistence;
  if (persistence && typeof persistence.stat === 'function') {
    return Promise.resolve(persistence.stat(sessionId)).then(
      stat => resolveFromCwd(stat?.header?.cwd ?? stat?.cwd),
      err => { void err; return undefined; },
    );
  }
  return undefined;
}

const stale = () => new WireError('environment-generation-changed', 'This sandbox changed. Copy your draft before closing the editor, then open a new session in a ready sandbox.', 409);
export function createSandboxEditorGuard(store) {
  const key = current => 'sandbox_editor_generation:' + JSON.stringify([store.principal, current.workspace.workspace_id, current.sessionId]);
  // Keyed by sessionId + anchor + relativePath -> { mtimeMs, version } so another tab reading cannot refresh this tab's write token.
  const readVersions = new Map();
  const versionKey = (current, relativePath) => JSON.stringify([current.sessionId, current.anchor, relativePath]);
  function rememberVersion(current, relativePath, mtimeMs, version) {
    if (!current || typeof relativePath !== 'string' || typeof version !== 'string' || version === '' || !Number.isFinite(mtimeMs)) return;
    const k = versionKey(current, relativePath);
    if (readVersions.has(k)) readVersions.delete(k);
    else if (readVersions.size >= MAX_VERSION_ENTRIES) readVersions.delete(readVersions.keys().next().value);
    readVersions.set(k, { mtimeMs, version });
  }
  function lookupVersion(current, relativePath, expectedMtimeMs) {
    if (!current || typeof relativePath !== 'string' || !Number.isFinite(expectedMtimeMs)) return undefined;
    const entry = readVersions.get(versionKey(current, relativePath));
    if (!entry) return undefined;
    // Match exact mtimeMs (within 1ms float tolerance for mtime-only clients).
    return Math.abs(entry.mtimeMs - expectedMtimeMs) <= 1 ? entry.version : undefined;
  }
  function status(current) {
    if (current?.workspace.kind !== 'sandbox') return {changed: false};
    const ws = current.workspace;
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key(current));
    const bound = row ? Number(row.value) : null;
    const destroyed = ws.error_code === 'container-destroyed-externally' || ws.connection?.code === 'container-destroyed-externally';
    const changed = destroyed || (bound !== null && bound !== ws.generation);
    return {changed, generation: ws.generation, bound_generation: bound};
  }
  return {
    status,
    rememberVersion,
    lookupVersion,
    // Called only for admitted reads, once the serving file channel has been resolved. INSERT OR IGNORE
    // means that reloading in an old session cannot adopt the replacement generation (even after restart).
    bindRead(current) {
      if (current.workspace.kind !== 'sandbox') return;
      if (status(current).changed) throw stale();
      store.db.prepare('INSERT OR IGNORE INTO deployment(key,value) VALUES(?,?)').run(key(current), String(current.workspace.generation));
    },
    checkWrite(opened, current) {
      if (opened.workspace.kind !== 'sandbox' && current?.workspace.kind !== 'sandbox') return;
      if (!current || opened.anchor !== current.anchor || opened.workspace.workspace_id !== current.workspace.workspace_id
          || opened.workspace.generation !== current.workspace.generation) throw stale();
      const state = status(current);
      // A pre-upgrade/unbound buffer has no proof it came from this generation. Generation 1 has no predecessor.
      if (state.changed || (state.generation !== 1 && state.bound_generation === null)) throw stale();
    },
  };
}
