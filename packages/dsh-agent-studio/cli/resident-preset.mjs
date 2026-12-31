// Resident Super Agent workspace detection, revision-cached cold preset resolution (DSH 0.4),
// and reversible `sessionController.create` default preset interceptor (P0-2, P0-5, P0-6, P1-4).
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const SUPER_AGENT_PRESET = 'super-agent';
const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const PRESET_CACHE_MAX = 256;
const storedPresetCache = new Map(); // `${pKey}:${sessionId}:${revKey}` -> string | null

export function tryRealpath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const trimmed = p.trim();
  try {
    return realpathSync(trimmed);
  } catch (err) {
    void err;
    return resolve(trimmed);
  }
}

function setPresetCache(key, value) {
  if (storedPresetCache.has(key)) storedPresetCache.delete(key);
  storedPresetCache.set(key, value);
  while (storedPresetCache.size > PRESET_CACHE_MAX) {
    storedPresetCache.delete(storedPresetCache.keys().next().value);
  }
}

export function invalidateStoredPresetCache(sessionId) {
  if (!sessionId) return;
  const marker = `:${sessionId}:`;
  for (const key of [...storedPresetCache.keys()]) {
    if (key.includes(marker)) storedPresetCache.delete(key);
  }
}

/** Detect whether an absolute `cwd` sits inside the Studio resident Personal Assistant / Super Agent central workspace directory. */
export function isResidentWorkspaceDir(ctx, store, principal, cwd = '') {
  const trimmed = typeof cwd === 'string' ? cwd.trim() : '';
  if (!trimmed || !isAbsolute(trimmed)) return false;
  const norm = tryRealpath(trimmed);
  const rootDir = typeof store?.path === 'string' && store.path.length > 0
    ? dirname(store.path)
    : (typeof store?.root === 'string' && store.root.length > 0 ? store.root : '');
  if (rootDir) {
    if (norm === tryRealpath(join(rootDir, 'assistant')) || norm === tryRealpath(join(rootDir, 'super-agent'))) {
      return true;
    }
  }
  try {
    const reg = typeof ctx?.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx?.workspaceRegistry;
    if (reg && typeof reg.list === 'function' && store?.db) {
      const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`studio_resident_assistant:${principal || 'owner'}`);
      const parsed = row?.value ? JSON.parse(row.value) : null;
      const wsId = parsed?.dsh_workspace_id;
      if (wsId) {
        const hit = (reg.list() ?? []).find(it => (it?.id ?? it?.workspaceId) === wsId);
        const fromEnv = hit?.defaultEnvironmentId && typeof reg?.environments?.mainDirectory === 'function'
          ? reg.environments.mainDirectory(hit.defaultEnvironmentId)
          : '';
        const hitDir = fromEnv || hit?.cwd || hit?.root || hit?.path || '';
        if (hitDir && tryRealpath(hitDir) === norm) return true;
      }
    }
  } catch (err) {
    ctx?.logger?.debug?.('agent-studio: resident workspace dir check skipped: %s', err?.message ?? err);
  }
  return false;
}

function extractPresetFromEvents(header, events) {
  let preset = typeof header?.agentPreset === 'string' && header.agentPreset.trim()
    ? header.agentPreset.trim()
    : null;
  if (Array.isArray(events)) {
    for (const ev of events) {
      if (ev?.type === 'agent-preset/selected' && typeof ev.data?.agentPreset === 'string' && ev.data.agentPreset.trim()) {
        preset = ev.data.agentPreset.trim();
      }
    }
  }
  return preset;
}

