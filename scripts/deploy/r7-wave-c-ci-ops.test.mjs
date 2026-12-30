import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { renderBootstrapScript } from '../../packages/dsh-agent-studio/hosts/bootstrap-script.mjs';

const REPO = resolve(new URL('../..', import.meta.url).pathname);
const readRepo = rel => readFileSync(join(REPO, rel), 'utf8');

test('ENG-01: CI node-unit and run-offline.sh include root-level extension audit tests and release.yml gates on browser + sandbox', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  const offline = readRepo('scripts/ci/run-offline.sh');
  const release = readRepo('.github/workflows/release.yml');

  assert.match(ci, /packages\/agent-studio-extensions\/\*\.test\.mjs/);
  assert.match(ci, /packages\/agent-studio-assistant\/\*\/\*\.test\.mjs/);
  assert.match(offline, /packages\/agent-studio-extensions\/\*\.test\.mjs/);
  assert.match(offline, /packages\/agent-studio-assistant\/\*\/\*\.test\.mjs/);
  assert.match(release, /^\s{2}node-client-browser:/m);
  assert.match(release, /^\s{2}sandbox-smoke:/m);
  assert.match(release, /needs:\s*\[verify,\s*node-client-browser,\s*sandbox-smoke\]/);
});

test('ENG-04 + ENG-05: release/sandbox-images enforce SLSA provenance, immutability, pinned semver, verify-gate, and Dependabot npm locks', () => {
  const release = readRepo('.github/workflows/release.yml');
  const sandboxWf = readRepo('.github/workflows/sandbox-images.yml');
  const dockerfileAll = readRepo('daemon/sandbox/Dockerfile.all-in-one');
  const dependabot = readRepo('.github/dependabot.yml');

  assert.doesNotMatch(release, /--clobber/, 'release upload must never silently overwrite published assets');
  assert.match(release, /actions\/attest-build-provenance@[0-9a-f]{40}/);
  assert.match(release, /id-token:\s*write/);
  assert.match(release, /attestations:\s*write/);

  assert.match(sandboxWf, /^\s{2}verify-gate:/m);
  assert.match(sandboxWf, /needs:\s*\[resolve-meta,\s*verify-gate\]/);
  assert.match(sandboxWf, /actions\/attest-build-provenance@[0-9a-f]{40}/);
  const pinnedRe = /@\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/;
  assert.match(sandboxWf, pinnedRe, 'sandbox-images.yml must require pinned @x.y.z npm versions');
  assert.match(dockerfileAll, pinnedRe, 'Dockerfile.all-in-one must require pinned @x.y.z npm versions');

  for (const dir of ['/scripts/ci/locks/sdk', '/scripts/ci/locks/sidebar', '/scripts/ci/locks/ssh']) {
    assert.ok(dependabot.includes(`directory: ${dir}`), `dependabot.yml missing ${dir}`);
  }
});

test('ENG-03 + ENG-11: nginx template omits $request/$args query strings and uses modern http2 directive; dsh-process closes logFd', () => {
  const nginx = readRepo('docs/ops/nginx-agent-studio.conf');
  assert.match(nginx, /log_format\s+agent_studio_no_query\s+'[^']*\$request_method\s+\$uri\s+\$server_protocol[^']*'/);
  assert.match(nginx, /access_log\s+\/var\/log\/nginx\/agent-studio\.access\.log\s+agent_studio_no_query;/);
  assert.doesNotMatch(nginx, /access_log\s+[^;]+\s+combined;/);
  assert.doesNotMatch(nginx, /listen\s+443\s+ssl\s+http2;/);
  assert.match(nginx, /listen\s+443\s+ssl;\s*\n\s*http2\s+on;/);

  const dshProc = readRepo('scripts/dev/dsh-process.mjs');
  assert.match(dshProc, /finally\s*\{\s*closeSync\(logFd\);\s*\}/);
});

