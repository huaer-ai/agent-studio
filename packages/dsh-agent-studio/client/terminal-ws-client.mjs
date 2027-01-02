// Full-duplex WebSocket terminal transport with automatic SSE & RPC polling fallback (UX-P1-4).
// Inlined into workspaces-tab.mjs via assets.mjs; all top-level identifiers use `tws` / `TWS_` prefix.

const TWS_WS_OPEN = 1;

function twsBuildWsUrl(termId, afterSeq) {
  const loc = globalThis.location;
  if (!loc?.host) return null;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/agent-studio-terminal/ws?term_id=${encodeURIComponent(termId)}&after_seq=${Math.max(0, Number(afterSeq) || 0)}`;
}

/**
 * Connect to an active workspace terminal over WebSocket duplex (/agent-studio-terminal/ws) first,
 * falling back seamlessly to SSE (/agent-studio-terminal/stream) and finally RPC polling (`terminal.read`).
 * Returns `{ sendInput, sendResize, sendSignal, close }`.
 */
const TWS_DEFAULT_FATAL_AUTH = Object.freeze(['http-401', 'http-403', 'unauthorized', 'forbidden', 'not-found', 'terminal-not-found']);

export function twsConnectTerminal({ termId, getAfterSeq, call, onChunks, onExit, onError, onTransport, fatalAuthCodes = TWS_DEFAULT_FATAL_AUTH }) {
  let stopped = false;
  let ws = null;
  let es = null;
  let pollTimer = null;
  let pollInFlight = false;
  let exited = false;

  const setTransport = kind => { if (!stopped) onTransport?.(kind); };

  const startPolling = () => {
    if (stopped || pollTimer || exited) return;
    setTransport('poll');
    const pollOnce = async () => {
      if (stopped || exited || pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await call('terminal.read', { term_id: termId, after_seq: getAfterSeq() });
        if (stopped) return;
        onChunks?.(res?.chunks, res?.terminal);
        if (res?.terminal?.state && res.terminal.state !== 'running') {
          exited = true;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        }
      } catch (err) {
        const code = String(err?.code ?? '');
        if (fatalAuthCodes.includes(code)) {
          stopped = true;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          onError?.(err);
        }
      } finally {
        pollInFlight = false;
      }
    };
    void pollOnce();
    pollTimer = setInterval(pollOnce, 600);
  };

  const startSse = () => {
    if (stopped || es || exited) return;
    if (typeof globalThis.EventSource !== 'function') { startPolling(); return; }
    const url = `/agent-studio-terminal/stream?term_id=${encodeURIComponent(termId)}&after_seq=${getAfterSeq()}`;
    try {
      es = new globalThis.EventSource(url);
      setTransport('sse');
      es.addEventListener('init', ev => {
        if (stopped) return;
        try {
          const p = JSON.parse(ev.data);
          onChunks?.(p.chunks, p.terminal);
          if (p.terminal?.state && p.terminal.state !== 'running') {
            exited = true;
            try { es?.close(); } catch (err) { console.debug?.('tws es close skipped:', err?.message ?? err); }
            es = null;
          }
        } catch (err) { console.debug?.('tws sse init parse skipped:', err?.message ?? err); }
      });
      es.addEventListener('chunk', ev => {
        if (stopped) return;
        try {
          const p = JSON.parse(ev.data);
          onChunks?.([{ seq: p.seq, data: p.data }], p.detected_port ? { term_id: termId, detected_port: p.detected_port } : null);
        } catch (err) { console.debug?.('tws sse chunk parse skipped:', err?.message ?? err); }
      });
      es.addEventListener('exit', ev => {
        if (stopped) return;
        exited = true;
        try { onExit?.(JSON.parse(ev.data)); } catch (err) { console.debug?.('tws sse exit parse skipped:', err?.message ?? err); }
        try { es?.close(); } catch (err) { console.debug?.('tws es close skipped:', err?.message ?? err); }
        es = null;
      });
      es.onerror = () => { if (!stopped && !exited && es?.readyState === 2) startPolling(); };
    } catch (err) {
      console.debug?.('tws sse open fallback:', err?.message ?? err);
      startPolling();
    }
  };

  const wsUrl = typeof globalThis.WebSocket === 'function' ? twsBuildWsUrl(termId, getAfterSeq()) : null;
  if (wsUrl) {
    try {
      ws = new globalThis.WebSocket(wsUrl);
      let fellBack = false;
      const fallback = () => {
        if (stopped || exited || fellBack) return;
        fellBack = true;
        const oldWs = ws;
        ws = null;
        if (oldWs) { try { oldWs.close(); } catch (err) { console.debug?.('tws ws close skipped:', err?.message ?? err); } }
        startSse();
      };
      ws.addEventListener?.('open', () => { setTransport('ws'); });
      ws.addEventListener?.('message', ev => {
        if (stopped) return;
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data ?? '')); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'init') {
          onChunks?.(msg.chunks, msg.terminal);
          if (msg.terminal?.state && msg.terminal.state !== 'running') exited = true;
        } else if (msg.type === 'chunk') {
          onChunks?.([{ seq: msg.seq, data: msg.data }], msg.detected_port ? { term_id: termId, detected_port: msg.detected_port } : null);
        } else if (msg.type === 'exit') {
          exited = true;
          onExit?.(msg.terminal ?? msg);
        } else if (msg.type === 'closed') {
          exited = true;
        } else if (msg.type === 'error' && msg.message) {
          onError?.(Object.assign(new Error(msg.message), { code: msg.code ?? 'terminal-error' }));
        }
      });
      ws.addEventListener?.('error', () => { fallback(); });
      ws.addEventListener?.('close', () => { fallback(); });
    } catch {
      ws = null;
      startSse();
    }
  } else {
    startSse();
  }

  const sendFrame = obj => {
    if (stopped || !ws || ws.readyState !== TWS_WS_OPEN) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  };

  return {
    sendInput: data => sendFrame({ type: 'input', data }),
    sendResize: (cols, rows) => sendFrame({ type: 'resize', cols, rows }),
    sendSignal: signal => sendFrame({ type: 'signal', signal }),
    close() {
      stopped = true;
      if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
      if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    },
  };
}
