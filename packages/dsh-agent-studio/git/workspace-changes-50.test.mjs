// #50 verification against REAL @deepseek-ai/cordis, dsh-session, dsh-fs-local, dsh-subprocess-local,
// @deepseek-ai/dsh-workspace-changes, and real Go Host Daemon binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { openDaemonEnvironment } from '../hosts/daemon-environment.mjs';
import { buildRouterEntry } from '../providers/workspace-helpers.mjs';
import { createActs } from '../router/agent-act.mjs';
import { routeAgentServices, routeToolCalls } from '../router/agent-routing.mjs';
import { SessionRouter, routeHostSubprocess } from '../router/session-router.mjs';
import { WorkspaceGit } from './host-git.mjs';
import { installWorkspaceChangesBridge } from './workspace-changes.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SDK = process.env.AGENT_STUDIO_SDK ?? join(REPO, '.deps/lib/node_modules/@deepseek-ai/dsh');
const MODS = join(SDK, 'node_modules/@deepseek-ai');
const DAEMON_BIN = join(REPO, 'daemon', 'dist', `agent-studio-daemon-linux-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`);
const HAS_SDK = existsSync(join(MODS, 'dsh-workspace-changes/lib/index.js')) && existsSync(DAEMON_BIN);

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.test',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.test',
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...GIT_ENV, HOME: cwd }, encoding: 'utf8' });
const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function listGitObjects(gitDir) {
  const objRoot = join(gitDir, 'objects');
  const out = [];
  for (const sub of readdirSync(objRoot).sort()) {
    if (sub === 'info' || sub === 'pack') continue;
    for (const f of readdirSync(join(objRoot, sub)).sort()) out.push(`${sub}/${f}`);
  }
  return out;
}

function captureGitSnapshot(repoDir) {
  return {
    head: git(repoDir, 'rev-parse', 'HEAD').trim(),
    status: git(repoDir, 'status', '--porcelain'),
    lsStage: git(repoDir, 'ls-files', '--stage'),
    diff: git(repoDir, 'diff'),
    diffCached: git(repoDir, 'diff', '--cached'),
    objects: listGitObjects(join(repoDir, '.git')),
  };
}

function initTargetRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Tester');
  git(dir, 'config', 'user.email', 'tester@example.test');
  writeFileSync(join(dir, 'staged.txt'), 'staged v1\n');
  writeFileSync(join(dir, 'unstaged.txt'), 'unstaged v1\n');
  writeFileSync(join(dir, 'clean.txt'), 'clean line 1\nclean line 2\n');
  writeFileSync(join(dir, 'partial.txt'), 'line-1\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\nline-9\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');

  // 1) Intentionally staged modification ("M ").
  writeFileSync(join(dir, 'staged.txt'), 'staged v2\n');
  git(dir, 'add', 'staged.txt');
  // 2) Tracked unstaged modification (" M").
  writeFileSync(join(dir, 'unstaged.txt'), 'unstaged v2\n');
  // 3) Untracked draft ("??").
  writeFileSync(join(dir, 'draft.txt'), 'untracked draft body\n');
  // 4) Partially staged file ("MM"): hunk A staged, hunk B left unstaged.
  writeFileSync(join(dir, 'partial.txt'), 'line-1-hunkA\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\nline-9\n');
  git(dir, 'add', 'partial.txt');
  writeFileSync(join(dir, 'partial.txt'), 'line-1-hunkA\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\nline-9-hunkB\n');
}

