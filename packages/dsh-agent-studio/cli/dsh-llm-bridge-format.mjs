// Pure message/metadata/tool-result formatting and turn-identity helpers for DshLlmBridgeAdapter.
import { createHash } from 'node:crypto';
import { AgentBackend, StudioError } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { formatAgyStreamEvent, silentFailureDetail } from './dsh-llm-bridge-agy.mjs';

const NON_TERMINAL_FINISH_CODES = new Set(['REPLAY_INCOMPLETE', 'ABORT_UNCONFIRMED']);
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const STDERR_SECRET_RE = /(?:sk-[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})/gi;

export function defaultContextWindowForModel(providerOrBackend, modelId = '') {
  const prov = String(providerOrBackend ?? '').toLowerCase();
  const id = String(modelId ?? '').toLowerCase();
  if (prov.includes('agy') || /gemini|helium|hydrogen/.test(id)) return 1_000_000;
  if (prov.includes('claude') || /claude/.test(id)) return 200_000;
  if (prov.includes('codex') || /\b(?:gpt-5|gpt-4\.1|o[134]|codex)/.test(id)) return 200_000;
  return 128_000;
}

export function extractConciseStderrError(raw) {
  const cleaned = String(raw ?? '').replace(ANSI_ESCAPE_RE, '').replace(STDERR_SECRET_RE, '[redacted]');
  const lines = [];
  for (const part of cleaned.split(/\r?\n/)) {
    const line = part.replace(/\s+/g, ' ').trim();
    if (!line || line.length < 3) continue;
    lines.push(line);
    if (lines.join('\n').length >= 580) break;
  }
  const joined = lines.join('\n');
  return joined.length > 600 ? `${joined.slice(0, 600)}…` : joined;
}

export const HARNESS_PROVIDER_ID = 'studio:harness';
const HARNESS_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const PROVIDER_TO_BACKEND = Object.freeze({
  'studio:claude-code': AgentBackend.claudeCode,
  'studio:codex': AgentBackend.codex,
  'studio:agy': AgentBackend.agy,
  'studio:opencode': AgentBackend.opencode,
});

export const PROVIDER_LABELS = Object.freeze({
  'studio:claude-code': 'Claude Code (Remote Sandbox)',
  'studio:codex': 'Codex (Remote Sandbox)',
  'studio:agy': 'Agy (Remote Sandbox)',
  'studio:opencode': 'OpenCode (Remote Sandbox)',
  'studio:harness': 'Declarative CLI Harness (Remote Sandbox)',
});

/** Resolve a DSH provider + model pair to `{ backend, model }` including dynamic `studio:harness` (`<hid>::<model>`). */
export function resolveProviderAndModel(provider, model = '') {
  if (provider === HARNESS_PROVIDER_ID) {
    const raw = String(model ?? '').trim();
    const sep = raw.indexOf('::');
    const hid = (sep >= 0 ? raw.slice(0, sep) : raw).trim().toLowerCase();
    if (!HARNESS_ID_RE.test(hid)) return { backend: undefined, model: '' };
    const bare = sep >= 0 ? raw.slice(sep + 2).trim() : '';
    return { backend: `harness:${hid}`, model: bare === 'default' ? '' : bare };
  }
  return { backend: PROVIDER_TO_BACKEND[provider], model: String(model ?? '') };
}

export function resolveGapReplayPolicy({
  maxBufferedGapEvents = 2048,
  maxStalledGapReplays = 5,
  gapReplayBaseMs = 25,
  gapReplayMaxMs = 1000,
} = {}) {
  return Object.freeze({
    maxBuffered: Math.max(1, Number(maxBufferedGapEvents) || 2048),
    maxStalled: Math.max(1, Number(maxStalledGapReplays) || 5),
    baseMs: Math.max(1, Number(gapReplayBaseMs) || 25),
    maxMs: Math.max(1, Number(gapReplayMaxMs) || 1000),
  });
}
const nonEmptyStr = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);
const stableIdValue = value => nonEmptyStr(value) ?? (typeof value === 'number' && Number.isFinite(value) ? String(value) : null);

const ACCEPTED_TURN_SOURCES = new Set(['user', 'agent-message', 'schedule']);

