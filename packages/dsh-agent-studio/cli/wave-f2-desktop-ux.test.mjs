// Wave F2 — Desktop UX Leap, Clean Tool Cards, Full Goal Board, Attention Inbox Tasks & CLI/MCP Parity tests.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { AssistantMemoryService, AssistantTaskService } from './extensions-port.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import { labelOf, presentStudioCall, presentStudioResult } from './tool-presentation.mjs';
import { PROACTIVE_PATROL_PROMPT } from './assistant-patrol.mjs';
import { buildAttentionInbox } from './attention-inbox.mjs';
import { THREE_LAYER_COMMANDS } from './three-layer-commands.mjs';
import { parseArgs } from './args.mjs';
import { formatResult } from './output.mjs';
import { createServer as createMcpServer } from './mcp-server.mjs';
import { installClientAssets } from '../client/assets.mjs';
import { createAssistantPanel } from '../client/assistant-panel.mjs';
import { createSuperAgentBriefing } from '../client/super-agent-briefing.mjs';
import { createSuperAgentPatrolControls } from '../client/patrol-controls.mjs';
import { createNotifyTab } from '../client/notify-tab.mjs';
import { createAutopilotTab } from '../client/autopilot-tab.mjs';
import { TEXT } from '../client/i18n.mjs';

const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) });
function render(node) {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(render);
  if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }));
  return { ...node, children: (node.children ?? []).map(render) };
}

const res = (value, isError = false) => ({
  isError,
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

function makeHarness() {
  const states = [];
  const effects = [];
  const refs = [];
  let si = 0, ei = 0, ri = 0;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState(init) {
      const i = si++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useEffect(fn, deps) {
      const i = ei++;
      const prev = effects[i];
      const changed = !prev || !deps || !prev.deps || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        prev?.cleanup?.();
        effects[i] = { deps, cleanup: fn() };
      }
    },
    useCallback: fn => fn,
    useRef(init) {
      const i = ri++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
  };
  const ui = {
    Badge: ({ label }) => createElement('span', null, label),
    Button: ({ label, onClick, disabled, testId, submit }) => createElement('button', { type: submit ? 'submit' : 'button', disabled, onClick, 'data-testid': testId }, label),
    Field: ({ label, children }) => createElement('label', null, label, children),
    TextInput: ({ value, onChange, testId }) => createElement('input', { value, 'data-testid': testId, onChange: e => onChange(e.target.value) }),
    Problem: ({ error, testId }) => createElement('div', { 'data-testid': testId }, error?.message ?? String(error)),
    Empty: ({ text }) => createElement('div', { 'data-testid': 'empty' }, text),
    SectionHead: ({ title, count, children }) => createElement('div', null, createElement('h3', null, title, count), children),
  };
  return {
    React,
    deps: call => ({ React, call, ...ui }),
    render(el) { si = 0; ei = 0; ri = 0; return render(el); },
  };
}

function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) walk(c, fn); return; }
  fn(node);
  if (node.children) walk(node.children, fn);
}
const byId = (tree, id) => { let hit = null; walk(tree, n => { if (!hit && n?.props?.['data-testid'] === id) hit = n; }); return hit; };
const textOf = node => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf(node.children);
};
const flush = () => new Promise(r => setTimeout(r, 15));

