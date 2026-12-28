// Native DSH 0.4 tool-call projection for remote agent backends (claude-code, codex, opencode, agy).
// Emits ignorable `plugin:agent-studio/remote-tool-*` records on live DSH Sessions so DSH's own
// ToolCallTree / BashRow / ReadRow / FileMutationRow / SearchRow / WebRow / ProcessGroup render them natively.
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { extractConciseStderrError, toolResultStatus } from './dsh-llm-bridge-format.mjs';

export const REMOTE_TOOL_CALL_EVENT = 'plugin:agent-studio/remote-tool-call';
export const REMOTE_TOOL_RESULT_EVENT = 'plugin:agent-studio/remote-tool-result';

const AGY_CMD_PREFIX_RE = /^Command exited with code (-?\d+)\.(?:\r?\n+(?:Command output:\r?\n)?)?/u;
const MAX_JSON_ARGS_BYTES = 12_288;
const MAX_OUTPUT_BYTES = 12_288;

const nonEmpty = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '');
const firstLine = value => nonEmpty(String(value ?? '').split(/\r?\n/, 1)[0]);

const TOOL_NAME_ALIASES = Object.freeze({
  bash: 'bash',
  run_command: 'bash',
  command_execution: 'bash',
  commandexecution: 'bash',
  shell: 'bash',
  execute_command: 'bash',
  read: 'read',
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  edit: 'edit',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  str_replace_editor: 'edit',
  write: 'write',
  write_file: 'write',
  write_to_file: 'write',
  apply_patch: 'apply_patch',
  grep: 'grep',
  grep_search: 'grep',
  ripgrep: 'grep',
  glob: 'glob',
  find_by_name: 'glob',
  list_dir: 'glob',
  ls: 'glob',
  web_search: 'web_search',
  websearch: 'web_search',
  search_web: 'web_search',
  web_fetch: 'web_fetch',
  webfetch: 'web_fetch',
  read_url_content: 'web_fetch',
  todo_write: 'todo_write',
  todowrite: 'todo_write',
});

export function normalizeRemoteToolName(rawName) {
  const clean = nonEmpty(rawName);
  if (!clean) return 'remote_tool';
  return TOOL_NAME_ALIASES[clean.toLowerCase()] ?? clean;
}

function asObj(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { return {}; }
  }
  return {};
}

function normalizeRemoteToolArgs(wireName, rawInput, summaryHint = '') {
  const input = asObj(rawInput);
  const summary = nonEmpty(summaryHint);
  if (wireName === 'bash') {
    const command = nonEmpty(input.command ?? input.CommandLine ?? input.cmd ?? summary) || '(remote command)';
    const description = nonEmpty(input.description ?? input.toolSummary) || firstLine(command).slice(0, 140) || 'Run command';
    const workdir = nonEmpty(input.workdir ?? input.cwd ?? input.Cwd);
    return { command, description, ...(workdir ? { workdir } : {}) };
  }
  if (wireName === 'read') {
    const filePath = nonEmpty(input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? input.TargetFile ?? summary);
    const out = { ...(filePath ? { file_path: filePath } : {}) };
    if (typeof input.offset === 'number') out.offset = input.offset;
    else if (typeof input.StartLine === 'number') out.offset = input.StartLine;
    if (typeof input.limit === 'number') out.limit = input.limit;
    else if (typeof input.EndLine === 'number' && typeof input.StartLine === 'number') out.limit = Math.max(1, input.EndLine - input.StartLine + 1);
    return Object.keys(out).length > 0 ? out : input;
  }
  if (wireName === 'edit') {
    const filePath = nonEmpty(input.file_path ?? input.path ?? input.Path ?? input.TargetFile ?? summary);
    const oldStr = input.old_string ?? input.TargetContent ?? input.Target ?? input.old_str;
    const newStr = input.new_string ?? input.ReplacementContent ?? input.Replacement ?? input.new_str;
    const out = { ...(filePath ? { file_path: filePath } : {}) };
    if (typeof oldStr === 'string') out.old_string = oldStr;
    if (typeof newStr === 'string') out.new_string = newStr;
    return Object.keys(out).length > 0 ? out : input;
  }
  if (wireName === 'write') {
    const filePath = nonEmpty(input.file_path ?? input.path ?? input.Path ?? input.TargetFile ?? summary);
    const content = input.content ?? input.CodeContent ?? input.Content ?? input.file_text;
    const out = { ...(filePath ? { file_path: filePath } : {}) };
    if (typeof content === 'string') out.content = content;
    return Object.keys(out).length > 0 ? out : input;
  }
  if (wireName === 'grep' || wireName === 'glob') {
    const pattern = nonEmpty(input.pattern ?? input.Pattern ?? input.Query ?? input.query ?? summary);
    const path = nonEmpty(input.path ?? input.SearchPath ?? input.SearchDirectory ?? input.DirectoryPath);
    const out = { ...(pattern ? { pattern } : {}), ...(path ? { path } : {}) };
    return Object.keys(out).length > 0 ? out : input;
  }
  if (wireName === 'web_search') {
    const query = nonEmpty(input.query ?? input.Query ?? summary);
    return query ? { query } : input;
  }
  if (wireName === 'web_fetch') {
    const url = nonEmpty(input.url ?? input.Url ?? summary);
    return url ? { url } : input;
  }
  if (Object.keys(input).length > 0) return input;
  return summary ? { summary } : {};
}

