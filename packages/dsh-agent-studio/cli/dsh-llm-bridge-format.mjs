// Pure message/metadata/tool-result formatting and turn-identity helpers for DshLlmBridgeAdapter.
import { createHash } from 'node:crypto';
import { StudioError } from '../store.mjs';

/**
 * Inspect ONLY the latest user message in `messages` (never falling back to an earlier user turn).
 * Rejects non-text-only user messages (e.g. image-only blocks) with explicit `unsupported-input`.
 */
export function extractLatestUserTurn(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') return { prompt: msg.content, userIndex: i, userMessage: msg };
    if (Array.isArray(msg.content)) {
      const parts = msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text);
      const hasNonText = msg.content.some(b => b && b.type !== 'text');
      if (parts.length > 0) return { prompt: parts.join('\n'), userIndex: i, userMessage: msg };
      if (hasNonText) {
        throw new StudioError(
          'unsupported-input',
          'remote code agent backends only support text prompts; latest user message contains only non-text content',
        );
      }
      return { prompt: '', userIndex: i, userMessage: msg };
    }
    if (msg.content === null || msg.content === undefined) return { prompt: '', userIndex: i, userMessage: msg };
    throw new StudioError('unsupported-input', 'latest user message content is not representable as text');
  }
  return { prompt: '', userIndex: -1, userMessage: null };
}

export function latestPromptText(messages = []) {
  return extractLatestUserTurn(messages).prompt;
}

/**
 * Derive a stable turn identity distinguishing retries of the same user message from distinct new turns
 * that happen to have identical text (e.g. id=turn1 "继续" vs id=turn2 "继续").
 */
export function computeTurnKey({ options, messages = [], userIndex, userMessage, environment_id, backend, model, reasoning_effort }) {
  const explicitTurnId = options?.op_id ?? options?.turnId ?? options?.requestId ?? options?.messageId ?? null;
  const msgId = userMessage?.id ?? userMessage?.messageId ?? userMessage?.uuid ?? null;
  const payload = JSON.stringify({
    explicitTurnId,
    msgId,
    userIndex,
    messages,
    environment_id,
    backend,
    model,
    reasoning_effort,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function normalizeModelMetadata(provider, item) {
  const out = { provider, id: item.id, name: item.name || item.id };
  if (Number.isInteger(item.contextWindow) && item.contextWindow > 0) {
    out.context = { contextWindow: item.contextWindow };
  }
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
