// Lightweight Workspace Post-Turn Auto-Check Gate (`workspace.autocheck.*`).
// Persists a fast lint/typecheck/test command per workspace in SQLite `deployment` KV (zero schema changes),
// inherits cleanly to derived worktrees, executes bounded checks, and feeds redacted failure tails back for self-healing.
import { ChannelState, EnvironmentState, requireThat, text } from '../store.mjs';
import { redactSubagentText } from './sandbox-subagent-helpers.mjs';
import { findParentWorkspace } from './workspace-scripts.mjs';

const AUTOCHECK_KV_PREFIX = 'workspace_autocheck:';
const MAX_CMD_LEN = 500;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 120;
const MAX_AUTO_FIX_ROUNDS = 2;
const MAX_OUTPUT_BYTES = 24 * 1024;
const MAX_TAIL_CHARS = 2400;
const MAX_CACHED_RESULTS = 64;

const lastResultByWorkspace = new Map();

export function getLastWorkspaceAutoCheck(workspaceId) {
  return workspaceId ? (lastResultByWorkspace.get(workspaceId) ?? null) : null;
}

export function clearWorkspaceAutoCheckCache(workspaceId) {
  if (workspaceId) lastResultByWorkspace.delete(workspaceId);
  else lastResultByWorkspace.clear();
}

function recordWorkspaceAutoCheck(workspaceId, summary) {
  if (!workspaceId || !summary) return;
  lastResultByWorkspace.set(workspaceId, summary);
  if (lastResultByWorkspace.size > MAX_CACHED_RESULTS) {
    const oldest = lastResultByWorkspace.keys().next().value;
    if (oldest) lastResultByWorkspace.delete(oldest);
  }
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { enabled: false, command: '', timeout_sec: 45, max_auto_fix_rounds: 1 };
  }
  const command = typeof raw.command === 'string' ? raw.command.trim().slice(0, MAX_CMD_LEN) : '';
  const enabled = raw.enabled === true && command.length > 0;
  const timeout_sec = Number.isInteger(raw.timeout_sec)
    ? Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, raw.timeout_sec))
    : 45;
  const max_auto_fix_rounds = Number.isInteger(raw.max_auto_fix_rounds)
    ? Math.min(MAX_AUTO_FIX_ROUNDS, Math.max(0, raw.max_auto_fix_rounds))
    : 1;
  return { enabled, command, timeout_sec, max_auto_fix_rounds };
}

