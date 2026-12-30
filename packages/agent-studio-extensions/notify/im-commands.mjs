// Phase C · M7.2 Bidirectional IM Light Commands (/help, /status, /runs, /dispatch, /ask, /cancel).
// Enforces I17 allowlist + opt-in + anti-replay + secret redaction, and strictly forbids text-based #162 approvals.
import { createHash } from 'node:crypto';
import { RunState } from '../../dsh-agent-studio/ext-sdk.mjs';
import { redactForgeSecrets, stripUnsafeText } from '../forge/forge-sanitize.mjs';

export const IM_COMMAND_LIMITS = Object.freeze({
  maxInputChars: 2000,
  maxReplyChars: 1800,
  maxListRuns: 10,
  dedupMaxEntries: 2000,
  dedupTtlMs: 10 * 60_000,
});

const FORBIDDEN_APPROVAL_CMDS = new Set(['approve', 'allow', 'deny', 'reject', 'confirm']);
const SUPPORTED_CMDS = new Set(['help', 'status', 'runs', 'dispatch', 'ask', 'cancel', 'digest', 'triage', 'checkpoints', 'assistant']);
const BACKEND_RE = /^(?:claude|claude-code|codex|agy|opencode|dsh|harness:[a-z][a-z0-9-]{0,30}[a-z0-9])$/;

export const IM_COMMAND_HELP = [
  'Agent Studio IM commands:',
  '• /help — show this help',
  '• /status — hosts, workspaces & runs summary',
  '• /digest — I17-redacted Morning & Attention Digest',
  '• /triage — list top open read-only triaged events',
  '• /checkpoints — list sleeping overnight human checkpoints (resume via PWA)',
  '• /assistant <message> — queue a follow-up message to your Resident Personal Assistant',
  '• /runs [attention|running|all] — list recent runs',
  '• /dispatch <workspace> [backend=...] [model=...] <prompt> — start a run',
  '• /ask <run_id> <message> — send follow-up input to a running agent',
  '• /cancel <run_id> — interrupt a running agent',
  'Note: High-risk approvals and overnight checkpoints cannot be approved/resumed via plain text; use signed cards or the Mobile PWA.',
].join('\n');

