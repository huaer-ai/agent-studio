// K9 HTTP contract `owner_events`: versioned read-only SSE stream (`GET /agent-studio-events`)
// for central Web panel real-time updates, bounded replay, overflow resync_required, and I5 owner auth.
export { buildStudioEventSnapshot, createAutopilotRuntime, createNotifyRuntime, createPrReactions, createPreviewRuntime, createRunLineage, MUTATING_RPC_TOPIC, publishMutatingRpcEvent, wireOwnerEvents } from './owner-events-wire.mjs';
import { installTerminalStreamRoute, sharedTerminalManager } from './workspace-terminal.mjs';
import { installTerminalWsRoute } from './terminal-ws.mjs';
import { installChatStreamRoute } from './mobile-chat-stream.mjs';
import { installMobileApkRoutes } from './mobile-apk-route.mjs';

export const EVENT_SCHEMA_VERSION = 1;
export const OWNER_EVENTS_PATH = '/agent-studio-events';
export const DEFAULT_MAX_BUFFER_SIZE = 512;
export const DEFAULT_HEARTBEAT_MS = 25_000;
export const DEFAULT_MAX_CLIENTS = 32;

// High-signal AgentRun event kinds that affect fleet attention state (never flood SSE with stdout/delta chunks).
export const HIGH_SIGNAL_RUN_EVENTS = Object.freeze(new Set([
  'started',
  'approval_request',
  'approval_resolved',
  'model_switched',
  'exited',
  'error',
]));

const LIVE_STEP_EVENTS = new Set(['tool_call', 'tool_start', 'step']);

/** Multi-approval per-run tracker (Map<runId, Set<approvalId>>, DistSys-P1-9). */
export function createPendingApprovalTracker() {
  const byRun = new Map();
  return {
    add(runId, approvalId) {
      if (!runId || !approvalId) return;
      let set = byRun.get(runId);
      if (!set) { set = new Set(); byRun.set(runId, set); }
      set.add(String(approvalId));
    },
    remove(runId, approvalId) {
      if (!runId || !approvalId) return;
      const set = byRun.get(runId);
      if (!set) return;
      set.delete(String(approvalId));
      if (set.size === 0) byRun.delete(runId);
    },
    drain(runId) {
      const set = byRun.get(runId);
      if (!set) return [];
      byRun.delete(runId);
      return [...set];
    },
    clear() { byRun.clear(); },
    sizeOf(runId) { return byRun.get(runId)?.size ?? 0; },
  };
}

