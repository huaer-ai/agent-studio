import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { installRawRoutes } from '../sidebar/raw-routes.mjs';
import {
  installWorkspaceModelMemory, readSuperAgentModelMemory, readWorkspaceModelMemory,
} from './workspace-model-memory.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { createStudioPaletteHandlers } from '../client/event-widgets.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeMockWebServer() {
  const exact = new Map();
  const prefixes = new Map();
  const upgrades = new Map();
  return {
    exact, prefixes, upgrades,
    register(route) {
      const table = route.kind === 'prefix' ? prefixes : exact;
      table.set(route.path, route);
      return () => table.delete(route.path);
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route);
      return () => upgrades.delete(route.path);
    },
  };
}

async function runHttp(handler, { method = 'GET', url = '/', headers = {} }) {
  const resHeaders = {};
  let status = 200;
  const chunks = [];
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    once() {},
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    writeHead(code, hdrs = {}) {
      status = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
    },
    write(buf) { chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))); return true; },
    end(buf) {
      if (buf !== undefined) this.write(buf);
      this.writableEnded = true;
      resolveDone();
    },
    destroy() { this.destroyed = true; resolveDone(); },
  };
  await handler({ method, url, headers }, res);
  await done;
  return { status, headers: resHeaders, text: Buffer.concat(chunks).toString('utf8') };
}

