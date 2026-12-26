// Wave 5 Multi-Agent Audit Remediation Regression Tests (Q-P1-2 & Q-P2-3):
// Verifies CI/CD least-privilege permissions, SHA-pinned actions, npm_packages validation,
// non-swallowed CLI smoke checks, release gate checks, and real Docker --network none smoke job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function assertAllActionsShaPinned(yamlText, fileName) {
  const usesLines = yamlText.split('\n').map(l => l.trim()).filter(l => l.startsWith('uses:') || l.startsWith('- uses:'));
  assert.ok(usesLines.length > 0, `${fileName} must contain actions`);
  for (const line of usesLines) {
    assert.match(line, /@[a-f0-9]{40}\b/, `${fileName} action must be SHA-pinned: ${line}`);
  }
}

test('Wave 5 Q-P1-2: sandbox-images.yml enforces least-privilege permissions, validates npm_packages & fails on broken CLIs', () => {
  const wf = readFileSync(resolve(REPO_ROOT, '.github/workflows/sandbox-images.yml'), 'utf8');
  assertAllActionsShaPinned(wf, 'sandbox-images.yml');

  // Top-level permissions must be read-only (packages: write scoped only to publish jobs)
  const beforeJobs = wf.split('\njobs:')[0];
  assert.match(beforeJobs, /permissions:\s*\n\s+contents:\s*read/);
  assert.doesNotMatch(beforeJobs, /packages:\s*write/);

  // npm_packages allowlist validation in both workflow and Dockerfile.all-in-one
  const re = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[0-9A-Za-z][0-9A-Za-z._-]*)?$/;
  assert.match(wf, /Refusing invalid npm package specifier/);
  for (const good of ['@anthropic-ai/claude-code', '@openai/codex', 'opencode-ai', '@openai/codex@0.2.1']) {
    assert.equal(re.test(good), true, `expected valid npm pkg: ${good}`);
  }
  for (const bad of ['--unsafe-perm', '-g', 'foo;id', 'https://evil.test/x.tgz', '../pkg', 'pkg$(whoami)']) {
    assert.equal(re.test(bad), false, `expected rejected npm pkg: ${bad}`);
  }

  // Smoke check must NOT swallow CLI --version failures via || true
  assert.doesNotMatch(wf, /--version 2>&1 \| head -n 1 \|\| true/);
  assert.match(wf, /ver_out="\$\("\$bin" --version 2>&1\)"/);

  // Dockerfile.all-in-one validates tokens and uses `-- "$@"`
  const df = readFileSync(resolve(REPO_ROOT, 'daemon/sandbox/Dockerfile.all-in-one'), 'utf8');
  assert.match(df, /Invalid npm package:/);
  assert.match(df, /npm install -g --no-audit --no-fund -- "\$@"/);

  // Verify POSIX /bin/sh executes the exact Dockerfile validation snippet cleanly
  execFileSync('/bin/sh', ['-c', `
    set -eu
    INSTALL_NPM_PKGS="@anthropic-ai/claude-code @openai/codex opencode-ai"
    set -- \${INSTALL_NPM_PKGS}
    [ "$#" -eq 3 ]
    for pkg in "$@"; do
      printf '%s' "\${pkg}" | grep -Eq '^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(@[0-9A-Za-z][0-9A-Za-z._-]*)?$'
    done
  `]);
});

test('Wave 5 Q-P1-2 & Q-P2-3: release.yml gates releases on docs/alignment/tests, ci.yml runs real Docker smoke & docs reflect Schema v19', () => {
  const rel = readFileSync(resolve(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
  assertAllActionsShaPinned(rel, 'release.yml');
  const relBeforeJobs = rel.split('\njobs:')[0];
  assert.match(relBeforeJobs, /permissions:\s*\n\s+contents:\s*read/);
  assert.doesNotMatch(relBeforeJobs, /contents:\s*write/);
  assert.match(rel, /scripts\/check_docs\.py/);
  assert.match(rel, /check_alignment\.py/);
  assert.match(rel, /make -C daemon test/);
  assert.match(rel, /sha256sum -c SHA256SUMS\.txt/);

  const ci = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assertAllActionsShaPinned(ci, 'ci.yml');
  assert.match(ci, /sandbox-smoke:/);
  assert.match(ci, /docker run --rm --network none/);

  const upgradeDoc = readFileSync(resolve(REPO_ROOT, 'docs/12-upgrade-and-rollback.md'), 'utf8');
  assert.match(upgradeDoc, /Schema v19/);
  assert.match(upgradeDoc, /state\.backup\.schedule/);
});