/** LRU/timestamp-bounded step/tool_call rate limiter for SSE owner events (DistSys-P0-10). */
export function createStepEventGate({ minIntervalMs = 1000, maxEntries = 512, maxAgeMs = 60_000, nowFn = () => Date.now() } = {}) {
  const lastPub = new Map();
  return {
    classify(kind, runId) {
      if (HIGH_SIGNAL_RUN_EVENTS.has(kind)) {
        if (kind === 'exited' && runId) lastPub.delete(runId);
        return 'immediate';
      }
      if (!LIVE_STEP_EVENTS.has(kind) || !runId) return false;
      const ts = nowFn();
      const prev = lastPub.get(runId);
      if (prev !== undefined && ts - prev < minIntervalMs) return false;
      if (prev !== undefined) lastPub.delete(runId);
      lastPub.set(runId, ts);
      if (lastPub.size > maxEntries) {
        const target = Math.max(1, maxEntries - 32);
        for (const [k, seenAt] of lastPub) {
          if (ts - seenAt > maxAgeMs || lastPub.size > target) lastPub.delete(k);
          else break;
        }
      }
      return 'coalesce';
    },
    get size() { return lastPub.size; },
  };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

function parseAuthority(authority, scheme) {
  if (typeof authority !== 'string' || !authority.trim()) return undefined;
  try {
    return new URL(`${scheme}//${authority.trim()}`);
  } catch {
    return undefined;
  }
}

/**
 * Enforce browser source trust for the SSE endpoint:
 * - Reject explicit cross-site and sibling same-site Fetch Metadata (`Sec-Fetch-Site: cross-site | same-site`).
 * - Whenever `Origin` is present, require `http:`/`https:` scheme matching `Host` authority.
 */
export function isTrustedEventOrigin(req) {
  const headers = req?.headers ?? {};
  const fetchSite = headerValue(headers, 'sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return false;
  const origin = headerValue(headers, 'origin')?.trim();
  if (!origin) return true;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const scheme = originUrl.protocol === 'https:' ? 'https:' : originUrl.protocol === 'http:' ? 'http:' : undefined;
  if (!scheme) return false;
  const host = headerValue(headers, 'host');
  const hostUrl = parseAuthority(host, scheme);
  return hostUrl !== undefined && originUrl.host === hostUrl.host;
}

export function parseLastEventId(req) {
  const hdr = headerValue(req?.headers, 'last-event-id');
  let raw = hdr;
  if (raw === undefined && typeof req?.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://dsh.internal');
      const q = parsed.searchParams.get('last_event_id');
      if (q !== null) raw = q;
    } catch {
      raw = undefined;
    }
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{1,16}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function formatSseFrame(eventName, payload, id) {
  const lines = [];
  if (id !== undefined && id !== null) lines.push(`id: ${id}`);
  if (eventName) lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(payload)}`);
  return `${lines.join('\n')}\n\n`;
}

function sanitizeDetail(topic, detail) {
  if (!detail || typeof detail !== 'object') return undefined;
  const allow = topic === 'run'
    ? ['run_id', 'environment_id', 'session_id', 'backend', 'model', 'state', 'pending_approval_id', 'last_seq', 'exit_code', 'start_uncertain']
    : topic === 'workspace'
      ? ['workspace_id', 'host_id', 'state', 'code']
      : topic === 'host'
        ? ['host_id', 'generation', 'code']
        : topic === 'profile'
          ? ['profile_id', 'host_id']
          : topic === 'assistant'
            ? ['triage_id', 'checkpoint_id', 'task_id', 'session_id', 'agent_preset', 'status', 'priority', 'source_kind', 'state', 'project_id', 'environment_id', 'workflow_run_id', 'suppress_alert']
            : topic === 'workflow'
              ? ['workflow_run_id', 'status', 'stage_id', 'checkpoint_id', 'project_id', 'environment_id', 'error_code']
              : null;
  if (!allow) return undefined;
  const out = {};
  for (const key of allow) if (detail[key] !== undefined) out[key] = detail[key];
  return Object.keys(out).length ? out : undefined;
}

export class OwnerEventHub {
  constructor({
    buildSnapshot = () => ({ summary: {}, pending_approvals: [] }),
    maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    maxClients = DEFAULT_MAX_CLIENTS,
    clock = () => new Date().toISOString(),
  } = {}) {
    this.buildSnapshot = buildSnapshot;
    this.maxBufferSize = Math.max(1, Number.isInteger(maxBufferSize) ? maxBufferSize : DEFAULT_MAX_BUFFER_SIZE);
    this.heartbeatMs = Number.isFinite(heartbeatMs) && heartbeatMs >= 0 ? heartbeatMs : DEFAULT_HEARTBEAT_MS;
    this.maxClients = Math.max(1, Number.isInteger(maxClients) ? maxClients : DEFAULT_MAX_CLIENTS);
    this.clock = clock;
    this.cursor = 0;
    this.buffer = [];
    this.clients = new Set();
    this.disposed = false;
    this._coalesceTimer = null;
    this._coalescedPayload = null;
    this._lastPublishMs = 0;
  }

  get clientCount() {
    return this.clients.size;
  }

  snapshotPayload() {
    const snap = this.buildSnapshot();
    return {
      schema_version: EVENT_SCHEMA_VERSION,
      type: 'snapshot',
      cursor: this.cursor,
      ts: this.clock(),
      summary: snap.summary,
      pending_approvals: snap.pending_approvals,
      active_runs: Array.isArray(snap.active_runs) ? snap.active_runs : [],
      active_missions: Array.isArray(snap.active_missions) ? snap.active_missions : [],
    };
  }

  replayPlan(lastEventId) {
    if (lastEventId === null || lastEventId === 0) return { mode: 'snapshot' };
    if (lastEventId > this.cursor) {
      return { mode: 'resync', reason: 'cursor_reset', requested_id: lastEventId, cursor: this.cursor };
    }
    if (lastEventId === this.cursor) return { mode: 'caught_up', events: [] };
    if (this.buffer.length === 0 || lastEventId < this.buffer[0].event_id - 1) {
      return { mode: 'resync', reason: 'buffer_overflow', requested_id: lastEventId, cursor: this.cursor };
    }
    return { mode: 'replay', events: this.buffer.filter(ev => ev.event_id > lastEventId) };
  }

  publish({ topic, action, resource_id = null, detail } = {}) {
    if (this.disposed) return null;
    if (this._coalesceTimer) {
      clearTimeout(this._coalesceTimer);
      this._coalesceTimer = null;
      this._coalescedPayload = null;
    }
    let snap;
    try {
      snap = this.buildSnapshot();
    } catch (err) {
      console.warn('owner_events snapshot failed during publish:', err?.message ?? err);
      return null;
    }
    this.cursor += 1;
    const cleanDetail = sanitizeDetail(topic, detail);
    const event = {
      schema_version: EVENT_SCHEMA_VERSION,
      type: 'change',
      event_id: this.cursor,
      ts: this.clock(),
      topic: String(topic ?? 'system'),
      action: String(action ?? 'updated'),
      resource_id: resource_id === null || resource_id === undefined ? null : String(resource_id),
      summary: snap.summary,
      pending_approvals: snap.pending_approvals,
      active_runs: Array.isArray(snap.active_runs) ? snap.active_runs : [],
      active_missions: Array.isArray(snap.active_missions) ? snap.active_missions : [],
      ...(cleanDetail ? { detail: cleanDetail } : {}),
    };
    this.buffer.push(event);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }
    this._lastPublishMs = Date.now();
    const frame = formatSseFrame('change', event, event.event_id);
    for (const client of [...this.clients]) client.write(frame);
    return event;
  }

  /** Leading + trailing coalesce for bursty low-priority change events (e.g. step/tool_call updates, DistSys-P0-10). */
  publishCoalesced(payload, delayMs = 150) {
    if (this.disposed) return;
    const wait = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 150;
    const elapsed = Date.now() - this._lastPublishMs;
    if (!this._coalesceTimer && elapsed >= wait) {
      this.publish(payload);
      return;
    }
    this._coalescedPayload = payload;
    if (this._coalesceTimer) return;
    const remaining = Math.max(1, wait - Math.max(0, elapsed));
    this._coalesceTimer = setTimeout(() => {
      const next = this._coalescedPayload;
      this._coalesceTimer = null;
      this._coalescedPayload = null;
      if (!this.disposed && next) this.publish(next);
    }, remaining);
    this._coalesceTimer.unref?.();
  }

  handleRequest(req, res, { admit } = {}) {
    if (this.disposed) { res.writeHead(503, { 'cache-control': 'no-store' }); res.end('service unavailable'); return; }
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }); res.end('method not allowed'); return;
    }
    if (!isTrustedEventOrigin(req)) { res.writeHead(403, { 'cache-control': 'no-store' }); res.end('forbidden'); return; }
    const verdict = typeof admit === 'function' ? admit(req) : { rejection: 403 };
    const rejected = !verdict || typeof verdict !== 'object' || 'rejection' in verdict
      || (verdict.peer !== undefined && verdict.peer?.principal?.kind !== 'owner');
    if (rejected) {
      const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
      res.writeHead(status, { 'cache-control': 'no-store' });
      res.end(status === 401 ? 'unauthorized' : status === 503 ? 'authentication unavailable' : 'forbidden');
      return;
    }
    if (method === 'HEAD') {
      res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(); return;
    }
    if (this.clients.size >= this.maxClients) {
      res.writeHead(429, { 'retry-after': '5', 'cache-control': 'no-store' }); res.end('too many event stream connections'); return;
    }

    const plan = this.replayPlan(parseLastEventId(req));
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    res.flushHeaders?.();

    let closed = false;
    let heartbeat = null;
    const peerSignal = verdict.peer?.signal;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) { clearInterval(heartbeat); heartbeat = null; }
      this.clients.delete(client);
      req?.off?.('close', cleanup); res?.off?.('close', cleanup); res?.off?.('error', cleanup);
      peerSignal?.removeEventListener?.('abort', onPeerAbort);
    };
    const onPeerAbort = () => {
      cleanup();
      if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
    };
    const client = {
      write(chunk) {
        if (closed || res.writableEnded || res.destroyed) { cleanup(); return; }
        try { res.write(chunk); } catch { cleanup(); }
      },
      close() {
        cleanup();
        if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
      },
    };
    if (peerSignal?.aborted) { onPeerAbort(); return; }
    this.clients.add(client);
    req?.on?.('close', cleanup); res?.on?.('close', cleanup); res?.on?.('error', cleanup);
    peerSignal?.addEventListener?.('abort', onPeerAbort, { once: true });

    try {
      if (plan.mode === 'resync') {
        client.write(formatSseFrame('resync_required', {
          schema_version: EVENT_SCHEMA_VERSION, type: 'resync_required',
          reason: plan.reason, requested_id: plan.requested_id, cursor: plan.cursor, ts: this.clock(),
        }));
        const snap = this.snapshotPayload();
        client.write(formatSseFrame('snapshot', snap, snap.cursor));
      } else if (plan.mode === 'replay') {
        for (const ev of plan.events) client.write(formatSseFrame('change', ev, ev.event_id));
      } else {
        const snap = this.snapshotPayload();
        client.write(formatSseFrame('snapshot', snap, snap.cursor));
      }
    } catch (err) {
      client.close();
      throw err;
    }

    if (!closed && this.heartbeatMs > 0) {
      heartbeat = setInterval(() => { client.write(': ping\n\n'); }, this.heartbeatMs);
      heartbeat.unref?.();
    }
  }

  dispose() {
    this.disposed = true;
    if (this._coalesceTimer) {
      clearTimeout(this._coalesceTimer);
      this._coalesceTimer = null;
      this._coalescedPayload = null;
    }
    for (const client of [...this.clients]) client.close();
    this.clients.clear();
  }
}

export function installOwnerEvents({ webServer, admit, hub, ctx, root = '', path = OWNER_EVENTS_PATH }) {
  const disposeRoute = webServer.register({
    kind: 'exact',
    path,
    auth: 'required',
    handler: (req, res) => hub.handleRequest(req, res, { admit }),
  });
  const disposeTerminal = installTerminalStreamRoute({ webServer, admit });
  const disposeTerminalWs = installTerminalWsRoute({ webServer, admit });
  const disposeChatStream = ctx ? installChatStreamRoute({ webServer, admit, ctx, isTrustedOrigin: isTrustedEventOrigin }) : null;
  const disposeMobileApk = installMobileApkRoutes({ webServer, admit, root });
  return () => { disposeMobileApk?.(); disposeChatStream?.(); disposeTerminalWs?.(); disposeTerminal?.(); sharedTerminalManager.dispose(); disposeRoute?.(); hub.dispose(); };
}
