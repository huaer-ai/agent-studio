// Client-side multi-tab SSE event stream coordinator for K9 `owner_events` (GET /agent-studio-events).
// Uses Web Locks API (`navigator.locks`) for single-leader mutex across tabs + BroadcastChannel fan-out
// so opening N tabs consumes only 1 HTTP/1.1 connection, never starving `/agent-studio-rpc/*`.

const ES_DEFAULT_ENDPOINT = '/agent-studio-events';
const ES_DEFAULT_CHANNEL = 'agent-studio-events-v1';
const ES_DEFAULT_LOCK = 'agent-studio-events-leader-v1';
const ES_DEFAULT_BACKOFF_MIN_MS = 1000;
const ES_DEFAULT_BACKOFF_MAX_MS = 15000;

function esSafeJsonParse(raw) {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function esSafeTabId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch { /* ignore */ }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Pure helper tracking which pending approvals have already triggered a desktop notification
 * so page loads never spam historical approvals and repeated snapshots never duplicate alerts.
 */
export function createApprovalNotifier({ NotificationImpl = globalThis.Notification, onSelect } = {}) {
  const seen = new Set();
  let seeded = false;
  return {
    reset() {
      seen.clear();
      seeded = false;
    },
    seed(approvals = []) {
      seen.clear();
      for (const item of approvals ?? []) {
        if (item?.run_id && item?.approval_id) seen.add(`${item.run_id}:${item.approval_id}`);
      }
      seeded = true;
    },
    notify(approvals = [], { enabled = false, formatTitle, formatBody } = {}) {
      if (!seeded) {
        this.seed(approvals);
        return 0;
      }
      let fired = 0;
      const activeKeys = new Set();
      for (const item of approvals ?? []) {
        if (!item?.run_id || !item?.approval_id) continue;
        const key = `${item.run_id}:${item.approval_id}`;
        activeKeys.add(key);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!enabled || typeof NotificationImpl !== 'function' || NotificationImpl.permission !== 'granted') continue;
        try {
          const title = typeof formatTitle === 'function' ? formatTitle(item) : 'Agent Studio · Approval required';
          const body = typeof formatBody === 'function' ? formatBody(item) : `${item.backend || 'agent'} · ${item.workspace_name || item.environment_id}`;
          const n = new NotificationImpl(title, { body, tag: `agent-studio-approval:${key}` });
          if (n && typeof onSelect === 'function') {
            n.onclick = () => {
              try { globalThis.focus?.(); } catch { /* ignore */ }
              onSelect(item);
            };
          }
          fired += 1;
        } catch { /* ignore Notification constructor failures */ }
      }
      // Keep seen bounded to currently active approvals plus a small tail so resolved approvals can re-alert if needed.
      if (seen.size > 256) {
        for (const k of [...seen]) {
          if (!activeKeys.has(k) && seen.size > 128) seen.delete(k);
        }
      }
      return fired;
    },
  };
}

/**
 * Create a singleton-per-tab controller for `/agent-studio-events`:
 * - Elects a single leader across same-origin tabs via `navigator.locks` (zero dual-leader race).
 * - Leader holds the sole `EventSource` and fans out `snapshot`, `change`, `resync`, `status`, and `auth_revoked`
 *   messages to sibling tabs over `BroadcastChannel`.
 * - On `EventSource` error, probes `HEAD /agent-studio-events`:
 *   - 401/403 -> fail-closed: stop all retries, clear cached summary/approvals, broadcast `auth_revoked` to all tabs.
 *   - Other -> enter `degraded` fallback mode and reconnect with exponential backoff carrying `?last_event_id=`.
 */
