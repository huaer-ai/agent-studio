// Wave G3 kernel optimization regressions (Q20: P1-2 Schema v22 indexes, R9 SAVEPOINT transactions, P1-1 router split, P2-2 DDL parity).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { CURRENT_SCHEMA_VERSION, Store } from '../store.mjs';
import {
  ASSISTANT_DDL as CP_ASSISTANT_DDL,
  PHASE_B_DDL as CP_PHASE_B_DDL,
  V22_COMPOSITE_INDEXES_DDL,
} from '../store-migrations.mjs';
import {
  ASSISTANT_DDL as EXT_ASSISTANT_DDL,
  PHASE_B_DDL as EXT_PHASE_B_DDL,
} from './extensions-port.mjs';

function tableColumns(ddlList, tables) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=OFF;');
    for (const sql of ddlList) db.exec(sql);
    const out = {};
    for (const tbl of tables) {
      out[tbl] = db.prepare(`PRAGMA table_info(${tbl})`).all().map(c => ({
        name: c.name, type: c.type, notnull: c.notnull, dflt_value: c.dflt_value, pk: c.pk,
      }));
    }
    return out;
  } finally {
    db.close();
  }
}

describe('Wave G3 — Kernel Optimization Regressions (Q20)', () => {
  it('P1-2: Schema v22 installs all 10 composite indexes, upgrades cleanly from v21, and plans indexed lookups', t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-g3-v22-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    let storeOpen = true;
    t.after(() => { if (storeOpen) store.close(); });

    assert.equal(CURRENT_SCHEMA_VERSION, 22);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 22);

    const expectedIndexes = [
      'approval_nonces_approval_unused',
      'approval_nonces_created',
      'audit_events_principal_created',
      'audit_events_action_resource',
      'audit_events_created',
      'autopilot_runs_principal_created',
      'autopilot_runs_rule_state_created',
      'studio_triage_dedupe_created',
      'budget_ledger_principal_created',
      'budget_ledger_project_created',
    ];
    for (const idx of expectedIndexes) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(idx), `missing index ${idx}`);
      assert.ok(V22_COMPOSITE_INDEXES_DDL.includes(idx));
    }

    const planOf = sql => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ');
    assert.match(planOf("SELECT * FROM approval_nonces WHERE approval_id='a1' AND run_id='r1' AND used_at IS NULL"), /USING INDEX approval_nonces_approval_unused/);
    assert.match(planOf("SELECT * FROM audit_events WHERE principal_id='p1' ORDER BY created_at DESC LIMIT 10"), /USING INDEX audit_events_principal_created/);
    assert.match(planOf("SELECT * FROM audit_events WHERE action='agent.dispatch' AND resource_id='r1'"), /USING INDEX audit_events_action_resource/);
    assert.match(planOf("SELECT * FROM autopilot_runs WHERE principal_id='p1' ORDER BY created_at DESC LIMIT 10"), /USING INDEX autopilot_runs_principal_created/);
    assert.match(planOf("SELECT * FROM studio_triage_items WHERE principal_id='p1' AND dedupe_key='k' AND state='open' AND created_at>='2026-01-01' ORDER BY created_at DESC LIMIT 1"), /USING INDEX studio_triage_dedupe_created/);
    assert.match(planOf("SELECT * FROM budget_ledger_entries WHERE principal_id='p1' AND created_at>='2026-01-01' ORDER BY created_at ASC"), /USING INDEX budget_ledger_principal_created/);

    // Simulate a live v21 database without v22 indexes -> reopening Store upgrades cleanly to v22.
    for (const idx of expectedIndexes) store.db.exec(`DROP INDEX IF EXISTS ${idx};`);
    store.db.exec('DELETE FROM schema_migrations WHERE version=22; PRAGMA user_version=21;');
    store.close();
    storeOpen = false;

    const upgraded = new Store(dir);
    t.after(() => upgraded.close());
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 22);
    for (const idx of expectedIndexes) {
      assert.ok(upgraded.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(idx), `v21->v22 upgrade missed index ${idx}`);
    }
  });

  it('R9: Store.transaction() supports nested SAVEPOINT commit, partial rollback, outer rollback, and raw BEGIN interoperability', t => {
    const dir = mkdtempSync(join(tmpdir(), 'as-g3-tx-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    let storeOpen = true;
    t.after(() => { if (storeOpen) store.close(); });
    const getVal = k => store.db.prepare('SELECT value FROM deployment WHERE key=?').get(k)?.value ?? null;

    // 1) Nested commit + caught inner rollback leaves outer committed and inner aborted.
    const ret = store.transaction(() => {
      store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_outer', 'ok');
      assert.throws(() => store.transaction(() => {
        store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_inner_rolled_back', 'bad');
        throw new Error('boom-inner');
      }), /boom-inner/);
      return store.transaction(() => {
        store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_inner_ok', 'yes');
        return 42;
      });
    });
    assert.equal(ret, 42);
    assert.equal(getVal('tx_outer'), 'ok');
    assert.equal(getVal('tx_inner_ok'), 'yes');
    assert.equal(getVal('tx_inner_rolled_back'), null);

    // 2) Uncaught nested error propagates and rolls back the outer transaction completely.
    assert.throws(() => store.transaction(() => {
      store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_outer_aborted', 'no');
      store.transaction(() => {
        store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_nested_aborted', 'no');
        throw new Error('boom-outer');
      });
    }), /boom-outer/);
    assert.equal(getVal('tx_outer_aborted'), null);
    assert.equal(getVal('tx_nested_aborted'), null);

    // 3) Works seamlessly when called inside an external raw BEGIN IMMEDIATE block.
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.transaction(() => {
        store.db.prepare('INSERT INTO deployment VALUES(?,?)').run('tx_raw_begin', 'ok');
      });
      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }
    assert.equal(getVal('tx_raw_begin'), 'ok');
  });

  it('P1-1: router/agent-run.mjs stays well below the 450-line budget after extracting agent-run-reconcile.mjs', () => {
    const src = readFileSync(new URL('../router/agent-run.mjs', import.meta.url), 'utf8');
    const nonEmpty = src.split('\n').filter(l => l.trim().length > 0).length;
    assert.ok(nonEmpty <= 400, `expected router/agent-run.mjs <= 400 non-empty lines, got ${nonEmpty}`);
    assert.match(src, /from '\.\/agent-run-reconcile\.mjs'/);
  });

  it('P2-2: Phase B & Assistant DDL definitions stay 100% structurally identical across store-migrations, extensions, and assistant', () => {
    const phaseBTables = [
      'pr_bindings', 'pr_reaction_events', 'autopilot_rules', 'autopilot_runs',
      'push_subscriptions', 'notification_channels', 'approval_nonces',
    ];
    const cpPhaseB = tableColumns([CP_PHASE_B_DDL.v16, CP_PHASE_B_DDL.v17, CP_PHASE_B_DDL.v18], phaseBTables);
    const extPhaseB = tableColumns([EXT_PHASE_B_DDL.v16, EXT_PHASE_B_DDL.v17, EXT_PHASE_B_DDL.v18], phaseBTables);
    assert.deepEqual(cpPhaseB, extPhaseB, 'Phase B DDL drifted between store-migrations.mjs and agent-studio-extensions/schema.mjs');

    const assistantTables = [
      'studio_memory_entries', 'studio_triage_items', 'studio_human_checkpoints',
      'studio_assistant_tasks', 'studio_playbooks', 'studio_workflow_runs', 'studio_workflow_stages',
    ];
    const cpAst = tableColumns(Object.values(CP_ASSISTANT_DDL), assistantTables);
    const extAst = tableColumns(Object.values(EXT_ASSISTANT_DDL), assistantTables);
    assert.deepEqual(cpAst, extAst, 'Assistant DDL drifted between store-migrations.mjs and agent-studio-assistant/schema.mjs');
  });
});
