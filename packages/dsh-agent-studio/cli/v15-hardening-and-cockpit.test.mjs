// v1.5 Tests: Anti-Risk-Control Hardening (stable agy installation_id, active-2h renewal,
// 30s manual refresh cooldown, proxy consistency & Codex/Claude host-proxy fallback)
// + Desktop Cockpit UX Leap (Interactive Diff/Commit Drawer, Live Steer/Approve/Stop Strip & Run Tree).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { SubscriptionAuthHub } from './subscription-auth-hub.mjs';
import { buildAgySandboxEgressRules, subMetaKey } from './subscription-auth-parse.mjs';
import { handleSessionCockpitStatus } from './studio-ux-cockpit-rpc.mjs';
import { dispatchV07Rpc } from './v07-rpc.mjs';
import { RunLineageStore } from './run-lineage.mjs';
import { createCockpitDiffDrawer } from '../client/cockpit-diff-drawer.mjs';
import { createCockpitLiveRunStrip, createCockpitRunsDrawer } from '../client/cockpit-run-strip.mjs';
import { createCockpitModelPicker } from '../client/cockpit-picker.mjs';
import { AUTOMATION_TEXT } from '../client/automation-text.mjs';
import { TEXT } from '../client/i18n.mjs';

function makeTestJwt(exp, extra = {}) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ exp, ...extra })).toString('base64url');
  return `${hdr}.${pay}.sig`;
}

function makeMockCreds() {
  const map = new Map();
  return {
    map,
    async describe(ref) { return { configured: map.has(ref), writable: true }; },
    async resolve(ref) { return map.has(ref) ? { value: map.get(ref), source: 'store' } : undefined; },
    async set(ref, val) { map.set(ref, typeof val === 'string' ? val : val?.value); },
    async unset(ref) { map.delete(ref); },
  };
}

function makeUiHarness() {
  const slotsById = new Map();
  let curId = 'root', idx = 0, pending = [];
  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: init => {
      const slots = slotsById.get(curId); const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef: init => { const slots = slotsById.get(curId); const i = idx++; return slots[i] ??= { current: init }; },
    useEffect: (fn, deps) => {
      const slots = slotsById.get(curId); const i = idx++;
      const prev = slots[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))) {
        pending.push({ id: curId, slot: i, fn, deps, prevCleanup: prev?.cleanup });
      }
    },
  };
  const collect = (node, path = 'r', out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((c, i) => collect(c, `${path}.${i}`, out)); return out; }
    out.push(node);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      if (!slotsById.has(key)) slotsById.set(key, []);
      const pId = curId, pIdx = idx; curId = key; idx = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      curId = pId; idx = pIdx;
      return collect(rendered, key, out);
    }
    (node.children ?? []).forEach((c, i) => collect(c, `${path}.${i}`, out));
    return out;
  };
  const render = el => {
    const nodes = collect(el);
    const fx = pending; pending = [];
    for (const e of fx) {
      e.prevCleanup?.();
      slotsById.get(e.id)[e.slot] = { deps: e.deps, cleanup: e.fn() };
    }
    return nodes;
  };
  const cleanup = () => {
    for (const slots of slotsById.values()) {
      for (const s of slots) if (typeof s?.cleanup === 'function') s.cleanup();
    }
  };
  const byId = (nodes, id) => nodes.find(n => (n.props?.testId ?? n.props?.['data-testid']) === id);
  const Button = p => ({ type: 'button', props: p, children: [p.label] });
  const Problem = p => ({ type: 'div', props: p, children: [String(p.error?.message ?? p.error ?? '')] });
  return { React, render, byId, Button, Problem, cleanup };
}

