// Thin DSH 0.4 Layer 1 Adapter Seam (Q14, Q16, N4):
// 1) `dsh-auxiliary-model` `studio-triage` slot with ZERO tools, NO `studio:*` routes, NO expensive primary fallback,
//    real DSH 0.4 ContentBlock[] + `system` + `prepareCall` (`defaultEffort: 'lowest'`), and project budget scoping.
// 2) Controlled cross-session `session.followup` via `ctx.get('sessionController').resolveAgent()` + `agent.followup()`
//    (never `steer()`, cold-session Project ACL, zero central-host escape, strict actor allowlist).
import { StudioError, requireThat, text } from '../store.mjs';
import { isStudioRemoteProvider, resolveSessionWorkspaceAndProject, withCentralBudgetScope } from './budget-ledger.mjs';
import { assertResidentTargetSafe, readTriageModelOverride } from './assistant-home.mjs';

export const STUDIO_TRIAGE_SLOT_ID = 'studio-triage';
const ALLOWED_FOLLOWUP_ACTORS = new Set(['owner', 'assistant_action']);
const LIGHTWEIGHT_TRIAGE_MODEL_RE = /(?:^|[-_/.])(?:flash|mini|haiku|nano|lite|fast)(?:$|[-_/.])/i;
const HEAVY_TRIAGE_MODEL_RE = /(?:^|[-_/.])(?:opus|sonnet|pro|max|ultra|o1|o3|reasoner|r1)(?:$|[-_/.])/i;

function pickLightweightAutoRoute(llm, dshModelSync) {
  const providers = dshModelSync?.getCachedProviders?.();
  if (!Array.isArray(providers) || providers.length === 0) return null;
  let liveIds = null;
  if (typeof llm?.listProviders === 'function') {
    liveIds = new Set((llm.listProviders() ?? []).map(p => p?.id).filter(Boolean));
  } else if (llm?.adapters instanceof Map) {
    liveIds = new Set(llm.adapters.keys());
  }
  for (const p of providers) {
    const route = String(p?.route ?? '').trim();
    if (!route || route.toLowerCase() === 'primary' || isStudioRemoteProvider(route) || p.configured === false) continue;
    if (liveIds && !liveIds.has(route)) continue;
    for (const m of p.models ?? []) {
      const mid = String(typeof m === 'string' ? m : (m?.id ?? '')).trim();
      if (mid && LIGHTWEIGHT_TRIAGE_MODEL_RE.test(mid) && !HEAVY_TRIAGE_MODEL_RE.test(mid)) {
        return { provider: route, model: mid };
      }
    }
  }
  return null;
}

const lowestEffortConfigure = (controls, info) => {
  const lowest = info?.reasoning?.efforts?.[0];
  return lowest ? { ...controls, reasoningEffort: lowest.id } : controls;
};
const FOLLOWUP_RATE_WINDOW_MS = 60_000;
const FOLLOWUP_RATE_MAX = 10;
const followupRateLog = new Map();

function enforceFollowupRateLimit(callerKey, nowMs = Date.now()) {
  const key = String(callerKey || 'assistant');
  const prev = (followupRateLog.get(key) ?? []).filter(ts => nowMs - ts < FOLLOWUP_RATE_WINDOW_MS);
  if (prev.length >= FOLLOWUP_RATE_MAX) {
    followupRateLog.set(key, prev);
    throw new StudioError('session-followup-rate-limited', `session.followup rate limit exceeded (max ${FOLLOWUP_RATE_MAX}/min)`);
  }
  prev.push(nowMs);
  followupRateLog.set(key, prev);
  if (followupRateLog.size > 256) {
    for (const [k, arr] of followupRateLog) {
      if (!arr.some(ts => nowMs - ts < FOLLOWUP_RATE_WINDOW_MS)) followupRateLog.delete(k);
    }
  }
}

function parseTriageJson(raw) {
  const s = String(raw ?? '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (err) {
    console.warn('agent-studio: triage JSON parse failed:', err?.message ?? err);
    return null;
  }
}

