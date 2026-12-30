// Target-isolated workspace/changes bridge for @deepseek-ai/dsh-workspace-changes (#50).
// Prevents DSH's central TurnRecorder from calling central fs or spawning target git without private GIT_INDEX_FILE.
import { posix } from 'node:path';
import { RemoteTurnRecorder } from './workspace-changes-recorder.mjs';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const DEFAULTS = Object.freeze({
  timeoutMs: 30000,
  outputMaxBytes: 8 * 1024 * 1024,
  maxFiles: 500,
  maxFileBytes: 2 * 1024 * 1024,
  diffTimeoutMs: 100,
});

const under = (base, path) => typeof base === 'string' && typeof path === 'string' && (path === base || path.startsWith(base.endsWith('/') ? base : `${base}/`));
const isWorkspaceChangesFiber = fiber => fiber?.name === 'workspace-changes' || fiber?.runtime?.name === 'workspace-changes';
const eligibleSession = session => {
  const { cwd, origin, delegationDepth } = session?.header ?? {};
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd;
};

/**
 * Install the target-isolated WorkspaceChanges bridge on Cordis `ctx` (zero DSH core fork, N4).
 * Studio workspace sessions never trigger native `dsh-workspace-changes`, while non-Studio
 * local sessions continue using native `dsh-workspace-changes` untouched.
 */
