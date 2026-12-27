import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../store.mjs';
import { applyControlPlaneMigrations } from '../store-migrations.mjs';
import { EXTENSION_TABLES } from '../../agent-studio-extensions/schema.mjs';
import { probeCandidateAttach } from './agent-run-helpers.mjs';

test('R2-Kernel CP2-P2-10 & CP2-P2-15: schema migration guards, EXTENSION_TABLES separation & onAttachedRun callback', async t => {
  assert.equal('run_history' in EXTENSION_TABLES, false);
  assert.equal('run_events' in EXTENSION_TABLES, false);

  const dir = mkdtempSync(join(tmpdir(), 'as-r2-kernel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  // Re-running applyControlPlaneMigrations when user_version is already 19 is a safe no-op.
  assert.doesNotThrow(() => applyControlPlaneMigrations(store, 15, () => new Date().toISOString()));

  // Running applyControlPlaneMigrations when user_version < 18 fails closed instead of silently skipping v16-18.
  store.db.exec('PRAGMA user_version=15;');
  assert.throws(
    () => applyControlPlaneMigrations(store, 15, () => new Date().toISOString()),
    /schema-migration-order/,
  );
  store.db.exec('PRAGMA user_version=19;');

  // probeCandidateAttach notifies daemon.onAttachedRun on both attachAndReplay and attachAgent paths.
  const attachedCalls = [];
  const fakeRun = { resetContiguousBaseline() {} };
  await probeCandidateAttach({
    daemon: {
      attachAndReplay: async () => ({ run_id: 'r-1', state: 'completed', events: [] }),
      onAttachedRun: (id, att) => attachedCalls.push(['replay', id, att.state]),
    },
    binding: { run_id: 'r-1', principal_id: 'p1' },
    candidate: fakeRun,
    publishRun: () => fakeRun,
    consumeAttached: () => {},
    applyAttachMeta: () => {},
    markEvicted: false,
    onEvicted: () => {},
  });
  await probeCandidateAttach({
    daemon: {
      attachAgent: async () => ({ run_id: 'r-2', state: 'failed', events: [] }),
      onAttachedRun: (id, att) => attachedCalls.push(['legacy', id, att.state]),
    },
    binding: { run_id: 'r-2', principal_id: 'p1' },
    candidate: fakeRun,
    publishRun: () => fakeRun,
    consumeAttached: () => {},
    applyAttachMeta: () => {},
    markEvicted: false,
    onEvicted: () => {},
  });
  assert.deepEqual(attachedCalls, [['replay', 'r-1', 'completed'], ['legacy', 'r-2', 'failed']]);
});
