// Wave 2 Layer 1 Resident Personal Assistant Closed-Loop Test Suite:
// - Singleton Resident Assistant workspace & session reuse (assistant.home.open/bind)
// - dsh-schedule mount + controlled studio_session_followup (managed workspace only, I3 non-central, rate limit)
// - Real DSH 0.4 dsh-system-prompt live memory injection (interpolate:false) + SQL query-before-LIMIT fix
// - triage.config.set + triage.status + real triage.promote (assistant & workflow)
// - Unified Attention Inbox (checkpoints + deduplicated triage) + ambient SSE detail & alerts
// - Proactive WebPush/IM push, Scheduled Morning Digest, Mobile PWA Assistant tab, IM commands, CLI & MCP
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EnvironmentState, Store, StudioError } from '../store.mjs';
import {
  NotifyService, createDigestPushScheduler, createMobileApprovalHttp,
  executeImCommand, parseImCommand, saveDigestSchedule,
} from '../../agent-studio-extensions/index.mjs';
import { createStudioTriageBridge, deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { installStudioMemoryContext } from './assistant-home.mjs';
import { buildAttentionInbox, settleInboxItems } from './attention-inbox.mjs';
import { createServer as createMcpServer } from './mcp-server.mjs';
import { createNotifyCommandHost } from './notify-assistant-wire.mjs';
import { OwnerEventHub } from './owner-events.mjs';
import { buildSuperAgentPresetDefinition } from './super-agent.mjs';
import { THREE_LAYER_COMMANDS } from './three-layer-commands.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { ewBackgroundAlertForChange } from '../client/event-widgets.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-w2-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, principal: store.principal };
}

