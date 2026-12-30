import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import {
  AssistantMemoryService, AssistantTaskService, AssistantTriageService, extractMemoryDrafts,
} from './extensions-port.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { installAssistantGoalsContext } from './assistant-tasks-rpc.mjs';
import { attachTriageEventHook } from './triage-event-hook.mjs';
import { installWorkspaceModelMemory } from './workspace-model-memory.mjs';
import { installResidentSessionDefaultPreset, isSuperAgentSession, resolveEffectiveSuperAgent } from './super-agent-cockpit.mjs';
import { wireOwnerEvents } from './owner-events-wire.mjs';
import { installClientAssets } from '../client/assets.mjs';

describe('Wave E — Muse-class Layer 1 Personal Assistant Core (Desktop)', () => {
  it('1. AssistantTaskService + task.* RPCs manage multi-goal tasks, enforce Q16/I2 guards, enrich live state, and inject Super Agent context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-e-tasks-'));
    const store = new Store(dir);
    try {
      const assistantTasks = new AssistantTaskService({ store });
      const assistantMemory = new AssistantMemoryService({ store });
      const assistantTriage = new AssistantTriageService({ store });
      const workspaces = {
        list: () => [{ workspace_id: 'ws-demo', name: 'as-rb-demo', host_id: 'h-arm', dsh_workspace_id: 'dsh-ws-1', state: 'ready', connection: { state: 'connected' } }],
      };
      const hosts = { list: () => [{ host_id: 'h-arm', name: 'rb-arm64' }] };
      const coordinator = { list: () => [{ run_id: 'run-1', session_id: 's-demo', environment_id: 'ws-demo', state: 'running', pending_approval_id: 'ap-1' }] };

      // Security: triageMode cannot mutate tasks; plaintext secrets rejected
      assert.throws(
        () => assistantTasks.create('owner', { title: 'Injected task' }, { actor: 'assistant_triage', triageMode: true }),
        /triage-task-mutation-forbidden|cannot mutate assistant tasks/,
      );
      assert.throws(
        () => assistantTasks.create('owner', { title: 'Use key sk-ant-1234567890abcdef12345' }, { actor: 'owner' }),
        /plaintext secret/,
      );

      const deps = { store, workspaces, hosts, coordinator, assistantTasks, assistantMemory, assistantTriage };
      const t1 = await dispatchAssistantRpc('task.create', {
        title: 'Finish report charts', priority: 'normal', status: 'in_progress',
        environment_id: 'ws-demo', session_id: 's-demo', next_step: 'Verify SVG export',
      }, undefined, 'owner', deps);
      const t2 = await dispatchAssistantRpc('task.create', {
        title: 'Unblock PR review', priority: 'high', status: 'waiting_human', next_step: 'Approve diff',
      }, undefined, 'owner', deps);
      assert.equal(t1.task.workspace_name, 'as-rb-demo');
      assert.equal(t1.task.host_name, 'rb-arm64');
      assert.equal(t1.task.live_run_state, 'running');
      assert.equal(t1.task.live_pending_approval, true);

      // Ranking: waiting_human comes before in_progress
      const listed = await dispatchAssistantRpc('task.list', {}, undefined, 'owner', deps);
      assert.deepEqual(listed.tasks.map(t => t.task_id), [t2.task.task_id, t1.task.task_id]);

      // Non-owner cannot delete tasks, but assistant_action can update progress
      await assert.rejects(
        () => dispatchAssistantRpc('task.remove', { task_id: t1.task.task_id }, undefined, 'owner', { ...deps, via: 'orchestrator' }),
        /owner-only-governance|requires direct human owner/,
      );
      const upd = await dispatchAssistantRpc('task.update', {
        task_id: t1.task.task_id, progress_note: '13 SVG charts rendered', status: 'done',
      }, undefined, 'owner', { ...deps, via: 'orchestrator' });
      assert.equal(upd.task.status, 'done');
      assert.ok(upd.task.completed_at);

      // Briefing aggregates open tasks + unconfirmed drafts + triage in 1 call
      assistantMemory.proposeFromText('owner', { text: '我平时用 pnpm，每次先跑单测再提 PR，我的主力机器是 rb-arm64', scope: 'global' }, { actor: 'assistant_action' });
      const briefing = await dispatchAssistantRpc('assistant.briefing.get', {}, undefined, 'owner', deps);
      assert.equal(briefing.tasks.length, 1);
      assert.equal(briefing.counts.open_tasks, 1);
      assert.ok(briefing.memory_drafts.length >= 2, 'should capture new habit/workflow/fact drafts');
      assert.equal(briefing.counts.pending_memory_drafts, briefing.memory_drafts.length);

      // SystemPrompt goals context injects ONLY into verified super-agent sessions (NEVER plain standard central sessions with bash/write, Q16/I3)
      let registeredCtx = null;
      const mockCtx = {
        sessions: new Map([
          ['s-sa', { id: 's-sa', header: { cwd: join(dir, 'super-agent'), agentPreset: 'super-agent' } }],
          ['s-plain-central', { id: 's-plain-central', header: { cwd: join(dir, 'super-agent'), agentPreset: 'standard' } }],
          ['s-ws', { id: 's-ws', header: { cwd: '/anchors/ws-demo', agentPreset: 'standard' } }],
        ]),
        inject: (_deps, fn) => fn({ systemPrompt: { context: cfg => { registeredCtx = cfg; return () => {}; } }, effect: () => {} }),
      };
      const goalHook = installAssistantGoalsContext(mockCtx, { assistantTasks, store, principal: 'owner' });
      assert.equal(registeredCtx.interpolate, false);
      const saText = registeredCtx.text({ session: mockCtx.sessions.get('s-sa') });
      const plainCentralText = registeredCtx.text({ session: mockCtx.sessions.get('s-plain-central') });
      const wsText = registeredCtx.text({ session: mockCtx.sessions.get('s-ws') });
      assert.match(saText, /<studio_assistant_goals nonce="[a-f0-9]+">/);
      assert.match(saText, /Unblock PR review/);
      assert.equal(plainCentralText, '', 'plain standard session in super-agent dir must NOT receive unframed Goal Board');
      assert.equal(wsText, '');
      goalHook.dispose();

      // New natural Chinese/English habit/fact rules smoke check
      const drafts = extractMemoryDrafts('我平时用 pnpm。每次先跑单测再提 PR。My main stack is TypeScript and Go.');
      assert.ok(drafts.length >= 3, `expected >= 3 drafts, got ${JSON.stringify(drafts)}`);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. session.create_managed creates an interactive workspace session, sets title/model, queues initial_prompt, links task, and rejects disconnected envs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-e-sess-'));
    const store = new Store(dir);
    try {
      const assistantTasks = new AssistantTaskService({ store });
      const task = assistantTasks.create('owner', { title: 'Audit data report', environment_id: 'ws-1' }, { actor: 'owner' });
      const wsReady = {
        workspace_id: 'ws-1', name: 'as-rb-demo', host_id: 'h-1', dsh_workspace_id: 'dsh-ws-1',
        anchor_path: '/anchors/ws-1', state: 'ready', connection: { state: 'connected' },
      };
      const wsOffline = {
        workspace_id: 'ws-off', name: 'offline-ws', host_id: 'h-1', dsh_workspace_id: 'dsh-ws-off',
        anchor_path: '/anchors/ws-off', state: 'ready', connection: { state: 'suspended' },
      };
      const workspaces = {
        get: (_p, id) => (id === 'ws-1' ? wsReady : (id === 'ws-off' ? wsOffline : null)),
        list: () => [wsReady, wsOffline],
        byAnchor: (_p, a) => (a === '/anchors/ws-1' ? wsReady : null),
      };
      const router = { locate: cwd => (cwd === '/anchors/ws-1' ? { anchor: '/anchors/ws-1', root: '/remote/ws-1' } : null) };

      let createCalls = 0;
      const renamed = [];
      const selectedModels = [];
      const followups = [];
      const liveSessions = new Map();
      const liveAgents = new Map();
      const ctx = {
        sessions: { get: id => liveSessions.get(id) },
        agents: { get: id => liveAgents.get(id) },
        llm: {
          async resolveCallConfig(sel) {
            if (sel.model === 'bad-model') throw new Error('unknown model');
          },
        },
        get(name) {
          if (name === 'llm') return this.llm;
          if (name === 'sessionController') {
            return {
              async create({ workspaceId }) {
                createCalls += 1;
                assert.equal(workspaceId, 'dsh-ws-1');
                const sid = `sess-managed-${createCalls}`;
                const sess = { id: sid, header: { cwd: '/anchors/ws-1' } };
                liveSessions.set(sid, sess);
                liveAgents.set(sid, {
                  id: sid, session: sess,
                  model: { select: s => selectedModels.push(s) },
                  followup: m => followups.push(m),
                });
                return { sessionId: sid };
              },
              async resolveAgent(sid) { return { agent: liveAgents.get(sid) }; },
            };
          }
          if (name === 'sessionTitle') return { rename: (sess, t) => renamed.push([sess.id, t]) };
          if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
          return null;
        },
      };
      const sessionDefaults = new Map();
      const deps = { ctx, router, store, workspaces, assistantTasks, sessionDefaults };

      // Pre-create Q16 ACL & validation: non-resident orchestrator without matching project, bogus task_id, or invalid model must fail BEFORE controller.create()
      await assert.rejects(
        () => dispatchAssistantRpc('session.create_managed', { environment_id: 'ws-1' }, undefined, 'owner', { ...deps, via: 'mcp' }),
        { code: 'cross-project-forbidden' },
      );
      await assert.rejects(
        () => dispatchAssistantRpc('session.create_managed', { environment_id: 'ws-1', task_id: 'task-nonexistent' }, undefined, 'owner', deps),
        { code: 'task-not-found' },
      );
      await assert.rejects(
        () => dispatchAssistantRpc('session.create_managed', { environment_id: 'ws-1', model: 'orphan-model' }, undefined, 'owner', deps),
        /backend or dsh_provider is required/,
      );
      await assert.rejects(
        () => dispatchAssistantRpc('session.create_managed', { environment_id: 'ws-1', backend: 'opencode', model: 'bad-model' }, undefined, 'owner', deps),
        { code: 'model-unavailable' },
      );
      assert.equal(createCalls, 0, 'failed pre-create checks must never leak orphaned sessions');

      const res = await dispatchAssistantRpc('session.create_managed', {
        environment_id: 'ws-1',
        title: 'Report Audit Thread',
        backend: 'opencode',
        model: 'opencode/deepseek-v4.1-flash-free',
        reasoning_effort: 'high',
        initial_prompt: 'Inspect report/data.js and verify totals.',
        task_id: task.task_id,
      }, undefined, 'owner', deps);

      assert.equal(res.session_id, 'sess-managed-1');
      assert.equal(res.prompt_queued, true);
      assert.deepEqual(renamed, [['sess-managed-1', 'Report Audit Thread']]);
      assert.deepEqual(selectedModels, [{ provider: 'studio:opencode', model: 'opencode/deepseek-v4.1-flash-free', reasoningEffort: 'high' }]);
      assert.equal(followups.length, 1);
      assert.equal(sessionDefaults.get('sess-managed-1')?.backend, 'opencode');
      const linkedTask = assistantTasks.get('owner', task.task_id);
      assert.equal(linkedTask.session_id, 'sess-managed-1');
      assert.equal(linkedTask.status, 'in_progress');

      await assert.rejects(
        () => dispatchAssistantRpc('session.create_managed', { environment_id: 'ws-off' }, undefined, 'owner', deps),
        /workspace-unavailable|not connected/,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. Event-driven triage captures delegated/long run completions and workflow_completed while ignoring trivial short runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-e-triage-'));
    const store = new Store(dir);
    try {
      const assistantTriage = new AssistantTriageService({ store });
      let coordCb = null;
      let wfCb = null;
      const published = [];
      const unsub = attachTriageEventHook({
        principal: 'owner',
        assistantTriage,
        coordinator: { subscribeAll: cb => { coordCb = cb; return () => {}; } },
        runLineage: {
          decorateRun: raw => (raw.run_id === 'r-deleg'
            ? { ...raw, parent_session_id: 's-sa', label: 'Build landing page' }
            : raw),
        },
        workflowEngine: { onEvent: cb => { wfCb = cb; return () => {}; } },
        hub: { publish: ev => published.push(ev) },
      });

      // Trivial short non-delegated run (raw coordinator view with created_at/updated_at) -> ignored
      coordCb({ kind: 'exited', run_id: 'r-short', data: { exit_code: 0 } }, {
        run_id: 'r-short', environment_id: 'ws-1', state: 'completed', backend: 'codex',
        created_at: new Date(Date.now() - 2000).toISOString(), updated_at: new Date().toISOString(),
      });
      // Long-running non-delegated run (using raw coordinator created_at/updated_at >= 20s) -> ingested
      coordCb({ kind: 'exited', run_id: 'r-long', data: { exit_code: 0 } }, {
        run_id: 'r-long', environment_id: 'ws-1', state: 'completed', backend: 'codex',
        created_at: new Date(Date.now() - 35_000).toISOString(), updated_at: new Date().toISOString(),
      });
      // Delegated run decorated via runLineage -> ingested
      coordCb({ kind: 'exited', run_id: 'r-deleg', data: { exit_code: 0 } }, {
        run_id: 'r-deleg', environment_id: 'ws-1', state: 'completed', backend: 'opencode',
      });
      // Workflow completed -> ingested
      wfCb({ type: 'workflow_completed', workflow_run_id: 'wfr-99', playbook_id: 'default-general', title: 'Ship v2', environment_id: 'ws-1' });

      await new Promise(r => setTimeout(r, 40));
      const open = assistantTriage.listTriage('owner', { state: 'open', limit: 20 });
      assert.ok(!open.some(i => i.dedupe_key === 'run_done:r-short'), 'short trivial run should not spam triage');
      assert.ok(open.some(i => i.dedupe_key === 'run_done:r-long'), 'long run completion using created_at/updated_at should enter feed');
      assert.ok(open.some(i => i.dedupe_key === 'run_done:r-deleg'), 'delegated run decorated via runLineage should enter feed');
      assert.ok(open.some(i => i.dedupe_key === 'wf:workflow_completed:wfr-99'), 'workflow completion should enter feed');
      assert.ok(published.some(e => e.topic === 'assistant' && e.action === 'triage_ingested'));
      unsub();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. Blank sessions in Resident Super Agent dir auto-select super-agent preset; live preset takes precedence; client bundle parses cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-e-preset-'));
    const store = new Store(dir);
    try {
      const listeners = new Map();
      const presetSwitches = [];
      let currentPreset = 'standard';
      const sessionsMap = new Map();
      const presetsSvc = {
        presetForSession: () => currentPreset,
        async select(agent, id) { presetSwitches.push([agent.id, id]); currentPreset = id; },
      };
      const ctx = {
        sessions: { get: id => sessionsMap.get(id) },
        get(name) { return name === 'agentPresets' ? presetsSvc : null; },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
      };

      // Live preset takes precedence over stale header.agentPreset
      const staleHdrSess = { id: 's-stale', header: { cwd: join(dir, 'super-agent'), agentPreset: 'super-agent' } };
      sessionsMap.set('s-stale', staleHdrSess);
      assert.equal(isSuperAgentSession(ctx, 's-stale', staleHdrSess.header.cwd), false, 'live standard preset must win over stale super-agent header');

      const hook = installWorkspaceModelMemory(ctx, { store, principal: 'owner' });
      const emit = async (ev, payload) => { for (const fn of listeners.get(ev) ?? []) await fn(payload); };

      // Unrecorded blank session in Super Agent dir auto-switches to super-agent asynchronously (never blocking serial agent/created)
      currentPreset = null;
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-new-sa',
          session: { id: 's-new-sa', inheritedEventCount: 0, header: { cwd: join(dir, 'super-agent') }, readEvents: async () => [] },
          model: { select: () => {} },
        },
      });
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(presetSwitches, [['s-new-sa', 'super-agent']]);

      // Explicit standard / custom preset on a blank session is NOT clobbered (P0-6)
      currentPreset = 'standard';
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-explicit-std',
          session: { id: 's-explicit-std', inheritedEventCount: 0, header: { cwd: join(dir, 'super-agent'), agentPreset: 'standard' }, readEvents: async () => [] },
          model: { select: () => {} },
        },
      });
      currentPreset = 'custom-researcher';
      await emit('agent/created', {
        source: 'startup',
        agent: {
          id: 's-custom',
          session: { id: 's-custom', inheritedEventCount: 0, header: { cwd: join(dir, 'super-agent'), agentPreset: 'custom-researcher' }, readEvents: async () => [] },
          model: { select: () => {} },
        },
      });
      // Non-blank session with turns is NEVER auto-switched
      currentPreset = 'standard';
      await emit('agent/created', {
        source: 'resume',
        agent: {
          id: 's-started',
          session: { id: 's-started', inheritedEventCount: 0, header: { cwd: join(dir, 'super-agent'), agentPreset: 'standard' }, readEvents: async () => [{ type: 'turn/start' }] },
          model: { select: () => {} },
        },
      });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(presetSwitches.length, 1);
      hook.dispose();

      // Verify client asset inlining for super-agent-briefing.mjs parses cleanly
      const routes = new Map();
      const disposeAssets = installClientAssets({
        webServer: { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path); } },
        admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      });
      const chunks = [];
      routes.get('/agent-studio-assets/workspaces-tab.mjs')(
        { method: 'GET', headers: {} },
        { setHeader() {}, end(b) { if (b) chunks.push(Buffer.from(b)); } },
      );
      const src = Buffer.concat(chunks).toString('utf8');
      assert.match(src, /createSuperAgentBriefing/);
      assert.match(src, /sab-tab-tasks/);
      const stripped = src.replace(/^import\s+.*$/gm, '').replace(/^export\s+/gm, '');
      assert.doesNotThrow(() => new Function(stripped));
      disposeAssets();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. Cold stored preset prevents Super Agent flicker, sessionController.create preserves super-agent on blank reuse, and agent-preset/selected emits SSE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wave-e-live-preset-'));
    const store = new Store(dir);
    try {
      const saDir = join(dir, 'super-agent');
      const otherDir = join(dir, 'app-repo');
      let closed = 0;
      const persistence = {
        async open(id) {
          if (id === 's-downgraded') {
            return {
              header: { id, cwd: saDir, agentPreset: 'super-agent' },
              async read() { return { events: [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }] }; },
              async close() { closed += 1; },
            };
          }
          return {
            header: { id, cwd: saDir, agentPreset: 'super-agent' },
            async read() { return { events: [] }; },
            async close() { closed += 1; },
          };
        },
      };
      const coldCtx = { sessions: { get: () => undefined } };
      const downgraded = await resolveEffectiveSuperAgent(coldCtx, persistence, 's-downgraded', saDir, { store, principal: 'owner' });
      assert.deepEqual(downgraded, { isSuper: false, residentPlain: true });
      const trueSa = await resolveEffectiveSuperAgent(coldCtx, persistence, 's-real-sa', saDir, { store, principal: 'owner' });
      assert.deepEqual(trueSa, { isSuper: true, residentPlain: false });
      assert.equal(closed, 2);

      // sessionController.create wrapper defaults unnamed resident workspace requests to super-agent (incl. blank reuse)
      const calls = [];
      class FakeSessionController {
        async create(req) { calls.push(req); return { sessionId: req.sessionId ?? 's-mint', agentPreset: req.agentPreset ?? 'standard' }; }
      }
      const sc = new FakeSessionController();
      const protoCreate = FakeSessionController.prototype.create;
      const listeners = new Map();
      const ctx = {
        workspaceRegistry: {
          get: id => (id === 'ws-sa' ? { id: 'ws-sa', defaultEnvironmentId: 'env-sa' } : { id: 'ws-app', defaultEnvironmentId: 'env-app' }),
          environments: { mainDirectory: id => (id === 'env-sa' ? saDir : otherDir) },
        },
        get: name => (name === 'sessionController' ? sc : (name === 'agentPresets' ? { defaultId: 'standard' } : null)),
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
      };
      const wrap = installResidentSessionDefaultPreset(ctx, { store, principal: 'owner' });
      await sc.create({ workspaceId: 'ws-sa' });
      await sc.create({ workspaceId: 'ws-sa', sessionId: 's-blank-reuse' });
      await sc.create({ workspaceId: 'ws-sa', agentPreset: 'standard' });
      await sc.create({ workspaceId: 'ws-app' });
      assert.deepEqual(calls.map(c => c.agentPreset), ['super-agent', 'super-agent', 'standard', undefined]);
      assert.equal(Object.getPrototypeOf(sc).create, protoCreate);
      wrap.dispose();
      assert.equal(Object.prototype.hasOwnProperty.call(sc, 'create'), false);

      // wireOwnerEvents forwards DSH agent-preset/selected to SSE assistant topic
      const published = [];
      const unwire = wireOwnerEvents({ ctx, principal: 'owner', hub: { publish: ev => published.push(ev) } });
      for (const fn of listeners.get('agent-preset/selected') ?? []) fn('s-blank-reuse', 'super-agent');
      assert.ok(published.some(e => e.topic === 'assistant' && e.action === 'session_preset_changed' && e.resource_id === 's-blank-reuse'));
      unwire();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
