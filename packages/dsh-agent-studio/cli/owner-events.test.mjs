// Tests for K9 HTTP contract `owner_events` (GET /agent-studio-events):
// auth (I5), Origin/Sec-Fetch-Site fence, snapshot + replay + buffer-overflow resync_required,
// payload sanitization, peer revocation, maxClients, and real dsh WebServer non-buffered/non-gzip streaming.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  EVENT_SCHEMA_VERSION,
  OWNER_EVENTS_PATH,
  OwnerEventHub,
  buildStudioEventSnapshot,
  installOwnerEvents,
  isTrustedEventOrigin,
  parseLastEventId,
} from './owner-events.mjs';

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    const frame = {};
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id:')) frame.id = line.slice(3).trim();
      else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
    }
    frames.push(frame);
  }
  return frames;
}

function makeFakeReqRes({ method = 'GET', url = OWNER_EVENTS_PATH, headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3081', ...headers };
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.chunks = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.flushed = false;
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
  };
  res.flushHeaders = () => { res.flushed = true; };
  res.write = chunk => { res.chunks.push(String(chunk)); return true; };
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(String(chunk));
    res.writableEnded = true;
    res.emit('finish');
    res.emit('close');
  };
  return { req, res };
}

describe('owner_events: Origin & Last-Event-ID parsing', () => {
  it('enforces same-authority Origin and rejects cross-site Fetch Metadata', () => {
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081' } }), true);
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081', origin: 'http://127.0.0.1:3081' } }), true);
    assert.equal(isTrustedEventOrigin({ headers: { host: 'studio.example.com', origin: 'https://studio.example.com:443' } }), true);
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081', origin: 'http://evil.example.com' } }), false);
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081', origin: 'http://127.0.0.1:9999' } }), false);
    assert.equal(isTrustedEventOrigin({ headers: { host: 'studio.example.com', 'sec-fetch-site': 'same-site' } }), false);
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081', origin: 'null' } }), false);
    assert.equal(isTrustedEventOrigin({ headers: { host: '127.0.0.1:3081', 'sec-fetch-site': 'cross-site' } }), false);
  });

  it('parses Last-Event-ID header and query parameter strictly', () => {
    assert.equal(parseLastEventId({ headers: { 'last-event-id': '42' }, url: '/agent-studio-events' }), 42);
    assert.equal(parseLastEventId({ headers: {}, url: '/agent-studio-events?last_event_id=7' }), 7);
    assert.equal(parseLastEventId({ headers: { 'last-event-id': 'abc' }, url: '/agent-studio-events' }), null);
    assert.equal(parseLastEventId({ headers: { 'last-event-id': '-1' }, url: '/agent-studio-events' }), null);
    assert.equal(parseLastEventId({ headers: {}, url: '/agent-studio-events' }), null);
  });
});

