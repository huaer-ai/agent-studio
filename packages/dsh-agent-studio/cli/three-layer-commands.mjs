// CLI subcommands for the 3-Business-Layer Architecture (Q13-Q17):
// Layer 3 Projects & Full-Stack BudgetLedger, Layer 1 Assistant (Memory/Triage/Checkpoints),
// and Layer 2 Declarative Playbooks & Detached Async Workflows.
import { UsageError } from './args.mjs';
import { ASSISTANT_TASK_COMMANDS } from './assistant-task-commands.mjs';

const exact = (args, count, usage) => {
  if (args.positional.length !== count) throw new UsageError(`usage: agent-studio ${usage}`);
};
const destructive = (args, what) => {
  if (args.options.yes !== true) throw new UsageError(`${what} cannot be undone: repeat the command with --yes`);
};
const present = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function parsePosInt(raw, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) throw new UsageError(`${flag} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`${flag} must be a positive integer`);
  return n;
}

function parseNonNegNum(raw, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') throw new UsageError(`${flag} must be a non-negative number`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a non-negative number`);
  return n;
}

async function readJsonDoc(io, file, what) {
  let text;
  try { text = await io.readText(file); }
  catch (error) { throw new UsageError(`cannot read ${file}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { throw new UsageError(`${what} is not valid JSON: ${error.message}`); }
}

function buildProjectBudget(o) {
  if (o['enforce-hard'] === true && o['no-enforce-hard'] === true) {
    throw new UsageError('cannot specify both --enforce-hard and --no-enforce-hard');
  }
  const b = present({
    daily_usd: parseNonNegNum(o['daily-usd'], '--daily-usd'),
    monthly_usd: parseNonNegNum(o['monthly-usd'], '--monthly-usd'),
    hard_daily_usd: parseNonNegNum(o['hard-daily-usd'], '--hard-daily-usd'),
    hard_monthly_usd: parseNonNegNum(o['hard-monthly-usd'], '--hard-monthly-usd'),
    enforce_hard_limit: o['enforce-hard'] === true ? true : (o['no-enforce-hard'] === true ? false : undefined),
  });
  return Object.keys(b).length > 0 ? b : undefined;
}

export const THREE_LAYER_COMMANDS = {
  // Layer 3 · Projects & Full-Stack BudgetLedger
  'project list': {
    usage: 'project list [--include-archived]',
    spec: { flags: ['include-archived'] },
    run: (args, io) => {
      exact(args, 0, 'project list [--include-archived]');
      return io.call('project.list', present({ include_archived: args.options['include-archived'] === true ? true : undefined }));
    },
  },
  'project get': {
    usage: 'project get PROJECT_ID',
    run: (args, io) => { exact(args, 1, 'project get PROJECT_ID'); return io.call('project.get', { project_id: args.positional[0] }); },
  },
  'project create': {
    usage: 'project create --name NAME [--desc TEXT] [--tag TAG]... [--playbook ID]... [--daily-usd N] [--monthly-usd N] [--hard-daily-usd N] [--hard-monthly-usd N] [--enforce-hard]',
    spec: {
      values: ['name', 'desc', 'daily-usd', 'monthly-usd', 'hard-daily-usd', 'hard-monthly-usd'],
      lists: ['tag', 'playbook', 'workspace'],
      flags: ['enforce-hard'],
    },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['project create'].usage);
      const o = args.options;
      if (!o.name) throw new UsageError('--name is required');
      return io.call('project.create', present({
        name: o.name, description: o.desc,
        allowed_host_tags: o.tag, allowed_playbooks: o.playbook, workspace_ids: o.workspace,
        budget: buildProjectBudget(o),
      }));
    },
  },
  'project update': {
    usage: 'project update PROJECT_ID [--name NAME] [--desc TEXT] [--tag TAG]... [--playbook ID]... [--daily-usd N] [--monthly-usd N] [--hard-daily-usd N] [--hard-monthly-usd N] [--enforce-hard|--no-enforce-hard]',
    spec: {
      values: ['name', 'desc', 'daily-usd', 'monthly-usd', 'hard-daily-usd', 'hard-monthly-usd'],
      lists: ['tag', 'playbook'],
      flags: ['enforce-hard', 'no-enforce-hard'],
    },
    run: (args, io) => {
      exact(args, 1, THREE_LAYER_COMMANDS['project update'].usage);
      const o = args.options;
      return io.call('project.update', present({
        project_id: args.positional[0], name: o.name, description: o.desc,
        allowed_host_tags: o.tag, allowed_playbooks: o.playbook,
        budget: buildProjectBudget(o),
      }));
    },
  },
  'project archive': {
    usage: 'project archive PROJECT_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'project archive PROJECT_ID --yes');
      destructive(args, 'Archiving a project');
      return io.call('project.archive', { project_id: args.positional[0] });
    },
  },
  'project bind': {
    usage: 'project bind PROJECT_ID WORKSPACE_ID',
    run: (args, io) => {
      exact(args, 2, 'project bind PROJECT_ID WORKSPACE_ID');
      return io.call('project.bind_workspace', { project_id: args.positional[0], workspace_id: args.positional[1] });
    },
  },
  'project unbind': {
    usage: 'project unbind WORKSPACE_ID',
    run: (args, io) => {
      exact(args, 1, 'project unbind WORKSPACE_ID');
      return io.call('project.unbind_workspace', { workspace_id: args.positional[0] });
    },
  },
  'budget status': {
    usage: 'budget status [--project PROJECT_ID] [--workspace WORKSPACE_ID]',
    spec: { values: ['project', 'workspace'] },
    run: (args, io) => {
      exact(args, 0, 'budget status [--project PROJECT_ID] [--workspace WORKSPACE_ID]');
      return io.call('budget.ledger.status', present({ project_id: args.options.project, workspace_id: args.options.workspace }));
    },
  },

  // Layer 1 · Personal Assistant (Memory, Read-Only Triage, Overnight Checkpoints)
  'memory list': {
    usage: 'memory list [--project PROJECT_ID] [--scope global|project] [--category CAT] [--query TEXT] [--include-archived] [--limit N]',
    spec: { values: ['project', 'scope', 'category', 'query', 'limit'], flags: ['include-archived'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['memory list'].usage);
      const o = args.options;
      return io.call('memory.list', present({
        project_id: o.project, scope: o.scope, category: o.category, query: o.query,
        include_archived: o['include-archived'] === true ? true : undefined,
        limit: parsePosInt(o.limit, '--limit'),
      }));
    },
  },
  'memory put': {
    usage: 'memory put --key KEY --value VALUE [--scope global|project] [--project PROJECT_ID] [--category CAT]',
    spec: { values: ['key', 'value', 'scope', 'project', 'category'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['memory put'].usage);
      const o = args.options;
      if (!o.key || !o.value) throw new UsageError('--key and --value are required');
      return io.call('memory.put', present({
        key: o.key, value: o.value, scope: o.scope, project_id: o.project, category: o.category,
      }));
    },
  },
  'memory confirm': {
    usage: 'memory confirm MEMORY_ID',
    run: (args, io) => { exact(args, 1, 'memory confirm MEMORY_ID'); return io.call('memory.confirm', { memory_id: args.positional[0] }); },
  },
  'memory propose': {
    usage: 'memory propose (--text TEXT | --value VALUE [--key KEY] [--category CAT]) [--scope global|project] [--project PROJECT_ID]',
    spec: { values: ['text', 'key', 'value', 'category', 'scope', 'project'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['memory propose'].usage);
      const o = args.options;
      if (!o.text && !o.value) throw new UsageError('--text or --value is required');
      return io.call('memory.propose', present({
        text: o.text, key: o.key, value: o.value, category: o.category, scope: o.scope, project_id: o.project,
      }));
    },
  },
  'memory compact': {
    usage: 'memory compact [--project PROJECT_ID] [--apply]',
    spec: { values: ['project'], flags: ['apply'] },
    run: (args, io) => {
      exact(args, 0, 'memory compact [--project PROJECT_ID] [--apply]');
      return io.call('memory.compact', present({ project_id: args.options.project, dry_run: args.options.apply !== true }));
    },
  },
  'memory archive': {
    usage: 'memory archive MEMORY_ID',
    run: (args, io) => { exact(args, 1, 'memory archive MEMORY_ID'); return io.call('memory.archive', { memory_id: args.positional[0] }); },
  },
  'memory remove': {
    usage: 'memory remove MEMORY_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'memory remove MEMORY_ID --yes');
      destructive(args, 'Removing a memory entry');
      return io.call('memory.remove', { memory_id: args.positional[0] });
    },
  },
  'triage list': {
    usage: 'triage list [--project PROJECT_ID] [--state open|dismissed|promoted|all] [--priority P] [--limit N]',
    spec: { values: ['project', 'state', 'priority', 'limit'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['triage list'].usage);
      const o = args.options;
      return io.call('triage.list', present({
        project_id: o.project, state: o.state, priority: o.priority, limit: parsePosInt(o.limit, '--limit'),
      }));
    },
  },
  'triage digest': {
    usage: 'triage digest [--project PROJECT_ID] [--max-items N]',
    spec: { values: ['project', 'max-items'] },
    run: (args, io) => {
      exact(args, 0, 'triage digest [--project PROJECT_ID] [--max-items N]');
      return io.call('triage.digest', present({
        project_id: args.options.project, max_items: parsePosInt(args.options['max-items'], '--max-items'),
      }));
    },
  },
  'triage status': {
    usage: 'triage status',
    run: (args, io) => { exact(args, 0, 'triage status'); return io.call('triage.status', {}); },
  },
  'triage config': {
    usage: 'triage config [--provider PROVIDER --model MODEL | --clear]',
    spec: { values: ['provider', 'model'], flags: ['clear'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['triage config'].usage);
      const o = args.options;
      if (o.clear === true) return io.call('triage.config.set', { clear: true });
      if (!o.provider || !o.model) throw new UsageError('pass --provider PROVIDER --model MODEL, or --clear');
      return io.call('triage.config.set', { provider: o.provider, model: o.model });
    },
  },
  'triage promote': {
    usage: 'triage promote TRIAGE_ID [--mode assistant|workflow] [--playbook ID] [--workspace WORKSPACE_ID] [--project PROJECT_ID]',
    spec: { values: ['mode', 'playbook', 'workspace', 'project'] },
    run: (args, io) => {
      exact(args, 1, THREE_LAYER_COMMANDS['triage promote'].usage);
      const o = args.options;
      return io.call('triage.promote', present({
        triage_id: args.positional[0], mode: o.mode, playbook_id: o.playbook, environment_id: o.workspace, project_id: o.project,
      }));
    },
  },
  'triage push-digest': {
    usage: 'triage push-digest [--project PROJECT_ID]',
    spec: { values: ['project'] },
    run: (args, io) => {
      exact(args, 0, 'triage push-digest [--project PROJECT_ID]');
      return io.call('triage.digest.push', present({ project_id: args.options.project }));
    },
  },
  'session followup': {
    usage: 'session followup TARGET_SESSION_ID --message TEXT [--project PROJECT_ID] [--caller CALLER_SESSION_ID]',
    spec: { values: ['message', 'project', 'caller'] },
    run: (args, io) => {
      exact(args, 1, THREE_LAYER_COMMANDS['session followup'].usage);
      const o = args.options;
      if (!o.message) throw new UsageError('--message is required');
      return io.call('session.followup', present({
        target_session_id: args.positional[0], message: o.message, project_id: o.project, caller_session_id: o.caller,
      }));
    },
  },
  'triage resolve': {
    usage: 'triage resolve TRIAGE_ID [--state dismissed|promoted]',
    spec: { values: ['state'] },
    run: (args, io) => {
      exact(args, 1, 'triage resolve TRIAGE_ID [--state dismissed|promoted]');
      return io.call('triage.resolve', present({ triage_id: args.positional[0], state: args.options.state }));
    },
  },
  'checkpoint list': {
    usage: 'checkpoint list [--project PROJECT_ID] [--state STATE] [--limit N]',
    spec: { values: ['project', 'state', 'limit'] },
    run: (args, io) => {
      exact(args, 0, 'checkpoint list [--project PROJECT_ID] [--state STATE] [--limit N]');
      return io.call('checkpoint.list', present({
        project_id: args.options.project, state: args.options.state, limit: parsePosInt(args.options.limit, '--limit'),
      }));
    },
  },
  'checkpoint park': {
    usage: 'checkpoint park --title TITLE --summary TEXT [--project PROJECT_ID] [--workspace WORKSPACE_ID] [--git-ref REF] [--head-sha SHA] [--ttl-hours N]',
    spec: { values: ['title', 'summary', 'project', 'workspace', 'git-ref', 'head-sha', 'ttl-hours'] },
    run: (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['checkpoint park'].usage);
      const o = args.options;
      if (!o.title || !o.summary) throw new UsageError('--title and --summary are required');
      return io.call('checkpoint.park', present({
        title: o.title, summary: o.summary, project_id: o.project, environment_id: o.workspace,
        git_ref: o['git-ref'], expected_head_sha: o['head-sha'],
        ttl_hours: parsePosInt(o['ttl-hours'], '--ttl-hours'),
      }));
    },
  },
  'checkpoint resume': {
    usage: 'checkpoint resume CHECKPOINT_ID [--allow-head-drift]',
    spec: { flags: ['allow-head-drift'] },
    run: (args, io) => {
      exact(args, 1, 'checkpoint resume CHECKPOINT_ID [--allow-head-drift]');
      return io.call('checkpoint.resume', present({
        checkpoint_id: args.positional[0],
        allow_head_drift: args.options['allow-head-drift'] === true ? true : undefined,
      }));
    },
  },
  'checkpoint cancel': {
    usage: 'checkpoint cancel CHECKPOINT_ID',
    run: (args, io) => { exact(args, 1, 'checkpoint cancel CHECKPOINT_ID'); return io.call('checkpoint.cancel', { checkpoint_id: args.positional[0] }); },
  },

  // Layer 2 · Declarative Playbooks & Detached Workflows
  'playbook list': {
    usage: 'playbook list',
    run: (args, io) => { exact(args, 0, 'playbook list'); return io.call('playbook.list', {}); },
  },
  'playbook get': {
    usage: 'playbook get PLAYBOOK_ID',
    run: (args, io) => { exact(args, 1, 'playbook get PLAYBOOK_ID'); return io.call('playbook.get', { playbook_id: args.positional[0] }); },
  },
  'playbook register': {
    usage: 'playbook register --file FILE|-',
    spec: { values: ['file'] },
    run: async (args, io) => {
      exact(args, 0, 'playbook register --file FILE|-');
      if (!args.options.file) throw new UsageError('--file is required');
      const spec = await readJsonDoc(io, args.options.file, 'the playbook spec');
      return io.call('playbook.register', { spec });
    },
  },
  'playbook export': {
    usage: 'playbook export [--id PLAYBOOK_ID] [--include-builtin]',
    spec: { values: ['id'], flags: ['include-builtin'] },
    run: (args, io) => {
      exact(args, 0, 'playbook export [--id PLAYBOOK_ID] [--include-builtin]');
      return io.call('playbook.export', present({ playbook_id: args.options.id, include_builtin: args.options['include-builtin'] === true ? true : undefined }));
    },
  },
  'playbook import': {
    usage: 'playbook import --file FILE|- [--overwrite] [--dry-run]',
    spec: { values: ['file'], flags: ['overwrite', 'dry-run'] },
    run: async (args, io) => {
      exact(args, 0, 'playbook import --file FILE|- [--overwrite] [--dry-run]');
      if (!args.options.file) throw new UsageError('--file is required');
      const bundle = await readJsonDoc(io, args.options.file, 'the playbook bundle');
      return io.call('playbook.import', present({ bundle, overwrite: args.options.overwrite === true ? true : undefined, dry_run: args.options['dry-run'] === true ? true : undefined }));
    },
  },
  'playbook remove': {
    usage: 'playbook remove PLAYBOOK_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'playbook remove PLAYBOOK_ID --yes');
      destructive(args, 'Removing a declarative playbook');
      return io.call('playbook.remove', { playbook_id: args.positional[0] });
    },
  },
  'workflow list': {
    usage: 'workflow list [--project PROJECT_ID] [--status STATUS] [--limit N]',
    spec: { values: ['project', 'status', 'limit'] },
    run: (args, io) => {
      exact(args, 0, 'workflow list [--project PROJECT_ID] [--status STATUS] [--limit N]');
      return io.call('workflow.list', present({
        project_id: args.options.project, status: args.options.status, limit: parsePosInt(args.options.limit, '--limit'),
      }));
    },
  },
  'workflow get': {
    usage: 'workflow get WORKFLOW_RUN_ID',
    run: (args, io) => { exact(args, 1, 'workflow get WORKFLOW_RUN_ID'); return io.call('workflow.get', { workflow_run_id: args.positional[0] }); },
  },
  'workflow start': {
    usage: 'workflow start --goal TEXT [--playbook ID] [--workspace WORKSPACE_ID] [--project PROJECT_ID] [--op-id ID] [--inputs-file FILE|-]',
    spec: { values: ['goal', 'playbook', 'workspace', 'project', 'op-id', 'inputs-file'] },
    run: async (args, io) => {
      exact(args, 0, THREE_LAYER_COMMANDS['workflow start'].usage);
      const o = args.options;
      if (!o.goal) throw new UsageError('--goal is required');
      const inputs = o['inputs-file'] ? await readJsonDoc(io, o['inputs-file'], 'workflow inputs') : undefined;
      return io.call('workflow.start', present({
        goal: o.goal, playbook_id: o.playbook, environment_id: o.workspace, project_id: o.project, op_id: o['op-id'], inputs,
      }));
    },
  },
  'workflow resume': {
    usage: 'workflow resume WORKFLOW_RUN_ID [--allow-head-drift]',
    spec: { flags: ['allow-head-drift'] },
    run: (args, io) => {
      exact(args, 1, 'workflow resume WORKFLOW_RUN_ID [--allow-head-drift]');
      return io.call('workflow.resume', present({
        workflow_run_id: args.positional[0],
        allow_head_drift: args.options['allow-head-drift'] === true ? true : undefined,
      }));
    },
  },
  'workflow cancel': {
    usage: 'workflow cancel WORKFLOW_RUN_ID',
    run: (args, io) => { exact(args, 1, 'workflow cancel WORKFLOW_RUN_ID'); return io.call('workflow.cancel', { workflow_run_id: args.positional[0] }); },
  },
  'workflow reconcile': {
    usage: 'workflow reconcile',
    run: (args, io) => { exact(args, 0, 'workflow reconcile'); return io.call('workflow.reconcile', {}); },
  },
  ...ASSISTANT_TASK_COMMANDS,
};
