import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  edApplyEgressRule, edCanQuickAllow, edCollectProfileDenied, edDetectProfileProxy,
  edIsSafePublicHostname, edValidateProxyUrl,
} from '../client/egress-denied-card.mjs';
import { ONBOARDING } from '../client/onboarding-text.mjs';
import { installClientAssets } from '../client/assets.mjs';

test('v3.2: edIsSafePublicHostname & edCanQuickAllow enforce I1 public-domain boundary', () => {
  assert.equal(edIsSafePublicHostname('registry.npmjs.org'), true);
  assert.equal(edIsSafePublicHostname('API.GitHub.COM.'), true);
  assert.equal(edIsSafePublicHostname('localhost'), false);
  assert.equal(edIsSafePublicHostname('127.0.0.1'), false);
  assert.equal(edIsSafePublicHostname('169.254.169.254'), false);
  assert.equal(edIsSafePublicHostname('::1'), false);
  assert.equal(edIsSafePublicHostname('printer.local'), false);
  assert.equal(edIsSafePublicHostname('db.internal'), false);
  assert.equal(edIsSafePublicHostname('agent-studio.egress'), false);
  assert.equal(edIsSafePublicHostname('*.example.com'), false);
  assert.equal(edIsSafePublicHostname('singlelabel'), false);

  assert.equal(edCanQuickAllow({ host: 'pypi.org', reason: 'denied', count: 3 }), true);
  assert.equal(edCanQuickAllow({ host: 'pypi.org', reason: 'ssrf-blocked', count: 1 }), false);
  assert.equal(edCanQuickAllow({ host: 'api.openai.com', reason: 'use-llm-gateway', count: 1 }), false);
  assert.equal(edCanQuickAllow({ host: '10.0.0.5', reason: 'denied', count: 2 }), false);
});

test('v3.2: edDetectProfileProxy & edValidateProxyUrl detect proxy and reject embedded credentials', () => {
  assert.equal(edValidateProxyUrl('http://127.0.0.1:10080'), 'http://127.0.0.1:10080');
  assert.equal(edValidateProxyUrl('https://proxy.corp.example:8443'), 'https://proxy.corp.example:8443');
  assert.equal(edValidateProxyUrl('http://user:secret@127.0.0.1:10080'), null);
  assert.equal(edValidateProxyUrl('socks5://127.0.0.1:1080'), null);

  assert.deepEqual(edDetectProfileProxy({
    egress_rules: [
      { match: 'github.com', action: 'upstream_proxy', upstream: 'http://127.0.0.1:10080', credential_ref: 'PROXY_CRED' },
      { match: '*', action: 'deny' },
    ],
  }), { upstream: 'http://127.0.0.1:10080', credential_ref: 'PROXY_CRED' });

  assert.deepEqual(edDetectProfileProxy({
    egress_rules: [{ match: '*', action: 'deny' }],
    backends: { agy: { env: { HTTPS_PROXY: 'http://127.0.0.1:10080' } } },
  }), { upstream: 'http://127.0.0.1:10080', credential_ref: '' });
});

test('v3.2: edApplyEgressRule inserts before wildcard, deduplicates, and preserves credential_ref', () => {
  const base = {
    egress_rules: [
      { match: 'github.com', action: 'direct' },
      { match: '*', action: 'deny' },
      { match: 'pypi.org', action: 'deny' },
    ],
  };

  const directDoc = edApplyEgressRule(base, 'PYPI.ORG.', 'direct');
  assert.deepEqual(directDoc.egress_rules, [
    { match: 'github.com', action: 'direct' },
    { match: 'pypi.org', action: 'direct' },
    { match: '*', action: 'deny' },
  ]);

  const proxyDoc = edApplyEgressRule(directDoc, 'pypi.org', 'upstream_proxy', 'http://127.0.0.1:10080', 'PROXY_CRED');
  assert.deepEqual(proxyDoc.egress_rules, [
    { match: 'github.com', action: 'direct' },
    { match: 'pypi.org', action: 'upstream_proxy', upstream: 'http://127.0.0.1:10080', credential_ref: 'PROXY_CRED' },
    { match: '*', action: 'deny' },
  ]);

  // Empty profile creates catch-all deny automatically
  const freshDoc = edApplyEgressRule({}, 'registry.npmjs.org', 'direct');
  assert.deepEqual(freshDoc.egress_rules, [
    { match: 'registry.npmjs.org', action: 'direct' },
    { match: '*', action: 'deny' },
  ]);

  assert.throws(() => edApplyEgressRule(base, '127.0.0.1', 'direct'));
  assert.throws(() => edApplyEgressRule(base, 'pypi.org', 'upstream_proxy', 'http://u:p@127.0.0.1:10080'));
});

test('v3.2: edCollectProfileDenied aggregates per-profile denied public domains newest-first', () => {
  const profile = { profile_id: 'p1', hosts: ['h1'] };
  const hosts = [{ host_id: 'h1', profile_id: 'p1' }, { host_id: 'h2', profile_id: 'p1' }, { host_id: 'h3', profile_id: 'p2' }];
  const egressMap = {
    h1: {
      recent_denied: [
        { host: 'pypi.org', reason: 'denied', timestamp: '2026-12-24T10:00:00Z', count: 2 },
        { host: '10.0.0.1', reason: 'ssrf-blocked', timestamp: '2026-12-24T10:05:00Z', count: 1 },
      ],
    },
    h2: {
      recent_denied: [
        { host: 'pypi.org', reason: 'denied', timestamp: '2026-12-24T10:02:00Z', count: 3 },
        { host: 'crates.io', reason: 'denied', timestamp: '2026-12-24T10:03:00Z', count: 1 },
      ],
    },
    h3: {
      recent_denied: [{ host: 'other.example.com', reason: 'denied', timestamp: '2026-12-24T10:09:00Z', count: 5 }],
    },
  };
  const out = edCollectProfileDenied(profile, hosts, egressMap);
  assert.deepEqual(out.map(x => [x.host, x.count, x.timestamp]), [
    ['crates.io', 1, '2026-12-24T10:03:00Z'],
    ['pypi.org', 5, '2026-12-24T10:02:00Z'],
  ]);
});

test('v3.2: EN/ZH copy parity & 5-asset ESM bundling compile cleanly with egress-denied-card inlined', () => {
  for (const key of Object.keys(ONBOARDING.en)) {
    assert.ok(key in ONBOARDING.zh, `missing zh key ${key}`);
  }
  const routes = new Map();
  installClientAssets({
    webServer: { register: r => { routes.set(r.path, r.handler); return () => {}; } },
    admit: () => true,
  });
  assert.equal(routes.size, 5);
  for (const path of ['/agent-studio-assets/workspaces-tab.mjs', '/agent-studio-assets/profiles-tab.mjs', '/agent-studio-assets/hosts-tab.mjs', '/agent-studio-assets/i18n.mjs']) {
    let body = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(buf) { body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); },
    };
    routes.get(path)({ method: 'GET' }, res);
    assert.equal(res.statusCode, 200, `asset ${path} returned ${res.statusCode}`);
    const tmp = join(tmpdir(), `as-v32-${process.pid}-${path.split('/').pop()}`);
    writeFileSync(tmp, body);
    try { execFileSync('node', ['--check', tmp]); } finally { unlinkSync(tmp); }
  }
});
