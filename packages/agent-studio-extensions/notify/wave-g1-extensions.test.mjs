// Wave G1 extensions regressions: F2 (--no-renames protected-path diff) & UX-01 (Mobile PWA run.label XSS escape).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diffFilesSinceBase } from '../forge/pr-helpers.mjs';
import { MOBILE_REMOTE_JS } from './mobile-pwa-remote.mjs';

describe('Wave G1 — Extensions Security Regressions (F2 & UX-01)', () => {
  it('F2: diffFilesSinceBase disables git rename detection so renaming protected files cannot bypass I12', async () => {
    let capturedArgv = null;
    await diffFilesSinceBase({
      git: 'git',
      root: '/tmp',
      async run(argv) { capturedArgv = argv; return { exitCode: 0, stdout: 'a.txt\0' }; },
    }, 'abcdef1234', 'HEAD');
    assert.ok(capturedArgv.includes('--no-renames'));
    assert.ok(capturedArgv.includes('diff.renames=false'));
  });

  it('UX-01: Mobile PWA runs list escapes run.label before innerHTML interpolation', () => {
    assert.match(MOBILE_REMOTE_JS, /esc\(String\(r\.label\)\.slice\(0,\s*36\)\)/);
    assert.doesNotMatch(MOBILE_REMOTE_JS, /\+\s*String\(r\.label\)\.slice\(0,\s*36\)/);
  });
});
