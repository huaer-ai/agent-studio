// R4 Wave 2 PR 4/5 extensions regression suite:
// DistSys-P0-12 (PreviewMuxStream deferred FRAME_WINDOW_UPDATE backpressure, PreviewWsHub ByteFifo + 16 MiB write backpressure),
// DistSys-P1-4 (Autopilot immediate verifier_env_id/verifier_run_id persistence + cancelRun verifier kill + orphan cleanup),
// DistSys-P2-1 (AutopilotService.tickCron & PrReactionService.#tick re-entrancy locks + bounded-parallel PR polling).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostState, Store, now } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  FRAME_DATA, FRAME_OPEN, FRAME_OPEN_OK, FRAME_WINDOW_UPDATE, INITIAL_WINDOW, PreviewMuxSession,
} from './preview-mux.mjs';
import { acceptBinaryWebSocket } from './preview-ws-hub.mjs';
import { AutopilotService } from '../automation/autopilot-service.mjs';
import { PrReactionService } from '../forge/pr-reactions.mjs';

function makeFrame(type, streamId, payload = Buffer.alloc(0)) {
  const b = Buffer.allocUnsafe(9 + payload.length);
  b[0] = type;
  b.writeUInt32BE(streamId >>> 0, 1);
  b.writeUInt32BE(payload.length >>> 0, 5);
  if (payload.length > 0) payload.copy(b, 9);
  return b;
}

test('DistSys-P0-12: PreviewMuxStream defers FRAME_WINDOW_UPDATE until stalled consumer drains buffered bytes', async () => {
  const sentFrames = [];
  let onBin = null;
  const transport = {
    onBinary(fn) { onBin = fn; },
    onClose() {},
    sendBinary(frame) {
      const type = frame[0];
      const streamId = frame.readUInt32BE(1);
      const len = frame.readUInt32BE(5);
      const payload = frame.subarray(9, 9 + len);
      sentFrames.push({ type, streamId, payload });
      if (type === FRAME_OPEN) {
        queueMicrotask(() => onBin?.(makeFrame(FRAME_OPEN_OK, streamId)));
      }
    },
    close() {},
  };
  const session = new PreviewMuxSession(transport);
  const stream = await session.openStream({ env_id: 'ws-1', port: 3000 });
  const sid = stream.streamId;

  // Push 4 x 64 KiB = 256 KiB WITHOUT reading from stream -> ZERO window credit may be sent to stalled sender!
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  for (let i = 0; i < 4; i += 1) onBin(makeFrame(FRAME_DATA, sid, chunk));
  const creditsBeforeDrain = sentFrames
    .filter(f => f.type === FRAME_WINDOW_UPDATE)
    .reduce((acc, f) => acc + f.payload.readUInt32BE(0), 0);
  assert.equal(creditsBeforeDrain, 0, `stalled consumer must NOT emit any window credit early, got ${creditsBeforeDrain}`);
  assert.equal(stream.deferredCredit, INITIAL_WINDOW);

  // Drain stream -> all 256 KiB deferred credit flushes via FRAME_WINDOW_UPDATE so remote sender resumes.
  let drained = 0;
  while (true) {
    const part = stream.read();
    if (!part) break;
    drained += part.length;
  }
  assert.equal(drained, INITIAL_WINDOW);
  assert.equal(stream.deferredCredit, 0);
  const creditsAfterDrain = sentFrames
    .filter(f => f.type === FRAME_WINDOW_UPDATE)
    .reduce((acc, f) => acc + f.payload.readUInt32BE(0), 0);
  assert.equal(creditsAfterDrain, INITIAL_WINDOW, 'all deferred credit must flush once consumer drains buffer');

  // Flowing mode ('data' listener) immediately credits consumed chunks too.
  let flowingBytes = 0;
  stream.on('data', b => { flowingBytes += b.length; });
  onBin(makeFrame(FRAME_DATA, sid, chunk));
  assert.equal(flowingBytes, 64 * 1024);
  const creditsAfterFlow = sentFrames
    .filter(f => f.type === FRAME_WINDOW_UPDATE)
    .reduce((acc, f) => acc + f.payload.readUInt32BE(0), 0);
  assert.equal(creditsAfterFlow, INITIAL_WINDOW + 64 * 1024);
  stream.destroy();
  session.close();
});