async function createHarness(t, { bridgeFirst = false } = {}) {
  const { Context } = await import(join(MODS, 'cordis/lib/index.js'));
  const { LocalFileSystem } = await import(join(MODS, 'dsh-fs-local/lib/index.js'));
  const { LocalSubprocessRuntime } = await import(join(MODS, 'dsh-subprocess-local/lib/index.js'));
  const { buildSessionHeader } = await import(join(MODS, 'dsh-session/lib/index.js'));
  const { SessionStore } = await import(join(MODS, 'dsh-session-store/lib/index.js'));
  const { PersistedSessionDataService } = await import(join(MODS, 'dsh-session-data-persisted/lib/index.js'));
  const workspaceChangesPlugin = await import(join(MODS, 'dsh-workspace-changes/lib/index.js'));

  const sandboxDir = mkdtempSync(join(tmpdir(), 'as-50-'));
  const centralHome = join(sandboxDir, 'central');
  const anchorsRoot = join(centralHome, 'anchors');
  const anchor = join(anchorsRoot, 'ws-target');
  const targetRepo = join(sandboxDir, 'target-repo');
  const localRepo = join(sandboxDir, 'local-repo');
  const targetTmp = join(sandboxDir, 'target-tmp');
  for (const d of [centralHome, anchor, targetRepo, localRepo, targetTmp]) mkdirSync(d, { recursive: true });
  initTargetRepo(targetRepo);

  git(localRepo, 'init', '-q', '-b', 'main');
  writeFileSync(join(localRepo, 'local.txt'), 'local before\n');
  git(localRepo, 'add', '.');
  git(localRepo, 'commit', '-q', '-m', 'init local');

  const daemonProc = spawn(DAEMON_BIN, ['rpc'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: targetRepo, TMPDIR: targetTmp },
  });
  const daemon = DaemonClient.fromStdio(daemonProc);
  const env = openDaemonEnvironment({ daemon, host_id: 'h-50', root: targetRepo, key: 'k-50', generation: 1 });
  const router = new SessionRouter();
  const wsRow = { workspace_id: 'ws-target', host_id: 'h-50', kind: 'host', remote_root: targetRepo, generation: 1, name: 'target' };
  router.bindWorkspace(anchor, buildRouterEntry({ environment: env, row: wsRow, activeDaemon: daemon }));

  const ctx = new Context();
  let routing;
  t.after(async () => {
    await routing?.dispose?.();
    router.unbindWorkspace(anchor);
    await env.close();
    daemon.close();
    if (daemonProc.exitCode === null && !daemonProc.signalCode) await new Promise(resolve => daemonProc.once('exit', resolve));
    await ctx.fiber.dispose();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  let currentAgent;
  const acts = createActs({ router, initiator: () => currentAgent });
  new LocalFileSystem(ctx, { cwd: centralHome, diffBasisMaxBytes: 1 << 20 });
  new LocalSubprocessRuntime(ctx);
  await ctx.plugin(SessionStore);
  await ctx.plugin(PersistedSessionDataService);
  async function createSession(id, cwd) {
    const data = await ctx.sessionData.create(buildSessionHeader(id, { cwd }));
    let detach;
    ctx.effect(() => async () => { try { await data.close(); } finally { detach?.(); } });
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    await data.flush();
    detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    return session;
  }
  ctx.provide('agents', { currentInitiator: () => currentAgent, get: () => currentAgent });

  const mountRouting = () => {
    const rSub = routeHostSubprocess(ctx.subprocess, router);
    const rSvc = routeAgentServices({ fs: ctx.fs, subprocess: ctx.subprocess }, router, acts, { centralRoots: [] });
    const rTools = routeToolCalls(ctx, acts);
    const bridge = installWorkspaceChangesBridge({ ctx, router, anchorsRoot });
    return { bridge, dispose: async () => { await bridge.dispose(); rTools(); rSvc.dispose(); rSub.dispose(); } };
  };

  if (bridgeFirst) routing = mountRouting();
  await ctx.plugin(workspaceChangesPlugin);
  if (!bridgeFirst) routing = mountRouting();
  await new Promise(resolve => setImmediate(resolve));

  return {
    ctx,
    router,
    acts,
    anchor,
    targetRepo,
    localRepo,
    targetTmp,
    bridge: routing.bridge, createSession,
    setInitiator: ag => { currentAgent = ag; },
  };
}

for (const bridgeFirst of [false, true]) {
  test(`#50 P1 conservation, target isolation, diff accuracy, and local control (bridgeFirst=${bridgeFirst})`, { skip: HAS_SDK ? false : 'SDK or Go daemon missing' }, async t => {
    const h = await createHarness(t, { bridgeFirst });
    const { ctx, anchor, targetRepo, localRepo, targetTmp, bridge, router } = h;
    const session = await h.createSession('sess-remote-50', anchor);
    const agent = { session, ctx };

    const before = captureGitSnapshot(targetRepo);
    const worktreeHashesBefore = Object.fromEntries(
      ['staged.txt', 'unstaged.txt', 'clean.txt', 'partial.txt', 'draft.txt'].map(f => [f, sha256File(join(targetRepo, f))]),
    );

    // 1a. Native-style read-only turn running real target subprocess under acts.
    session.append('turn/start', { turn: 1 });
    const execCtx1 = { agent, name: 'bash' };
    await h.acts.run(h.acts.of(agent, { strict: true }), async () => {
      await ctx.waterfall('tools/pre-execute', execCtx1, async () => {
        const sp = ctx.subprocess.spawn({
          argv: [process.execPath, '--version'],
          cwd: anchor,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
          graceMs: 1000,
          env: {},
        });
        assert.equal((await sp.done).exitCode, 0);
      });
    });
    session.append('tool/result', {
      turn: 1, step: 0,
      message: { id: 'tr-ro-1', role: 'tool', toolCallId: 'c-ro-1', source: { kind: 'tool', callId: 'c-ro-1' }, content: [{ type: 'text', text: 'v24' }] },
    }, { surfaceOp: 'append' });
    await ctx.parallel('agent/turn-stopping', { agent, turn: 1, signal: AbortSignal.timeout(10000) });
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } });

    // 1b. Read-only external backend turn (studio:claude-code) + waitReadyForTurn + empty retry + idle.
    session.append('turn/start', { turn: 2 });
    await bridge.waitReadyForTurn(session.id);
    session.append('assistant/message', {
      turn: 2, step: 0, stream: [],
      message: { id: 'a-ro-2', role: 'assistant', source: { kind: 'model', provider: 'studio:claude-code', model: 'sonnet' }, content: [{ type: 'text', text: 'inspected' }] },
    }, { surfaceOp: 'append' });
    await ctx.parallel('agent/turn-stopping', { agent, turn: 2, signal: AbortSignal.timeout(10000) });
    session.append('turn/end', { turn: 2, reason: { kind: 'stop' } });

    session.append('turn/start', { turn: 3 });
    await bridge.waitReadyForTurn(session.id);
    session.append('turn/end', { turn: 3, reason: { kind: 'stop' } });
    await new Promise(r => setTimeout(r, 150));

    assert.deepEqual(captureGitSnapshot(targetRepo), before, 'read-only turns MUST conserve index, HEAD, status, diffs, and git objects');
    for (const [f, hash] of Object.entries(worktreeHashesBefore)) assert.equal(sha256File(join(targetRepo, f)), hash);
    assert.equal(readdirSync(anchor).length, 0, 'central anchor directory must remain completely empty');
    assert.equal(session.snapshotEvents().filter(e => e.type === 'workspace/changes').length, 0, 'no workspace/changes for read-only turns');

    // Scratch dir must exist only on targetTmp with 0700 permissions.
    const scratchEntries = readdirSync(targetTmp).filter(n => n.startsWith('as-ws-changes-'));
    assert.equal(scratchEntries.length, 1);
    assert.equal(statSync(join(targetTmp, scratchEntries[0])).mode & 0o777, 0o700);

    // 2. Mutating turn on target: produces accurate summary & unified line diff while user index stays untouched.
    session.append('turn/start', { turn: 4 });
    await h.acts.run(h.acts.of(agent, { strict: true }), async () => {
      const execCtx4 = { agent, name: 'edit' };
      await ctx.waterfall('tools/pre-execute', execCtx4, async () => {
        const cleanTgt = await ctx.fs.resolve('clean.txt', { cwd: anchor });
        await ctx.waterfall('fs/edit-intent', cleanTgt, execCtx4, () => Promise.resolve({ proceed: true }));
        writeFileSync(join(targetRepo, 'clean.txt'), 'clean line 1\nclean line 2 updated\n');
        writeFileSync(join(targetRepo, 'created-in-turn.txt'), 'new file line\n');
      });
    });
    session.append('tool/result', {
      turn: 4, step: 0,
      message: { id: 'tr-mut-4', role: 'tool', toolCallId: 'c-mut-4', source: { kind: 'tool', callId: 'c-mut-4' }, content: [{ type: 'text', text: 'edited' }] },
    }, { surfaceOp: 'append' });
    await ctx.parallel('agent/turn-stopping', { agent, turn: 4, signal: AbortSignal.timeout(10000) });
    session.append('turn/end', { turn: 4, reason: { kind: 'stop' } });

    const changesEvents = session.snapshotEvents().filter(e => e.type === 'workspace/changes');
    assert.equal(changesEvents.length, 1);
    const seq = changesEvents[0].seq;
    const summary = ctx.workspaceChanges.summary(session.id, seq);
    assert.equal(summary.cwd, anchor);
    assert.deepEqual(summary.files.map(f => f.path).sort(), ['clean.txt', 'created-in-turn.txt']);
    const cleanIdx = summary.files.findIndex(f => f.path === 'clean.txt');
    const cleanDiff = await ctx.workspaceChanges.diff(session.id, seq, cleanIdx, AbortSignal.timeout(5000));
    assert.equal(cleanDiff.kind, 'text');
    assert.ok(cleanDiff.hunks.some(hk => hk.lines.includes('-clean line 2') && hk.lines.includes('+clean line 2 updated')));

    // Index state (staged.txt M , partial.txt staged hunk A, unstaged.txt M, draft.txt ??) MUST still match!
    assert.equal(git(targetRepo, 'ls-files', '--stage'), before.lsStage);
    assert.equal(git(targetRepo, 'diff', '--cached'), before.diffCached);

    // 3. Explicit Sidebar Git stage -> unstage -> stage -> commit works cleanly on staged.txt alone.
    const hostGit = new WorkspaceGit(router).for(anchor);
    await hostGit.stage(['unstaged.txt']);
    await hostGit.unstage(['unstaged.txt']);
    await hostGit.commit({ message: 'explicit staged commit' });
    assert.deepEqual(git(targetRepo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n'), ['partial.txt', 'staged.txt']);
    assert.equal(
      git(targetRepo, 'show', 'HEAD:partial.txt'),
      'line-1-hunkA\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\nline-9\n',
    );
    assert.match(git(targetRepo, 'status', '--porcelain', 'partial.txt'), /^ M /);
    assert.match(git(targetRepo, 'status', '--porcelain', 'unstaged.txt'), /^ M /);
    assert.match(git(targetRepo, 'status', '--porcelain', 'draft.txt'), /^\?\? /);

    // 4. Fail-closed + cleanup on suspend / forgetAnchor.
    await bridge.forgetAnchor(anchor);
    assert.equal(ctx.workspaceChanges.summary(session.id, seq), undefined);
    assert.equal(await ctx.workspaceChanges.diff(session.id, seq, cleanIdx, AbortSignal.timeout(5000)), undefined);
    assert.equal(readdirSync(targetTmp).filter(n => n.startsWith('as-ws-changes-')).length, 0);

    // 5. Non-Studio local session positive control in the exact same Cordis instance!
    const localSession = await h.createSession('sess-local-50', localRepo);
    const localAgent = { session: localSession, ctx };
    localSession.append('turn/start', { turn: 1 });
    await ctx.waterfall('tools/pre-execute', { agent: localAgent, name: 'fs' }, async () => {
      writeFileSync(join(localRepo, 'local.txt'), 'local after\n');
    });
    localSession.append('tool/result', {
      turn: 1, step: 0,
      message: { id: 'tr-loc-1', role: 'tool', toolCallId: 'c-loc-1', source: { kind: 'tool', callId: 'c-loc-1' }, content: [{ type: 'text', text: 'ok' }] },
    }, { surfaceOp: 'append' });
    await ctx.parallel('agent/turn-stopping', { agent: localAgent, turn: 1, signal: AbortSignal.timeout(10000) });
    localSession.append('turn/end', { turn: 1, reason: { kind: 'stop' } });
    const locEvent = localSession.snapshotEvents().find(e => e.type === 'workspace/changes');
    assert.ok(locEvent, 'non-Studio local session keeps using native workspace-changes');
    const locSummary = ctx.workspaceChanges.summary(localSession.id, locEvent.seq);
    assert.equal(locSummary.files[0].path, 'local.txt');
    const locDiff = await ctx.workspaceChanges.diff(localSession.id, locEvent.seq, 0, AbortSignal.timeout(5000));
    assert.equal(locDiff.kind, 'text');
    assert.ok(locDiff.hunks.some(hk => hk.lines.includes('+local after')));
  });
}
