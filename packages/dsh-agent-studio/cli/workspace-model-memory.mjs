// Per-workspace & Super Agent model + reasoningEffort memory across new sessions (Q14, zero DSH core edits).
// Captures `model/selection` events and Studio `session.policy.set` changes into SQLite `deployment` KV,
// and restores the remembered choice on brand-new sessions (`agent/created` with `source === 'startup'`)
// without clobbering DSH's global `agentDefaultModel` across unrelated workspaces.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { now } from '../store.mjs';
import { isStudioRemoteProvider } from './budget-ledger.mjs';
import { isSubagentSession } from './assistant-home.mjs';
import { isSuperAgentExec } from './super-agent.mjs';
import { isSuperAgentSession } from './super-agent-cockpit.mjs';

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

async function sessionHasExistingChoiceOrTurn(session) {
  if (!session || typeof session !== 'object') return false;
  if (Number(session.inheritedEventCount) > 0) return true;
  let evs = null;
  if (typeof session.readEvents === 'function') {
    evs = await session.readEvents();
  } else if (session.events && typeof session.events[Symbol.iterator] === 'function') {
    evs = session.events;
  }
  if (!evs || typeof evs[Symbol.iterator] !== 'function') return false;
  for (const ev of evs) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'model/selection' || ev.type === 'request/header' || ev.type === 'turn/start') return true;
  }
  return false;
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

/**
 * Install zero-fork DSH 0.4 hooks that remember per-workspace & Super Agent `{ provider, model, reasoningEffort }`
 * and restore them automatically on brand-new sessions (`agent/created` with `source === 'startup'`).
 */
export function installWorkspaceModelMemory(ctx, {
  store, router = null, workspaces = null, sessionDefaults = null, principal = 'owner', logger = null,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !store?.db) return { dispose() {} };
  const restoring = new Set();
  const disposers = [];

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
      if (isSuperAgentSession(ctx, sessionId, cwd)) {
        if (!isStudioRemoteProvider(provider)) {
          saveSuperAgentModelMemory(store, principal, { provider, model, reasoning_effort: reasoningEffort });
        }
        return;
      }
      const wsId = resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal });
      if (wsId) {
        const derived = deriveBackendFromProvider(provider, model);
        saveWorkspaceModelMemory(store, principal, wsId, {
          provider,
          model,
          backend: derived.backend,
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
        return;
      }
      if (cwd && !isStudioRemoteProvider(provider)) {
        saveCwdModelMemory(store, principal, cwd, { provider, model, reasoning_effort: reasoningEffort });
      }
    } catch (err) {
      logger?.debug?.('agent-studio: workspace model memory capture skipped: %s', err?.message ?? err);
    }
  }));

  disposers.push(ctx.on('agent/created', async payload => {
    const agent = payload?.agent;
    const source = payload?.source;
    if (source !== 'startup' || !agent?.id || typeof agent.model?.select !== 'function') return;
    if (isSubagentSession(agent.session)) return;
    if (await sessionHasExistingChoiceOrTurn(agent.session)) return;
    const cwd = typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd : '';
    const isSa = isSuperAgentExec(ctx, { agent }) || isSuperAgentSession(ctx, agent.id, cwd);
    const wsId = !isSa ? resolveWorkspaceIdForCwd(cwd, { router, workspaces, principal }) : null;
    try {
      let candidate = null;
      if (isSa) {
        const mem = readSuperAgentModelMemory(store, principal);
        if (mem) {
          candidate = {
            provider: mem.provider,
            model: mem.model,
            ...(mem.reasoning_effort ? { reasoningEffort: mem.reasoning_effort } : {}),
          };
        } else {
          let def = null;
          try { def = ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? null; } catch { def = null; }
          if (def?.provider && isStudioRemoteProvider(def.provider)) {
            candidate = await findFallbackCentralSelection(ctx, def.reasoningEffort);
          }
        }
      } else if (wsId) {
        const mem = readWorkspaceModelMemory(store, principal, wsId);
        if (mem) {
          candidate = {
            provider: mem.provider,
            model: mem.model,
            ...(mem.reasoning_effort ? { reasoningEffort: mem.reasoning_effort } : {}),
          };
        }
      } else if (cwd) {
        const mem = readCwdModelMemory(store, principal, cwd);
        if (mem) {
          candidate = {
            provider: mem.provider,
            model: mem.model,
            ...(mem.reasoning_effort ? { reasoningEffort: mem.reasoning_effort } : {}),
          };
        }
      }
      if (!candidate) return;
      const validated = await validateSelection(ctx, candidate);
      if (!validated) return;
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
    } catch (err) {
      logger?.debug?.('agent-studio: workspace model memory restore skipped: %s', err?.message ?? err);
    }
  }));

  return {
    dispose() {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]?.(); } catch { /* ignore */ }
      }
      disposers.length = 0;
      restoring.clear();
    },
  };
}
