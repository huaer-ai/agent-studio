// Owner-only Session Fork (`session.fork`) & Live Model Catalog (`session.models.available`, Wave M).
// Enables T3-Code-grade thread forking with bounded context carry and mid-session cross-provider switching on Mobile & Desktop.
import { StudioError, requireThat, text } from '../store.mjs';
import { scrubOutput } from './code-agents-auth.mjs';
import { handleCreateManagedSession } from './session-managed-rpc.mjs';
import { resolveSessionWorkspaceAndProject } from './budget-ledger.mjs';
import { markSessionForkCarry } from './worktree-handoff.mjs';

const BUILTIN_BACKENDS = Object.freeze([
  { id: 'codex', label: 'Codex CLI', fallbackModels: ['gpt-5.4', 'o3', 'gpt-5-codex'] },
  { id: 'claude-code', label: 'Claude Code', fallbackModels: ['claude-sonnet-4-6', 'claude-opus-4-6'] },
  { id: 'opencode', label: 'OpenCode', fallbackModels: ['deepseek-v4.1', 'claude-sonnet-4-6'] },
  { id: 'agy', label: 'Antigravity (agy)', fallbackModels: ['gemini-3.1-pro', 'claude-sonnet-4-6'] },
  { id: 'dsh', label: 'DSH Native', fallbackModels: ['deepseek-chat', 'deepseek-reasoner'] },
]);

function normalizeCatalogBackend(raw) {
  const id = String(raw ?? '').trim().toLowerCase();
  if (id === 'claude') return 'claude-code';
  return id;
}

function getSessionController(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
}

function buildForkContextDigest(sourceSessionId, messages = [], note = '') {
  const lines = [`[分叉自会话 ${sourceSessionId}] 以下为最近对话摘要，请无缝承接上下文继续：`, ''];
  let chars = lines.join('\n').length;
  for (const msg of messages.slice(-10)) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const prefix = msg.role === 'user' ? '用户' : '助手';
    const clean = String(scrubOutput(String(msg.text || ''))).replace(/\s+/g, ' ').trim().slice(0, 420);
    if (!clean) continue;
    const row = `- ${prefix}：${clean}`;
    if (chars + row.length > 3000) break;
    lines.push(row);
    chars += row.length + 1;
  }
  if (note) {
    lines.push('', `本分叉新目标：${note}`);
  } else {
    lines.push('', '请先简要确认已接管以上上下文，等待我的下一步指示。');
  }
  return lines.join('\n');
}

export async function handleSessionFork(principal, input, signal, deps = {}) {
  const {
    ctx, router, store, hosts, workspaces, profiles, projects, budgetLedger, assistantTasks,
    sessionDefaults, dshModelSync, getSessionPersistence,
  } = deps;
  const sourceSid = text(input?.session_id, 'session_id', 160);
  let resolved = null;
  try {
    resolved = await resolveSessionWorkspaceAndProject(
      { ctx, router, workspaces, projects, principal, sessionPersistence: getSessionPersistence },
      sourceSid,
    );
  } catch (err) {
    console.warn('agent-studio: session.fork workspace lookup fallback:', err?.message ?? err);
  }

  const sourceEnvId = resolved?.workspace?.workspace_id ?? resolved?.workspaceId ?? '';
  const envId = input?.environment_id
    ? text(input.environment_id, 'environment_id', 128)
    : sourceEnvId;
  requireThat(Boolean(envId), 'workspace-required', 'could not resolve workspace for source session; specify environment_id');

  // Guard against accidental cross-project context carry when forking into an explicit workspace.
  let targetProjectId = resolved?.projectId ?? null;
  const resolveProj = typeof projects?.resolveForWorkspace === 'function'
    ? () => projects.resolveForWorkspace(principal, envId, { workspaces })
    : (typeof projects?.forWorkspace === 'function' ? () => projects.forWorkspace(principal, envId) : null);
  if (resolveProj) {
    const envProj = resolveProj()?.project_id ?? null;
    if (input?.environment_id && resolved?.projectId && envProj && envProj !== resolved.projectId) {
      throw new StudioError('cross-project-fork-forbidden', 'cannot fork session history across different projects');
    }
    targetProjectId = envProj ?? targetProjectId;
  }

  const controller = getSessionController(ctx);
  let carriedMessages = [];
  if (controller && typeof controller.events === 'function' && typeof deps.normalizeHistoryRecords === 'function') {
    try {
      const page = await controller.events({ address: { kind: 'session', sessionId: sourceSid }, maxMessages: 12 }, signal);
      carriedMessages = deps.normalizeHistoryRecords(page?.records ?? []);
    } catch (err) {
      console.warn('agent-studio: session.fork history carry skipped:', err?.message ?? err);
    }
  }

  const title = input?.title ? text(input.title, 'title', 120) : `Fork · ${sourceSid.slice(0, 8)}`;
  const note = input?.note ? text(input.note, 'note', 1200) : '';
  const initialPrompt = buildForkContextDigest(sourceSid, carriedMessages, note);

  const createInput = {
    environment_id: envId,
    title,
    initial_prompt: initialPrompt,
    ...(input?.backend ? { backend: text(input.backend, 'backend', 64) } : {}),
    ...(input?.model ? { model: text(input.model, 'model', 160) } : {}),
    ...(input?.reasoning_effort ? { reasoning_effort: text(input.reasoning_effort, 'reasoning_effort', 32) } : {}),
  };

  const created = await handleCreateManagedSession(principal, createInput, signal, {
    ctx, router, store, hosts, workspaces, profiles, projects, budgetLedger, assistantTasks,
    sessionDefaults, dshModelSync, getSessionPersistence,
    serverActor: 'owner',
    isResidentCaller: false,
    callerSessionId: sourceSid,
    resolveConsistentProjectId: () => targetProjectId,
    onBeforeInitialPrompt: sid => { if (sid && store) markSessionForkCarry(store, sid); },
  });

  if (created?.session_id && store && !initialPrompt) markSessionForkCarry(store, created.session_id);
  return {
    forked: true,
    source_session_id: sourceSid,
    session_id: created?.session_id ?? '',
    title: created?.title ?? title,
    environment_id: envId,
    carried_messages: carriedMessages.length,
  };
}

