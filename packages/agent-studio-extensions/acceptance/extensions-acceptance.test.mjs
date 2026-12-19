// Extensions subsystem acceptance suite (E20-E31, I12-I17).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripUnsafeText, redactForgeSecrets, findProtectedPathChanges } from '../forge/forge-sanitize.mjs';
import { validatePreviewPort, PreviewIsolationMode } from '../preview/preview-service.mjs';
import { parseCron } from '../automation/cron-parser.mjs';
import { parseVerifierVerdict } from '../automation/verifier-runner.mjs';
import { validatePushEndpoint, buildMinimalPushPayload } from '../notify/webpush-crypto.mjs';
import { assessApprovalRisk } from '../notify/im-adapters.mjs';

test('E20 & E21 & E22 & E23: M4 Forge sanitization, protected paths & policy guard (I12, I13)', () => {
  const clean = redactForgeSecrets(stripUnsafeText('\x1b[31m<!-- hide --> token ghp_123456789012345678901234567890123456\x1b[0m'));
  assert.doesNotMatch(clean, /ghp_/);
  assert.doesNotMatch(clean, /hide/);
  assert.deepEqual(findProtectedPathChanges(['.github/workflows/ci.yml', 'kernel.yaml', 'src/app.mjs']), ['.github/workflows/ci.yml', 'kernel.yaml']);
});

test('E24 & E25: M5 Zero-hole preview port guard & isolation modes (I14)', () => {
  assert.throws(() => validatePreviewPort(18080));
  assert.throws(() => validatePreviewPort(80));
  assert.equal(validatePreviewPort(3000), 3000);
  assert.equal(PreviewIsolationMode.isolatedDomain, 'isolated_domain');
  assert.equal(PreviewIsolationMode.cspSandbox, 'csp_sandbox');
});

test('E26 & E27 & E28 & E29: M6 Cron >=5m floor & fail-closed Verifier verdict parsing (I15, I16)', () => {
  assert.throws(() => parseCron('* * * * *'));
  assert.ok(parseCron('*/5 * * * *'));
  assert.equal(parseVerifierVerdict('no xml tag here').verdict, 'needs_human');
  assert.equal(parseVerifierVerdict('<verifier_verdict>{"verdict":"pass","summary":"ok"}</verifier_verdict>').verdict, 'pass');
});

test('E30 & E31: M7 WebPush SSRF guard, minimal payload & #162 high-risk approval gate (I17)', async () => {
  await assert.rejects(() => validatePushEndpoint('http://169.254.169.254/latest'));
  await assert.rejects(() => validatePushEndpoint('https://127.0.0.1/push'));
  assert.equal(await validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc', { lookup: async () => [{ address: '142.250.1.1', family: 4 }] }), 'https://fcm.googleapis.com/fcm/send/abc');
  const min = buildMinimalPushPayload({ run_id: 'r1', approval_id: 'a1', workspace_name: 'api', host_name: 'h1', tool_name: 'bash', command: 'SECRET=xyz' });
  assert.doesNotMatch(JSON.stringify(min), /SECRET/);
  assert.equal(assessApprovalRisk({ tool_name: 'bash', command: 'sudo rm -rf /' }).highRisk, true);
  assert.equal(assessApprovalRisk({ tool_name: 'bash', command: 'npm test' }).highRisk, false);
});
