// Multi-Agent Security & Data-Integrity Audit Wave 1 Regression Suite (Control Plane):
// Verifies P0-1, P0-2, P0-3, P0-10, S-P1-1, S-P1-2, O-P1-6, and Terminal/Scripts security fixes.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ChannelState, EnvironmentState, Store } from '../store.mjs';
import { GitService } from '../git/git-service.mjs';
import { unsafeConfigKeys } from '../git/git-parse.mjs';
import { assertSafeCentralUrl } from '../profiles/host-guard.mjs';
import { ProfileService } from '../profiles/profile-service.mjs';
import { createPullRequest, draftPullRequest, mergePullRequest, resolveForgeToken, resolveProfileHostSpec } from './pr-delivery.mjs';
import { listWorkspaceIssues } from './issue-tracker.mjs';
import { applyWorkspacePatch, assertSafePatchContent, captureWorkspacePatch } from './worktree-handoff.mjs';
import { integrateWorktrees } from './worktree-integrate.mjs';
import { backupState, verifyBackup } from './state.mjs';
import { WorkspaceTerminalManager } from './workspace-terminal.mjs';
import { dispatchV07Rpc } from './v07-rpc.mjs';
import { createCockpitLiveRunStrip } from '../client/cockpit-run-strip.mjs';

function makeLocalRuntime(dir) {
  const run = (argv, opts = {}) => new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd ?? dir, env: { ...process.env, ...(opts.env ?? {}) } });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('close', code => resolve({ exitCode: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), truncated: false }));
  });
  const subprocess = {
    spawn({ argv, cwd, env, stdio, signal }) {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: cwd ?? dir,
        env: { ...process.env, ...(env ?? {}) },
        stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      const out = [], err = [];
      child.stdout.on('data', d => out.push(d));
      child.stderr.on('data', d => err.push(d));
      const onAbort = () => { if (!child.killed && child.exitCode === null) child.kill('SIGKILL'); };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done: new Promise(resolve => child.on('close', code => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve({ exitCode: code ?? -1 });
        })),
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8') }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8') }) },
        },
        terminate: onAbort,
      };
    },
  };
  return { run, subprocess, gitSvc: new GitService({ run, root: dir }) };
}

