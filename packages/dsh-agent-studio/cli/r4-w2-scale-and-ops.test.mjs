// R4 Wave 2 PR 4/5 regression suite:
// DistSys-P0-10 (RunJournal micro-batching + usage cache + SSE coalescing + LRU step gate),
// DistSys-P0-13 / P1-7 (DaemonClient 64-page truncation, bounded holdback + gap auto-replay, parallel attachActiveRuns, DaemonHub backpressure/pending cap),
// DistSys-P1-6/9 (reconcileStaleRunning host-reconcile gate, multi-approval Set tracker),
// DistSys/Ops-P0-14 / Ops-P1-1/2/5 (host-busy upgrade guard + .bak rollback script, /healthz & /readyz, decoupled diagnostics, supply-chain & CI gates).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Store } from '../store.mjs';
import { RunJournal } from './run-journal.mjs';
import { resolveReconciledHostIds } from './run-journal-buffer.mjs';
import { OwnerEventHub, createPendingApprovalTracker, createStepEventGate } from './owner-events.mjs';
import { DaemonClient } from '../hosts/daemon-client.mjs';
import { acceptWebSocket } from '../hosts/daemon-hub.mjs';
import { INSTALL_AND_RESTART_SH, assertHostNotBusy } from './fleet-upgrade-helpers.mjs';
import { installHealthRoutes, isDiagRpcEnabled, isVerboseErrorsEnabled } from './health-routes.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function makeMockHttpRes() {
  let status = 0;
  let headers = {};
  let body = '';
  return {
    writeHead(s, h) { status = s; headers = h; },
    end(chunk) { if (chunk !== undefined) body += String(chunk); },
    get status() { return status; },
    get headers() { return headers; },
    get body() { return body; },
  };
}

