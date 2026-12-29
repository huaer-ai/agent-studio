// Scope DSH native `schedule_*` tools inside `super-agent` strictly to the caller's own session (`I3` / `Q14`).
// Leaf module (zero control-plane cycles): blocks subagents, blocks `target !== 'this_session'`,
// blocks viewing/editing other sessions' central-host tasks, and filters `schedule_list` to caller-owned tasks.
import { isSubagentSession } from './assistant-home.mjs';

const SCHEDULE_TOOL_NAMES = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']);

export function installSuperAgentScheduleGuard(ctx, { isSuperAgentExec, store = null, principal = null } = {}) {
  if (!ctx || typeof ctx.on !== 'function' || typeof isSuperAgentExec !== 'function') return () => {};
  const isOwnedTask = (task, sid) => Boolean(task && task.target?.kind === 'session' && task.target?.sessionId === sid);
  const deny = (code, reason) => {
    store?.audit?.(principal ?? store?.principal ?? 'owner', 'super_agent.schedule_guard', code, 'denied', { reason: reason.slice(0, 160) });
    return { kind: 'deny', reason, info: { name: 'StudioError', code } };
  };
  const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
    if (!SCHEDULE_TOOL_NAMES.has(exec?.name) || !isSuperAgentExec(ctx, exec)) return next();
    const callerSid = exec?.agent?.session?.id ?? exec?.agent?.id ?? null;
    if (!callerSid) return deny('schedule-caller-unknown', 'Cannot verify caller session for scheduled task tool (I3).');
    if (isSubagentSession(exec?.agent?.session) || Number(exec?.agent?.delegationDepth) > 0) {
      return deny('schedule-subagent-forbidden', 'Delegated subagent sessions cannot manage scheduled tasks (I3).');
    }
    const args = exec?.args && typeof exec.args === 'object' ? exec.args : {};
    if (exec.name === 'schedule_create') {
      if (args.target !== 'this_session') {
        return deny('schedule-target-forbidden', 'Resident Assistant scheduled tasks may only target "this_session" (I3/Q14).');
      }
      return next();
    }
    if (exec.name === 'schedule_view' || exec.name === 'schedule_edit') {
      if (exec.name === 'schedule_edit' && args.target !== undefined && args.target !== 'this_session') {
        return deny('schedule-target-forbidden', 'Resident Assistant cannot retarget scheduled tasks away from "this_session" (I3/Q14).');
      }
      const sched = typeof ctx.get === 'function' ? (ctx.get('schedule') ?? ctx.schedule) : ctx.schedule;
      if (!sched || typeof sched.view !== 'function') {
        return deny('schedule-service-unavailable', 'Schedule service unavailable to verify task ownership (I3).');
      }
      const task = await sched.view({ id: String(args.id ?? '') });
      if (exec.signal?.aborted) return { kind: 'cancel' };
      if (task && task.code === 'schedule_not_found') return next();
      if (!isOwnedTask(task, callerSid)) {
        return deny('schedule-scope-forbidden', 'Resident Assistant can only view or edit scheduled tasks targeting its own session (I3).');
      }
    }
    return next();
  });
  const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec?.name !== 'schedule_list' || result?.isError || !isSuperAgentExec(ctx, exec)) return next();
    const callerSid = exec?.agent?.session?.id ?? exec?.agent?.id ?? null;
    const val = result?.value;
    if (!val || !Array.isArray(val.items)) return next();
    const ownItems = callerSid ? val.items.filter(item => isOwnedTask(item, callerSid)) : [];
    return { kind: 'accept', value: { ...val, items: ownItems, shown: ownItems.length, total: ownItems.length } };
  });
  return () => { offPre?.(); offPost?.(); };
}
