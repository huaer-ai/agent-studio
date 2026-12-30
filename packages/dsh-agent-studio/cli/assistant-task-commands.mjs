// CLI subcommands for Layer 1 Cross-Workspace Multi-Goal Tasks, Assistant Briefing/Patrol & Managed Sessions (Q14, Q16).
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
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) throw new UsageError(`${flag} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`${flag} must be a positive integer`);
  return n;
}

export const ASSISTANT_TASK_COMMANDS = {
  'task list': {
    usage: 'task list [--status STATUS] [--project PROJECT_ID] [--workspace WORKSPACE_ID] [--include-closed] [--limit N]',
    spec: { values: ['status', 'project', 'workspace', 'limit'], flags: ['include-closed'] },
    run: (args, io) => {
      exact(args, 0, ASSISTANT_TASK_COMMANDS['task list'].usage);
      const o = args.options;
      return io.call('task.list', present({
        status: o.status, project_id: o.project, environment_id: o.workspace,
        include_closed: o['include-closed'] === true ? true : undefined,
        limit: parsePosInt(o.limit, '--limit'),
      }));
    },
  },
  'task get': {
    usage: 'task get TASK_ID',
    run: (args, io) => { exact(args, 1, 'task get TASK_ID'); return io.call('task.get', { task_id: args.positional[0] }); },
  },
  'task create': {
    usage: 'task create --title TITLE [--priority high|normal|low] [--status STATUS] [--project PROJECT_ID] [--workspace WORKSPACE_ID] [--session SESSION_ID] [--next-step TEXT] [--progress TEXT] [--notes TEXT] [--due ISO]',
    spec: { values: ['title', 'priority', 'status', 'project', 'workspace', 'session', 'workflow', 'run', 'pr', 'next-step', 'progress', 'notes', 'due'] },
    run: (args, io) => {
      exact(args, 0, ASSISTANT_TASK_COMMANDS['task create'].usage);
      const o = args.options;
      if (!o.title) throw new UsageError('--title is required');
      return io.call('task.create', present({
        title: o.title, priority: o.priority, status: o.status, project_id: o.project,
        environment_id: o.workspace, session_id: o.session, workflow_run_id: o.workflow,
        run_id: o.run, pr_binding_id: o.pr, next_step: o['next-step'],
        progress_note: o.progress, notes: o.notes, due_at: o.due,
      }));
    },
  },
  'task update': {
    usage: 'task update TASK_ID [--title TITLE] [--status STATUS] [--priority high|normal|low] [--project PROJECT_ID] [--workspace WORKSPACE_ID] [--session SESSION_ID] [--next-step TEXT] [--progress TEXT] [--notes TEXT] [--due ISO]',
    spec: { values: ['title', 'priority', 'status', 'project', 'workspace', 'session', 'workflow', 'run', 'pr', 'next-step', 'progress', 'notes', 'due'] },
    run: (args, io) => {
      exact(args, 1, ASSISTANT_TASK_COMMANDS['task update'].usage);
      const o = args.options;
      return io.call('task.update', present({
        task_id: args.positional[0], title: o.title, priority: o.priority, status: o.status,
        project_id: o.project, environment_id: o.workspace, session_id: o.session,
        workflow_run_id: o.workflow, run_id: o.run, pr_binding_id: o.pr,
        next_step: o['next-step'], progress_note: o.progress, notes: o.notes, due_at: o.due,
      }));
    },
  },
  'task remove': {
    usage: 'task remove TASK_ID --yes',
    spec: { flags: ['yes'] },
    run: (args, io) => {
      exact(args, 1, 'task remove TASK_ID --yes');
      destructive(args, 'Removing a tracked goal/task');
      return io.call('task.remove', { task_id: args.positional[0] });
    },
  },
  'assistant briefing': {
    usage: 'assistant briefing [--project PROJECT_ID] [--task-limit N] [--triage-limit N]',
    spec: { values: ['project', 'task-limit', 'triage-limit'] },
    run: (args, io) => {
      exact(args, 0, ASSISTANT_TASK_COMMANDS['assistant briefing'].usage);
      const o = args.options;
      return io.call('assistant.briefing.get', present({
        project_id: o.project,
        task_limit: parsePosInt(o['task-limit'], '--task-limit'),
        triage_limit: parsePosInt(o['triage-limit'], '--triage-limit'),
      }));
    },
  },
  'assistant patrol': {
    usage: 'assistant patrol [--enable|--disable] [--interval MINUTES] [--session SESSION_ID]',
    spec: { values: ['interval', 'session'], flags: ['enable', 'disable'] },
    run: (args, io) => {
      exact(args, 0, ASSISTANT_TASK_COMMANDS['assistant patrol'].usage);
      const o = args.options;
      if (o.enable === true && o.disable === true) throw new UsageError('cannot specify both --enable and --disable');
      if (o.enable !== true && o.disable !== true && o.interval === undefined && o.session === undefined) {
        return io.call('assistant.patrol.status', {});
      }
      return io.call('assistant.patrol.set', present({
        enabled: o.enable === true ? true : (o.disable === true ? false : undefined),
        interval_minutes: parsePosInt(o.interval, '--interval'),
        session_id: o.session,
      }));
    },
  },
  'session create': {
    usage: 'session create --workspace WORKSPACE_ID [--title TITLE] [--prompt TEXT] [--backend BACKEND] [--provider PROVIDER] [--model MODEL] [--effort LEVEL] [--project PROJECT_ID] [--task TASK_ID]',
    spec: { values: ['workspace', 'title', 'prompt', 'backend', 'provider', 'model', 'effort', 'project', 'task'] },
    run: (args, io) => {
      exact(args, 0, ASSISTANT_TASK_COMMANDS['session create'].usage);
      const o = args.options;
      if (!o.workspace) throw new UsageError('--workspace is required');
      return io.call('session.create_managed', present({
        environment_id: o.workspace, title: o.title, initial_prompt: o.prompt,
        backend: o.backend, dsh_provider: o.provider, model: o.model,
        reasoning_effort: o.effort, project_id: o.project, task_id: o.task,
      }));
    },
  },
};
