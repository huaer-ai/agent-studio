// Thin DSH 0.4 Layer 1 Adapter Seam (Q14, Q16, N4):
// 1) `dsh-auxiliary-model` `studio-triage` slot with ZERO tools, NO `studio:*` routes, and NO expensive primary fallback.
// 2) Controlled cross-session `studio_session_followup` via `ctx.sessionController.resolveAgent()` + `agent.followup()`
//    (never `steer()`, strict Project isolation, and mechanical block for read-only triage contexts).
import { StudioError, requireThat, text } from '../store.mjs';
import { createSessionProjectResolver } from './budget-ledger.mjs';

export const STUDIO_TRIAGE_SLOT_ID = 'studio-triage';
const READ_ONLY_ACTORS = new Set(['assistant_triage', 'triage', 'external_event', 'untrusted']);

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

/**
 * Bind DSH 0.4 `dsh-auxiliary-model` slot (`studio-triage`) and return a pure-Node `triageRunner`
 * callback for `AssistantTriageService`.
 * - Rejects `studio:*` providers fail-closed (never boots remote coding CLIs for event triage).
 * - Passes `primary = undefined` to `slot.resolve()` so missing auxiliary config never silently falls back to primary.
 * - Invokes `ctx.llm.stream` with `tools: []` (strictly toolless) and NO `sessionId` so `installCentralBudgetGuard`
 *   enforces unified `BudgetLedger` hard caps and meters tokens under `source: 'auxiliary_triage'`.
 */
export function createStudioTriageBridge(ctx, {
  loadAuxiliaryModel = () => import('@deepseek-ai/dsh-auxiliary-model'),
  logger = console,
} = {}) {
  let slot = null;
  let disposed = false;

  if (ctx && typeof ctx.inject === 'function') {
    void Promise.resolve(loadAuxiliaryModel()).then(mod => {
      if (disposed || !mod?.AuxiliaryModel?.bindSlot) return;
      try {
        slot = mod.AuxiliaryModel.bindSlot(ctx, {
          id: STUDIO_TRIAGE_SLOT_ID,
          label: 'Studio Event Triage',
          defaultModel: 'auxiliary',
          defaultEffort: 'lowest',
        }, 'builtin');
      } catch (err) {
        logger?.warn?.('agent-studio: failed to bind studio-triage auxiliary slot: %s', err?.message ?? err);
      }
    }).catch(err => {
      logger?.debug?.('agent-studio: optional @deepseek-ai/dsh-auxiliary-model unavailable: %s', err?.message ?? err);
    });
  }

  async function runTriage({ systemPrompt, userPrompt, signal } = {}) {
    if (disposed) throw new StudioError('triage-disposed', 'studio-triage bridge is disposed');
    if (!slot || !ctx?.llm || typeof ctx.llm.stream !== 'function') {
      throw new StudioError('triage-unavailable', 'dsh-auxiliary-model studio-triage slot or llm service is unavailable');
    }
    // Pass primary=undefined to prevent silent fallback to expensive primary model (Q14).
    const selected = await slot.resolve(undefined, signal);
    const provider = String(selected?.route?.provider ?? '');
    const model = String(selected?.route?.model ?? '');
    if (!provider || !model) {
      throw new StudioError('triage-unavailable', 'studio-triage auxiliary model route is empty');
    }
    if (provider.startsWith('studio:')) {
      throw new StudioError(
        'triage-invalid-provider',
        `studio-triage slot cannot target remote code-agent provider "${provider}" (Q14); select a lightweight central auxiliary model`,
      );
    }

    const stream = ctx.llm.stream({
      provider,
      model,
      tools: [],
      signal,
      systemPrompt,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: [{ type: 'text', text: userPrompt }] },
      ],
    });
    let output = '';
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text;
      else if (chunk?.type === 'text' && typeof chunk.text === 'string') output += chunk.text;
      else if (typeof chunk?.delta === 'string') output += chunk.delta;
    }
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

  return {
    runTriage,
    isBound: () => Boolean(slot),
    dispose() { disposed = true; slot = null; },
  };
}

/**
 * Controlled cross-session followup delivery (Q14/Q16):
 * - Mechanically blocks read-only triage contexts (`triage-session-relay-forbidden`).
 * - Blocks self-delivery and archived sessions.
 * - Enforces same-Project boundary whenever caller session belongs to a Project (`cross-project-forbidden`).
 * - Uses `agent.followup()` (queue for next turn) instead of `agent.steer()` (never interrupts human mid-turn!).
 */
export async function deliverSessionFollowup({
  ctx, router, workspaces, projects, store, principal,
  callerSessionId = null, targetSessionId, message,
  actor = 'owner', triageMode = false, signal,
  loadLlmMod = () => import('@deepseek-ai/dsh-llm'),
} = {}) {
  const normActor = String(actor ?? 'owner').trim().toLowerCase();
  if (triageMode === true || READ_ONLY_ACTORS.has(normActor)) {
    throw new StudioError('triage-session-relay-forbidden', 'read-only triage context cannot send cross-session messages (Q16)');
  }
  const targetId = text(targetSessionId, 'target_session_id', 160);
  const body = text(message, 'message', 8000);
  requireThat(!callerSessionId || callerSessionId !== targetId, 'session-followup-self', 'cannot send followup to the same session');

  const archived = ctx?.workspaceRegistry?.archivedSessionIds;
  if (Array.isArray(archived) && archived.includes(targetId)) {
    throw new StudioError('session-archived', `session "${targetId}" is archived`);
  }

  // Enforce Project boundary (Q14/Q16) when caller session resolves to a Project.
  const resolveSessionProject = createSessionProjectResolver({ ctx, router, workspaces, projects, principal });
  const sourceProjectId = callerSessionId ? resolveSessionProject(callerSessionId) : null;
  if (sourceProjectId) {
    const targetProjectId = resolveSessionProject(targetId);
    if (!targetProjectId || targetProjectId !== sourceProjectId) {
      throw new StudioError(
        'cross-project-forbidden',
        `target session "${targetId}" is outside project "${sourceProjectId}" boundary (Q16)`,
      );
    }
  }

  const controller = ctx?.sessionController ?? (typeof ctx?.get === 'function' ? ctx.get('sessionController') : null);
  requireThat(Boolean(controller && typeof controller.resolveAgent === 'function'), 'session-controller-unavailable', 'DSH sessionController service is unavailable');
  const found = await controller.resolveAgent(targetId);
  if (found && 'error' in found) {
    throw new StudioError(
      found.error?.code === 'session/agent-busy' ? 'session-subagent-owned' : 'session-unavailable',
      found.error?.message || `session "${targetId}" is unavailable`,
    );
  }
  const agent = found?.agent;
  requireThat(Boolean(agent && typeof agent.followup === 'function'), 'session-followup-unsupported', `target session "${targetId}" does not support agent.followup()`);
  signal?.throwIfAborted?.();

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
    project_id: sourceProjectId,
    actor: normActor,
  });
  return { queued: true, mode: 'followup', target_session_id: targetId, message_id: msgObj.id ?? null, project_id: sourceProjectId };
}
