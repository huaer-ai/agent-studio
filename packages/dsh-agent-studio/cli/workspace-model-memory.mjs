// Per-workspace & Super Agent model + reasoningEffort memory across new sessions (Q14, zero DSH core edits).
// Captures `model/selection` events and Studio `session.policy.set` changes into SQLite `deployment` KV,
// and restores the remembered choice on brand-new sessions (`agent/created` with `source === 'startup'`)
// without clobbering DSH's global `agentDefaultModel` across unrelated workspaces.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { now } from '../store.mjs';
import { isStudioRemoteProvider } from './budget-ledger.mjs';
import { isSubagentSession } from './assistant-home.mjs';
import { isSuperAgentExec, SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { installResidentSessionDefaultPreset, isResidentWorkspaceDir, isSuperAgentSession } from './super-agent-cockpit.mjs';

const WS_MEM_PREFIX = 'ws_model_mem';
const CWD_MEM_PREFIX = 'cwd_model_mem';
const SA_MEM_PREFIX = 'sa_model_mem';

function scopeOf(principal) {
  return typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
}

function cwdKey(principal, cwd) {
  const norm = resolve(String(cwd).trim());
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 24);
  return `${CWD_MEM_PREFIX}:${scopeOf(principal)}:${hash}`;
}

function readKv(store, key) {
  if (!store?.db) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(key);
    const parsed = row?.value ? JSON.parse(row.value) : null;
    if (!parsed || typeof parsed !== 'object') return null;
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : '';
    const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    if (!provider || !model) return null;
    const effort = typeof parsed.reasoning_effort === 'string' && parsed.reasoning_effort.trim()
      ? parsed.reasoning_effort.trim()
      : null;
    const backend = typeof parsed.backend === 'string' && parsed.backend.trim() ? parsed.backend.trim() : null;
    const dshProvider = typeof parsed.dsh_provider === 'string' && parsed.dsh_provider.trim() ? parsed.dsh_provider.trim() : null;
    return {
      provider,
      model,
      reasoning_effort: effort,
      ...(backend ? { backend } : {}),
      ...(dshProvider ? { dsh_provider: dshProvider } : {}),
      updated_at: parsed.updated_at ?? null,
    };
  } catch {
    return null;
  }
}

