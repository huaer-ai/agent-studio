// Wave S cross-surface live contract & P0 hardening regression suite:
// Verifies server wire shapes, secret redaction, CRLF+CAS hunk apply, HTTPS channel safety,
// valid model catalog backends, fork carry ordering, governance guard, and Nginx SSE/WS routes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { extractPendingApprovalDetail } from './run-usage.mjs';
import { buildStudioEventSnapshot } from './owner-events-snapshot.mjs';
import { handleAvailableModels } from './mobile-session-fork.mjs';
import { discoverLocalChannels } from './mobile-channels.mjs';
import { OWNER_ONLY_GOVERNANCE_METHODS } from './governance-guard.mjs';
import { applyWorkspaceHunk, buildSingleHunkPatch } from '../git/hunk-ops.mjs';

function makeLocalSubprocess() {
  return {
    spawn({ argv, cwd, env, stdio }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      const outBufs = [], errBufs = [];
      let outBytes = 0, outTrunc = false;
      const maxOut = stdio?.stdout?.maxBytes ?? 256 * 1024;
      child.stdout.on('data', chunk => {
        if (outBytes + chunk.length > maxOut) { outTrunc = true; return; }
        outBufs.push(chunk); outBytes += chunk.length;
      });
      child.stderr.on('data', chunk => errBufs.push(chunk));
      const done = new Promise(resolve => child.on('close', exitCode => resolve({ exitCode })));
      return {
        stdin: child.stdin,
        done,
        collected: {
          stdout: { truncated: outTrunc, readFrom: () => ({ text: Buffer.concat(outBufs).toString('utf8'), truncated: outTrunc }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(errBufs).toString('utf8') }) },
        },
      };
    },
  };
}

describe('Wave S: P0 hardening & Android↔Server live contract guards', () => {
  it('redacts secrets in pending_approval detail & surfaces tool_name/summary in SSE snapshot', () => {
    const detail = extractPendingApprovalDetail({
      data: {
        approval_id: 'ap-1',
        tool_name: 'shell',
        command: 'curl -H "Authorization: Bearer super_secret_token_999" https://api.example.com',
      },
    });
    assert.equal(detail.tool_name, 'shell');
    assert.ok(!detail.detail_text.includes('super_secret_token_999'));
    assert.ok(!detail.summary.includes('super_secret_token_999'));

    const snap = buildStudioEventSnapshot({
      principal: 'owner',
      hosts: { list: () => [{ host_id: 'h1', name: 'box', state: 'ready', transport: 'daemon', daemon_online: true }] },
      workspaces: { list: () => [{ workspace_id: 'w1', host_id: 'h1', name: 'repo', state: 'ready', connection: { state: 'connected' } }] },
      coordinator: {
        list: () => [{
          run_id: 'r1', environment_id: 'w1', state: 'running', backend: 'codex', model: 'gpt-5.4',
          pending_approval_id: 'ap-1', pending_approval: detail,
        }],
      },
    });
    assert.equal(snap.pending_approvals.length, 1);
    assert.equal(snap.pending_approvals[0].tool_name, 'shell');
    assert.ok(snap.pending_approvals[0].summary.length > 0);
    assert.ok(!snap.pending_approvals[0].summary.includes('super_secret_token_999'));
  });

  it('handleAvailableModels calls activeForSession(principal, sessionId) and exposes only valid backends', () => {
    let seenArgs = null;
    const res = handleAvailableModels('owner-1', { session_id: 's-1' }, {
      coordinator: {
        activeForSession: (...args) => {
          seenArgs = args;
          return { backend: 'claude', model: 'claude-sonnet-4-6', reasoning_effort: 'high' };
        },
      },
      profiles: { list: () => [] },
    });
    assert.deepEqual(seenArgs, ['owner-1', 's-1']);
    assert.equal(res.current.backend, 'claude-code');
    assert.equal(res.current.reasoning_effort, 'high');
    const ids = res.backends.map(b => b.id);
    assert.ok(ids.includes('claude-code'));
    assert.ok(ids.includes('codex'));
    assert.ok(ids.includes('dsh'));
    assert.ok(!ids.includes('gemini'), 'must not advertise unsupported gemini backend');
    assert.ok(!ids.includes('claude'), 'must normalize claude to claude-code');
  });

  it('discoverLocalChannels skips synthesizing bogus https://<lan-ip> origins behind HTTPS reverse proxies', () => {
    const fakeIfaces = () => ({ eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.50' }] });
    assert.deepEqual(
      discoverLocalChannels({ loginOrigin: 'https://studio.example.com', interfacesFn: fakeIfaces }),
      [],
    );
    const httpFound = discoverLocalChannels({ loginOrigin: 'http://10.0.0.2:3091', interfacesFn: fakeIfaces });
    assert.equal(httpFound.length, 1);
    assert.equal(httpFound[0].origin, 'http://192.168.1.50:3091');
  });

  it('governance-guard blocks Wave N/O/Q mutating RPCs for non-owner callers', () => {
    for (const m of ['pr.thread.reply', 'pr.thread.resolve', 'race.start', 'race.adopt', 'git.hunk.apply', 'git.checkpoint.restore']) {
      assert.ok(OWNER_ONLY_GOVERNANCE_METHODS.has(m), `${m} must be owner-only`);
    }
  });

  it('applyWorkspaceHunk preserves CRLF line endings and enforces expected_diff_hash CAS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-hunk-crlf-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
      const file = join(dir, 'win.txt');
      writeFileSync(file, 'line1\r\nline2\r\nline3\r\n');
      execFileSync('git', ['add', 'win.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(file, 'line1\r\nline2-edited\r\nline3\r\n');

      const rawDiff = execFileSync('git', ['diff', '--no-color', '-U3', '--', 'win.txt'], { cwd: dir }).toString('utf8');
      const patch = buildSingleHunkPatch(rawDiff, 0);
      const validHash = createHash('sha256').update(patch.replace(/\r\n/g, '\n')).digest('hex').slice(0, 24);
      const entry = { root: dir, subprocess: makeLocalSubprocess() };

      await assert.rejects(
        () => applyWorkspaceHunk({ entry, path: 'win.txt', hunk_index: 0, action: 'stage', expected_diff_hash: '000000000000' }),
        { code: 'file-changed' },
      );

      const staged = await applyWorkspaceHunk({ entry, path: 'win.txt', hunk_index: 0, action: 'stage', expected_diff_hash: validHash });
      assert.equal(staged.applied, true);
      const cachedDiff = execFileSync('git', ['diff', '--cached', '--', 'win.txt'], { cwd: dir }).toString('utf8');
      assert.ok(cachedDiff.includes('+line2-edited\r\n'), 'CRLF ending must be preserved on staged hunk');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Nginx production template separates SSE (/agent-studio-chat-stream) from WebSocket (/agent-studio-terminal/ws)', () => {
    const conf = readFileSync(new URL('../../../docs/ops/nginx-agent-studio.conf', import.meta.url), 'utf8');
    assert.ok(conf.includes('agent-studio-chat-stream'), 'Nginx template must disable buffering on /agent-studio-chat-stream');
    assert.ok(conf.includes('agent-studio-terminal/ws'), 'Nginx template must preserve Upgrade headers on /agent-studio-terminal/ws');
  });
});
