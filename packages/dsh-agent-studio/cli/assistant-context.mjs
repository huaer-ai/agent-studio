// Layer 1 Resident Assistant Identity/SOUL & Scoped Long-Term Memory SystemPrompt Context Provider (Q14, Q16).
// Extracted from assistant-home.mjs to keep both modules cleanly within the 450-line budget.
import { SUPER_AGENT_PRESET_ID } from './super-agent.mjs';
import { isSuperAgentSession } from './super-agent-cockpit.mjs';

const STUDIO_MEMORY_CONTEXT_NAME = 'studio-memory';
const STUDIO_MEMORY_CONTEXT_ORDER = 230;

function isSubagent(live) {
  if (!live || typeof live !== 'object') return false;
  const hdr = live.header ?? {};
  return hdr.origin === 'subagent' || hdr.origin === 'side'
    || Boolean(hdr.parentSession) || Boolean(hdr.parentSessionId)
    || Number(hdr.delegationDepth) > 0 || Number(live.delegationDepth) > 0
    || String(live.id ?? '').startsWith('subagent-');
}

function isVerifiedSuperAgentSession(ctx, session) {
  if (!session || isSubagent(session)) return false;
  try {
    const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
    const livePreset = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session) : null;
    if (livePreset) return livePreset === SUPER_AGENT_PRESET_ID;
  } catch (err) {
    void err;
  }
  return (session.header?.agentPreset ?? session.agentPreset) === SUPER_AGENT_PRESET_ID
    || isSuperAgentSession(ctx, session.id, '');
}

/**
 * Mount zero-fork DSH 0.4 `ctx.systemPrompt.context` provider injecting:
 * 1) Owner-authored Resident Assistant Identity & SOUL (`assistant_name`/`assistant_soul`, newlines preserved, up to 3,000 chars)
 *    STRICTLY into verified `super-agent` sessions (never into coding workspace agents).
 * 2) Scoped Layer 1 Long-Term Memory (`<studio_memory_context>`) with `interpolate: false` so literal `{{...}}` never throw.
 */
export function installStudioMemoryContext(ctx, {
  assistantMemory, router, workspaces, projects, principal, maxChars = 2400, identityMaxChars = 3000, logger = null,
} = {}) {
  if (!ctx || typeof ctx.inject !== 'function' || !assistantMemory) return { dispose() {} };
  let disposed = false;
  let fork = null;
  try {
    fork = ctx.inject(['systemPrompt'], scope => {
      if (disposed || typeof scope?.systemPrompt?.context !== 'function') return;
      const disposeCtx = scope.systemPrompt.context({
        name: STUDIO_MEMORY_CONTEXT_NAME,
        order: STUDIO_MEMORY_CONTEXT_ORDER,
        interpolate: false,
        text: assemblyCtx => {
          if (disposed) return '';
          try {
            let projectId = null;
            const session = assemblyCtx?.session;
            if (session && router && workspaces && projects?.resolveForWorkspace) {
              const cwd = ctx.workingDirectory?.get?.(session) ?? session.header?.cwd ?? null;
              const hit = cwd ? router.locate(cwd) : null;
              const ws = hit ? workspaces.byAnchor(principal, hit.anchor) : null;
              if (ws?.workspace_id) {
                projectId = projects.resolveForWorkspace(principal, ws.workspace_id, { workspaces })?.project_id ?? null;
              }
            }
            const parts = [];
            if (isVerifiedSuperAgentSession(ctx, session) && typeof assistantMemory.formatIdentityContext === 'function') {
              const identBlock = assistantMemory.formatIdentityContext(principal, { maxChars: identityMaxChars });
              if (identBlock) parts.push(identBlock);
            }
            const memBlock = assistantMemory.formatContext(principal, { project_id: projectId, maxChars });
            if (memBlock) parts.push(memBlock);
            return parts.join('\n\n');
          } catch (err) {
            logger?.warn?.('agent-studio: studio-memory context render skipped: %s', err?.message ?? err);
            return '';
          }
        },
      });
      if (typeof scope.effect === 'function' && typeof disposeCtx === 'function') {
        scope.effect(() => disposeCtx);
      }
    });
  } catch (err) {
    logger?.debug?.('agent-studio: optional systemPrompt memory injection skipped: %s', err?.message ?? err);
  }
  return {
    dispose() {
      disposed = true;
      try { fork?.dispose?.(); } catch (err) { logger?.debug?.('agent-studio: memory context dispose skipped: %s', err?.message ?? err); }
      fork = null;
    },
  };
}
