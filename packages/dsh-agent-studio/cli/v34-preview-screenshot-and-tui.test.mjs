import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { capturePreviewScreenshot, isAllowedCaptureUrl } from './preview-screenshot.mjs';
import { dispatchPreviewRpc } from './preview-rpc.mjs';
import { pvfFormatPreviewPrompt } from '../client/preview-feedback.mjs';
import {
  taCreateBuffer, taEncodeKeyEvent, taFeed, taPlainText, taRenderSpans, taResize, taSpanStyle, taWrapPaste,
} from '../client/terminal-ansi.mjs';

function makeHttpTargetStream(onRequest) {
  let reqRaw = '';
  let replied = false;
  const stream = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      reqRaw += chunk.toString('utf8');
      if (!replied && reqRaw.includes('\r\n\r\n')) {
        replied = true;
        const resp = onRequest(reqRaw);
        queueMicrotask(() => {
          this.push(Buffer.from(resp, 'utf8'));
          this.push(null);
        });
      }
      cb();
    },
  });
  return stream;
}

test('isAllowedCaptureUrl enforces airtight loopback-port SSRF allowlist', () => {
  assert.equal(isAllowedCaptureUrl('http://127.0.0.1:41234/', 41234), true);
  assert.equal(isAllowedCaptureUrl('http://127.0.0.1:41234/app.js?v=1', 41234), true);
  assert.equal(isAllowedCaptureUrl('data:image/png;base64,abc', 41234), true);
  assert.equal(isAllowedCaptureUrl('blob:http://127.0.0.1:41234/xyz', 41234), true);
  assert.equal(isAllowedCaptureUrl('about:blank', 41234), true);

  // Blocked targets (different local port, dsh port, localhost, metadata, LAN, internet, file)
  assert.equal(isAllowedCaptureUrl('http://127.0.0.1:3091/', 41234), false);
  assert.equal(isAllowedCaptureUrl('http://localhost:41234/', 41234), false);
  assert.equal(isAllowedCaptureUrl('http://169.254.169.254/latest/meta-data/', 41234), false);
  assert.equal(isAllowedCaptureUrl('http://10.147.18.30:3091/', 41234), false);
  assert.equal(isAllowedCaptureUrl('https://example.com/pixel.png', 41234), false);
  assert.equal(isAllowedCaptureUrl('file:///etc/passwd', 41234), false);
  assert.equal(isAllowedCaptureUrl('javascript:alert(1)', 41234), false);
  assert.equal(isAllowedCaptureUrl('', 41234), false);
});

test('capturePreviewScreenshot enforces principal isolation and graceful no-chromium fallback', async () => {
  const session = { preview_id: 'pv-1', principal_id: 'owner-1', environment_id: 'ws-1', target_port: 5173 };
  const previews = {
    resolveForProxy: id => (id === 'pv-1' ? { status: 200, session } : { status: 404, code: 'preview-not-found' }),
    openTargetStream: async () => { throw new Error('should not open stream'); },
  };
  await assert.rejects(
    () => capturePreviewScreenshot('other-owner', { preview_id: 'pv-1' }, { previews, chromiumBin: null }),
    err => err?.code === 'preview-not-found',
  );
  const fallback = await capturePreviewScreenshot('owner-1', { preview_id: 'pv-1', viewport: 'mobile' }, { previews, chromiumBin: null });
  assert.equal(fallback.available, false);
  assert.equal(fallback.reason, 'chromium-not-found');
  assert.equal(fallback.width, 390);
  assert.equal(fallback.height, 844);
});