describe('Wave 2.1: Singleton Resident Assistant Home, dsh-schedule & controlled session.followup', () => {
  it('creates dedicated <state>/assistant workspace, reuses live singleton session, and respects archived/new_thread', async t => {
    const { dir, store, principal } = makeStore(t);
    const createdDirs = [];
    const wsItems = [{ id: 'dsh-user-repo', cwd: '/home/ubuntu/my-app', sessionIds: [] }];
    const archivedSessionIds = [];
    const ctx = {
      sessions: new Map(),
      workspaceRegistry: {
        list: () => wsItems,
        archivedSessionIds,
        create: async (cwd, name) => {
          createdDirs.push({ cwd, name });
          const item = { id: 'dsh-asst-home', cwd, name, sessionIds: [] };
          wsItems.push(item);
          return item;
        },
      },
    };
    const runtime = createThreeLayerRuntime({ ctx, store, workspaces: { list: () => [], anchorsRoot: join(dir, 'anchors') } });
    t.after(() => runtime.dispose());

    // First open creates dedicated <state>/assistant (NEVER steals user's /home/ubuntu/my-app!).
    const h1 = await dispatchThreeLayerRpc('assistant.home.open', {}, undefined, principal, { ...runtime, ctx, store, workspaces: { list: () => [], anchorsRoot: join(dir, 'anchors') } });
    assert.equal(h1.dsh_workspace_id, 'dsh-asst-home');
    assert.equal(h1.created_workspace, true);
    assert.equal(h1.needs_new_session, true);
    assert.equal(createdDirs[0].cwd, join(dir, 'assistant'));

    // Bind live singleton session -> subsequent open reuses it!
    ctx.sessions.set('sess-res-1', { id: 'sess-res-1', header: { cwd: join(dir, 'assistant'), agentPreset: 'super-agent' } });
    await dispatchThreeLayerRpc('assistant.home.bind', { dsh_workspace_id: 'dsh-asst-home', session_id: 'sess-res-1' }, undefined, principal, { ...runtime, ctx, store });
    const h2 = await dispatchThreeLayerRpc('assistant.home.open', {}, undefined, principal, { ...runtime, ctx, store, workspaces: { list: () => [] } });
    assert.equal(h2.session_id, 'sess-res-1');
    assert.equal(h2.needs_new_session, false);

    // new_thread=true requests fresh thread without clobbering workspace
    const hNew = await dispatchThreeLayerRpc('assistant.home.open', { new_thread: true }, undefined, principal, { ...runtime, ctx, store, workspaces: { list: () => [] } });
    assert.equal(hNew.dsh_workspace_id, 'dsh-asst-home');
    assert.equal(hNew.needs_new_session, true);

    // Archiving the bound session causes open to drop it cleanly
    archivedSessionIds.push('sess-res-1');
    const hArch = await dispatchThreeLayerRpc('assistant.home.open', {}, undefined, principal, { ...runtime, ctx, store, workspaces: { list: () => [] } });
    assert.equal(hArch.session_id, null);
    assert.equal(hArch.needs_new_session, true);
  });

  it('mounts @deepseek-ai/dsh-tool-schedule in super-agent and allows verified Resident Assistant followup ONLY to managed workspaces (never central I3)', async t => {
    const preset = buildSuperAgentPresetDefinition({ studioToolNames: ['studio_session_followup'] });
    assert.ok(preset.plugins.some(p => p.name === '@deepseek-ai/dsh-tool-schedule'), 'dsh-tool-schedule must be mounted');

    const { store, principal } = makeStore(t);
    const wsList = [
      { workspace_id: 'ws-a', host_id: 'h1', name: 'A', anchor_path: '/a/ws-a' },
      { workspace_id: 'ws-b', host_id: 'h1', name: 'B', anchor_path: '/a/ws-b' },
    ];
    const workspaces = { list: () => wsList, get: (_p, id) => wsList.find(w => w.workspace_id === id), byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null };
    const router = { locate: cwd => (cwd.startsWith('/a/') ? { anchor: cwd } : null) };
    const followups = [];
    const ctx = {
      sessions: new Map([
        ['sess-resident', { id: 'sess-resident', header: { cwd: '/state/assistant', agentPreset: 'super-agent' } }],
        ['sess-central-other', { id: 'sess-central-other', header: { cwd: '/home/ubuntu/central' } }],
        ['sess-ws-a', { id: 'sess-ws-a', header: { cwd: '/a/ws-a' } }],
        ['sess-ws-b', { id: 'sess-ws-b', header: { cwd: '/a/ws-b' } }],
      ]),
      workingDirectory: { get: s => s.header.cwd },
      sessionController: { resolveAgent: async () => ({ agent: { followup: msg => followups.push(msg) } }) },
    };
    const runtime = createThreeLayerRuntime({ ctx, router, store, workspaces });
    t.after(() => runtime.dispose());
    const projA = runtime.projects.create(principal, { name: 'ProjA', workspace_ids: ['ws-a'] });
    runtime.projects.create(principal, { name: 'ProjB', workspace_ids: ['ws-b'] });
    await dispatchThreeLayerRpc('assistant.home.bind', { dsh_workspace_id: 'dsh-asst', session_id: 'sess-resident' }, undefined, principal, { ...runtime, ctx, store });

    // 1. Verified Resident Assistant -> managed workspace session succeeds via agent.followup()
    const ok = await dispatchThreeLayerRpc('session.followup', {
      caller_session_id: 'sess-resident', target_session_id: 'sess-ws-a', project_id: projA.project_id, message: 'Run unit tests',
    }, undefined, principal, { ...runtime, ctx, router, store, workspaces, via: 'orchestrator' });
    assert.equal(ok.queued, true);
    assert.equal(followups.length, 1);

    // 2. Resident Assistant -> central-host session STILL mechanically blocked (I3)!
    await assert.rejects(
      () => dispatchThreeLayerRpc('session.followup', {
        caller_session_id: 'sess-resident', target_session_id: 'sess-central-other', message: 'escape attempt',
      }, undefined, principal, { ...runtime, ctx, router, store, workspaces, via: 'orchestrator' }),
      err => err instanceof StudioError && err.code === 'central-session-relay-forbidden',
    );

    // 3. Unverified central session spoofing caller_session_id -> blocked!
    await assert.rejects(
      () => dispatchThreeLayerRpc('session.followup', {
        caller_session_id: 'sess-central-other', target_session_id: 'sess-ws-a', message: 'spoof',
      }, undefined, principal, { ...runtime, ctx, router, store, workspaces, via: 'orchestrator' }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );

    // 4. Project mismatch from Resident Assistant when project_id is specified -> blocked!
    await assert.rejects(
      () => dispatchThreeLayerRpc('session.followup', {
        caller_session_id: 'sess-resident', target_session_id: 'sess-ws-b', project_id: projA.project_id, message: 'wrong proj',
      }, undefined, principal, { ...runtime, ctx, router, store, workspaces, via: 'orchestrator' }),
      err => err instanceof StudioError && err.code === 'cross-project-forbidden',
    );
  });
});

describe('Wave 2.2: Live DSH 0.4 dsh-system-prompt Memory Injection & SQL Query-Before-LIMIT', () => {
  it('injects global + project-scoped memories into real @deepseek-ai/dsh-system-prompt with interpolate:false (safe on {{vars}})', async t => {
    const dshModRoot = join(REPO_ROOT, '.deps/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
    const spPath = join(dshModRoot, 'dsh-system-prompt/lib/index.js');
    const cordisPath = join(dshModRoot, 'cordis/lib/index.js');
    assert.ok(existsSync(spPath), 'pinned @deepseek-ai/dsh-system-prompt must exist in .deps');
    const { SystemPrompt, renderContextSnapshot } = await import(pathToFileURL(spPath).href);
    const { Context, Service } = await import(pathToFileURL(cordisPath).href);

    const { store, principal } = makeStore(t);
    const wsList = [
      { workspace_id: 'ws-a', anchor_path: '/a/ws-a' },
      { workspace_id: 'ws-b', anchor_path: '/a/ws-b' },
    ];
    const workspaces = { list: () => wsList, byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null };
    const router = { locate: cwd => (cwd?.startsWith('/a/') ? { anchor: cwd } : null) };
    const runtime = createThreeLayerRuntime({ store, workspaces });
    t.after(() => runtime.dispose());

    const projA = runtime.projects.create(principal, { name: 'Alpha', workspace_ids: ['ws-a'] });
    const projB = runtime.projects.create(principal, { name: 'Beta', workspace_ids: ['ws-b'] });
    // Store memory containing literal `{{bad syntax}}` & `{{goal}}` — interpolate:false MUST NOT throw!
    runtime.assistantMemory.put(principal, { scope: 'global', category: 'preference', key: 'template_hint', value: 'Use {{goal}} and {{bad syntax}} safely' });
    runtime.assistantMemory.put(principal, { scope: 'project', project_id: projA.project_id, category: 'decision', key: 'db_engine', value: 'SQLite WAL only' });
    runtime.assistantMemory.put(principal, { scope: 'project', project_id: projB.project_id, category: 'decision', key: 'secret_beta', value: 'Beta-only detail' });

    const ctx = new Context();
    class StubProjections extends Service {
      constructor(c) { super(c, 'sessionProjections', true); }
      async register() { return { stateOf: () => ({ sections: [], complete: false, needsRebuild: false }) }; }
    }
    const projFork = ctx.plugin(StubProjections);
    const spFork = ctx.plugin(SystemPrompt);
    t.after(() => { spFork.dispose(); projFork.dispose(); });
    await projFork.await();
    await spFork.await();
    const hook = installStudioMemoryContext(ctx, {
      assistantMemory: runtime.assistantMemory, router, workspaces, projects: runtime.projects, principal,
    });
    t.after(() => hook.dispose());
    await new Promise(r => setTimeout(r, 20));

    const sp = ctx.get('systemPrompt');
    assert.ok(sp && typeof sp.assemble === 'function', 'real SystemPrompt service must mount on Cordis');
    const assembledA = await sp.assemble({ session: { id: 's-a', header: { cwd: '/a/ws-a' } } });
    const ctxTextA = renderContextSnapshot(assembledA);
    assert.match(ctxTextA, /<studio_memory_context nonce="[a-f0-9]+">/);
    assert.match(ctxTextA, /Use \{\{goal\}\} and \{\{bad syntax\}\} safely/);
    assert.match(ctxTextA, /SQLite WAL only/);
    assert.doesNotMatch(ctxTextA, /Beta-only detail/, 'must never leak other project memories');

    // SQL query-before-LIMIT fix: add 10 newer memories, then search for an older entry with limit=3 -> MUST find it!
    runtime.assistantMemory.put(principal, { key: 'needle_old_key', value: 'ancient_unique_marker_xyz' });
    for (let i = 0; i < 8; i += 1) {
      runtime.assistantMemory.put(principal, { key: `newer_${i}`, value: `val_${i}` });
    }
    const found = runtime.assistantMemory.list(principal, { query: 'ancient_unique_marker', limit: 3 });
    assert.equal(found.length, 1);
    assert.equal(found[0].key, 'needle_old_key');
  });
});

describe('Wave 2.3 & 2.4: triage.config.set, real triage.promote, unified Inbox dedup & ambient alerts', () => {
  it('configures central triage override, promotes triage to Assistant & Workflow, deduplicates Inbox & sanitizes SSE', async t => {
    const { store, principal } = makeStore(t);
    const wsList = [{ workspace_id: 'ws-1', host_id: 'h1', name: 'App', anchor_path: '/a/ws-1', state: EnvironmentState.ready }];
    const workspaces = { list: () => wsList, get: (_p, id) => wsList.find(w => w.workspace_id === id), byAnchor: (_p, a) => wsList.find(w => w.anchor_path === a) ?? null };
    const router = { locate: cwd => (cwd?.startsWith('/a/') ? { anchor: cwd } : null) };
    const followups = [];
    const ctx = {
      sessions: new Map([['sess-asst', { id: 'sess-asst', header: { cwd: '/state/assistant', agentPreset: 'super-agent' } }]]),
      workspaceRegistry: { list: () => [{ id: 'dsh-asst', cwd: '/state/assistant', sessionIds: ['sess-asst'] }], archivedSessionIds: [] },
      sessionController: { resolveAgent: async () => ({ agent: { followup: msg => followups.push(msg) } }) },
    };
    const runtime = createThreeLayerRuntime({ ctx, router, store, workspaces });
    t.after(() => runtime.dispose());
    await dispatchThreeLayerRpc('assistant.home.bind', { dsh_workspace_id: 'dsh-asst', session_id: 'sess-asst' }, undefined, principal, { ...runtime, ctx, store });

    // 1. triage.config.set rejects studio:* & primary, accepts valid central model
    const fakeLlm = { stream: async function* () {} };
    const bridge = createStudioTriageBridge({ get: k => (k === 'llm' ? fakeLlm : undefined) }, { store, principal });
    t.after(() => bridge.dispose());
    await assert.rejects(
      () => dispatchThreeLayerRpc('triage.config.set', { provider: 'studio:codex', model: 'o3' }, undefined, principal, { ...runtime, store, getTriageStatus: bridge.getStatus }),
      err => err instanceof StudioError && err.code === 'triage-invalid-provider',
    );
    const cfgRes = await dispatchThreeLayerRpc('triage.config.set', { provider: 'deepseek-official', model: 'deepseek-flash' }, undefined, principal, { ...runtime, store, getTriageStatus: bridge.getStatus });
    assert.equal(cfgRes.status.configured, true);
    assert.equal(cfgRes.status.source, 'studio_override');
    assert.equal(cfgRes.status.route, 'deepseek-official/deepseek-flash');

    // 2. Real triage.promote -> assistant (queues followup) & workflow (starts detached workflow)
    const { item: t1 } = await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'manual', title: 'Urgent crash in auth', payload: 'panic in login', environment_id: 'ws-1' });
    const pAsst = await dispatchThreeLayerRpc('triage.promote', { triage_id: t1.triage_id, mode: 'assistant' }, undefined, principal, { ...runtime, ctx, router, store, workspaces });
    assert.equal(pAsst.queued_to_session, true);
    assert.equal(pAsst.item.state, 'promoted');
    assert.equal(pAsst.item.promoted_ref, 'sess-asst');
    assert.equal(followups.length, 1);

    const { item: t2 } = await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'ci_event', title: 'CI failure on PR #7', payload: 'test failed', environment_id: 'ws-1' });
    const pWf = await dispatchThreeLayerRpc('triage.promote', { triage_id: t2.triage_id, mode: 'workflow' }, undefined, principal, { ...runtime, ctx, router, store, workspaces });
    assert.equal(pWf.mode, 'workflow');
    assert.ok(pWf.workflow?.workflow_run_id);
    assert.equal(pWf.item.promoted_ref, pWf.workflow.workflow_run_id);

    // 3. Unified Attention Inbox folds checkpoints + deduplicates triage against live runs!
    const cp = runtime.assistantTriage.parkCheckpoint(principal, { environment_id: 'ws-1', title: 'Morning Deploy Gate', summary: 'Approve deploy' });
    await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'run_terminal', dedupe_key: 'run_fail:r-dup', title: 'Run failed r-dup', payload: 'err' });
    const { item: tUnique } = await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'webhook', dedupe_key: 'wh:unique-1', title: 'Security alert critical', payload: 'critical' });
    const inbox = buildAttentionInbox(principal, {}, {
      workspaces,
      hosts: { list: () => [{ host_id: 'h1', name: 'lab', state: 'ready' }] },
      coordinator: { list: () => [{ run_id: 'r-dup', environment_id: 'ws-1', state: 'failed', backend: 'codex' }] },
      assistantTriage: runtime.assistantTriage,
    });
    assert.equal(inbox.checkpoints.length, 1);
    assert.equal(inbox.checkpoints[0].checkpoint_id, cp.checkpoint_id);
    assert.equal(inbox.triage.length, 1, 'duplicate run_fail:r-dup triage MUST be deduplicated');
    assert.equal(inbox.triage[0].triage_id, tUnique.triage_id);

    // inbox.settle supports triage_ids
    const settled = settleInboxItems(principal, { triage_ids: [tUnique.triage_id] }, { assistantTriage: runtime.assistantTriage });
    assert.deepEqual(settled.settled_triage_ids, [tUnique.triage_id]);

    // 4. OwnerEventHub allowlists sanitized assistant/workflow details & strips raw secret payloads; ewBackgroundAlertForChange fires!
    const hub = new OwnerEventHub({ buildSnapshot: () => ({ summary: {}, pending_approvals: [] }) });
    t.after(() => hub.dispose());
    const ev = hub.publish({ topic: 'assistant', action: 'triage_ingested', resource_id: 'trg-9', detail: { triage_id: 'trg-9', priority: 'urgent', source_kind: 'ci_event', raw_secret: 'sk-LEAK' } });
    assert.equal(ev.detail.priority, 'urgent');
    assert.equal(ev.detail.raw_secret, undefined, 'unlisted fields must be stripped by SSE sanitizer');
    assert.ok(ewBackgroundAlertForChange(ev, false)?.title.includes('urgent'));
    assert.ok(ewBackgroundAlertForChange({ topic: 'workflow', action: 'workflow_sleeping', detail: { checkpoint_id: 'hcp-1' } }, true)?.title.includes('过夜检查点'));
  });
});

