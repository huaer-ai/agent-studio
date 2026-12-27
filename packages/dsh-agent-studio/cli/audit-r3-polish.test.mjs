import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store, StudioError } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { RunJournal } from './run-journal.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { parseForgeRemote } from './pr-delivery.mjs';
import { listWorkspaceIssues } from './issue-tracker.mjs';

test('R3-S-P1-2: parseForgeRemote rejects GitHub/GitLab API path traversal, query/fragment injection & invalid hosts', () => {
  assert.deepEqual(parseForgeRemote('git@github.com:org/repo.git'), { provider: 'github', host: 'github.com', repo: 'org/repo' });
  assert.deepEqual(parseForgeRemote('https://gitlab.example.com/group/sub/repo.git'), { provider: 'gitlab', host: 'gitlab.example.com', repo: 'group/sub/repo' });

  for (const bad of [
    'git@github.com:a/../../user/repos?visibility=private#',
    'git@github.com:org/repo/extra',
    'git@github.com:org/..',
    'git@github.com:./repo',
    'git@github.com:org/repo?foo=1',
    'git@github.com:org/repo#frag',
    'git@github.com:org/repo%2f..',
    'git@github.com:org/repo\\evil',
    'git@-bad.host:org/repo',
    'https://github.com/org/repo/../../admin',
  ]) {
    assert.equal(parseForgeRemote(bad), null, `expected parseForgeRemote(${bad}) to return null`);
  }
});

test('R3-S-P2-6: issue-tracker strips trailing /api/v4 from self-hosted GitLab api_base', async () => {
  const seenUrls = [];
  const fakeWs = { workspace_id: 'ws-gl', host_id: 'h-1', anchor_path: '/tmp/a', state: 'disconnected', worktree: { upstream_url: 'https://gitlab.corp/team/app.git' } };
  const fakeWorkspaces = { get: () => fakeWs };
  const fakeProfiles = {
    assignedForExecution: () => ({
      content: { forge: { hosts: { 'gitlab.corp': { api_base: 'https://gitlab.corp/api/v4/' } } } },
    }),
  };
  const fakeFetch = async url => {
    seenUrls.push(String(url));
    return { status: 200, text: async () => '[]' };
  };
  const res = await listWorkspaceIssues('owner', { workspace_id: 'ws-gl' }, {
    workspaces: fakeWorkspaces,
    profiles: fakeProfiles,
    git: null,
    store: null,
    getCredentialProvider: null,
    fetchImpl: fakeFetch,
  });
  assert.equal(res.provider, 'gitlab');
  assert.equal(seenUrls.length, 1);
  assert.ok(seenUrls[0].startsWith('https://gitlab.corp/api/v4/projects/'), `unexpected double /api/v4 in ${seenUrls[0]}`);
  assert.equal(seenUrls[0].includes('/api/v4/api/v4'), false);
});

test('R3-CP-P1-2: agent.dispatch catch preserves running state in run_history on dispatch-result-unknown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r3-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const journal = new RunJournal({ store });
  const runLineage = new RunLineageStore({ store, journal });

  const unknownErr = new StudioError('dispatch-result-unknown', 'transport dropped after send');
  unknownErr.run_id = 'run-uncertain-1';
  const coordinator = {
    async dispatchAgentRun(_p, req) {
      req.onRunRegistered?.('run-uncertain-1');
      throw unknownErr;
    },
    get() {
      return {
        run_id: 'run-uncertain-1', environment_id: 'ws-1', session_id: 's-1',
        backend: 'codex', model: 'gpt-5', state: RunState.running, last_seq: 0,
      };
    },
  };

  await assert.rejects(
    () => dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-1', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'hi',
    }, undefined, store.principal, { coordinator, runLineage, store }),
    err => err?.code === 'dispatch-result-unknown',
  );

  const row = journal.getRun(store.principal, 'run-uncertain-1');
  assert.equal(row?.state, RunState.running, 'dispatch-result-unknown must NOT lock run_history in terminal failed');
  assert.equal(row?.finished_at ?? null, null);
  assert.equal(store.db.prepare('SELECT finished_at FROM run_history WHERE run_id=?').get('run-uncertain-1')?.finished_at, null);

  // Even when coordinator.get() throws not-found, dispatch-result-unknown still preserves running state.
  const coordinatorNoLive = {
    async dispatchAgentRun(_p, req) {
      req.onRunRegistered?.('run-uncertain-2');
      throw Object.assign(new StudioError('dispatch-result-unknown', 'transport dropped'), { run_id: 'run-uncertain-2' });
    },
    get() { throw new StudioError('not-found', 'not yet published'); },
  };
  await assert.rejects(
    () => dispatchAgentRpc('agent.dispatch', {
      op_id: 'op-2', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', prompt: 'hi',
    }, undefined, store.principal, { coordinator: coordinatorNoLive, runLineage, store }),
    err => err?.code === 'dispatch-result-unknown',
  );
  const row2 = journal.getRun(store.principal, 'run-uncertain-2');
  assert.equal(row2?.state, RunState.running);
  assert.equal(row2?.finished_at ?? null, null);
  assert.equal(store.db.prepare('SELECT finished_at FROM run_history WHERE run_id=?').get('run-uncertain-2')?.finished_at, null);

  // Subsequent completion event must transition the run cleanly to completed.
  journal.appendEvent('run-uncertain-1', { seq: 1, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
  const doneRow = journal.getRun(store.principal, 'run-uncertain-1');
  assert.equal(doneRow?.state, RunState.completed);
});

