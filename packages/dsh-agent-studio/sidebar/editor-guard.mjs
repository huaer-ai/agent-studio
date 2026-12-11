// SC-15: the native editor sends sessionId + mtime but cannot echo the environment generation.
// Resolve the actual session, never a browser-selected workspace. Persist only an integer generation,
// never a path, draft, clipboard value or file contents. A new session gets an independent binding.
import { WireError } from './wire.mjs';

export function resolveSidebarSession({ctx, router, workspaces}, principal, sessionId) {
  const live = ctx.sessions.get(sessionId);
  const cwd = live ? (ctx.workingDirectory?.get(live) ?? live.header?.cwd) : undefined;
  const hit = cwd ? router.locate(cwd) : undefined;
  if (!hit) return undefined;
  const workspace = workspaces.byAnchor(principal, hit.anchor)
    ?? {anchor_path: hit.anchor, host_id: null, state: 'removed'};
  return {sessionId, cwd, anchor: hit.anchor, workspace};
}

const stale = () => new WireError('environment-generation-changed', 'This sandbox changed. Copy your draft before closing the editor, then open a new session in a ready sandbox.', 409);
export function createSandboxEditorGuard(store) {
  const key = current => 'sandbox_editor_generation:' + JSON.stringify([store.principal, current.workspace.workspace_id, current.sessionId]);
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