export function installWorkspaceChangesBridge({ ctx, router, anchorsRoot, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const recorders = new Map();
  const byId = new Map();
  const mutations = new WeakMap();
  const hookedCallbacks = new WeakMap();
  const disposers = [];

  const isStudioCwd = cwd => {
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) return false;
    return router.locate(cwd) !== undefined || (typeof anchorsRoot === 'string' && anchorsRoot !== '' && under(posix.normalize(anchorsRoot), posix.normalize(cwd)));
  };
  const isStudioSession = session => isStudioCwd(session?.header?.cwd);

  const eventsRaw = ctx.events[CORDIS_ORIGINAL] ?? ctx.events;
  const wrapNativeHooks = () => {
    const hooks = eventsRaw?._hooks?.['session/event'];
    if (!Array.isArray(hooks)) return;
    for (const hook of hooks) {
      if (!isWorkspaceChangesFiber(hook?.ctx?.fiber) || hookedCallbacks.has(hook)) continue;
      const original = hook.callback;
      hookedCallbacks.set(hook, original);
      hook.callback = function guardedWorkspaceChangesSessionEvent(session, ...rest) {
        if (isStudioSession(session)) return;
        return original.call(this, session, ...rest);
      };
    }
  };
  const restoreNativeHooks = () => {
    const hooks = eventsRaw?._hooks?.['session/event'];
    if (!Array.isArray(hooks)) return;
    for (const hook of hooks) {
      const orig = hookedCallbacks.get(hook);
      if (orig) { hook.callback = orig; hookedCallbacks.delete(hook); }
    }
  };
  const restoreHooksForFiber = fiber => {
    const hooks = eventsRaw?._hooks?.['session/event'];
    if (!Array.isArray(hooks)) return;
    for (const hook of hooks) {
      if (hook?.ctx?.fiber === fiber && hookedCallbacks.has(hook)) {
        hook.callback = hookedCallbacks.get(hook);
        hookedCallbacks.delete(hook);
      }
    }
  };

  wrapNativeHooks();
  disposers.push(ctx.on('internal/plugin', fiber => {
    if (!isWorkspaceChangesFiber(fiber)) return;
    if (fiber.uid === null) restoreHooksForFiber(fiber);
    else queueMicrotask(wrapNativeHooks);
  }));
  disposers.push(ctx.on('internal/status', fiber => {
    if (isWorkspaceChangesFiber(fiber) && fiber.uid !== null) wrapNativeHooks();
  }));
  disposers.push(ctx.on('internal/listener', name => {
    if (name === 'session/event') queueMicrotask(wrapNativeHooks);
  }));

  const dropRecorder = session => {
    const rec = recorders.get(session);
    if (!rec) return Promise.resolve();
    recorders.delete(session);
    if (byId.get(session.id) === rec) byId.delete(session.id);
    return rec.dispose();
  };
  const forgottenSessions = new Set();

  const recorderFor = (session, cwd) => {
    const hit = router.locate(cwd);
    if (!hit) return undefined;
    let entry;
    try { entry = router.serving(hit.anchor); } catch { return undefined; }
    forgottenSessions.delete(session.id);
    let rec = recorders.get(session);
    if (rec && (rec.anchor !== hit.anchor || rec.entryKey !== entry.key || rec.entryGeneration !== entry.generation)) {
      void dropRecorder(session);
      rec = undefined;
    }
    if (!rec) {
      rec = new RemoteTurnRecorder({
        session, anchor: hit.anchor, router, entry, config: cfg, warn: msg => ctx.logger?.warn?.(msg),
      });
      recorders.set(session, rec);
      byId.set(session.id, rec);
    }
    return rec;
  };

  disposers.push(ctx.on('session/event', (session, event) => {
    if (!isStudioSession(session)) return;
    if (event.type === 'turn/start') {
      const cwd = eligibleSession(session);
      if (cwd !== undefined) recorderFor(session, cwd)?.start(event.data.turn);
      return;
    }
    recorders.get(session)?.observeEvent(event);
    if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn);
  }, { prepend: true }));

  disposers.push(ctx.on('session/disposed', session => { void dropRecorder(session); }));
  disposers.push(ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const session = agent?.session;
    if (!session || !isStudioSession(session)) return;
    await recorders.get(session)?.stopping(turn);
  }, { prepend: true }));

  const captureIntent = async (target, actor) => {
    const rec = actor === undefined ? undefined : mutations.get(actor);
    if (!rec) return;
    try {
      const path = ctx.fs.processPath(target);
      rec.capture(path);
      await rec.settled();
    } catch (err) {
      ctx.logger?.warn?.(`agent-studio workspace-changes capture skipped: ${String(err?.message ?? err)}`);
    }
  };
  for (const intent of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
    disposers.push(ctx.on(intent, async (target, actor, next) => {
      const result = await next();
      await captureIntent(target, actor);
      return result;
    }, { prepend: true }));
  }
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec?.agent?.session;
    const rec = session && isStudioSession(session) ? recorders.get(session) : undefined;
    if (rec) {
      mutations.set(exec, rec);
      await rec.settled();
    }
    return next();
  }, { prepend: true }));

  ctx.inject(['workspaceChanges'], scope => {
    wrapNativeHooks();
    queueMicrotask(wrapNativeHooks);
    const service = scope.workspaceChanges[CORDIS_ORIGINAL] ?? scope.workspaceChanges;
    const origSummaryDesc = Object.getOwnPropertyDescriptor(service, 'summary');
    const origDiffDesc = Object.getOwnPropertyDescriptor(service, 'diff');
    const origSummary = service.summary;
    const origDiff = service.diff;

    Object.defineProperty(service, 'summary', {
      configurable: true,
      writable: true,
      value(sessionId, seq) {
        const rec = byId.get(sessionId);
        if (rec) {
          if (!rec.isStillValid()) { void dropRecorder(rec.session); return undefined; }
          return rec.summary(seq);
        }
        const live = ctx.sessions?.get?.(sessionId);
        if (live && isStudioSession(live)) {
          // Historical connected remote session reopened after restart: return empty valid summary instead of 404 (Wave C5),
          // while staying fail-closed (`undefined`) when the anchor was forgotten or disconnected.
          if (forgottenSessions.has(sessionId)) return undefined;
          const cwd = live.header?.cwd;
          const hit = cwd ? router.locate(cwd) : null;
          if (hit) {
            try {
              router.serving(hit.anchor);
              return { turn: 1, cwd, files: [], total: 0, added: 0, deleted: 0 };
            } catch (err) {
              void err;
            }
          }
          return undefined;
        }
        return origSummary?.call(this, sessionId, seq);
      },
    });
    Object.defineProperty(service, 'diff', {
      configurable: true,
      writable: true,
      value(sessionId, seq, index, signal) {
        const rec = byId.get(sessionId);
        if (rec) {
          if (!rec.isStillValid()) { void dropRecorder(rec.session); return Promise.resolve(undefined); }
          return rec.diff(seq, index, signal);
        }
        const live = ctx.sessions?.get?.(sessionId);
        if (live && isStudioSession(live)) return Promise.resolve(undefined);
        return origDiff ? origDiff.call(this, sessionId, seq, index, signal) : Promise.resolve(undefined);
      },
    });

    scope.effect(() => () => {
      if (origSummaryDesc) Object.defineProperty(service, 'summary', origSummaryDesc);
      if (origDiffDesc) Object.defineProperty(service, 'diff', origDiffDesc);
    });
  });

  return {
    async waitReadyForTurn(sessionId) {
      const rec = byId.get(sessionId);
      if (rec) await rec.settled();
    },
    forgetAnchor(anchor) {
      const jobs = [];
      for (const [session, rec] of [...recorders.entries()]) {
        if (rec.anchor === anchor) {
          forgottenSessions.add(session.id);
          jobs.push(dropRecorder(session));
        }
      }
      return Promise.all(jobs);
    },
    async dispose() {
      for (const off of disposers.splice(0).reverse()) off();
      restoreNativeHooks();
      await Promise.all([...recorders.keys()].map(dropRecorder));
    },
  };
}
