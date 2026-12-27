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

  // R3-CP-P1-1: probeCandidateAttach invokes awaited 3-arg daemon.onAttachedRun(env_id, null, att) on attachAndReplay,
  // isolates hook errors, and does not duplicate/corrupt onAttachedRun on legacy attachAgent (which already invokes it internally).
  const attachedCalls = [];
  const fakeRun = { resetContiguousBaseline() {} };
  let hookCompleted = false;
  await probeCandidateAttach({
    daemon: {
      attachAndReplay: async () => ({ run_id: 'r-1', state: 'completed', events: [{ seq: 1, kind: 'exited' }] }),
      onAttachedRun: async (envId, summary, att) => {
        await Promise.resolve();
        hookCompleted = true;
        attachedCalls.push(['replay', envId, summary, att?.run_id, att?.state, att?.events?.length]);
      },
    },
    binding: { run_id: 'r-1', environment_id: 'ws-real-1', principal_id: 'p1' },
    candidate: fakeRun,
    publishRun: () => fakeRun,
    consumeAttached: () => {},
    applyAttachMeta: () => {},
    markEvicted: false,
    onEvicted: () => {},
  });
  assert.equal(hookCompleted, true, 'probeCandidateAttach must await async onAttachedRun');

  // Hook error must not fail probeCandidateAttach or evict binding.
  let evictedOnHookErr = false;
  const attWithErr = await probeCandidateAttach({
    daemon: {
      attachAndReplay: async () => ({ run_id: 'r-err', state: 'completed', events: [] }),
      onAttachedRun: async () => { throw new Error('lineage-hook-boom'); },
    },
    binding: { run_id: 'r-err', environment_id: 'ws-real-1', principal_id: 'p1' },
    candidate: fakeRun,
    publishRun: () => fakeRun,
    consumeAttached: () => {},
    applyAttachMeta: () => {},
    markEvicted: true,
    onEvicted: () => { evictedOnHookErr = true; },
  });
  assert.equal(attWithErr?.run_id, 'r-err');
  assert.equal(evictedOnHookErr, false);

  // Legacy attachAgent path does not perform a broken 2-arg onAttachedRun call.
  await probeCandidateAttach({
    daemon: {
      attachAgent: async () => ({ run_id: 'r-2', state: 'failed', events: [] }),
      onAttachedRun: (...args) => attachedCalls.push(['unexpected-legacy', ...args]),
    },
    binding: { run_id: 'r-2', environment_id: 'ws-real-2', principal_id: 'p1' },
    candidate: fakeRun,
    publishRun: () => fakeRun,
    consumeAttached: () => {},
    applyAttachMeta: () => {},
    markEvicted: false,
    onEvicted: () => {},
  });
  assert.deepEqual(attachedCalls, [['replay', 'ws-real-1', null, 'r-1', 'completed', 1]]);
});
