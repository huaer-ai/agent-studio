// Authenticated owner-only real-time SSE stream (`GET /agent-studio-chat-stream?session_id=...`)
// Bridges DSH 0.4 `sessionController.follow({ assistantStream: true })` to native mobile/web clients
// with instant token-by-token text, reasoning, tool-call deltas and durable message commits.
import { normalizeHistoryRecords } from './mobile-chat-rpc.mjs';

export const CHAT_STREAM_PATH = '/agent-studio-chat-stream';
const MAX_CHAT_STREAMS = 16;
const HEARTBEAT_MS = 20_000;
const MAX_SESSION_ID_CHARS = 160;

function formatSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function getSessionController(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
}

/** Extract normalized delta(s) from a DSH 0.4 `SessionAssistantStreamFrame` chunk payload. */
export function extractStreamChunkDeltas(chunk) {
  if (!chunk || typeof chunk !== 'object') return [];
  const type = String(chunk.type ?? '');
  if ((type === 'text-delta' || type === 'text' || type === 'output_text_delta') && typeof (chunk.textDelta ?? chunk.delta ?? chunk.text) === 'string') {
    const t = chunk.textDelta ?? chunk.delta ?? chunk.text;
    return t ? [{ kind: 'text', text: t }] : [];
  }
  if ((type === 'reasoning-delta' || type === 'reasoning' || type === 'thinking-delta' || type === 'thinking') && typeof (chunk.textDelta ?? chunk.delta ?? chunk.text) === 'string') {
    const t = chunk.textDelta ?? chunk.delta ?? chunk.text;
    return t ? [{ kind: 'reasoning', text: t }] : [];
  }
  if (type === 'tool-call' || type === 'tool-call-streaming-start' || type === 'tool_use' || type === 'toolCall') {
    const toolName = String(chunk.toolName ?? chunk.name ?? '').trim();
    return toolName ? [{ kind: 'tool_call', tool_name: toolName }] : [];
  }
  if (type === 'tool-input-start' && typeof chunk.toolName === 'string' && chunk.toolName.trim()) {
    return [{ kind: 'tool_call', tool_name: chunk.toolName.trim() }];
  }
  return [];
}

function summarizeActiveAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object') return null;
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const chunk of (Array.isArray(attempt.stream) ? attempt.stream : [])) {
    for (const d of extractStreamChunkDeltas(chunk)) {
      if (d.kind === 'text') text += d.text;
      else if (d.kind === 'reasoning') reasoning += d.text;
      else if (d.kind === 'tool_call' && !toolCalls.includes(d.tool_name)) toolCalls.push(d.tool_name);
    }
  }
  return {
    attempt_id: String(attempt.attemptId ?? ''),
    text,
    reasoning,
    tool_calls: toolCalls.slice(0, 12),
  };
}

function parseSessionIdParam(reqUrl) {
  try {
    const u = new URL(String(reqUrl || ''), 'http://dsh.internal');
    const sid = (u.searchParams.get('session_id') ?? '').trim();
    if (!sid || sid.length > MAX_SESSION_ID_CHARS || /[\r\n\0]/.test(sid)) return '';
    return sid;
  } catch {
    return '';
  }
}