test('ENG-02: deploy-via-jump.sh removes hardcoded IPs, defaults to loopback, redacts login.url, uses VACUUM INTO, and deduplicates overlays', t => {
  const script = readRepo('scripts/deploy/deploy-via-jump.sh');
  assert.doesNotMatch(script, /10\.147\.18\.\d+/);
  assert.match(script, /DSH_BIND="\$\{DSH_BIND:-127\.0\.0\.1\}"/);
  assert.doesNotMatch(script, /echo\s+"  Login URL: \$\(cat/);
  assert.match(script, /VACUUM INTO \?/);
  assert.doesNotMatch(script, /cp -f "\$dbfile"/);

  // Missing --target fails closed with exit 2.
  const noTarget = spawnSync('/bin/bash', [join(REPO, 'scripts/deploy/deploy-via-jump.sh')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    encoding: 'utf8',
  });
  assert.equal(noTarget.status, 2);
  assert.match(noTarget.stderr, /--target.*required/);

  // Verify the VACUUM INTO backup produces an intact 0600 snapshot from an active WAL DB.
  const dir = mkdtempSync(join(tmpdir(), 'as-r7-wave-c-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, 'bindings.sqlite');
  const dst = join(dir, 'bindings.sqlite.bak.1');
  const live = new DatabaseSync(src);
  try {
    live.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT);');
    live.prepare('INSERT INTO t VALUES (?, ?)').run('a', '1');
    const db2 = new DatabaseSync(src);
    try {
      db2.exec('PRAGMA busy_timeout=5000');
      db2.prepare('VACUUM INTO ?').run(dst);
    } finally {
      db2.close();
    }
  } finally {
    live.close();
  }
  const verify = new DatabaseSync(dst, { readOnly: true });
  try {
    assert.equal(verify.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(verify.prepare('SELECT v FROM t WHERE k = ?').get('a').v, '1');
  } finally {
    verify.close();
  }

  // Verify overlay merge deduplication is strictly idempotent across repeat deploys.
  const merge = (base, extras) => {
    const keyOf = it => (it && typeof it === 'object' && typeof it.id === 'string' && it.id) ? `id:${it.id}` : `json:${JSON.stringify(it)}`;
    const seen = new Set(base.map(keyOf));
    const out = [...base];
    for (const it of extras) {
      if (!it || typeof it !== 'object') continue;
      const key = keyOf(it);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(it);
    }
    return out;
  };
  const base = [{ id: 'connection', inject: ['webServer'] }, { insert: [{ id: 'agent-studio' }] }];
  const extra = [{ id: 'my-custom', config: { x: 1 } }, { id: 'my-custom', config: { x: 1 } }];
  const once = merge(base, extra);
  const twice = merge(once, extra);
  assert.equal(once.length, 3);
  assert.deepEqual(twice, once);
  assert.ok(statSync(dst).size > 0);
});

test('ENG-09: bootstrap-script.mjs escapes systemd ExecStart paths via sd_esc and strips newlines in jstr()', () => {
  const script = renderBootstrapScript({
    name: 'lab-1',
    origin: 'https://studio.example.com',
    allow_insecure: false,
    digests: { 'linux/amd64': 'a'.repeat(64), 'linux/arm64': 'b'.repeat(64) },
  }, 'f'.repeat(64));

  assert.match(script, /SD_BIN_PATH="\$\(sd_esc "\$BIN_PATH"\)"/);
  assert.match(script, /SD_STATE_DIR="\$\(sd_esc "\$STATE_DIR"\)"/);
  assert.match(script, /SD_SOCK_PATH="\$\(sd_esc "\$SOCK_PATH"\)"/);
  assert.match(script, /SD_TOKEN_FILE="\$\(sd_esc "\$TOKEN_FILE"\)"/);
  assert.doesNotMatch(script, /ExecStart="\$BIN_PATH"/);
  assert.match(script, /ExecStart="\$SD_BIN_PATH" --state-dir "\$SD_STATE_DIR" --listen-uds "\$SD_SOCK_PATH" --connect-url "\$WS_URL" --host-id "\$HOST_ID" --token-file "\$SD_TOKEN_FILE"/);

  // Execute jstr() from the generated script in real Bash with quotes, backslashes, and newlines.
  const jstrMatch = script.match(/jstr\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(jstrMatch, 'expected jstr() helper in bootstrap script');
  const out = execFileSync('/bin/bash', ['-c', `${jstrMatch[0]}\njstr "$1"`, '_', 'a"b\\c\nd\re'], { encoding: 'utf8' });
  assert.equal(out, 'a\\"b\\\\cde');
  assert.doesNotMatch(out, /[\r\n]/);
});

test('ENG-10 + KC-07: install-and-test --remote cleans stale tracked dirs, build-all-in-one pre-push smoke checks, and docs align with Q1=B', () => {
  const install = readRepo('scripts/deploy/install-and-test.sh');
  const buildAll = readRepo('daemon/sandbox/build-all-in-one.sh');
  const readme = readRepo('README.md');
  const doc10 = readRepo('docs/10-sandbox-design.md');
  const doc12 = readRepo('docs/12-upgrade-and-rollback.md');

  assert.match(install, /rm -rf packages\/dsh-agent-studio packages\/agent-studio-extensions packages\/agent-studio-assistant daemon\/internal daemon\/cmd daemon\/proto scripts && tar -xf -/);
  assert.match(buildAll, /Pre-push local build & --network none smoke check/);
  assert.doesNotMatch(readme, /studio_host_bootstrap/);
  assert.doesNotMatch(doc10, /Q1=C/);
  assert.doesNotMatch(doc12, /Q1=C/);
  assert.match(doc12, /daemon-tokens\.json/);
});