test('capturePreviewScreenshot tunnels through ephemeral loopback bridge, strips cookies & closes bridge after capture', async () => {
  const seenReqs = [];
  const session = { preview_id: 'pv-2', principal_id: 'owner-1', environment_id: 'ws-2', target_port: 8123 };
  const previews = {
    resolveForProxy: id => (id === 'pv-2' ? { status: 200, session } : { status: 404 }),
    openTargetStream: async () => makeHttpTargetStream(raw => {
      seenReqs.push(raw);
      const html = '<h1>Hello Sandbox Preview</h1>';
      return [
        'HTTP/1.1 200 OK',
        'Content-Type: text/html; charset=utf-8',
        'Set-Cookie: leaked=1; Path=/',
        `Content-Length: ${Buffer.byteLength(html)}`,
        'Connection: close',
        '',
        html,
      ].join('\r\n');
    }),
  };

  let capturedPort = 0;
  const out = await capturePreviewScreenshot('owner-1', { preview_id: 'pv-2', path: '/demo?x=1', viewport: 'tablet' }, {
    previews,
    chromiumBin: '/fake/chromium',
    captureImpl: async ({ localPort, path, width, height, mobile }) => {
      capturedPort = localPort;
      assert.equal(path, '/demo?x=1');
      assert.equal(width, 768);
      assert.equal(height, 1024);
      assert.equal(mobile, false);
      const res = await fetch(`http://127.0.0.1:${localPort}${path}`, {
        headers: { cookie: 'dsh=secret', authorization: 'Bearer tok' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('set-cookie'), null);
      const body = await res.text();
      assert.match(body, /Hello Sandbox Preview/);
      return {
        mime_type: 'image/png',
        bytes: 1234,
        data_url: 'data:image/png;base64,iVBORw0KGgo=',
        dom_title: 'Sandbox Demo',
        headings: ['Hello Sandbox Preview'],
        broken_images: 0,
        text_excerpt: 'Hello Sandbox Preview',
        console_errors: [{ kind: 'console', message: 'TypeError: boom' }],
        blocked_external_requests: 2,
      };
    },
  });

  assert.equal(out.available, true);
  assert.equal(out.width, 768);
  assert.equal(out.bytes, 1234);
  assert.equal(out.console_errors.length, 1);
  assert.equal(out.blocked_external_requests, 2);
  assert.equal(seenReqs.length, 1);
  assert.match(seenReqs[0], /^GET \/demo\?x=1 HTTP\/1\.1\r\n/);
  assert.match(seenReqs[0], /\r\nhost: 127\.0\.0\.1:8123\r\n/i);
  assert.doesNotMatch(seenReqs[0], /dsh=secret|Bearer tok/i);

  // Ephemeral bridge MUST be closed immediately after capture completes.
  await assert.rejects(() => fetch(`http://127.0.0.1:${capturedPort}/`), /fetch failed|ECONNREFUSED/);
});

test('dispatchPreviewRpc routes preview.screenshot cleanly', async () => {
  const previews = { resolveForProxy: () => ({ status: 404, code: 'preview-not-found' }) };
  await assert.rejects(
    () => dispatchPreviewRpc('preview.screenshot', { preview_id: 'missing', viewport: 'desktop' }, undefined, 'owner-1', { previews }),
    err => err?.code === 'preview-not-found',
  );
});

test('pvfFormatPreviewPrompt includes headless screenshot metadata and server console errors', () => {
  const prompt = pvfFormatPreviewPrompt({
    preview: { target_port: 5173 },
    path: '/dashboard',
    viewport: 'mobile',
    snapshot: {
      dataUrl: 'data:image/png;base64,AAAA',
      mimeType: 'image/png',
      bytes: 42000,
      width: 390,
      height: 844,
      domTitle: 'Dashboard',
      headings: ['Overview'],
      brokenImages: 1,
      blockedExternal: 3,
      consoleErrors: [{ kind: 'exception', message: 'ReferenceError: chart is not defined' }],
    },
    note: 'Header overflows on mobile',
  });
  assert.match(prompt, /Headless screenshot captured: 390×844px \(41 KB image\/png\)/);
  assert.match(prompt, /Broken images: 1/);
  assert.match(prompt, /Blocked external subresources.*: 3/);
  assert.match(prompt, /ReferenceError: chart is not defined/);
  assert.match(prompt, /Header overflows on mobile/);
});

test('terminal-ansi supports colon TrueColor, italic/underline/inverse/strike, DECSTBM scroll regions, IL/DL/ICH/ECH & bracketed paste', () => {
  const buf = taCreateBuffer();
  // Colon-delimited TrueColor + italic + underline + inverse + strike
  taFeed(buf, '\x1b[38:2:255:128:0;3;4;7;9mHI\x1b[0m');
  const spans = taRenderSpans(buf);
  assert.equal(spans[0][0].text, 'HI');
  assert.equal(spans[0][0].fg, 'rgb(255,128,0)');
  assert.equal(spans[0][0].italic, true);
  assert.equal(spans[0][0].underline, true);
  assert.equal(spans[0][0].inverse, true);
  assert.equal(spans[0][0].strike, true);
  const css = taSpanStyle(spans[0][0]);
  assert.equal(css.backgroundColor, 'rgb(255,128,0)');
  assert.equal(css.color, '#0d1117');
  assert.equal(css.fontStyle, 'italic');
  assert.equal(css.textDecoration, 'underline line-through');

  // DECSTBM scroll region (rows 2..4) preserves header row 1 and footer row 5
  const tui = taCreateBuffer();
  taFeed(tui, '\x1b[?1049hHEADER\r\nR2\r\nR3\r\nR4\r\nFOOTER');
  taFeed(tui, '\x1b[2;4r\x1b[4;1H\nR5');
  assert.equal(taPlainText(tui), 'HEADER\nR3\nR4\nR5\nFOOTER');

  // Reverse index ESC M at top of scroll region scrolls region down
  taFeed(tui, '\x1b[2;1H\x1bMTOP2');
  assert.equal(taPlainText(tui), 'HEADER\nTOP2\nR3\nR4\nFOOTER');

  // ICH (@) and ECH (X)
  const ed = taCreateBuffer();
  taFeed(ed, 'ABCD\x1b[2G\x1b[2@xy\x1b[4G\x1b[1X');
  assert.equal(taPlainText(ed), 'Axy CD');

  // Bracketed paste (2004) & DECCKM app cursor keys (?1h)
  assert.equal(taWrapPaste('line1\nline2', tui), 'line1\nline2');
  assert.equal(taEncodeKeyEvent({ key: 'ArrowUp' }, tui), '\x1b[A');
  taFeed(tui, '\x1b[?2004h\x1b[?1h');
  assert.equal(taWrapPaste('a\x1b[201~b', tui), '\x1b[200~ab\x1b[201~');
  assert.equal(taEncodeKeyEvent({ key: 'ArrowUp' }, tui), '\x1bOA');
  taFeed(tui, '\x1b[?2004l\x1b[?1l');
  assert.equal(taEncodeKeyEvent({ key: 'ArrowUp' }, tui), '\x1b[A');
});

test('terminal-ansi VT100 DECAWM deferred auto-wrap handles bash readline long lines without col-0 overwrite', () => {
  const prompt = 'agent@01f1682928a3:/workspace$ '; // 31 cols

  // 1. GNU readline char-by-char wrap at cols=77 (`- \r` forces xenl wrap onto row 1 col 0)
  const b1 = taCreateBuffer({ cols: 77, rows: 21 });
  taFeed(b1, `\x1b[?2004h${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls - \rla src tests\r\nTERMINAL_COLS_FIX_OK\r\n21 77\r\n`);
  assert.equal(
    taPlainText(b1),
    [
      `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -`,
      'la src tests',
      'TERMINAL_COLS_FIX_OK',
      '21 77',
    ].join('\n'),
  );

  // 2. Coalesced chunk wrap (`-l` followed by `\rla src tests` on row 1)
  const b2 = taCreateBuffer({ cols: 77, rows: 21 });
  taFeed(b2, `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -l\rla src tests\r\nOK`);
  assert.equal(
    taPlainText(b2),
    `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -\nla src tests\nOK`,
  );

  // 3. Whole-line write without explicit CR/LF wraps cleanly at cols=77
  const b3 = taCreateBuffer({ cols: 77, rows: 21 });
  taFeed(b3, `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -la src tests\r\nDONE`);
  assert.equal(
    taPlainText(b3),
    `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -\nla src tests\nDONE`,
  );

  // 4. Exact-width line + CRLF must NOT emit a spurious blank line (xenl deferred wrap)
  const b4 = taCreateBuffer({ cols: 10, rows: 6 });
  taFeed(b4, '1234567890\r\nNEXT');
  assert.equal(taPlainText(b4), '1234567890\nNEXT');

  // 5. GNU readline backspace across wrap boundary (col 77 -> col 76, and col 78 -> col 77)
  const b5 = taCreateBuffer({ cols: 77, rows: 21 });
  taFeed(b5, `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls - \r`);
  const cuf76 = '\x1b[C'.repeat(76);
  taFeed(b5, `\x1b[A${cuf76}\x1b[K\r\n\r\x1b[K\x1b[A${cuf76}`);
  assert.equal(taPlainText(b5), `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls`);
  taFeed(b5, '-l');
  assert.equal(taPlainText(b5), `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -\nl`);
  taFeed(b5, '\r\x1b[K');
  assert.equal(taPlainText(b5), `${prompt}echo TERMINAL_COLS_FIX_OK && stty size && ls -`);

  // 6. DECAWM off (?7l) clamps at right margin; ?7h re-enables wrap; taResize updates width; tab clamps
  const b6 = taCreateBuffer({ cols: 5, rows: 4 });
  taFeed(b6, '\x1b[?7lABCDEF\r\n\x1b[?7h123456');
  assert.equal(taPlainText(b6), 'ABCDF\n12345\n6');
  taResize(b6, 8, 6);
  taFeed(b6, '\r\nA\tB');
  assert.equal(b6.cols, 8);
  assert.equal(b6.lines[b6.row].map(c => c.ch).join(''), 'A      B');
});
