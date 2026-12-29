// Phase 3 Control-Plane Integration Tests (Q15, Q16, Q17, N2):
// - ThreeLayerRuntime Playbook/Workflow RPCs bridged to coordinator & assistantTriage checkpoints
// - Super Agent allowlist & owner-only governance blocks (playbook.register/remove, workflow.resume)
// - N2 VACUUM INTO hot backup/verify/restore with Layer 2 SQLite tables populated
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, StudioError } from '../store.mjs';
import { backupState, restoreState, verifyBackup } from './state.mjs';
import { createThreeLayerRuntime, dispatchThreeLayerRpc } from './three-layer-runtime.mjs';
import { ORCHESTRATOR_TOOL_NAMES } from './orchestrator-tools.mjs';
import { buildSuperAgentAllowlist, createSuperAgentGuard } from './super-agent.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'as-phase3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  t.after(() => store.close());
  return { root, store, principal: store.principal };
}

describe('Phase 3.3: Control-Plane Layer 2 Playbook & Detached Workflow RPC Integration', () => {
  it('runs external declarative Playbook via RPC, parks overnight checkpoint, enforces TOCTOU resume & passes N2 backup', async t => {
    const { root, store, principal } = makeStore(t);
    const workspaces = {
      list: () => [{ workspace_id: 'ws-1', host_id: 'h1', name: 'demo', remote_root: '/srv/demo', anchor_path: '/a/demo' }],
      get: (_p, id) => workspaces.list().find(w => w.workspace_id === id),
    };
    const listeners = new Map();
    const runs = new Map();
    const coordinator = {
      list: () => [...runs.values()],
      get: (_p, id) => runs.get(id),
      subscribe(runId, fn) {
        const set = listeners.get(runId) ?? new Set();
        set.add(fn);
        listeners.set(runId, set);
        return () => set.delete(fn);
      },
      async dispatchAgentRun(_p, input) {
        const run_id = `run-wf-${runs.size + 1}`;
        const rec = { run_id, environment_id: input.environment_id, backend: input.backend, state: 'running', summary: '' };
        runs.set(run_id, rec);
        queueMicrotask(() => {
          rec.state = 'completed';
          rec.summary = `Finished ${input.label}`;
          for (const fn of listeners.get(run_id) ?? []) {
            fn({ run_id, kind: 'assistant_delta', data: { text: `Done ${input.label}` } });
            fn({ run_id, kind: 'exited', data: { exit_code: 0 } });
          }
        });
        return rec;
      },
      async controlAgentRun() { return { applied: true }; },
    };
    let headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const git = {
      for: () => ({ status: async () => ({ branch: { head: 'feat/demo', oid: headSha } }) }),
    };
    const runtime = createThreeLayerRuntime({ store, workspaces, coordinator, git });
    t.after(() => runtime.dispose());

    // 1. Register an external declarative Playbook pack via RPC
    const reg = await dispatchThreeLayerRpc('playbook.register', {
      spec: {
        playbook_id: 'short-video-pack',
        name: 'Short Video Production Pack',
        roles: { scripter: { backend: 'claude-code' } },
        stages: [
          { id: 'script', kind: 'agent', role: 'scripter', prompt_template: 'Write script for {{goal}}' },
          { id: 'approve', kind: 'human_gate', prompt_template: 'Approve script: {{stage.script.summary}}', depends_on: ['script'] },
        ],
      },
    }, undefined, principal, { ...runtime, store, workspaces, git });
    assert.equal(reg.playbook.playbook_id, 'short-video-pack');

    // 2. Launch detached async workflow via RPC -> returns immediately, advances to sleeping_awaiting_human
    const started = await dispatchThreeLayerRpc('workflow.start', {
      op_id: 'op-vid-1',
      playbook_id: 'short-video-pack',
      environment_id: 'ws-1',
      goal: '60s launch teaser',
    }, undefined, principal, { ...runtime, store, workspaces, git });
    await runtime.workflowEngine.waitForSettled(started.workflow.workflow_run_id);

    const sleeping = (await dispatchThreeLayerRpc('workflow.get', {
      workflow_run_id: started.workflow.workflow_run_id,
    }, undefined, principal, { ...runtime, store, workspaces, git })).workflow;
    assert.equal(sleeping.status, 'sleeping_awaiting_human');
    assert.ok(sleeping.checkpoint_id);

    // 3. Morning digest includes the sleeping workflow checkpoint
    const digest = await dispatchThreeLayerRpc('triage.digest', {}, undefined, principal, { ...runtime, store, workspaces, git });
    assert.equal(digest.counts.sleeping_checkpoints, 1);

    // 4. Branch HEAD drifts -> workflow.resume rejects fail-closed via probed git HEAD
    headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await assert.rejects(
      () => dispatchThreeLayerRpc('workflow.resume', { workflow_run_id: sleeping.workflow_run_id }, undefined, principal, { ...runtime, store, workspaces, git }),
      err => err instanceof StudioError && err.code === 'checkpoint-head-drift',
    );

    // 5. Explicit allow_head_drift=true after owner review resumes and completes
    await dispatchThreeLayerRpc('workflow.resume', {
      workflow_run_id: sleeping.workflow_run_id,
      allow_head_drift: true,
    }, undefined, principal, { ...runtime, store, workspaces, git });
    await runtime.workflowEngine.waitForSettled(sleeping.workflow_run_id);
    const completed = (await dispatchThreeLayerRpc('workflow.get', {
      workflow_run_id: sleeping.workflow_run_id,
    }, undefined, principal, { ...runtime, store, workspaces, git })).workflow;
    assert.equal(completed.status, 'completed');

    // 6. N2 VACUUM INTO backup -> verify -> restore preserves playbooks & workflow tables
    const snap = join(root, 'snap-l2');
    const restoredDir = join(root, 'restored-l2');
    backupState({ state: root, out: snap });
    verifyBackup(snap);
    restoreState({ from: snap, state: restoredDir });
    const restoredStore = new Store(restoredDir);
    t.after(() => restoredStore.close());
    const restoredRt = createThreeLayerRuntime({ store: restoredStore, workspaces });
    t.after(() => restoredRt.dispose());
    assert.equal(restoredRt.playbooks.list(principal).length, 2);
    assert.equal(restoredRt.workflowEngine.listRuns(principal).length, 1);
  });

  it('exposes safe Layer 2 workflow tools to Super Agent while blocking owner-only playbook & workflow.resume mutations', t => {
    const { store, principal } = makeStore(t);
    const allow = new Set(buildSuperAgentAllowlist(ORCHESTRATOR_TOOL_NAMES));
    for (const tool of [
      'studio_playbook_list', 'studio_playbook_get',
      'studio_workflow_start', 'studio_workflow_list', 'studio_workflow_get', 'studio_workflow_cancel',
    ]) {
      assert.ok(allow.has(tool), `Super Agent allowlist must include ${tool}`);
    }

    const guard = createSuperAgentGuard({ ctx: {}, store, principal });
    const superExec = { agent: { agentPreset: 'super-agent' } };
    for (const forbidden of ['playbook.register', 'playbook.remove', 'workflow.resume']) {
      assert.throws(
        () => guard(superExec, { method: forbidden, args: {} }),
        err => err instanceof StudioError && err.code === 'super-agent-governance-forbidden',
        `${forbidden} must be owner-only`,
      );
    }
  });
});