function frameNonHumanTurnPrompt(text, source) {
  const raw = String(text ?? '');
  if (!source || source.kind === 'user' || !raw.trim()) return raw;
  if (source.kind === 'schedule') {
    return raw.startsWith('[Scheduled Instruction]') ? raw : `[Scheduled Instruction]\n${raw}`;
  }
  if (source.kind === 'agent-message') {
    const sender = typeof source.senderSessionId === 'string' && source.senderSessionId.trim()
      ? source.senderSessionId.trim().slice(0, 80) : 'assistant';
    const header = `[Relayed Session Message from ${sender}]`;
    return raw.startsWith('[Relayed Session Message') ? raw : `${header}\n${raw}`;
  }
  return raw;
}

/**
 * A DSH session gives human input, scheduled instructions, controlled session relays, injected context
 * and retry markers the same `user` role. Accept human (`user`), `schedule`, and `agent-message` producers
 * (preserving provenance framing for non-human sources, Q14) while skipping synthetic context/retry injections.
 * A model reply or tool result ends the search. Source-less user inputs remain valid for direct/legacy callers.
 */
export function extractLatestUserTurn(messages = [], { allowImages = false } = {}) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'assistant' || msg?.role === 'tool') break;
    if (msg?.role !== 'user' || (msg.source !== undefined && !ACCEPTED_TURN_SOURCES.has(msg.source?.kind))) continue;
    const turnSource = msg.source ?? null;
    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      throw new StudioError('unsupported-input', 'remote code agent backends only support text prompts and PNG/JPEG/WebP/GIF images; file attachments are not yet supported');
    }
    const images = [];
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      if (!allowImages) {
        throw new StudioError('unsupported-input', 'remote code agent backends only support text prompts; attachments/images are not supported');
      }
      images.push(...msg.images);
    }
    if (typeof msg.content === 'string') return { prompt: frameNonHumanTurnPrompt(msg.content, turnSource), images, userIndex: i, userMessage: msg, turnSource };
    if (Array.isArray(msg.content)) {
      const parts = [];
      for (const block of msg.content) {
        if (block === null || block === undefined) continue;
        if (typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
          continue;
        }
        if (allowImages && typeof block === 'object' && block.type === 'image' && block.attachment && typeof block.attachment === 'object') {
          images.push(block.attachment);
          continue;
        }
        const kind = typeof block === 'object' && typeof block.type === 'string' ? block.type : typeof block;
        throw new StudioError(
          'unsupported-input',
          `remote code agent backends only support text prompts; unsupported content block "${kind}" in latest user message`,
        );
      }
      return { prompt: frameNonHumanTurnPrompt(parts.join('\n'), turnSource), images, userIndex: i, userMessage: msg, turnSource };
    }
    if (msg.content === null || msg.content === undefined) return { prompt: '', images, userIndex: i, userMessage: msg, turnSource };
    throw new StudioError('unsupported-input', 'latest user message content is not representable as text');
  }
  return { prompt: '', images: [], userIndex: -1, userMessage: null, turnSource: null };
}

export function latestPromptText(messages = []) {
  return extractLatestUserTurn(messages).prompt;
}

/**
 * Resolve a durable turn identity + deterministic `op_id` BEFORE dispatch.
 * - Uses a strict single-priority durable identifier (never joint-hashing optional/secondary fields
 *   and never incorporating per-attempt `options.requestId`):
 *     `options.op_id` > `options.turnId` > `options.messageId` > `userMessage.id` > `userMessage.messageId` > `userMessage.uuid`.
 * - Falls back to a history digest (`stable: false`) only when no durable ID is provided.
 */
export function resolveTurnIdentity({
  options, sessionId = '', backend, messages = [], userIndex, userMessage,
  environment_id, model, reasoning_effort,
}) {
  const explicitOpId = nonEmptyStr(options?.op_id);
  if (explicitOpId) {
    const turnKey = createHash('sha256').update(JSON.stringify({ kind: 'op', sessionId, backend, op_id: explicitOpId })).digest('hex');
    return { turnKey, opId: explicitOpId, stable: true };
  }
  const stableId =
    stableIdValue(options?.turnId)
    ?? stableIdValue(options?.messageId)
    ?? stableIdValue(userMessage?.id)
    ?? stableIdValue(userMessage?.messageId)
    ?? stableIdValue(userMessage?.uuid);
  if (stableId) {
    const turnKey = createHash('sha256').update(JSON.stringify({ kind: 'id', sessionId, backend, id: stableId })).digest('hex');
    return { turnKey, opId: `turn:${turnKey.slice(0, 40)}`, stable: true };
  }
  const turnKey = createHash('sha256').update(JSON.stringify({
    // Later context/retry markers may change between attempts but do not start a new human turn.
    kind: 'anon', sessionId, backend, userIndex, messages: messages.slice(0, userIndex + 1), environment_id, model, reasoning_effort,
  })).digest('hex');
  return { turnKey, opId: null, stable: false };
}