export function loadOwnWorkspaceAutoCheck(store, workspaceId) {
  if (!store?.db || !workspaceId) return null;
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${AUTOCHECK_KV_PREFIX}${workspaceId}`);
    if (!row?.value) return null;
    return normalizeConfig(JSON.parse(row.value));
  } catch (err) {
    console.warn('agent-studio: loadOwnWorkspaceAutoCheck skipped:', err?.message ?? err);
    return null;
  }
}

/** Resolve effective Auto-Check config for a workspace (derived worktrees inherit parent repo config unless overridden). */
export function loadEffectiveWorkspaceAutoCheck(store, principal, ws, { workspaces } = {}) {
  const own = loadOwnWorkspaceAutoCheck(store, ws?.workspace_id);
  if (own && (own.command || own.enabled)) return { ...own, inherited: false };
  if (ws?.worktree && workspaces) {
    const parent = findParentWorkspace(principal, ws, workspaces);
    if (parent) {
      const parentCfg = loadOwnWorkspaceAutoCheck(store, parent.workspace_id);
      if (parentCfg && (parentCfg.command || parentCfg.enabled)) {
        return { ...parentCfg, inherited: true, inherited_from: parent.workspace_id, inherited_from_name: parent.name };
      }
    }
  }
  return { ...normalizeConfig(null), inherited: false };
}

export function saveWorkspaceAutoCheck(store, principal, workspaceId, input) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'state store is unavailable');
  let command = '';
  if (input.command !== undefined) {
    requireThat(typeof input.command === 'string' && input.command.length <= MAX_CMD_LEN && !/[\u0000-\u001f]/.test(input.command), 'invalid-input', 'command');
    command = input.command.trim();
  }
  const enabled = input.enabled === true && command.length > 0;
  const cfg = normalizeConfig({
    enabled,
    command,
    timeout_sec: input.timeout_sec,
    max_auto_fix_rounds: input.max_auto_fix_rounds,
  });
  const key = `${AUTOCHECK_KV_PREFIX}${workspaceId}`;
  if (!cfg.command) {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
    lastResultByWorkspace.delete(workspaceId);
  } else {
    store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify({ ...cfg, updated_at: new Date().toISOString() }));
    const prev = lastResultByWorkspace.get(workspaceId);
    if (prev && prev.command !== cfg.command) lastResultByWorkspace.delete(workspaceId);
  }
  store.audit?.(principal, 'workspace.autocheck.set', workspaceId, 'saved', {
    enabled: cfg.enabled, timeout_sec: cfg.timeout_sec, max_auto_fix_rounds: cfg.max_auto_fix_rounds,
  });
  return { workspace_id: workspaceId, ...cfg, inherited: false };
}

/** Execute a bounded workspace check command inside the target workspace/sandbox and return redacted diagnostics. */
export async function executeWorkspaceAutoCheck({ workspaces, router, store, principal, workspaceId, commandOverride = '', timeoutSecOverride, signal }) {
  const ws = workspaces.get(principal, workspaceId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
    'environment-unavailable', `workspace ${ws.name} must be connected to run auto-check`);
  const cfg = loadEffectiveWorkspaceAutoCheck(store, principal, ws, { workspaces });
  const command = commandOverride ? String(commandOverride).trim().slice(0, MAX_CMD_LEN) : cfg.command;
  if (!command) {
    return { workspace_id: workspaceId, ran: false, passed: true, skipped_reason: 'no-autocheck-configured' };
  }
  const timeoutSec = Number.isInteger(timeoutSecOverride)
    ? Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, timeoutSecOverride))
    : cfg.timeout_sec;
  const entry = router?.serving?.(ws.anchor_path);
  requireThat(Boolean(entry?.subprocess && entry?.root), 'environment-unavailable', `workspace ${ws.name} execution channel is unavailable`);

  const startedMs = Date.now();
  const limit = AbortSignal.timeout(timeoutSec * 1000);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  const handle = entry.subprocess.spawn({
    argv: ['/bin/sh', '-c', command],
    cwd: entry.root,
    stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_OUTPUT_BYTES }, stderr: { maxBytes: MAX_OUTPUT_BYTES } },
    graceMs: 1500,
    signal: combined,
  });
  const outcome = await handle.done;
  const duration_ms = Math.max(0, Date.now() - startedMs);
  const stdout = handle.collected?.stdout?.readFrom?.(0)?.text ?? '';
  const stderr = handle.collected?.stderr?.readFrom?.(0)?.text ?? '';
  const exit_code = outcome?.exitCode ?? -1;
  const passed = exit_code === 0;
  const rawCombined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
  const redacted = redactSubagentText(rawCombined);
  const output_tail = redacted.length > MAX_TAIL_CHARS ? `…\n${redacted.slice(-MAX_TAIL_CHARS)}` : redacted;

  const result = {
    workspace_id: workspaceId,
    ran: true,
    passed,
    exit_code,
    duration_ms,
    command,
    max_auto_fix_rounds: cfg.max_auto_fix_rounds,
    ran_at: new Date().toISOString(),
    ...(output_tail ? { output_tail } : {}),
  };
  // Only cache `last_result` for the workspace's configured command (do not let unsaved ad-hoc test runs overwrite dock state).
  if (!commandOverride || command === cfg.command) {
    recordWorkspaceAutoCheck(workspaceId, {
      passed, exit_code, duration_ms, command, ran_at: result.ran_at,
      ...(output_tail ? { output_tail } : {}),
    });
  }
  return result;
}

/**
 * Automatically run the workspace's configured Post-Turn Auto-Check in the background
 * whenever a direct (non-subagent) coding run completes, caching `last_result` and notifying SSE clients.
 */
export function attachDirectTurnAutoCheck({ principal, workspaces, router, store, coordinator, daemons, hub, isDisposed = () => false }) {
  const checkedRuns = new Set();
  const inFlightWs = new Set();

  const maybeTrigger = (runView) => {
    if (isDisposed() || !runView?.run_id || !runView.environment_id) return;
    if (runView.state !== 'completed') return;
    if (String(runView.session_id ?? '').startsWith('subagent-')) return;
    if (checkedRuns.has(runView.run_id) || inFlightWs.has(runView.environment_id)) return;
    let ws = null;
    try { ws = workspaces.get(principal, runView.environment_id); } catch (wsErr) {
      console.warn('agent-studio: direct-turn autocheck workspace lookup skipped:', wsErr?.message ?? wsErr);
      return;
    }
    const cfg = loadEffectiveWorkspaceAutoCheck(store, principal, ws, { workspaces });
    if (!cfg.enabled || !cfg.command) return;
    checkedRuns.add(runView.run_id);
    if (checkedRuns.size > 128) checkedRuns.clear();
    inFlightWs.add(ws.workspace_id);
    void executeWorkspaceAutoCheck({ workspaces, router, store, principal, workspaceId: ws.workspace_id })
      .then(res => {
        if (!isDisposed() && res?.ran) {
          hub?.publish?.({ topic: 'workspace', action: 'autocheck_finished', resource_id: ws.workspace_id });
        }
      })
      .catch(err => {
        console.warn('agent-studio: direct-turn autocheck skipped for %s: %s', ws.workspace_id, err?.message ?? err);
      })
      .finally(() => { inFlightWs.delete(ws.workspace_id); });
  };

  if (typeof coordinator?.subscribeAll === 'function') {
    return coordinator.subscribeAll((change, view) => {
      const run = view ?? change?.run;
      if (change?.kind === 'exited' && run) maybeTrigger(run);
    });
  }
  if (daemons) {
    const unsubs = [];
    const clientUnsubs = new Map();
    const hooked = new WeakSet();
    const hook = (hostId, client) => {
      if (!client || typeof client.onEvent !== 'function' || hooked.has(client)) return;
      hooked.add(client);
      if (hostId && clientUnsubs.has(hostId)) {
        try { clientUnsubs.get(hostId)(); } catch (uErr) { console.warn('agent-studio: autocheck prev unsub failed:', uErr?.message ?? uErr); }
        clientUnsubs.delete(hostId);
      }
      const u = client.onEvent(ev => {
        if (isDisposed() || ev?.kind !== 'exited' || !ev.run_id) return;
        queueMicrotask(() => {
          if (isDisposed()) return;
          let view = null;
          try { view = coordinator?.get?.(principal, ev.run_id) ?? null; } catch (getErr) {
            console.warn('agent-studio: direct-turn autocheck run lookup skipped:', getErr?.message ?? getErr);
            view = null;
          }
          if (view) maybeTrigger(view);
        });
      });
      if (typeof u === 'function') {
        if (hostId) {
          clientUnsubs.set(hostId, u);
          client.onClose?.(() => {
            if (clientUnsubs.get(hostId) === u) {
              clientUnsubs.delete(hostId);
              try { u(); } catch (uErr) { console.warn('agent-studio: autocheck close unsub failed:', uErr?.message ?? uErr); }
            }
          });
        } else {
          unsubs.push(u);
        }
      }
    };
    for (const [hid, c] of daemons.clients?.entries?.() ?? []) hook(hid, c);
    if (typeof daemons.onClient === 'function') unsubs.push(daemons.onClient(hook));
    return () => {
      for (const fn of clientUnsubs.values()) {
        try { fn(); } catch (uErr) { console.warn('agent-studio: autocheck unsub failed:', uErr?.message ?? uErr); }
      }
      clientUnsubs.clear();
      for (const fn of unsubs.splice(0)) {
        try { fn(); } catch (uErr) { console.warn('agent-studio: autocheck unsub failed:', uErr?.message ?? uErr); }
      }
    };
  }
  return () => {};
}

/** Format a concise self-heal prompt feeding a failed post-turn auto-check back to the coding agent. */
export function buildAutoFixPrompt({ command, exitCode, outputTail, attempt, maxAttempts }) {
  return [
    `[Post-Turn Auto-Check Failed — Self-Heal Attempt ${attempt}/${maxAttempts}]`,
    `Command: ${command}`,
    `Exit code: ${exitCode}`,
    'Output tail:',
    outputTail || '(no output captured)',
    '',
    'Fix the root cause in the current workspace cleanly (do NOT disable tests or weaken checks), re-run the check to confirm exit code 0, and summarize the fix.',
  ].join('\n');
}
