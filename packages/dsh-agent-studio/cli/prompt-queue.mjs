// v2.3 Structured In-Session Prompt Queue Persistence (P2-6A):
// Lets operators stage, edit, reorder, cancel, and promote-to-steer follow-up prompts per session
// cleanly across reloads without interrupting active turns.
import { randomUUID } from 'node:crypto';
import { StudioError, requireThat, text } from '../store.mjs';

const QUEUE_KV_PREFIX = 'session_prompt_queue:';
const MAX_QUEUE_ITEMS = 30;
const MAX_PROMPT_LEN = 8000;
const VALID_ACTIONS = new Set(['add', 'prepend', 'edit', 'remove', 'move', 'clear', 'pop_next']);

function legacyQueueKey(sessionId) {
  return `${QUEUE_KV_PREFIX}${sessionId}`;
}

function queueKey(principal, sessionId) {
  const scope = typeof principal === 'string' && principal.trim() ? principal.trim() : 'owner';
  return `${QUEUE_KV_PREFIX}${scope}:${sessionId}`;
}

function isDefaultOwner(store, principal) {
  const def = store?.principal ?? 'owner';
  return !principal || principal === def;
}

function readQueue(store, principal, sessionId) {
  if (!store?.db || !sessionId) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(queueKey(principal, sessionId))
      ?? (isDefaultOwner(store, principal) ? store.db.prepare('SELECT value FROM deployment WHERE key=?').get(legacyQueueKey(sessionId)) : null);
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

function writeQueue(store, principal, sessionId, items) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'SQLite store is not mounted');
  const key = queueKey(principal, sessionId);
  const legacyKey = legacyQueueKey(sessionId);
  const cleanLegacy = isDefaultOwner(store, principal);
  if (items.length === 0) {
    if (cleanLegacy) store.db.prepare('DELETE FROM deployment WHERE key=? OR key=?').run(key, legacyKey);
    else store.db.prepare('DELETE FROM deployment WHERE key=?').run(key);
    return;
  }
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(items));
  if (cleanLegacy) store.db.prepare('DELETE FROM deployment WHERE key=?').run(legacyKey);
}

export function listSessionPromptQueue(principal, input, { store }) {
  const sessionId = text(input.session_id, 'session_id', 160);
  const items = readQueue(store, principal, sessionId);
  return { session_id: sessionId, items };
}

export function mutateSessionPromptQueue(principal, input, { store }) {
  const sessionId = text(input.session_id, 'session_id', 160);
  const action = text(input.action, 'action', 24);
  requireThat(VALID_ACTIONS.has(action), 'invalid-input', 'action must be add, prepend, edit, remove, move, clear, or pop_next');
  const runAtomic = fn => (typeof store?.transaction === 'function' ? store.transaction(fn) : fn());
  const nowIso = new Date().toISOString();

  if (action === 'pop_next') {
    const expectedId = input.item_id !== undefined ? text(input.item_id, 'item_id', 64) : null;
    return runAtomic(() => {
      const items = readQueue(store, principal, sessionId);
      if (items.length === 0) return { session_id: sessionId, popped: null, op_id: null, items: [] };
      const idx = expectedId ? items.findIndex(it => it.id === expectedId) : 0;
      if (idx < 0) return { session_id: sessionId, popped: null, op_id: null, items };
      const [popped] = items.splice(idx, 1);
      writeQueue(store, principal, sessionId, items);
      const opId = `queue-pop-${popped.id}-${randomUUID().slice(0, 8)}`;
      store?.audit?.(principal, 'queue.pop_next', sessionId, 'done', { item_id: popped.id, mode: popped.mode ?? 'queue', op_id: opId });
      return { session_id: sessionId, popped, op_id: opId, items };
    });
  }

  return runAtomic(() => {
    const items = readQueue(store, principal, sessionId);

    if (action === 'add' || action === 'prepend') {
      const body = String(input.text ?? '').trim();
      requireThat(body.length > 0 && body.length <= MAX_PROMPT_LEN, 'invalid-input', `text must be 1..${MAX_PROMPT_LEN} characters`);
      const maxCap = action === 'prepend' ? MAX_QUEUE_ITEMS + 1 : MAX_QUEUE_ITEMS;
      requireThat(items.length < maxCap, 'queue-limit-reached', `maximum ${MAX_QUEUE_ITEMS} queued prompts per session`);
      const preservedId = action === 'prepend' && input.item_id !== undefined ? text(input.item_id, 'item_id', 64) : null;
      const entry = {
        id: preservedId && !items.some(it => it.id === preservedId) ? preservedId : `q-${randomUUID().slice(0, 8)}`,
        text: body,
        mode: input.mode === 'steer' ? 'steer' : 'queue',
        created_at: nowIso,
        updated_at: nowIso,
      };
      if (action === 'prepend') items.unshift(entry);
      else items.push(entry);
      writeQueue(store, principal, sessionId, items);
      store?.audit?.(principal, `queue.${action}`, sessionId, 'done', { item_id: entry.id });
      return { session_id: sessionId, item: entry, items };
    }

    if (action === 'edit') {
      const itemId = text(input.item_id, 'item_id', 64);
      const body = String(input.text ?? '').trim();
      requireThat(body.length > 0 && body.length <= MAX_PROMPT_LEN, 'invalid-input', `text must be 1..${MAX_PROMPT_LEN} characters`);
      const idx = items.findIndex(it => it.id === itemId);
      requireThat(idx >= 0, 'not-found', `queued item ${itemId} not found`);
      const mode = input.mode === 'steer' ? 'steer' : (input.mode === 'queue' ? 'queue' : (items[idx].mode ?? 'queue'));
      items[idx] = { ...items[idx], text: body, mode, updated_at: nowIso };
      writeQueue(store, principal, sessionId, items);
      return { session_id: sessionId, item: items[idx], items };
    }

    if (action === 'remove') {
      const itemId = text(input.item_id, 'item_id', 64);
      const next = items.filter(it => it.id !== itemId);
      writeQueue(store, principal, sessionId, next);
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
        writeQueue(store, principal, sessionId, items);
      }
      return { session_id: sessionId, items };
    }

    if (action === 'clear') {
      writeQueue(store, principal, sessionId, []);
      store?.audit?.(principal, 'queue.clear', sessionId, 'done', { cleared: items.length });
      return { session_id: sessionId, cleared: items.length, items: [] };
    }

    throw new StudioError('invalid-input', `unsupported queue action: ${action}`);
  });
}
