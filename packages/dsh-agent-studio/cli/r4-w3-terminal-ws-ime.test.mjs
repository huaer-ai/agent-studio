// Wave 3 · PR 2/4 Regression Tests: Full-Duplex Terminal WebSocket, Wide-Char/Emoji VT100, >120-line Viewport, Cursor & CJK/IME (UX-P1-4).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { ChannelState, EnvironmentState } from '../store.mjs';
import { WorkspaceTerminalManager } from './workspace-terminal.mjs';
import { TERMINAL_WS_PATH, installTerminalWsRoute } from './terminal-ws.mjs';
import { taCreateBuffer, taCursorPos, taFeed, taPlainText, taRenderSpans, taSpanStyle } from '../client/terminal-ansi.mjs';
import { tgCodePointWidth, tgSplitSpansAtCursor } from '../client/terminal-grid.mjs';
import { ctmRenderTerminalLines } from '../client/terminal-helpers.mjs';
import { createCockpitTerminalDrawer } from '../client/cockpit-terminal-drawer.mjs';
import { pvfBuildFrameUrl } from '../client/preview-feedback.mjs';
import { createPreviewDrawer } from '../client/preview-ui.mjs';
import { TEXT } from '../client/i18n.mjs';

function makeFakePty() {
  const handles = [];
  const spawnTerminal = async () => {
    const output = new PassThrough();
    let resolveDone;
    const done = new Promise(r => { resolveDone = r; });
    const rec = {
      pid: 5100 + handles.length, output, done, writes: [], resizes: [], signals: [], terminated: false,
      async write(data) { rec.writes.push(data); output.write(`pty:${data}`); },
      async resize(cols, rows) { rec.resizes.push([cols, rows]); },
      async signalForeground(sig) { rec.signals.push(sig); },
      async terminate() { if (!rec.terminated) { rec.terminated = true; output.end(); resolveDone({ exitCode: 0, signal: 'SIGTERM' }); } },
      finish(exitCode = 0) { if (!rec.terminated) { rec.terminated = true; output.end(); resolveDone({ exitCode, signal: null }); } },
    };
    handles.push(rec);
    output.write('prompt$ ');
    return rec;
  };
  return { handles, entry: { root: '/workspace', subprocess: { spawnTerminal } } };
}

function encodeClientWsFrame(opcode, text, { masked = true } = {}) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, maskBit | len]);
  } else {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = maskBit | 126;
    head.writeUInt16BE(len, 2);
  }
  if (!masked) return Buffer.concat([head, payload]);
  const mask = randomBytes(4);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) out[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, out]);
}

function parseServerWsFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const opcode = buf[off] & 0x0f;
    let len = buf[off + 1] & 0x7f;
    let hdr = 2;
    if (len === 126) { if (buf.length - off < 4) break; len = buf.readUInt16BE(off + 2); hdr = 4; }
    else if (len === 127) { if (buf.length - off < 10) break; len = Number(buf.readBigUInt64BE(off + 2)); hdr = 10; }
    if (buf.length - off < hdr + len) break;
    frames.push({ opcode, payload: buf.subarray(off + hdr, off + hdr + len) });
    off += hdr + len;
  }
  return { frames, rest: buf.subarray(off) };
}

