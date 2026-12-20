// Unit tests for Phase B (M4 PR, M5 Preview, M6 Autopilot/Verifier) and Phase C (M7 Notify) CLI commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageError } from './args.mjs';
import { COMMANDS, USAGE, execute } from './commands.mjs';
import { formatResult } from './output.mjs';
import { resolveTargets } from './targets.mjs';

function fakeIo(files = {}) {
  const calls = [];
  return {
    calls,
    async call(method, payload) { calls.push([method, payload]); return { ok: method }; },
    async readText(path) { if (path in files) return files[path]; throw new Error('ENOENT'); },
  };
}

test('M4-M7 CLI commands translate cleanly to owner RPC payloads and appear in USAGE', async () => {
  const ruleJson = JSON.stringify({ name: 'nightly', trigger_kind: 'cron', schedule_expr: '*/15 * * * *' });
  const chJson = JSON.stringify({ name: 'owner-feishu', kind: 'feishu', callback_mode: 'pwa_link_only' });
  const policyJson = JSON.stringify({ max_auto_rounds: 3 });
  const files = { 'rule.json': ruleJson, 'ch.json': chJson, 'pol.json': policyJson, '-': ruleJson };

  const cases = [
    ['pr list --workspace w1 --include-closed', ['pr.list', { workspace_id: 'w1', include_closed: true }]],
    ['pr get pr-1', ['pr.get', { binding_id: 'pr-1' }]],
    ['pr bind --workspace w1 --provider gitlab --repo org/sub/app --pr 12 --policy-file pol.json',
      ['pr.bind', { workspace_id: 'w1', provider: 'gitlab', repo: 'org/sub/app', pr_number: 12, policy: { max_auto_rounds: 3 } }]],
    ['pr events pr-1 --limit 20', ['pr.events', { binding_id: 'pr-1', limit: 20 }]],
    ['pr pause pr-1', ['pr.pause', { binding_id: 'pr-1' }]],
    ['pr resume pr-1', ['pr.resume', { binding_id: 'pr-1' }]],
    ['pr sync pr-1', ['pr.sync_now', { binding_id: 'pr-1' }]],
    ['pr trigger-fix pr-1', ['pr.trigger_fix', { binding_id: 'pr-1' }]],
    ['pr reset-budget pr-1 --max-rounds 5', ['pr.reset_budget', { binding_id: 'pr-1', max_auto_rounds: 5 }]],
    ['pr unbind pr-1 --yes', ['pr.unbind', { binding_id: 'pr-1' }]],
    ['preview list --workspace w1', ['preview.list', { workspace_id: 'w1' }]],
    ['preview open --workspace w1 --port 3000 --ttl 30', ['preview.open', { workspace_id: 'w1', port: 3000, ttl_minutes: 30 }]],
    ['preview extend pv-1 --ttl 60', ['preview.extend', { preview_id: 'pv-1', ttl_minutes: 60 }]],
    ['preview close pv-1', ['preview.close', { preview_id: 'pv-1' }]],
    ['autopilot list', ['autopilot.list', {}]],
    ['autopilot get apr-1', ['autopilot.get', { rule_id: 'apr-1' }]],
    ['autopilot create --file rule.json', ['autopilot.create', { name: 'nightly', trigger_kind: 'cron', schedule_expr: '*/15 * * * *' }]],
    ['autopilot update apr-1 --file -', ['autopilot.update', { rule_id: 'apr-1', name: 'nightly', trigger_kind: 'cron', schedule_expr: '*/15 * * * *' }]],
    ['autopilot pause apr-1', ['autopilot.pause', { rule_id: 'apr-1' }]],
    ['autopilot resume apr-1', ['autopilot.resume', { rule_id: 'apr-1' }]],
    ['autopilot remove apr-1 --yes', ['autopilot.remove', { rule_id: 'apr-1' }]],
    ['autopilot trigger --rule apr-1 --context manual-check', ['autopilot.trigger', { rule_id: 'apr-1', context: 'manual-check' }]],
    ['autopilot trigger --run aprun-1', ['autopilot.trigger', { ap_run_id: 'aprun-1' }]],
    ['autopilot runs --rule apr-1 --limit 10', ['autopilot.runs', { rule_id: 'apr-1', limit: 10 }]],
    ['autopilot cancel-run aprun-1', ['autopilot.cancel_run', { ap_run_id: 'aprun-1' }]],
    ['verifier run --workspace w1 --backend codex --timeout 180 --on-timeout deny',
      ['verifier.run', { workspace_id: 'w1', backend: 'codex', approval_timeout_sec: 180, approval_on_timeout: 'deny' }]],
    ['notify vapid', ['notify.vapid_public_key', {}]],
    ['notify push-list', ['notify.push.list', {}]],
    ['notify push-test sub-1', ['notify.push.test', { sub_id: 'sub-1' }]],
    ['notify push-remove sub-1 --yes', ['notify.push.unsubscribe', { sub_id: 'sub-1' }]],
    ['notify channel-list', ['notify.channel.list', {}]],
    ['notify channel-create --file ch.json', ['notify.channel.create', { name: 'owner-feishu', kind: 'feishu', callback_mode: 'pwa_link_only' }]],
    ['notify channel-update ch-1 --file ch.json', ['notify.channel.update', { channel_id: 'ch-1', name: 'owner-feishu', kind: 'feishu', callback_mode: 'pwa_link_only' }]],
    ['notify channel-test ch-1', ['notify.channel.test', { channel_id: 'ch-1' }]],
    ['notify channel-pause ch-1', ['notify.channel.pause', { channel_id: 'ch-1' }]],
    ['notify channel-resume ch-1', ['notify.channel.resume', { channel_id: 'ch-1' }]],
    ['notify channel-remove ch-1 --yes', ['notify.channel.remove', { channel_id: 'ch-1' }]],
    ['harness presets', ['harness.presets', {}]],
    ['harness list --host h1', ['harness.list', { host_id: 'h1' }]],
    ['agent history --workspace w1 --tree --unread --limit 25', ['agent.history', { environment_id: 'w1', tree: true, include_read: false, limit: 25 }]],
    ['agent replay run-1 --after-seq 5 --limit 50', ['agent.replay', { run_id: 'run-1', after_seq: 5, limit: 50 }]],
    ['agent diff --run run-1 --refresh', ['agent.diff', { run_id: 'run-1', refresh: true }]],
    ['agent usage --host h1 --limit 50', ['agent.usage', { host_id: 'h1', limit: 50 }]],
    ['worktree prune --host h1 --dry-run', ['workspace.worktree.batch_remove', { host_id: 'h1', dry_run: true }]],
    ['worktree prune --yes', ['workspace.worktree.batch_remove', {}]],
    ['super-agent status', ['super_agent.status', {}]],
  ];

  for (const [line, expected] of cases) {
    const io = fakeIo(files);
    await execute(line.split(' '), io);
    assert.deepEqual(io.calls, [expected], line);
  }
  for (const command of Object.values(COMMANDS)) assert.ok(USAGE.includes(command.usage), command.usage);
});