function writeKv(store, key, rec) {
  if (!store?.db || !rec?.provider || !rec?.model) return null;
  const payload = {
    provider: String(rec.provider).trim(),
    model: String(rec.model).trim(),
    reasoning_effort: typeof rec.reasoning_effort === 'string' && rec.reasoning_effort.trim()
      ? rec.reasoning_effort.trim()
      : null,
    ...(rec.backend ? { backend: String(rec.backend).trim() } : {}),
    ...(rec.dsh_provider ? { dsh_provider: String(rec.dsh_provider).trim() } : {}),
    updated_at: now(),
  };
  try {
    store.db.prepare(
      'INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(key, JSON.stringify(payload));
  } catch {
    return null;
  }
  return payload;
}

export function deriveBackendFromProvider(provider, model) {
  const prov = String(provider ?? '').trim();
  const rawModel = String(model ?? '').trim();
  if (prov === 'studio:harness') {
    const sep = rawModel.indexOf('::');
    if (sep > 0) {
      return { backend: `harness:${rawModel.slice(0, sep)}`, model: rawModel.slice(sep + 2) || 'default' };
    }
    return { backend: 'dsh', dsh_provider: prov, model: rawModel };
  }
  if (prov.startsWith('studio:')) {
    return { backend: prov.slice(7), model: rawModel || 'default' };
  }
  return { backend: 'dsh', dsh_provider: prov, model: rawModel };
}

export function deriveProviderFromPolicy({ backend, dsh_provider, model } = {}) {
  const b = String(backend ?? '').trim();
  const m = String(model ?? '').trim();
  if (!b || b === 'dsh') {
    const p = String(dsh_provider ?? '').trim();
    return p && m ? { provider: p, model: m } : null;
  }
  if (b.startsWith('harness:')) {
    const id = b.slice(8);
    return id ? { provider: 'studio:harness', model: `${id}::${m || 'default'}` } : null;
  }
  const norm = b === 'claude' ? 'claude-code' : b;
  return { provider: `studio:${norm}`, model: m || 'default' };
}

export function readWorkspaceModelMemory(store, principal, workspaceId) {
  if (!workspaceId) return null;
  return readKv(store, `${WS_MEM_PREFIX}:${scopeOf(principal)}:${workspaceId}`);
}

export function saveWorkspaceModelMemory(store, principal, workspaceId, rec) {
  if (!workspaceId || !rec) return null;
  return writeKv(store, `${WS_MEM_PREFIX}:${scopeOf(principal)}:${workspaceId}`, rec);
}

export function readSuperAgentModelMemory(store, principal) {
  const rec = readKv(store, `${SA_MEM_PREFIX}:${scopeOf(principal)}`);
  if (!rec || isStudioRemoteProvider(rec.provider)) return null;
  return rec;
}

export function saveSuperAgentModelMemory(store, principal, rec) {
  if (!rec?.provider || !rec?.model || isStudioRemoteProvider(rec.provider)) return null;
  return writeKv(store, `${SA_MEM_PREFIX}:${scopeOf(principal)}`, {
    provider: rec.provider,
    model: rec.model,
    reasoning_effort: rec.reasoning_effort ?? rec.reasoningEffort ?? null,
  });
}

export function readCwdModelMemory(store, principal, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const rec = readKv(store, cwdKey(principal, cwd));
  if (!rec || isStudioRemoteProvider(rec.provider)) return null;
  return rec;
}

export function saveCwdModelMemory(store, principal, cwd, rec) {
  if (typeof cwd !== 'string' || !cwd.trim() || !rec?.provider || !rec?.model || isStudioRemoteProvider(rec.provider)) return null;
  return writeKv(store, cwdKey(principal, cwd), {
    provider: rec.provider,
    model: rec.model,
    reasoning_effort: rec.reasoning_effort ?? rec.reasoningEffort ?? null,
  });
}

function sameSelection(left, right) {
  if (!left || !right) return false;
  const le = left.reasoningEffort ?? left.reasoning_effort ?? null;
  const re = right.reasoningEffort ?? right.reasoning_effort ?? null;
  return left.provider === right.provider && left.model === right.model && le === re;
}

async function analyzeSessionModelState(session) {
  if (!session || typeof session !== 'object') return { isBlank: true, lastSelection: null };
  if (Number(session.inheritedEventCount) > 0) return { isBlank: false, lastSelection: null };
  let evs = null;
  if (typeof session.readEvents === 'function') {
    evs = await session.readEvents();
  } else if (session.events && typeof session.events[Symbol.iterator] === 'function') {
    evs = session.events;
  }
  if (!evs || typeof evs[Symbol.iterator] !== 'function') return { isBlank: true, lastSelection: null };
  let lastSelection = null;
  for (const ev of evs) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'request/header' || ev.type === 'turn/start') return { isBlank: false, lastSelection: null };
    if (ev.type === 'model/selection') {
      const sel = extractSelectionFromEvent(ev);
      if (sel) {
        const ts = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : 0;
        lastSelection = { ...sel, time: ts };
      }
    }
  }
  return { isBlank: true, lastSelection };
}

function extractSelectionFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'model/selection') {
    const provider = typeof event.data?.provider === 'string' ? event.data.provider.trim() : '';
    const model = typeof event.data?.model === 'string' ? event.data.model.trim() : '';
    if (!provider || !model) return null;
    const reasoningEffort = typeof event.data?.reasoningEffort === 'string' && event.data.reasoningEffort.trim()
      ? event.data.reasoningEffort.trim()
      : null;
    return { provider, model, reasoningEffort };
  }
  if (event.type === 'request/header') {
    const hdr = event.data?.header;
    const cfg = hdr?.config;
    const provider = typeof cfg?.provider === 'string' ? cfg.provider.trim() : '';
    const model = typeof cfg?.model === 'string' ? cfg.model.trim() : '';
    if (!provider || !model) return null;
    const defaulted = hdr?.adapterDefaults?.reasoningEffort === true;
    const reasoningEffort = !defaulted && typeof cfg?.reasoningEffort === 'string' && cfg.reasoningEffort.trim()
      ? cfg.reasoningEffort.trim()
      : null;
    return { provider, model, reasoningEffort };
  }
  return null;
}

