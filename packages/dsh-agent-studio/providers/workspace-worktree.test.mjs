// M2 Part 2 tests: multi-worktree create/rollback, pre-remove dirty guard, orphan reconcile, settle RPC, and Web UI.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelState, EnvironmentKind, EnvironmentState, HostState, Store, StudioError, now } from '../store.mjs';
import { SessionRouter } from '../router/session-router.mjs';
import { WorkspaceProvider } from './workspace-provider.mjs';
import { parseWorktreeInput } from './workspace-worktree.mjs';
import { validateSandboxRoot } from './sandbox-root.mjs';
import { dispatchWorkspaceWorktreeRpc } from '../cli/worktree-rpc.mjs';
import { createWorkspacesTab } from '../client/workspaces-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

function makeWorktreeFixture({ failCreateSandbox = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-m2-wt-'));
  const store = new Store(dir);
  const router = new SessionRouter();
  const hostId = 'host-m2-1';
  const at = now();
  store.db.prepare(`INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(hostId, store.principal, 'box-m2', 'ssh', 'box-m2', '[]', HostState.ready, 1, at, at);

  const hosts = {
    environments: new Map(),
    onEvent: () => () => {},
    get: () => ({ host_id: hostId, state: HostState.ready, generation: 1, docker_ready: true }),
    async openEnvironment(_principal, { root, key }) {
      const env = {
        key, generation: 1, isolation: 'docker-sandbox',
        fs: { async resolve(rel) { return rel === '.' ? root : join(root, rel); }, async stat() { return { type: 'directory' }; } },
        subprocess: { spawn() {} },
        lost: new Promise(() => {}),
        async close() { hosts.environments.delete(key); },
      };
      hosts.environments.set(key, env);
      return env;
    },
  };

  let cidSeq = 0, regSeq = 0, credCalls = 0, daemonOnline = true;
  const events = [], createCalls = [], removeCalls = [];
  const liveContainers = new Map(), worktrees = new Map(), orphanWorktrees = new Map(), statusByEnv = new Map(), regs = new Map();

  const daemonClient = {
    closed: false,
    async createWorktree(params) {
      createCalls.push(params);
      const rec = {
        env_id: params.env_id, path: `/home/worker/.agent-studio/worktrees/${params.env_id}`, mode: params.mode,
        parent_repo_root: params.repo_root, base_ref: params.base_ref ?? 'main', base_commit: 'a'.repeat(40),
        branch: params.branch, has_upstream: true, upstream_url: 'https://github.com/org/repo.git',
      };
      worktrees.set(params.env_id, rec);
      statusByEnv.set(params.env_id, { ...rec, dirty: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, commits: [], tampered: false, execution_location: 'container' });
      return rec;
    },
    async worktreeStatus(envId) {
      const st = statusByEnv.get(envId);
      if (!st) throw new StudioError('worktree-not-found', `no managed worktree for ${envId}`);
      return st;
    },
    async removeWorktree(envId, force = false) {
      events.push(`removeWorktree:${envId}:force=${force}`); removeCalls.push({ envId, force });
      if (orphanWorktrees.has(envId)) {
        if (orphanWorktrees.get(envId)?.running) throw new StudioError('sandbox-still-running', 'container running');
        orphanWorktrees.delete(envId); return { env_id: envId, removed: true, git_invoked: false };
      }
      if (!worktrees.has(envId)) return { env_id: envId, removed: false };
      if (!force && statusByEnv.get(envId)?.dirty) throw new StudioError('worktree-dirty-or-unpushed', 'dirty');
      worktrees.delete(envId); statusByEnv.delete(envId);
      return { env_id: envId, removed: true, git_invoked: false };
    },
    async listWorktrees() { return { records: [...worktrees.values()], orphans: [...orphanWorktrees.values()] }; },
    async createSandbox(params) {
      if (failCreateSandbox) throw new StudioError('sandbox-create-failed', 'docker pull failed');
      const cid = `cid-${++cidSeq}`; liveContainers.set(params.env_id, { env_id: params.env_id, container_id: cid, running: true });
      return { container_id: cid };
    },
    async inspectSandbox(cid) { const exists = [...liveContainers.values()].some(c => c.container_id === cid); return { exists, running: exists }; },
    async listSandboxes() { return { containers: [...liveContainers.values()] }; },
    async attachActiveRuns() { return []; },
    async removeSandbox(cid) {
      events.push(`removeSandbox:${cid}`);
      for (const [envId, entry] of liveContainers) if (entry.container_id === cid) liveContainers.delete(envId);
    },
  };
  const daemons = {
    clients: new Map([[hostId, daemonClient]]),
    getClient: () => (daemonOnline ? daemonClient : undefined),
    ensureConnected: async () => { if (!daemonOnline) throw new StudioError('daemon-disconnected', 'host daemon offline'); return daemonClient; },
  };
  const registry = {
    async create(anchor) { const id = `dsh-ws-${++regSeq}`; regs.set(id, { id, path: anchor, sessionIds: [] }); return { id, path: anchor, sessionIds: [] }; },
    list() { return [...regs.values()]; },
    async delete(id) { events.push(`registryDelete:${id}`); regs.delete(id); },
  };
  const profiles = {
    assigned: () => 'prof-1', get: () => ({ content: { sandbox_spec: { image: 'ghcr.io/team/sb:v1' } } }),
    gitHosts: () => ['github.com'], gitCredentials: () => { credCalls += 1; return [{ host: 'github.com', token: 'secret-tok' }]; }, async refresh() {},
  };
  const wp = new WorkspaceProvider({ store, hosts, router, registry, anchorsRoot: join(dir, 'anchors'), profiles, daemons });
  return {
    dir, store, wp, hostId, daemons, daemonClient, profiles, registry, worktrees, orphanWorktrees, statusByEnv, liveContainers, events, createCalls, removeCalls,
    getCredCalls: () => credCalls,
    setDaemonOnline(v) { daemonOnline = v; daemons.clients = v ? new Map([[hostId, daemonClient]]) : new Map(); },
    async cleanup() { await wp.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('M2 Part 2: parseWorktreeInput & sandbox-root env-scoped guard', () => {
  it('auto-generates safe branch names and enforces kind-to-mode alignment', () => {
    const sb = parseWorktreeInput(true, EnvironmentKind.sandbox, 'Fix Auth Bug!');
    assert.equal(sb.mode, 'sandbox-clone');
    assert.match(sb.branch, /^task\/fix-auth-bug-[0-9a-f]{8}$/);
    const host = parseWorktreeInput({ branch: 'feat/demo', base_ref: 'main' }, EnvironmentKind.host, 'Demo');
    assert.deepEqual(host, { mode: 'host-worktree', branch: 'feat/demo', base_ref: 'main' });
    assert.throws(() => parseWorktreeInput({ mode: 'host-worktree' }, EnvironmentKind.sandbox, 'x'), { code: 'invalid-input' });
    assert.throws(() => parseWorktreeInput({ branch: 'HEAD' }, EnvironmentKind.sandbox, 'x'), { code: 'invalid-git-ref' });
    assert.throws(() => parseWorktreeInput({ branch: 'a..b' }, EnvironmentKind.sandbox, 'x'), { code: 'invalid-git-ref' });
    assert.throws(() => parseWorktreeInput({ unknown: 1 }, EnvironmentKind.sandbox, 'x'), { code: 'unknown-field' });
  });

  it('allows only an env own managed worktree root in validateSandboxRoot while rejecting cross-env and non-worktree mounts', () => {
    const host = { managed_config_dir: '/home/worker/.agent-studio/daemon/managed' };
    assert.doesNotThrow(() => validateSandboxRoot('/home/worker/.agent-studio/worktrees/ws-1', host, null, [], { managedWorktreeEnvId: 'ws-1' }));
    assert.doesNotThrow(() => validateSandboxRoot('/root/.agent-studio/worktrees/ws-1', host, null, [], { managedWorktreeEnvId: 'ws-1' }));
    assert.throws(() => validateSandboxRoot('/home/worker/.agent-studio/worktrees/ws-2', host, null, [], { managedWorktreeEnvId: 'ws-1' }), { code: 'unsafe-sandbox-root' });
    assert.throws(() => validateSandboxRoot('/home/worker/.agent-studio/worktrees/ws-1', host, null, []), { code: 'unsafe-sandbox-root' });
    assert.throws(() => validateSandboxRoot('/home/worker/.agent-studio/worktrees/ws-1/sub', host, null, [], { managedWorktreeEnvId: 'ws-1' }), { code: 'unsafe-sandbox-root' });
    assert.throws(() => validateSandboxRoot('/home/worker/.agent-studio/daemon/managed', host, null, [], { managedWorktreeEnvId: 'ws-1' }), { code: 'unsafe-sandbox-root' });
  });
});

describe('M2 Part 2: WorkspaceProvider managed worktree lifecycle', () => {
  it('allows multiple concurrent sandbox-clone worktrees from the same parent repo and persists worktree_meta across reopen', async () => {
    const fx = makeWorktreeFixture();
    try {
      const ws1 = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/app', name: 'task-1', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/one', base_ref: 'main' },
      });
      const ws2 = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/app', name: 'task-2', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/two', base_ref: 'main' },
      });
      assert.notEqual(ws1.remote_root, ws2.remote_root);
      assert.equal(ws1.worktree.branch, 'task/one');
      assert.equal(ws2.worktree.branch, 'task/two');
      assert.equal(ws1.worktree.parent_repo_root, '/srv/app');
      assert.deepEqual(fx.createCalls[0].allowed_git_hosts, ['github.com']);
      assert.equal(fx.createCalls[0].enforce_allowed_hosts, true);

      // Reopen SQLite at schema 15 and confirm worktree_meta survives restart.
      const reopened = new Store(fx.dir);
      try {
        const row = reopened.db.prepare('SELECT remote_root, worktree_meta FROM workspaces WHERE workspace_id=?').get(ws1.workspace_id);
        assert.equal(row.remote_root, ws1.remote_root);
        assert.equal(JSON.parse(row.worktree_meta).branch, 'task/one');
      } finally {
        reopened.close();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('rolls back daemon worktree copy when createSandbox fails midway', async () => {
    const fx = makeWorktreeFixture({ failCreateSandbox: true });
    try {
      await assert.rejects(
        () => fx.wp.create(fx.store.principal, {
          host_id: fx.hostId, root: '/srv/app', name: 'boom', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/boom' },
        }),
        { code: 'sandbox-create-failed' },
      );
      assert.equal(fx.worktrees.size, 0, 'failed create must force-remove provisioned worktree');
      assert.equal(fx.removeCalls.length, 1);
      assert.equal(fx.removeCalls[0].force, true);
    } finally {
      await fx.cleanup();
    }
  });

  it('blocks non-force remove when dirty/unpushed or daemon offline before touching container/registry, and removes container BEFORE worktree on force=true', async () => {
    const fx = makeWorktreeFixture();
    try {
      const ws = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/app', name: 'dirty-task', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/dirty' },
      });
      fx.statusByEnv.get(ws.workspace_id).dirty = true;
      fx.statusByEnv.get(ws.workspace_id).ahead = 2;

      await assert.rejects(() => fx.wp.remove(fx.store.principal, ws.workspace_id), err => {
        assert.equal(err.code, 'worktree-dirty-or-unpushed');
        assert.equal(err.worktree_status.dirty, true);
        return true;
      });
      assert.equal(fx.wp.get(fx.store.principal, ws.workspace_id).state, EnvironmentState.ready);
      assert.equal(fx.liveContainers.has(ws.workspace_id), true);
      assert.equal(fx.registry.list().length, 1);

      // Offline daemon with force=false also refuses cleanly before touching registry/container.
      fx.setDaemonOnline(false);
      await assert.rejects(() => fx.wp.remove(fx.store.principal, ws.workspace_id), { code: 'daemon-disconnected' });
      assert.equal(fx.registry.list().length, 1);
      fx.setDaemonOnline(true);

      // Force remove: deletes registry, removes sandbox container FIRST, removes worktree SECOND, and tombstones.
      fx.events.length = 0;
      await fx.wp.remove(fx.store.principal, ws.workspace_id, { force: true });
      const sbIdx = fx.events.findIndex(e => e.startsWith('removeSandbox:'));
      const wtIdx = fx.events.findIndex(e => e.startsWith(`removeWorktree:${ws.workspace_id}:force=true`));
      assert.ok(sbIdx >= 0 && wtIdx > sbIdx, `expected removeSandbox before removeWorktree, got ${JSON.stringify(fx.events)}`);
      assert.equal(fx.worktrees.size, 0);
      const row = fx.store.db.prepare('SELECT state, tombstone FROM workspaces WHERE workspace_id=?').get(ws.workspace_id);
      assert.equal(row.state, EnvironmentState.removed);
      assert.equal(row.tombstone, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it('reclaims untracked orphans and tombstoned worktree records during reconcile while skipping live and running sandboxes', async () => {
    const fx = makeWorktreeFixture();
    try {
      const live = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/app', name: 'live', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/live' },
      });
      fx.orphanWorktrees.set('ws-orphan-dead', { env_id: 'ws-orphan-dead', path: '/tmp/dead', running: false });
      fx.orphanWorktrees.set('ws-orphan-running', { env_id: 'ws-orphan-running', path: '/tmp/running', running: true });
      fx.worktrees.set('ws-tombstoned-leftover', { env_id: 'ws-tombstoned-leftover', path: '/tmp/leftover', mode: 'sandbox-clone' });

      const res = await fx.wp.reconcile();
      await res.settled;
      assert.equal(fx.worktrees.has(live.workspace_id), true, 'live worktree must not be touched');
      assert.equal(fx.orphanWorktrees.has('ws-orphan-dead'), false, 'untracked dead orphan must be reclaimed');
      assert.equal(fx.orphanWorktrees.has('ws-orphan-running'), true, 'running sandbox orphan must be skipped safely');
      assert.equal(fx.worktrees.has('ws-tombstoned-leftover'), false, 'tombstoned/absent record must be reclaimed');
    } finally {
      await fx.cleanup();
    }
  });
});

describe('M2 Part 2: workspace.worktree.{status,settle} RPCs', () => {
  it('supports target status (with unsafe-git-config tamper fallback), zero-secret sandbox push, push_and_remove, and discard_and_remove', async () => {
    const fx = makeWorktreeFixture();
    try {
      const ws = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/app', name: 'rpc-sb', kind: EnvironmentKind.sandbox, worktree: { branch: 'task/rpc' },
      });
      const regular = await fx.wp.create(fx.store.principal, {
        host_id: fx.hostId, root: '/srv/plain', name: 'plain', kind: EnvironmentKind.host,
      });

      let dirtyEntries = [];
      let throwUnsafe = false;
      const pushCalls = [];
      const targetGit = {
        git: 'git',
        root: '/workspace',
        sandbox: true,
        async guard() {},
        async status() {
          if (throwUnsafe) throw new StudioError('unsafe-git-config', 'hook injection detected');
          return { branch: { head: 'task/rpc', oid: 'b'.repeat(40) }, entries: dirtyEntries };
        },
        async run(argv, opts) {
          if (argv.includes('rev-list')) return { exitCode: 0, stdout: '0\t1\n', stderr: '' };
          if (argv.includes('log')) return { exitCode: 0, stdout: `${'b'.repeat(40)}\x1fbbbbbbb\x1f2026-12-19T10:00:00Z\x1fAdd M2\n`, stderr: '' };
          if (argv.includes('push')) { pushCalls.push({ argv, opts }); return { exitCode: 0, stdout: '', stderr: 'To https://github.com/org/repo.git' }; }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      const git = { for: () => targetGit, forget: () => {} };
      const ctx = { workspaces: fx.wp, profiles: fx.profiles, daemons: fx.daemons, git, store: fx.store };

      // Connected status executes on target container git.
      const st = await dispatchWorkspaceWorktreeRpc('workspace.worktree.status', { workspace_id: ws.workspace_id }, undefined, fx.store.principal, ctx);
      assert.equal(st.execution_location, 'container');
      assert.equal(st.ahead, 1);
      assert.equal(st.commits[0].subject, 'Add M2');

      // unsafe-git-config surfaces as tampered=true rather than throwing unhandled error.
      throwUnsafe = true;
      const tamperedSt = await dispatchWorkspaceWorktreeRpc('workspace.worktree.status', { workspace_id: ws.workspace_id }, undefined, fx.store.principal, ctx);
      assert.equal(tamperedSt.tampered, true);
      assert.match(tamperedSt.tamper_reason, /hook injection/);
      throwUnsafe = false;

      // Sandbox push routes through Egress Gateway (zero host credentials loaded).
      const pushed = await dispatchWorkspaceWorktreeRpc('workspace.worktree.settle', { workspace_id: ws.workspace_id, action: 'push' }, undefined, fx.store.principal, ctx);
      assert.equal(pushed.pushed, true);
      assert.equal(pushed.removed, false);
      assert.equal(fx.getCredCalls(), 0, 'sandbox settle push must never load host gitCredentials');
      assert.ok(pushCalls[0].argv.some(a => a.includes('http://127.0.0.1:')));

      // push_and_remove refuses dirty working tree before pushing.
      dirtyEntries = [{ kind: 'modified', staged: false, unstaged: true }];
      await assert.rejects(
        () => dispatchWorkspaceWorktreeRpc('workspace.worktree.settle', { workspace_id: ws.workspace_id, action: 'push_and_remove' }, undefined, fx.store.principal, ctx),
        { code: 'worktree-dirty-or-unpushed' },
      );

      // Clean push_and_remove pushes and removes cleanly.
      dirtyEntries = [];
      const settled = await dispatchWorkspaceWorktreeRpc('workspace.worktree.settle', { workspace_id: ws.workspace_id, action: 'push_and_remove' }, undefined, fx.store.principal, ctx);
      assert.equal(settled.pushed, true);
      assert.equal(settled.removed, true);
      assert.equal(fx.worktrees.size, 0);

      // discard_and_remove rejects missing force_remove and non-worktree workspaces.
      await assert.rejects(
        () => dispatchWorkspaceWorktreeRpc('workspace.worktree.settle', { workspace_id: regular.workspace_id, action: 'discard_and_remove' }, undefined, fx.store.principal, ctx),
        { code: 'invalid-input' },
      );
      await assert.rejects(
        () => dispatchWorkspaceWorktreeRpc('workspace.worktree.settle', { workspace_id: regular.workspace_id, action: 'discard_and_remove', force_remove: true }, undefined, fx.store.principal, ctx),
        { code: 'not-a-worktree' },
      );
    } finally {
      await fx.cleanup();
    }
  });
});

describe('M2 Part 2: WorkspacesTab worktree UI & WorktreeSettleDrawer', () => {
  function mountWorkspacesUI({ hosts, workspaces, intent = null, rpc = async () => ({}) }) {
    let draft = null;
    let slots, index, effects, live, controls, pending;
    const instances = new Map(), calls = [];
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useCallback: fn => fn,
      useState(initial) {
        const state = slots, i = index++;
        if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
        return [state[i], update => { state[i] = typeof update === 'function' ? update(state[i]) : update; }];
      },
      useRef(initial) { return slots[index++] ??= { current: initial }; },
      useEffect(fn, deps) {
        const i = index++, old = slots[i];
        if (old && deps.every((v, j) => Object.is(v, old.deps[j]))) return;
        const effect = slots[i] = { deps };
        effects.push(() => { old?.cleanup?.(); effect.cleanup = fn(); });
      },
    };
    const Tab = createWorkspacesTab({
      React, Button: 'Button', TextInput: 'Input', Field: 'Field',
      call(method, payload) { calls.push([method, payload]); return rpc(method, payload); },
    });
    function visit(node, path) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((child, i) => visit(child, `${path}.${i}`)); return; }
      if (typeof node.type === 'function') {
        const id = `${path}/${node.type.name}:${node.props.key ?? ''}`;
        if (!instances.has(id)) instances.set(id, []);
        live.add(id); slots = instances.get(id); index = 0;
        visit(node.type(node.props), id);
      } else {
        const id = node.props['data-testid'] ?? node.props.testId;
        if (id) controls.set(id, node);
        visit(node.children, path);
      }
    }
    function render() {
      controls = new Map(); live = new Set(); effects = [];
      visit(React.createElement(Tab, {
        t: TEXT.en, data: { loaded: true, hosts, workspaces, profiles: [] }, hostName: id => id,
        workspaceDraft: draft, setWorkspaceDraft: next => { draft = typeof next === 'function' ? next(draft) : next; },
        intent, consumeIntent() {}, load: async () => {}, run: (_k, act) => { pending = act(); },
      }), 'tab');
      for (const [k, s] of instances) if (!live.has(k)) { for (const slot of s) slot?.cleanup?.(); instances.delete(k); }
      for (const effect of effects) effect();
    }
    render();
    return { get: id => controls.get(id)?.props, render, calls, pending: () => pending };
  }

  it('allows opening a managed worktree on an already-open repo root and renders branch chip + settle drawer', async () => {
    const existing = {
      workspace_id: 'ws-wt-1', host_id: 'h1', name: 'feat-a', kind: 'sandbox', state: 'ready',
      remote_root: '/srv/app', connection: { state: ChannelState.connected },
      worktree: { mode: 'sandbox-clone', branch: 'task/feat-a', base_ref: 'main', parent_repo_root: '/srv/app', has_upstream: false },
    };
    const ui = mountWorkspacesUI({
      hosts: [{ host_id: 'h1', name: 'box', docker_ready: true, state: 'ready', tags: [] }],
      workspaces: [existing],
      intent: { openDirectory: true, host_id: 'h1' },
      rpc: async (method) => {
        if (method === 'workspace.worktree.status') {
          return { ...existing.worktree, dirty: false, ahead: 1, behind: 0, commits: [{ hash: '1'.repeat(40), short: '1111111', subject: 'WIP' }], tampered: false, execution_location: 'container' };
        }
        return { workspace_id: 'ws-new' };
      },
    });
    ui.get('workspace-root').onChange('/srv/app'); ui.render();
    ui.get('workspace-name').onChange('feat-b'); ui.render();
    assert.equal(ui.get('workspace-open').disabled, true, 'duplicate root blocked without worktree mode');

    // Enabling worktree mode lifts the duplicate root block and sends worktree payload.
    ui.get('workspace-worktree-toggle').onChange({ target: { checked: true } }); ui.render();
    ui.get('workspace-worktree-branch-input').onChange('task/feat-b'); ui.render();
    ui.get('workspace-worktree-base-input').onChange('main'); ui.render();
    assert.equal(ui.get('workspace-open').disabled, false);
    ui.get('add-workspace').onSubmit({ preventDefault() {} });
    await ui.pending();
    assert.deepEqual(ui.calls.find(([m]) => m === 'workspace.create')?.[1]?.worktree, { branch: 'task/feat-b', base_ref: 'main' });

    // WorkspaceRow renders branch badge & opens WorktreeSettleDrawer (Push disabled when has_upstream=false).
    assert.ok(ui.get('workspace-worktree-branch'));
    ui.get('workspace-worktree-settle').onClick(); ui.render();
    await new Promise(r => setTimeout(r, 10));
    ui.render();
    assert.ok(ui.get('worktree-settle-drawer'));
    assert.ok(ui.get('worktree-no-upstream'));
    assert.equal(ui.get('worktree-push').disabled, true);
    assert.equal(ui.get('worktree-discard-remove').disabled, false);
  });
});
