// Native DSH 0.4 ConversationNodeDefinition for remote agent tool calls (`plugin:agent-studio/remote-tool-*`).
// Produces Chat nodes with `kind: 'tool-call'` so DSH's own ToolCallTree, BashRow/TerminalCard, ReadRow,
// FileMutationRow/DiffCard, SearchRow, WebRow, GenericToolCard, and ProcessGroup render them natively.

const RT_CALL_EVENT = 'plugin:agent-studio/remote-tool-call';
const RT_RESULT_EVENT = 'plugin:agent-studio/remote-tool-result';
const RT_DEF_KIND = 'studio-remote-tool';

/** Sealed PartialArguments-compatible view over finalized JSON tool-call arguments. */
export function createSealedToolArgs(argsRaw) {
  const raw = typeof argsRaw === 'string' ? argsRaw : '{}';
  let parsed = null;
  let invalid = false;
  try {
    const val = JSON.parse(raw);
    if (val && typeof val === 'object' && !Array.isArray(val)) parsed = val;
    else invalid = true;
  } catch {
    invalid = true;
  }
  const hasOwn = key => Boolean(parsed && Object.prototype.hasOwnProperty.call(parsed, key));
  const view = {
    get isSealed() { return true; },
    get invalid() { return invalid; },
    append() {},
    settle(nextText) { return nextText === raw ? view : createSealedToolArgs(nextText); },
    refresh() { return false; },
    closed() { return true; },
    keys() { return parsed ? Object.keys(parsed) : []; },
    has(key) { return hasOwn(key); },
    complete(key) { return hasOwn(key); },
    stringLength(key) { return hasOwn(key) && typeof parsed[key] === 'string' ? parsed[key].length : undefined; },
    stringExceeds(key, maxLen) {
      return hasOwn(key) && typeof parsed[key] === 'string' && parsed[key].length > Math.max(0, Number(maxLen) || 0);
    },
    text(key) { return hasOwn(key) && typeof parsed[key] === 'string' ? parsed[key] : undefined; },
    textPrefix(key, maxLen) {
      return hasOwn(key) && typeof parsed[key] === 'string' ? parsed[key].slice(0, Math.max(1, Number(maxLen) || 1)) : undefined;
    },
    value(key) { return hasOwn(key) && typeof parsed[key] !== 'string' ? parsed[key] : undefined; },
  };
  return view;
}

function rtResolveLocation(context) {
  return context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' };
}

function rtBuildStarted(match, prev) {
  const d = match.event?.data ?? {};
  const argsRaw = typeof d.arguments === 'string' ? d.arguments : (prev?.argsRaw ?? '{}');
  const loc = match.location;
  const turn = typeof d.turn === 'number' ? d.turn : (loc?.kind === 'step' || loc?.kind === 'turn' ? loc.turn.turn : (prev?.turn ?? 0));
  const step = typeof d.step === 'number' ? d.step : (loc?.kind === 'step' ? loc.step.step : (prev?.step ?? 0));
  return {
    phase: 'start',
    callId: String(d.callId ?? prev?.callId ?? ''),
    name: String(d.name || prev?.name || 'remote_tool'),
    argsRaw,
    args: prev?.argsRaw === argsRaw && prev?.args ? prev.args : createSealedToolArgs(argsRaw),
    turn,
    step,
    time: match.event?.time ?? prev?.time ?? 0,
    subCalls: [],
  };
}

function rtBuildResult(match, started) {
  const d = match.event?.data ?? {};
  const name = started?.name || String(d.name || 'remote_tool');
  const argsRaw = started?.argsRaw ?? (typeof d.arguments === 'string' ? d.arguments : '{}');
  const args = started?.args ?? createSealedToolArgs(argsRaw);
  const content = Array.isArray(d.content) ? d.content : [];
  return {
    kind: 'tool-result',
    seq: match.event?.seq ?? 0,
    time: match.event?.time ?? 0,
    callId: String(d.callId ?? started?.callId ?? ''),
    name,
    args,
    call: started ? { name: started.name, argsRaw: started.argsRaw } : (name ? { name, argsRaw } : null),
    callTime: started?.time ?? null,
    content,
    isError: d.isError === true,
    ...(d.error && typeof d.error === 'object' ? { error: d.error } : {}),
    ...(d.meta !== undefined ? { meta: d.meta } : {}),
    subCalls: [],
  };
}

function rtInterruptedClose(context, root) {
  if (!root || 'kind' in root) return root;
  const loc = rtResolveLocation(context);
  const endEv = (loc.kind === 'step' || loc.kind === 'turn') ? loc.turn?.end : undefined;
  const endKind = endEv?.data?.reason?.kind;
  if (endKind !== 'aborted' && endKind !== 'interrupted') return root;
  return {
    kind: 'tool-result',
    seq: endEv.seq ?? 0,
    time: endEv.time ?? root.time,
    callId: root.callId,
    name: root.name,
    args: root.args,
    call: { name: root.name, argsRaw: root.argsRaw },
    callTime: root.time,
    content: [],
    isError: false,
    meta: { stopped: true, remote: true },
    subCalls: [],
  };
}