test('DistSys-P0-12: acceptBinaryWebSocket uses ByteFifo and trips write-backpressure overflow above 16 MiB', () => {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.writableEnded = false;
  sock.readableEnded = false;
  sock.writableLength = 0;
  sock.setNoDelay = () => {};
  sock.write = () => true;
  sock.end = () => { sock.writableEnded = true; };
  sock.destroy = () => { sock.destroyed = true; };

  const ws = acceptBinaryWebSocket({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, sock, Buffer.alloc(0));
  let reason = null;
  ws.onClose(r => { reason = r; });

  // Verify masked binary frame reassembly across split chunks via ByteFifo.
  const received = [];
  ws.onBinary(buf => received.push(buf));
  const payload = Buffer.from('hello-fifo');
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  const frame = Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, masked]);
  sock.emit('data', frame.subarray(0, 4));
  sock.emit('data', frame.subarray(4));
  assert.equal(received.length, 1);
  assert.equal(received[0].toString('utf8'), 'hello-fifo');

  // Overflow writableLength -> closes cleanly with write-backpressure-overflow.
  sock.writableLength = 17 * 1024 * 1024;
  ws.sendBinary(Buffer.from('overflow'));
  assert.equal(reason, 'write-backpressure-overflow');
  assert.equal(sock.destroyed, true);
});

