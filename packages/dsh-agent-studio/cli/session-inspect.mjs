// `session.inspect`: what a supervisor (the Super Agent, the CLI or the panel) needs to judge one session without
// opening it — its title, the runs it has had, what each was asked, how each ended and the tail of what it said.
// Read-only and bounded; text is redacted like every other digest that leaves a run.
import { fields, text } from '../store.mjs';
import { loadRunPromptDigest } from './collab-rpc.mjs';
import { readSessionTitles } from './attention-inbox.mjs';
import { redactSubagentText } from './sandbox-subagent-helpers.mjs';

const MAX_RUNS = 10;
const TASK_CHARS = 300;
const TAIL_CHARS = 800;
const TAIL_EVENTS = 200;

const clip = (value, max) => { const t = String(value ?? '').trim(); return t.length > max ? `…${t.slice(-max)}` : t; };

function assistantText(ev) {
  if (ev?.kind === 'assistant_delta' || ev?.kind === 'stdout') return ev.data?.text ?? ev.data?.delta ?? '';
  if (ev?.kind === 'step_update' && ev.data?.step_update?.step_type === 'agent_response') return ev.data.step_update.text_delta ?? '';
  return '';
}

function tailText(journal, principal, run) {
  if (typeof journal?.replayEvents !== 'function') return '';
  try {
    const after = Math.max(0, (Number(run.last_seq) || 0) - TAIL_EVENTS);
    const events = journal.replayEvents(principal, run.run_id, { after_seq: after, limit: TAIL_EVENTS })?.events ?? [];
    return clip(redactSubagentText(events.map(assistantText).join('')), TAIL_CHARS);
  } catch { return ''; }
}

export async function inspectSession(principal, input, { runLineage, coordinator, store, ctx } = {}) {
  fields(input, ['session_id', 'limit'], ['session_id']);
  const sessionId = text(input.session_id, 'session_id');
  const limit = Math.max(1, Math.min(MAX_RUNS, Number(input.limit) || 5));
  const journal = runLineage?.journal;
  const merged = new Map();
  if (journal?.hasTables?.()) for (const row of journal.listHistory(principal, { limit: 200, include_read: true }) ?? []) merged.set(row.run_id, row);
  for (const row of coordinator?.list?.(principal) ?? []) merged.set(row.run_id, { ...(merged.get(row.run_id) ?? {}), ...row });
  const mine = [...merged.values()]
    .filter(run => run?.run_id && (run.session_id === sessionId || run.parent_session_id === sessionId))
    .sort((a, b) => String(b.finished_at || b.updated_at || b.started_at || '').localeCompare(String(a.finished_at || a.updated_at || a.started_at || '')));
  const runs = mine.slice(0, limit).map(run => ({
    run_id: run.run_id, session_id: run.session_id ?? null, backend: run.backend ?? '', model: run.model ?? '', label: run.label ?? '',
    state: run.state ?? '', ...(run.pending_approval_id ? { pending_approval_id: run.pending_approval_id } : {}),
    ...(run.error_code || run.error ? { error: clip(run.error_code || run.error, 220) } : {}),
    ...(run.exit_code !== undefined && run.exit_code !== null ? { exit_code: run.exit_code } : {}),
    started_at: run.started_at ?? null, finished_at: run.finished_at ?? null,
    usage_summary: run.usage_summary ?? null, diff_summary: run.diff_summary ?? null,
    task: clip(redactSubagentText(loadRunPromptDigest(store, principal, run.run_id) ?? ''), TASK_CHARS),
    last_text: tailText(journal, principal, run),
  }));
  const titles = await readSessionTitles([sessionId], ctx);
  return {
    session_id: sessionId, title: titles.get(sessionId) ?? '', run_count: mine.length, runs,
    ...(mine.length === 0 ? { note: 'No Studio-driven runs are recorded for this session (a native dsh model session has none).' } : {}),
  };
}