test('R3-F-P1-1..P1-5 & P2-1..P2-4: workflow quoting, Gemini preset & frontend workspace/session fences', () => {
  const wf = readFileSync(new URL('../../../.github/workflows/sandbox-images.yml', import.meta.url), 'utf8');
  assert.match(wf, /ver="\$\(printf "%s\\n" "\$\{ver_out\}" \| head -n 1\)"/);
  assert.doesNotMatch(wf, /ver="\$\(printf '%s\\n'/);

  const pb = readFileSync(new URL('../client/profile-builder.mjs', import.meta.url), 'utf8');
  assert.match(pb, /opencode:\s*\[[^\]]*'google-generative-ai'/);
  assert.match(pb, /agy:\s*\[[^\]]*'google-generative-ai'/);
  assert.match(pb, /dsh:\s*\[[^\]]*'google-generative-ai'/);
  assert.match(pb, /value:\s*'google-generative-ai'/);
  assert.match(pb, /dropPluginDraft/);

  const ctd = readFileSync(new URL('../client/cockpit-terminal-drawer.mjs', import.meta.url), 'utf8');
  assert.match(ctd, /setLoading\(true\);\s*setBusy\(null\);/);
  assert.match(ctd, /closeShell[\s\S]*?wsIdRef\.current === targetWsId/);

  const pui = readFileSync(new URL('../client/preview-ui.mjs', import.meta.url), 'utf8');
  assert.match(pui, /setEmbedId\(null\);\s*setBusy\(null\);/);
  assert.match(pui, /runAction[\s\S]*?wsIdRef\.current === targetWsId/);

  const cqd = readFileSync(new URL('../client/cockpit-queue-drawer.mjs', import.meta.url), 'utf8');
  assert.match(cqd, /sessionIdRef\.current = sessionId/);
  assert.match(cqd, /sessionIdRef\.current !== targetSession/);

  const cdd = readFileSync(new URL('../client/cockpit-diff-drawer.mjs', import.meta.url), 'utf8');
  assert.match(cdd, /wsIdRef\.current = workspaceId/);
  assert.match(cdd, /setBusy\(null\);\s*setSendingReview\(false\);/);
  assert.match(cdd, /wsIdRef\.current !== targetWs/);

  const mb = readFileSync(new URL('../client/mission-board-ui.mjs', import.meta.url), 'utf8');
  assert.match(mb, /setCfg\(null\);\s*setRunning\(false\);/);
  assert.match(mb, /aliveRef\.current && wsIdRef\.current === targetWs && res\?\.ran/);

  const pf = readFileSync(new URL('../client/preview-feedback.mjs', import.meta.url), 'utf8');
  assert.match(pf, /inspectSeqRef\.current/);

  const ew = readFileSync(new URL('../client/event-widgets.mjs', import.meta.url), 'utf8');
  assert.match(ew, /super-agent openWorkspace failed/);

  const sal = readFileSync(new URL('../client/super-agent-launcher-ui.mjs', import.meta.url), 'utf8');
  assert.match(sal, /disabled:\s*sending \|\| !goal\.trim\(\)/);
});