test('DistSys-P0-10: RunJournal micro-batches streaming deltas, flushes on critical/read, and caches usage incrementally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-journal-'));
  const store = new Store(join(dir, 'studio.db'));
  const journal = new RunJournal({ store, flushMs: 5000, maxBatch: 128 });
  try {
    journal.upsertRun('owner', {
      run_id: 'r-batch', environment_id: 'ws-1', session_id: 's-1', backend: 'codex', model: 'gpt-5', state: 'running',
    });
    for (let i = 1; i <= 25; i += 1) {
      assert.equal(journal.appendEvent('r-batch', { seq: i, kind: 'assistant_delta', data: { delta: `chunk-${i}` } }), true);
    }
    assert.equal(journal.pendingEventCount, 25, 'streaming deltas should be buffered in memory before flush');
    assert.equal(journal.flushedBatchCount, 0);

    // Read-your-own-writes: getRun flushes all 25 events in 1 batch transaction.
    const mid = journal.getRun('owner', 'r-batch');
    assert.equal(journal.pendingEventCount, 0);
    assert.equal(journal.flushedBatchCount, 1);
    assert.equal(mid.last_seq, 25);

    // Append usage + exited -> critical event flushes immediately and updates cached usage without full rescan.
    journal.appendEvent('r-batch', {
      seq: 26, kind: 'usage', data: { input_tokens: 1200, output_tokens: 300, total_cost_usd: 0.04 },
    });
    journal.appendEvent('r-batch', { seq: 27, kind: 'exited', data: { state: 'completed', exit_code: 0 } });
    assert.equal(journal.pendingEventCount, 0);
    assert.equal(journal.flushedBatchCount, 2);

    const final = journal.getRun('owner', 'r-batch');
    assert.equal(final.state, 'completed');
    assert.equal(final.last_seq, 27);
    assert.equal(final.usage_summary.input_tokens, 1200);
    assert.equal(final.usage_summary.output_tokens, 300);
    assert.equal(final.usage_summary.total_tokens, 1500);
    assert.equal(journal.appendEvent('nonexistent-run', { seq: 1, kind: 'stdout', data: { text: 'x' } }), false);
  } finally {
    journal.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DistSys-P0-10 & P1-9: OwnerEventHub coalesces bursty step events, step gate uses LRU eviction, and approval tracker retains multiple approvals per run', async () => {
  let snaps = 0;
  const hub = new OwnerEventHub({
    buildSnapshot: () => { snaps += 1; return { summary: { n: snaps }, pending_approvals: [] }; },
    heartbeatMs: 0,
  });
  try {
    for (let i = 0; i < 10; i += 1) hub.publishCoalesced({ topic: 'run', action: 'step', resource_id: `r-${i}` }, 30);
    assert.equal(snaps, 1, 'leading edge fires immediately while trailing 9 burst events coalesce');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(snaps, 2, '10 burst step events must coalesce into at most 2 snapshot builds (leading + 1 trailing)');

    // Immediate publish during trailing window cancels pending coalesced timer so no duplicate snapshot runs.
    hub.publishCoalesced({ topic: 'run', action: 'step', resource_id: 'r-late' }, 200);
    hub.publish({ topic: 'run', action: 'exited', resource_id: 'r-late' });
    assert.equal(snaps, 3);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(snaps, 3);

    // LRU step gate keeps bounded size without cliff-clearing all 128+ active runs.
    let fakeNow = 10_000;
    const gate = createStepEventGate({ minIntervalMs: 1000, maxEntries: 64, maxAgeMs: 60_000, nowFn: () => fakeNow });
    for (let i = 0; i < 80; i += 1) {
      fakeNow += 1;
      assert.equal(gate.classify('tool_call', `run-${i}`), 'coalesce');
    }
    assert.ok(gate.size > 0 && gate.size <= 64, `expected bounded LRU size <= 64, got ${gate.size}`);
    assert.equal(gate.classify('tool_call', 'run-79'), false, 'most recent run must remain throttled (no cliff clear)');

    // Multi-approval tracker retains both approval IDs on one run.
    const tracker = createPendingApprovalTracker();
    tracker.add('run-a', 'ap-1');
    tracker.add('run-a', 'ap-2');
    assert.equal(tracker.sizeOf('run-a'), 2);
    tracker.remove('run-a', 'ap-1');
    assert.equal(tracker.sizeOf('run-a'), 1);
    assert.deepEqual(tracker.drain('run-a'), ['ap-2']);
    assert.equal(tracker.sizeOf('run-a'), 0);
  } finally {
    hub.dispose();
  }
});

