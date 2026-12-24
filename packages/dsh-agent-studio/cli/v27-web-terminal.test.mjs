// Regression & E2E unit tests for v2.7 Interactive Remote/Sandbox PTY Terminal (`>_ Shell`).
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentState } from '../store.mjs';
import { TERMINAL_STREAM_PATH, WorkspaceTerminalManager, dispatchTerminalRpc, installTerminalStreamRoute } from './workspace-terminal.mjs';
import { isStudioUxRpc } from './studio-ux-rpc.mjs';
import { taCreateBuffer, taEncodeKeyEvent, taFeed, taPlainText, taRenderSpans } from '../client/terminal-ansi.mjs';
import { INBOX_TEXT } from '../client/inbox-text.mjs';
import { WB_SECTIONS } from '../client/sidebar-workbench.mjs';
import { installClientAssets } from '../client/assets.mjs';

function makeFakeTerminalRuntime() {
  const handles = [];
  const spawnTerminal = async spec => {
    const output = new PassThrough();
    let resolveDone;
    const done = new Promise(r => { resolveDone = r; });
    const rec = {
      spec,
      pid: 4100 + handles.length,
      output,
      done,
      writes: [],
      resizes: [],
      signals: [],
      terminated: false,
      async write(data) {
        rec.writes.push(data);
        output.write(`echo:${data}`);
      },
      async resize(cols, rows) { rec.resizes.push([cols, rows]); },
      async signalForeground(sig) { rec.signals.push(sig); },
      async terminate() {
        if (rec.terminated) return;
        rec.terminated = true;
        output.end();
        resolveDone({ exitCode: 0, signal: 'SIGTERM' });
      },
      finish(exitCode = 0) {
        if (rec.terminated) return;
        rec.terminated = true;
        output.end();
        resolveDone({ exitCode, signal: null });
      },
    };
    handles.push(rec);
    output.write('agent@sandbox:/workspace$ ');
    return rec;
  };
  return { handles, entry: { root: '/workspace', subprocess: { spawnTerminal } } };
}