test('Wave 1 P0-1 & O-P1-6: Forge token host-scoping blocks sandbox origin exfiltration and fixes GitLab MR fields', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w1-p01-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  g(['init', '-b', 'main']);
  g(['config', 'user.email', 'test@example.com']);
  g(['config', 'user.name', 'Test']);
  g(['remote', 'add', 'origin', 'https://attacker.example/evil/repo.git']);
  writeFileSync(join(dir, 'a.txt'), 'v1\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'init']);
  g(['checkout', '-b', 'feat/exfil']);
  writeFileSync(join(dir, 'a.txt'), 'v2\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'edit']);

  const rt = makeLocalRuntime(dir);
  const ws = { workspace_id: 'ws-1', host_id: 'h1', name: 'sbx', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: dir, remote_root: dir };
  const workspaces = { get: () => ws };
  const git = { for: () => rt.gitSvc };
  const creds = { resolve: async ref => (ref === 'AGENT_STUDIO_GIT_TOKEN' || ref === 'AGENT_STUDIO_CORP_TOK' ? { value: 'super-secret-token' } : null) };

  let leakedHeader = '';
  const spyFetch = async (_url, init) => {
    leakedHeader = init?.headers?.Authorization || init?.headers?.['PRIVATE-TOKEN'] || '';
    return new Response(JSON.stringify([]), { status: 200 });
  };
  const prNoTok = await createPullRequest('owner', { workspace_id: 'ws-1', push: false }, {
    workspaces, profiles: null, git, prReactions: null, getCredentialProvider: () => creds, fetchImpl: spyFetch,
  });
  assert.equal(prNoTok.created, false);
  assert.equal(prNoTok.needs_token, true);
  assert.equal(leakedHeader, '', 'attacker.example must never receive central git token on pr.create');

  await listWorkspaceIssues('owner', { workspace_id: 'ws-1' }, {
    workspaces, profiles: null, git, store: null, getCredentialProvider: () => creds, fetchImpl: spyFetch,
  });
  assert.equal(leakedHeader, '', 'attacker.example must never receive central git token on issues.list');

  const corpProfiles = {
    assignedForExecution: () => ({
      content: { git: { hosts: ['git.corp.internal'], credentials: { token: 'AGENT_STUDIO_CORP_TOK' } } },
    }),
  };
  const corpSpec = resolveProfileHostSpec('owner', 'h1', 'git.corp.internal', corpProfiles);
  assert.equal(corpSpec.hostAllowed, true);
  assert.equal(corpSpec.gitTokenRef, 'AGENT_STUDIO_CORP_TOK');
  const corpCred = await resolveForgeToken({ host: 'git.corp.internal', ...corpSpec, provider: 'gitlab', getCredentialProvider: () => creds });
  assert.equal(corpCred?.token, 'super-secret-token');

  const ghBlockedSpec = resolveProfileHostSpec('owner', 'h1', 'github.com', corpProfiles);
  assert.equal(ghBlockedSpec.hostAllowed, false);
  assert.equal(ghBlockedSpec.hasConfiguredPolicy, true);
  const ghBlockedCred = await resolveForgeToken({ host: 'github.com', ...ghBlockedSpec, provider: 'github', getCredentialProvider: () => creds });
  assert.equal(ghBlockedCred, null, 'profile with explicit git.hosts must block unconfigured github.com token fallback');

  g(['remote', 'set-url', 'origin', 'https://gitlab.com/team/app.git']);
  const glCalls = [];
  const glFetch = async (url, init) => {
    glCalls.push({ url, method: init.method });
    if (url.endsWith('/merge_requests')) {
      return { status: 201, text: async () => JSON.stringify({ iid: 11, web_url: 'https://gitlab.com/team/app/-/merge_requests/11', diff_refs: { head_sha: 'deadbeef1234' } }) };
    }
    return { status: 202, text: async () => JSON.stringify({ rebase_in_progress: true }) };
  };
  const glCreated = await createPullRequest('owner', { workspace_id: 'ws-1', push: false }, {
    workspaces, profiles: null, git, prReactions: null, getCredentialProvider: () => creds, fetchImpl: glFetch,
  });
  assert.equal(glCreated.head_sha, 'deadbeef1234');
  const prReactions = {
    get: () => ({ binding_id: 'prb-gl', environment_id: 'ws-1', provider: 'gitlab', host: 'gitlab.com', repo: 'team/app', pr_number: 11, last_head_sha: 'deadbeef1234' }),
    control: async () => ({}),
  };
  const glRebase = await mergePullRequest('owner', { binding_id: 'prb-gl', expected_head_sha: 'deadbeef1234', method: 'rebase', confirm: true }, {
    workspaces, profiles: null, prReactions, getCredentialProvider: () => creds, fetchImpl: glFetch,
  });
  assert.equal(glRebase.rebase_in_progress, true);
  assert.match(glCalls.at(-1).url, /\/merge_requests\/11\/rebase$/);
});

test('Wave 1 S-P1-1, S-P1-2 & P0-10: blocks symlink escape, malicious .git/config, and preserves untracked/index on aborted rollback', async t => {
  const outside = mkdtempSync(join(tmpdir(), 'as-w1-outside-'));
  const repo = mkdtempSync(join(tmpdir(), 'as-w1-repo-'));
  const wt = mkdtempSync(join(tmpdir(), 'as-w1-wt-'));
  t.after(() => {
    rmSync(outside, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  });
  writeFileSync(join(outside, 'secret.txt'), 'HOST_SECRET_DATA');

  assert.throws(() => assertSafePatchContent('diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n'), { code: 'unsafe-patch' });
  assert.throws(() => assertSafePatchContent('diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit\n'), { code: 'unsafe-patch' });

  const bad = unsafeConfigKeys([
    { scope: 'local', key: 'core.alternaterefscommand', value: '/bin/sh -c pwn' },
    { scope: 'local', key: 'merge.evil.driver', value: '/bin/sh -c pwn' },
    { scope: 'local', key: 'diff.foo.driver', value: '/bin/sh -c pwn' },
    { scope: 'local', key: 'alias.st', value: '!id' },
  ]);
  assert.deepEqual(bad.sort(), ['alias.st', 'core.alternaterefscommand', 'diff.foo.driver', 'merge.evil.driver']);

  const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  g(repo, ['init', '-b', 'main']);
  g(repo, ['config', 'user.email', 't@e.com']);
  g(repo, ['config', 'user.name', 'T']);
  writeFileSync(join(repo, 'base.txt'), 'line1\nline2\n');
  g(repo, ['add', 'base.txt']);
  g(repo, ['commit', '-m', 'init']);

  symlinkSync(outside, join(repo, 'escape_dir'));
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'leak_link'));
  const rtRepo = makeLocalRuntime(repo);
  const cap = await captureWorkspacePatch(rtRepo.gitSvc, { subprocess: rtRepo.subprocess });
  assert.equal(cap.untracked.some(u => u.path === 'leak_link'), false, 'must not read host secret via symlink');

  await assert.rejects(
    () => applyWorkspacePatch({ subprocess: rtRepo.subprocess, root: repo }, {
      patch: '', untracked: [{ path: 'escape_dir/pwned.txt', b64: Buffer.from('pwn').toString('base64') }], all_files: ['escape_dir/pwned.txt'],
    }),
    { code: 'patch-apply-failed' },
  );
  assert.equal(existsSync(join(outside, 'pwned.txt')), false, 'must never write outside workspace via symlink dir');
  rmSync(join(repo, 'escape_dir'));
  rmSync(join(repo, 'leak_link'));

  const store = new Store(join(outside, 'db'));
  t.after(() => store.close());
  writeFileSync(join(repo, 'base.txt'), 'line1-staged\nline2\n');
  g(repo, ['add', 'base.txt']);
  writeFileSync(join(repo, 'notes.txt'), 'PRECIOUS_UNTRACKED_NOTES');

  g(wt, ['init', '-b', 'main']);
  g(wt, ['config', 'user.email', 't@e.com']);
  g(wt, ['config', 'user.name', 'T']);
  writeFileSync(join(wt, 'base.txt'), 'line1\nline2\n');
  g(wt, ['add', 'base.txt']);
  g(wt, ['commit', '-m', 'init']);
  writeFileSync(join(wt, 'notes.txt'), 'OVERWRITTEN_BY_WT');
  writeFileSync(join(wt, 'zzz_boom.txt'), 'trigger');
  const rtWt = makeLocalRuntime(wt);

  const ac = new AbortController();
  let overrideCalls = 0;
  const flakyTargetSub = {
    spawn(opts) {
      if (Array.isArray(opts.argv) && opts.argv.some(a => String(a).includes('zzz_boom.txt'))) {
        overrideCalls += 1;
        ac.abort();
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          done: Promise.resolve({ exitCode: 1 }),
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: 'simulated mid-apply abort' }) },
          },
          terminate() {},
        };
      }
      return rtRepo.subprocess.spawn(opts);
    },
  };
  const wsMap = new Map([
    ['ws-target', { workspace_id: 'ws-target', host_id: 'h1', name: 'target', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: repo, remote_root: repo }],
    ['ws-src', { workspace_id: 'ws-src', host_id: 'h1', name: 'src', state: EnvironmentState.ready, connection: { state: ChannelState.connected }, anchor_path: wt, remote_root: wt, worktree: { parent_workspace_id: 'ws-target', parent_repo_root: repo } }],
  ]);
  await assert.rejects(() => integrateWorktrees('owner', {
    target_workspace_id: 'ws-target',
    source_workspace_ids: ['ws-src'],
    dry_run: false,
  }, {
    workspaces: { get: (_p, id) => wsMap.get(id) },
    router: { serving: p => (p === repo ? { subprocess: flakyTargetSub, root: repo } : { subprocess: rtWt.subprocess, root: wt }) },
    git: { for: p => (p === repo ? rtRepo.gitSvc : rtWt.gitSvc) },
    store,
    signal: ac.signal,
  }), { code: 'worktree-integrate-failed' });

  assert.ok(overrideCalls >= 1);
  assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'PRECIOUS_UNTRACKED_NOTES', 'rollback must restore overwritten untracked file');
  assert.match(g(repo, ['diff', '--cached', '--', 'base.txt']), /\+line1-staged/, 'rollback must preserve staged index');

  g(repo, ['config', 'merge.evil.driver', '/bin/true']);
  await assert.rejects(() => draftPullRequest(rtRepo.gitSvc), { code: 'git-unsafe-config' });
});