/** Build the ConversationNodeDefinition translating `plugin:agent-studio/remote-tool-*` into native `tool-call` ChatNodes. */
export function createRemoteToolNodeDefinition() {
  return {
    kind: RT_DEF_KIND,
    target: 'chat',
    match: {
      [RT_CALL_EVENT]: event => {
        const id = typeof event?.data?.callId === 'string' && event.data.callId ? event.data.callId : '';
        return id ? { id, role: 'start' } : null;
      },
      [RT_RESULT_EVENT]: event => {
        const id = typeof event?.data?.callId === 'string' && event.data.callId ? event.data.callId : '';
        return id ? { id, role: 'update' } : null;
      },
    },
    start(_context, match) {
      return { root: rtBuildStarted(match, null) };
    },
    update(context, match) {
      const prev = context.state?.root;
      if (match.event?.type === RT_CALL_EVENT) {
        if (prev && 'kind' in prev) return context.state;
        return { root: rtBuildStarted(match, prev) };
      }
      if (match.event?.type === RT_RESULT_EVENT) {
        const started = prev && !('kind' in prev) ? prev : null;
        return { root: rtBuildResult(match, started) };
      }
      return context.state;
    },
    publication() {
      return 'immediate';
    },
    buildViewNode(context) {
      const current = context.current?.get?.('chat');
      let root = context.state?.root;
      if (!root) {
        for (let i = context.matches.length - 1; i >= 0; i--) {
          if (context.matches[i]?.event?.type === RT_RESULT_EVENT) {
            root = rtBuildResult(context.matches[i], null);
            break;
          }
        }
      }
      if (!root) return current == null ? null : (current.visibility === 'hidden' ? current : { ...current, visibility: 'hidden' });
      const projected = rtInterruptedClose(context, root);
      const anchorSeq = context.start?.event?.seq ?? ('kind' in projected ? projected.seq : (context.matches[0]?.event?.seq ?? 0));
      const location = rtResolveLocation(context);
      const data = current?.data?.root === projected ? current.data : { root: projected };
      if (current?.data === data && current.anchorSeq === anchorSeq && current.visibility === 'visible' && current.location === location) {
        return current;
      }
      return {
        key: context.key,
        kind: 'tool-call',
        id: context.id,
        target: 'chat',
        anchorSeq,
        location,
        visibility: 'visible',
        data,
      };
    },
  };
}

/** Register the native remote tool-call node definition on DSH's `uiConversation` service. */
export function installRemoteToolNodes(uiConversation) {
  if (typeof uiConversation?.events?.register !== 'function') return () => {};
  return uiConversation.events.register(createRemoteToolNodeDefinition());
}

/** Decode historical agy `step_update`/`result` run events stored before daemon normalization for Runs Timeline. */
export function unwrapLegacyAgyRunEvent(ev, sawText) {
  if (ev.kind === 'step_update') {
    const step = ev.data?.step_update;
    if (!step || typeof step !== 'object') return null;
    if (step.step_type === 'agent_response') return step.text_delta ? { seq: ev.seq, kind: 'assistant_delta', data: { text: step.text_delta } } : null;
    if (step.step_type !== 'tool') return null;
    const id = `${step.conversation_id || 'agy'}:${step.step_index ?? ev.seq}`, info = step.tool_info ?? {};
    const name = step.tool_name || info.name || 'agy_tool', st = String(step.state ?? '').toUpperCase();
    if (st === 'ACTIVE' || !st) {
      const p = info.parameters ?? {};
      return { seq: ev.seq, kind: 'tool_call', data: { id, name, status: 'running', summary: p.toolSummary ?? p.CommandLine ?? p.Path ?? p.TargetFile ?? p.Query ?? p } };
    }
    const failed = ['ERROR', 'FAILED', 'CANCELLED'].includes(st);
    return { seq: ev.seq, kind: 'tool_result', data: { id, name, status: failed ? 'error' : 'completed', is_error: failed, output: info.output ?? info.error } };
  }
  if (ev.kind === 'result' && ev.data?.result && typeof ev.data.result === 'object') {
    const r = ev.data.result, st = String(r.status ?? '').toUpperCase();
    if (st && st !== 'SUCCESS') return { seq: ev.seq, kind: 'error', data: { message: r.error ?? r.message ?? r.response ?? `agy ${st}` } };
    if (!sawText && typeof r.response === 'string' && r.response) return { seq: ev.seq, kind: 'assistant_delta', data: { text: r.response } };
    return null;
  }
  return ev;
}
