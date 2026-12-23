// v2.3 Structured In-Session Prompt Queue Persistence (P2-6A):
// Lets operators stage, edit, reorder, cancel, and promote-to-steer follow-up prompts per session
// cleanly across reloads without interrupting active turns.
import { randomUUID } from 'node:crypto';
import { StudioError, requireThat, text } from '../store.mjs';

const QUEUE_KV_PREFIX = 'session_prompt_queue:';
const MAX_QUEUE_ITEMS = 30;
const MAX_PROMPT_LEN = 8000;
const VALID_ACTIONS = new Set(['add', 'edit', 'remove', 'move', 'clear']);

function queueKey(sessionId) {
  return `${QUEUE_KV_PREFIX}${sessionId}`;
}

function readQueue(store, sessionId) {
  if (!store?.db || !sessionId) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(queueKey(sessionId));
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed)
      ? parsed.filter(it => it && typeof it.id === 'string' && typeof it.text === 'string' && it.text.trim())
      : [];
  } catch (err) {
    console.warn('agent-studio: prompt queue read fallback:', err?.message ?? err);
    return [];
  }
}

function writeQueue(store, sessionId, items) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  if (items.length === 0) {
    store.db.prepare('DELETE FROM deployment WHERE key=?').run(queueKey(sessionId));
    return;
  }
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(queueKey(sessionId), JSON.stringify(items));
}

export function listSessionPromptQueue(_principal, input, { store }) {
  const sessionId = text(input.session_id, 'session_id', 160);
  const items = readQueue(store, sessionId);
  return { session_id: sessionId, items };
}

export function mutateSessionPromptQueue(principal, input, { store }) {
  const sessionId = text(input.session_id, 'session_id', 160);
  const action = text(input.action, 'action', 24);
  requireThat(VALID_ACTIONS.has(action), 'invalid-input', 'action must be add, edit, remove, move, or clear');
  const items = readQueue(store, sessionId);
  const nowIso = new Date().toISOString();

  if (action === 'add') {
    const body = String(input.text ?? '').trim();
    requireThat(body.length > 0 && body.length <= MAX_PROMPT_LEN, 'invalid-input', `text must be 1..${MAX_PROMPT_LEN} characters`);
    requireThat(items.length < MAX_QUEUE_ITEMS, 'queue-limit-reached', `maximum ${MAX_QUEUE_ITEMS} queued prompts per session`);
    const entry = {
      id: `q-${randomUUID().slice(0, 8)}`,
      text: body,
      mode: input.mode === 'steer' ? 'steer' : 'queue',
      created_at: nowIso,
      updated_at: nowIso,
    };
    items.push(entry);
    writeQueue(store, sessionId, items);
    store?.audit?.(principal, 'queue.add', sessionId, 'done', { item_id: entry.id });
    return { session_id: sessionId, item: entry, items };
  }

  if (action === 'edit') {
    const itemId = text(input.item_id, 'item_id', 64);
    const body = String(input.text ?? '').trim();
    requireThat(body.length > 0 && body.length <= MAX_PROMPT_LEN, 'invalid-input', `text must be 1..${MAX_PROMPT_LEN} characters`);
    const idx = items.findIndex(it => it.id === itemId);
    requireThat(idx >= 0, 'not-found', `queued item ${itemId} not found`);
    items[idx] = { ...items[idx], text: body, updated_at: nowIso };
    writeQueue(store, sessionId, items);
    return { session_id: sessionId, item: items[idx], items };
  }

  if (action === 'remove') {
    const itemId = text(input.item_id, 'item_id', 64);
    const next = items.filter(it => it.id !== itemId);
    writeQueue(store, sessionId, next);
    return { session_id: sessionId, removed_id: itemId, items: next };
  }

  if (action === 'move') {
    const itemId = text(input.item_id, 'item_id', 64);
    const dir = text(input.direction, 'direction', 16);
    requireThat(dir === 'up' || dir === 'down', 'invalid-input', 'direction must be up or down');
    const idx = items.findIndex(it => it.id === itemId);
    requireThat(idx >= 0, 'not-found', `queued item ${itemId} not found`);
    const targetIdx = dir === 'up' ? Math.max(0, idx - 1) : Math.min(items.length - 1, idx + 1);
    if (targetIdx !== idx) {
      const [moved] = items.splice(idx, 1);
      items.splice(targetIdx, 0, moved);
      writeQueue(store, sessionId, items);
    }
    return { session_id: sessionId, items };
  }

  if (action === 'clear') {
    writeQueue(store, sessionId, []);
    store?.audit?.(principal, 'queue.clear', sessionId, 'done', { cleared: items.length });
    return { session_id: sessionId, cleared: items.length, items: [] };
  }

  throw new StudioError('invalid-input', `unsupported queue action: ${action}`);
}