describe('Wave D — Live feedback fixes (HTML preview, model memory, proactive patrol)', () => {
  it('1. /sidebar/html mints folder-scoped capability token so opaque-origin sibling scripts & JSON load without SameSite=Strict cookies', async () => {
    const ws = makeMockWebServer();
    ws.register({ kind: 'prefix', path: '/sidebar/html', handler: (_req, res) => { res.writeHead(200); res.end('local-sidebar'); } });
    ws.register({ kind: 'prefix', path: '/sidebar/file', handler: (_req, res) => { res.writeHead(200); res.end('local-file'); } });
    ws.register({ kind: 'exact', path: '/sidebar/write', handler: (_req, res) => { res.writeHead(200); res.end('local-write'); } });
    ws.register({ kind: 'exact', path: '/sidebar/upload', handler: (_req, res) => { res.writeHead(200); res.end('local-upload'); } });
    ws.registerUpgrade({ path: '/sidebar/ws/fs-watch', handler: () => {} });

    const remoteFiles = new Map([
      ['report/index.html', '<html><script src="data.js"></script></html>'],
      ['report/data.js', 'window.__DATA__ = { ok: true };'],
      ['report/raw/metrics.json', '{"v":1}'],
      ['.env', 'SECRET=topsecret'],
    ]);
    let admitted = true;
    let removed = false;
    const dispose = installRawRoutes({
      webServer: ws,
      admit: () => admitted,
      session: sid => (sid === 'sess-demo' ? {
        sessionId: 'sess-demo',
        anchor: '/tmp/anchors/ws-demo',
        workspace: { workspace_id: 'ws-demo', remote_root: '/home/ubuntu/as-rb-demo', state: removed ? 'removed' : 'ready', tombstone: removed, kind: 'host' },
      } : undefined),
      files: () => ({
        async operate(req) {
          if (req.op === 'stat') {
            const body = remoteFiles.get(req.path);
            if (body === undefined) throw Object.assign(new Error('not found'), { code: 'not-found', status: 404 });
            return { isFile: true, size: Buffer.byteLength(body) };
          }
          throw new Error(`unexpected op ${req.op}`);
        },
        async download({ path, offset, length }) {
          const buf = Buffer.from(remoteFiles.get(path) ?? '', 'utf8');
          return { data: buf.subarray(offset, offset + length).toString('base64'), version: 'v1' };
        },
      }),
      anchorsRoot: '/tmp/anchors',
    });

    try {
      const handler = ws.prefixes.get('/sidebar/html').handler;

      // Raw fetch / test without Accept: text/html keeps direct 200 behavior
      const rawRes = await runHttp(handler, { url: '/sidebar/html/sess-demo/home/ubuntu/as-rb-demo/report/index.html' });
      assert.equal(rawRes.status, 200);
      assert.match(rawRes.text, /data\.js/);

      // Browser iframe navigation (Accept: text/html) receives 302 to tokenized preview URL
      const navRes = await runHttp(handler, {
        url: '/sidebar/html/sess-demo/home/ubuntu/as-rb-demo/report/index.html',
        headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      });
      assert.equal(navRes.status, 302);
      const loc = navRes.headers.location;
      assert.match(loc, /^\/sidebar\/html\/~[A-Za-z0-9_-]+\/sess-demo\/home\/ubuntu\/as-rb-demo\/report\/index\.html$/);
      const tok = loc.split('/')[3].slice(1);

      // Simulate opaque-origin iframe (SameSite=Strict cookie stripped -> admit() = false)
      admitted = false;

      // Following 302 loads index.html with sandbox CSP
      const pageRes = await runHttp(handler, { url: loc });
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.text, /data\.js/);
      assert.match(pageRes.headers['content-security-policy'], /sandbox allow-scripts/);

      // Sibling script data.js loads 200 with CORS header despite no cookie
      const dataJsRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/sess-demo/home/ubuntu/as-rb-demo/report/data.js` });
      assert.equal(dataJsRes.status, 200);
      assert.equal(dataJsRes.text, 'window.__DATA__ = { ok: true };');
      assert.equal(dataJsRes.headers['access-control-allow-origin'], '*');

      // Nested sibling under report/raw/ loads 200
      const rawJsonRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/sess-demo/home/ubuntu/as-rb-demo/report/raw/metrics.json` });
      assert.equal(rawJsonRes.status, 200);
      assert.equal(rawJsonRes.text, '{"v":1}');

      // Security: parent directory escape (.env) MUST fail closed with 403
      const escapeRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/sess-demo/home/ubuntu/as-rb-demo/.env` });
      assert.equal(escapeRes.status, 403);
      const dotdotRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/sess-demo/home/ubuntu/as-rb-demo/report/../.env` });
      assert.equal(dotdotRes.status, 403);

      // Security: wrong session MUST fail closed with 403
      const wrongSidRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/other-session/home/ubuntu/as-rb-demo/report/data.js` });
      assert.equal(wrongSidRes.status, 403);

      // Security: forged token fails closed even if admit() = true
      admitted = true;
      const forgedRes = await runHttp(handler, { url: '/sidebar/html/~forgedtoken1234567890/sess-demo/home/ubuntu/as-rb-demo/report/data.js' });
      assert.equal(forgedRes.status, 403);

      // Security: removed/tombstoned workspace fails closed even with valid token
      admitted = false;
      removed = true;
      const removedRes = await runHttp(handler, { url: `/sidebar/html/~${tok}/sess-demo/home/ubuntu/as-rb-demo/report/data.js` });
      assert.equal(removedRes.status, 410);
    } finally {
      dispose();
    }
  });

  it('2. Workspace model memory & Super Agent reasoningEffort persist per scope and restore on new sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-d-mem-'));
    const store = new Store(dir);
    try {
      const listeners = new Map();
      const sessionsMap = new Map();
      const ctx = {
        sessions: { get: id => sessionsMap.get(id) },
        llm: { async resolveCallConfig(sel) { if (sel.model === 'gone') throw new Error('missing'); } },
        get(name) {
          if (name === 'llm') return this.llm;
          if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'studio:opencode', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }) };
          return null;
        },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {
            const arr = listeners.get(ev) ?? [];
            const idx = arr.indexOf(fn);
            if (idx >= 0) arr.splice(idx, 1);
          };
        },
      };
      const emit = async (ev, ...args) => {
        for (const fn of [...(listeners.get(ev) ?? [])]) await fn(...args);
      };
      const router = {
        locate(cwd) {
          if (cwd === '/anchors/ws-a') return { anchor: '/anchors/ws-a', root: '/remote/a' };
          if (cwd === '/anchors/ws-b') return { anchor: '/anchors/ws-b', root: '/remote/b' };
          return null;
        },
      };
      const workspaces = {
        byAnchor(_principal, anchor) {
          if (anchor === '/anchors/ws-a') return { workspace_id: 'ws-a' };
          if (anchor === '/anchors/ws-b') return { workspace_id: 'ws-b' };
          return null;
        },
      };
      const sessionDefaults = new Map();
      const memHook = installWorkspaceModelMemory(ctx, { store, router, workspaces, sessionDefaults, principal: 'owner' });

      // Simulate REAL DSH 0.4 2-arg `session/event(session, event)` in Workspace A, Workspace B, and Super Agent
      const sA1 = { id: 's-a1', header: { cwd: '/anchors/ws-a' } };
      const sB1 = { id: 's-b1', header: { cwd: '/anchors/ws-b' } };
      const sSa1 = { id: 's-sa1', header: { cwd: '/state/assistant', agentPreset: 'super-agent' } };
      sessionsMap.set('s-a1', sA1);
      sessionsMap.set('s-b1', sB1);
      sessionsMap.set('s-sa1', sSa1);

      await emit('session/event', sA1, { type: 'model/selection', data: { provider: 'studio:opencode', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } });
      await emit('session/event', sB1, { type: 'request/header', data: { header: { config: { provider: 'studio:claude-code', model: 'claude-sonnet-4-6', reasoningEffort: 'medium' } } } });
      await emit('session/event', sSa1, { type: 'model/selection', data: { provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } });
      // Remote studio:* selection on Super Agent must NOT poison sa_model_mem
      await emit('session/event', sSa1, { type: 'model/selection', data: { provider: 'studio:opencode', model: 'x' } });

      assert.equal(readWorkspaceModelMemory(store, 'owner', 'ws-a')?.provider, 'studio:opencode');
      assert.equal(readWorkspaceModelMemory(store, 'owner', 'ws-a')?.reasoning_effort, 'high');
      assert.equal(readWorkspaceModelMemory(store, 'owner', 'ws-b')?.provider, 'studio:claude-code');
      assert.equal(readWorkspaceModelMemory(store, 'owner', 'ws-b')?.reasoning_effort, 'medium');
      assert.equal(readSuperAgentModelMemory(store, 'owner')?.reasoning_effort, 'max');

      // New session in Workspace A restores ws-a's model + effort (using DSH 0.4 async readEvents())
      const selectedA = [];
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-a2',
          session: { id: 's-a2', inheritedEventCount: 0, header: { cwd: '/anchors/ws-a' }, readEvents: async () => [] },
          model: { select: s => selectedA.push(s) },
        },
      });
      assert.deepEqual(selectedA, [{ provider: 'studio:opencode', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }]);
      assert.equal(sessionDefaults.get('s-a2')?.backend, 'opencode');
      assert.equal(sessionDefaults.get('s-a2')?.reasoning_effort, 'high');

      // New Super Agent thread restores Super Agent's exact model + reasoningEffort ('max')
      const selectedSa = [];
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-sa2',
          agentPreset: 'super-agent',
          session: { id: 's-sa2', inheritedEventCount: 0, header: { cwd: '/state/assistant', agentPreset: 'super-agent' }, readEvents: async () => [] },
          model: { select: s => selectedSa.push(s) },
        },
      });
      assert.deepEqual(selectedSa, [{ provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }]);

      // Forked (inheritedEventCount > 0), non-blank resumed, and fresher-selection blank sessions MUST NOT be overwritten
      const selectedUntouched = [];
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-fork',
          session: { id: 's-fork', inheritedEventCount: 4, header: { cwd: '/anchors/ws-a' }, readEvents: async () => [] },
          model: { select: s => selectedUntouched.push(s) },
        },
      });
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-seeded',
          session: { id: 's-seeded', inheritedEventCount: 0, header: { cwd: '/anchors/ws-a' }, readEvents: async () => [{ type: 'turn/start' }] },
          model: { select: s => selectedUntouched.push(s) },
        },
      });
      await emit('agent/created', {
        source: 'resume',
        agent: {
          id: 's-resume-active',
          session: {
            id: 's-resume-active',
            inheritedEventCount: 0,
            header: { cwd: '/anchors/ws-a' },
            readEvents: async () => [{ type: 'turn/start', time: 1000 }],
          },
          model: { select: s => selectedUntouched.push(s) },
        },
      });
      await emit('agent/created', {
        source: 'resume',
        agent: {
          id: 's-resume-fresher-blank',
          session: {
            id: 's-resume-fresher-blank',
            inheritedEventCount: 0,
            header: { cwd: '/state/assistant', agentPreset: 'super-agent' },
            readEvents: async () => [{
              type: 'model/selection',
              time: Date.now() + 60_000,
              data: { provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
            }],
          },
          model: { select: s => selectedUntouched.push(s) },
        },
      });
      assert.deepEqual(selectedUntouched, []);

      // DSH 0.4 reuses an old blank session in the Super Agent workspace dir (even with `standard` preset) via `source: 'resume'`
      const selectedStaleBlankSa = [];
      await emit('agent/created', {
        source: 'resume',
        agent: {
          id: 's-sa-stale-blank',
          session: {
            id: 's-sa-stale-blank',
            inheritedEventCount: 0,
            header: { cwd: join(dir, 'super-agent'), agentPreset: 'standard' },
            readEvents: async () => [{
              type: 'model/selection',
              time: 1700000000000,
              data: { provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash' },
            }],
          },
          model: { select: s => selectedStaleBlankSa.push(s) },
        },
      });
      assert.deepEqual(selectedStaleBlankSa, [{ provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }]);

      // Live sibling blank session in same scope syncs when user switches effort on another session (for DSH reuseLive)
      const siblingBlankUpdates = [];
      const siblingActiveUpdates = [];
      const otherWsBlankUpdates = [];
      ctx.agents = {
        list: () => [
          {
            id: 's-sa-live-blank',
            session: { id: 's-sa-live-blank', inheritedEventCount: 0, header: { cwd: '/state/assistant', agentPreset: 'super-agent' }, readEvents: async () => [] },
            model: { select: s => siblingBlankUpdates.push(s) },
          },
          {
            id: 's-sa-live-active',
            session: { id: 's-sa-live-active', inheritedEventCount: 0, header: { cwd: '/state/assistant', agentPreset: 'super-agent' }, readEvents: async () => [{ type: 'turn/start' }] },
            model: { select: s => siblingActiveUpdates.push(s) },
          },
          {
            id: 's-a-live-blank',
            session: { id: 's-a-live-blank', inheritedEventCount: 0, header: { cwd: '/anchors/ws-a' }, readEvents: async () => [] },
            model: { select: s => otherWsBlankUpdates.push(s) },
          },
        ],
      };
      await emit('session/event', sSa1, { type: 'model/selection', data: { provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } });
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(siblingBlankUpdates, [{ provider: 'hroze-anthropic', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }]);
      assert.deepEqual(siblingActiveUpdates, []);
      assert.deepEqual(otherWsBlankUpdates, []);

      // Verify runStartSuperAgent no longer clobbers reasoningEffort via unconditional selectDshModel
      const selectCalls = [];
      const handlers = createStudioPaletteHandlers({
        call: async method => (method === 'assistant.home.open' ? { dsh_workspace_id: 'ws-central', session_id: null } : {}),
        readTimeoutMs: 2000,
        getUiWorkspace: () => ({ openWorkspace: async (_id, onSid) => { onSid('s-sa-new'); } }),
        getDshWorkspaces: () => ({ list: { getSnapshot: () => ({ items: [] }) } }),
        openStudioTab: () => {},
        selectDshModel: sel => selectCalls.push(sel),
      });
      await handlers.startSuperAgent({ newThread: true });
      assert.equal(selectCalls.length, 0, 'startSuperAgent must not strip reasoningEffort with blind selectDshModel');

      memHook.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. assistant.patrol.status / assistant.patrol.set manage DSH native schedule strictly on verified Super Agent session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-d-patrol-'));
    const store = new Store(dir);
    try {
      const tasks = new Map();
      const schedule = {
        async list() { return { items: [...tasks.values()] }; },
        async create(req) {
          const id = `schedule-${tasks.size + 1}`;
          const rec = { id, title: req.title, prompt: req.prompt, timing: req.timing, target: req.target, status: 'active', updatedAt: new Date().toISOString() };
          tasks.set(id, rec);
          return rec;
        },
        async edit(req) {
          const cur = tasks.get(req.id);
          if (!cur) return { id: req.id, code: 'schedule_not_found' };
          const next = {
            ...cur,
            status: req.patch.active === false ? 'paused' : 'active',
            timing: req.patch.timing ?? cur.timing,
            target: req.patch.target ?? cur.target,
            updatedAt: new Date().toISOString(),
          };
          tasks.set(req.id, next);
          return next;
        },
      };
      const sessionsMap = new Map([
        ['sa-1', { header: { agentPreset: 'super-agent', origin: 'user' } }],
        ['plain-1', { header: { agentPreset: 'standard', origin: 'user' } }],
      ]);
      const ctx = {
        sessions: { get: id => sessionsMap.get(id) },
        get: name => (name === 'schedule' ? schedule : null),
      };

      const s0 = await dispatchAssistantRpc('assistant.patrol.status', {}, null, 'owner', { ctx, store });
      assert.equal(s0.patrol.enabled, false);
      assert.equal(s0.patrol.available, true);

      // Non-owner actor rejected
      await assert.rejects(
        () => dispatchAssistantRpc('assistant.patrol.set', { enabled: true, session_id: 'sa-1' }, null, 'owner', { ctx, store, via: 'orchestrator' }),
        err => err?.code === 'owner-only-governance',
      );

      // Non-super-agent target session rejected (I3)
      await assert.rejects(
        () => dispatchAssistantRpc('assistant.patrol.set', { enabled: true, session_id: 'plain-1' }, null, 'owner', { ctx, store }),
        err => err?.code === 'central-session-relay-forbidden',
      );

      // Enable patrol on verified Super Agent session
      const s1 = await dispatchAssistantRpc('assistant.patrol.set', { enabled: true, interval_minutes: 30, session_id: 'sa-1' }, null, 'owner', { ctx, store });
      assert.equal(s1.patrol.enabled, true);
      assert.equal(s1.patrol.interval_minutes, 30);
      assert.ok(s1.patrol.schedule_id);
      assert.equal(tasks.get(s1.patrol.schedule_id).target.sessionId, 'sa-1');
      assert.equal(tasks.get(s1.patrol.schedule_id).timing.every_seconds, 1800);

      // Pause patrol cleanly
      const s2 = await dispatchAssistantRpc('assistant.patrol.set', { enabled: false }, null, 'owner', { ctx, store });
      assert.equal(s2.patrol.enabled, false);
      assert.equal(tasks.get(s1.patrol.schedule_id).status, 'paused');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. Client bundles inline patrol-controls.mjs cleanly with zero syntax errors', async () => {
    const ws = makeMockWebServer();
    const dispose = installClientAssets({ webServer: ws, admit: () => ({ principal: 'owner' }) });
    try {
      for (const [file, marker] of [
        ['workspaces-tab.mjs', 'super-agent-patrol-toggle'],
        ['hosts-tab.mjs', 'muse-toggle-patrol'],
        ['profiles-tab.mjs', 'assistant.patrol.set'],
      ]) {
        const handler = ws.exact.get(`/agent-studio-assets/${file}`)?.handler;
        assert.ok(handler, `${file} route registered`);
        const res = await runHttp(handler, { url: `/agent-studio-assets/${file}` });
        assert.equal(res.status, 200);
        assert.ok(res.text.includes(marker), `${file} should inline ${marker}`);
      }
    } finally {
      dispose();
    }
  });
});
