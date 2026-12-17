// Regression tests for #175: audit retention (preserving agent.dispatch fallback),
// separating auth denials (rpc.denied) from mutating failures (rpc.failed), skipping read-only
// polling failure spam, and skipping per-click host.browse audit rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostState, Store, now } from '../store.mjs';
import { HostProvider } from '../providers/host-provider.mjs';
import { auditRpcFailure, pruneAuditEvents } from './audit-hygiene.mjs';

test('#175: auditRpcFailure distinguishes auth denials from mutating failures and skips read-only polling failures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-175-rpc-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  // 1. Unauthenticated or explicit permission denial -> rpc.denied / denied.
  assert.equal(auditRpcFailure(store, { method: 'egress.status', principal: undefined, code: 'unauthorized' }), 'rpc.denied');
  assert.equal(auditRpcFailure(store, { method: 'agent.dispatch', principal: store.principal, code: 'forbidden-in-workspace-session' }), 'rpc.denied');
  assert.equal(auditRpcFailure(store, { method: 'agent.control', input: { command: 'approve' }, principal: store.principal, code: 'approval-not-allowed' }), 'rpc.denied');

  // 2. Ordinary mutating RPC failures -> rpc.failed / failed (never rpc.denied).
  assert.equal(auditRpcFailure(store, { method: 'workspace.create', principal: store.principal, code: 'host-not-ready' }), 'rpc.failed');
  assert.equal(auditRpcFailure(store, { method: 'agent.control', input: { command: 'input' }, principal: store.principal, code: 'daemon-offline' }), 'rpc.failed');

  // 3. Read-only / polling RPC failures (including attach) -> skipped (no audit spam).
  for (const [method, input] of [
    ['egress.status', { host_id: 'h1' }],
    ['host.list', {}],
    ['workspace.list', {}],
    ['profile.check', { profile_id: 'p1' }],
    ['session.environment.status', { session_id: 's1' }],
    ['agent.control', { command: 'attach', run_id: 'r1' }],
  ]) {
    assert.equal(auditRpcFailure(store, { method, input, principal: store.principal, code: 'daemon-offline' }), null, `read-only failure must not audit: ${method}`);
  }

  const rows = store.db.prepare('SELECT principal_id, action, resource_id, outcome, details_json FROM audit_events ORDER BY rowid').all();
  assert.deepEqual(rows.map(r => [r.principal_id, r.action, r.resource_id, r.outcome, JSON.parse(r.details_json).code]), [
    ['unauthenticated', 'rpc.denied', 'egress.status', 'denied', 'unauthorized'],
    [store.principal, 'rpc.denied', 'agent.dispatch', 'denied', 'forbidden-in-workspace-session'],
    [store.principal, 'rpc.denied', 'agent.control', 'denied', 'approval-not-allowed'],
    [store.principal, 'rpc.failed', 'workspace.create', 'failed', 'host-not-ready'],
    [store.principal, 'rpc.failed', 'agent.control', 'failed', 'daemon-offline'],
  ]);
});

test('#175: pruneAuditEvents removes aged rows while preserving recent rows and agent.dispatch fallback records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-175-prune-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
  const oldTs = new Date(nowMs - 45 * 86_400_000).toISOString();
  const freshTs = new Date(nowMs - 2 * 86_400_000).toISOString();
  const insert = store.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?,?,?)');
  insert.run('ev-old-rpc', store.principal, 'rpc.failed', 'workspace.create', 'failed', '{}', oldTs);
  insert.run('ev-old-browse', store.principal, 'host.browse', 'h1', 'listed', '{}', oldTs);
  insert.run('ev-old-dispatch', store.principal, 'agent.dispatch', 'run-legacy', 'running', '{}', oldTs);
  insert.run('ev-fresh-rpc', store.principal, 'rpc.denied', 'host.list', 'denied', '{}', freshTs);

  const deleted = pruneAuditEvents(store, 30, nowMs);
  assert.equal(deleted, 2);
  const kept = store.db.prepare('SELECT event_id FROM audit_events ORDER BY rowid').all().map(r => r.event_id);
  assert.deepEqual(kept, ['ev-old-dispatch', 'ev-fresh-rpc']);
});

test('#175: HostProvider.browse does not write per-click host.browse audit rows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'as-175-browse-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const at = now();
  store.db.prepare(
    `INSERT INTO hosts(host_id,principal_id,name,transport,alias,tags_json,state,generation,identity,tools_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('h-browse', store.principal, 'box', 'ssh', 'box', '[]', HostState.ready, 1, 'a'.repeat(64), '{}', at, at);

  const hosts = new HostProvider({
    store,
    browse: async (_alias, { path }) => ({ path: path ?? '/home/u', entries: ['src'] }),
  });
  t.after(async () => { await hosts.dispose(); });

  await hosts.browse(store.principal, 'h-browse', { path: '/srv' });
  await hosts.browse(store.principal, 'h-browse', { path: '/srv/src' });
  const count = store.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action='host.browse'").get().c;
  assert.equal(count, 0);
});
