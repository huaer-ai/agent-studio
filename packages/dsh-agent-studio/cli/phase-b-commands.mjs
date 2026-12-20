// CLI subcommands for Phase B (M4 PR, M5 Preview, M6 Autopilot & Verifier) and Phase C (M7 Mobile/IM Notify).
import { UsageError } from './args.mjs';

const exact = (args, count, usage) => {
  if (args.positional.length !== count) throw new UsageError(`usage: agent-studio ${usage}`);
};
const destructive = (args, what) => {
  if (args.options.yes !== true) throw new UsageError(`${what} cannot be undone: repeat the command with --yes`);
};
const present = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function parsePosInt(raw, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) throw new UsageError(`${flag} must be a non-negative integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${flag} must be a safe integer`);
  return n;
}

async function readJsonFile(io, file, what) {
  let text;
  try { text = await io.readText(file); }
  catch (error) { throw new UsageError(`cannot read ${file}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { throw new UsageError(`${what} is not valid JSON: ${error.message}`); }
}

export const PHASE_B_COMMANDS = {
  // M4 · PR / CI / Review Reactions
  'pr list': {
    usage: 'pr list [--workspace WORKSPACE_ID] [--include-closed]',
    spec: { values: ['workspace'], flags: ['include-closed'] },
    run: (args, io) => {
      exact(args, 0, 'pr list [--workspace WORKSPACE_ID] [--include-closed]');
      return io.call('pr.list', present({
        workspace_id: args.options.workspace,
        include_closed: args.options['include-closed'] === true ? true : undefined,
      }));
    },
  },
  'pr get': {
    usage: 'pr get BINDING_ID',
    run: (args, io) => { exact(args, 1, 'pr get BINDING_ID'); return io.call('pr.get', { binding_id: args.positional[0] }); },
  },
  'pr bind': {
    usage: 'pr bind --workspace WORKSPACE_ID [--provider github|gitlab] [--host HOST] [--repo OWNER/REPO] [--pr NUMBER] [--url URL] [--branch BRANCH] [--policy-file FILE|-]',
    spec: { values: ['workspace', 'provider', 'host', 'repo', 'pr', 'url', 'branch', 'policy-file'] },
    run: async (args, io) => {
      exact(args, 0, PHASE_B_COMMANDS['pr bind'].usage);
      const o = args.options;
      if (!o.workspace) throw new UsageError('--workspace is required');
      const policy = o['policy-file'] ? await readJsonFile(io, o['policy-file'], 'the PR policy') : undefined;
      return io.call('pr.bind', present({
        workspace_id: o.workspace, provider: o.provider, host: o.host, repo: o.repo,
        pr_number: parsePosInt(o.pr, '--pr'), pr_url: o.url, branch: o.branch, policy,
      }));
    },
  },
  'pr events': {
    usage: 'pr events BINDING_ID [--limit N]',
    spec: { values: ['limit'] },
    run: (args, io) => {
      exact(args, 1, 'pr events BINDING_ID [--limit N]');
      return io.call('pr.events', present({ binding_id: args.positional[0], limit: parsePosInt(args.options.limit, '--limit') }));
    },
  },
  'pr pause': {
    usage: 'pr pause BINDING_ID',
    run: (args, io) => { exact(args, 1, 'pr pause BINDING_ID'); return io.call('pr.pause', { binding_id: args.positional[0] }); },
  },
  'pr resume': {
    usage: 'pr resume BINDING_ID',
    run: (args, io) => { exact(args, 1, 'pr resume BINDING_ID'); return io.call('pr.resume', { binding_id: args.positional[0] }); },
  },
  'pr sync': {
    usage: 'pr sync BINDING_ID',
    run: (args, io) => { exact(args, 1, 'pr sync BINDING_ID'); return io.call('pr.sync_now', { binding_id: args.positional[0] }); },
  },
  'pr trigger-fix': {
    usage: 'pr trigger-fix BINDING_ID',
    run: (args, io) => { exact(args, 1, 'pr trigger-fix BINDING_ID'); return io.call('pr.trigger_fix', { binding_id: args.positional[0] }); },
  },
  'pr reset-budget': {
    usage: 'pr reset-budget BINDING_ID [--max-rounds N]',
    spec: { values: ['max-rounds'] },
    run: (args, io) => {
      exact(args, 1, 'pr reset-budget BINDING_ID [--max-rounds N]');
      return io.call('pr.reset_budget', present({
        binding_id: args.positional[0],
        max_auto_rounds: parsePosInt(args.options['max-rounds'], '--max-rounds'),
      }));
    },
  },
  'pr unbind': {
    usage: 'pr unbind BINDING_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'pr unbind BINDING_ID --yes');
      destructive(args, 'Unbinding a PR reaction');
      return io.call('pr.unbind', { binding_id: args.positional[0] });
    },
  },

  // M5 · Zero-Hole Sandbox Port Preview
  'preview list': {
    usage: 'preview list [--workspace WORKSPACE_ID]',
    spec: { values: ['workspace'] },
    run: (args, io) => {
      exact(args, 0, 'preview list [--workspace WORKSPACE_ID]');
      return io.call('preview.list', present({ workspace_id: args.options.workspace }));
    },
  },
  'preview open': {
    usage: 'preview open --workspace WORKSPACE_ID --port PORT [--ttl MINUTES]',
    spec: { values: ['workspace', 'port', 'ttl'] },
    run: (args, io) => {
      exact(args, 0, 'preview open --workspace WORKSPACE_ID --port PORT [--ttl MINUTES]');
      const o = args.options;
      if (!o.workspace || !o.port) throw new UsageError('--workspace and --port are required');
      return io.call('preview.open', present({
        workspace_id: o.workspace,
        port: parsePosInt(o.port, '--port'),
        ttl_minutes: parsePosInt(o.ttl, '--ttl'),
      }));
    },
  },
  'preview extend': {
    usage: 'preview extend PREVIEW_ID [--ttl MINUTES]',
    spec: { values: ['ttl'] },
    run: (args, io) => {
      exact(args, 1, 'preview extend PREVIEW_ID [--ttl MINUTES]');
      return io.call('preview.extend', present({
        preview_id: args.positional[0],
        ttl_minutes: parsePosInt(args.options.ttl, '--ttl'),
      }));
    },
  },
  'preview close': {
    usage: 'preview close PREVIEW_ID',
    run: (args, io) => { exact(args, 1, 'preview close PREVIEW_ID'); return io.call('preview.close', { preview_id: args.positional[0] }); },
  },

  // M6 · Autopilot & Mechanical :ro Verifier
  'autopilot list': {
    usage: 'autopilot list',
    run: (args, io) => { exact(args, 0, 'autopilot list'); return io.call('autopilot.list', {}); },
  },
  'autopilot get': {
    usage: 'autopilot get RULE_ID',
    run: (args, io) => { exact(args, 1, 'autopilot get RULE_ID'); return io.call('autopilot.get', { rule_id: args.positional[0] }); },
  },
  'autopilot create': {
    usage: 'autopilot create --file FILE|-',
    spec: { values: ['file'] },
    run: async (args, io) => {
      exact(args, 0, 'autopilot create --file FILE|-');
      if (!args.options.file) throw new UsageError('--file is required');
      const doc = await readJsonFile(io, args.options.file, 'the autopilot rule');
      return io.call('autopilot.create', doc);
    },
  },
  'autopilot update': {
    usage: 'autopilot update RULE_ID --file FILE|-',
    spec: { values: ['file'] },
    run: async (args, io) => {
      exact(args, 1, 'autopilot update RULE_ID --file FILE|-');
      if (!args.options.file) throw new UsageError('--file is required');
      const doc = await readJsonFile(io, args.options.file, 'the autopilot rule');
      return io.call('autopilot.update', { ...doc, rule_id: args.positional[0] });
    },
  },
  'autopilot pause': {
    usage: 'autopilot pause RULE_ID',
    run: (args, io) => { exact(args, 1, 'autopilot pause RULE_ID'); return io.call('autopilot.pause', { rule_id: args.positional[0] }); },
  },
  'autopilot resume': {
    usage: 'autopilot resume RULE_ID',
    run: (args, io) => { exact(args, 1, 'autopilot resume RULE_ID'); return io.call('autopilot.resume', { rule_id: args.positional[0] }); },
  },
  'autopilot remove': {
    usage: 'autopilot remove RULE_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'autopilot remove RULE_ID --yes');
      destructive(args, 'Removing an autopilot rule');
      return io.call('autopilot.remove', { rule_id: args.positional[0] });
    },
  },
  'autopilot trigger': {
    usage: 'autopilot trigger (--rule RULE_ID | --run AP_RUN_ID) [--context TEXT]',
    spec: { values: ['rule', 'run', 'context'] },
    run: (args, io) => {
      exact(args, 0, 'autopilot trigger (--rule RULE_ID | --run AP_RUN_ID) [--context TEXT]');
      const o = args.options;
      if ((!o.rule && !o.run) || (o.rule && o.run)) throw new UsageError('specify exactly one of --rule or --run');
      return io.call('autopilot.trigger', present({ rule_id: o.rule, ap_run_id: o.run, context: o.context }));
    },
  },
  'autopilot runs': {
    usage: 'autopilot runs [--rule RULE_ID] [--limit N]',
    spec: { values: ['rule', 'limit'] },
    run: (args, io) => {
      exact(args, 0, 'autopilot runs [--rule RULE_ID] [--limit N]');
      return io.call('autopilot.runs', present({
        rule_id: args.options.rule,
        limit: parsePosInt(args.options.limit, '--limit'),
      }));
    },
  },
  'autopilot cancel-run': {
    usage: 'autopilot cancel-run AP_RUN_ID',
    run: (args, io) => { exact(args, 1, 'autopilot cancel-run AP_RUN_ID'); return io.call('autopilot.cancel_run', { ap_run_id: args.positional[0] }); },
  },
  'verifier run': {
    usage: 'verifier run --workspace WORKSPACE_ID [--backend BACKEND] [--model MODEL] [--prompt TEXT] [--image IMAGE] [--timeout SEC] [--on-timeout deny|interrupt]',
    spec: { values: ['workspace', 'backend', 'model', 'prompt', 'image', 'timeout', 'on-timeout'] },
    run: (args, io) => {
      exact(args, 0, PHASE_B_COMMANDS['verifier run'].usage);
      const o = args.options;
      if (!o.workspace) throw new UsageError('--workspace is required');
      return io.call('verifier.run', present({
        workspace_id: o.workspace, backend: o.backend, model: o.model, prompt: o.prompt, image: o.image,
        approval_timeout_sec: parsePosInt(o.timeout, '--timeout'), approval_on_timeout: o['on-timeout'],
      }));
    },
  },

  // M7 · Mobile Approval WebPush & IM Channels
  'notify vapid': {
    usage: 'notify vapid',
    run: (args, io) => { exact(args, 0, 'notify vapid'); return io.call('notify.vapid_public_key', {}); },
  },
  'notify push-list': {
    usage: 'notify push-list',
    run: (args, io) => { exact(args, 0, 'notify push-list'); return io.call('notify.push.list', {}); },
  },
  'notify push-test': {
    usage: 'notify push-test SUB_ID',
    run: (args, io) => { exact(args, 1, 'notify push-test SUB_ID'); return io.call('notify.push.test', { sub_id: args.positional[0] }); },
  },
  'notify push-remove': {
    usage: 'notify push-remove SUB_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'notify push-remove SUB_ID --yes');
      destructive(args, 'Revoking a WebPush subscription');
      return io.call('notify.push.unsubscribe', { sub_id: args.positional[0] });
    },
  },
  'notify channel-list': {
    usage: 'notify channel-list',
    run: (args, io) => { exact(args, 0, 'notify channel-list'); return io.call('notify.channel.list', {}); },
  },
  'notify channel-create': {
    usage: 'notify channel-create --file FILE|-',
    spec: { values: ['file'] },
    run: async (args, io) => {
      exact(args, 0, 'notify channel-create --file FILE|-');
      if (!args.options.file) throw new UsageError('--file is required');
      return io.call('notify.channel.create', await readJsonFile(io, args.options.file, 'the notification channel'));
    },
  },
  'notify channel-update': {
    usage: 'notify channel-update CHANNEL_ID --file FILE|-',
    spec: { values: ['file'] },
    run: async (args, io) => {
      exact(args, 1, 'notify channel-update CHANNEL_ID --file FILE|-');
      if (!args.options.file) throw new UsageError('--file is required');
      const doc = await readJsonFile(io, args.options.file, 'the notification channel');
      return io.call('notify.channel.update', { ...doc, channel_id: args.positional[0] });
    },
  },
  'notify channel-test': {
    usage: 'notify channel-test CHANNEL_ID',
    run: (args, io) => { exact(args, 1, 'notify channel-test CHANNEL_ID'); return io.call('notify.channel.test', { channel_id: args.positional[0] }); },
  },
  'notify channel-pause': {
    usage: 'notify channel-pause CHANNEL_ID',
    run: (args, io) => { exact(args, 1, 'notify channel-pause CHANNEL_ID'); return io.call('notify.channel.pause', { channel_id: args.positional[0] }); },
  },
  'notify channel-resume': {
    usage: 'notify channel-resume CHANNEL_ID',
    run: (args, io) => { exact(args, 1, 'notify channel-resume CHANNEL_ID'); return io.call('notify.channel.resume', { channel_id: args.positional[0] }); },
  },
  'notify channel-remove': {
    usage: 'notify channel-remove CHANNEL_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'notify channel-remove CHANNEL_ID --yes');
      destructive(args, 'Removing a notification channel');
      return io.call('notify.channel.remove', { channel_id: args.positional[0] });
    },
  },

  // v0.7 · M8 Declarative ACP/CLI Harnesses
  'harness presets': {
    usage: 'harness presets',
    run: (args, io) => { exact(args, 0, 'harness presets'); return io.call('harness.presets', {}); },
  },
  'harness list': {
    usage: 'harness list [--host HOST_ID] [--profile PROFILE_ID]',
    spec: { values: ['host', 'profile'] },
    run: (args, io) => {
      exact(args, 0, 'harness list [--host HOST_ID] [--profile PROFILE_ID]');
      return io.call('harness.list', present({ host_id: args.options.host, profile_id: args.options.profile }));
    },
  },

  // v0.7 · D6-B Persistent Run History, Replay, Diff & Safe Batch Worktree Prune
  'agent history': {
    usage: 'agent history [--workspace WORKSPACE_ID] [--session SESSION_ID] [--parent-session SESSION_ID] [--state STATE] [--tree] [--unread] [--limit N]',
    spec: { values: ['workspace', 'session', 'parent-session', 'state', 'limit'], flags: ['tree', 'unread'] },
    run: (args, io) => {
      exact(args, 0, PHASE_B_COMMANDS['agent history'].usage);
      const o = args.options;
      return io.call('agent.history', present({
        environment_id: o.workspace,
        session_id: o.session,
        parent_session_id: o['parent-session'],
        state: o.state,
        tree: o.tree === true ? true : undefined,
        include_read: o.unread === true ? false : undefined,
        limit: parsePosInt(o.limit, '--limit'),
      }));
    },
  },
  'agent replay': {
    usage: 'agent replay RUN_ID [--after-seq N] [--limit N]',
    spec: { values: ['after-seq', 'limit'] },
    run: (args, io) => {
      exact(args, 1, 'agent replay RUN_ID [--after-seq N] [--limit N]');
      return io.call('agent.replay', present({
        run_id: args.positional[0],
        after_seq: parsePosInt(args.options['after-seq'], '--after-seq'),
        limit: parsePosInt(args.options.limit, '--limit'),
      }));
    },
  },
  'agent diff': {
    usage: 'agent diff (--run RUN_ID | --workspace WORKSPACE_ID) [--refresh]',
    spec: { values: ['run', 'workspace'], flags: ['refresh'] },
    run: (args, io) => {
      exact(args, 0, 'agent diff (--run RUN_ID | --workspace WORKSPACE_ID) [--refresh]');
      const o = args.options;
      if (!o.run && !o.workspace) throw new UsageError('specify --run RUN_ID or --workspace WORKSPACE_ID');
      return io.call('agent.diff', present({
        run_id: o.run, workspace_id: o.workspace, refresh: o.refresh === true ? true : undefined,
      }));
    },
  },
  'agent usage': {
    usage: 'agent usage [--run RUN_ID] [--workspace WORKSPACE_ID] [--host HOST_ID] [--limit N]',
    spec: { values: ['run', 'workspace', 'host', 'limit'] },
    run: (args, io) => {
      exact(args, 0, 'agent usage [--run RUN_ID] [--workspace WORKSPACE_ID] [--host HOST_ID] [--limit N]');
      const o = args.options;
      return io.call('agent.usage', present({
        run_id: o.run, environment_id: o.workspace, host_id: o.host, limit: parsePosInt(o.limit, '--limit'),
      }));
    },
  },
  'worktree prune': {
    usage: 'worktree prune [--host HOST_ID] [--dry-run] [--force] [--yes]',
    spec: { values: ['host'], flags: ['dry-run', 'force', 'yes'] },
    run: (args, io) => {
      exact(args, 0, 'worktree prune [--host HOST_ID] [--dry-run] [--force] [--yes]');
      const o = args.options;
      if (o['dry-run'] !== true) destructive(args, 'Batch removing managed worktrees');
      return io.call('workspace.worktree.batch_remove', present({
        host_id: o.host,
        dry_run: o['dry-run'] === true ? true : undefined,
        force: o.force === true ? true : undefined,
      }));
    },
  },
  'super-agent status': {
    usage: 'super-agent status',
    run: (args, io) => { exact(args, 0, 'super-agent status'); return io.call('super_agent.status', {}); },
  },
};