export function computeTurnKey(args) {
  return resolveTurnIdentity(args).turnKey;
}

/** Compare effective user/routing dispatch parameters (excluding learned native_session_id drift) to detect same-ID conflicts. */
export function dispatchParamsMatch(a, b) {
  if (!a || !b) return false;
  return a.environment_id === b.environment_id
    && a.session_id === b.session_id
    && a.backend === b.backend
    && (a.model ?? '') === (b.model ?? '')
    && (a.reasoning_effort ?? '') === (b.reasoning_effort ?? '')
    && (a.prompt ?? '') === (b.prompt ?? '')
    && JSON.stringify(a.argv ?? null) === JSON.stringify(b.argv ?? null);
}

export const isNormalCompletion = (state, exitCode) => {
  if (state === RunState.failed || state === RunState.interrupted || state === 'cancelled') return false;
  if (state === RunState.completed) return exitCode === undefined || exitCode === null || exitCode === 0;
  return exitCode === 0;
};

export function hasAttachGap({ truncated, seenSeqsSize, contiguousSeq, fromSeq, runLastSeq }) {
  if (seenSeqsSize > 0) return true;
  if (truncated && (runLastSeq > contiguousSeq || contiguousSeq <= fromSeq)) return true;
  return false;
}

export function buildReplayIncompleteFinish(runId, errOrMsg, lastSeq) {
  const detail = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message ?? String(errOrMsg ?? 'unknown error'));
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'REPLAY_INCOMPLETE',
        message: `remote run ${runId} completed but output replay is incomplete at seq ${lastSeq}: ${detail}`,
        run_id: runId,
        last_seq: lastSeq,
      },
    },
    replayState: { response: { run_id: runId, last_seq: lastSeq, incomplete: true } },
  };
}

export function buildAbortUnconfirmedFinish(err, runId = null) {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'ABORT_UNCONFIRMED',
        message: `remote interrupt unconfirmed: ${err?.message ?? String(err ?? 'unknown error')}`,
        ...(runId ? { run_id: runId } : {}),
      },
    },
    ...(runId ? { replayState: { response: { run_id: runId, unconfirmed_abort: true } } } : {}),
  };
}

export const buildAbortedFinish = () => ({
  type: 'finish',
  reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } },
});

export const buildProviderErrorFinish = message => ({
  type: 'finish',
  reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR', message } },
});

/** Attach receipt persistence warning metadata onto an already daemon-confirmed terminal finish chunk. */
export function withControlReceiptWarning(chunk, err, runId) {
  if (!err || !chunk || chunk.type !== 'finish') return chunk;
  const prevResp = chunk.replayState?.response ?? {};
  return {
    ...chunk,
    replayState: {
      ...(chunk.replayState ?? {}),
      response: {
        ...prevResp,
        ...(runId && !prevResp.run_id ? { run_id: runId } : {}),
        daemon_confirmed: true,
        receipt_persisted: false,
        receipt_persist_error: {
          code: err.code ?? 'control-receipt-persist-failed',
          message: err.message ?? String(err),
        },
      },
    },
  };
}