async function untilAborted(operation, signal) {
  if (!signal) return operation;
  signal.throwIfAborted();
  let onAbort = null;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new StudioError('cancelled', 'operation aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Bind DSH 0.4 `dsh-auxiliary-model` slot (`studio-triage`) and return a pure-Node `triageRunner`
 * callback for `AssistantTriageService`.
 * - Awaits async slot binding before failing on startup race.
 * - Rejects `studio:*` providers fail-closed and passes `primary = undefined` (no silent primary fallback).
 * - Uses DSH 0.4 `system` + `ContentBlock[]` messages + `prepareCall(route, signal, selected.configure)` when available.
 * - Checks terminal `{ type: 'finish', reason }` error chunks and scopes per-project BudgetLedger metering.
 */
export function createStudioTriageBridge(ctx, {
  store = null,
  principal = null,
  dshModelSync = null,
  loadAuxiliaryModel = () => import('@deepseek-ai/dsh-auxiliary-model'),
  logger = console,
} = {}) {
  let slot = null;
  let slotDisposer = null;
  let disposed = false;

  const bindPromise = (ctx && typeof ctx.inject === 'function')
    ? Promise.resolve(loadAuxiliaryModel()).then(async mod => {
      if (disposed || !mod?.AuxiliaryModel?.bindSlot) return;
      try {
        const bind = targetCtx => mod.AuxiliaryModel.bindSlot(targetCtx, {
          id: STUDIO_TRIAGE_SLOT_ID,
          label: 'Studio Event Triage',
          defaultModel: 'auxiliary',
          defaultEffort: 'lowest',
        }, 'builtin');
        if (typeof ctx.plugin === 'function') {
          let resolvePluginReady;
          const pluginReady = new Promise(resolve => { resolvePluginReady = resolve; });
          slotDisposer = ctx.plugin(child => {
            try { slot = bind(child); }
            finally { resolvePluginReady(); }
          });
          // Real Cordis defers ctx.plugin() callbacks to a microtask; wait until the callback runs or fork settles.
          await Promise.race([
            pluginReady,
            typeof slotDisposer?.await === 'function'
              ? slotDisposer.await().catch(err => { logger?.debug?.('agent-studio: triage plugin await skipped: %s', err?.message ?? err); })
              : pluginReady,
          ]);
        } else {
          slot = bind(ctx);
        }
      } catch (err) {
        logger?.warn?.('agent-studio: failed to bind studio-triage auxiliary slot: %s', err?.message ?? err);
      }
    }).catch(err => {
      logger?.debug?.('agent-studio: optional @deepseek-ai/dsh-auxiliary-model unavailable: %s', err?.message ?? err);
    })
    : Promise.resolve();

  async function resolveValidRoute(signal) {
    await bindPromise;
    if (disposed) throw new StudioError('triage-disposed', 'studio-triage bridge is disposed');
    const llm = typeof ctx?.get === 'function' ? (ctx.get('llm') ?? ctx.llm) : ctx?.llm;
    if (!llm || typeof llm.stream !== 'function') {
      throw new StudioError('triage-unavailable', 'dsh llm service is unavailable for studio-triage');
    }
    const override = store ? readTriageModelOverride(store, principal ?? store.principal) : null;
    if (override) {
      if (override.provider.toLowerCase() === 'primary' || isStudioRemoteProvider(override.provider)) {
        throw new StudioError('triage-invalid-provider', `studio-triage override cannot target remote/primary provider "${override.provider}" (Q14)`);
      }
      if (typeof llm.listProviders === 'function') {
        const providers = llm.listProviders() ?? [];
        if (!providers.some(p => p?.id === override.provider)) {
          throw new StudioError('triage-provider-unavailable', `studio-triage override provider "${override.provider}" is not registered on dsh llm`);
        }
      } else if (llm.adapters instanceof Map && !llm.adapters.has(override.provider)) {
        throw new StudioError('triage-provider-unavailable', `studio-triage override provider "${override.provider}" is not registered on dsh llm`);
      }
      return { llm, selected: { route: override, configure: lowestEffortConfigure }, provider: override.provider, model: override.model, source: 'studio_override' };
    }
    const tryLightweightFallback = origErr => {
      const auto = pickLightweightAutoRoute(llm, dshModelSync);
      if (auto) {
        return { llm, selected: { route: auto, configure: lowestEffortConfigure }, provider: auto.provider, model: auto.model, source: 'dsh_lightweight_auto' };
      }
      throw origErr;
    };
    if (!slot) {
      return tryLightweightFallback(new StudioError('triage-unavailable', 'dsh-auxiliary-model studio-triage slot is unavailable'));
    }
    let selected;
    try {
      selected = await slot.resolve(undefined, signal);
    } catch (err) {
      return tryLightweightFallback(err);
    }
    const provider = String(selected?.route?.provider ?? '');
    const model = String(selected?.route?.model ?? '');
    if (!provider || !model) {
      return tryLightweightFallback(new StudioError('triage-unavailable', 'studio-triage auxiliary model route is empty'));
    }
    if (isStudioRemoteProvider(provider)) {
      throw new StudioError(
        'triage-invalid-provider',
        `studio-triage slot cannot target remote code-agent provider "${provider}" (Q14); select a lightweight central auxiliary model`,
      );
    }
    return { llm, selected, provider, model, source: 'dsh_auxiliary' };
  }

  async function streamZeroToolText({ systemPrompt, userPrompt, project_id = null, environment_id = null, maxTokens = 1024, signal } = {}) {
    const { llm, selected, provider, model } = await resolveValidRoute(signal);
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: String(userPrompt ?? '') }],
    };
    const stream = await withCentralBudgetScope(
      { project_id, environment_id, source: 'auxiliary_triage' },
      async () => {
        if (typeof llm.prepareCall === 'function') {
          const call = await llm.prepareCall({ provider, model, maxTokens }, signal, selected.configure);
          const baseConfig = call?.config && typeof call.config === 'object' ? call.config : { provider, model, maxTokens };
          // Omit `tools` (matches DSH dsh-session-title-llm): zero tools available AND avoids serializing `"tools": []` in dsh-llm-deepseek.
          return call.stream({ ...baseConfig, system: systemPrompt, messages: [userMsg], signal });
        }
        return llm.stream({ provider, model, system: systemPrompt, messages: [userMsg], signal });
      },
    );

    let output = '';
    for await (const chunk of stream) {
      if (chunk?.type === 'finish') {
        const kind = chunk.reason?.kind;
        if (kind === 'error' || kind === 'aborted') {
          const code = chunk.reason?.failure?.code || (kind === 'aborted' ? 'cancelled' : 'triage-llm-error');
          const msg = chunk.reason?.failure?.message || `studio-triage stream finished with ${kind}`;
          throw new StudioError(code, msg);
        }
        continue;
      }
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text;
      else if (chunk?.type === 'text' && typeof chunk.text === 'string') output += chunk.text;
      else if (typeof chunk?.delta === 'string') output += chunk.delta;
    }
    return { output, provider, model };
  }

  async function runTriage({ systemPrompt, userPrompt, project_id = null, environment_id = null, signal } = {}) {
    const { output, provider, model } = await streamZeroToolText({ systemPrompt, userPrompt, project_id, environment_id, maxTokens: 1024, signal });
    const parsed = parseTriageJson(output);
    if (!parsed) throw new StudioError('triage-malformed-output', 'studio-triage model returned non-JSON output');
    return {
      priority: parsed.priority,
      summary: parsed.summary,
      suggested_action: parsed.suggested_action,
      requires_human: Boolean(parsed.requires_human),
      model: `${provider}/${model}`,
    };
  }

  async function runJsonPrompt({ systemPrompt, userPrompt, project_id = null, environment_id = null, maxTokens = 768, signal } = {}) {
    const { output } = await streamZeroToolText({ systemPrompt, userPrompt, project_id, environment_id, maxTokens, signal });
    const trimmed = String(output ?? '').trim();
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fence ? fence[1].trim() : trimmed;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (err) {
      logger?.debug?.('agent-studio: runJsonPrompt JSON parse skipped: %s', err?.message ?? err);
      return null;
    }
  }

  async function getStatus(signal) {
    const override = store ? readTriageModelOverride(store, principal ?? store.principal) : null;
    try {
      const { provider, model, source } = await resolveValidRoute(signal);
      return {
        slot_id: STUDIO_TRIAGE_SLOT_ID,
        bound: Boolean(slot),
        configured: true,
        degraded_to_regex: false,
        source,
        override,
        provider,
        model,
        route: `${provider}/${model}`,
        error_code: null,
        error_message: null,
      };
    } catch (err) {
      return {
        slot_id: STUDIO_TRIAGE_SLOT_ID,
        bound: Boolean(slot),
        configured: false,
        degraded_to_regex: true,
        source: 'fallback',
        override,
        provider: null,
        model: null,
        route: null,
        error_code: err?.code ?? err?.failure?.code ?? 'triage-unavailable',
        error_message: err?.message ?? String(err),
      };
    }
  }

  return {
    runTriage,
    runJsonPrompt,
    getStatus,
    ready: () => bindPromise,
    isBound: () => Boolean(slot),
    dispose() {
      disposed = true;
      slot = null;
      try { slotDisposer?.dispose?.(); } catch (err) { logger?.debug?.('agent-studio: triage slot dispose skipped: %s', err?.message ?? err); }
      slotDisposer = null;
    },
  };
}

