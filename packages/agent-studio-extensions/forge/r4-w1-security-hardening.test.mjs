// R4 Wave 1 PR 2 security regression suite (extensions):
// SEC-P1-3 protected-path fail-closed & depth/quoting, SEC-P1-4 cumulative budget carryover on rebind,
// SEC-P1-5 Forge SHA/ID validation, Mode 5B header stripping, fast DST-safe cron, IM risk & Telegram anti-replay.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { diffFilesSinceBase } from './pr-helpers.mjs';
import { findProtectedPathChanges } from './forge-sanitize.mjs';
import { GitHubForgeAdapter } from './forge-adapter.mjs';
import { GitLabForgeAdapter } from './gitlab-adapter.mjs';
import { PrReactionService } from './pr-reactions.mjs';
import { sanitizeDownstreamHeaders } from '../preview/preview-proxy.mjs';
import { PreviewIsolationMode } from '../preview/preview-service.mjs';
import { parseCron } from '../automation/cron-parser.mjs';
import { assessApprovalRisk, verifyImCallbackRequest } from '../notify/im-adapters.mjs';
import { NotificationChannelKind } from '../notify/constants.mjs';

describe('R4 Wave 1 PR 2: extensions security hardening', () => {
  it('SEC-P1-3: diffFilesSinceBase fails closed on missing/invalid baseSha, uses -z without quotePath, and guards nested kernel files', async () => {
    const badShaHits = await diffFilesSinceBase({ git: 'git', root: '/r', run: async () => ({ exitCode: 0, stdout: '' }) }, '');
    assert.ok(findProtectedPathChanges(badShaHits).length > 0, 'empty baseSha must fail closed');
    const invalidShaHits = await diffFilesSinceBase({ git: 'git', root: '/r', run: async () => ({ exitCode: 0, stdout: '' }) }, '--flag');
    assert.ok(findProtectedPathChanges(invalidShaHits).length > 0, 'flag-like baseSha must fail closed');

    let capturedArgv = [];
    const files = await diffFilesSinceBase({
      git: 'git', root: '/r',
      run: async argv => {
        capturedArgv = argv;
        return { exitCode: 0, stdout: 'src/ok.mjs\0daemon/kernel.yaml\0packages/dsh-agent-studio/KERNEL.md\0.GitHub/Workflows/ci.yml\0' };
      },
    }, 'a'.repeat(40));
    assert.ok(capturedArgv.includes('core.quotePath=false'));
    assert.ok(capturedArgv.includes('-z'));
    const hits = findProtectedPathChanges(files);
    assert.deepEqual(hits, ['.GitHub/Workflows/ci.yml', 'daemon/kernel.yaml', 'packages/dsh-agent-studio/KERNEL.md']);
  });

  it('SEC-P1-4: PrReactionService.bind carries over cumulative auto_rounds_used across unbind + rebind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-pr-carry-'));
    const store = new Store(dir);
    try {
      const ts = now();
      store.db.prepare('INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?)')
        .run('h1', store.principal, 'box', 'ssh', 'box', '[]', HostState.ready, 1, ts, ts);
      store.db.prepare('INSERT INTO workspaces(workspace_id,principal_id,name,host_id,kind,remote_root,anchor_path,generation,state,tombstone,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)')
        .run('ws1', store.principal, 'w1', 'h1', EnvironmentKind.host, '/repo', join(dir, 'a1'), 1, EnvironmentState.ready, ts, ts);
      const ws = { workspace_id: 'ws1', host_id: 'h1', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: join(dir, 'a1') };
      const service = new PrReactionService({
        store,
        workspaces: { get: () => ws, list: () => [ws] },
        profiles: {}, daemons: {}, git: null, coordinator: { list: () => [], get: () => null },
        adapterFactory: () => ({
          fetchPullRequestSnapshot: async () => ({
            closed: false, unchanged: false, head_sha: 'a'.repeat(40), branch: 'feat/x',
            ci_state: 'failing', review_state: 'none', mergeable_state: 'clean', etag: '"e1"', failed_checks: [], feedback: [],
          }),
        }),
        pollTickMs: 60_000,
      });
      const b1 = await service.bind(store.principal, { environment_id: 'ws1', pr_url: 'https://github.com/org/repo/pull/10' });
      store.db.prepare('UPDATE pr_bindings SET auto_rounds_used=3 WHERE binding_id=?').run(b1.binding_id);
      await service.control(store.principal, b1.binding_id, { command: 'unbind' });
      const b2 = await service.bind(store.principal, { environment_id: 'ws1', pr_url: 'https://github.com/org/repo/pull/10' });
      assert.equal(b2.auto_rounds_used, 3, 'rebind after unbind must carry over cumulative auto_rounds_used');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SEC-P1-5: GitHub & GitLab adapters reject traversal SHAs and non-numeric pipeline/job IDs', async () => {
    const gh = new GitHubForgeAdapter(async ({ path }) => {
      if (path.endsWith('/pulls/1')) {
        return { status: 200, body: JSON.stringify({ state: 'open', head: { sha: '../../admin/users', ref: 'x' }, mergeable_state: 'clean' }) };
      }
      throw new Error(`must not call ${path}`);
    });
    await assert.rejects(
      () => gh.fetchPullRequestSnapshot({ host_id: 'h1', host: 'github.com', repo: 'org/repo', prNumber: 1 }),
      err => err?.code === 'forge-invalid-response',
    );

    const called = [];
    const gl = new GitLabForgeAdapter(async ({ path }) => {
      called.push(path);
      if (path.endsWith('/merge_requests/9')) {
        return { status: 200, body: JSON.stringify({ state: 'opened', sha: 'a'.repeat(40), source_branch: 'x', target_branch: 'main' }) };
      }
      if (path.endsWith('/pipelines')) {
        return { status: 200, body: JSON.stringify([{ id: '../evil', sha: 'a'.repeat(40), status: 'failed' }]) };
      }
      return { status: 200, body: '[]' };
    });
    await gl.fetchPullRequestSnapshot({ host_id: 'h1', host: 'gitlab.com', repo: 'org/repo', prNumber: 9 });
    assert.equal(called.some(p => p.includes('evil')), false, 'non-numeric GitLab pipeline ID must not be interpolated');
  });

  it('Mode 5B preview strips origin-wide headers (Clear-Site-Data, HSTS, Report-To, NEL, Service-Worker-Allowed)', () => {
    const out = sanitizeDownstreamHeaders({
      'content-type': 'text/html',
      'clear-site-data': '"cookies", "storage"',
      'strict-transport-security': 'max-age=31536000',
      'report-to': '{"group":"x"}',
      nel: '{"report_to":"x"}',
      'reporting-endpoints': 'x="https://evil"',
      'service-worker-allowed': '/',
      'accept-ch': 'Sec-CH-UA',
      'cross-origin-opener-policy': 'same-origin',
    }, { mode: PreviewIsolationMode.cspSandbox });
    for (const h of ['clear-site-data', 'strict-transport-security', 'report-to', 'nel', 'reporting-endpoints', 'service-worker-allowed', 'accept-ch', 'cross-origin-opener-policy']) {
      assert.equal(out[h], undefined, `${h} must be stripped in Mode 5B`);
    }
    assert.match(out['content-security-policy'], /^sandbox /);
  });

  it('Cron fast-skip evaluates sparse non-UTC schedule within milliseconds', () => {
    const t0 = Date.now();
    const next = parseCron('0 9 1 12 *', 'America/New_York').nextAfter(Date.UTC(2026, 0, 15, 0, 0));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `sparse cron nextAfter should finish fast, took ${elapsed}ms`);
    assert.equal(new Date(next).toISOString(), '2026-12-01T14:00:00.000Z');
  });

  it('IM risk detector flags expanded dangerous commands and Telegram webhook rejects stale message.date', () => {
    for (const cmd of [
      'git push -f origin main',
      'rm --recursive --force ./build',
      'chmod 0777 script.sh',
      'chmod a+rwx /var/data',
      'find . -name "*.tmp" -delete',
      'sh -c "id"',
      'python3 -c "import os"',
    ]) {
      assert.equal(assessApprovalRisk({ command: cmd }).highRisk, true, `expected highRisk for: ${cmd}`);
    }
    const nowMs = Date.UTC(2026, 11, 27, 15, 0, 0);
    const stale = verifyImCallbackRequest({
      kind: NotificationChannelKind.telegram,
      signingSecret: 'tg-secret',
      headers: { 'x-telegram-bot-api-secret-token': 'tg-secret' },
      rawBody: JSON.stringify({ update_id: 99, message: { message_id: 1, date: Math.floor(nowMs / 1000) - 9999, from: { id: 42 }, chat: { id: 1 }, text: '/status' } }),
      nowMs,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'timestamp-out-of-window');
  });
});
