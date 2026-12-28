// agy (Antigravity CLI >= 1.5) `--output-format stream-json` envelopes, as relayed by the Go Host Daemon:
//   {event:'step_update', step_update:{conversation_id, step_index, state:'ACTIVE|DONE|ERROR', step_type, text_delta?, tool_name?, tool_info?}}
//   {event:'result', result:{conversation_id, status:'SUCCESS|…', response?, error?}}
// The daemon forwards them verbatim as `step_update` / `result` events (no `type`, no `text`), so without
// this module the assistant's answer never reached the chat and only stderr did. Pure; never expands tool
// arguments or output (#24).

const nonEmpty = value => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** @returns an observation for agy envelopes, or `undefined` when `ev` is not one (other backends keep their path). */
export function formatAgyStreamEvent(ev, observedTools) {
  if (ev?.kind === 'step_update') {
    const step = ev.data?.step_update;
    if (!step || typeof step !== 'object') return {};
    if (step.step_type === 'agent_response') {
      return typeof step.text_delta === 'string' && step.text_delta ? { text: step.text_delta, progress: true } : {};
    }
    if (step.step_type !== 'tool') return {};
    const id = `${nonEmpty(step.conversation_id) ?? 'agy'}:${step.step_index ?? `seq-${ev.seq}`}`;
    const name = nonEmpty(step.tool_name) ?? nonEmpty(step.tool_info?.name) ?? 'agy_tool';
    if (step.state === 'ACTIVE') {
      observedTools?.set(id, name);
      return { text: `\n[remote tool call: ${name} (${id}) (running)]\n`, progress: true };
    }
    const failed = step.state === 'ERROR';
    return { text: `\n[remote tool result: ${observedTools?.get(id) ?? name} (${id}) (${failed ? 'failed' : 'ok'})]\n`, progress: !failed, quiet: failed };
  }
  const result = ev?.kind === 'result' ? ev.data?.result : undefined;
  if (result && typeof result === 'object' && typeof result.status === 'string') {
    if (result.status.trim().toUpperCase() === 'SUCCESS') return {};
    return { errorMessage: nonEmpty(result.error) ?? nonEmpty(result.message) ?? nonEmpty(result.response) ?? `agy run ended with status ${result.status}` };
  }
  return undefined;
}

/**
 * A run that exits 0 but never produced an assistant answer, a tool result or text, and reported an error, is a
 * failed turn — not "completed". For agy stderr is its error channel (`agy: no output produced — …`), so stderr
 * alone is enough there; for the other backends stderr stays a visible warning and the turn still finishes.
 * @returns the failure message, or `undefined` when the turn really finished.
 */
export function silentFailureDetail({ hadOutput, lastErrorMessage, lastStderrLine, backend }) {
  if (hadOutput !== false) return undefined;
  if (lastErrorMessage) return lastErrorMessage;
  return backend === 'agy' && lastStderrLine ? `agent produced no output: ${lastStderrLine}` : undefined;
}