test('M4-M7 CLI refuses destructive commands without --yes and bad arguments before calling RPC', async () => {
  const bad = [
    'pr unbind pr-1',
    'autopilot remove apr-1',
    'notify push-remove sub-1',
    'notify channel-remove ch-1',
    'pr bind',
    'preview open --workspace w1',
    'preview open --workspace w1 --port abc',
    'autopilot trigger',
    'autopilot trigger --rule apr-1 --run aprun-1',
    'verifier run',
    'autopilot create',
    'notify channel-create',
    'worktree prune',
    'agent diff',
  ];
  for (const line of bad) {
    const io = fakeIo();
    await assert.rejects(execute(line.split(' '), io), err => err instanceof UsageError, line);
    assert.deepEqual(io.calls, [], line);
  }
});

test('output.mjs renders table summaries for M4-M7 list commands and targets.mjs resolves target_env_id', async () => {
  assert.match(formatResult(['pr', 'list'], [{ provider: 'github', repo: 'o/r', pr_number: 7, state: 'watching', auto_rounds_used: 1, max_auto_rounds: 3, binding_id: 'pr-1' }], 'table'), /o\/r.*watching.*1\/3/);
  assert.match(formatResult(['preview', 'list'], [{ target_port: 3000, mode: 'csp_sandbox', state: 'active', url: 'https://x/p', preview_id: 'pv-1' }], 'table'), /3000.*csp_sandbox.*active/);
  assert.match(formatResult(['autopilot', 'list'], [{ name: 'nightly', trigger_kind: 'cron', schedule_expr: '*/15 * * * *', template_kind: 'coder_verifier', state: 'enabled', consecutive_failures: 0, rule_id: 'apr-1' }], 'table'), /nightly.*cron.*enabled/);
  assert.match(formatResult(['autopilot', 'runs'], [{ state: 'completed', verdict: 'pass', trigger_kind: 'cron', trigger_key: 'cron:1', rule_id: 'apr-1', ap_run_id: 'aprun-1' }], 'table'), /completed.*pass/);
  assert.match(formatResult(['notify', 'push-list'], [{ label: 'Phone', state: 'active', endpoint: 'https://push.example/1', sub_id: 'sub-1' }], 'table'), /Phone.*active/);
  assert.match(formatResult(['notify', 'channel-list'], [{ name: 'ops', kind: 'feishu', callback_mode: 'interactive_callback', state: 'enabled', channel_id: 'ch-1' }], 'table'), /ops.*feishu.*interactive_callback/);

  const seen = [];
  const wrapped = resolveTargets(async (method, payload) => {
    seen.push([method, payload]);
    if (method === 'workspace.list') return [{ workspace_id: 'ws-11111111-1111-1111-1111-111111111111', name: 'api', host_id: 'host-1', remote_root: '/srv/api' }];
    return { ok: true };
  });
  await wrapped('autopilot.create', { name: 'r', target_env_id: 'api' });
  assert.equal(seen[1][1].target_env_id, 'ws-11111111-1111-1111-1111-111111111111');
});
