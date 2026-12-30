// Control-plane wiring for Layer 1 Proactive Notifications, Scheduled Morning Digest & IM Assistant Commands (Q14, Q17, I17).
// Extracted from owner-events-wire.mjs to keep both modules compact (<= 450 lines, N2).
import { createDigestPushScheduler } from './extensions-port.mjs';
import { StudioError } from '../store.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { assertResidentTargetSafeAsync, ensureResidentAssistantHome, getResidentAssistantSessionId } from './assistant-home.mjs';

const IM_ASSISTANT_WINDOW_MS = 60_000;
const IM_ASSISTANT_MAX_PER_MIN = 10;
const IM_ASSISTANT_REPLY_TIMEOUT_MS = 90_000;
const IM_ASSISTANT_MAX_WAITERS = 8;
const STALLED_RUNNING_HOURS = 2;
const STALLED_WAITING_HOURS = 6;

function extractAssistantTextBlocks(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (!Array.isArray(message.content)) return '';
  const parts = [];
  for (const blk of message.content) {
    if (blk && blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
      parts.push(blk.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

/** Collect cross-day stalled workflows, overnight checkpoints, PR reactions & long-running runs for Layer 1 Morning Digest. */
export function collectStalledWork(principal, {
  workflowEngine = null, assistantTriage = null, prReactions = null, coordinator = null,
  project_id = null, nowMs = Date.now(), runningHours = STALLED_RUNNING_HOURS, waitingHours = STALLED_WAITING_HOURS,
} = {}) {
  const out = [];
  const ageHoursOf = iso => {
    const t = Date.parse(String(iso || ''));
    return Number.isFinite(t) ? Math.max(0, (nowMs - t) / 3_600_000) : 0;
  };
  try {
    const wfs = workflowEngine?.listRuns?.(principal, { project_id, limit: 50 }) ?? [];
    for (const wf of wfs) {
      const wfStatus = wf.status ?? wf.workflow_status;
      if (wfStatus === 'running') {
        const age = ageHoursOf(wf.updated_at || wf.started_at);
        if (age >= runningHours) {
          out.push({
            kind: 'workflow', ref_id: wf.workflow_run_id, project_id: wf.project_id, environment_id: wf.environment_id,
            age_hours: age, severity: age >= runningHours * 3 ? 'urgent' : 'action',
            title: `Workflow ${wf.playbook_id} running at stage ${wf.current_stage_id || '-'} (${age.toFixed(1)}h)`,
            suggested_action: 'Inspect active stage run or cancel if hung.',
          });
        }
      } else if (wfStatus === 'sleeping_awaiting_human') {
        const age = ageHoursOf(wf.updated_at);
        if (age >= waitingHours) {
          out.push({
            kind: 'workflow_gate', ref_id: wf.workflow_run_id, project_id: wf.project_id, environment_id: wf.environment_id,
            age_hours: age, severity: age >= 24 ? 'urgent' : 'action',
            title: `Workflow ${wf.playbook_id} waiting human sign-off (${age.toFixed(1)}h)`,
            suggested_action: 'Review output & resume or cancel workflow.',
          });
        }
      }
    }
  } catch (err) { console.warn('agent-studio: stalled workflow scan skipped:', err?.message ?? err); }
  try {
    const cps = assistantTriage?.listCheckpoints?.(principal, { project_id, state: 'sleeping_awaiting_human', limit: 30 }) ?? [];
    const seenWf = new Set(out.map(x => x.ref_id));
    for (const cp of cps) {
      if (cp.workflow_run_id && seenWf.has(cp.workflow_run_id)) continue;
      const age = ageHoursOf(cp.created_at);
      if (age >= waitingHours) {
        out.push({
          kind: 'checkpoint', ref_id: cp.checkpoint_id, project_id: cp.project_id, environment_id: cp.environment_id,
          age_hours: age, severity: age >= 24 ? 'urgent' : 'action',
          title: `Overnight checkpoint waiting: ${cp.title} (${age.toFixed(1)}h)`,
          suggested_action: 'Review snapshot & resume or cancel checkpoint.',
        });
      }
    }
  } catch (err) { console.warn('agent-studio: stalled checkpoint scan skipped:', err?.message ?? err); }
  try {
    const prs = prReactions?.list?.(principal) ?? [];
    for (const pr of prs) {
      if (pr.state !== 'awaiting_human') continue;
      const age = ageHoursOf(pr.updated_at);
      if (age >= waitingHours) {
        out.push({
          kind: 'pr', ref_id: pr.binding_id, project_id: null, environment_id: pr.environment_id,
          age_hours: age, severity: 'action',
          title: `PR #${pr.pr_number} (${pr.repo}) awaiting human (${age.toFixed(1)}h)`,
          suggested_action: 'Review PR comments or reset auto-fix budget.',
        });
      }
    }
  } catch (err) { console.warn('agent-studio: stalled PR scan skipped:', err?.message ?? err); }
  try {
    const runs = coordinator?.list?.(principal) ?? [];
    for (const r of runs) {
      if (r.state !== 'running') continue;
      const age = ageHoursOf(r.updated_at || r.started_at);
      if (age >= runningHours) {
        out.push({
          kind: 'run', ref_id: r.run_id, project_id: null, environment_id: r.environment_id,
          age_hours: age, severity: r.pending_approval_id ? 'urgent' : 'action',
          title: r.pending_approval_id
            ? `Run ${r.run_id.slice(0, 12)} blocked on approval (${age.toFixed(1)}h)`
            : `Run ${r.run_id.slice(0, 12)} (${r.backend}) running ${age.toFixed(1)}h`,
          suggested_action: r.pending_approval_id ? 'Approve or deny pending action.' : 'Inspect live timeline or interrupt.',
        });
      }
    }
  } catch (err) { console.warn('agent-studio: stalled run scan skipped:', err?.message ?? err); }
  return out;
}

export function buildDigestWithBudget(principal, {
  assistantTriage, budgetLedger, workflowEngine = null, prReactions = null, coordinator = null, project_id = null, maxItems = 10,
} = {}) {
  if (!assistantTriage) return null;
  const ledgerSpend = budgetLedger?.getLedgerSpend?.(principal, { project_id });
  const remoteSpend = budgetLedger?.getRemoteRunSpend?.(principal, { project_id });
  const budgetSummary = (ledgerSpend || remoteSpend)
    ? { today_usd: Math.round(((ledgerSpend?.today_usd ?? 0) + (remoteSpend?.today_usd ?? 0)) * 1e6) / 1e6 }
    : null;
  const stalledWork = collectStalledWork(principal, { workflowEngine, assistantTriage, prReactions, coordinator, project_id });
  return assistantTriage.buildMorningDigest(principal, { project_id, maxItems, budgetSummary, stalledWork });
}

export function createNotifyCommandHost({
  ctx, router, store, hosts, workspaces, profiles, daemons, coordinator, runLineage,
  budgetLedger, projects, assistantTriage, dshModelSync, ensureFreshSubscription, getSessionPersistence,
  buildSnapshot, getNotifyService = null, isDisposed = () => false, logger = null,
  imReplyTimeoutMs = IM_ASSISTANT_REPLY_TIMEOUT_MS,
} = {}) {
  const imRateMap = new Map();
  const activeReplyWaiters = new Set();
  const checkImRate = actorKey => {
    const nowMs = Date.now();
    const list = (imRateMap.get(actorKey) ?? []).filter(t => nowMs - t < IM_ASSISTANT_WINDOW_MS);
    if (list.length >= IM_ASSISTANT_MAX_PER_MIN) {
      throw new StudioError('im-rate-limited', `IM /assistant rate limit exceeded (max ${IM_ASSISTANT_MAX_PER_MIN}/min)`);
    }
    list.push(nowMs);
    imRateMap.set(actorKey, list);
    if (imRateMap.size > 200) imRateMap.delete(imRateMap.keys().next().value);
  };

  /** Pre-subscribe to resident session turn events before followup so replies push back to the originating IM channel (Wave C2). */
  const prepareImReplyWatcher = ({ principal, residentSid, channelId, chatId }) => {
    const notifySvc = typeof getNotifyService === 'function' ? getNotifyService() : null;
    if (!channelId || !residentSid || typeof ctx?.on !== 'function' || typeof notifySvc?.sendChannelTextReply !== 'function') {
      return null;
    }
    if (activeReplyWaiters.size >= IM_ASSISTANT_MAX_WAITERS) return null;
    let messageId = null;
    let activeTurn = null;
    let matchedTurn = null;
    let latestText = '';
    let settled = false;
    let timer = null;
    const buffered = [];
    const unsubs = [];

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      for (const fn of unsubs.splice(0)) {
        try { fn(); } catch (err) { logger?.debug?.('agent-studio: IM reply waiter unsub failed: %s', err?.message ?? err); }
      }
      activeReplyWaiters.delete(cleanup);
    };

    const pushReply = replyText => {
      if (isDisposed()) return;
      const svc = typeof getNotifyService === 'function' ? getNotifyService() : null;
      if (typeof svc?.sendChannelTextReply !== 'function') return;
      void svc.sendChannelTextReply(principal, channelId, { text: replyText, chatId: chatId || '' })
        .catch(err => logger?.warn?.('agent-studio: IM /assistant reply push failed: %s', err?.message ?? err));
    };

    const handleSessionEvent = (session, event) => {
      if (settled || !session || String(session.id) !== String(residentSid) || !event?.type) return;
      if (event.type === 'turn/start' || event.type === 'step/start') {
        if (event.data?.turn !== undefined) activeTurn = event.data.turn;
        return;
      }
      if (event.type === 'user/message') {
        if (messageId && event.data?.id === messageId) matchedTurn = activeTurn ?? event.data?.turn ?? 0;
        return;
      }
      if (event.type === 'assistant/message') {
        const turn = event.data?.turn ?? activeTurn;
        if (matchedTurn !== null && turn === matchedTurn) {
          const txt = extractAssistantTextBlocks(event.data?.message);
          if (txt) latestText = txt;
        }
        return;
      }
      if (event.type === 'turn/end') {
        const turn = event.data?.turn ?? activeTurn;
        if (matchedTurn !== null && turn === matchedTurn) {
          const kind = event.data?.reason?.kind ?? 'completed';
          cleanup();
          if (kind === 'completed' || kind === 'max-tokens') {
            pushReply(latestText || 'Resident Assistant completed with no text reply — open Studio for details.');
          } else {
            pushReply(`Resident Assistant turn ended (${kind}) — open Studio for details.`);
          }
        }
      }
    };

    unsubs.push(ctx.on('session/event', (session, event) => {
      if (settled) return;
      if (!messageId) {
        if (session && String(session.id) === String(residentSid) && buffered.length < 64) buffered.push([session, event]);
        return;
      }
      handleSessionEvent(session, event);
    }, { global: true }));

    unsubs.push(ctx.on('agent/inbox/discarded', (session, info) => {
      if (settled || !messageId) return;
      const discardedId = info?.id ?? info?.messageId ?? info?.message?.id;
      if (session && String(session.id) === String(residentSid) && discardedId === messageId) {
        cleanup();
        pushReply('Resident Assistant request was cancelled before execution.');
      }
    }, { global: true }));

    unsubs.push(ctx.on('session/disposed', session => {
      if (!settled && session && String(session.id) === String(residentSid)) cleanup();
    }, { global: true }));

    activeReplyWaiters.add(cleanup);
    return {
      bind(msgId) {
        if (settled || !msgId) { cleanup(); return false; }
        messageId = msgId;
        timer = setTimeout(() => {
          if (settled) return;
          cleanup();
          const sec = Math.max(1, Math.round(imReplyTimeoutMs / 1000));
          pushReply(`Resident Assistant is still working (${sec}s wait exceeded); open Studio/PWA for the full reply.`);
        }, Math.max(100, Number(imReplyTimeoutMs) || IM_ASSISTANT_REPLY_TIMEOUT_MS));
        timer.unref?.();
        for (const [s, ev] of buffered.splice(0)) handleSessionEvent(s, ev);
        return true;
      },
      cancel: cleanup,
    };
  };

  return {
    dispose() {
      for (const fn of [...activeReplyWaiters]) fn();
      activeReplyWaiters.clear();
    },
    getStatus: principal => buildSnapshot(principal).summary,
    listRuns: principal => ({
      runs: typeof coordinator?.list === 'function' ? coordinator.list(principal) : [],
      workspaces: typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: true }) : [],
    }),
    dispatchRun: (principal, req) => dispatchAgentRpc('agent.dispatch', req, undefined, principal, {
      coordinator, runLineage, hosts, workspaces, profiles, daemons, store, budgetLedger, projects, dshModelSync, ensureFreshSubscription,
    }),
    askRun: (principal, { op_id, run_id, text }) => coordinator.controlAgentRun(principal, { op_id, run_id, command: 'input', text }),
    cancelRun: (principal, { op_id, run_id, reason }) => coordinator.controlAgentRun(principal, { op_id, run_id, command: 'interrupt', reason }),
    getDigest: principal => buildDigestWithBudget(principal, { assistantTriage, budgetLedger, maxItems: 8 }),
    listTriage: principal => assistantTriage?.listTriage?.(principal, { state: 'open', limit: 10 }) ?? [],
    listCheckpoints: principal => assistantTriage?.listCheckpoints?.(principal, { state: 'sleeping_awaiting_human', limit: 10 }) ?? [],
    askAssistant: async (principal, { op_id, message, actorUserId, channel_id = '', chat_id = '' }) => {
      checkImRate(`${principal}:${actorUserId || 'owner'}`);
      let residentSid = getResidentAssistantSessionId(store, principal);
      if (!residentSid && ctx) {
        try {
          const home = await ensureResidentAssistantHome(principal, { ctx, workspaces, store, getSessionPersistence });
          residentSid = home?.session_id ?? null;
        } catch (err) {
          console.warn('agent-studio: IM /assistant auto-adopt home skipped:', err?.message ?? err);
        }
      }
      const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
      if (residentSid && controller && typeof controller.resolveAgent === 'function') {
        await assertResidentTargetSafeAsync(ctx, residentSid, { sessionPersistence: getSessionPersistence });
        const watcher = prepareImReplyWatcher({ principal, residentSid, channelId: channel_id, chatId: chat_id });
        try {
          const res = await deliverSessionFollowup({
            ctx, router, workspaces, projects, store, principal,
            sessionPersistence: getSessionPersistence,
            targetSessionId: residentSid,
            requireResidentTarget: true,
            message: `[IM /assistant from ${actorUserId || 'owner'}]\n${message}`,
            actor: 'owner',
          });
          if (watcher && res?.queued && res?.message_id) {
            const bound = watcher.bind(res.message_id);
            return { ...res, reply_pending: bound };
          }
          watcher?.cancel();
          return res;
        } catch (err) {
          watcher?.cancel();
          console.warn('agent-studio: IM /assistant direct followup fallback to triage:', err?.message ?? err);
        }
      }
      if (assistantTriage) {
        await assistantTriage.ingestEvent(principal, {
          source_kind: 'manual',
          dedupe_key: op_id ? `im-asst:${op_id}` : undefined,
          title: `IM Assistant request: ${String(message).slice(0, 100)}`,
          payload: String(message).slice(0, 2000),
        });
        return {
          queued: false,
          note: 'No live Resident Assistant session yet — saved to your Triage inbox. Open Personal Assistant in Desktop to pick it up.',
        };
      }
      return { queued: false, note: 'Resident Assistant is unavailable.' };
    },
  };
}

export function attachAssistantProactivePush({
  principal, store, assistantTriage, workflowEngine, budgetLedger, notifyService, logger, isDisposed = () => false,
} = {}) {
  const unsubs = [];
  let started = false;
  const scheduler = (store && assistantTriage && typeof notifyService?.notifyAssistantEvent === 'function')
    ? createDigestPushScheduler({
      store,
      principal,
      buildDigest: p => buildDigestWithBudget(p, { assistantTriage, budgetLedger, workflowEngine, maxItems: 10 }),
      notifyAssistantEvent: (p, ev) => notifyService.notifyAssistantEvent(p, ev),
      logger,
    })
    : null;

  const notifyUrgentTriage = item => {
    if (isDisposed() || !item || item.priority !== 'urgent' || typeof notifyService?.notifyAssistantEvent !== 'function') return;
    if (String(item.dedupe_key ?? '').startsWith('wf:workflow_sleeping:')) return;
    void notifyService.notifyAssistantEvent(principal, {
      type: 'urgent_triage',
      dedupe_key: `triage:${item.triage_id}`,
      triage_id: item.triage_id,
      title: `Urgent: ${item.title}`,
      summary: item.summary || item.suggested_action || item.title,
    }).catch(err => logger?.warn?.('agent-studio: urgent triage notify failed: %s', err?.message ?? err));
  };

  return {
    notifyUrgentTriage,
    start: () => {
      if (started) return;
      started = true;
      if (typeof workflowEngine?.onEvent === 'function' && typeof notifyService?.notifyAssistantEvent === 'function') {
        unsubs.push(workflowEngine.onEvent(ev => {
          if (isDisposed() || ev?.type !== 'workflow_sleeping') return;
          void notifyService.notifyAssistantEvent(principal, {
            type: 'checkpoint_parked',
            dedupe_key: `cp:${ev.checkpoint_id || ev.workflow_run_id}`,
            checkpoint_id: ev.checkpoint_id ?? null,
            title: `Overnight Checkpoint: ${ev.title || ev.stage_id || ev.workflow_run_id}`,
            summary: `Workflow ${ev.workflow_run_id} parked at "${ev.stage_id || 'human_gate'}". Review in Studio or Mobile PWA before resuming.`,
          }).catch(err => logger?.warn?.('agent-studio: checkpoint parked notify failed: %s', err?.message ?? err));
        }));
      }
      scheduler?.start();
    },
    stop: () => {
      started = false;
      scheduler?.stop();
      for (const fn of unsubs.splice(0)) {
        try { fn(); } catch (err) { logger?.debug?.('agent-studio: assistant push unsub skipped: %s', err?.message ?? err); }
      }
    },
  };
}
