// Chat cards for Studio's orchestration tools (Super Agent and any session that carries `studio_*`).
// dsh renders a tool as "title = tool name + raw JSON" unless the tool implements `presentCall` /
// `presentResult`. These are pure (they may run during live streaming and again on session-log replay),
// depend only on their arguments / the persisted result, and never add information the call did not
// already carry.

const LABELS = Object.freeze({
  studio_host_list: ['List hosts', '列出主机'], studio_host_bootstrap: ['Create host install command', '生成主机接入命令'],
  studio_host_select: ['Pick the best host', '选择最空闲主机'], studio_workspace_list: ['List workspaces', '列出工作区'],
  studio_workspace_create: ['Open workspace', '创建工作区'], studio_workspace_remove: ['Remove workspace', '移除工作区'],
  studio_workspace_reconcile: ['Reconcile workspace', '校准工作区'], studio_workspace_worktree_status: ['Worktree status', 'Worktree 状态'],
  studio_workspace_worktree_settle: ['Settle worktree', '收尾 Worktree'], studio_egress_status: ['Egress status', '出网网关状态'],
  studio_profile_list: ['List profiles', '列出档案'], studio_profile_get: ['Read profile', '读取档案'],
  studio_profile_apply: ['Apply profile', '应用档案'], studio_host_assign_profile: ['Assign profile to host', '给主机绑定档案'],
  studio_profile_check: ['Check profile', '检查档案'], studio_sandbox_inspect: ['Inspect sandbox', '检查沙箱'],
  studio_session_list: ['List sessions', '列出会话'], studio_session_inspect: ['Inspect session', '查看会话'],
  studio_agent_dispatch: ['Dispatch agent', '派发 Agent'], studio_agent_wait: ['Wait for agent', '等待 Agent'],
  studio_agent_control: ['Control agent run', '控制 Agent 运行'], studio_agent_list: ['List agent runs', '列出 Agent 运行'],
  studio_session_switch_model: ['Switch session model', '切换会话模型'], studio_agent_history: ['Agent run history', 'Agent 运行历史'],
  studio_agent_replay: ['Replay agent events', '回放 Agent 事件'], studio_agent_diff: ['Agent run diff', '查看运行 Diff'],
  studio_agent_usage: ['Agent usage', '查看用量'], studio_agent_retry: ['Retry agent run', '重试 Agent 运行'],
  studio_pr_bind: ['Bind pull request', '绑定 PR'], studio_pr_status: ['Pull request status', 'PR 状态'], studio_pr_control: ['Pull request action', 'PR 操作'],
  studio_preview_open: ['Open preview', '打开预览'], studio_preview_list: ['List previews', '列出预览'], studio_preview_close: ['Close preview', '关闭预览'],
  studio_autopilot_list: ['List autopilot rules', '列出 Autopilot'], studio_autopilot_trigger: ['Trigger autopilot', '触发 Autopilot'],
  studio_verifier_run: ['Run :ro verifier', '运行只读 Verifier'], studio_harness_list: ['List harnesses', '列出 Harness'],
  studio_worktree_batch_remove: ['Remove worktrees', '批量移除 Worktree'], studio_worktree_integrate: ['Integrate worktree', '合并 Worktree'],
  studio_super_agent_status: ['Super Agent status', 'Super Agent 状态'], studio_super_agent_resume: ['Resume Super Agent', '恢复 Super Agent'],
  studio_sandbox_delegate: ['Delegate task', '委派任务'], studio_sandbox_batch: ['Delegate batch', '批量委派'],
  studio_sandbox_pipeline: ['Delegate pipeline', '流水线委派'], studio_sandbox_review_loop: ['Coder ↔ Reviewer loop', '编码-审阅闭环'],
  studio_session_create: ['Create workspace session', '新建工作区会话'], studio_session_followup: ['Queue session follow-up', '推进会话'],
  studio_task_create: ['Create goal/task', '新建目标任务'], studio_task_list: ['List goals/tasks', '列出目标任务'], studio_task_update: ['Update goal/task', '更新目标任务'],
  studio_memory_list: ['List memory', '读取长期记忆'], studio_memory_put: ['Save memory', '写入长期记忆'], studio_memory_propose: ['Propose memory draft', '提议偏好草稿'],
  studio_triage_digest: ['Assistant digest', '读取分诊简报'], studio_triage_list: ['List triage', '查看分诊队列'],
});
const KIND = Object.freeze({
  studio_host_list: 'search', studio_session_list: 'search', studio_session_inspect: 'read', studio_workspace_list: 'search', studio_profile_list: 'search', studio_agent_list: 'search',
  studio_agent_history: 'search', studio_preview_list: 'search', studio_autopilot_list: 'search', studio_harness_list: 'search',
  studio_task_list: 'search', studio_memory_list: 'search', studio_triage_list: 'search', studio_triage_digest: 'read',
  studio_profile_get: 'read', studio_agent_replay: 'read', studio_agent_diff: 'read', studio_agent_usage: 'read', studio_pr_status: 'read',
  studio_workspace_remove: 'delete', studio_worktree_batch_remove: 'delete', studio_preview_close: 'delete',
});
const ARG_KEYS = ['query', 'session_id', 'label', 'backend', 'model', 'workspace', 'workspace_id', 'host', 'host_id', 'name', 'run_id', 'command', 'branch', 'pr_number'];
const RESULT_KEYS = ['state', 'status', 'stop_reason', 'verdict', 'backend', 'model', 'run_id', 'workspace_id', 'host_id', 'exit_code', 'files_changed', 'additions', 'deletions', 'count', 'mode', 'error'];
const MAX_RAW = 6000;