function serializeBoundedArgs(obj) {
  let text;
  try { text = JSON.stringify(obj ?? {}); } catch { text = '{}'; }
  if (text.length <= MAX_JSON_ARGS_BYTES) return text;
  const fallback = {};
  for (const k of ['command', 'description', 'file_path', 'pattern', 'query', 'url', 'summary']) {
    if (typeof obj?.[k] === 'string') fallback[k] = obj[k].slice(0, 1024);
  }
  fallback.truncated = true;
  return JSON.stringify(fallback);
}

function extractResultText(data) {
  if (!data || typeof data !== 'object') return '';
  const raw = data.output ?? data.aggregated_output ?? data.rawOutput ?? data.part?.state?.output ?? data.part?.state?.error;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (typeof data.content === 'string' && data.content.length > 0) return data.content;
  if (Array.isArray(data.content)) {
    const parts = data.content.map(c => (typeof c === 'string' ? c : (typeof c?.text === 'string' ? c.text : ''))).filter(Boolean);
    if (parts.length > 0) return parts.join('\n');
  }
  if (typeof data.error === 'string' && data.error.length > 0) return data.error;
  if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') return data.error.message;
  return '';
}

function formatBashOutput(rawOutput, exitCode, failed) {
  let cleaned = String(rawOutput ?? '');
  let code = typeof exitCode === 'number' && Number.isFinite(exitCode) ? Math.trunc(exitCode) : undefined;
  const m = AGY_CMD_PREFIX_RE.exec(cleaned);
  if (m) {
    if (code === undefined) code = Number(m[1]);
    cleaned = cleaned.slice(m[0].length);
  }
  cleaned = cleaned.replace(/\r\n/g, '\n');
  if (cleaned.length > MAX_OUTPUT_BYTES) cleaned = `${cleaned.slice(0, MAX_OUTPUT_BYTES)}\n… [truncated]`;
  if (code !== undefined) {
    const text = code === 0 ? cleaned : `${cleaned}${cleaned.endsWith('\n') || !cleaned ? '' : '\n'}[exit code: ${code}]`;
    return { text, exitCode: code, isError: false };
  }
  if (failed) {
    const text = `${cleaned}${cleaned.endsWith('\n') || !cleaned ? '' : '\n'}[exit code: 1]`;
    return { text, exitCode: 1, isError: false };
  }
  return { text: cleaned, exitCode: 0, isError: false };
}

function extractEditDiff(wireName, argsObj) {
  const path = nonEmpty(argsObj?.file_path);
  if (!path) return null;
  if (wireName === 'edit' && typeof argsObj.old_string === 'string' && typeof argsObj.new_string === 'string') {
    return { path, oldText: argsObj.old_string, newText: argsObj.new_string };
  }
  if (wireName === 'write' && typeof argsObj.content === 'string') {
    return { path, oldText: null, newText: argsObj.content };
  }
  return null;
}

