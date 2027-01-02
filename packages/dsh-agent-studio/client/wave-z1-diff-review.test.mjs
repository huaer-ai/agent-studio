import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cdrgIsLineInRange, cdrgPickLineOrRange } from './cockpit-diff-range.mjs';
import { cdrDeliverPrompt, cdrFormatLocBadge, cdrFormatReviewPrompt } from './cockpit-diff-review.mjs';
import { rcBuildJudgePrompt } from './cockpit-race-compare.mjs';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));

test('Z1-A: Shift+Click multi-line range selection works for unified & split diffs and clamps snippets', () => {
  const unified = [
    { lineNo: 10, side: 'new', snippet: 'const a = 1;' },
    { lineNo: 11, side: 'new', snippet: 'const b = 2;' },
    { lineNo: 12, side: 'new', snippet: 'return a + b;' },
  ];
  const first = cdrgPickLineOrRange(null, { path: 'src/app.js', line: 10, side: 'new', snippet: 'const a = 1;' }, false, unified);
  assert.deepEqual(first, { path: 'src/app.js', line: 10, side: 'new', snippet: 'const a = 1;' });

  const ranged = cdrgPickLineOrRange(first, { path: 'src/app.js', line: 12, side: 'new', snippet: 'return a + b;' }, true, unified);
  assert.equal(ranged.line, 10);
  assert.equal(ranged.endLine, 12);
  assert.equal(ranged.snippet, 'const a = 1;\nconst b = 2;\nreturn a + b;');
  assert.equal(cdrgIsLineInRange(ranged, 'src/app.js', 'new', 11), true);
  assert.equal(cdrgIsLineInRange(ranged, 'src/app.js', 'old', 11), false);

  // Reverse Shift+Click on different file starts a fresh single-line selection
  const other = cdrgPickLineOrRange(first, { path: 'src/other.js', line: 5, side: 'new', snippet: 'x()' }, true, unified);
  assert.equal(other.endLine, undefined);
  assert.equal(other.line, 5);
});

test('Z1-A: cdrFormatReviewPrompt formats ranges, file-level comments, severity tags, and fenced code blocks', async () => {
  const prompt = cdrFormatReviewPrompt([
    { path: 'src/app.js', line: null, side: 'file', tag: 'refactor', body: 'Split helper into separate module.' },
    {
      path: 'src/app.js', line: 10, endLine: 12, side: 'new', tag: 'bug',
      snippet: 'const a = 1;\nconst b = 2;\nreturn a + b;',
      body: 'Handle overflow here.',
    },
  ]);
  assert.ok(prompt.includes('### `src/app.js`'));
  assert.ok(prompt.includes('**File comment**: [REFACTOR] Split helper into separate module.'));
  assert.ok(prompt.includes('**L10-L12**: [BUG] Handle overflow here.'));
  assert.ok(prompt.includes('```'));
  assert.equal(cdrFormatLocBadge({ line: 10, endLine: 12, side: 'new' }), 'L10-L12');
  assert.equal(cdrFormatLocBadge({ line: null, side: 'file' }), 'File');

  // Delivery mode forwarding ('steer' vs 'queue')
  let capturedMode = null;
  await cdrDeliverPrompt(async (_text, mode) => { capturedMode = mode ?? 'queue'; return { ok: true }; }, prompt, {}, null, 'steer');
  assert.equal(capturedMode, 'steer');
});

test('Wave Y1 P0-2, P1-1, P1-2 regressions: verifier_result verdict, pr.trigger_fix schema, and decoupled busy lock', () => {
  // P1-2: rcBuildJudgePrompt reads verifier_result.verdict
  const judge = rcBuildJudgePrompt(
    { prompt: 'Optimize cache' },
    [{ label: 'Codex', backend: 'codex', state: 'completed', diff_summary: { additions: 5, deletions: 1, total_files: 1 }, usage_summary: { cost_usd: 0.02 }, verifier_result: { verdict: 'pass' } }],
    false,
  );
  assert.ok(judge.includes('verdict=pass'), `expected verdict=pass, got: ${judge}`);

  // P1-1 & P0-2 static checks on multica-task-autonomy.mjs
  const src = fs.readFileSync(path.join(CLIENT_DIR, 'multica-task-autonomy.mjs'), 'utf8');
  assert.ok(src.includes("call('pr.trigger_fix', { binding_id: task.pr_binding_id })"), 'pr.trigger_fix must not pass unexpected reason field');
  assert.ok(src.includes('opSeqRef'), 'MulticaTaskAutonomy must decouple mutation opSeqRef from detail load reqSeqRef');
});
