// Layer 1 Turn-End Async Preference/Decision Draft Extractor (Wave C2, Q14, Q16, I3).
// Observes DSH `session/event` on verified human-driven Resident Assistant (`super-agent`) sessions ONLY.
// Strictly ignores subagents, triage/untrusted envelopes, schedule/goal/relay sources, and tool outputs;
// proposes UNCONFIRMED (`confirmed: false`) global drafts asynchronously so human review stays mandatory.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const UNTRUSTED_ENVELOPE_RE = /<untrusted_(?:triage_event|triage_data|triage_digest|triage_list|forge_feedback|event)\b|<system-reminder>|<goal_round\b/i;
const DEFAULT_COOLDOWN_MS = 3_000;
const DEFAULT_HASH_TTL_MS = 10 * 60_000;
const MAX_HASH_CACHE = 256;
const MAX_ACTIVE_TURNS = 128;

function isUnderAnchorsRoot(anchorsRoot, cwd) {
  if (!anchorsRoot || !cwd) return false;
  const root = resolve(String(anchorsRoot));
  const target = resolve(String(cwd));
  return target === root || target.startsWith(`${root}/`);
}

function isSubagentOrSideSession(session) {
  const header = session?.header ?? {};
  return header.origin === 'subagent'
    || header.origin === 'side'
    || Boolean(header.parentSession)
    || Boolean(header.parentSessionId)
    || Number(header.delegationDepth) > 0
    || Number(session?.delegationDepth) > 0;
}

function isSuperAgentSession(ctx, session) {
  if (!session) return false;
  try {
    const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
    const preset = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session) : null;
    if (preset === 'super-agent' || preset === 'agent-studio-super-agent') return true;
  } catch (err) {
    void err;
  }
  const hdrPreset = session?.header?.agentPreset ?? session?.agentPreset ?? '';
  return hdrPreset === 'super-agent' || hdrPreset === 'agent-studio-super-agent';
}

function extractUserMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  const parts = [];
  for (const blk of msg.content) {
    if (typeof blk === 'string') parts.push(blk);
    else if (blk && blk.type === 'text' && typeof blk.text === 'string') parts.push(blk.text);
  }
  return parts.join('\n').trim();
}

export function installTurnEndMemoryHook(ctx, {
  assistantMemory, router, workspaces, principal, getHub = null, logger = null,
  cooldownMs = DEFAULT_COOLDOWN_MS, hashTtlMs = DEFAULT_HASH_TTL_MS, nowMsFn = () => Date.now(),
} = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !assistantMemory || typeof assistantMemory.proposeFromText !== 'function') {
    return { dispose() {} };
  }
  const activeTurns = new Map(); // sessionId -> { turn, texts: string[] }
  const seenHashes = new Map(); // sha256 -> expiresAtMs
  const lastRunAt = new Map(); // sessionId -> ms
  let disposed = false;

  const pruneCaches = nowMs => {
    for (const [k, exp] of seenHashes) if (exp <= nowMs) seenHashes.delete(k);
    while (seenHashes.size > MAX_HASH_CACHE) {
      const oldest = seenHashes.keys().next().value;
      if (oldest === undefined) break;
      seenHashes.delete(oldest);
    }
    while (activeTurns.size > MAX_ACTIVE_TURNS) {
      const oldest = activeTurns.keys().next().value;
      if (oldest === undefined) break;
      activeTurns.delete(oldest);
    }
  };

  const isEligibleSession = session => {
    if (!session?.id || isSubagentOrSideSession(session)) return false;
    if (!isSuperAgentSession(ctx, session)) return false;
    const cwd = String(session.cwd ?? session.header?.cwd ?? '').trim();
    if (cwd) {
      try {
        if (router?.locate?.(cwd)) return false;
      } catch (err) {
        logger?.debug?.('agent-studio: turn-memory router locate skipped: %s', err?.message ?? err);
        return false;
      }
      if (isUnderAnchorsRoot(workspaces?.anchorsRoot, cwd)) return false;
    }
    return true;
  };

  const unsubEvent = ctx.on('session/event', (session, event) => {
    if (disposed || !session?.id || !event?.type) return;
    const sid = String(session.id);

    if (event.type === 'turn/start') {
      if (!isEligibleSession(session)) { activeTurns.delete(sid); return; }
      pruneCaches(nowMsFn());
      activeTurns.set(sid, { turn: event.data?.turn ?? null, texts: [] });
      return;
    }

    if (event.type === 'user/message') {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return;
      // Strict Q16 provenance: ONLY direct human chat (`source.kind === 'user'`), never schedule/goal/agent-message/triage relays.
      const srcKind = event.data?.source?.kind;
      if (srcKind !== 'user') return;
      let state = activeTurns.get(sid);
      if (!state) {
        if (!isEligibleSession(session)) return;
        state = { turn: null, texts: [] };
        activeTurns.set(sid, state);
      }
      const txt = extractUserMessageText(event.data);
      if (!txt || UNTRUSTED_ENVELOPE_RE.test(txt)) return;
      if (state.texts.length < 8) state.texts.push(txt.slice(0, 4000));
      return;
    }

    if (event.type === 'turn/end') {
      const state = activeTurns.get(sid);
      activeTurns.delete(sid);
      if (!state || state.texts.length === 0) return;
      if (event.data?.reason?.kind !== 'completed') return;
      if (!isEligibleSession(session)) return;

      const combined = state.texts.join('\n').trim();
      if (!combined || UNTRUSTED_ENVELOPE_RE.test(combined)) return;
      const nowMs = nowMsFn();
      pruneCaches(nowMs);
      if (cooldownMs > 0 && nowMs - (lastRunAt.get(sid) ?? 0) < cooldownMs) return;
      const digest = createHash('sha256').update(`${principal}:${combined.toLowerCase()}`).digest('hex');
      if (seenHashes.has(digest)) return;
      seenHashes.set(digest, nowMs + hashTtlMs);
      lastRunAt.set(sid, nowMs);

      queueMicrotask(() => {
        if (disposed) return;
        try {
          const res = assistantMemory.proposeFromText(
            principal,
            { text: combined, scope: 'global', max_drafts: 3 },
            { actor: 'assistant_action', triageMode: false },
          );
          if (res?.count > 0) {
            getHub?.()?.publish?.({
              topic: 'assistant',
              action: 'memory_draft_proposed',
              resource_id: res.proposed?.[0]?.memory_id ?? null,
              detail: { count: res.count, scope: 'global', confirmed: false },
            });
          }
        } catch (err) {
          logger?.debug?.('agent-studio: turn-end memory draft extraction skipped: %s', err?.message ?? err);
        }
      });
    }
  }, { global: true });

  const unsubDisposed = ctx.on('session/disposed', session => {
    if (!session?.id) return;
    const sid = String(session.id);
    activeTurns.delete(sid);
    lastRunAt.delete(sid);
  }, { global: true });

  return {
    dispose() {
      disposed = true;
      activeTurns.clear();
      seenHashes.clear();
      lastRunAt.clear();
      try { unsubEvent?.(); } catch (err) { logger?.debug?.('agent-studio: turn-memory unsubEvent failed: %s', err?.message ?? err); }
      try { unsubDisposed?.(); } catch (err) { logger?.debug?.('agent-studio: turn-memory unsubDisposed failed: %s', err?.message ?? err); }
    },
  };
}
