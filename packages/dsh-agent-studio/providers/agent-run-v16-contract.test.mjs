// Contract tests for PR #3 review #6210224351 (7 P2 findings):
// - #4816446463: DshLlmBridgeAdapter adopts remote-started run on dispatch-receipt-persist-failed & reuses op_id on retry (1 start only)
// - #4816446467: DshLlmBridgeAdapter replays from contiguousSeq when interrupt returns completed and live exited drops on disconnect
// - #4816446470: backupState / verifyBackup / restoreState enforce PRAGMA foreign_key_check on snapshot and migrated DB
// - #4816446474: backupState / verifyBackup / restoreState require daemon-tokens.json entries for non-removed reverse-WS hosts (SSH exempt)
// - #4816446477: validateBackendModel mirrors Go selectModelRoute (rejects primary/ & typo/model, preserves declared org/with-slash)
// - #4816446478: client i18n switchOutcome handles superseded explicitly and never maps unknown modes to live-switched success
// - #4816446479: MCP session_switch_model and CLI session switch-model accept & forward optional expected_run_id
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBackend, CURRENT_SCHEMA_VERSION, Store, StudioError } from '../store.mjs';
import { AgentRunCoordinator, RunState } from '../router/agent-run.mjs';
import { DshLlmBridgeAdapter } from '../cli/dsh-llm-bridge.mjs';
import { switchSessionModel } from '../cli/orchestrator-tools.mjs';
import { StateError, backupState, restoreState, verifyBackup } from '../cli/state.mjs';
import { TEXT } from '../client/i18n.mjs';
import { createServer } from '../cli/mcp-server.mjs';
import { execute } from '../cli/commands.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'as-v16-'));
  const stateDir = join(dir, 'state');
  const store = new Store(stateDir);
  const principal = store.principal;
  const anchor = join(stateDir, 'anchors', 'ws-1');
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
     VALUES('host-1',?,'alpha','ssh','alpha','[]','ready',1,'{}','t','t')`,
  ).run(principal);
  store.db.prepare(
    `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
     VALUES('ws-1',?,'ws-1','host-1','/srv/ws-1',?,'ready','t','t')`,
  ).run(principal, anchor);
  return {
    dir, stateDir, store, principal,
    cleanup() { try { store.close(); } catch (err) { void err; } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('Bridge, state, validation, UI & MCP v16 contract regressions (PR #3 review #6210224351)', () => {
  it('P2: DshLlmBridgeAdapter adopts remote-started run on dispatch-receipt-persist-failed and reuses op_id across retries so startAgent runs ONCE (#4816446463)', async () => {
    const env = makeTempStore();
    try {
      let startCalls = 0;
      let failAttachRemaining = 2;
      const listeners = new Set();
      const daemon = {
        onEvent(fn) { listeners.add(fn); },
        async startAgent(p) { startCalls += 1; return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) {
          if (failAttachRemaining > 0) { failAttachRemaining -= 1; throw new StudioError('daemon-disconnected', 'link dropped right after start'); }
          return {
            run_id, state: RunState.completed, exit_code: 0, last_seq: 2,
            events: [
              { run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'single-start-answer' } },
              { run_id, seq: 2, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
            ],
          };
        },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const bridge = new DshLlmBridgeAdapter({ coordinator: coord, principal: env.principal, resolveSessionEnv: async () => ({ environment_id: 'ws-1' }) });

      // Block completed receipt write on SQLite.
      env.store.db.exec(`
        CREATE TRIGGER block_completed_bridge BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_dispatch_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated completed write failure'); END;
      `);

      // Attempt 1: completed write fails AND attach drops once -> attempt 1 throws daemon-disconnected (NOT dispatch-receipt-persist-failed) while recording pending op_id.
      const req = { provider: 'studio:codex', model: 'm-1', sessionId: 'sess-b1', messages: [{ role: 'user', content: 'hello once' }] };
      await assert.rejects(
        async () => { for await (const _c of bridge.stream(req)) { /* drain */ } },
        err => err?.code === 'daemon-disconnected',
      );
      assert.equal(startCalls, 1);

      // DB recovers; user retries exact same chat turn (Attempt 2) -> reuses op_id, repairs receipt, attaches to existing run -> ONLY 1 startAgent total!
      env.store.db.exec('DROP TRIGGER block_completed_bridge');
      const chunks2 = [];
      for await (const c of bridge.stream(req)) chunks2.push(c);
      assert.equal(startCalls, 1, 'two chat attempts after completed-receipt failure must trigger ONLY ONE daemon startAgent');
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'single-start-answer');
      assert.equal(chunks2.at(-1)?.reason.kind, 'stop');

      // Direct adoption case (completed write fails, attach succeeds immediately) -> finishes on Attempt 1 with 1 start!
      env.store.db.exec(`
        CREATE TRIGGER block_completed_bridge2 BEFORE INSERT ON deployment
        WHEN NEW.key LIKE 'agent_dispatch_op:%' AND NEW.value LIKE '%"status":"completed"%'
        BEGIN SELECT RAISE(ABORT, 'simulated completed write failure 2'); END;
      `);
      const chunks3 = [];
      for await (const c of bridge.stream({ ...req, sessionId: 'sess-b2', messages: [{ role: 'user', content: 'direct adopt' }] })) chunks3.push(c);
      assert.equal(startCalls, 2);
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'single-start-answer');
      assert.equal(chunks3.at(-1)?.reason.kind, 'stop');
    } finally { env.cleanup(); }
  });

  it('P2: attached stream replays from contiguousSeq when interrupt returns completed and live exited drops on disconnect (#4816446467)', async () => {
    const attachFromSeqs = [];
    let unsubCount = 0;
    const adapter = new DshLlmBridgeAdapter({
      principal: 'owner',
      coordinator: {
        async dispatchAgentRun() { return { run_id: 'run-comp-drop', state: RunState.running }; },
        async controlAgentRun(_p, params) {
          if (params.command === 'attach') {
            attachFromSeqs.push(params.last_seq);
            if (attachFromSeqs.length === 1) {
              return {
                run: { run_id: params.run_id, state: RunState.running },
                events: [{ run_id: params.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'part-1-' } }],
                truncated: false,
              };
            }
            // Second attach replays seq 1 (duplicate) + seq 2 (tail text) + seq 3 (exited) after live link dropped!
            return {
              run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 },
              events: [
                { run_id: params.run_id, seq: 1, kind: 'assistant_delta', data: { delta: 'part-1-' } },
                { run_id: params.run_id, seq: 2, kind: 'assistant_delta', data: { delta: 'part-2' } },
                { run_id: params.run_id, seq: 3, kind: 'exited', data: { exit_code: 0, state: RunState.completed } },
              ],
              truncated: false,
            };
          }
          // Interrupt arrives right as run completed; live exited is lost due to disconnect.
          return { run: { run_id: params.run_id, state: RunState.completed, exit_code: 0 }, state: RunState.completed, interrupted: false };
        },
        subscribe() { return () => { unsubCount += 1; }; },
        get(_p, run_id) { return { run_id, state: RunState.completed, exit_code: 0 }; },
      },
      resolveSessionEnv: async () => ({ environment_id: 'ws-1' }),
    });

    const ac = new AbortController();
    const chunks = [];
    const iter = adapter.stream({ provider: 'studio:codex', model: 'm-1', sessionId: 's-comp-drop', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal });
    // Consume initial part-1 chunks (block-start + text-delta).
    chunks.push((await iter.next()).value);
    chunks.push((await iter.next()).value);
    assert.equal(chunks[1].text, 'part-1-');

    // Now consumer awaits next(), abort fires, interrupt returns completed, live exited NEVER arrives!
    const nextP = iter.next();
    await new Promise(r => setImmediate(r));
    ac.abort();
    const part2 = await nextP;
    chunks.push(part2.value);
    for await (const rest of iter) chunks.push(rest);

    assert.deepEqual(attachFromSeqs, [0, 1], 'second attach must replay from contiguousSeq=1');
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'part-1-part-2', 'must deduplicate seq=1 and deliver remaining tail text');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(chunks.at(-1)?.reason.kind, 'stop', 'completed race must finish stop, never aborted');
    assert.equal(unsubCount, 1);
  });

  it('P2: rejects backups with foreign key violations and reverse-WS hosts missing daemon-tokens entries while exempting SSH hosts (#4816446470, #4816446474)', () => {
    const env = makeTempStore();
    try {
      // 1. Healthy pure-SSH state without daemon-tokens.json succeeds backup & verify.
      const sshBackup = join(env.dir, 'ssh-ok');
      backupState({ state: env.stateDir, out: sshBackup });
      assert.equal(verifyBackup(sshBackup).rows.hosts, 1);

      // 2. Dangling foreign key (workspace referencing missing host_id) -> backup, verify & restore ALL reject!
      const fkState = join(env.dir, 'fk-state');
      const fkStore = new Store(fkState);
      fkStore.db.exec('PRAGMA foreign_keys=OFF;');
      fkStore.db.prepare(
        `INSERT INTO workspaces(workspace_id,principal_id,name,host_id,remote_root,anchor_path,state,created_at,updated_at)
         VALUES('ws-orphan',?,'orphan','missing-host','/srv/o',?,'ready','t','t')`,
      ).run(fkStore.principal, join(fkState, 'anchors', 'ws-orphan'));
      fkStore.close();

      assert.throws(() => backupState({ state: fkState, out: join(env.dir, 'fk-out') }), err => err instanceof StateError && err.code === 'backup-corrupt');
      const fkForged = join(env.dir, 'fk-forged');
      mkdirSync(fkForged, { recursive: true, mode: 0o700 });
      const fkDb = join(fkForged, 'bindings.sqlite');
      writeFileSync(fkDb, readFileSync(join(fkState, 'bindings.sqlite')));
      writeFileSync(join(fkForged, 'manifest.json'), JSON.stringify({
        format: 1, created_at: '2026-12-06T00:00:00.000Z', plugin_version: '0.5.0',
        schema_version: CURRENT_SCHEMA_VERSION, database: 'bindings.sqlite', sha256: sha256File(fkDb), rows: { hosts: 0, workspaces: 1 },
      }));
      env.store.close();
      assert.throws(() => verifyBackup(fkForged), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: fkForged, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');

      // 3. Reverse-WS host without token entry (both empty {} and missing token file) -> backup, verify & restore ALL reject!
      const rwsState = join(env.dir, 'rws-state');
      const rwsStore = new Store(rwsState);
      rwsStore.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
         VALUES('host-rws',?,'rws','ssh','rws','[]','ready',1,'{"reverse_ws":true}','t','t')`,
      ).run(rwsStore.principal);
      rwsStore.db.prepare(
        `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
         VALUES('host-rws-removed',?,'rws-old','ssh','rws-old','[]','removed',1,'{"reverse_ws":true}','t','t')`,
      ).run(rwsStore.principal);
      rwsStore.close();

      // Missing daemon-tokens.json completely -> backupState rejects.
      assert.throws(() => backupState({ state: rwsState, out: join(env.dir, 'rws-notok') }), err => err instanceof StateError && err.code === 'backup-corrupt');
      // Valid empty JSON {} -> backupState rejects.
      writeFileSync(join(rwsState, 'daemon-tokens.json'), '{}', { mode: 0o600 });
      assert.throws(() => backupState({ state: rwsState, out: join(env.dir, 'rws-empty') }), err => err instanceof StateError && err.code === 'backup-corrupt');

      // With valid token for non-removed host-rws (removed host needs none!) -> backup & verify succeed!
      const tokHash = 'c'.repeat(64);
      writeFileSync(join(rwsState, 'daemon-tokens.json'), JSON.stringify({ 'host-rws': tokHash }), { mode: 0o600 });
      const rwsGood = join(env.dir, 'rws-good');
      backupState({ state: rwsState, out: rwsGood });
      assert.equal(verifyBackup(rwsGood).rows.hosts, 2);

      // Tampering rwsGood to empty {} with matching manifest sha256 -> verify & restore reject BEFORE moving healthy active state!
      const rwsEmptySnap = join(env.dir, 'rws-forged-empty');
      mkdirSync(rwsEmptySnap, { recursive: true, mode: 0o700 });
      writeFileSync(join(rwsEmptySnap, 'bindings.sqlite'), readFileSync(join(rwsGood, 'bindings.sqlite')));
      const emptyTokPath = join(rwsEmptySnap, 'daemon-tokens.json');
      writeFileSync(emptyTokPath, '{}', { mode: 0o600 });
      const mf = JSON.parse(readFileSync(join(rwsGood, 'manifest.json'), 'utf8'));
      mf.daemon_tokens_sha256 = sha256File(emptyTokPath);
      writeFileSync(join(rwsEmptySnap, 'manifest.json'), JSON.stringify(mf));
      assert.throws(() => verifyBackup(rwsEmptySnap), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.throws(() => restoreState({ from: rwsEmptySnap, state: env.stateDir }), err => err instanceof StateError && err.code === 'backup-corrupt');
      assert.equal(readdirSync(env.stateDir).some(n => n.startsWith('previous-')), false, 'healthy active state must stay untouched');
    } finally { env.cleanup(); }
  });

  it('P2: switchSessionModel without active run validates model routes per Go selectModelRoute (rejects primary/ & typo/model, keeps declared org/with-slash) (#4816446477)', async () => {
    const profile = {
      model_config: {
        providers: {
          primary: { api: 'openai-responses', models: ['valid', 'org/with-slash'] },
        },
      },
    };
    const coordinator = { activeForSession: () => undefined, list: () => [] };
    const store = { audit() {} };
    const sessionDefaults = new Map();

    await assert.rejects(
      () => switchSessionModel('owner', { session_id: 's-val', backend: AgentBackend.codex, model: 'primary/' }, { coordinator, store, profileForSession: () => profile, sessionDefaults }),
      err => err?.code === 'invalid-model' && /empty model id/.test(err.message),
    );
    await assert.rejects(
      () => switchSessionModel('owner', { session_id: 's-val', backend: AgentBackend.codex, model: 'typo/model' }, { coordinator, store, profileForSession: () => profile, sessionDefaults }),
      err => err?.code === 'unknown-model-provider' && /unknown model provider route/.test(err.message),
    );
    assert.equal(sessionDefaults.get('s-val'), undefined, 'rejected models must never persist into sessionDefaults');

    // Declared upstream model ID containing "/" MUST be accepted!
    const okSlash = await switchSessionModel('owner', { session_id: 's-val', backend: AgentBackend.codex, model: 'org/with-slash' }, { coordinator, store, profileForSession: () => profile, sessionDefaults });
    assert.equal(okSlash.mode, 'configured');
    assert.equal(okSlash.saved, true);
    assert.equal(sessionDefaults.get('s-val')?.model, 'org/with-slash');

    const okPrefixed = await switchSessionModel('owner', { session_id: 's-val', backend: AgentBackend.codex, model: 'primary/valid' }, { coordinator, store, profileForSession: () => profile, sessionDefaults });
    assert.equal(okPrefixed.mode, 'configured');
    assert.equal(sessionDefaults.get('s-val')?.model, 'primary/valid');
  });

  it('P2: i18n switchOutcome explicitly formats superseded and never maps unknown modes to live-switched success (#4816446478)', () => {
    const en = TEXT.en;
    const zh = TEXT.zh;
    const sup = { mode: 'superseded', saved: false, reason: 'non_interactive_run', model: 'm-stale' };
    const enSup = en.switchOutcome(sup);
    const zhSup = zh.switchOutcome(sup);
    assert.match(enSup, /superseded/i);
    assert.doesNotMatch(enSup, /Switched live/i);
    assert.match(zhSup, /覆盖/);
    assert.doesNotMatch(zhSup, /已实时切换/);

    const unk = { mode: 'some_future_mode', model: 'm-x' };
    assert.doesNotMatch(en.switchOutcome(unk), /Switched live/i);
    assert.doesNotMatch(zh.switchOutcome(unk), /已实时切换/);

    assert.match(en.switchOutcome({ mode: 'switched', model: 'm-ok' }), /Switched live to m-ok/);
    assert.match(zh.switchOutcome({ mode: 'switched', model: 'm-ok' }), /已实时切换至 m-ok/);
  });

  it('P2: MCP session_switch_model and CLI session switch-model accept and forward optional expected_run_id (#4816446479)', async () => {
    const env = makeTempStore();
    try {
      const switched = [];
      const daemon = {
        onEvent() {},
        async startAgent(p) { return { run_id: p.run_id, backend: p.backend, model: p.model, last_seq: 1 }; },
        async attachAgent(run_id) { return { run_id, state: RunState.running, last_seq: 1, events: [] }; },
        async switchModel(args) { switched.push(args); return { run_id: args.run_id, model: args.model, seq: 2 }; },
      };
      const coord = new AgentRunCoordinator({ store: env.store, resolveEnv: async () => ({ daemon, workdir: '/srv/ws-1' }) });
      const sessionDefaults = new Map();
      const runA = await coord.dispatchAgentRun(env.principal, { op_id: 'op-mcp-a', environment_id: 'ws-1', session_id: 'sess-mcp', backend: AgentBackend.codex, model: 'm-1' });
      const runB = await coord.dispatchAgentRun(env.principal, { op_id: 'op-mcp-b', environment_id: 'ws-1', session_id: 'sess-mcp', backend: AgentBackend.codex, model: 'm-1' });

      const mcpCalls = [];
      const server = createServer({
        allowOrchestrator: true,
        call: async (method, payload) => {
          mcpCalls.push({ method, payload });
          if (method === 'session.switch_model') return switchSessionModel(env.principal, payload, { coordinator: coord, store: env.store, sessionDefaults });
          return {};
        },
      });
      await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      const listRes = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const swTool = listRes.result.tools.find(t => t.name === 'session_switch_model');
      assert.ok(swTool?.inputSchema?.properties?.expected_run_id, 'MCP session_switch_model schema must declare expected_run_id');

      // Stale expected_run_id=runA via MCP -> rejected by backend as run-target-mismatch (NOT unknown argument!), 0 daemon switchModel calls!
      const staleMcp = await server.handle({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'session_switch_model', arguments: { session_id: 'sess-mcp', backend: 'codex', model: 'm-2', expected_run_id: runA.run_id } },
      });
      assert.equal(staleMcp.result.isError, true);
      assert.match(staleMcp.result.content[0].text, /run-target-mismatch/);
      assert.equal(mcpCalls.length, 1);
      assert.equal(mcpCalls[0].payload.expected_run_id, runA.run_id);
      assert.equal(switched.length, 0);

      // Matching expected_run_id=runB via MCP -> succeeds!
      const okMcp = await server.handle({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'session_switch_model', arguments: { session_id: 'sess-mcp', backend: 'codex', model: 'm-2', expected_run_id: runB.run_id } },
      });
      assert.equal(okMcp.result.isError, false);
      assert.equal(JSON.parse(okMcp.result.content[0].text).mode, 'switched');
      assert.deepEqual(switched.map(c => c.run_id), [runB.run_id]);

      // CLI `session switch-model` forwards `--expected-run-id` verbatim!
      const cliCalls = [];
      await execute(
        ['session', 'switch-model', 'sess-mcp', '--backend', 'codex', '--model', 'm-3', '--effort', 'high', '--expected-run-id', runB.run_id],
        { call: async (m, p) => { cliCalls.push({ m, p }); return { mode: 'switched' }; } },
      );
      assert.deepEqual(cliCalls, [{ m: 'session.switch_model', p: { session_id: 'sess-mcp', backend: 'codex', model: 'm-3', reasoning_effort: 'high', expected_run_id: runB.run_id } }]);
    } finally { env.cleanup(); }
  });
});