const human = name => String(name ?? '').replace(/^studio_/, '').replace(/_/g, ' ');
const short = (value, max = 48) => { const text = String(value).replace(/\s+/g, ' ').trim(); return text.length > max ? `${text.slice(0, max)}…` : text; };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const labelOf = name => { const [en, zh] = LABELS[name] ?? [human(name), '']; return zh ? `${en} · ${zh}` : en; };

function brief(args) {
  if (!isObject(args)) return '';
  const parts = [];
  for (const key of ARG_KEYS) {
    const value = args[key];
    if ((typeof value === 'string' && value) || typeof value === 'number') parts.push(key === 'command' || key === 'name' || key === 'label' ? short(value, 40) : `${key}=${short(value, 28)}`);
    if (parts.length === 3) break;
  }
  return parts.join(' · ');
}

export function presentStudioCall(name, args) {
  const detail = brief(args);
  return { card: 'generic', title: short(`${labelOf(name)}${detail ? ` — ${detail}` : ''}`, 160), kind: KIND[name] ?? 'other', rawInput: args };
}

function parseValue(result) {
  const text = (result?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n');
  try { return { text, value: JSON.parse(text) }; } catch { return { text, value: undefined }; }
}

function summaryLines(value) {
  if (Array.isArray(value)) return [`${value.length} item${value.length === 1 ? '' : 's'}`];
  if (!isObject(value)) return value === undefined ? [] : [short(value, 200)];
  const lines = [];
  for (const key of RESULT_KEYS) {
    const entry = value[key];
    if (typeof entry === 'string' ? entry : (typeof entry === 'number' || typeof entry === 'boolean')) lines.push(`${key}: ${short(entry, 120)}`);
    if (lines.length >= 8) break;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (Array.isArray(entry) && lines.length < 12) lines.push(`${key}: ${entry.length}`);
  }
  return lines;
}

export function presentStudioResult(name, args, result) {
  const { text, value } = parseValue(result);
  const failed = result?.isError === true;
  const lines = failed ? [short(text, 400)] : summaryLines(value);
  const raw = text.length > MAX_RAW ? `${text.slice(0, MAX_RAW)}\n… (${text.length - MAX_RAW} more characters)` : text;
  const body = [lines.map(line => `- ${line}`).join('\n'), raw ? `\`\`\`json\n${raw}\n\`\`\`` : ''].filter(Boolean).join('\n\n');
  return { card: 'generic', title: `${labelOf(name)}${failed ? ' — failed' : ''}`, content: [{ type: 'text', text: body || '(no output)' }] };
}

/** `presentCall` / `presentResult` for a tool name. Spread into a tool definition. */
export const studioPresenters = name => ({
  presentCall: args => presentStudioCall(name, args),
  presentResult: (args, result) => presentStudioResult(name, args, result),
});