async function validateSelection(ctx, candidate) {
  if (!candidate?.provider || !candidate?.model) return null;
  const llm = typeof ctx?.get === 'function' ? (ctx.get('llm') ?? ctx.llm) : ctx?.llm;
  if (!llm || typeof llm.resolveCallConfig !== 'function') return candidate;
  try {
    await llm.resolveCallConfig(candidate);
    return candidate;
  } catch {
    if (candidate.reasoningEffort !== undefined) {
      const withoutEffort = { provider: candidate.provider, model: candidate.model };
      try {
        await llm.resolveCallConfig(withoutEffort);
        return withoutEffort;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function findFallbackCentralSelection(ctx, preferredEffort) {
  const llm = typeof ctx?.get === 'function' ? (ctx.get('llm') ?? ctx.llm) : ctx?.llm;
  if (!llm) return null;
  const providers = typeof llm.listProviders === 'function'
    ? (llm.listProviders() ?? [])
    : (llm.adapters instanceof Map ? [...llm.adapters.keys()].map(id => ({ id })) : []);
  for (const p of providers) {
    const pid = typeof p === 'string' ? p : p?.id;
    if (!pid || isStudioRemoteProvider(pid)) continue;
    let models = [];
    if (Array.isArray(p?.models) && p.models.length > 0) {
      models = p.models;
    } else if (typeof llm.listModels === 'function') {
      try { models = (await llm.listModels(pid)) ?? []; } catch { models = []; }
    }
    const first = models[0];
    const mid = typeof first === 'string' ? first : first?.id;
    if (!mid) continue;
    const base = { provider: pid, model: mid, ...(preferredEffort ? { reasoningEffort: preferredEffort } : {}) };
    const validated = await validateSelection(ctx, base);
    if (validated) return validated;
  }
  return null;
}

function resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal }) {
  if (!cwd || !router?.locate) return null;
  const hit = router.locate(cwd);
  if (!hit) return null;
  if (hit.workspace_id) return hit.workspace_id;
  if (hit.anchor && typeof workspaces?.byAnchor === 'function') {
    try { return workspaces.byAnchor(principal, hit.anchor)?.workspace_id ?? null; }
    catch { return null; }
  }
  return null;
}

function isSuperAgentMemoryScope(ctx, store, principal, { agent = null, session = null, sessionId = '', cwd = '' } = {}) {
  if (agent && isSuperAgentExec(ctx, { agent })) return true;
  const hdrPreset = session?.header?.agentPreset ?? session?.agentPreset;
  if (hdrPreset === SUPER_AGENT_PRESET_ID) return true;
  if (isSuperAgentSession(ctx, sessionId, cwd)) return true;
  if (cwd && isResidentWorkspaceDir(ctx, store, principal, cwd)) return true;
  return false;
}

/**
 * Install zero-fork DSH 0.4 hooks that remember per-workspace & Super Agent `{ provider, model, reasoningEffort }`
 * and restore them automatically on brand-new or reused blank sessions (`startup` / blank `resume` / live blank sibling).
 */
export function installWorkspaceModelMemory(ctx, {
  store, router = null, workspaces = null, sessionDefaults = null, principal = 'owner', logger = null,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !store?.db) return { dispose() {} };
  const restoring = new Set();
  const siblingSyncGen = new Map();
  const disposers = [installResidentSessionDefaultPreset(ctx, { store, principal, logger }).dispose];
  let disposed = false;

  function applySelectionToAgent(agent, validated, wsId) {
    restoring.add(agent.id);
    try {
      agent.model.select(validated);
    } finally {
      restoring.delete(agent.id);
    }
    if (wsId && sessionDefaults) {
      const derived = deriveBackendFromProvider(validated.provider, validated.model);
      sessionDefaults.set(agent.id, {
        backend: derived.backend,
        ...(derived.dsh_provider ? { dsh_provider: derived.dsh_provider } : {}),
        model: derived.model,
        ...(validated.reasoningEffort ? { reasoning_effort: String(validated.reasoningEffort) } : {}),
        dsh_synced: true,
      });
    }
  }

  async function syncSiblingBlankSessions(scope, rawSelection, sourceSessionId) {
    const listFn = ctx.agents?.list;
    if (disposed || typeof listFn !== 'function') return;
    const scopeKey = scope.kind === 'super-agent' ? 'sa' : scope.kind === 'workspace' ? `ws:${scope.workspaceId}` : `cwd:${scope.normCwd}`;
    const gen = (siblingSyncGen.get(scopeKey) ?? 0) + 1;
    siblingSyncGen.set(scopeKey, gen);
    const validated = await validateSelection(ctx, rawSelection);
    if (disposed || !validated || siblingSyncGen.get(scopeKey) !== gen) return;
    for (const agent of listFn.call(ctx.agents) ?? []) {
      if (disposed || siblingSyncGen.get(scopeKey) !== gen) return;
      if (!agent?.id || agent.id === sourceSessionId || restoring.has(agent.id)) continue;
      if (typeof agent.model?.select !== 'function' || isSubagentSession(agent.session)) continue;
      const cwd = typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd : '';
      const isSa = isSuperAgentMemoryScope(ctx, store, principal, { agent, session: agent.session, sessionId: agent.id, cwd });
      const wsId = !isSa ? resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal }) : null;
      const matches = scope.kind === 'super-agent'
        ? isSa
        : scope.kind === 'workspace'
          ? (!isSa && wsId === scope.workspaceId)
          : (!isSa && !wsId && cwd && resolve(cwd) === scope.normCwd);
      if (!matches) continue;
      const st = await analyzeSessionModelState(agent.session);
      if (disposed || siblingSyncGen.get(scopeKey) !== gen || restoring.has(agent.id) || !st.isBlank || sameSelection(st.lastSelection, validated)) continue;
      applySelectionToAgent(agent, validated, wsId);
    }
  }

  disposers.push(ctx.on('session/event', (sessionOrPayload, maybeEvent) => {
    try {
      const hasTwoArgs = Boolean(maybeEvent && typeof maybeEvent === 'object');
      const sessionObj = hasTwoArgs ? sessionOrPayload : null;
      const event = hasTwoArgs ? maybeEvent : sessionOrPayload?.event;
      const sessionId = hasTwoArgs ? sessionObj?.id : sessionOrPayload?.sessionId;
      if (!sessionId || restoring.has(sessionId)) return;
      const sel = extractSelectionFromEvent(event);
      if (!sel) return;
      const { provider, model, reasoningEffort } = sel;
      const live = sessionObj ?? ctx.sessions?.get?.(sessionId);
      if (!live || isSubagentSession(live)) return;
      const cwd = typeof live.header?.cwd === 'string' ? live.header.cwd : '';
      const rawSel = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
      if (isSuperAgentMemoryScope(ctx, store, principal, { session: live, sessionId, cwd })) {
        if (!isStudioRemoteProvider(provider)) {
          saveSuperAgentModelMemory(store, principal, { provider, model, reasoning_effort: reasoningEffort });
          if (event.type === 'model/selection') {
            void syncSiblingBlankSessions({ kind: 'super-agent' }, rawSel, sessionId)
              .catch(err => logger?.debug?.('agent-studio: blank sibling sync skipped: %s', err?.message ?? err));
          }
        }
        return;
      }
      const wsId = resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal });
      if (wsId) {
        const derived = deriveBackendFromProvider(provider, model);
        saveWorkspaceModelMemory(store, principal, wsId, {
          provider, model, backend: derived.backend,
          ...(derived.dsh_provider ? { dsh_provider: derived.dsh_provider } : {}),
          reasoning_effort: reasoningEffort,
        });
        if (sessionDefaults) {
          sessionDefaults.set(sessionId, {
            backend: derived.backend,
            ...(derived.dsh_provider ? { dsh_provider: derived.dsh_provider } : {}),
            model: derived.model,
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            dsh_synced: true,
          });
        }
        if (event.type === 'model/selection') {
          void syncSiblingBlankSessions({ kind: 'workspace', workspaceId: wsId }, rawSel, sessionId)
            .catch(err => logger?.debug?.('agent-studio: blank sibling sync skipped: %s', err?.message ?? err));
        }
        return;
      }
      if (cwd && !isStudioRemoteProvider(provider)) {
        saveCwdModelMemory(store, principal, cwd, { provider, model, reasoning_effort: reasoningEffort });
        if (event.type === 'model/selection') {
          void syncSiblingBlankSessions({ kind: 'cwd', normCwd: resolve(cwd) }, rawSel, sessionId)
            .catch(err => logger?.debug?.('agent-studio: blank sibling sync skipped: %s', err?.message ?? err));
        }
      }
    } catch (err) {
      logger?.debug?.('agent-studio: workspace model memory capture skipped: %s', err?.message ?? err);
    }
  }));

  disposers.push(ctx.on('agent/created', async payload => {
    const agent = payload?.agent;
    const source = payload?.source;
    if ((source !== 'startup' && source !== 'resume') || !agent?.id || typeof agent.model?.select !== 'function') return;
    if (isSubagentSession(agent.session)) return;
    const st = await analyzeSessionModelState(agent.session);
    if (!st.isBlank) return;
    const cwd = typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd : '';
    const isResidentDir = Boolean(cwd && isResidentWorkspaceDir(ctx, store, principal, cwd));
    if (isResidentDir) {
      // Defer outside serial `agent/created` so `AgentPresetRegistry.select()` never deadlocks on `loader.await()`,
      // and only upgrade uncustomized default/`standard` blank sessions (never clobber explicit custom presets).
      queueMicrotask(() => {
        if (disposed) return;
        const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
        if (!presets || typeof presets.select !== 'function') return;
        const liveAgent = typeof ctx?.agents?.get === 'function' ? (ctx.agents.get(agent.id) ?? agent) : agent;
        const curPreset = typeof presets.presetForSession === 'function' ? presets.presetForSession(liveAgent.session) : null;
        // Only auto-upgrade truly unrecorded blank sessions (curPreset === null); explicit 'standard'/'plan' picks are preserved (P0-2).
        if (curPreset) return;
        void analyzeSessionModelState(liveAgent.session).then(latest => {
          if (disposed || !latest.isBlank) return;
          return presets.select(liveAgent, SUPER_AGENT_PRESET_ID);
        }).catch(err => {
          logger?.debug?.('agent-studio: resident default super-agent preset auto-select skipped: %s', err?.message ?? err);
        });
      });
    }
    if (source === 'startup' && st.lastSelection) return;
    const isSa = isResidentDir || isSuperAgentMemoryScope(ctx, store, principal, { agent, session: agent.session, sessionId: agent.id, cwd });
    const wsId = !isSa ? resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal }) : null;
    try {
      const mem = isSa
        ? readSuperAgentModelMemory(store, principal)
        : wsId
          ? readWorkspaceModelMemory(store, principal, wsId)
          : (cwd ? readCwdModelMemory(store, principal, cwd) : null);
      if (source === 'resume' && st.lastSelection) {
        const memMs = mem?.updated_at ? Date.parse(mem.updated_at) : NaN;
        if (!mem || !Number.isFinite(memMs) || (st.lastSelection.time > 0 && memMs <= st.lastSelection.time)) return;
      }
      let candidate = mem
        ? { provider: mem.provider, model: mem.model, ...(mem.reasoning_effort ? { reasoningEffort: mem.reasoning_effort } : {}) }
        : null;
      if (!candidate && isSa && source === 'startup') {
        let def = null;
        try { def = ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? null; } catch { def = null; }
        if (def?.provider && isStudioRemoteProvider(def.provider)) {
          candidate = await findFallbackCentralSelection(ctx, def.reasoningEffort);
        }
      }
      if (!candidate) return;
      const validated = await validateSelection(ctx, candidate);
      if (disposed || !validated || restoring.has(agent.id) || sameSelection(st.lastSelection, validated)) return;
      const latest = await analyzeSessionModelState(agent.session);
      if (disposed || !latest.isBlank || sameSelection(latest.lastSelection, validated)) return;
      applySelectionToAgent(agent, validated, wsId);
    } catch (err) {
      logger?.debug?.('agent-studio: workspace model memory restore skipped: %s', err?.message ?? err);
    }
  }));

  return {
    dispose() {
      disposed = true;
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]?.(); } catch (err) { logger?.debug?.('agent-studio: dispose skipped: %s', err?.message ?? err); }
      }
      disposers.length = 0;
      restoring.clear();
    },
  };
}