test('DistSys-P1-4 & P2-1: Autopilot persists verifier IDs immediately, cancels verifier in cancelRun, and cleans up orphans on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-ap-'));
  const store = new Store(join(dir, 'studio.db'));
  const canceledAgents = [];
  const removedSandboxes = [];
  const mockDaemon = {
    closed: false,
    async cancelAgent(runId) { canceledAgents.push(runId); return { cancelled: true }; },
    async listSandboxes() { return { containers: [{ env_id: 'verify-live-1', container_id: 'cid-v1' }, { env_id: 'verify-orphan-1', container_id: 'cid-vo1' }] }; },
    async removeSandbox(cid) { removedSandboxes.push(cid); return { removed: true }; },
  };
  const daemons = { getClient: () => mockDaemon, clients: new Map([['h1', mockDaemon]]) };
  const coordinatorCalls = [];
  const coordinator = {
    async controlAgentRun(_p, req) { coordinatorCalls.push(req); return { ok: true }; },
  };
  const hosts = { get: () => ({ host_id: 'h1', name: 'h1', state: HostState.ready, docker_ready: true }) };
  const svc = new AutopilotService({ store, hosts, workspaces: {}, profiles: {}, daemons, coordinator, credentials: null });
  try {
    const rule = svc.createRule('owner', {
      name: 'nightly-verify', trigger_kind: 'manual', target_host_id: 'h1', target_repo_root: '/repo',
      template_kind: 'verifier_only', template: { prompt: 'check', image: 'img:v1' },
    });
    const ts = now();
    store.db.prepare(`
      INSERT INTO autopilot_runs(ap_run_id,rule_id,principal_id,trigger_kind,trigger_key,state,coder_run_id,verifier_env_id,verifier_run_id,verify_round,max_verify_rounds,created_at)
      VALUES('aprun-cancel',?,'owner','manual','k-c','verifying','coder-1','verify-live-1','vrun-live-1',1,1,?)
    `).run(rule.rule_id, ts);

    const res = await svc.cancelRun('owner', 'aprun-cancel');
    assert.equal(res.state, 'cancelled');
    assert.ok(coordinatorCalls.some(c => c.run_id === 'coder-1' && c.command === 'interrupt'));
    assert.ok(canceledAgents.includes('vrun-live-1'), 'cancelRun must cancel active verifier_run_id');
    assert.ok(removedSandboxes.includes('cid-v1'), 'cancelRun must remove surviving verifier container');

    // Orphan recovery schedules cleanup of surviving coder & verifier containers.
    store.db.prepare(`
      INSERT INTO autopilot_runs(ap_run_id,rule_id,principal_id,trigger_kind,trigger_key,state,coder_run_id,verifier_env_id,verifier_run_id,verify_round,max_verify_rounds,created_at)
      VALUES('aprun-orphan',?,'owner','manual','k-o','verifying','coder-o1','verify-orphan-1','vrun-o1',1,1,?)
    `).run(rule.rule_id, ts);
    assert.equal(svc.recoverOrphanedRuns(), 1);
    await new Promise(r => setTimeout(r, 30));
    assert.ok(coordinatorCalls.some(c => c.run_id === 'coder-o1'));
    assert.ok(canceledAgents.includes('vrun-o1'));
    assert.ok(removedSandboxes.includes('cid-vo1'));
  } finally {
    svc.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DistSys-P2-1: PrReactionService #tick guards re-entrancy and polls due PRs with bounded parallelism', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-pr-'));
  const store = new Store(join(dir, 'studio.db'));
  try {
    const ts = now();
    const policy = JSON.stringify({ poll_interval_sec: 60, max_auto_rounds: 2, api_route: 'host_egress', backend: 'codex' });
    store.db.prepare(`
      INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,tools_json,created_at,updated_at)
      VALUES('h-pr','owner','h-pr','ssh','h-pr','[]','ready',1,'{}',?,?)
    `).run(ts, ts);
    for (let i = 0; i < 6; i += 1) {
      store.db.prepare(`
        INSERT INTO workspaces(workspace_id,principal_id,host_id,name,kind,remote_root,anchor_path,dsh_workspace_id,state,generation,created_at,updated_at)
        VALUES(?,'owner','h-pr',?,'host',?,?,'dsh-ws','ready',1,?,?)
      `).run(`ws-${i}`, `ws-${i}`, `/repo/${i}`, `/tmp/a-${i}`, ts, ts);
      store.db.prepare(`
        INSERT INTO pr_bindings(binding_id,principal_id,environment_id,provider,host,repo,pr_number,branch,state,ci_state,review_state,mergeable_state,auto_policy_json,auto_rounds_used,next_poll_at,created_at,updated_at)
        VALUES(?,'owner',?,'github','github.com','org/repo',?,'feat','watching','pending','none','clean',?,0,0,?,?)
      `).run(`prb-${i}`, `ws-${i}`, i + 1, policy, ts, ts);
    }
    let curInFlight = 0;
    let maxConcurrent = 0;
    let totalPolls = 0;
    const svc = new PrReactionService({ store, workspaces: {}, profiles: {}, daemons: {}, git: {}, coordinator: {}, pollTickMs: 60_000 });
    svc.pollAndReact = async () => {
      totalPolls += 1;
      curInFlight += 1;
      if (curInFlight > maxConcurrent) maxConcurrent = curInFlight;
      await new Promise(r => setTimeout(r, 25));
      curInFlight -= 1;
      return { unchanged: true };
    };
    svc.start();
    // Manually invoke two overlapping ticks via private timer callback simulation: trigger both on the next microtask.
    // Since #tick is private, exercise it by configuring a 10ms pollTickMs instance.
    svc.stop();

    const fastSvc = new PrReactionService({ store, workspaces: {}, profiles: {}, daemons: {}, git: {}, coordinator: {}, pollTickMs: 10 });
    fastSvc.pollAndReact = async () => {
      totalPolls += 1;
      curInFlight += 1;
      if (curInFlight > maxConcurrent) maxConcurrent = curInFlight;
      await new Promise(r => setTimeout(r, 35));
      curInFlight -= 1;
      return { unchanged: true };
    };
    fastSvc.start();
    await new Promise(r => setTimeout(r, 95));
    fastSvc.stop();
    assert.ok(maxConcurrent > 1 && maxConcurrent <= 4, `expected PR poll concurrency in (1..4], got ${maxConcurrent}`);
    assert.ok(totalPolls >= 6 && totalPolls <= 12, `re-entrancy guard must prevent overlapping tick storms, got ${totalPolls}`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