export function createEventStreamController({
  endpoint = ES_DEFAULT_ENDPOINT,
  channelName = ES_DEFAULT_CHANNEL,
  lockName = ES_DEFAULT_LOCK,
  EventSourceImpl = globalThis.EventSource,
  fetchImpl = globalThis.fetch,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
  locks = globalThis.navigator?.locks,
  documentObj = globalThis.document,
  backoffMinMs = ES_DEFAULT_BACKOFF_MIN_MS,
  backoffMaxMs = ES_DEFAULT_BACKOFF_MAX_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  now = () => Date.now(),
  onState,
  onChange,
  onResync,
  onAuthRevoked,
} = {}) {
  const tabId = esSafeTabId();
  let started = false;
  let stopped = false;
  let unauthorized = false;
  let isLeader = false;
  let es = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let probing = false;
  let sourceGen = 0;
  let channel = null;
  let lockAbort = null;
  let releaseLock = null;
  let visibilityHandler = null;

  let state = {
    mode: 'idle',
    cursor: 0,
    summary: null,
    pendingApprovals: [],
    activeRuns: [],
    resyncSeq: 0,
    lastEventAt: 0,
    lastTopic: null,
    topicAt: {},
    isLeader: false,
  };

  function emitState(patch) {
    state = { ...state, ...patch, isLeader };
    try { onState?.(state); } catch { /* ignore subscriber error */ }
  }

  function postMessage(msg) {
    if (!channel) return;
    try { channel.postMessage({ ...msg, from: tabId }); } catch { /* ignore */ }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) { clearTimer(reconnectTimer); reconnectTimer = null; }
  }

  function closeSource() {
    sourceGen += 1;
    if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
  }

  function applyAuthRevoked(status, broadcast) {
    if (unauthorized) return;
    unauthorized = true;
    clearReconnectTimer();
    closeSource();
    if (broadcast) postMessage({ type: 'auth_revoked', status });
    if (lockAbort) {
      try { lockAbort.abort(); } catch { /* ignore */ }
      lockAbort = null;
    }
    if (releaseLock) {
      const done = releaseLock;
      releaseLock = null;
      isLeader = false;
      done();
    } else {
      isLeader = false;
    }
    emitState({
      mode: 'unauthorized',
      cursor: 0,
      summary: null,
      pendingApprovals: [],
      activeRuns: [],
      lastEventAt: now(),
    });
    try { onAuthRevoked?.(status); } catch { /* ignore */ }
  }

  function applySnapshot(payload, fromLeader) {
    if (stopped || unauthorized || !payload || typeof payload !== 'object') return;
    const cursor = typeof payload.cursor === 'number' && payload.cursor >= 0 ? payload.cursor : state.cursor;
    reconnectAttempt = 0;
    emitState({
      mode: 'live',
      cursor,
      summary: payload.summary ?? null,
      pendingApprovals: Array.isArray(payload.pending_approvals) ? payload.pending_approvals : [],
      activeRuns: Array.isArray(payload.active_runs) ? payload.active_runs : [],
      lastEventAt: now(),
    });
    if (fromLeader) postMessage({ type: 'snapshot', payload });
  }

  function applyChange(payload, fromLeader) {
    if (stopped || unauthorized || !payload || typeof payload !== 'object') return;
    const eventId = typeof payload.event_id === 'number' ? payload.event_id : 0;
    if (eventId > 0 && eventId <= state.cursor) return;
    reconnectAttempt = 0;
    const ts = now();
    const topic = typeof payload.topic === 'string' && payload.topic ? payload.topic : null;
    emitState({
      mode: 'live',
      cursor: eventId > state.cursor ? eventId : state.cursor,
      summary: payload.summary ?? state.summary,
      pendingApprovals: Array.isArray(payload.pending_approvals) ? payload.pending_approvals : state.pendingApprovals,
      activeRuns: Array.isArray(payload.active_runs) ? payload.active_runs : state.activeRuns,
      lastEventAt: ts,
      lastTopic: topic,
      topicAt: topic ? { ...(state.topicAt ?? {}), [topic]: ts } : (state.topicAt ?? {}),
    });
    try { onChange?.(payload, state); } catch { /* ignore */ }
    if (fromLeader) postMessage({ type: 'change', payload });
  }

  function applyResync(payload, fromLeader) {
    if (stopped || unauthorized) return;
    const cursor = typeof payload?.cursor === 'number' && payload.cursor >= 0 ? payload.cursor : 0;
    emitState({
      cursor,
      resyncSeq: state.resyncSeq + 1,
      lastEventAt: now(),
    });
    try { onResync?.(payload ?? {}, state); } catch { /* ignore */ }
    if (fromLeader) postMessage({ type: 'resync', payload: payload ?? {} });
  }

  function scheduleReconnect() {
    if (stopped || unauthorized || !isLeader) return;
    clearReconnectTimer();
    const delay = Math.min(backoffMaxMs, backoffMinMs * (2 ** Math.min(reconnectAttempt, 6)));
    reconnectAttempt += 1;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (!stopped && !unauthorized && isLeader) openSource();
    }, delay);
  }

  async function handleSourceError() {
    if (stopped || unauthorized || !isLeader) return;
    closeSource();
    const gen = sourceGen;
    if (probing) return;
    probing = true;
    let authStatus = null;
    try {
      if (typeof fetchImpl === 'function') {
        const res = await fetchImpl(endpoint, { method: 'HEAD', credentials: 'same-origin' });
        if (res && (res.status === 401 || res.status === 403)) authStatus = res.status;
      }
    } catch {
      authStatus = null;
    } finally {
      probing = false;
    }
    if (stopped || unauthorized || gen !== sourceGen || !isLeader || es !== null) return;
    if (authStatus !== null) {
      applyAuthRevoked(authStatus, true);
      return;
    }
    emitState({ mode: 'degraded' });
    postMessage({ type: 'status', mode: 'degraded' });
    scheduleReconnect();
  }

  function openSource() {
    if (stopped || unauthorized || !isLeader) return;
    closeSource();
    if (typeof EventSourceImpl !== 'function') {
      emitState({ mode: 'degraded' });
      postMessage({ type: 'status', mode: 'degraded' });
      return;
    }
    const url = state.cursor > 0
      ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}last_event_id=${encodeURIComponent(String(state.cursor))}`
      : endpoint;
    const source = new EventSourceImpl(url);
    es = source;
    const onSnap = ev => {
      if (es !== source) return;
      const data = esSafeJsonParse(ev?.data);
      if (data) applySnapshot(data, true);
    };
    const onChg = ev => {
      if (es !== source) return;
      const data = esSafeJsonParse(ev?.data);
      if (data) applyChange(data, true);
    };
    const onRes = ev => {
      if (es !== source) return;
      const data = esSafeJsonParse(ev?.data);
      applyResync(data ?? {}, true);
    };
    const onErr = () => {
      if (es !== source) return;
      void handleSourceError();
    };
    source.addEventListener('snapshot', onSnap);
    source.addEventListener('change', onChg);
    source.addEventListener('resync_required', onRes);
    source.onerror = onErr;
  }

  function handleBroadcast(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || msg.from === tabId || stopped) return;
    if (msg.type === 'auth_revoked') {
      applyAuthRevoked(msg.status ?? 401, false);
      return;
    }
    if (unauthorized) return;
    if (msg.type === 'hello') {
      if (isLeader && state.mode !== 'idle') {
        postMessage({
          type: 'sync_state',
          mode: state.mode,
          cursor: state.cursor,
          summary: state.summary,
          pendingApprovals: state.pendingApprovals,
          activeRuns: state.activeRuns,
        });
      }
      return;
    }
    if (msg.type === 'sync_state' && !isLeader) {
      if (msg.mode === 'unauthorized') {
        applyAuthRevoked(401, false);
        return;
      }
      emitState({
        mode: msg.mode ?? state.mode,
        cursor: typeof msg.cursor === 'number' ? Math.max(state.cursor, msg.cursor) : state.cursor,
        summary: msg.summary ?? state.summary,
        pendingApprovals: Array.isArray(msg.pendingApprovals) ? msg.pendingApprovals : state.pendingApprovals,
        activeRuns: Array.isArray(msg.activeRuns) ? msg.activeRuns : state.activeRuns,
        lastEventAt: now(),
      });
      return;
    }
    if (msg.type === 'snapshot' && !isLeader) {
      applySnapshot(msg.payload, false);
      return;
    }
    if (msg.type === 'change' && !isLeader) {
      applyChange(msg.payload, false);
      return;
    }
    if (msg.type === 'resync' && !isLeader) {
      applyResync(msg.payload, false);
      return;
    }
    if (msg.type === 'status' && !isLeader && msg.mode) {
      emitState({ mode: msg.mode });
    }
  }

  function startWithWebLocks() {
    lockAbort = typeof AbortController === 'function' ? new AbortController() : null;
    const opts = lockAbort ? { signal: lockAbort.signal } : {};
    try {
      const req = locks.request(lockName, opts, () => {
        if (stopped || unauthorized) return;
        isLeader = true;
        emitState({ mode: state.mode === 'idle' ? 'connecting' : state.mode });
        openSource();
        return new Promise(resolve => {
          releaseLock = resolve;
        });
      });
      req?.catch?.(err => {
        if (stopped || unauthorized || err?.name === 'AbortError') return;
        // Fallback if Web Locks unexpectedly rejects (e.g. opaque origin).
        startVisibilityFallback();
      });
    } catch {
      startVisibilityFallback();
    }
  }

  function startVisibilityFallback() {
    if (stopped || unauthorized) return;
    const syncVisibility = () => {
      if (stopped || unauthorized) return;
      if (documentObj?.hidden) {
        isLeader = false;
        clearReconnectTimer();
        closeSource();
        emitState({ mode: 'degraded' });
      } else if (!isLeader) {
        isLeader = true;
        emitState({ mode: state.mode === 'idle' || state.mode === 'degraded' ? 'connecting' : state.mode });
        openSource();
      }
    };
    visibilityHandler = syncVisibility;
    documentObj?.addEventListener?.('visibilitychange', syncVisibility);
    syncVisibility();
  }

  return {
    getState() { return state; },
    start() {
      if (started || stopped) return;
      started = true;
      emitState({ mode: 'connecting' });
      if (typeof BroadcastChannelImpl === 'function') {
        try {
          channel = new BroadcastChannelImpl(channelName);
          channel.onmessage = handleBroadcast;
          postMessage({ type: 'hello' });
        } catch {
          channel = null;
        }
      }
      if (typeof locks?.request === 'function') startWithWebLocks();
      else startVisibilityFallback();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearReconnectTimer();
      closeSource();
      if (visibilityHandler) {
        documentObj?.removeEventListener?.('visibilitychange', visibilityHandler);
        visibilityHandler = null;
      }
      if (lockAbort) {
        try { lockAbort.abort(); } catch { /* ignore */ }
        lockAbort = null;
      }
      if (releaseLock) {
        const done = releaseLock;
        releaseLock = null;
        done();
      }
      isLeader = false;
      if (channel) {
        try { channel.close(); } catch { /* ignore */ }
        channel = null;
      }
    },
  };
}
