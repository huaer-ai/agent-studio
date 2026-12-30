// Integration & governance tests for Layer 1 & Layer 2 >90% control-plane capabilities:
// - Memory draft extraction (memory.propose), owner-only confirm (memory.confirm), compaction (memory.compact)
// - Stalled-work radar in Morning Digest (triage.digest)
// - Control-plane isolated parallel worktree ports (provision/integrate/cherry_pick/cleanup)
// - Governance guard enforcement on memory.confirm & playbook.import + CLI commands
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import { AssistantMemoryService, AssistantTriageService, PlaybookRegistry, WorkflowEngine } from './extensions-port.mjs';
import { dispatchAssistantRpc } from './phase2-assistant-rpc.mjs';
import { dispatchWorkflowRpc } from './phase3-workflow-rpc.mjs';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { createWorkflowWorktreePorts, extractProfileMcpNames } from './workflow-worktree-port.mjs';
import { compileReviewLoopToPlaybook } from './workflow-convergence.mjs';
import { THREE_LAYER_COMMANDS } from './three-layer-commands.mjs';

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'as-cp-90-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('L1-90+: memory.propose extracts drafts, blocks secrets & triage, enforces owner-only confirm & compact', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const mem = new AssistantMemoryService({ store });

  // Triage mode mechanically blocked (Q16)
  assert.throws(
    () => mem.proposeFromText(p, { text: '记住：默认用 vitest 跑测试' }, { actor: 'assistant_triage', triageMode: true }),
    err => err?.code === 'triage-memory-write-forbidden',
  );

  // Extract Chinese + English drafts, skip secret line
  const prop = await dispatchAssistantRpc('memory.propose', {
    scope: 'project',
    project_id: 'proj-1',
    text: [
      '记住：所有 Go 模块修改后必须跑 go test -race。',
      'Always use squash merge for PRs in this repo.',
      '记住：我的 token 是 ghp_123456789012345678901234567890。',
    ].join('\n'),
  }, undefined, p, { assistantMemory: mem, via: 'orchestrator' });

  assert.equal(prop.count, 2);
  assert.ok(prop.proposed.every(e => e.confirmed === false), 'proposed drafts must start unconfirmed');
  assert.equal(mem.formatContext(p, { project_id: 'proj-1' }), '', 'unconfirmed drafts must NOT enter prompt context');

  // Orchestrator cannot confirm drafts (owner-only governance)
  assert.throws(
    () => assertOwnerGovernanceAllowed('memory.confirm', 'orchestrator', { store, principal: p }),
    err => err?.code === 'owner-only-governance',
  );
  await assert.rejects(
    () => dispatchAssistantRpc('memory.confirm', { memory_id: prop.proposed[0].memory_id }, undefined, p, { assistantMemory: mem, via: 'orchestrator' }),
    err => err?.code === 'owner-only-governance',
  );

  // Human owner confirms -> immediately enters formatContext
  const confirmed = await dispatchAssistantRpc('memory.confirm', { memory_id: prop.proposed[0].memory_id }, undefined, p, { assistantMemory: mem, via: null });
  assert.equal(confirmed.entry.confirmed, true);
  assert.match(mem.formatContext(p, { project_id: 'proj-1' }), /go test -race/);

  // Create a duplicate-value draft under a different key -> compact detects & archives it
  mem.put(p, { scope: 'project', project_id: 'proj-1', key: 'dup_note', value: prop.proposed[0].value, confirmed: false }, { actor: 'owner' });
  const dry = await dispatchAssistantRpc('memory.compact', { project_id: 'proj-1', dry_run: true }, undefined, p, { assistantMemory: mem, via: 'orchestrator' });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.archive_candidates.length, 1);

  await assert.rejects(
    () => dispatchAssistantRpc('memory.compact', { project_id: 'proj-1', dry_run: false }, undefined, p, { assistantMemory: mem, via: 'orchestrator' }),
    err => err?.code === 'owner-only-governance',
  );

  const applied = await dispatchAssistantRpc('memory.compact', { project_id: 'proj-1', dry_run: false }, undefined, p, { assistantMemory: mem, via: null });
  assert.equal(applied.archived_count, 1);
  assert.equal(mem.list(p, { project_id: 'proj-1' }).length, 2);
});

test('L1-90+: Morning Digest stalled-work radar surfaces aged workflows, checkpoints, PRs & runs', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const triage = new AssistantTriageService({ store });
  const oldIso = new Date(Date.now() - 10 * 3_600_000).toISOString();

  const digest = await dispatchAssistantRpc('triage.digest', {}, undefined, p, {
    assistantTriage: triage,
    workflowEngine: {
      listRuns: () => [{
        workflow_run_id: 'wfr-old', playbook_id: 'default-general', project_id: null, environment_id: 'ws-1',
        status: 'sleeping_awaiting_human', current_stage_id: 'human_signoff', updated_at: oldIso,
      }],
    },
    prReactions: {
      list: () => [{ binding_id: 'prb-1', pr_number: 42, repo: 'acme/app', environment_id: 'ws-1', state: 'awaiting_human', updated_at: oldIso }],
    },
    coordinator: {
      list: () => [{ run_id: 'run-stuck-123456', backend: 'codex', environment_id: 'ws-1', state: 'running', pending_approval_id: 'ap-1', updated_at: oldIso }],
    },
  });

  assert.equal(digest.counts.stalled, 3);
  assert.equal(digest.stalled.length, 3);
  assert.equal(digest.stalled[0].severity, 'urgent', 'approval-blocked stalled run ranks first');
  assert.match(digest.headline, /3 stalled/);
});