test('DistSys-P0-13 & P1-7: DaemonClient marks 64-page cap truncated, recovers stalled holdback gaps, and parallelizes attachActiveRuns', async () => {
  let lineCb = null;
  let attachCalls = 0;
  let inFlightAttach = 0;
  let maxConcurrentAttach = 0;
  const sent = [];
  const client = DaemonClient.fromTransport({
    sendLine(line) {
      const msg = JSON.parse(line);
      sent.push(msg);
      if (msg.method === 'agent.attach') {
        attachCalls += 1;
        const { run_id, last_seq } = msg.params;
        if (run_id === 'r-64') {
          queueMicrotask(() => lineCb?.(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { run_id, last_seq: last_seq + 1, next_seq: last_seq + 1, has_more: true, events: [{ run_id, seq: last_seq + 1, kind: 'stdout', data: {} }] },
          })));
          return;
        }
        if (run_id === 'r-gap') {
          queueMicrotask(() => lineCb?.(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              run_id, last_seq: 3, has_more: false,
              events: [
                { run_id, seq: 2, kind: 'stdout', data: { text: 'missing-2' } },
                { run_id, seq: 3, kind: 'stdout', data: { text: 'ev-3' } },
              ],
            },
          })));
          return;
        }
        inFlightAttach += 1;
        if (inFlightAttach > maxConcurrentAttach) maxConcurrentAttach = inFlightAttach;
        setTimeout(() => {
          inFlightAttach -= 1;
          lineCb?.(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { run_id, last_seq: 1, has_more: false, events: [] } }));
        }, 20);
      } else if (msg.method === 'agent.list') {
        const runs = Array.from({ length: 12 }, (_, i) => ({ run_id: `r-par-${i}`, state: 'running', last_seq: 1 }));
        queueMicrotask(() => lineCb?.(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { runs } })));
      }
    },
    onLine(fn) { lineCb = fn; },
    onClose() {},
    close() {},
  });
  client.gapRecoverMs = 25;

  try {
    // 1. 64-page cap with has_more=true MUST surface truncated=true.
    const paged = await client.attachAgent('r-64', 0);
    assert.equal(paged.truncated, true);
    assert.equal(paged.events.length, 64);

    // 2. Sequence gap (1 -> 3) triggers automatic attachAndReplay after gapRecoverMs and unblocks delivery.
    const received = [];
    client.onEvent(ev => { if (ev.run_id === 'r-gap') received.push(ev.seq); });
    lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'r-gap', seq: 1, kind: 'stdout', data: {} } }));
    lineCb(JSON.stringify({ jsonrpc: '2.0', method: 'agent.event', params: { run_id: 'r-gap', seq: 3, kind: 'stdout', data: {} } }));
    assert.deepEqual(received, [1]);
    await new Promise(r => setTimeout(r, 90));
    assert.deepEqual(received, [1, 2, 3], 'gap auto-recovery must fill seq 2 and flush seq 3');
    assert.ok(attachCalls >= 65);

    // 3. attachActiveRuns runs bounded-parallel (>1 and <=8 concurrent attaches) and preserves order.
    const replayed = await client.attachActiveRuns('env-par');
    assert.equal(replayed.length, 12);
    assert.equal(replayed[0].summary.run_id, 'r-par-0');
    assert.equal(replayed[11].summary.run_id, 'r-par-11');
    assert.ok(maxConcurrentAttach > 1 && maxConcurrentAttach <= 8, `expected concurrency in (1..8], got ${maxConcurrentAttach}`);
  } finally {
    client.close();
  }
});