/**
 * Controlled cross-session followup delivery (Q14/Q16):
 * - Enforces strict actor allowlist (blocks triage/external/unknown actors).
 * - Uses `ctx.get('sessionController')` (never triggers Cordis ReflectService un-injected proxy throw).
 * - Resolves cold OR live sessions via `sessionPersistence` and NEVER allows non-owner relay into central-host sessions (I3).
 * - Enforces same-Project boundary fail-closed for non-owner callers and re-verifies archived/project post-resolveAgent.
 * - Uses `agent.followup()` (queue for next turn) instead of `agent.steer()`.
 */
export async function deliverSessionFollowup({
  ctx, router, workspaces, projects, store, principal, sessionPersistence = null,
  callerSessionId = null, callerIsResidentAssistant = false, requireResidentTarget = false, projectId = null, targetSessionId, message,
  actor = 'owner', triageMode = false, signal,
  loadLlmMod = () => import('@deepseek-ai/dsh-llm'),
} = {}) {
  const normActor = String(actor ?? '').trim().toLowerCase();
  if (triageMode === true || !ALLOWED_FOLLOWUP_ACTORS.has(normActor)) {
    throw new StudioError('triage-session-relay-forbidden', `actor "${normActor || 'unknown'}" / triage context cannot send cross-session messages (Q16)`);
  }
  const targetId = text(targetSessionId, 'target_session_id', 160);
  requireThat(typeof message === 'string' && message.trim().length > 0 && message.length <= 8000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(message), 'invalid-input', 'message');
  const body = message.trim();
  const explicitProjectId = projectId ? text(projectId, 'project_id', 128) : null;
  requireThat(!callerSessionId || callerSessionId !== targetId, 'session-followup-self', 'cannot send followup to the same session');

  const checkNotArchived = () => {
    const wsReg = typeof ctx?.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx?.workspaceRegistry;
    const archived = wsReg?.archivedSessionIds;
    if (Array.isArray(archived) && archived.includes(targetId)) {
      throw new StudioError('session-archived', `session "${targetId}" is archived`);
    }
  };
  checkNotArchived();

  const resolveDeps = { ctx, router, workspaces, projects, principal, sessionPersistence };
  const sourceInfo = callerSessionId ? await resolveSessionWorkspaceAndProject(resolveDeps, callerSessionId) : null;
  const sourceProjectId = sourceInfo?.projectId ?? null;
  const residentRelay = normActor !== 'owner' && callerIsResidentAssistant === true && !sourceInfo?.workspace;

  const assertTargetAllowed = async () => {
    const targetInfo = await resolveSessionWorkspaceAndProject(resolveDeps, targetId);
    if (normActor !== 'owner') {
      // Non-owner callers can NEVER inject prompts into central-host sessions (I3 / #162).
      if (!targetInfo.workspace) {
        throw new StudioError('central-session-relay-forbidden', `non-owner actor cannot relay messages into central-host session "${targetId}" (I3)`);
      }
      if (residentRelay) {
        // Verified central Resident Assistant may coordinate managed Studio workspace sessions (never central host);
        // when project_id is given, enforce exact project match.
        if (explicitProjectId && targetInfo.projectId !== explicitProjectId) {
          throw new StudioError('cross-project-forbidden', `target session "${targetId}" is outside project "${explicitProjectId}" boundary (Q16)`);
        }
      } else if (!sourceProjectId || !targetInfo.projectId || targetInfo.projectId !== sourceProjectId) {
        throw new StudioError('cross-project-forbidden', `target session "${targetId}" is outside caller project boundary (Q16)`);
      }
    } else if (sourceProjectId || explicitProjectId) {
      const boundProject = sourceProjectId ?? explicitProjectId;
      if (!targetInfo.projectId || targetInfo.projectId !== boundProject) {
        throw new StudioError('cross-project-forbidden', `target session "${targetId}" is outside project "${boundProject}" boundary (Q16)`);
      }
    }
    return targetInfo;
  };

  // Pre-check when target is already known (cold persistence or live); always re-verify after resolveAgent hydrates it.
  const preTarget = await resolveSessionWorkspaceAndProject(resolveDeps, targetId);
  if (preTarget.knownSession) await assertTargetAllowed();
  if (normActor !== 'owner') enforceFollowupRateLimit(callerSessionId || normActor);

  // Never access `ctx.sessionController` before `ctx.get('sessionController')` on a Cordis proxy!
  const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
  requireThat(Boolean(controller && typeof controller.resolveAgent === 'function'), 'session-controller-unavailable', 'DSH sessionController service is unavailable');
  const found = await untilAborted(controller.resolveAgent(targetId), signal);
  if (found && 'error' in found) {
    throw new StudioError(
      found.error?.code === 'session/agent-busy' ? 'session-subagent-owned' : 'session-unavailable',
      found.error?.message || `session "${targetId}" is unavailable`,
    );
  }
  const agent = found?.agent;
  requireThat(Boolean(agent && typeof agent.followup === 'function'), 'session-followup-unsupported', `target session "${targetId}" does not support agent.followup()`);
  signal?.throwIfAborted?.();
  checkNotArchived();
  if (requireResidentTarget) assertResidentTargetSafe(ctx, targetId);
  const postTarget = await assertTargetAllowed();

  let msgObj = null;
  try {
    const mod = await loadLlmMod();
    if (typeof mod?.createUserMessage === 'function') {
      msgObj = mod.createUserMessage({
        content: [{ type: 'text', text: body }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: callerSessionId || 'assistant' },
      });
    }
  } catch (err) {
    console.warn('agent-studio: createUserMessage fallback used:', err?.message ?? err);
  }
  if (!msgObj) {
    msgObj = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: callerSessionId || 'assistant' },
    };
  }
  agent.followup(msgObj);
  store?.audit?.(principal, 'assistant.session_followup', targetId, 'queued', {
    caller_session_id: callerSessionId ?? null,
    project_id: sourceProjectId ?? postTarget.projectId ?? null,
    actor: normActor,
  });
  return { queued: true, mode: 'followup', target_session_id: targetId, message_id: msgObj.id ?? null, project_id: sourceProjectId ?? postTarget.projectId ?? null };
}