export function installChatStreamRoute({ webServer, admit, ctx, isTrustedOrigin = () => true, path = CHAT_STREAM_PATH, heartbeatMs = HEARTBEAT_MS } = {}) {
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const active = new Set();

  const dispose = webServer.register({
    kind: 'exact',
    path,
    auth: 'required',
    handler: async (req, res) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      if (!isTrustedOrigin(req)) {
        res.writeHead(403, { 'cache-control': 'no-store' });
        res.end('forbidden origin');
        return;
      }
      const verdict = typeof admit === 'function' ? admit(req) : { rejection: 403 };
      const rejected = !verdict || typeof verdict !== 'object' || 'rejection' in verdict
        || (verdict.peer !== undefined && verdict.peer?.principal?.kind !== 'owner');
      if (rejected) {
        const status = typeof verdict?.rejection === 'number' ? verdict.rejection : 403;
        res.writeHead(status, { 'cache-control': 'no-store' });
        res.end(status === 401 ? 'unauthorized' : 'forbidden');
        return;
      }

      const sessionId = parseSessionIdParam(req?.url);
      if (!sessionId) {
        res.writeHead(400, { 'cache-control': 'no-store' });
        res.end('session_id query parameter is required');
        return;
      }
      if (method === 'HEAD') {
        res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end();
        return;
      }
      if (active.size >= MAX_CHAT_STREAMS) {
        res.writeHead(429, { 'retry-after': '5', 'cache-control': 'no-store' });
        res.end('too many chat stream connections');
        return;
      }

      const controller = getSessionController(ctx);
      if (!controller || (typeof controller.follow !== 'function' && typeof controller.events !== 'function')) {
        res.writeHead(503, { 'cache-control': 'no-store' });
        res.end('session stream unavailable');
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();

      const ac = new AbortController();
      let closed = false;
      let hb = null;
      const peerSignal = verdict.peer?.signal;
      const write = frame => {
        if (closed || res.writableEnded || res.destroyed) return;
        try { res.write(frame); } catch { cleanup(); }
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (hb !== null) { clearInterval(hb); hb = null; }
        active.delete(cleanup);
        ac.abort();
        req?.off?.('close', cleanup);
        res?.off?.('close', cleanup);
        res?.off?.('error', cleanup);
        peerSignal?.removeEventListener?.('abort', onPeerAbort);
      };
      const onPeerAbort = () => {
        cleanup();
        if (!res.writableEnded) { try { res.end(); } catch (err) { void err; } }
      };

      if (peerSignal?.aborted) { onPeerAbort(); return; }
      active.add(cleanup);
      req?.on?.('close', cleanup);
      res?.on?.('close', cleanup);
      res?.on?.('error', cleanup);
      peerSignal?.addEventListener?.('abort', onPeerAbort, { once: true });
      if (heartbeatMs > 0) {
        hb = setInterval(() => write(': ping\n\n'), heartbeatMs);
        hb.unref?.();
      }

      try {
        if (typeof controller.follow === 'function') {
          const stream = controller.follow({
            address: { kind: 'session', sessionId },
            assistantStream: true,
            maxMessages: 40,
          }, ac.signal);
          for await (const frame of stream) {
            if (closed) break;
            if (!frame || typeof frame !== 'object') continue;
            if (frame.type === 'snapshot') {
              const messages = normalizeHistoryRecords(frame.records ?? []);
              const activeStream = summarizeActiveAttempt(frame.assistantStream?.activeAttempt);
              const running = Boolean(activeStream || frame.projections?.values?.running);
              const firstSeq = messages.find(m => Number.isInteger(m?.seq) && m.seq > 0)?.seq ?? null;
              write(formatSse('snapshot', {
                session_id: sessionId,
                cursor: Number.isInteger(frame.cursor) ? frame.cursor : 0,
                has_more: Boolean(frame.hasMore),
                ...(frame.hasMore && firstSeq ? { next_before_seq: firstSeq } : {}),
                running,
                messages,
                ...(activeStream ? { active_stream: activeStream } : {}),
              }));
            } else if (frame.type === 'assistant-stream' && frame.frame) {
              const af = frame.frame;
              if (af.type === 'start') {
                write(formatSse('delta', { kind: 'start', attempt_id: String(af.attemptId ?? ''), running: true }));
              } else if (af.type === 'chunk') {
                for (const d of extractStreamChunkDeltas(af.chunk)) {
                  write(formatSse('delta', { ...d, running: true }));
                }
              } else if (af.type === 'end') {
                write(formatSse('delta', {
                  kind: 'end',
                  attempt_id: String(af.attemptId ?? ''),
                  outcome: af.outcome?.kind ?? 'committed',
                  running: false,
                }));
              }
            } else {
              // Durable SessionEventEntry (`user/message`, `assistant/message`, `tool/result`, etc.)
              const record = frame.record && typeof frame.record === 'object' ? frame.record : frame;
              const normalized = normalizeHistoryRecords([record]);
              for (const msg of normalized) write(formatSse('message', msg));
            }
          }
        } else {
          const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 40 }, ac.signal);
          const messages = normalizeHistoryRecords(page?.records ?? []);
          const firstSeq = messages.find(m => Number.isInteger(m?.seq) && m.seq > 0)?.seq ?? null;
          write(formatSse('snapshot', {
            session_id: sessionId,
            cursor: Number.isInteger(page?.cursor) ? page.cursor : 0,
            has_more: Boolean(page?.hasMore),
            ...(page?.hasMore && firstSeq ? { next_before_seq: firstSeq } : {}),
            running: false,
            messages,
          }));
          write(formatSse('error', { code: 'stream-unsupported', message: 'live stream unsupported; fallback to polling' }));
        }
      } catch (err) {
        if (!closed && !ac.signal.aborted) {
          write(formatSse('error', { message: String(err?.message || 'stream interrupted').slice(0, 200) }));
        }
      } finally {
        cleanup();
        if (!res.writableEnded) { try { res.end(); } catch (err) { void err; } }
      }
    },
  });

  return () => {
    for (const closeFn of [...active]) closeFn();
    active.clear();
    dispose?.();
  };
}