test('DistSys-P0-12: DaemonHub acceptWebSocket enforces 16 MiB write-backpressure overflow protection', () => {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.writableEnded = false;
  sock.writableLength = 0;
  sock.write = () => true;
  sock.end = () => { sock.writableEnded = true; };
  sock.destroy = () => { sock.destroyed = true; };
  const transport = acceptWebSocket({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, sock, Buffer.alloc(0));
  let closeReason = null;
  transport.onClose(r => { closeReason = r; });
  sock.writableLength = 17 * 1024 * 1024;
  assert.throws(() => transport.sendLine('{"jsonrpc":"2.0"}'), /backpressure/);
  assert.equal(closeReason, 'write-backpressure-overflow');
  assert.equal(sock.destroyed, true);
});

test('DistSys-P1-6: resolveReconciledHostIds withholds reconnecting hosts until markHostReconciled completes', () => {
  const clients = new Map([['h1', { closed: false }], ['h2', { closed: false }]]);
  const reconciledHosts = new Set(['h1']);
  const ids = resolveReconciledHostIds({ clients, reconciledHosts, getClient: id => clients.get(id) });
  assert.deepEqual([...ids], ['h1'], 'unreconciled h2 must NOT enter onlineHostIds yet');
});

test('DistSys/Ops-P0-14 & Ops-P1-5: upgrade busy guard, .bak rollback script, /healthz & /readyz, and decoupled diagnostics', () => {
  const coordinator = { list: () => [{ run_id: 'r1', environment_id: 'ws-a', state: 'running' }] };
  const workspaces = { list: () => [{ workspace_id: 'ws-a', host_id: 'h-busy' }] };
  assert.throws(() => assertHostNotBusy(coordinator, workspaces, 'owner', 'h-busy', false), err => err?.code === 'host-busy');
  assert.doesNotThrow(() => assertHostNotBusy(coordinator, workspaces, 'owner', 'h-busy', true));
  assert.doesNotThrow(() => assertHostNotBusy(coordinator, workspaces, 'owner', 'h-idle', false));
  assert.match(INSTALL_AND_RESTART_SH, /BAK="\$\{BIN\}\.bak"/);
  assert.match(INSTALL_AND_RESTART_SH, /--state-dir/);
  assert.match(INSTALL_AND_RESTART_SH, /--version/);

  // Granular diagnostics flags decouple verbose errors from diag.* RPCs while keeping legacy alias.
  assert.equal(isVerboseErrorsEnabled({ AGENT_STUDIO_VERBOSE_ERRORS: '1' }), true);
  assert.equal(isDiagRpcEnabled({ AGENT_STUDIO_VERBOSE_ERRORS: '1' }), false);
  assert.equal(isDiagRpcEnabled({ AGENT_STUDIO_DIAG_RPC: '1' }), true);
  assert.equal(isVerboseErrorsEnabled({ AGENT_STUDIO_DIAG_RPC: '1' }), false);
  assert.equal(isVerboseErrorsEnabled({ AGENT_STUDIO_DIAGNOSTICS: '1' }), true);
  assert.equal(isDiagRpcEnabled({ AGENT_STUDIO_DIAGNOSTICS: '1' }), true);

  // /healthz & /readyz routes return 200 when healthy and 503 when disposed/store down.
  const dir = mkdtempSync(join(tmpdir(), 'as-r4-health-'));
  const store = new Store(join(dir, 'studio.db'));
  const routes = new Map();
  let disposed = false;
  const dispose = installHealthRoutes({
    webServer: { register: spec => { routes.set(spec.path, spec); return () => routes.delete(spec.path); } },
    store,
    isDisposed: () => disposed,
  });
  try {
    const hRes = makeMockHttpRes();
    routes.get('/healthz').handler({ method: 'GET' }, hRes);
    assert.equal(hRes.status, 200);
    assert.equal(JSON.parse(hRes.body).status, 'alive');

    const rRes = makeMockHttpRes();
    routes.get('/readyz').handler({ method: 'GET' }, rRes);
    assert.equal(rRes.status, 200);
    assert.equal(JSON.parse(rRes.body).status, 'ready');

    disposed = true;
    const dRes = makeMockHttpRes();
    routes.get('/readyz').handler({ method: 'GET' }, dRes);
    assert.equal(dRes.status, 503);
  } finally {
    dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ops-P1-1/2 & QA-P0-2/3: pinned sandbox CLIs, ops templates, full release gate, and strict Go requirement in run-offline.sh', () => {
  const df = readFileSync(resolve(REPO_ROOT, 'daemon/sandbox/Dockerfile.all-in-one'), 'utf8');
  assert.match(df, /ARG CLAUDE_CODE_VERSION=/);
  assert.match(df, /ARG CODEX_VERSION=/);
  assert.match(df, /ARG OPENCODE_VERSION=/);

  const buildSh = readFileSync(resolve(REPO_ROOT, 'daemon/sandbox/build-all-in-one.sh'), 'utf8');
  assert.doesNotMatch(buildSh, /--version 2>&1 \| head -n 1 \|\| true/);

  const ci = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /verify-docker-sandbox\.mjs --image agent-studio-sandbox:ci-smoke/);

  const rel = readFileSync(resolve(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(rel, /scripts\/ci\/run-offline\.sh/);
  assert.match(rel, /verify-zero-ssh\.mjs/);

  const offline = readFileSync(resolve(REPO_ROOT, 'scripts/ci/run-offline.sh'), 'utf8');
  assert.match(offline, /AGENT_STUDIO_ALLOW_SKIP_GO/);

  const svc = readFileSync(resolve(REPO_ROOT, 'docs/ops/agent-studio-central.service'), 'utf8');
  assert.match(svc, /ExecStart=.*@deepseek-ai\/dsh\/lib\/bin\.js/);
  const nginx = readFileSync(resolve(REPO_ROOT, 'docs/ops/nginx-agent-studio.conf'), 'utf8');
  assert.match(nginx, /daemon-ws\|preview-ws/);
  assert.match(nginx, /proxy_buffering off/);
});