describe('owner_events: OwnerEventHub auth, streaming, replay, overflow resync & sanitization', () => {
  it('rejects non-GET/HEAD, cross-origin, unauthenticated, and non-owner requests (I5)', () => {
    const hub = new OwnerEventHub({ heartbeatMs: 0 });
    const ownerAdmit = () => ({ peer: { principal: { kind: 'owner' } } });

    const r405 = makeFakeReqRes({ method: 'POST' });
    hub.handleRequest(r405.req, r405.res, { admit: ownerAdmit });
    assert.equal(r405.res.statusCode, 405);

    const rOrigin = makeFakeReqRes({ headers: { origin: 'https://attacker.example' } });
    hub.handleRequest(rOrigin.req, rOrigin.res, { admit: ownerAdmit });
    assert.equal(rOrigin.res.statusCode, 403);

    const r401 = makeFakeReqRes();
    hub.handleRequest(r401.req, r401.res, { admit: () => ({ rejection: 401 }) });
    assert.equal(r401.res.statusCode, 401);

    const rNonOwner = makeFakeReqRes();
    hub.handleRequest(rNonOwner.req, rNonOwner.res, { admit: () => ({ peer: { principal: { kind: 'guest' } } }) });
    assert.equal(rNonOwner.res.statusCode, 403);

    const rHead = makeFakeReqRes({ method: 'HEAD' });
    hub.handleRequest(rHead.req, rHead.res, { admit: ownerAdmit });
    assert.equal(rHead.res.statusCode, 204);
    assert.equal(hub.clientCount, 0);

    hub.dispose();
  });

  it('sends versioned snapshot, streams changes, replays by cursor, and emits resync_required on overflow or reset', () => {
    let pending = 0;
    const hub = new OwnerEventHub({
      maxBufferSize: 3,
      heartbeatMs: 0,
      buildSnapshot: () => ({
        summary: { runs: { pending_approvals: pending } },
        pending_approvals: pending ? [{ run_id: 'r1', approval_id: 'ap-1' }] : [],
      }),
    });
    const admit = () => ({ peer: { principal: { kind: 'owner' } } });

    // Fresh connect receives snapshot
    const c1 = makeFakeReqRes();
    hub.handleRequest(c1.req, c1.res, { admit });
    assert.equal(c1.res.statusCode, 200);
    assert.equal(c1.res.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.equal(c1.res.headers['cache-control'], 'no-cache, no-transform');
    assert.equal(c1.res.headers['x-accel-buffering'], 'no');
    assert.equal(c1.res.flushed, true);
    let frames = parseSseFrames(c1.res.chunks.join(''));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].event, 'snapshot');
    assert.equal(frames[0].data.schema_version, EVENT_SCHEMA_VERSION);
    assert.equal(frames[0].data.cursor, 0);

    // Publish 2 changes
    pending = 1;
    hub.publish({ topic: 'run', action: 'approval_request', resource_id: 'r1', detail: { run_id: 'r1', pending_approval_id: 'ap-1', secret_token: 'LEAK' } });
    hub.publish({ topic: 'host', action: 'online', resource_id: 'h1', detail: { host_id: 'h1', private_path: '/secret' } });

    frames = parseSseFrames(c1.res.chunks.join(''));
    assert.equal(frames.length, 3);
    assert.equal(frames[1].event, 'change');
    assert.equal(frames[1].id, '1');
    assert.equal(frames[1].data.summary.runs.pending_approvals, 1);
    assert.equal(frames[1].data.detail.secret_token, undefined, 'detail must strip unknown/secret keys');
    assert.equal(frames[2].data.detail.private_path, undefined);

    // Reconnect within buffer replays only missed events
    const cReplay = makeFakeReqRes({ headers: { 'last-event-id': '1' } });
    hub.handleRequest(cReplay.req, cReplay.res, { admit });
    const replayFrames = parseSseFrames(cReplay.res.chunks.join(''));
    assert.equal(replayFrames.length, 1);
    assert.equal(replayFrames[0].event, 'change');
    assert.equal(replayFrames[0].id, '2');

    // Overflow buffer (maxBufferSize = 3): publish 4 more -> buffer holds [4, 5, 6]
    for (let i = 0; i < 4; i += 1) hub.publish({ topic: 'workspace', action: 'connection', resource_id: `w${i}` });

    const cOverflow = makeFakeReqRes({ url: `${OWNER_EVENTS_PATH}?last_event_id=1` });
    hub.handleRequest(cOverflow.req, cOverflow.res, { admit });
    const ovFrames = parseSseFrames(cOverflow.res.chunks.join(''));
    assert.equal(ovFrames.length, 2);
    assert.equal(ovFrames[0].event, 'resync_required');
    assert.equal(ovFrames[0].data.reason, 'buffer_overflow');
    assert.equal(ovFrames[1].event, 'snapshot');
    assert.equal(ovFrames[1].data.cursor, 6);

    // Cursor reset (client claims cursor ahead of server) -> resync_required + snapshot
    const cReset = makeFakeReqRes({ headers: { 'last-event-id': '999' } });
    hub.handleRequest(cReset.req, cReset.res, { admit });
    const resetFrames = parseSseFrames(cReset.res.chunks.join(''));
    assert.equal(resetFrames[0].event, 'resync_required');
    assert.equal(resetFrames[0].data.reason, 'cursor_reset');
    assert.equal(resetFrames[1].event, 'snapshot');
    assert.equal(resetFrames[1].data.cursor, 6);

    hub.dispose();
    assert.equal(hub.clientCount, 0);
    assert.equal(c1.res.writableEnded, true);
  });

  it('enforces maxClients and closes stream immediately on peer.signal abort', () => {
    const hub = new OwnerEventHub({ maxClients: 1, heartbeatMs: 0 });
    const peerAbort = new AbortController();
    const admit = () => ({ peer: { principal: { kind: 'owner' }, signal: peerAbort.signal } });

    const c1 = makeFakeReqRes();
    hub.handleRequest(c1.req, c1.res, { admit });
    assert.equal(c1.res.statusCode, 200);
    assert.equal(hub.clientCount, 1);

    const c2 = makeFakeReqRes();
    hub.handleRequest(c2.req, c2.res, { admit });
    assert.equal(c2.res.statusCode, 429);

    peerAbort.abort();
    assert.equal(c1.res.writableEnded, true);
    assert.equal(hub.clientCount, 0);
    hub.dispose();
  });

  it('buildStudioEventSnapshot sanitizes private paths and aggregates accurate counts', () => {
    const snap = buildStudioEventSnapshot({
      principal: 'owner',
      hosts: { list: () => [{ host_id: 'h1', name: 'lab', state: 'ready', transport: 'daemon' }, { host_id: 'h2', name: 'bad', state: 'failed', error_code: 'ssh-unreachable' }] },
      daemons: { getClient: id => (id === 'h1' ? { closed: false } : undefined) },
      workspaces: {
        list: () => [
          { workspace_id: 'w1', host_id: 'h1', name: 'app', state: 'ready', anchor_path: '/private/anchor', remote_root: '/srv/secret', connection: { state: 'connected' } },
          { workspace_id: 'w2', host_id: 'h2', name: 'down', state: 'ready', anchor_path: '/private/a2', remote_root: '/srv/s2', connection: { state: 'suspended' } },
        ],
      },
      coordinator: {
        list: () => [
          { run_id: 'r1', environment_id: 'w1', session_id: 's1', backend: 'claude-code', model: 'sonnet', state: 'running', pending_approval_id: 'ap-9', updated_at: '2026-12-19T00:00:00Z' },
          { run_id: 'r2', environment_id: 'w1', session_id: 's2', backend: 'codex', model: 'gpt-5', state: 'running', pending_approval_id: null },
          { run_id: 'r3', environment_id: 'w1', session_id: 's3', backend: 'codex', model: 'gpt-5', state: 'completed' },
          { run_id: 'r4', environment_id: 'w1', session_id: 's4', backend: 'agy', model: 'm1', state: 'failed', error: 'boom' },
        ],
      },
    });
    assert.deepEqual(snap.summary, {
      hosts: { total: 2, ready: 1, attention: 1 },
      workspaces: { total: 2, connected: 1, attention: 1 },
      runs: { total: 4, needs_attention: 2, pending_approvals: 1, running: 2, completed: 1, failed_or_interrupted: 1 },
      prs: { total: 0, watching: 0, reacting: 0, awaiting_human: 0, ready_to_merge: 0, paused: 0 },
      previews: { active: 0 },
      autopilots: { enabled: 0, running: 0, awaiting_human: 0 },
      assistant: { urgent_triage: 0, action_triage: 0, open_triage: 0, sleeping_checkpoints: 0 },
    });
    assert.equal(snap.pending_approvals.length, 1);
    assert.equal(snap.pending_approvals[0].workspace_name, 'app');
    assert.equal(snap.pending_approvals[0].host_name, 'lab');
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('/private/anchor'), false);
    assert.equal(serialized.includes('/srv/secret'), false);
  });

  it('streams immediately without gzip compression over real dsh WebServer (compression=gzip)', async t => {
    const webServerPath = join(process.cwd(), '.deps/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js');
    const cordisPath = join(process.cwd(), '.deps/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js');
    if (!existsSync(webServerPath) || !existsSync(cordisPath)) {
      t.skip('dsh-host-webserver not installed in .deps');
      return;
    }
    const { Context } = await import(pathToFileURL(cordisPath).href);
    const { WebServer } = await import(pathToFileURL(webServerPath).href);
    const ctx = new Context();
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
    ctx.on('webserver/authorize', () => ({ kind: 'allow', peer }));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('webServer init timed out')), 5000);
      ctx.inject(['webServer'], () => { clearTimeout(timer); resolve(); });
    });
    const fiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'gzip', compressionThresholdBytes: 1 });
    let dispose = null;
    try {
      await ready;
      const hub = new OwnerEventHub({
        heartbeatMs: 0,
        buildSnapshot: () => ({ summary: { runs: { pending_approvals: 0 } }, pending_approvals: [] }),
      });
      dispose = installOwnerEvents({
        webServer: ctx.webServer,
        admit: () => ({ peer }),
        hub,
      });
      const origin = ctx.webServer.getOrigin();
      const chunks = [];
      await new Promise((resolve, reject) => {
        const req = http.get(`${origin}${OWNER_EVENTS_PATH}`, {
          headers: { 'accept-encoding': 'gzip, deflate' },
        }, res => {
          try {
            assert.equal(res.statusCode, 200);
            assert.match(String(res.headers['content-type']), /^text\/event-stream/i);
            assert.equal(res.headers['content-encoding'], undefined, 'SSE must NOT be gzip-compressed');
          } catch (e) {
            req.destroy();
            reject(e);
            return;
          }
          let published = false;
          const t0 = Date.now();
          res.on('data', buf => {
            chunks.push(buf.toString('utf8'));
            const parsed = parseSseFrames(chunks.join(''));
            if (!published && parsed.some(f => f.event === 'snapshot')) {
              published = true;
              hub.publish({ topic: 'run', action: 'approval_request', resource_id: 'r-live' });
            }
            if (parsed.some(f => f.event === 'change' && f.data.resource_id === 'r-live')) {
              const elapsed = Date.now() - t0;
              assert.ok(elapsed < 500, `expected <500ms live SSE delivery, got ${elapsed}ms`);
              req.destroy();
              resolve();
            }
          });
          res.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
        });
        req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
      });
    } finally {
      dispose?.();
      await fiber.dispose();
    }
  });

  it('publish tolerates snapshot failure without throwing and wireOwnerEvents cleans up old daemon listeners on reconnect', async () => {
    const brokenHub = new OwnerEventHub({ heartbeatMs: 0, buildSnapshot: () => { throw new Error('db-closed'); } });
    assert.equal(brokenHub.publish({ topic: 'host', action: 'changed' }), null);

    const { wireOwnerEvents } = await import('./owner-events.mjs');
    const published = [];
    const hub = { publish: ev => published.push(ev) };
    let onClientCb = null;
    let onHostCb = null;
    const hosts = { onEvent: fn => { onHostCb = fn; return () => { onHostCb = null; }; } };
    const daemons = {
      clients: new Map(),
      onClient: fn => { onClientCb = fn; return () => { onClientCb = null; }; },
    };
    let unsub1Calls = 0;
    const listeners1 = new Set();
    const client1 = { onEvent: fn => { listeners1.add(fn); return () => { unsub1Calls += 1; listeners1.delete(fn); }; } };
    const listeners2 = new Set();
    const client2 = { onEvent: fn => { listeners2.add(fn); return () => { listeners2.delete(fn); }; } };

    const dispose = wireOwnerEvents({ principal: 'owner', hosts, daemons, hub });
    // Internal search-* and duplicate transient lost/channel-disconnected host events must be suppressed
    onHostCb({ type: 'search-stopped', host_id: 'h1' });
    onHostCb({ type: 'lost', host_id: 'h1', code: 'channel-disconnected' });
    onHostCb({ type: 'generation', host_id: 'h1', generation: 2 });
    assert.equal(published.length, 1);
    assert.equal(published[0].action, 'generation');
    onClientCb('h1', client1);
    assert.equal(listeners1.size, 1);
    onClientCb('h1', client2);
    assert.equal(unsub1Calls, 1, 'reconnecting host must unsubscribe prior DaemonClient listener to prevent leak');
    assert.equal(listeners1.size, 0);
    assert.equal(listeners2.size, 1);
    for (const fn of listeners2) fn({ kind: 'stdout', run_id: 'r1' });
    for (const fn of listeners2) fn({ kind: 'approval_request', run_id: 'r1' });
    await new Promise(r => setImmediate(r));
    assert.equal(published.length, 2);
    assert.equal(published[1].action, 'approval_request');
    dispose();
    assert.equal(listeners2.size, 0);
  });
});