function readCachedProjectionPreset(ctx, header, acceptLowerFormatVersion = false) {
  if (!ctx || !header) return undefined;
  try {
    const projSvc = typeof ctx.get === 'function' ? (ctx.get('sessionProjections') ?? ctx.sessionProjections) : ctx.sessionProjections;
    if (typeof projSvc?.getProjectionsFromCache !== 'function') return undefined;
    const snap = projSvc.getProjectionsFromCache(header, ['agentPreset'], acceptLowerFormatVersion ? { acceptLowerFormatVersion: true } : undefined);
    if (!snap || !snap.values || !Object.hasOwn(snap.values, 'agentPreset')) return undefined;
    const val = snap.values.agentPreset;
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch (err) {
    ctx?.logger?.debug?.('agent-studio: projection cache preset lookup skipped: %s', err?.message ?? err);
    return undefined;
  }
}

/**
 * Resolve a cold/persisted session's effective agentPreset without triggering legacy migrations,
 * uncached full-log decompression storms, or uncancelled background reads (DSH 0.4).
 */
export async function resolveStoredSessionPreset(persistence, sessionId, { ctx = null, signal = undefined, logger = null } = {}) {
  const p = typeof persistence === 'function' ? persistence() : persistence;
  if (!p || typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const log = logger ?? ctx?.logger;
  const pKey = String(p.persistenceId ?? (typeof p.identity === 'symbol' ? p.identity.toString() : 'p'));

  if (typeof p.stat === 'function') {
    let st = null;
    try {
      st = await p.stat(sessionId, signal ? { signal } : undefined);
    } catch (err) {
      log?.debug?.('agent-studio: stored preset stat skipped: %s', err?.message ?? err);
      return null;
    }
    if (!st) return null;
    const revKey = st.revision !== undefined && st.revision !== null
      ? String(st.revision)
      : (st.eventCount !== undefined ? `ev:${st.eventCount}` : null);
    const cacheKey = revKey ? `${pKey}:${sessionId}:${revKey}` : null;
    if (cacheKey && storedPresetCache.has(cacheKey)) return storedPresetCache.get(cacheKey);

    const header = st.header ?? st;
    const needsMigration = st.formatStatus === 'migration-required';
    const fromProj = readCachedProjectionPreset(ctx, header, needsMigration);
    if (fromProj !== undefined) {
      if (cacheKey) setPresetCache(cacheKey, fromProj);
      return fromProj;
    }
    // Never call persistence.open on migration-required legacy logs during read-only probes (avoids write-lock import).
    if (needsMigration) {
      const hdrPreset = typeof header?.agentPreset === 'string' && header.agentPreset.trim() ? header.agentPreset.trim() : null;
      if (cacheKey) setPresetCache(cacheKey, hdrPreset);
      return hdrPreset;
    }
    // Prefer DSH sessionQuery revision-keyed prepared cache when available.
    const sq = typeof ctx?.get === 'function' ? (ctx.get('sessionQuery') ?? ctx.sessionQuery) : ctx?.sessionQuery;
    if (typeof sq?.observeSession === 'function') {
      let obs = null;
      try {
        obs = await sq.observeSession(sessionId, { ...(signal ? { signal } : {}), projectionMode: 'all' });
        const fromObsProj = obs?.projections?.values?.agentPreset;
        const resolved = typeof fromObsProj === 'string' && fromObsProj.trim()
          ? fromObsProj.trim()
          : (fromObsProj === null ? null : extractPresetFromEvents(obs?.header ?? header, obs?.events));
        if (cacheKey) setPresetCache(cacheKey, resolved);
        return resolved;
      } catch (err) {
        log?.debug?.('agent-studio: sessionQuery observeSession preset skipped: %s', err?.message ?? err);
      } finally {
        try { obs?.[Symbol.dispose]?.(); } catch (err) { log?.debug?.('agent-studio: observeSession dispose skipped: %s', err?.message ?? err); }
      }
    }
    if (typeof p.open !== 'function') {
      const hdrPreset = typeof header?.agentPreset === 'string' && header.agentPreset.trim() ? header.agentPreset.trim() : null;
      if (cacheKey) setPresetCache(cacheKey, hdrPreset);
      return hdrPreset;
    }
    let handle = null;
    try {
      handle = await p.open(sessionId, 'read', signal ? { signal } : undefined);
      const slice = typeof handle?.read === 'function' ? await handle.read(0, undefined, signal ? { signal } : undefined) : null;
      const events = Array.isArray(slice?.events) ? slice.events : (Array.isArray(slice) ? slice : []);
      const resolved = extractPresetFromEvents(handle?.header ?? header, events);
      if (cacheKey) setPresetCache(cacheKey, resolved);
      return resolved;
    } catch (err) {
      log?.debug?.('agent-studio: stored preset read skipped: %s', err?.message ?? err);
      return null;
    } finally {
      if (handle && typeof handle.close === 'function') {
        try { await handle.close(); } catch (err) { log?.debug?.('agent-studio: stored preset close skipped: %s', err?.message ?? err); }
      }
    }
  }

  if (typeof p.open === 'function') {
    let handle = null;
    try {
      handle = await p.open(sessionId, 'read', signal ? { signal } : undefined);
      const slice = typeof handle?.read === 'function' ? await handle.read(0, undefined, signal ? { signal } : undefined) : null;
      const events = Array.isArray(slice?.events) ? slice.events : (Array.isArray(slice) ? slice : []);
      return extractPresetFromEvents(handle?.header, events);
    } catch (err) {
      log?.debug?.('agent-studio: stored preset direct read skipped: %s', err?.message ?? err);
      return null;
    } finally {
      if (handle && typeof handle.close === 'function') {
        try { await handle.close(); } catch (err) { log?.debug?.('agent-studio: stored preset close skipped: %s', err?.message ?? err); }
      }
    }
  }
  if (typeof p.readHeader === 'function') {
    try {
      const hdr = await p.readHeader(sessionId);
      const raw = hdr?.agentPreset ?? hdr?.preset;
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    } catch (err) {
      log?.debug?.('agent-studio: stored preset readHeader skipped: %s', err?.message ?? err);
    }
  }
  return null;
}

/**
 * Default unnamed `sessionController.create` calls targeting the resident Super Agent workspace
 * to `agentPreset: 'super-agent'`, preserving user-selected presets on blank reuse and unwrapping
 * Cordis traceable Proxies via `Symbol.for('cordis.original')`.
 */
export function installResidentSessionDefaultPreset(ctx, { store, principal = 'owner', logger = null } = {}) {
  if (!ctx || !store) return { dispose() {} };
  const cleanups = [];
  let disposed = false;

  function resolveCreateTargetCwd(req) {
    if (typeof req?.cwd === 'string' && req.cwd.trim()) return req.cwd.trim();
    if (typeof req?.workspaceId === 'string' && req.workspaceId.trim()) {
      const reg = typeof ctx.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx.workspaceRegistry;
      const ws = reg?.get?.(req.workspaceId) ?? (reg?.list?.() ?? []).find(it => (it?.id ?? it?.workspaceId) === req.workspaceId);
      const envDir = ws?.defaultEnvironmentId && typeof reg?.environments?.mainDirectory === 'function'
        ? reg.environments.mainDirectory(ws.defaultEnvironmentId)
        : '';
      return envDir || ws?.cwd || ws?.root || ws?.path || '';
    }
    return '';
  }

  async function resolveReuseBlankPreset(sessionId, presets) {
    const live = ctx?.sessions?.get?.(sessionId);
    if (live) {
      try {
        const cur = presets?.presetForSession?.(live);
        if (typeof cur === 'string' && cur.trim()) return cur.trim();
      } catch (err) {
        logger?.debug?.('agent-studio: reuse blank live preset lookup skipped: %s', err?.message ?? err);
      }
      const hdr = live?.header?.agentPreset ?? live?.agentPreset;
      return typeof hdr === 'string' && hdr.trim() ? hdr.trim() : null;
    }
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : ctx.sessionPersistence;
    return resolveStoredSessionPreset(persistence, sessionId, { ctx, logger });
  }

  function wrapController(sc) {
    if (disposed || !sc || typeof sc !== 'object') return () => {};
    const target = sc[CORDIS_ORIGINAL] ?? sc;
    if (typeof target.create !== 'function' || target.create.__studioResidentDefaultWrap) return () => {};
    const hadOwn = Object.prototype.hasOwnProperty.call(target, 'create');
    const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, 'create') : null;
    const protoCreate = Object.getPrototypeOf(target)?.create;
    const orig = hadOwn ? prevDesc?.value : (typeof protoCreate === 'function' ? protoCreate : target.create);
    if (typeof orig !== 'function') return () => {};

    const wrapped = async function studioResidentCreate(request, ...rest) {
      const isSubagentReq = Boolean(
        request && typeof request === 'object'
        && (request.origin === 'subagent' || request.origin === 'side' || request.parentSession || request.parentSessionId),
      );
      if (!disposed && !isSubagentReq && request && typeof request === 'object' && request.agentPreset === undefined) {
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets;
        if (presets) {
          const targetCwd = resolveCreateTargetCwd(request);
          if (targetCwd && isResidentWorkspaceDir(ctx, store, principal, targetCwd)) {
            let chosenPreset = SUPER_AGENT_PRESET;
            if (typeof request.sessionId === 'string' && request.sessionId.trim()) {
              const existingPreset = await resolveReuseBlankPreset(request.sessionId.trim(), presets);
              if (existingPreset && existingPreset !== SUPER_AGENT_PRESET) {
                // Respect explicit non-super-agent preset (e.g. user manually switched blank session to 'standard' or 'plan').
                chosenPreset = existingPreset;
              }
            }
            try {
              return await orig.call(this, { ...request, agentPreset: chosenPreset }, ...rest);
            } catch (err) {
              const code = err?.code ?? err?.data?.code ?? '';
              if (chosenPreset === SUPER_AGENT_PRESET && (code === 'agent-preset/not-found' || code === 'agent-preset/invalid' || code === 'agent-preset/no-default')) {
                logger?.warn?.('agent-studio: resident default super-agent preset unavailable (%s), falling back', code);
                return await orig.call(this, request, ...rest);
              }
              throw err;
            }
          }
        }
      }
      return await orig.call(this, request, ...rest);
    };
    wrapped.__studioResidentDefaultWrap = true;
    try {
      target.create = wrapped;
    } catch (err) {
      logger?.debug?.('agent-studio: sessionController.create wrap skipped: %s', err?.message ?? err);
      return () => {};
    }
    return () => {
      try {
        if (Object.getOwnPropertyDescriptor(target, 'create')?.value !== wrapped) return;
        if (hadOwn && prevDesc) Object.defineProperty(target, 'create', prevDesc);
        else delete target.create;
      } catch (err) {
        logger?.debug?.('agent-studio: sessionController.create restore skipped: %s', err?.message ?? err);
      }
    };
  }

  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject(['sessionController'], subCtx => {
        const sc = typeof subCtx?.get === 'function' ? subCtx.get('sessionController') : subCtx?.sessionController;
        const restore = wrapController(sc);
        if (typeof subCtx?.effect === 'function') subCtx.effect(() => restore);
        else cleanups.push(restore);
      });
      if (typeof fork?.dispose === 'function') cleanups.push(() => { void fork.dispose(); });
    } catch (err) {
      logger?.debug?.('agent-studio: sessionController inject hook skipped: %s', err?.message ?? err);
    }
  } else {
    const immediate = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController;
    if (immediate) cleanups.push(wrapController(immediate));
  }

  return {
    dispose() {
      disposed = true;
      storedPresetCache.clear();
      for (const fn of cleanups.splice(0).reverse()) {
        try { fn(); } catch (err) { logger?.debug?.('agent-studio: resident preset cleanup skipped: %s', err?.message ?? err); }
      }
    },
  };
}