describe('Wave 3 PR 2/4: Full-Duplex Terminal WS, Wide-Char VT100, Cursor & CJK/IME', () => {
  it('installTerminalWsRoute enforces origin/auth/principal/masking and duplexes UTF-8 input, resize, signal & exit', async t => {
    const mgr = new WorkspaceTerminalManager();
    t.after(() => mgr.dispose());
    const rt = makeFakePty();
    const ws = { workspace_id: 'ws-1', name: 'dev', kind: 'sandbox', anchor_path: '/a/1', state: EnvironmentState.ready, connection: { state: ChannelState.connected } };
    const term = await mgr.open('owner-1', ws, rt.entry, { cols: 80, rows: 24 });

    let upgHandler;
    installTerminalWsRoute({
      webServer: { registerUpgrade: ({ path, handler }) => { assert.equal(path, TERMINAL_WS_PATH); upgHandler = handler; return () => {}; } },
      admit: req => {
        if (req.headers['x-owner'] === 'owner-1') return { peer: { principal: { kind: 'owner', id: 'owner-1' } } };
        if (req.headers['x-owner'] === 'other-owner') return { peer: { principal: { kind: 'owner', id: 'other-owner' } } };
        return { rejection: 401 };
      },
      manager: mgr,
    });

    const srv = http.createServer();
    srv.on('upgrade', (req, sock, head) => upgHandler(req, sock, head));
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });
    const port = srv.address().port;

    const dial = (path, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path,
        headers: {
          host: `127.0.0.1:${port}`, upgrade: 'websocket', connection: 'Upgrade',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13',
          ...headers,
        },
      });
      req.on('upgrade', (res, sock, head) => { sock.on('error', () => {}); resolve({ status: 101, res, sock, head }); });
      req.on('response', res => { res.resume(); resolve({ status: res.statusCode }); });
      req.on('error', reject);
      req.end();
    });

    // Security rejections: unauthenticated (401), evil origin (403), cross-principal (404).
    assert.equal((await dial(`${TERMINAL_WS_PATH}?term_id=${term.term_id}`)).status, 401);
    assert.equal((await dial(`${TERMINAL_WS_PATH}?term_id=${term.term_id}`, { 'x-owner': 'owner-1', origin: 'https://evil.example' })).status, 403);
    assert.equal((await dial(`${TERMINAL_WS_PATH}?term_id=${term.term_id}`, { 'x-owner': 'other-owner', origin: `http://127.0.0.1:${port}` })).status, 404);

    // Unmasked client frame violates RFC 6455 §5.1 -> server closes with 1002.
    const bad = await dial(`${TERMINAL_WS_PATH}?term_id=${term.term_id}`, { 'x-owner': 'owner-1', origin: `http://127.0.0.1:${port}` });
    assert.equal(bad.status, 101);
    const badCloseCode = await new Promise(resolve => {
      let acc = bad.head ?? Buffer.alloc(0);
      bad.sock.on('data', d => {
        acc = Buffer.concat([acc, d]);
        const { frames, rest } = parseServerWsFrames(acc);
        acc = rest;
        const cls = frames.find(f => f.opcode === 0x8);
        if (cls) resolve(cls.payload.readUInt16BE(0));
      });
      bad.sock.write(encodeClientWsFrame(0x1, JSON.stringify({ type: 'ping' }), { masked: false }));
    });
    bad.sock.destroy();
    assert.equal(badCloseCode, 1002);

    // Full-duplex happy path: init -> UTF-8 CJK input -> resize -> signal -> ping/pong -> exit!
    const ok = await dial(`${TERMINAL_WS_PATH}?term_id=${term.term_id}&after_seq=0`, { 'x-owner': 'owner-1', origin: `http://127.0.0.1:${port}` });
    assert.equal(ok.status, 101);
    t.after(() => ok.sock.destroy());

    const messages = [];
    const done = new Promise((resolve, reject) => {
      let acc = ok.head ?? Buffer.alloc(0);
      const handleBuf = () => {
        const { frames, rest } = parseServerWsFrames(acc);
        acc = rest;
        for (const f of frames) {
          if (f.opcode !== 0x1) continue;
          const m = JSON.parse(f.payload.toString('utf8'));
          messages.push(m);
          if (m.type === 'init') {
            ok.sock.write(encodeClientWsFrame(0x1, JSON.stringify({ type: 'input', data: '你好🚀\r' })));
            ok.sock.write(encodeClientWsFrame(0x1, JSON.stringify({ type: 'resize', cols: 132, rows: 42 })));
            ok.sock.write(encodeClientWsFrame(0x1, JSON.stringify({ type: 'signal', signal: 'SIGINT' })));
            ok.sock.write(encodeClientWsFrame(0x1, JSON.stringify({ type: 'ping' })));
          } else if (m.type === 'chunk' && m.data.includes('你好🚀')) {
            setTimeout(() => rt.handles[0].finish(0), 15);
          } else if (m.type === 'exit') {
            resolve();
          }
        }
      };
      ok.sock.on('data', d => { acc = Buffer.concat([acc, d]); handleBuf(); });
      handleBuf();
      setTimeout(() => reject(new Error(`WS timeout: ${JSON.stringify(messages)}`)), 3000);
    });
    await done;
    assert.ok(messages.some(m => m.type === 'init' && m.chunks.some(c => c.data.includes('prompt$ '))));
    assert.ok(messages.some(m => m.type === 'chunk' && m.data.includes('pty:你好🚀\r')));
    assert.ok(messages.some(m => m.type === 'pong'));
    assert.ok(messages.some(m => m.type === 'exit' && m.terminal.exit_code === 0));
    assert.deepEqual(rt.handles[0].writes, ['你好🚀\r']);
    assert.deepEqual(rt.handles[0].resizes, [[132, 42]]);
    assert.deepEqual(rt.handles[0].signals, ['SIGINT']);
  });

  it('VT100 handles CJK/Emoji wide chars, split surrogate pairs, >120-line viewport CSI H & visible cursor rendering', () => {
    assert.equal(tgCodePointWidth('中'.codePointAt(0)), 2);
    assert.equal(tgCodePointWidth('🚀'.codePointAt(0)), 2);
    assert.equal(tgCodePointWidth('A'.codePointAt(0)), 1);
    assert.equal(tgCodePointWidth(0x0301), 0); // combining acute accent

    // Wide-char column accounting + split surrogate pair across chunks!
    const buf = taCreateBuffer({ cols: 10, rows: 6 });
    const rocket = '🚀';
    taFeed(buf, '中文' + rocket[0]);
    taFeed(buf, rocket[1] + 'a');
    assert.equal(taPlainText(buf), '中文🚀a');
    assert.equal(taCursorPos(buf).col, 7, '2+2+2+1 = 7 display columns');

    // Overwriting second half of wide char clears orphaned left half cleanly.
    taFeed(buf, '\x1b[2GX');
    assert.equal(taPlainText(buf), ' X文🚀a');

    // Cursor split over wide CJK char highlights the exact wide glyph.
    const [spans] = taRenderSpans(buf);
    const split = tgSplitSpansAtCursor(spans, 2);
    assert.equal(split.cursorCell.text, '文');
    assert.equal(split.before.map(s => s.text).join(''), ' X');
    assert.equal(split.after.map(s => s.text).join(''), '🚀a');

    // >120-line scrollback: CSI H positions inside the 24-row viewport instead of breaking!
    const big = taCreateBuffer({ cols: 80, rows: 24 });
    for (let i = 1; i <= 200; i += 1) taFeed(big, `line-${i}\r\n`);
    assert.ok(big.lines.length > 150);
    const expectedOrigin = big.lines.length - 24;
    taFeed(big, '\x1b[1;1HVIEW_TOP\x1b[24;1HVIEW_BOT');
    assert.equal(big.lines[expectedOrigin].map(c => c.ch).join('').startsWith('VIEW_TOP'), true);
    assert.equal(big.lines[expectedOrigin + 23].map(c => c.ch).join('').startsWith('VIEW_BOT'), true);

    // Visible cursor rendering respects DECTCEM (?25l hides, ?25h shows).
    const R = { Fragment: Symbol('F'), createElement: (type, props, ...kids) => ({ type, props: props ?? {}, children: kids.flat(Infinity).filter(Boolean) }) };
    const find = (n, id) => (!n || typeof n !== 'object') ? null : n.props?.['data-testid'] === id ? n : (n.children ?? []).map(c => find(c, id)).find(Boolean) ?? null;
    const cbuf = taCreateBuffer({ cols: 40, rows: 10 });
    taFeed(cbuf, '$ ls');
    const renderedOn = ctmRenderTerminalLines({ React: R, lines: taRenderSpans(cbuf), taSpanStyle, t: TEXT.en, cursor: { ...taCursorPos(cbuf), focused: true } });
    const curNode = find({ children: renderedOn }, 'terminal-cursor');
    assert.ok(curNode, 'renders visible cursor node when DECTCEM is visible');
    assert.equal(curNode.props['data-focused'], 'true');

    taFeed(cbuf, '\x1b[?25l');
    const renderedOff = ctmRenderTerminalLines({ React: R, lines: taRenderSpans(cbuf), taSpanStyle, t: TEXT.en, cursor: { ...taCursorPos(cbuf), focused: true } });
    assert.equal(find({ children: renderedOff }, 'terminal-cursor'), null, 'DECTCEM ?25l hides cursor');
  });

  it('CockpitTerminalDrawer mounts hidden <textarea> for CJK IME & routes keystrokes via WebSocket with zero terminal.write RPCs', async () => {
    const origWs = globalThis.WebSocket;
    const origLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const sentFrames = [];
    class MockWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = new Map();
        setTimeout(() => {
          this.emit('open', {});
          this.emit('message', { data: JSON.stringify({ type: 'init', terminal: { term_id: 't-ws', state: 'running', cols: 80, rows: 24 }, chunks: [{ seq: 1, data: '$ ' }] }) });
        }, 0);
      }
      addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }
      emit(ev, payload) { for (const fn of (this.listeners.get(ev) ?? [])) fn(payload); }
      send(raw) { sentFrames.push(JSON.parse(raw)); }
      close() { this.readyState = 3; }
    }

    try {
      globalThis.WebSocket = MockWebSocket;
      Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: '127.0.0.1:4100' }, configurable: true });

      const states = [];
      const refs = [];
      const effects = [];
      let si = 0, ri = 0;
      const R = {
        Fragment: Symbol('F'),
        createElement(type, props, ...kids) {
          const flat = kids.flat(Infinity).filter(c => c != null && c !== false);
          return typeof type === 'function' ? type({ ...(props ?? {}), children: flat }) : { type, props: props ?? {}, children: flat };
        },
        reset() { si = 0; ri = 0; },
        useState(init) { const i = si++; if (states.length <= i) states.push(typeof init === 'function' ? init() : init); return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
        useRef(init) { const i = ri++; if (refs.length <= i) refs.push({ current: init }); return refs[i]; },
        useEffect(fn) { effects.push(fn); },
        async flush() { for (const fn of effects.splice(0)) fn(); await new Promise(r => setTimeout(r, 15)); },
      };
      const find = (n, id) => (!n || typeof n !== 'object') ? null : n.props?.['data-testid'] === id ? n : (n.children ?? []).map(c => find(c, id)).find(Boolean) ?? null;
      const Button = ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] });
      const Problem = ({ error }) => ({ type: 'div', props: {}, children: [String(error)] });
      const rpcCalls = [];
      const call = async (method, payload) => {
        rpcCalls.push({ method, payload });
        if (method === 'terminal.list') return { terminals: [{ term_id: 't-ws', name: 'Shell 1', state: 'running', cols: 80, rows: 24 }] };
        return { ok: true };
      };

      const Drawer = createCockpitTerminalDrawer({ React: R, call, Button, Problem });
      Drawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-ime', kind: 'sandbox' }, onClose: () => {} });
      await R.flush();
      R.reset();
      const tree = Drawer({ t: TEXT.zh, workspace: { workspace_id: 'ws-ime', kind: 'sandbox' }, onClose: () => {} });
      await R.flush();

      const ime = find(tree, 'terminal-ime-input');
      assert.ok(ime && ime.type === 'textarea', 'mounts real hidden <textarea> for browser CJK IME activation');
      assert.ok(find(tree, 'terminal-cursor'), 'renders visible cursor inside terminal screen');

      // Simulate CJK IME composition + normal Enter keypress + mobile direct onInput!
      ime.props.onCompositionStart();
      ime.props.onKeyDown({ key: 'n', isComposing: true, preventDefault() {} }); // suppressed while composing
      const fakeTarget = { value: '中文测试' };
      ime.props.onCompositionEnd({ data: '中文测试', currentTarget: fakeTarget });
      assert.equal(fakeTarget.value, '', 'clears hidden textarea after IME commit');
      ime.props.onKeyDown({ key: 'Enter', preventDefault() {} });
      const mobileTarget = { value: 'abc' };
      ime.props.onInput({ currentTarget: mobileTarget });
      assert.equal(mobileTarget.value, '');

      assert.deepEqual(
        sentFrames.filter(f => f.type === 'input').map(f => f.data),
        ['中文测试', '\r', 'abc'],
        'all IME, Enter & mobile inputs stream directly over duplex WebSocket',
      );
      assert.equal(
        rpcCalls.filter(c => c.method === 'terminal.write').length,
        0,
        'zero terminal.write HTTP POST RPCs fired when WebSocket duplex is open',
      );
    } finally {
      globalThis.WebSocket = origWs;
      if (origLoc) Object.defineProperty(globalThis, 'location', origLoc);
      else delete globalThis.location;
    }
  });

  it('pvfBuildFrameUrl keeps Mode 5A /auth handoff intact with ?next= and PreviewDrawer switches to base_url after load', async () => {
    const authUrl = 'http://abcde123456789012345.localhost:45123/__agent-studio-preview/auth?code=tok123';
    assert.equal(
      pvfBuildFrameUrl(authUrl, '/dashboard?x=1'),
      'http://abcde123456789012345.localhost:45123/__agent-studio-preview/auth?code=tok123&next=%2Fdashboard%3Fx%3D1',
    );
    assert.equal(pvfBuildFrameUrl(authUrl, '/'), authUrl);

    const states = [];
    const refs = [];
    const effects = [];
    let si = 0, ri = 0;
    const R = {
      Fragment: Symbol('F'),
      createElement(type, props, ...kids) {
        const flat = kids.flat(Infinity).filter(c => c != null && c !== false);
        return typeof type === 'function' ? type({ ...(props ?? {}), children: flat }) : { type, props: props ?? {}, children: flat };
      },
      reset() { si = 0; ri = 0; },
      useState(init) { const i = si++; if (states.length <= i) states.push(typeof init === 'function' ? init() : init); return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
      useRef(init) { const i = ri++; if (refs.length <= i) refs.push({ current: init }); return refs[i]; },
      useEffect(fn) { effects.push(fn); },
      async flush() { for (const fn of effects.splice(0)) fn(); await new Promise(r => setTimeout(r, 0)); },
    };
    const find = (n, id) => (!n || typeof n !== 'object') ? null : n.props?.['data-testid'] === id ? n : (n.children ?? []).map(c => find(c, id)).find(Boolean) ?? null;
    const Button = ({ label, onClick, testId }) => ({ type: 'button', props: { onClick, 'data-testid': testId }, children: [label] });
    const Problem = ({ error }) => ({ type: 'div', props: {}, children: [String(error)] });
    const call = async m => {
      if (m === 'preview.list') return [];
      if (m === 'workspace.ports') return { ports: [] };
      if (m === 'preview.open') return {
        preview_id: 'abcde123456789012345', target_port: 5173, mode: 'isolated_domain',
        url: authUrl, base_url: 'http://abcde123456789012345.localhost:45123/',
      };
      return {};
    };
    const Drawer = createPreviewDrawer({ React: R, call, Button, Problem });
    let tree = Drawer({ t: TEXT.en, workspace: { workspace_id: 'ws-spa' }, onClose: () => {} });
    await R.flush();
    await find(tree, 'preview-open-submit').props.onClick();
    R.reset();
    tree = Drawer({ t: TEXT.en, workspace: { workspace_id: 'ws-spa' }, onClose: () => {} });
    const frame1 = find(tree, 'preview-embed-frame');
    assert.equal(frame1.props.src, authUrl, 'initial embed loads one-time handoff URL');
    frame1.props.onLoad();
    find(tree, 'preview-embed-reload').props.onClick();
    R.reset();
    tree = Drawer({ t: TEXT.en, workspace: { workspace_id: 'ws-spa' }, onClose: () => {} });
    const frame2 = find(tree, 'preview-embed-frame');
    assert.equal(frame2.props.src, 'http://abcde123456789012345.localhost:45123/', 'reload uses base_url instead of replaying consumed handoff code');
  });
});