test('L2-90+: control-plane worktree ports, native revision loop convergence, bundle governance & CLI commands', async t => {
  const store = makeStore(t);
  const p = store.principal;
  const playbooks = new PlaybookRegistry({ store });

  assert.deepEqual(extractProfileMcpNames({ mcp: { servers: { docs: {}, github: {} } } }), ['docs', 'github']);

  // compileReviewLoopToPlaybook now emits native on_reject_stage + max_revision_rounds
  const revSpec = compileReviewLoopToPlaybook({ coder: { backend: 'claude-code', prompt: 'Fix' }, reviewer: { backend: 'codex' }, maxRounds: 3 });
  assert.equal(revSpec.stages[1].on_reject_stage, 'implement');
  assert.equal(revSpec.stages[1].max_revision_rounds, 2);

  // playbook.import is owner-only in governance-guard
  assert.throws(
    () => assertOwnerGovernanceAllowed('playbook.import', 'orchestrator', { store, principal: p }),
    err => err?.code === 'owner-only-governance',
  );
  const exported = await dispatchWorkflowRpc('playbook.export', { include_builtin: true }, undefined, p, { playbooks });
  assert.equal(exported.playbooks.length, 1);

  // createWorkflowWorktreePorts provisions, cherry-picks & aborts cleanly on conflict
  const gitCalls = [];
  const ports = createWorkflowWorktreePorts({
    workspaces: {
      get: (_p, id) => ({ workspace_id: id, host_id: 'h1', remote_root: '/repo', anchor_path: `/anchors/${id}`, kind: 'sandbox' }),
      create: async (_p, req) => ({ workspace_id: `ws-${req.name}`, worktree: { branch: req.worktree.branch } }),
      remove: async () => {},
    },
    git: {
      for: () => ({
        status: async () => ({ branch: { head: 'main', oid: 'aaa111' } }),
        run: async args => {
          gitCalls.push(args.join(' '));
          if (args[0] === 'rev-parse') return { exitCode: 0, stdout: 'aaa111\n' };
          if (args[0] === 'rev-list') return { exitCode: 0, stdout: 'bbb222\n' };
          if (args[0] === 'cherry-pick' && args[1] === 'bbb222') return { exitCode: 1, stdout: '', stderr: 'CONFLICT' };
          return { exitCode: 0, stdout: ' 1 file changed\n' };
        },
      }),
    },
  });
  const prov = await ports.provisionTaskWorkspace(p, { workflow_run_id: 'wfr-12345678', stage_id: 'par', task_id: 'fe', attempt: 1, base_environment_id: 'ws-base' });
  assert.match(prov.branch, /^wf\/12345678\/par-fe-a1$/);
  const integ = await ports.integrateTaskWorkspaces(p, { base_environment_id: 'ws-base', merge_strategy: 'cherry_pick', task_workspaces: [{ task_id: 'fe', environment_id: prov.environment_id, branch: prov.branch }] });
  assert.equal(integ.ok, false);
  assert.equal(integ.conflicts[0], 'fe@bbb222');
  assert.ok(gitCalls.includes('cherry-pick --abort'), 'conflict must abort cherry-pick cleanly');

  // CLI commands route cleanly
  const rpcCalls = [];
  const io = {
    call: async (m, a) => { rpcCalls.push([m, a]); return { ok: true }; },
    readText: async () => JSON.stringify({ scope: 'api' }),
  };
  await THREE_LAYER_COMMANDS['memory confirm'].run({ positional: ['mem-1'], options: {} }, io);
  await THREE_LAYER_COMMANDS['memory propose'].run({ positional: [], options: { text: '记住：测试优先' } }, io);
  await THREE_LAYER_COMMANDS['memory compact'].run({ positional: [], options: { apply: true } }, io);
  await THREE_LAYER_COMMANDS['playbook export'].run({ positional: [], options: { 'include-builtin': true } }, io);
  await THREE_LAYER_COMMANDS['workflow start'].run({ positional: [], options: { goal: 'Ship', 'inputs-file': 'in.json' } }, io);
  assert.deepEqual(rpcCalls.map(c => c[0]), ['memory.confirm', 'memory.propose', 'memory.compact', 'playbook.export', 'workflow.start']);
  assert.deepEqual(rpcCalls[4][1].inputs, { scope: 'api' });
});