export function handleAvailableModels(principal, input, deps = {}) {
  const { profiles, sessionDefaults, coordinator, dshModelSync } = deps;
  const sessionId = input?.session_id ? text(input.session_id, 'session_id', 160) : '';

  const activeRun = sessionId && typeof coordinator?.activeForSession === 'function'
    ? coordinator.activeForSession(principal, sessionId)
    : null;
  const def = sessionId && sessionDefaults?.get ? sessionDefaults.get(sessionId) : null;
  const current = {
    backend: normalizeCatalogBackend(activeRun?.backend || def?.backend || ''),
    model: activeRun?.model || def?.model || '',
    reasoning_effort: def?.reasoning_effort || activeRun?.reasoning_effort || '',
  };

  const modelsByBackend = new Map(BUILTIN_BACKENDS.map(b => [b.id, new Set()]));
  const defaultsByBackend = new Map();

  const allProfiles = typeof profiles?.list === 'function' ? (profiles.list(principal) ?? []) : [];
  for (const prof of allProfiles) {
    const content = prof?.content && typeof prof.content === 'object' ? prof.content : {};
    const backends = content.backends && typeof content.backends === 'object' ? content.backends : {};
    for (const [rawBid, cfg] of Object.entries(backends)) {
      const bid = normalizeCatalogBackend(rawBid);
      if (!modelsByBackend.has(bid)) modelsByBackend.set(bid, new Set());
      if (typeof cfg?.model === 'string' && cfg.model.trim()) {
        modelsByBackend.get(bid).add(cfg.model.trim());
        if (!defaultsByBackend.has(bid)) defaultsByBackend.set(bid, cfg.model.trim());
      }
      if (Array.isArray(cfg?.models)) {
        for (const m of cfg.models) if (typeof m === 'string' && m.trim()) modelsByBackend.get(bid).add(m.trim());
      }
    }
    const provs = content.model_config?.providers && typeof content.model_config.providers === 'object' ? content.model_config.providers : {};
    for (const [route, pcfg] of Object.entries(provs)) {
      const mlist = Array.isArray(pcfg?.models) ? pcfg.models : [];
      for (const m of mlist) {
        const mid = typeof m === 'string' ? m.trim() : String(m?.id ?? '').trim();
        if (!mid) continue;
        modelsByBackend.get('opencode')?.add(`${route}/${mid}`);
        modelsByBackend.get('dsh')?.add(`${route}/${mid}`);
      }
    }
  }

  const synced = typeof dshModelSync?.getCachedProviders === 'function' ? (dshModelSync.getCachedProviders() ?? []) : [];
  for (const sp of synced) {
    if (!sp?.routable || !sp?.sync_enabled) continue;
    for (const m of (Array.isArray(sp.models) ? sp.models : [])) {
      const mid = typeof m === 'string' ? m.trim() : String(m?.id ?? '').trim();
      if (mid) {
        modelsByBackend.get('opencode')?.add(`${sp.route}/${mid}`);
        modelsByBackend.get('dsh')?.add(`${sp.route}/${mid}`);
      }
    }
  }

  const backends = BUILTIN_BACKENDS.map(b => {
    const discovered = [...(modelsByBackend.get(b.id) ?? [])];
    const merged = discovered.length > 0 ? discovered : [...b.fallbackModels];
    return {
      id: b.id,
      label: b.label,
      default_model: defaultsByBackend.get(b.id) || merged[0] || '',
      models: merged.slice(0, 20),
    };
  });

  return {
    session_id: sessionId,
    current,
    reasoning_efforts: ['low', 'medium', 'high'],
    backends,
  };
}