/** Project a daemon `tool_call` / `tool_result` (or legacy agy `step_update`) into a DSH plugin record descriptor. */
export function projectRemoteToolEvent(ev, projectedTools, backend) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.kind === 'step_update') {
    const step = ev.data?.step_update;
    if (!step || step.step_type !== 'tool') return null;
    const callId = `${nonEmpty(step.conversation_id) || 'agy'}:${step.step_index ?? `seq-${ev.seq}`}`;
    const rawName = nonEmpty(step.tool_name) || nonEmpty(step.tool_info?.name) || 'agy_tool';
    const wireName = normalizeRemoteToolName(rawName);
    if (step.state === 'ACTIVE') {
      const argsObj = normalizeRemoteToolArgs(wireName, step.tool_info?.parameters, '');
      projectedTools.set(callId, { wireName, rawName, diff: extractEditDiff(wireName, argsObj) });
      return {
        eventType: REMOTE_TOOL_CALL_EVENT,
        data: { callId, name: wireName, rawName, arguments: serializeBoundedArgs(argsObj), status: 'running', backend: backend || 'agy' },
      };
    }
    const prev = projectedTools.get(callId);
    const resolvedWire = prev?.wireName ?? wireName;
    const resolvedRaw = prev?.rawName ?? rawName;
    const failed = ['ERROR', 'FAILED', 'CANCELLED'].includes(String(step.state ?? '').toUpperCase());
    const rawOut = extractResultText(step.tool_info);
    if (resolvedWire === 'bash') {
      const bash = formatBashOutput(rawOut, step.tool_info?.exit_code, failed);
      return {
        eventType: REMOTE_TOOL_RESULT_EVENT,
        data: {
          callId, name: resolvedWire, rawName: resolvedRaw, status: bash.exitCode === 0 ? 'ok' : `exit=${bash.exitCode}`,
          isError: bash.isError, content: [{ type: 'text', text: bash.text }],
          meta: { remote: true, backend: backend || 'agy', rawName: resolvedRaw, exitCode: bash.exitCode },
        },
      };
    }
    const text = rawOut.length > MAX_OUTPUT_BYTES ? `${rawOut.slice(0, MAX_OUTPUT_BYTES)}\n… [truncated]` : rawOut;
    return {
      eventType: REMOTE_TOOL_RESULT_EVENT,
      data: {
        callId, name: resolvedWire, rawName: resolvedRaw, status: failed ? 'error' : 'ok',
        isError: failed, content: text ? [{ type: 'text', text }] : [],
        meta: { remote: true, backend: backend || 'agy', rawName: resolvedRaw, ...(!failed && prev?.diff ? { diffs: [prev.diff] } : {}) },
      },
    };
  }

  if (ev.kind === 'tool_call') {
    const part = ev.data?.part;
    const callId = nonEmpty(part?.callID ?? ev.data?.id ?? ev.data?.tool_use_id ?? ev.data?.call_id) || `tc-${ev.seq}`;
    const rawName = nonEmpty(part?.tool ?? ev.data?.name ?? ev.data?.tool ?? ev.data?.type) || 'remote_tool';
    const wireName = normalizeRemoteToolName(rawName);
    const status = nonEmpty(part?.state?.status ?? ev.data?.status) || 'running';
    const rawInput = part?.state?.input ?? ev.data?.input ?? ev.data?.arguments ?? ev.data?.parameters;
    const argsObj = normalizeRemoteToolArgs(wireName, rawInput, ev.data?.summary ?? part?.state?.title ?? '');
    projectedTools.set(callId, { wireName, rawName, diff: extractEditDiff(wireName, argsObj) });
    return {
      eventType: REMOTE_TOOL_CALL_EVENT,
      data: { callId, name: wireName, rawName, arguments: serializeBoundedArgs(argsObj), status, backend: backend || '' },
    };
  }

  if (ev.kind === 'tool_result') {
    const callId = nonEmpty(ev.data?.tool_use_id ?? ev.data?.tool_call_id ?? ev.data?.id) || `tr-${ev.seq}`;
    const prev = projectedTools.get(callId);
    const rawName = prev?.rawName ?? (nonEmpty(ev.data?.name ?? ev.data?.tool ?? ev.data?.type) || 'remote_tool');
    const wireName = prev?.wireName ?? normalizeRemoteToolName(rawName);
    const status = toolResultStatus(ev.data);
    const failed = status !== 'ok';
    const rawOut = extractResultText(ev.data);
    if (wireName === 'bash') {
      const bash = formatBashOutput(rawOut, ev.data?.exit_code ?? ev.data?.exitCode, failed);
      return {
        eventType: REMOTE_TOOL_RESULT_EVENT,
        data: {
          callId, name: wireName, rawName, status: bash.exitCode === 0 ? 'ok' : `exit=${bash.exitCode}`,
          isError: bash.isError, content: [{ type: 'text', text: bash.text }],
          meta: { remote: true, backend: backend || '', rawName, exitCode: bash.exitCode },
        },
      };
    }
    const text = rawOut.length > MAX_OUTPUT_BYTES ? `${rawOut.slice(0, MAX_OUTPUT_BYTES)}\n… [truncated]` : rawOut;
    const errMsg = failed ? (extractConciseStderrError(text) || status) : undefined;
    return {
      eventType: REMOTE_TOOL_RESULT_EVENT,
      data: {
        callId, name: wireName, rawName, status, isError: failed,
        ...(failed ? { error: { name: 'RemoteToolError', code: status, ...(errMsg ? { reason: errMsg } : {}) } } : {}),
        content: text ? [{ type: 'text', text }] : [],
        meta: { remote: true, backend: backend || '', rawName, ...(!failed && prev?.diff ? { diffs: [prev.diff] } : {}) },
      },
    };
  }
  return null;
}