export function buildTerminalFinishChunk({ runId, nativeId, state, exitCode, lastErrorMessage, lastStderrLine, aborted, confirmedCancelState, lastInterruptError, hadOutput, backend }) {
  if (state === RunState.interrupted) return buildAbortedFinish();
  const silent = isNormalCompletion(state, exitCode) ? silentFailureDetail({ hadOutput, lastErrorMessage, lastStderrLine, backend }) : undefined;
  if (silent) return buildProviderErrorFinish(silent);
  if (isNormalCompletion(state, exitCode)) {
    return { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { run_id: runId, native_session_id: nativeId } } };
  }
  const failDetail = lastErrorMessage || (lastStderrLine ? `agent exited (${exitCode ?? state}): ${lastStderrLine}` : `agent exited (${exitCode ?? state})`);
  if (state === RunState.failed) return buildProviderErrorFinish(failDetail);
  if (aborted && confirmedCancelState === RunState.interrupted) return buildAbortedFinish();
  if (aborted && lastInterruptError) return buildAbortUnconfirmedFinish(lastInterruptError, runId);
  return buildProviderErrorFinish(failDetail);
}

export function isConfirmedTerminalFinish(chunk) {
  if (chunk?.type !== 'finish') return false;
  const code = chunk.reason?.failure?.code;
  return !code || !NON_TERMINAL_FINISH_CODES.has(code);
}

/** Merge & deduplicate replayed + buffered live events sorted by monotonic seq. */
export function mergeAndSortEvents(replayedEvents = [], liveEvents = []) {
  const merged = [];
  const seen = new Set();
  for (const ev of [...replayedEvents, ...liveEvents]) {
    if (!ev) continue;
    const isSyntheticExit = ev.kind === 'exited' && ev.data?.synthetic === true;
    if (!isSyntheticExit && typeof ev.seq === 'number') {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
    }
    merged.push(ev);
  }
  merged.sort((a, b) => {
    const seqA = typeof a.seq === 'number' ? a.seq : 0;
    const seqB = typeof b.seq === 'number' ? b.seq : 0;
    if (seqA !== seqB) return seqA - seqB;
    return (a.kind === 'exited' && a.data?.synthetic === true ? 1 : 0) - (b.kind === 'exited' && b.data?.synthetic === true ? 1 : 0);
  });
  return merged;
}

// #134: a fresh OpenCode home emits these informational lines before the first reply.
// Match whole events only. Diagnostics and sequence numbers stay untouched in the daemon.
const OPENCODE_STARTUP_PROGRESS = new Set([
  'Performing one time database migration, may take a few minutes...',
  'sqlite-migration:done',
  'Database migration complete.',
]);
const CODEX_STARTUP_PROGRESS = new Set([
  'Reading additional input from stdin...',
]);

/** Format a non-terminal daemon event into observational text / metadata updates (never local tool-call blocks). */
export function formatEventObservation(ev, observedTools, startupBackend) {
  const agy = formatAgyStreamEvent(ev, observedTools);
  if (agy) return agy;
  if (ev.kind === 'native_session' && typeof ev.data?.session_id === 'string' && ev.data.session_id) {
    return { nativeSessionId: ev.data.session_id };
  }
  if (ev.kind === 'stdout' || ev.kind === 'assistant_delta') {
    const text = ev.data?.text ?? ev.data?.delta ?? '';
    return text ? { text: ev.kind === 'stdout' ? `${text}\n` : text } : {};
  }
  if (ev.kind === 'stderr') {
    const text = ev.data?.text ?? '';
    if (startupBackend === AgentBackend.opencode && OPENCODE_STARTUP_PROGRESS.has(text)) return {};
    if (startupBackend === AgentBackend.codex && CODEX_STARTUP_PROGRESS.has(text.trim())) return {};
    if (!text) return {};
    const stderrError = extractConciseStderrError(text);
    return stderrError ? { text: `[stderr] ${text}\n`, stderrError } : { text: `[stderr] ${text}\n` };
  }
  if (ev.kind === 'approval_request') {
    return { text: `\n[approval required: ${ev.data?.approval_id ?? ev.data?.id ?? `seq-${ev.seq}`}]\n` };
  }
  if (ev.kind === 'error') {
    const errorMessage = String(ev.data?.message ?? ev.data?.error ?? 'agent error');
    return { errorMessage, text: `\n[error] ${errorMessage}\n` };
  }
  if (ev.kind === 'result') {
    const rawErr = ev.data?.result?.error ?? ev.data?.error;
    if (typeof rawErr === 'string' && rawErr.trim()) {
      const errorMessage = extractConciseStderrError(rawErr) || rawErr.trim().slice(0, 240);
      return { errorMessage };
    }
    return {};
  }
  if (ev.kind === 'tool_call') {
    // #24: Render remote tool lifecycle strictly from metadata {name, id, status} — NEVER expand raw inputs/args/output/diffs.
    const part = ev.data?.part;
    if (ev.data?.type === 'tool_use' && part?.type === 'tool') {
      const id = nonEmptyStr(part.callID) ?? `tc-${ev.seq}`;
      const name = nonEmptyStr(part.tool) ?? 'remote_tool';
      const status = nonEmptyStr(part.state?.status) ?? 'unknown';
      observedTools.set(id, name);
      return { text: `\n[remote tool call: ${name} (${id}) (${status})]\n` };
    }
    const id = nonEmptyStr(ev.data?.id ?? ev.data?.tool_use_id ?? ev.data?.call_id) ?? `tc-${ev.seq}`;
    const name = nonEmptyStr(ev.data?.name ?? ev.data?.tool ?? ev.data?.type) ?? 'remote_tool';
    const status = nonEmptyStr(ev.data?.status) ?? 'running';
    observedTools.set(id, name);
    return { text: `\n[remote tool call: ${name} (${id}) (${status})]\n` };
  }
  if (ev.kind === 'tool_result') {
    const id = nonEmptyStr(ev.data?.tool_use_id ?? ev.data?.tool_call_id ?? ev.data?.id) ?? `tr-${ev.seq}`;
    const name = observedTools.get(id) ?? nonEmptyStr(ev.data?.name ?? ev.data?.tool ?? ev.data?.type) ?? 'remote_tool';
    return { text: `\n[remote tool result: ${name} (${id}) (${toolResultStatus(ev.data)})]\n` };
  }
  return {};
}

