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
  } else {
    store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify({ ...cfg, updated_at: new Date().toISOString() }));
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

  return {
    workspace_id: workspaceId,
    ran: true,
    passed,
    exit_code,
    duration_ms,
    command,
    max_auto_fix_rounds: cfg.max_auto_fix_rounds,
    ...(output_tail ? { output_tail } : {}),
  };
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
