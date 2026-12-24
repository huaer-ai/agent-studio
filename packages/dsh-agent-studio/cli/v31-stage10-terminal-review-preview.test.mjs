import test from 'node:test';
import assert from 'node:assert/strict';
import { taCreateBuffer, taFeed, taPlainText, taSplitLocalUrlSegments, taStripAnsi } from '../client/terminal-ansi.mjs';
import { cdrLoadReviewDraft, cdrSaveReviewDraft } from '../client/cockpit-diff-review.mjs';
import { listPrReviewThreads } from './pr-threads.mjs';
import { cprtFormatThreadsPrompt } from '../client/cockpit-pr-threads.mjs';
import { pvfFormatPreviewPrompt } from '../client/preview-feedback.mjs';

test('Stage 10: terminal-ansi handles alt-screen enter/exit and cursor positioning without losing main scrollback', () => {
  const buf = taCreateBuffer();
  taFeed(buf, 'main line 1\r\nmain line 2\r\n');
  taFeed(buf, '\x1b[?1049h\x1b[2;4HTUI_HEADER\x1b[1;1HTOP');
  assert.equal(buf.altActive, true);
  const altText = taPlainText(buf);
  assert.match(altText, /^TOP\n   TUI_HEADER/);

  // Exit alt-screen -> original main scrollback must be restored intact!
  taFeed(buf, '\x1b[?1049l');
  assert.equal(buf.altActive, false);
  const mainText = taPlainText(buf);
  assert.equal(mainText, 'main line 1\nmain line 2');
});

test('Stage 10: taStripAnsi cleans build logs and taSplitLocalUrlSegments extracts clickable preview ports', () => {
  const dirty = '\x1b[32m✓\x1b[0m Server ready at \x1b[36mhttp://127.0.0.1:5173/dashboard\x1b[0m\r\n';
  const clean = taStripAnsi(dirty);
  assert.equal(clean, '✓ Server ready at http://127.0.0.1:5173/dashboard\n');

  const segs = taSplitLocalUrlSegments('Listening on http://localhost:3000/app and http://0.0.0.0:8080 now');
  const ports = segs.filter(s => s.port).map(s => ({ text: s.text, port: s.port }));
  assert.deepEqual(ports, [
    { text: 'http://localhost:3000/app', port: 3000 },
    { text: 'http://0.0.0.0:8080', port: 8080 },
  ]);
});

test('Stage 10: cdrLoadReviewDraft and cdrSaveReviewDraft persist diff review comments across tab switches', () => {
  const mem = new Map();
  const prevStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: k => { mem.delete(k); },
  };
  try {
    assert.deepEqual(cdrLoadReviewDraft('ws-1'), []);
    const draft = [{ id: 'c1', path: 'src/a.js', lineNo: 12, body: 'Handle null case' }];
    cdrSaveReviewDraft('ws-1', draft);
    assert.deepEqual(cdrLoadReviewDraft('ws-1'), draft);
    assert.deepEqual(cdrLoadReviewDraft('ws-2'), []);
    cdrSaveReviewDraft('ws-1', []);
    assert.deepEqual(cdrLoadReviewDraft('ws-1'), []);
  } finally {
    globalThis.sessionStorage = prevStorage;
  }
});

test('Stage 10: listPrReviewThreads returns diff_hunk and cprtFormatThreadsPrompt formats per-thread diff context', async () => {
  const res = await listPrReviewThreads('owner', { binding_id: 'b1' }, {
    prReactions: { get: () => ({ binding_id: 'b1', provider: 'github', host: 'github.com', repo: 'org/app', pr_number: 7 }) },
    getCredentialProvider: () => ({ resolve: async () => 'ghp_test_token' }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{
                  id: 'th-1',
                  isResolved: false,
                  isOutdated: false,
                  path: 'src/auth.mjs',
                  line: 42,
                  comments: {
                    nodes: [{
                      id: 'cm-1',
                      body: 'Avoid leaking token in error message.',
                      diffHunk: '@@ -40,3 +40,3 @@\n- return err;\n+ return err.message;',
                      createdAt: '2026-12-24T09:00:00Z',
                      url: 'https://github.com/org/app/pull/7#discussion_r1',
                      author: { login: 'reviewer1' },
                    }],
                  },
                }],
              },
            },
          },
        },
      }),
    }),
  });
  assert.equal(res.threads.length, 1);
  assert.match(res.threads[0].diff_hunk, /\+ return err\.message;/);

  const singlePrompt = cprtFormatThreadsPrompt([res.threads[0]], { pr_number: 7 }, { includeResolved: true });
  assert.match(singlePrompt, /```diff/);
  assert.match(singlePrompt, /src\/auth\.mjs:L42/);
  assert.match(singlePrompt, /Avoid leaking token/);
});

test('Stage 10: pvfFormatPreviewPrompt embeds visual/DOM snapshot metadata cleanly', () => {
  const prompt = pvfFormatPreviewPrompt({
    preview: { target_port: 3000 },
    path: '/settings',
    viewport: 'mobile',
    snapshot: {
      frameSize: '390×520px',
      domTitle: 'Settings · App',
      headings: ['Account', 'Billing'],
      brokenImages: 1,
      textExcerpt: 'Profile settings panel',
    },
    note: 'Button overlaps on mobile',
  });
  assert.match(prompt, /### Visual \/ DOM Snapshot/);
  assert.match(prompt, /390×520px/);
  assert.match(prompt, /Broken images: 1/);
  assert.match(prompt, /Account \| Billing/);
  assert.match(prompt, /Button overlaps on mobile/);
});
