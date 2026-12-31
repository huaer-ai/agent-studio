// Wave G2 Mobile PWA UX & reliability regressions (UX-05).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMobileApprovalHttp } from './mobile-pwa.mjs';
import { MOBILE_REMOTE_JS } from './mobile-pwa-remote.mjs';
import { MOBILE_WORKFLOWS_JS } from './mobile-pwa-workflows.mjs';

describe('Wave G2 — Mobile PWA UX & Reliability Regressions (UX-05)', () => {
  it('UX-05a: combined /agent-studio-mobile/app.mjs compiles cleanly and enforces 12s AbortController timeout in rpc()', async () => {
    const http = createMobileApprovalHttp({
      notifyService: {},
      admit: () => ({ ok: true }),
    });
    let body = '';
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, h) { this.statusCode = code; Object.assign(this.headers, h || {}); },
      end(chunk) { body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''); },
    };
    http.handlePwa({ method: 'GET', url: '/agent-studio-mobile/app.mjs', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.doesNotThrow(() => new Function(body), 'combined mobile app.mjs must parse cleanly');
    assert.match(body, /new AbortController\(\)/, 'rpc() must create an AbortController');
    assert.match(body, /setTimeout\(\(\)\s*=>\s*ctrl\.abort\(\),\s*timeoutMs\)/, 'rpc() must bound hung requests with timeoutMs');
    assert.match(body, /async function rpc\(method,\s*payload\s*=\s*\{\},\s*timeoutMs\s*=\s*12000\)/, 'rpc() default timeout must be 12000ms');
    assert.match(body, /clearTimeout\(timer\)/, 'rpc() must clear its timeout timer in finally');
  });

  it('UX-05b: Mobile Workflows tab preserves focused form, disables busy buttons, and sends allow_head_drift on drift force-resume', () => {
    assert.match(MOBILE_WORKFLOWS_JS, /const formFocused = Boolean\(startEl\.contains\(document\.activeElement\)\);/);
    assert.match(MOBILE_WORKFLOWS_JS, /if \(!formFocused\)/);
    assert.match(MOBILE_WORKFLOWS_JS, /workflowState\.driftWfId\s*===\s*wf\.workflow_run_id/);
    assert.match(MOBILE_WORKFLOWS_JS, /resumeWorkflowDirect\(wf\.workflow_run_id,\s*true\)/);
    assert.match(MOBILE_WORKFLOWS_JS, /allow_head_drift:\s*true/);
    assert.match(MOBILE_WORKFLOWS_JS, /data-wf-review=.*workflowState\.busy \? ' disabled' : ''/);
    assert.match(MOBILE_WORKFLOWS_JS, /data-wf-cancel=.*workflowState\.busy \? ' disabled' : ''/);
  });

  it('UX-05c: Mobile Remote Run drawer preserves steerDraft, focus, and cursor selection across live refreshes', () => {
    assert.match(MOBILE_REMOTE_JS, /steerDraft:\s*''/);
    assert.match(MOBILE_REMOTE_JS, /const keepFocus = Boolean\(prevInp && document\.activeElement === prevInp\);/);
    assert.match(MOBILE_REMOTE_JS, /value="' \+ esc\(remoteState\.steerDraft\) \+ '"/);
    assert.match(MOBILE_REMOTE_JS, /newInp\.oninput = e => \{ remoteState\.steerDraft = e\.target\.value; \};/);
    assert.match(MOBILE_REMOTE_JS, /remoteState\.steerDraft = '';\s*\n\s*remoteState\.steerMsg = c\.steerSent;/);
  });
});