/** Strip platform @Bot mention wrappers (Feishu <at ...>, Slack <@U...>, plain @bot) and unsafe control characters. */
export function normalizeImCommandText(raw) {
  let s = stripUnsafeText(String(raw ?? '')).slice(0, IM_COMMAND_LIMITS.maxInputChars).trim();
  // Strip repeated leading mentions like `<at user_id="...">Bot</at>`, `<@U12345>`, or `@AgentStudioBot`
  for (let i = 0; i < 4; i += 1) {
    const next = s
      .replace(/^<at\b[^>]*>[^<]*<\/at>\s*/i, '')
      .replace(/^<@[A-Z0-9_-]+>\s*/i, '')
      .replace(/^@[A-Za-z0-9_.-]{1,64}(?::|,)?\s+/, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Parse a normalized IM text message into a structured command descriptor.
 * Returns null if the message does not start with a `/` command or known keyword.
 */
export function parseImCommand(rawText) {
  const cleaned = normalizeImCommandText(rawText);
  if (!cleaned) return null;
  const match = cleaned.match(/^\/?([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:@[A-Za-z0-9_.-]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  const rest = String(match[2] ?? '').trim();
  // Require leading `/` for anything except bare `help` or `status` so ordinary group chatter is ignored.
  const hasSlash = cleaned.startsWith('/');
  if (FORBIDDEN_APPROVAL_CMDS.has(cmd)) {
    return hasSlash ? { command: 'forbidden_approval', attempted: cmd } : null;
  }
  if (!SUPPORTED_CMDS.has(cmd)) {
    return hasSlash ? { command: 'unknown', attempted: cmd } : null;
  }
  if (!hasSlash && cmd !== 'help' && cmd !== 'status') return null;

  if (cmd === 'help' || cmd === 'status' || cmd === 'digest' || cmd === 'triage' || cmd === 'checkpoints') {
    return { command: cmd };
  }
  if (cmd === 'assistant') {
    return { command: 'assistant', message: rest };
  }
  if (cmd === 'runs') {
    const filter = (rest.split(/\s+/)[0] || '').toLowerCase();
    return { command: 'runs', filter: ['attention', 'running', 'all'].includes(filter) ? filter : 'default' };
  }
  if (cmd === 'cancel') {
    const runId = rest.split(/\s+/)[0] || '';
    return { command: 'cancel', runId };
  }
  if (cmd === 'ask') {
    const m = rest.match(/^(\S+)\s+([\s\S]+)$/);
    return { command: 'ask', runId: m ? m[1] : '', message: m ? m[2].trim() : '' };
  }
  if (cmd === 'dispatch') {
    const m = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    if (!m) return { command: 'dispatch', workspace: '', backend: '', model: '', prompt: '' };
    const workspace = m[1];
    let tail = String(m[2] ?? '').trim();
    let backend = '';
    let model = '';
    for (let i = 0; i < 4; i += 1) {
      const opt = tail.match(/^(backend|model)=([^\s]+)(?:\s+([\s\S]*))?$/i);
      if (!opt) break;
      if (opt[1].toLowerCase() === 'backend') backend = opt[2].trim();
      else model = opt[2].trim();
      tail = String(opt[3] ?? '').trim();
    }
    return { command: 'dispatch', workspace, backend, model, prompt: tail };
  }
  return null;
}

/** Sanitize and cap an outbound IM command reply so no secrets or giant outputs escape. */
export function sanitizeImReply(raw, secrets = []) {
  const cleaned = redactForgeSecrets(stripUnsafeText(String(raw ?? '')), secrets).trim();
  if (cleaned.length <= IM_COMMAND_LIMITS.maxReplyChars) return cleaned;
  return `${cleaned.slice(0, IM_COMMAND_LIMITS.maxReplyChars - 1)}…`;
}

/** Deterministic idempotency key for mutating IM commands (dedups across retries & restarts). */
export function buildImCommandOpId(channelId, messageId) {
  const digest = createHash('sha256').update(`${channelId}:${messageId}`, 'utf8').digest('hex').slice(0, 16);
  return `imcmd:${digest}`;
}

function resolveWorkspaceTarget(workspaces, selector) {
  const target = String(selector ?? '').trim();
  if (!target) return { error: 'Usage: /dispatch <workspace> [backend=...] [model=...] <prompt>' };
  const exactId = workspaces.find(w => w.workspace_id === target);
  if (exactId) return { workspace: exactId };
  const lower = target.toLowerCase();
  const byName = workspaces.filter(w => String(w.name ?? '').toLowerCase() === lower);
  if (byName.length === 1) return { workspace: byName[0] };
  if (byName.length > 1) return { error: `Workspace name "${target}" is ambiguous (${byName.length} matches); pass workspace_id instead.` };
  return { error: `Workspace "${target}" not found.` };
}

function formatRunLine(run, wsNameById) {
  const wsName = wsNameById.get(run.environment_id) || run.environment_id || 'workspace';
  const tags = [run.backend || 'agent', run.state || 'unknown'];
  if (run.pending_approval_id) tags.push('NEEDS_APPROVAL');
  else if (run.start_uncertain) tags.push('UNCERTAIN');
  const label = run.label ? ` · ${run.label}` : '';
  return `• ${run.run_id} [${tags.join(' | ')}] ${wsName}${label}`;
}

/** Execute a verified, allowlisted IM light command against the control plane host hooks. */
export async function executeImCommand({ parsed, channel, actorUserId, messageId, chatId, commandHost, secrets = [] }) {
  const reply = txt => sanitizeImReply(txt, secrets);

  if (parsed.command === 'forbidden_approval') {
    return {
      ok: false,
      status: 403,
      command: 'forbidden_approval',
      auditOutcome: 'rejected_approval_via_text',
      reply: reply('Approvals via plain text are forbidden. Use the signed approval card button or open the Mobile PWA.'),
    };
  }
  if (parsed.command === 'unknown') {
    return {
      ok: false,
      status: 200,
      command: 'unknown',
      auditOutcome: 'unknown_command',
      reply: reply(`Unknown command "/${parsed.attempted}". Send /help for supported commands.`),
    };
  }
  if (parsed.command === 'help') {
    return { ok: true, status: 200, command: 'help', auditOutcome: 'ok', reply: reply(IM_COMMAND_HELP) };
  }
  if (!commandHost) {
    return {
      ok: false,
      status: 503,
      command: parsed.command,
      auditOutcome: 'command_host_unavailable',
      reply: reply('IM command execution host is not attached on this control plane.'),
    };
  }

  const principal = channel.principal_id;
  try {
    if (parsed.command === 'status') {
      const snap = await commandHost.getStatus(principal);
      const lines = [
        `Agent Studio status:`,
        `• Hosts: ${snap.hosts.ready}/${snap.hosts.total} ready`,
        `• Workspaces: ${snap.workspaces.connected}/${snap.workspaces.total} connected`,
        `• Runs: ${snap.runs.running} running, ${snap.runs.pending_approvals} awaiting approval, ${snap.runs.failed_or_interrupted} failed/interrupted`,
      ];
      return { ok: true, status: 200, command: 'status', auditOutcome: 'ok', data: snap, reply: reply(lines.join('\n')) };
    }

    if (parsed.command === 'runs') {
      const { runs, workspaces } = await commandHost.listRuns(principal);
      const wsNames = new Map((workspaces ?? []).map(w => [w.workspace_id, w.name]));
      const needsAttn = r => Boolean(r.pending_approval_id) || r.start_uncertain === true || r.state === RunState.failed;
      let filtered;
      if (parsed.filter === 'attention') filtered = runs.filter(needsAttn);
      else if (parsed.filter === 'running') filtered = runs.filter(r => r.state === RunState.running);
      else if (parsed.filter === 'all') filtered = runs;
      else {
        const attn = runs.filter(needsAttn);
        filtered = attn.length > 0 ? attn : runs.filter(r => r.state === RunState.running);
        if (filtered.length === 0) filtered = runs;
      }
      const shown = filtered.slice(0, IM_COMMAND_LIMITS.maxListRuns);
      const text = shown.length === 0
        ? 'No matching runs.'
        : [`Runs (${shown.length}/${filtered.length}):`, ...shown.map(r => formatRunLine(r, wsNames))].join('\n');
      return { ok: true, status: 200, command: 'runs', auditOutcome: 'ok', count: filtered.length, reply: reply(text) };
    }

    if (parsed.command === 'digest') {
      if (typeof commandHost.getDigest !== 'function') {
        return { ok: false, status: 503, command: 'digest', auditOutcome: 'unavailable', reply: reply('Digest service is unavailable.') };
      }
      const d = await commandHost.getDigest(principal);
      const lines = [d?.headline || 'Studio Digest: all clear'];
      for (const cp of (d?.checkpoints ?? []).slice(0, 4)) {
        lines.push(`• [Checkpoint] ${cp.title}${cp.git_ref ? ` (${cp.git_ref})` : ''}`);
      }
      for (const item of (d?.triage ?? []).slice(0, 5)) {
        lines.push(`• [${String(item.priority || 'info').toUpperCase()}] ${item.title}`);
      }
      return { ok: true, status: 200, command: 'digest', auditOutcome: 'ok', reply: reply(lines.join('\n')) };
    }

    if (parsed.command === 'triage') {
      if (typeof commandHost.listTriage !== 'function') {
        return { ok: false, status: 503, command: 'triage', auditOutcome: 'unavailable', reply: reply('Triage service is unavailable.') };
      }
      const items = (await commandHost.listTriage(principal)) ?? [];
      const text = items.length === 0
        ? 'No open triage items.'
        : [`Open triage (${items.length}):`, ...items.slice(0, 8).map(t => `• [${String(t.priority || 'info').toUpperCase()}] ${t.title}${t.suggested_action ? ` -> ${t.suggested_action}` : ''}`)].join('\n');
      return { ok: true, status: 200, command: 'triage', auditOutcome: 'ok', count: items.length, reply: reply(text) };
    }

    if (parsed.command === 'checkpoints') {
      if (typeof commandHost.listCheckpoints !== 'function') {
        return { ok: false, status: 503, command: 'checkpoints', auditOutcome: 'unavailable', reply: reply('Checkpoint service is unavailable.') };
      }
      const cps = (await commandHost.listCheckpoints(principal)) ?? [];
      const text = cps.length === 0
        ? 'No sleeping overnight checkpoints.'
        : [
          `Sleeping checkpoints (${cps.length}) — review & resume in Mobile PWA:`,
          ...cps.slice(0, 8).map(c => `• ${c.checkpoint_id}: ${c.title}${c.git_ref ? ` [${c.git_ref}]` : ''}`),
        ].join('\n');
      return { ok: true, status: 200, command: 'checkpoints', auditOutcome: 'ok', count: cps.length, reply: reply(text) };
    }

    if (!messageId || !String(messageId).trim()) {
      return {
        ok: false, status: 400, command: parsed.command, auditOutcome: 'missing_message_id',
        reply: reply(`Mutating command /${parsed.command} rejected: platform message_id is required for replay protection.`),
      };
    }
    const opId = buildImCommandOpId(channel.channel_id, messageId);

    if (parsed.command === 'assistant') {
      if (!parsed.message) {
        return { ok: false, status: 200, command: 'assistant', auditOutcome: 'invalid_usage', reply: reply('Usage: /assistant <message>') };
      }
      if (typeof commandHost.askAssistant !== 'function') {
        return { ok: false, status: 503, command: 'assistant', auditOutcome: 'unavailable', reply: reply('Resident Personal Assistant is unavailable.') };
      }
      const res = await commandHost.askAssistant(principal, {
        op_id: opId, message: parsed.message, actorUserId, channel_id: channel.channel_id, chat_id: chatId || '',
      });
      const msg = res?.queued
        ? (res.reply_pending
          ? `Queued to Resident Personal Assistant (${res.target_session_id || 'assistant'}). Reply will be posted here when ready.`
          : `Queued to Resident Personal Assistant (session ${res.target_session_id || 'assistant'}).`)
        : (res?.note || 'Recorded for Resident Personal Assistant (open Desktop to start your resident thread).');
      return { ok: true, status: 200, command: 'assistant', auditOutcome: res?.queued ? 'queued' : 'triage_fallback', op_id: opId, reply: reply(msg) };
    }

    if (parsed.command === 'dispatch') {
      if (!parsed.workspace || !parsed.prompt) {
        return {
          ok: false, status: 200, command: 'dispatch', auditOutcome: 'invalid_usage',
          reply: reply('Usage: /dispatch <workspace> [backend=...] [model=...] <prompt>'),
        };
      }
      const backend = parsed.backend || String(channel.config?.default_backend ?? 'claude').trim() || 'claude';
      if (!BACKEND_RE.test(backend)) {
        return {
          ok: false, status: 200, command: 'dispatch', auditOutcome: 'invalid_backend',
          reply: reply(`Unsupported backend "${backend}".`),
        };
      }
      const { workspaces } = await commandHost.listRuns(principal);
      const target = resolveWorkspaceTarget(workspaces ?? [], parsed.workspace);
      if (target.error) {
        return { ok: false, status: 200, command: 'dispatch', auditOutcome: 'workspace_not_found', reply: reply(target.error) };
      }
      const sessionId = `im:${channel.channel_id}:${chatId || actorUserId}`;
      const run = await commandHost.dispatchRun(principal, {
        op_id: opId,
        environment_id: target.workspace.workspace_id,
        session_id: sessionId,
        backend,
        ...(parsed.model ? { model: parsed.model } : {}),
        prompt: parsed.prompt,
        label: `im:${channel.kind}:${actorUserId}`.slice(0, 64),
      });
      return {
        ok: true, status: 200, command: 'dispatch', auditOutcome: 'dispatched', run_id: run.run_id, op_id: opId,
        reply: reply(`Dispatched ${run.run_id} on ${target.workspace.name} (${backend}${parsed.model ? `/${parsed.model}` : ''}).`),
      };
    }

    if (parsed.command === 'ask') {
      if (!parsed.runId || !parsed.message) {
        return {
          ok: false, status: 200, command: 'ask', auditOutcome: 'invalid_usage',
          reply: reply('Usage: /ask <run_id> <message>'),
        };
      }
      const { runs } = await commandHost.listRuns(principal);
      const targetRun = (runs ?? []).find(r => r.run_id === parsed.runId);
      if (targetRun?.pending_approval_id) {
        return {
          ok: false, status: 403, command: 'ask', auditOutcome: 'approval_pending',
          reply: reply(`Run ${parsed.runId} has pending approval ${targetRun.pending_approval_id}; cannot send /ask input until approval is resolved.`),
        };
      }
      const res = await commandHost.askRun(principal, { op_id: opId, run_id: parsed.runId, text: parsed.message });
      return {
        ok: true, status: 200, command: 'ask', auditOutcome: 'sent', run_id: parsed.runId, op_id: opId, accepted: res?.accepted === true,
        reply: reply(`Sent follow-up input to ${parsed.runId}.`),
      };
    }

    if (parsed.command === 'cancel') {
      if (!parsed.runId) {
        return { ok: false, status: 200, command: 'cancel', auditOutcome: 'invalid_usage', reply: reply('Usage: /cancel <run_id>') };
      }
      const res = await commandHost.cancelRun(principal, {
        op_id: opId, run_id: parsed.runId, reason: `im-command:${channel.kind}:${actorUserId}`,
      });
      return {
        ok: true, status: 200, command: 'cancel', auditOutcome: 'interrupted', run_id: parsed.runId, op_id: opId, state: res?.state ?? 'interrupted',
        reply: reply(`Interrupted ${parsed.runId} (state: ${res?.state ?? 'interrupted'}).`),
      };
    }
  } catch (err) {
    const code = err?.code ? String(err.code).replace(/^agent-studio\//, '').slice(0, 64) : 'error';
    const msg = err?.message ? String(err.message) : String(err);
    return {
      ok: false,
      status: 200,
      command: parsed.command,
      auditOutcome: code,
      reply: reply(`Command /${parsed.command} failed (${code}): ${msg}`),
    };
  }

  return { ok: false, status: 200, command: 'unknown', auditOutcome: 'unknown', reply: reply('Unsupported command.') };
}

/** Durable SQLite-backed replay guard for IM command IDs and Feishu nonces across restarts. */
export function claimDurableReplayKey({ store, cache, scope, channelId, rawKey, ttlMs, nowMs, logger }) {
  if (!rawKey) return true;
  const dedupKey = `${scope}:${channelId}:${rawKey}`;
  const memExp = cache.get(dedupKey);
  if (memExp && memExp > nowMs) return false;
  const hash = createHash('sha256').update(dedupKey, 'utf8').digest('hex').slice(0, 32);
  const dbKey = `im_replay:${hash}`;
  const expMs = nowMs + ttlMs;
  if (store?.db) {
    try {
      const existing = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(dbKey);
      if (existing?.value && Number(existing.value) > nowMs) {
        cache.set(dedupKey, Number(existing.value));
        return false;
      }
      store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(dbKey, String(expMs));
    } catch (err) {
      logger?.warn?.('durable replay key persist skipped: %s', err?.message ?? err);
    }
  }
  if (cache.size >= IM_COMMAND_LIMITS.dedupMaxEntries) {
    for (const [k, v] of cache) { if (v <= nowMs) cache.delete(k); }
    while (cache.size >= IM_COMMAND_LIMITS.dedupMaxEntries) cache.delete(cache.keys().next().value);
  }
  cache.set(dedupKey, expMs);
  return true;
}

export function pruneDurableReplayKeys(store, nowMs, logger) {
  if (!store?.db) return;
  try {
    const replayRows = store.db.prepare("SELECT key, value FROM deployment WHERE key LIKE 'im_replay:%'").all();
    const del = store.db.prepare('DELETE FROM deployment WHERE key=?');
    for (const r of replayRows) {
      if (!Number.isFinite(Number(r.value)) || Number(r.value) <= nowMs) del.run(r.key);
    }
  } catch (err) {
    logger?.warn?.('prune im_replay keys skipped: %s', err?.message ?? err);
  }
}