describe('Wave F2 — Desktop UX, Clean Tool Cards, Goal Board & CLI/MCP Parity', () => {
  it('P0-9: every orchestrator tool has bilingual label; L1/L2 cards render clean bullets without raw JSON wall', () => {
    for (const name of ORCHESTRATOR_TOOL_NAMES) {
      assert.match(labelOf(name), / · /, `${name} must have explicit bilingual label`);
    }
    assert.doesNotMatch(labelOf('studio_host_bootstrap'), / · /, 'dead owner-only label removed');
    assert.doesNotMatch(labelOf('studio_profile_apply'), / · /, 'dead owner-only label removed');

    const callCard = presentStudioCall('studio_task_create', { title: 'Ship Wave F2', priority: 'high' });
    assert.match(callCard.title, /Ship Wave F2/);
    assert.match(callCard.title, /priority=high/);

    const taskCard = presentStudioResult('studio_task_create', {}, res({
      task: { task_id: 'tsk-1', title: 'Ship Wave F2', status: 'in_progress', priority: 'high', workspace_name: 'api', next_step: 'Run CI' },
    }));
    const txt = taskCard.content[0].text;
    assert.match(txt, /\[in_progress\] Ship Wave F2 ⚡/);
    assert.match(txt, /workspace: api/);
    assert.match(txt, /next: Run CI/);
    assert.doesNotMatch(txt, /```json/, 'successful L1 goal card must not dump raw JSON wall');

    const errCard = presentStudioResult('studio_task_create', {}, res('invalid-input: bad title', true));
    assert.match(errCard.title, /— failed$/);
    assert.match(errCard.content[0].text, /bad title/);
  });

  it('P1-7 & P0-8: structured memory.propose works without regex luck, quiet patrol prompt, and inbox surfaces waiting_human/blocked tasks', t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-wf2-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    t.after(() => store.close());

    const mem = new AssistantMemoryService({ store });
    const prop = mem.proposeFromText(store.principal, {
      category: 'preference',
      key: 'ci_style',
      value: 'Concise Chinese status updates with clickable links',
    }, { actor: 'assistant_action' });
    assert.equal(prop.count, 1);
    assert.equal(prop.proposed[0].confirmed, false);
    assert.equal(prop.proposed[0].scope, 'global');

    const fakeSecret = ['sk', 'live', '51N9x8K2mPqR7sT4vW6yZ1aB3cD5eF7gH9iJ0kL2mN'].join('_');
    assert.throws(
      () => mem.proposeFromText(store.principal, { key: 'tok', value: fakeSecret }, { actor: 'assistant_action' }),
      err => err?.code === 'memory-secret-forbidden',
    );

    assert.match(PROACTIVE_PATROL_PROMPT, /NO_ACTION/);
    assert.match(PROACTIVE_PATROL_PROMPT, /never spawn unsolicited new sessions/i);

    const tasks = new AssistantTaskService({ store });
    tasks.create(store.principal, { title: 'Approve prod deploy', status: 'waiting_human', next_step: 'Click resume' });
    tasks.create(store.principal, { title: 'Normal active goal', status: 'in_progress' });
    const inbox = buildAttentionInbox(store.principal, {}, { assistantTasks: tasks });
    assert.equal(inbox.counts.tasks, 1);
    assert.equal(inbox.tasks.length, 1);
    assert.equal(inbox.tasks[0].title, 'Approve prod deploy');
    assert.equal(inbox.counts.total_attention, 1);
  });

  it('P1-7: CLI task/assistant/session commands, table output & MCP orchestrator tools are wired cleanly', async () => {
    const rpcCalls = [];
    const io = { call: async (m, p) => { rpcCalls.push([m, p]); return { ok: true }; } };

    const createCmd = THREE_LAYER_COMMANDS['task create'];
    await createCmd.run(parseArgs(['--title', 'Ship CLI', '--priority', 'high', '--workspace', 'ws-1'], createCmd.spec), io);
    assert.equal(rpcCalls.at(-1)[0], 'task.create');
    assert.equal(rpcCalls.at(-1)[1].priority, 'high');

    const removeCmd = THREE_LAYER_COMMANDS['task remove'];
    assert.throws(() => removeCmd.run(parseArgs(['tsk-1'], removeCmd.spec), io), /--yes/);
    await removeCmd.run(parseArgs(['tsk-1', '--yes'], removeCmd.spec), io);
    assert.equal(rpcCalls.at(-1)[0], 'task.remove');

    const tbl = formatResult(['task', 'list'], { tasks: [{ status: 'todo', priority: 'high', workspace_name: 'api', title: 'Ship', next_step: 'PR', task_id: 'tsk-1' }] }, 'table');
    assert.match(tbl, /STATUS.*TASK ID/);
    assert.match(tbl, /tsk-1/);

    const mcpCalls = [];
    const srv = createMcpServer({ allowOrchestrator: true, call: async (m, p) => { mcpCalls.push([m, p]); return { ok: true }; } });
    await srv.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const listed = await srv.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = new Set(listed.result.tools.map(t => t.name));
    for (const expected of ['task_list', 'task_get', 'task_create', 'task_update', 'assistant_briefing', 'memory_propose', 'playbook_get']) {
      assert.ok(names.has(expected), `MCP must expose ${expected}`);
    }
    assert.equal(names.has('session_followup'), false, 'Q16: MCP must not expose cross-project session_followup');
    assert.equal(names.has('session_create'), false, 'Q16: MCP must not expose cross-project session_create');
    const callRes = await srv.handle({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'task_create', arguments: { title: 'MCP multiline goal', notes: 'Line 1\nLine 2', next_step: 'Step A\nStep B' } },
    });
    assert.equal(callRes.result.isError, false);
    assert.equal(mcpCalls.at(-1)[0], 'task.create');
  });

  it('P0-8 & P1-6: Goal Board, Briefing 5s Undo, Patrol inline error, legacy sub-switch removal & bundle syntax', async t => {
    // 1. Briefing strip: uses counts.open_tasks, persistent Assistant link, 5s Undo toast
    const bCalls = [];
    const h1 = makeHarness();
    const Briefing = createSuperAgentBriefing({
      React: h1.React,
      isZh: () => true,
      readTimeoutMs: 2000,
      sendDshPrompt: async () => ({ ok: true }),
      call: async (m, p) => {
        bCalls.push([m, p]);
        if (m === 'assistant.briefing.get') {
          return {
            tasks: [{ task_id: 'tsk-1', title: 'Goal A', status: 'in_progress', priority: 'high', live_pending_approval: true, live_pr_ci: 'failing' }],
            triage: [], memory_drafts: [], checkpoints: [],
            counts: { open_tasks: 17, pending_memory_drafts: 0, urgent_triage: 0, sleeping_checkpoints: 0 },
          };
        }
        return { ok: true };
      },
    });
    let openedAssistant = 0;
    const renderBrief = () => h1.render(h1.React.createElement(Briefing, {
      sessionId: 'sess-sa', eventTick: 1, onOpenAssistantTab: () => { openedAssistant += 1; },
    }));
    let bTree = renderBrief();
    await flush();
    bTree = renderBrief();
    assert.match(textOf(byId(bTree, 'sab-tab-tasks')), /17/, 'must display total open_tasks count, not sliced length');
    assert.ok(byId(bTree, 'sab-open-assistant'), 'persistent Assistant link must always render');
    byId(bTree, 'sab-open-assistant').props.onClick();
    assert.equal(openedAssistant, 1);

    byId(bTree, 'sab-tab-tasks').props.onClick();
    bTree = renderBrief();
    assert.match(textOf(byId(bTree, 'sab-panel-tasks')), /审批中/);
    assert.match(textOf(byId(bTree, 'sab-panel-tasks')), /CI:failing/);
    byId(bTree, 'sab-task-done').props.onClick();
    await flush();
    bTree = renderBrief();
    assert.ok(byId(bTree, 'sab-undo-toast'), 'completing task must show Undo toast');
    byId(bTree, 'sab-undo-btn').props.onClick();
    await flush();
    assert.ok(bCalls.some(([m, p]) => m === 'task.update' && p.task_id === 'tsk-1' && p.status === 'in_progress'));

    // 2. Patrol controls: inline visible error & aligned prompt
    const h2 = makeHarness();
    const sentPrompts = [];
    const Patrol = createSuperAgentPatrolControls({
      React: h2.React, isZh: () => true, readTimeoutMs: 2000,
      sendDshPrompt: async (_sid, text) => { sentPrompts.push(text); return { ok: true }; },
      call: async m => {
        if (m === 'assistant.patrol.status') return { patrol: { available: true, enabled: true, interval_minutes: 15 } };
        if (m === 'assistant.patrol.set') throw new Error('schedule-locked');
        return {};
      },
    });
    const renderPatrol = () => h2.render(h2.React.createElement(Patrol, { sessionId: 'sess-sa', attentionCount: 2, eventTick: 1 }));
    let pTree = renderPatrol();
    await flush();
    pTree = renderPatrol();
    assert.ok(byId(pTree, 'super-agent-patrol-interval'), 'interval selector must render when patrol is active');
    await byId(pTree, 'super-agent-patrol-now').props.onClick();
    assert.match(sentPrompts[0], /studio_task_list/);
    assert.match(sentPrompts[0], /studio_task_update/);
    await byId(pTree, 'super-agent-patrol-toggle').props.onClick();
    pTree = renderPatrol();
    assert.match(textOf(byId(pTree, 'super-agent-patrol-error')), /schedule-locked/);

    // 3. AssistantPanel mounts full Goal Board + local timezone hint; NotifyTab & AutopilotTab remove duplicate switchers
    const h3 = makeHarness();
    const AssistantPanel = createAssistantPanel(h3.deps(async m => {
      if (m === 'triage.digest') return { headline: 'Clear', counts: { urgent: 0, action: 0, info: 0, sleeping_checkpoints: 0 } };
      if (m === 'triage.list') return { items: [{ triage_id: 'trg-9', title: 'Done', priority: 'info', source_kind: 'ci_event', state: 'promoted', promoted_ref: 'sess-target-9' }] };
      if (m === 'checkpoint.list') return { checkpoints: [] };
      if (m === 'memory.list') return { entries: [] };
      if (m === 'task.list') return { tasks: [{ task_id: 'tsk-2', title: 'Board Goal', status: 'todo', priority: 'normal' }] };
      if (m === 'assistant.digest_schedule.get') return { schedule: { enabled: true, hour_utc: 1, minute_utc: 30 } };
      return {};
    }));
    const renderAs = () => h3.render(h3.React.createElement(AssistantPanel, { t: TEXT.zh, run: async (_n, fn) => fn(), busy: null }));
    let aTree = renderAs();
    await flush();
    aTree = renderAs();
    assert.ok(byId(aTree, 'as1-goals-section'), 'Personal Assistant tab must render Goal Board');
    assert.ok(byId(aTree, 'as1-digest-local-tz'), 'Morning Digest must render local timezone hint');
    assert.ok(byId(aTree, 'as1-triage-ref-trg-9'), 'promoted_ref must be a clickable button');

    const h4 = makeHarness();
    const NotifyTab = createNotifyTab(h4.deps(async () => ({ subscriptions: [], channels: [] })));
    const ntTree = h4.render(h4.React.createElement(NotifyTab, { t: TEXT.zh, run: async (_n, fn) => fn(), busy: null }));
    assert.equal(byId(ntTree, 'nt-sub-assistant'), null, 'NotifyTab must not duplicate Assistant top-level tab');

    const h5 = makeHarness();
    const AutopilotTab = createAutopilotTab(h5.deps(async () => ({ rules: [], runs: [], playbooks: [] })));
    const apTree = h5.render(h5.React.createElement(AutopilotTab, { t: TEXT.zh, data: { workspaces: [], profiles: [] }, run: async (_n, fn) => fn(), busy: null }));
    assert.equal(byId(apTree, 'ap-sub-workflows'), null, 'AutopilotTab must not duplicate Workflows top-level tab');

    // 4. All served client bundles compile with zero syntax/duplicate-binding errors
    const routes = new Map();
    installClientAssets({
      webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } },
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    });
    const bdir = mkdtempSync(join(tmpdir(), 'as-wf2-bundle-'));
    t.after(() => rmSync(bdir, { recursive: true, force: true }));
    for (const [path, handler] of routes) {
      if (!path.endsWith('.mjs')) continue;
      let body = Buffer.alloc(0);
      handler({ method: 'GET', headers: {} }, { setHeader() {}, end(b) { body = Buffer.isBuffer(b) ? b : Buffer.from(b || ''); } });
      const file = join(bdir, path.split('/').pop());
      writeFileSync(file, body);
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  });
});