describe('v1.5 Anti-Risk-Control Subscription Hardening', () => {
  it('adopts & pins stable agy installation_id + enforces same proxy between refresh and sandbox egress', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v15-agy-'));
    const store = new Store(dir);
    try {
      const creds = makeMockCreds();
      const now = 1_900_000_000;
      const execCalls = [];
      let execListener = null;
      const realInstallId = '39788baa-3090-40cd-9dfa-772685e30204';
      const ambientAgy = JSON.stringify({
        auth_method: 'oauth-personal',
        id_token_email: 'user@google.com',
        token: { access_token: 'ya29.old', token_type: 'Bearer', expires_in: 60, expiry: new Date((now + 60) * 1000).toISOString(), refresh_token: '1//secret-rt' },
      });
      const refreshedAgy = JSON.stringify({
        auth_method: 'oauth-personal',
        id_token_email: 'user@google.com',
        token: { access_token: 'ya29.fresh', token_type: 'Bearer', expires_in: 3599, expiry: new Date((now + 3599) * 1000).toISOString(), refresh_token: '1//secret-rt' },
      });
      const fakeClient = {
        closed: false,
        onNotification: (m, fn) => { if (m === 'exec.event') execListener = fn; return () => { if (execListener === fn) execListener = null; }; },
        async fsReadText(target) {
          if (target.targetKey === '/home/ubuntu/.gemini/antigravity-cli/antigravity-oauth-token') return { text: ambientAgy };
          if (target.targetKey === '/home/ubuntu/.gemini/antigravity-cli/installation_id') return { text: `${realInstallId}\n` };
          throw new Error('ENOENT');
        },
        async execStart(params) { execCalls.push({ kind: 'start', params }); return { id: params.id }; },
        async execStdin(params) {
          execCalls.push({ kind: 'stdin', params });
          setImmediate(() => {
            execListener?.({ id: params.id, kind: 'stdout', data_b64: Buffer.from(refreshedAgy).toString('base64') });
            execListener?.({ id: params.id, kind: 'exited', exit_code: 0 });
          });
          return { accepted: true };
        },
      };
      const hostRow = { host_id: 'h1', name: 'rb-arm64', state: 'ready', managed_config_dir: '/home/ubuntu/.agent-studio-daemon/managed', tools: { agy: '/home/ubuntu/.local/bin/agy' } };
      const profContent = { backends: { agy: { env: { HTTPS_PROXY: 'http://127.0.0.1:10080' } } } };
      const hub = new SubscriptionAuthHub({
        store,
        hosts: { list: () => [hostRow], get: () => hostRow },
        profiles: { assigned: () => 'p1', get: () => ({ content: profContent }) },
        daemons: { getClient: () => fakeClient },
        getCredentialProvider: () => creds,
        nowSecFn: () => now,
        proactiveIntervalMs: 0,
      });

      const adopted = await hub.adoptFromHost('owner', 'h1', 'agy');
      assert.equal(adopted.meta.installation_id, realInstallId);
      assert.equal(adopted.meta.origin_proxy_hint, '127.0.0.1:10080');

      // Verify refresh injects exact installation_id & exact same proxy as sandbox egress rules!
      const sbRules = buildAgySandboxEgressRules(profContent);
      assert.equal(sbRules[0].upstream, 'http://127.0.0.1:10080');
      await hub.ensureFreshProjection('agy', 'default', { force: true });
      const start = execCalls.find(c => c.kind === 'start');
      assert.equal(start.params.env.HTTPS_PROXY, sbRules[0].upstream);
      assert.ok(start.params.argv[2].includes(realInstallId), 'agy refresh MUST write pinned installation_id');
      assert.ok(start.params.argv[2].includes('/installation_id'));
      assert.ok(!JSON.stringify(start.params).includes('1//secret-rt'), 'refresh_token MUST stay out of argv/env');

      // SQLite meta remains secret-free while keeping non-secret installation_id & origin_proxy_hint.
      const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(subMetaKey('agy', 'default'));
      assert.ok(row.value.includes(realInstallId));
      assert.ok(!row.value.includes('1//secret-rt'));
      assert.ok(!row.value.includes('ya29.fresh'));
      hub.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips proactive renewal when idle >2h, enforces 30s manual cooldown, and falls back to host proxy for Codex', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-v15-guard-'));
    const store = new Store(dir);
    try {
      const creds = makeMockCreds();
      let now = 1_900_000_000;
      let directCalls = 0;
      let hostProxyCalls = 0;
      let execListener = null;
      const freshJwt1 = makeTestJwt(now + 4000);
      const freshJwt2 = makeTestJwt(now + 14000);

      const proxyClient = {
        closed: false,
        onNotification: (m, fn) => { if (m === 'exec.event') execListener = fn; return () => {}; },
        async execStart(params) {
          hostProxyCalls += 1;
          assert.equal(params.env.HTTPS_PROXY, 'http://127.0.0.1:10080');
          assert.ok(!JSON.stringify(params).includes('rt-codex-secret'), 'refresh_token MUST NOT appear in argv/env');
          return { id: params.id };
        },
        async execStdin(params) {
          const stdin = Buffer.from(params.data_b64, 'base64').toString('utf8');
          assert.ok(stdin.includes('refresh_token=rt-codex-secret'));
          const body = JSON.stringify({ access_token: hostProxyCalls === 1 ? freshJwt1 : freshJwt2, refresh_token: 'rt-codex-secret', expires_in: 4000 });
          setImmediate(() => {
            execListener?.({ id: params.id, kind: 'stdout', data_b64: Buffer.from(body).toString('base64') });
            execListener?.({ id: params.id, kind: 'exited', exit_code: 0 });
          });
          return { accepted: true };
        },
      };
      const hostRow = { host_id: 'h-proxy', name: 'rb-arm64', state: 'ready', tools: { codex: '/usr/bin/codex' } };
      const hub = new SubscriptionAuthHub({
        store,
        hosts: { list: () => [hostRow], get: () => hostRow },
        profiles: { assigned: () => 'p1', get: () => ({ content: { backends: { codex: { env: { HTTPS_PROXY: 'http://127.0.0.1:10080' } } } } }) },
        daemons: { getClient: () => proxyClient },
        getCredentialProvider: () => creds,
        nowSecFn: () => now,
        proactiveIntervalMs: 0,
        fetchImpl: async () => { directCalls += 1; throw new Error('ECONNREFUSED direct blocked'); },
      });

      const expiringJwt = makeTestJwt(now + 180);
      await hub.storeFromRawJson('codex', 'default', JSON.stringify({ tokens: { access_token: expiringJwt, refresh_token: 'rt-codex-secret' } }));

      // 1. Advance 3 hours idle (beyond 2h active window): proactiveRenewTick MUST make ZERO upstream calls!
      now += 3 * 3600;
      await hub.proactiveRenewTick();
      assert.equal(directCalls, 0);
      assert.equal(hostProxyCalls, 0);
      assert.equal(hub.getMeta('codex').active_window, false);

      // 2. Mark user active -> proactiveRenewTick now runs AND falls back cleanly to host proxy when direct fetch fails!
      hub.markUsed('codex');
      assert.equal(hub.getMeta('codex').active_window, true);
      await hub.proactiveRenewTick();
      assert.equal(directCalls, 1);
      assert.equal(hostProxyCalls, 1);

      // 3. Immediate manual force refresh within 30s rejects with refresh-cooldown!
      await assert.rejects(
        () => hub.ensureFreshProjection('codex', 'default', { force: true }),
        err => err?.code === 'refresh-cooldown',
      );
      assert.equal(hostProxyCalls, 1);

      // 4. After 31s cooldown elapses, manual force refresh succeeds!
      now += 31;
      await hub.ensureFreshProjection('codex', 'default', { force: true });
      assert.equal(hostProxyCalls, 2);
      hub.dispose();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v1.5 Desktop Cockpit UX Leap (Diff/Commit, Live Steer/Approve & Run Tree)', () => {
  it('keeps AUTOMATION_TEXT en and zh keys 100% aligned & localizes DSH Native in CockpitModelPicker', () => {
    assert.deepEqual(Object.keys(AUTOMATION_TEXT.en).sort(), Object.keys(AUTOMATION_TEXT.zh).sort());
    const { React, render, byId, Button } = makeUiHarness();
    const Picker = createCockpitModelPicker({ React, call: async () => ({}), Button });
    const rich = {
      session_policy: { backend: 'dsh', model: 'deepseek-chat', permission_mode: 'full_access' },
      code_agents: [
        { id: 'dsh', name: 'DSH 原生', name_en: 'DSH Native', icon: '◈', ready: true, models: [{ id: 'deepseek-chat', label: 'DeepSeek', dsh_provider: 'ds', dsh_model: 'deepseek-chat' }] },
      ],
    };
    const nodes = render(React.createElement(Picker, { t: TEXT.en, sessionId: 's1', rich }));
    const trig = byId(nodes, 'cockpit-model-picker-toggle');
    assert.ok(String(trig.children[0]).includes('DSH Native'));
    assert.ok(!String(trig.children[0]).includes('DSH 原生'));
  });

  it('CockpitDiffDrawer inspects unified diff, stages, 2-click discards, commits & pushes', async () => {
    const { React, render, byId, Button, Problem } = makeUiHarness();
    const calls = [];
    const call = async (method, input) => {
      calls.push([method, input]);
      if (method === 'git.status') {
        return {
          repository: true,
          branch: { head: 'feat/ux', ahead: 1, behind: 0 },
          entries: [{ path: 'src/app.mjs', kind: 'modified', staged: false, unstaged: true }],
        };
      }
      if (method === 'git.diff') return { path: input.path, staged: false, text: '@@ -1,2 +1,2 @@\n-old\n+new\n', truncated: false };
      if (method === 'git.stage') return { repository: true, branch: { head: 'feat/ux', ahead: 1, behind: 0 }, entries: [{ path: 'src/app.mjs', kind: 'modified', staged: true, unstaged: false }] };
      if (method === 'git.discard') return { repository: true, branch: { head: 'feat/ux', ahead: 1, behind: 0 }, entries: [] };
      if (method === 'git.commit') return { commit: { hash: 'abc1234' } };
      if (method === 'git.push') return { pushed: true };
      return {};
    };
    const DiffDrawer = createCockpitDiffDrawer({ React, call, Button, Problem });
    const mount = () => render(React.createElement(DiffDrawer, {
      t: TEXT.en, workspaceId: 'ws-1', initialDiff: { files: [{ path: 'src/app.mjs', additions: 1, deletions: 1 }] },
      diffSource: 'workspace', onChanged: async () => {}, onClose: () => {},
    }));
    let nodes = mount();
    await new Promise(r => setImmediate(r));
    nodes = mount();

    // Expand file diff
    byId(nodes, 'cockpit-diff-file-src/app.mjs').props.onClick();
    await new Promise(r => setImmediate(r));
    nodes = mount();
    assert.ok(calls.some(([m, p]) => m === 'git.diff' && p.path === 'src/app.mjs'));
    assert.ok(byId(nodes, 'cockpit-diff-viewer'));

    // Quick stage & commit
    byId(nodes, 'cockpit-commit-input').props.onChange({ target: { value: 'feat: polish' } });
    nodes = mount();
    await byId(nodes, 'cockpit-commit-form').props.onSubmit({ preventDefault() {} });
    assert.ok(calls.some(([m, p]) => m === 'git.stage' && p.paths[0] === 'src/app.mjs'));
    assert.ok(calls.some(([m, p]) => m === 'git.commit' && p.message === 'feat: polish'));

    // Push
    nodes = mount();
    await byId(nodes, 'cockpit-push-btn').props.onClick();
    assert.ok(calls.some(([m]) => m === 'git.push'));
  });

  it('CockpitLiveRunStrip handles inline approval, steer input, stop & CockpitRunsDrawer renders parent-child tree', async () => {
    const { React, render, byId, Button, Problem, cleanup } = makeUiHarness();
    try {
    const calls = [];
    const call = async (method, input) => {
      calls.push([method, input]);
      if (method === 'agent.control' && input.command === 'attach') return { events: [{ seq: 1, kind: 'text', data: { text: 'working…' } }] };
      return { ok: true };
    };
    const runs = [
      {
        run_id: 'r-root', session_id: 's1', backend: 'agy', model: 'gemini-helium', state: 'running',
        started_at: new Date(Date.now() - 10000).toISOString(), usage_summary: { input_tokens: 1200, output_tokens: 300, cost_usd: 0.004 },
      },
      {
        run_id: 'r-child', session_id: 's-sub', parent_session_id: 's1', parent_run_id: 'r-root',
        backend: 'claude-code', model: 'claude-sonnet-4-6', label: 'verifier', state: 'running',
        pending_approval_id: 'ap-9', pending_approval: { tool_name: 'bash', summary: 'npm test' },
      },
    ];

    const LiveStrip = createCockpitLiveRunStrip({ React, call, Button });
    const mountStrip = () => render(React.createElement(LiveStrip, {
      t: TEXT.en, activeRun: runs[0], sessionRuns: runs, onActionDone: async () => {},
    }));
    let nodes = mountStrip();
    assert.ok(byId(nodes, 'cockpit-inline-approval-r-child'));
    await byId(nodes, 'cockpit-approve-allow-r-child').props.onClick();
    assert.ok(calls.some(([m, p]) => m === 'agent.control' && p.command === 'approve' && p.approval_id === 'ap-9' && p.decision === 'allow'));

    byId(nodes, 'cockpit-steer-input').props.onChange({ target: { value: 'focus on tests' } });
    nodes = mountStrip();
    const steerForm = nodes.find(n => n.type === 'form');
    await steerForm.props.onSubmit({ preventDefault() {} });
    assert.ok(calls.some(([m, p]) => m === 'agent.control' && p.run_id === 'r-root' && p.command === 'input' && p.text === 'focus on tests'));
    nodes = mountStrip();
    await byId(nodes, 'cockpit-stop-run').props.onClick();
    assert.ok(calls.some(([m, p]) => m === 'agent.control' && p.run_id === 'r-root' && p.command === 'interrupt'));

    const RunsDrawer = createCockpitRunsDrawer({ React, call, Button, Problem });
    const mountDrawer = () => render(React.createElement(RunsDrawer, {
      t: TEXT.en, sessionRuns: runs, onActionDone: async () => {}, onClose: () => {},
    }));
    let dNodes = mountDrawer();
    assert.ok(byId(dNodes, 'cockpit-run-node-r-root'));
    assert.ok(byId(dNodes, 'cockpit-run-node-r-child'));
    await byId(dNodes, 'cockpit-run-logs-r-root').props.onClick();
    dNodes = mountDrawer();
    assert.ok(byId(dNodes, 'cockpit-run-logs-output'));

    // Also verify handleSessionCockpitStatus returns parent + child session_runs!
    const cockpit = await handleSessionCockpitStatus('owner', { session_id: 's1' }, null, {
      ctx: { sessions: new Map([['s1', { header: { cwd: '/anchors/ws-1' } }]]) },
      router: { locate: () => ({ anchor: '/anchors/ws-1' }) },
      workspaces: { byAnchor: () => ({ workspace_id: 'ws-1', host_id: 'h1', name: 'demo', kind: 'sandbox', remote_root: '/repo', state: 'ready', connection: { state: 'connected' } }) },
      hosts: { get: () => ({ host_id: 'h1', name: 'rb-arm64', docker_ready: true }) },
      profiles: { assigned: () => null },
      coordinator: { list: () => runs, activeForSession: () => runs[0] },
      runLineage: { decorateRuns: x => x, decorateRun: x => x },
    });
    assert.equal(cockpit.session_runs.length, 2);
    assert.equal(cockpit.session_runs[1].parent_run_id, 'r-root');

    // #162 guard: truncated or detail-free approval hides inline Allow and routes to Review details!
    let openedRuns = 0;
    const truncRuns = [{ run_id: 'r-tr', backend: 'codex', state: 'running', pending_approval_id: 'ap-tr', pending_approval: { approval_id: 'ap-tr', tool_name: 'Bash', summary: 'rm -rf ...', truncated: true, has_details: true } }];
    const tNodes = render(React.createElement(LiveStrip, { t: TEXT.en, activeRun: truncRuns[0], sessionRuns: truncRuns, onOpenRuns: () => { openedRuns += 1; } }));
    assert.equal(byId(tNodes, 'cockpit-approve-allow-r-tr'), undefined, '#162 truncated approval must hide inline Allow');
    byId(tNodes, 'cockpit-approve-review-r-tr').props.onClick();
    assert.equal(openedRuns, 1);

    // Central Super Agent session without Studio anchor still receives central_orchestrator child runs!
    const orchCockpit = await handleSessionCockpitStatus('owner', { session_id: 's1' }, null, {
      ctx: { sessions: new Map([['s1', { header: { cwd: '/tmp/super-agent' } }]]) },
      router: { locate: () => null },
      workspaces: { anchorsRoot: '/anchors' },
      coordinator: { list: () => runs, activeForSession: () => null },
      runLineage: { decorateRuns: x => x, decorateRun: x => x },
    });
    assert.equal(orchCockpit.central_orchestrator, true);
    assert.equal(orchCockpit.session_runs.length, 2);

    // runLineage captures pending_approval details & super_agent.ensure_workspace creates a central non-Studio workspace!
    const dir = mkdtempSync(join(tmpdir(), 'as-v15-sa-'));
    const store = new Store(dir);
    try {
      const lineage = new RunLineageStore({ store });
      lineage.recordEvent('r-ap1', { seq: 4, kind: 'approval_request', data: { approval_id: 'ap-1', request: { tool_name: 'Bash', input: { command: 'npm test' } } } });
      const dec = lineage.decorateRun({ run_id: 'r-ap1', state: 'running', pending_approval_id: 'ap-1' });
      assert.equal(dec.pending_approval.tool_name, 'Bash');
      assert.equal(dec.pending_approval.summary, 'npm test');
      lineage.recordEvent('r-ap1', { seq: 5, kind: 'approval_resolved', data: { approval_id: 'ap-1' } });
      assert.equal(lineage.decorateRun({ run_id: 'r-ap1', state: 'running', pending_approval_id: 'ap-1' }).pending_approval, undefined);
      lineage.dispose();

      const regList = [{ id: 'dsh-studio-1', cwd: join(dir, 'anchors', 'ws-1') }];
      const ctxReg = { list: () => regList, async create(p, name) { const it = { id: 'dsh-super-1', cwd: p, name }; regList.push(it); return it; } };
      const ensured1 = await dispatchV07Rpc('super_agent.ensure_workspace', {}, null, 'owner', {
        ctx: { workspaceRegistry: ctxReg }, store,
        workspaces: { list: () => [{ dsh_workspace_id: 'dsh-studio-1' }], anchorsRoot: join(dir, 'anchors') },
      });
      assert.equal(ensured1.dsh_workspace_id, 'dsh-super-1');
      assert.equal(ensured1.created, true);
      const ensured2 = await dispatchV07Rpc('super_agent.ensure_workspace', {}, null, 'owner', {
        ctx: { workspaceRegistry: ctxReg }, store,
        workspaces: { list: () => [{ dsh_workspace_id: 'dsh-studio-1' }], anchorsRoot: join(dir, 'anchors') },
      });
      assert.equal(ensured2.dsh_workspace_id, 'dsh-super-1');
      assert.equal(ensured2.created, false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // CockpitModelPicker offers 1-click fork & switch when backend switch hits fork_required!
    let forked = null;
    const Picker = createCockpitModelPicker({
      React, Button,
      call: async () => ({ model_switch: { mode: 'fork_required', reason: 'backend_changed', previous_backend: 'codex', backend: 'agy', model: 'subscription/gemini-helium-high' } }),
    });
    const pickerRich = {
      session_policy: { backend: 'codex', model: 'm1', permission_mode: 'auto_edit' },
      code_agents: [{ id: 'agy', name: 'Antigravity', icon: '▲', ready: true, models: [{ id: 'subscription/gemini-helium-high', label: 'Gemini Helium', dsh_provider: 'studio:agy', dsh_model: 'subscription/gemini-helium-high', source: 'subscription' }] }],
    };
    const mountP = () => render(React.createElement(Picker, { t: TEXT.en, sessionId: 's1', rich: pickerRich, onForkSession: o => { forked = o; } }));
    let pNodes = mountP();
    byId(pNodes, 'cockpit-model-picker-toggle').props.onClick();
    pNodes = mountP();
    await byId(pNodes, 'picker-model-Gemini Helium').props.onClick();
    pNodes = mountP();
    byId(pNodes, 'picker-fork-switch-btn').props.onClick();
    assert.equal(forked.backend, 'agy');
    } finally {
      cleanup();
    }
  });
});