export function normalizeModelMetadata(provider, item) {
  const out = { provider, id: item.id, name: item.name || item.id };
  const contextWindow = Number.isInteger(item.contextWindow) && item.contextWindow > 0
    ? item.contextWindow
    : defaultContextWindowForModel(provider, item.id);
  out.context = { contextWindow };
  if (Array.isArray(item.reasoningEfforts) && item.reasoningEfforts.length > 0) {
    const seen = new Set();
    const efforts = [];
    for (const raw of item.reasoningEfforts) {
      const id = typeof raw === 'string' ? raw : raw?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push({ id, name: typeof raw === 'object' && raw?.name ? raw.name : id });
    }
    if (efforts.length > 0) out.reasoning = { efforts };
  }
  return out;
}

export function summarizePayload(value, maxLen = 400) {
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value ?? {});
    } catch (err) {
      text = `[unserializable: ${err?.message ?? 'error'}]`;
    }
  }
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

const FAILED_TOOL_STATUSES = new Set(['failed', 'error', 'denied', 'cancelled', 'canceled', 'aborted', 'timed_out', 'timeout']);

export function toolResultStatus(data) {
  if (!data || typeof data !== 'object') return 'ok';
  if (data.is_error === true) return 'error';
  if (typeof data.status === 'string') {
    const norm = data.status.trim().toLowerCase();
    if (FAILED_TOOL_STATUSES.has(norm)) return norm;
  }
  if (data.error) return 'error';
  if (typeof data.exit_code === 'number' && data.exit_code !== 0) return `exit=${data.exit_code}`;
  return 'ok';
}

export function extractToolResultText(data) {
  if (!data || typeof data !== 'object') return summarizePayload(data);
  if (data.error) {
    if (typeof data.error === 'string') return summarizePayload(data.error);
    if (typeof data.error === 'object') {
      const msg = data.error.message ?? data.error.error;
      if (typeof msg === 'string' && msg) return summarizePayload(msg);
      return summarizePayload(data.error);
    }
  }
  const contentBlocks = Array.isArray(data.content)
    ? data.content
    : (Array.isArray(data.result?.content) ? data.result.content : null);
  if (contentBlocks) {
    const parts = contentBlocks
      .map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : summarizePayload(part, 200))))
      .filter(Boolean);
    if (parts.length > 0) return summarizePayload(parts.join(' '));
  }
  for (const key of ['content', 'aggregated_output', 'output', 'result', 'text']) {
    if (data[key] !== undefined && data[key] !== null && data[key] !== '') {
      return summarizePayload(data[key]);
    }
  }
  return summarizePayload(data);
}
