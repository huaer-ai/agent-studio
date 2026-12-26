import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { installClientAssets } from './assets.mjs';
import { TEXT } from './i18n.mjs';
import { EXTRA_ERRORS } from './error-text.mjs';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));

function assertNoCjk(val, keyPath) {
  if (typeof val === 'string') {
    assert.doesNotMatch(val, /[\u4e00-\u9fff]/, `EN i18n key ${keyPath} leaked CJK: ${val}`);
    return;
  }
  if (typeof val === 'function') {
    assert.doesNotMatch(val.toString(), /[\u4e00-\u9fff]/, `EN i18n fn ${keyPath} leaked CJK in source`);
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) assertNoCjk(v, `${keyPath}.${k}`);
  }
}

test('R30: all 5 client ESM/CSS assets compile cleanly, pass syntax checks, and stay within size budgets', () => {
  const routes = new Map();
  installClientAssets({
    webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } },
    admit: () => ({ principalId: 'release-check' }),
  });
  const expected = [
    ['/agent-studio-assets/styles.css', 100],
    ['/agent-studio-assets/i18n.mjs', 350],
    ['/agent-studio-assets/hosts-tab.mjs', 250],
    ['/agent-studio-assets/workspaces-tab.mjs', 1100],
    ['/agent-studio-assets/profiles-tab.mjs', 350],
  ];
  assert.equal(routes.size, expected.length);
  for (const [route, maxKb] of expected) {
    const handler = routes.get(route);
    assert.ok(handler, `missing route ${route}`);
    let status = 0;
    let body = '';
    handler({ method: 'GET', url: route, headers: {} }, {
      get statusCode() { return status; },
      set statusCode(v) { status = v; },
      setHeader() {},
      end(chunk) { body = String(chunk ?? ''); },
    });
    assert.equal(status, 200, `${route} did not return 200`);
    const kb = Buffer.byteLength(body, 'utf8') / 1024;
    assert.ok(kb > 1 && kb <= maxKb, `${route} size ${kb.toFixed(1)}KB outside (1, ${maxKb}]KB`);
    if (route.endsWith('.mjs')) {
      execFileSync(process.execPath, ['--input-type=module', '--check'], { input: body, stdio: ['pipe', 'pipe', 'pipe'] });
    }
  }
});

test('R30: TEXT.en/TEXT.zh & EXTRA_ERRORS maintain 100% key symmetry and zero CJK leaks in EN', () => {
  assert.deepEqual(Object.keys(TEXT.en).sort(), Object.keys(TEXT.zh).sort());
  assert.deepEqual(Object.keys(EXTRA_ERRORS.en).sort(), Object.keys(EXTRA_ERRORS.zh).sort());
  assertNoCjk(TEXT.en, 'TEXT.en');
  assertNoCjk(EXTRA_ERRORS.en, 'EXTRA_ERRORS.en');
});

test('R30: all production client .mjs/.js modules stay within the 450 non-blank line kernel-hygiene budget', () => {
  const files = fs.readdirSync(CLIENT_DIR).filter(f => /\.(mjs|js)$/.test(f) && !f.endsWith('.test.mjs'));
  for (const f of files) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, f), 'utf8');
    const nonBlank = src.split('\n').filter(line => line.trim().length > 0).length;
    assert.ok(nonBlank <= 450, `${f} has ${nonBlank} non-blank lines (limit 450)`);
  }
});