describe('Wave 2.5: Proactive Push, Digest Scheduler, Mobile PWA Assistant Tab, IM Commands, CLI & MCP', () => {
  it('delivers I17-redacted assistant IM/WebPush cards, runs digest scheduler, serves 3-tab PWA, and handles IM/CLI/MCP Layer 1 commands', async t => {
    const { store, principal } = makeStore(t);
    const sentCards = [];
    const fakeFetch = async (url, init) => { sentCards.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => 'ok' }; };
    const runtime = createThreeLayerRuntime({ store, workspaces: { list: () => [] } });
    t.after(() => runtime.dispose());

    // 1. NotifyService.notifyAssistantEvent + Digest Push Scheduler
    const notify = new NotifyService({
      store,
      coordinator: { list: () => [] },
      credentials: { resolve: async () => 'sec-tok-999' },
      getCentralOrigin: () => 'https://studio.example.test',
      fetchImpl: fakeFetch,
    });
    t.after(() => notify.dispose());
    notify.createChannel(principal, {
      name: 'Ops Feishu', kind: 'feishu', callback_mode: 'pwa_link_only',
      secret_ref: 'AGENT_STUDIO_FEISHU_HOOK',
      config: { webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook' },
    });
    await notify.notifyAssistantEvent(principal, {
      type: 'urgent_triage', dedupe_key: 'trg-push-1', triage_id: 'trg-push-1',
      title: 'Urgent build alert', summary: 'Check secret sec-tok-999 redaction',
    });
    assert.equal(sentCards.length, 1);
    assert.doesNotMatch(JSON.stringify(sentCards[0].body), /sec-tok-999/, 'I17: secrets must be redacted from assistant IM cards');
    assert.match(JSON.stringify(sentCards[0].body), /agent-studio-mobile\/\?tab=assistant/);

    await runtime.assistantTriage.ingestEvent(principal, { source_kind: 'manual', title: 'Review PR #12', payload: 'needs action' });
    saveDigestSchedule(store, principal, { enabled: true, hour_utc: 8, minute_utc: 0 });
    const sched = createDigestPushScheduler({
      store, principal,
      buildDigest: p => runtime.assistantTriage.buildMorningDigest(p),
      notifyAssistantEvent: (p, ev) => notify.notifyAssistantEvent(p, ev),
      nowMsFn: () => Date.parse('2026-12-29T08:15:00Z'),
    });
    const tick1 = await sched.tick();
    assert.equal(tick1.sent, true);
    const tick2 = await sched.tick();
    assert.equal(tick2.skipped, 'already_sent');

    // 2. Mobile PWA serves 3 tabs + valid JS app.mjs containing assistant-pane & SW assistant notification support
    const pwa = createMobileApprovalHttp({ notifyService: notify, admit: () => ({ peer: { principal: { kind: 'owner' } } }) });
    const getPwa = path => new Promise(resolveRes => {
      const headers = {};
      const chunks = [];
      pwa.handlePwa({ method: 'GET', url: path, headers: {} }, {
        setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
        end: b => resolveRes({ status: 200, headers, body: b ? String(b) : '' }),
      });
    });
    const html = await getPwa('/agent-studio-mobile/');
    assert.match(html.body, /data-testid="mobile-tab-assistant"/);
    assert.match(html.body, /id="assistant-pane"/);
    const appJs = await getPwa('/agent-studio-mobile/app.mjs');
    assert.doesNotThrow(() => new Function(appJs.body), 'Mobile PWA app.mjs must parse with valid JS syntax');
    const swJs = await getPwa('/agent-studio-mobile/sw.js');
    assert.match(swJs.body, /checkpoint_parked/);

    // 3. IM commands: /digest, /triage, /checkpoints, /assistant <msg>
    assert.deepEqual(parseImCommand('/digest'), { command: 'digest' });
    assert.deepEqual(parseImCommand('/assistant check prod'), { command: 'assistant', message: 'check prod' });
    const cmdHost = createNotifyCommandHost({
      store, assistantTriage: runtime.assistantTriage, budgetLedger: runtime.budgetLedger,
      buildSnapshot: () => ({ summary: { hosts: { ready: 1, total: 1 }, workspaces: { connected: 1, total: 1 }, runs: { running: 0, pending_approvals: 0, failed_or_interrupted: 0 } } }),
    });
    const ch = { channel_id: 'ch-1', principal_id: principal, kind: 'feishu', config: { commands_enabled: true } };
    const rDig = await executeImCommand({ parsed: parseImCommand('/digest'), channel: ch, actorUserId: 'u1', commandHost: cmdHost });
    assert.equal(rDig.ok, true);
    assert.match(rDig.reply, /Studio Digest/);
    const rAsst = await executeImCommand({ parsed: parseImCommand('/assistant summarize overnight'), channel: ch, actorUserId: 'u1', messageId: 'm-100', commandHost: cmdHost });
    assert.equal(rAsst.ok, true);

    // 4. CLI & MCP Layer 1 surface verification
    for (const cmd of ['triage status', 'triage config', 'triage promote', 'triage push-digest', 'session followup']) {
      assert.ok(Object.hasOwn(THREE_LAYER_COMMANDS, cmd), `CLI must expose "${cmd}"`);
    }
    const mcp = createMcpServer({ call: async () => ({}), allowOrchestrator: true });
    await mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const listed = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = new Set((listed.result?.tools ?? []).map(x => x.name));
    for (const tool of ['memory_list', 'memory_put', 'memory_archive', 'triage_status', 'triage_list', 'triage_resolve', 'checkpoint_list', 'checkpoint_park']) {
      assert.ok(names.has(tool), `MCP orchestrator server must expose "${tool}"`);
    }
    assert.ok(!names.has('session_followup'), 'P0-2: MCP server must not expose cross-project session_followup');
  });
});
