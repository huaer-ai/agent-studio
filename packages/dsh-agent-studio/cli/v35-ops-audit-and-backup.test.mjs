import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { dispatchFleetOpsRpc } from './fleet-ops.mjs';
import { opsFormatAuditCsv } from '../client/ops-audit-panel.mjs';

function makeTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-v35-ops-'));
  const store = new Store(dir);
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('audit.list enforces principal isolation, action/outcome/query filters, cursor pagination & defensive redaction', async t => {
  const { store } = makeTempStore(t);
  const p1 = store.principal;
  const p2 = 'principal-other';

  store.audit(p1, 'host.register', 'host-1', 'done', { name: 'alpha', api_token: 'sk-live-supersecretvalue1234567890' });
  store.audit(p1, 'profile.update', 'prof-1', 'done', { ref: 'AGENT_STUDIO_OPENAI_KEY' });
  store.audit(p1, 'workspace.create', 'ws-1', 'failed', { reason: 'docker-unavailable' });
  store.audit(p2, 'host.register', 'host-secret', 'done', { name: 'other-tenant' });

  const all = await dispatchFleetOpsRpc('audit.list', { limit: 20 }, p1, { store });
  assert.equal(all.total_count, 3);
  assert.equal(all.events.length, 3);
  assert.ok(all.events.every(e => e.resource_id !== 'host-secret'), 'must isolate principal_id');
  const reg = all.events.find(e => e.action === 'host.register');
  assert.equal(reg.details.api_token, '[redacted]');
  const prof = all.events.find(e => e.action === 'profile.update');
  assert.equal(prof.details.ref, 'AGENT_STUDIO_OPENAI_KEY');

  const onlyFailed = await dispatchFleetOpsRpc('audit.list', { outcome: 'failed' }, p1, { store });
  assert.equal(onlyFailed.events.length, 1);
  assert.equal(onlyFailed.events[0].resource_id, 'ws-1');

  const byPrefix = await dispatchFleetOpsRpc('audit.list', { action: 'host.*' }, p1, { store });
  assert.equal(byPrefix.events.length, 1);
  assert.equal(byPrefix.events[0].action, 'host.register');

  const byQuery = await dispatchFleetOpsRpc('audit.list', { query: 'docker-unavailable' }, p1, { store });
  assert.equal(byQuery.events.length, 1);
  assert.equal(byQuery.events[0].action, 'workspace.create');

  // Pagination: limit 1 returns has_more: true
  const page1 = await dispatchFleetOpsRpc('audit.list', { limit: 1 }, p1, { store });
  assert.equal(page1.events.length, 1);
  assert.equal(page1.has_more, true);
  assert.ok(page1.next_before_created_at);
});

test('state.backup.run / list / verify / remove take verified online snapshots, enforce retention & reject traversal/tampering', async t => {
  const { store } = makeTempStore(t);
  const principal = store.principal;
  store.audit(principal, 'host.register', 'host-a', 'done', { name: 'rb-1' });

  const initial = await dispatchFleetOpsRpc('state.backup.list', {}, principal, { store });
  assert.deepEqual(initial.backups, []);
  assert.ok(initial.schema_version >= 19);

  // Create 4 backups with keep=3 -> oldest should be pruned automatically
  let tick = 1798000000000;
  const clock = () => new Date((tick += 2000));
  const createdIds = [];
  for (let i = 1; i <= 4; i += 1) {
    const res = await dispatchFleetOpsRpc('state.backup.run', { label: `snap-${i}`, keep: 3 }, principal, { store, clock });
    assert.equal(res.verified, true);
    assert.ok(res.backup.backup_id.endsWith(`-snap-${i}`));
    createdIds.push(res.backup.backup_id);
  }
  const listed = await dispatchFleetOpsRpc('state.backup.list', {}, principal, { store });
  assert.equal(listed.backups.length, 3);
  assert.ok(!listed.backups.some(b => b.backup_id === createdIds[0]), 'oldest backup should have been pruned');

  // Verify newest backup succeeds
  const newest = listed.backups[0];
  const verified = await dispatchFleetOpsRpc('state.backup.verify', { backup_id: newest.backup_id }, principal, { store });
  assert.equal(verified.ok, true);
  assert.ok(verified.rows.audit_events >= 1);

  // Path traversal rejected
  await assert.rejects(
    () => dispatchFleetOpsRpc('state.backup.verify', { backup_id: '../bindings.sqlite' }, principal, { store }),
    err => err?.code === 'invalid-backup-id',
  );
  await assert.rejects(
    () => dispatchFleetOpsRpc('state.backup.remove', { backup_id: 'backup-2026-01-01T00-00-00-000Z-missing' }, principal, { store }),
    err => err?.code === 'backup-not-found',
  );

  // Tamper with snapshot DB -> verify fails closed with backup-tampered
  const second = listed.backups[1];
  writeFileSync(join(second.path, 'bindings.sqlite'), 'tampered-bytes');
  await assert.rejects(
    () => dispatchFleetOpsRpc('state.backup.verify', { backup_id: second.backup_id }, principal, { store }),
    err => err?.code === 'backup-tampered',
  );

  // Remove backup deletes directory cleanly
  const removed = await dispatchFleetOpsRpc('state.backup.remove', { backup_id: second.backup_id }, principal, { store });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(second.path), false);
  assert.equal(removed.backups.length, 2);
});

test('opsFormatAuditCsv neutralizes CSV formula injection and escapes commas/quotes', () => {
  const csv = opsFormatAuditCsv([
    { event_id: 'a-1', created_at: '2026-12-24T12:00:00Z', action: '=CMD()', resource_id: 'res,"1"', outcome: 'done', details: { note: '+sum' } },
  ]);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /'=CMD\(\)/);
  assert.match(lines[1], /"res,""1"""/);
});