let cachedAppendPluginRecord;
let loadingAppendPluginRecord;

/** Dynamically resolve DSH's `appendPluginRecord` from the running host's `@deepseek-ai/dsh-session-store` module instance. */
export async function resolveAppendPluginRecord() {
  if (cachedAppendPluginRecord !== undefined) return cachedAppendPluginRecord;
  if (loadingAppendPluginRecord) return loadingAppendPluginRecord;
  loadingAppendPluginRecord = (async () => {
    const candidates = [];
    if (process.argv[1]) {
      try {
        const req = createRequire(realpathSync(process.argv[1]));
        candidates.push(pathToFileURL(realpathSync(req.resolve('@deepseek-ai/dsh-session-store'))).href);
      } catch { /* fall through */ }
    }
    candidates.push('@deepseek-ai/dsh-session-store');
    for (const spec of candidates) {
      try {
        const mod = await import(spec);
        if (typeof mod?.appendPluginRecord === 'function') {
          cachedAppendPluginRecord = mod.appendPluginRecord;
          return cachedAppendPluginRecord;
        }
      } catch { /* try next */ }
    }
    cachedAppendPluginRecord = null;
    return null;
  })();
  return loadingAppendPluginRecord;
}

/** Build a live session recorder for `DshLlmBridgeAdapter` backed by DSH's `appendPluginRecord`. */
export function createSessionToolRecorder(ctx, { appendPluginRecord } = {}) {
  let appendFn = typeof appendPluginRecord === 'function' ? appendPluginRecord : null;
  if (!appendFn) {
    void resolveAppendPluginRecord().then(fn => { if (fn) appendFn = fn; }, err => {
      ctx?.logger?.warn?.('agent-studio: unable to load dsh-session-store plugin recorder: %s', err?.message ?? String(err));
    });
  }
  return (sessionId, eventType, data) => {
    if (!appendFn || !sessionId) return false;
    const sessions = ctx?.sessions ?? ctx?.get?.('sessions');
    const session = sessions?.get?.(sessionId);
    if (!session) return false;
    let turn, step;
    try {
      const agents = ctx?.agents ?? ctx?.get?.('agents');
      const boundary = agents?.turnBoundaryOf?.(session);
      if (typeof boundary?.turn === 'number') turn = boundary.turn;
      if (typeof boundary?.step === 'number') step = boundary.step;
    } catch { /* locationIndex also infers turn/step from surrounding step/start..step/end */ }
    try {
      appendFn(session, eventType, {
        ...data,
        ...(turn !== undefined ? { turn } : {}),
        ...(step !== undefined ? { step } : {}),
      });
      return true;
    } catch (err) {
      ctx?.logger?.warn?.('agent-studio: failed to append remote tool plugin record: %s', err?.message ?? String(err));
      return false;
    }
  };
}
