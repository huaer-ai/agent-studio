// Pure-Node extensions tests (N1, Q16): AutopilotService + runReadOnlyVerifier budgetGuard enforcement & metering.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentState, HostState, Store, StudioError, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import { AutopilotRunState, AutopilotTemplateKind, AutopilotTriggerKind } from './constants.mjs';
import { AutopilotService } from './autopilot-service.mjs';
import { runReadOnlyVerifier } from './verifier-runner.mjs';

function makeFixture(t, { budgetGuard, daemonOverrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-ext-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,docker_ready,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
  ).run('h1', store.principal, 'lab-1', 'ssh', 'lab-1', '[]', HostState.ready, 1, at, at);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,host_id,kind,name,remote_root,anchor_path,generation,state,tombstone,worktree_meta,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?)`,
  ).run('ws-1', store.principal, 'h1', 'sandbox', 'app', '/srv/ws-1', '/tmp/a1', 1, EnvironmentState.ready, JSON.stringify({ mode: 'sandbox_clone', branch: 'main' }), at, at);

  const hosts = { get: (_p, id) => ({ ...store.db.prepare('SELECT * FROM hosts WHERE host_id=?').get(id), docker_ready: true }) };
  const workspaces = {
    get: (_p, id) => store.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(id),
    create: async () => ({ workspace_id: 'ws-1', host_id: 'h1', remote_root: '/srv/ws-1', state: EnvironmentState.ready }),
  };
  const profiles = { assignedForExecution: () => ({ content: { sandbox_spec: { image: 'agent-studio-sandbox:test' } } }) };
  const listeners = new Set();
  const daemon = {
    createdCalls: [],
    removedContainers: [],
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async createSandbox(params) {
      this.createdCalls.push(params);
      return { env_id: params.env_id, container_id: `cid-${params.env_id}`, workspace_read_only: params.workspace_read_only === true };
    },
    async removeSandbox(cid) { this.removedContainers.push(cid); return { removed: true }; },
    async cancelAgent() { return { cancelled: true }; },
    async startAgent(p) {
      const nonce = /<verifier_verdict\s+nonce="([a-f0-9]+)">/.exec(String(p.prompt ?? ''))?.[1] ?? '';
      queueMicrotask(() => {
        for (const fn of listeners) {
          fn({ run_id: p.run_id, kind: 'usage', input_tokens: 4000, output_tokens: 1500, total_tokens: 5500, cost_usd: 0.042 });
          fn({ run_id: p.run_id, kind: 'output', data: `<verifier_verdict nonce="${nonce}">{"nonce":"${nonce}","verdict":"pass","summary":"Green","findings":[],"commands_run":["npm test"]}</verifier_verdict>` });
          fn({ run_id: p.run_id, kind: 'exited', exit_code: 0 });
        }
      });
      return { run_id: p.run_id };
    },
    ...daemonOverrides,
  };
  const daemons = { ensureConnected: async () => daemon };
  const dispatches = [];
  const coordinator = {
    async dispatchAgentRun(_p, input) {
      dispatches.push(input);
      return { run_id: `run-coder-${dispatches.length}` };
    },
    async controlAgentRun() { return { applied: true }; },
    subscribe() { return () => {}; },
  };
  const service = new AutopilotService({
    store, hosts, workspaces, profiles, daemons, coordinator, budgetGuard,
    credentials: () => ({ resolve: async () => null }),
    logger: { warn() {}, info() {} },
  });
  return { store, principal: store.principal, hosts, workspaces, profiles, daemons, daemon, coordinator, dispatches, service };
}

describe('Phase 1.5: Pure-Node extensions budgetGuard (Autopilot + :ro Verifier, Q16)', () => {
  it('blocks runReadOnlyVerifier BEFORE creating any :ro container when budget cap is reached', async t => {
    const f = makeFixture(t);
    const blockedGuard = {
      checkAndReserve() { throw new StudioError('budget-limit-exceeded', 'daily hard budget cap reached'); },
      summarizeAndRecordEvents() { throw new Error('should not record when blocked pre-flight'); },
    };
    await assert.rejects(
      () => runReadOnlyVerifier({
        principal: f.principal, sourceEnvId: 'ws-1', workspaces: f.workspaces,
        backend: 'claude-code', model: 'claude-sonnet-4-6',
        prompt: 'Verify tests', hosts: f.hosts, profiles: f.profiles, daemons: f.daemons, store: f.store,
        budgetGuard: blockedGuard,
      }),
      err => err instanceof StudioError && err.code === 'budget-limit-exceeded',
    );
    assert.equal(f.daemon.createdCalls.length, 0, 'must not spawn :ro sandbox container when over budget');
  });

  it('reserves, releases, and meters Verifier token usage events into budgetGuard', async t => {
    const f = makeFixture(t);
    let reserved = 0;
    let released = 0;
    const recorded = [];
    const trackingGuard = {
      checkAndReserve(opts) {
        reserved += 1;
        assert.equal(opts.source, 'verifier');
        assert.equal(opts.environment_id, 'ws-1');
        return { release: () => { released += 1; } };
      },
      summarizeAndRecordEvents(payload) {
        recorded.push(payload);
        return { cost_usd: 0.042 };
      },
    };
    const res = await runReadOnlyVerifier({
      principal: f.principal, sourceEnvId: 'ws-1', workspaces: f.workspaces,
      backend: 'claude-code', model: 'claude-sonnet-4-6',
      prompt: 'Verify tests', hosts: f.hosts, profiles: f.profiles, daemons: f.daemons, store: f.store,
      budgetGuard: trackingGuard,
    });
    assert.equal(res.verdict, 'pass');
    assert.equal(reserved, 1);
    assert.equal(released, 1);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].source, 'verifier');
    assert.equal(recorded[0].environment_id, 'ws-1');
    assert.ok(recorded[0].events.some(ev => ev.kind === 'usage' && ev.cost_usd === 0.042));
  });

  it('blocks AutopilotService coder run cleanly before coordinator.dispatchAgentRun when budget is exceeded', async t => {
    let checkCalls = 0;
    const blockedGuard = {
      checkAndReserve(opts) {
        checkCalls += 1;
        assert.equal(opts.source, 'autopilot');
        throw new StudioError('budget-limit-exceeded', 'project hard budget cap reached');
      },
    };
    const f = makeFixture(t, { budgetGuard: blockedGuard });
    const rule = f.service.createRule(f.principal, {
      name: 'Nightly Checks',
      target_env_id: 'ws-1',
      trigger_kind: AutopilotTriggerKind.manual,
      template_kind: AutopilotTemplateKind.singleSandbox,
      template: { prompt: 'Run nightly checks', coder_backend: 'claude-code' },
    });
    const run = await f.service.triggerManual(f.principal, { rule_id: rule.rule_id });
    const fetchRun = () => f.service.listRuns(f.principal, { rule_id: rule.rule_id }).find(r => r.ap_run_id === run.ap_run_id);
    for (let i = 0; i < 40; i++) {
      const cur = fetchRun();
      if (cur?.state === AutopilotRunState.failed) break;
      await new Promise(r => setTimeout(r, 15));
    }
    const finalRun = fetchRun();
    assert.equal(finalRun.state, AutopilotRunState.failed);
    assert.match(String(finalRun.error_message || finalRun.error_code || ''), /budget/i);
    assert.equal(checkCalls, 1);
    assert.equal(f.dispatches.length, 0, 'must never dispatch coder run after budgetGuard blocks');
  });
});