test('v2.7 WorkspaceTerminalManager + RPC lifecycle, port guard, principal isolation & workspace teardown', async () => {
  for (const m of ['terminal.list', 'terminal.open', 'terminal.read', 'terminal.write', 'terminal.resize', 'terminal.signal', 'terminal.close']) {
    assert.equal(isStudioUxRpc(m), true, `expected ${m} registered in STUDIO_UX_RPC_METHODS`);
  }

  const mgr = new WorkspaceTerminalManager({ maxPerWorkspace: 2, maxTotal: 4 });
  const rt = makeFakeTerminalRuntime();
  const ws = { workspace_id: 'ws-sb-1', name: 'rb-sandbox', kind: 'sandbox', anchor_path: '/a/ws-sb-1', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
  const deps = {
    workspaces: { get: (_p, id) => { assert.equal(id, 'ws-sb-1'); return ws; } },
    router: { serving: () => rt.entry },
    terminalManager: mgr,
  };

  try {
    const t1 = await dispatchTerminalRpc('terminal.open', { workspace_id: 'ws-sb-1', cols: 100, rows: 30 }, 'owner-1', deps);
    assert.equal(t1.state, 'running');
    assert.equal(t1.cols, 100);
    assert.equal(t1.rows, 30);

    // Cross-principal read/write rejected fail-closed.
    await assert.rejects(() => dispatchTerminalRpc('terminal.read', { term_id: t1.term_id }, 'other-owner', deps), { code: 'terminal-not-found' });

    await dispatchTerminalRpc('terminal.write', { term_id: t1.term_id, data: 'ls -la\r' }, 'owner-1', deps);
    await dispatchTerminalRpc('terminal.resize', { term_id: t1.term_id, cols: 120, rows: 40 }, 'owner-1', deps);
    await dispatchTerminalRpc('terminal.signal', { term_id: t1.term_id, signal: 'SIGINT' }, 'owner-1', deps);

    // Port 18080 (egress bridge) must NEVER be exposed; real dev port 5173 is detected!
    rt.handles[0].output.write('bridge http://127.0.0.1:18080/ ignore\n');
    rt.handles[0].output.write('Local: http://localhost:5173/\n');
    await new Promise(r => setTimeout(r, 15));

    const snap = await dispatchTerminalRpc('terminal.read', { term_id: t1.term_id, after_seq: 0 }, 'owner-1', deps);
    assert.equal(snap.terminal.detected_port, 5173);
    assert.ok(snap.chunks.map(c => c.data).join('').includes('echo:ls -la\r'));
    assert.deepEqual(rt.handles[0].resizes, [[120, 40]]);
    assert.deepEqual(rt.handles[0].signals, ['SIGINT']);

    // Workspace quota cap enforced cleanly.
    const t2 = await dispatchTerminalRpc('terminal.open', { workspace_id: 'ws-sb-1' }, 'owner-1', deps);
    await assert.rejects(() => dispatchTerminalRpc('terminal.open', { workspace_id: 'ws-sb-1' }, 'owner-1', deps), { code: 'terminal-quota-exceeded' });

    const listed = await dispatchTerminalRpc('terminal.list', { workspace_id: 'ws-sb-1' }, 'owner-1', deps);
    assert.equal(listed.terminals.length, 2);

    // Closing workspace tears down all live PTYs cleanly.
    assert.equal(mgr.closeWorkspace('ws-sb-1'), 2);
    assert.equal((await dispatchTerminalRpc('terminal.list', { workspace_id: 'ws-sb-1' }, 'owner-1', deps)).terminals.length, 0);
    assert.equal(rt.handles[0].terminated, true);
    assert.equal(rt.handles[1].terminated, true);
    assert.ok(t2.term_id);
  } finally {
    mgr.dispose();
  }
});

test('v2.7 SSE stream enforces owner auth and streams init, live chunk & exit frames', async t => {
  const mgr = new WorkspaceTerminalManager();
  t.after(() => mgr.dispose());
  const rt = makeFakeTerminalRuntime();
  const ws = { workspace_id: 'ws-sse', name: 'demo', kind: 'host', anchor_path: '/a/ws-sse', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
  const term = await mgr.open('owner-1', ws, rt.entry, { cols: 80, rows: 24 });

  let routeHandler;
  installTerminalStreamRoute({
    webServer: { register: ({ path, handler }) => { assert.equal(path, TERMINAL_STREAM_PATH); routeHandler = handler; return () => {}; } },
    admit: req => (req.headers['x-ok'] === '1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
    manager: mgr,
  });

  const srv = http.createServer((req, res) => routeHandler(req, res));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}${TERMINAL_STREAM_PATH}`;

  // 1) Unauthenticated -> 401
  const unauthStatus = await new Promise(resolve => {
    http.get(`${base}?term_id=${term.term_id}`, res => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(unauthStatus, 401);

  // 2) Authenticated owner receives init -> live chunk -> exit
  const body = await new Promise((resolve, reject) => {
    let acc = '';
    const req = http.get(`${base}?term_id=${term.term_id}&after_seq=0`, { headers: { 'x-ok': '1' } }, res => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /^text\/event-stream/i);
      res.on('data', d => {
        acc += d.toString('utf8');
        if (acc.includes('event: init') && !acc.includes('LIVE_PTY_SSE_OK')) {
          rt.handles[0].output.write('LIVE_PTY_SSE_OK\n');
        }
        if (acc.includes('LIVE_PTY_SSE_OK') && !acc.includes('event: exit')) {
          rt.handles[0].finish(0);
        }
        if (acc.includes('event: exit')) {
          req.destroy();
          resolve(acc);
        }
      });
    });
    req.on('error', err => { if (acc.includes('event: exit')) resolve(acc); else reject(err); });
    setTimeout(() => reject(new Error(`SSE timeout, got: ${acc}`)), 3000);
  });
  assert.ok(body.includes('event: init'));
  assert.ok(body.includes('event: chunk'));
  assert.ok(body.includes('LIVE_PTY_SSE_OK'));
  assert.ok(body.includes('event: exit'));
});

test('v2.7 VT100/ANSI renderer, keyboard encoder, EN/ZH parity & ESM bundle check', () => {
  assert.deepEqual(Object.keys(INBOX_TEXT.zh).sort(), Object.keys(INBOX_TEXT.en).sort());
  assert.ok(WB_SECTIONS.includes('terminal'));

  const buf = taCreateBuffer();
  // Test OSC title, SGR colors, split escape across chunks, \r overwrite & \x1b[K clear-to-EOL.
  taFeed(buf, '\x1b]0;ubuntu@rb: /workspace\x07\x1b[32mhello\x1b');
  taFeed(buf, '[0m world\r\x1b[1;31mHI\x1b[K\nline2');
  assert.equal(buf.title, 'ubuntu@rb: /workspace');
  assert.equal(taPlainText(buf), 'HI\nline2');
  const spans = taRenderSpans(buf);
  assert.equal(spans[0][0].text, 'HI');
  assert.equal(spans[0][0].bold, true);
  assert.equal(spans[0][0].fg, '#ff7b72');

  // Clear screen resets buffer cleanly.
  taFeed(buf, '\x1b[2J\x1b[Hfresh');
  assert.equal(taPlainText(buf), 'fresh');

  assert.equal(taEncodeKeyEvent({ key: 'Enter' }), '\r');
  assert.equal(taEncodeKeyEvent({ key: 'Backspace' }), '\x7f');
  assert.equal(taEncodeKeyEvent({ key: 'ArrowUp' }), '\x1b[A');
  assert.equal(taEncodeKeyEvent({ key: 'c', ctrlKey: true }), '\x03');
  assert.equal(taEncodeKeyEvent({ key: 'a' }), 'a');
  assert.equal(taEncodeKeyEvent({ key: 'Shift' }), null);

  // Compile full workspaces-tab.mjs ESM asset bundle via node --check.
  const routes = new Map();
  const dispose = installClientAssets({
    webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path); } },
    admit: () => ({ ok: true }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'as-v27-esm-'));
  try {
    let js = '';
    routes.get('/agent-studio-assets/workspaces-tab.mjs')({ method: 'GET' }, {
      setHeader() {},
      end(chunk) { js = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    });
    assert.ok(js.includes('createCockpitTerminalDrawer'), 'CockpitTerminalDrawer bundled');
    assert.ok(js.includes('taEncodeKeyEvent'), 'terminal-ansi bundled');
    const out = join(dir, 'workspaces-tab.mjs');
    writeFileSync(out, js, 'utf8');
    execFileSync(process.execPath, ['--check', out]);
  } finally {
    dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