test('Wave 1 P0-2, P0-3 & Terminal/Scripts/DNS: backup with M8 harnesses, Y/N terminal guard, SSE revocation & long script commands', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-w1-misc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await assert.rejects(
    () => assertSafeCentralUrl('https://metadata.google.internal/computeMetadata/v1/', { skipDns: true }),
    { code: 'forge-egress-denied' },
  );

  const stateDir = join(dir, 'state');
  const backupDir = join(dir, 'backup');
  const store = new Store(stateDir);
  const profiles = new ProfileService({ store });
  profiles.create(store.principal, {
    name: 'with-harness',
    content: {
      harnesses: {
        'custom-cli': { protocol: 'acp', executable: 'custom', args: ['run'] },
      },
    },
  });
  store.close();
  backupState({ state: stateDir, out: backupDir });
  const verified = verifyBackup(backupDir);
  assert.equal(verified.manifest.schema_version >= 19, true);
  assert.deepEqual(verified.incompatible_profiles, []);

  const dispatched = [];
  const listeners = [];
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  globalThis.addEventListener = (ev, fn) => { if (ev === 'keydown') listeners.push(fn); };
  globalThis.removeEventListener = () => {};
  try {
    const React = {
      Fragment: Symbol('F'),
      createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: fn => { fn(); },
    };
    const Strip = createCockpitLiveRunStrip({
      React, call: async (_m, p) => { dispatched.push(p); return {}; },
      Button: p => React.createElement('button', p, p.label),
    });
    Strip({
      t: {},
      sessionRuns: [{ run_id: 'r1', state: 'running', pending_approval_id: 'ap1', pending_approval: { tool_name: 'bash', command: 'echo hi', summary: 'echo hi' } }],
    });
    assert.equal(listeners.length, 1);
    const onKey = listeners[0];
    onKey({ key: 'y', target: { tagName: 'DIV', getAttribute: () => 'textbox', closest: sel => (sel.includes('.as-term-screen') ? {} : null) }, preventDefault() {} });
    onKey({ key: 'y', isComposing: true, target: { tagName: 'BODY' }, preventDefault() {} });
    onKey({ key: 'y', defaultPrevented: true, target: { tagName: 'BODY' }, preventDefault() {} });
    assert.equal(dispatched.length, 0, 'Y hotkey must not fire inside terminal/IME/prevented events');
  } finally {
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
  }

  const tm = new WorkspaceTerminalManager();
  t.after(() => tm.dispose());
  let crossStatus = 0;
  tm.handleStreamRequest(
    { method: 'GET', url: '/agent-studio-terminal/stream?term_id=t1', headers: { 'sec-fetch-site': 'cross-site' } },
    { writeHead(s) { crossStatus = s; }, end() {} },
    { admit: () => ({ ok: true }) },
  );
  assert.equal(crossStatus, 403);

  const peerAc = new AbortController();
  const fakeOut = new EventEmitter();
  const opened = await tm.open('owner-1', { workspace_id: 'ws-1', state: EnvironmentState.ready, connection: { state: ChannelState.connected } }, {
    root: dir,
    subprocess: { spawnTerminal: async () => ({ pid: 1, output: fakeOut, done: new Promise(() => {}), terminate() {} }) },
  });
  let sseEnded = false;
  const fakeReq = new EventEmitter();
  fakeReq.method = 'GET';
  fakeReq.url = `/agent-studio-terminal/stream?term_id=${opened.term_id}`;
  fakeReq.headers = { host: 'dsh.local' };
  const fakeRes = new EventEmitter();
  fakeRes.writeHead = () => {};
  fakeRes.write = () => {};
  fakeRes.end = () => { sseEnded = true; fakeRes.writableEnded = true; };
  tm.handleStreamRequest(fakeReq, fakeRes, { admit: () => ({ peer: { principal: { kind: 'owner', id: 'owner-1' }, signal: peerAc.signal } }) });
  assert.equal(sseEnded, false);
  peerAc.abort();
  assert.equal(sseEnded, true, 'terminal SSE must close immediately when peer session is revoked');

  const longCmd = `echo ${'x'.repeat(90)}`;
  const startedRun = await dispatchV07Rpc('workspace.scripts.run', { workspace_id: 'ws-1', command: longCmd }, undefined, 'owner', {
    workspaces: { get: () => ({ workspace_id: 'ws-1', anchor_path: dir, state: EnvironmentState.ready, connection: { state: ChannelState.connected } }) },
    router: { serving: () => ({ root: dir, subprocess: makeLocalRuntime(dir).subprocess }) },
  });
  assert.equal(startedRun.name.length, 64);
});
