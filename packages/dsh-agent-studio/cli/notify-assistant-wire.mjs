// Control-plane wiring for Layer 1 Proactive Notifications, Scheduled Morning Digest & IM Assistant Commands (Q14, Q17, I17).
// Extracted from owner-events-wire.mjs to keep both modules compact (<= 450 lines, N2).
import { createDigestPushScheduler } from '../../agent-studio-extensions/index.mjs';
import { StudioError } from '../store.mjs';
import { dispatchAgentRpc } from './agent-wait.mjs';
import { deliverSessionFollowup } from './assistant-dsh-bridge.mjs';
import { assertResidentTargetSafeAsync, getResidentAssistantSessionId } from './assistant-home.mjs';

const IM_ASSISTANT_WINDOW_MS = 60_000;
const IM_ASSISTANT_MAX_PER_MIN = 10;

export function buildDigestWithBudget(principal, { assistantTriage, budgetLedger, project_id = null, maxItems = 10 } = {}) {
  if (!assistantTriage) return null;
  const ledgerSpend = budgetLedger?.getLedgerSpend?.(principal, { project_id });
  const remoteSpend = budgetLedger?.getRemoteRunSpend?.(principal, { project_id });
  const budgetSummary = (ledgerSpend || remoteSpend)
    ? { today_usd: Math.round(((ledgerSpend?.today_usd ?? 0) + (remoteSpend?.today_usd ?? 0)) * 1e6) / 1e6 }
    : null;
  return assistantTriage.buildMorningDigest(principal, { project_id, maxItems, budgetSummary });
}

export function createNotifyCommandHost({
  ctx, router, store, hosts, workspaces, profiles, daemons, coordinator, runLineage,
  budgetLedger, projects, assistantTriage, ensureFreshSubscription, getSessionPersistence,
  buildSnapshot,
} = {}) {
  const imRateMap = new Map();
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
  return {
    getStatus: principal => buildSnapshot(principal).summary,
    listRuns: principal => ({
      runs: typeof coordinator?.list === 'function' ? coordinator.list(principal) : [],
      workspaces: typeof workspaces?.list === 'function' ? workspaces.list(principal, { include_failed: true }) : [],
    }),
    dispatchRun: (principal, req) => dispatchAgentRpc('agent.dispatch', req, undefined, principal, {
      coordinator, runLineage, workspaces, profiles, daemons, store, budgetLedger, projects, ensureFreshSubscription,
    }),
    askRun: (principal, { op_id, run_id, text }) => coordinator.controlAgentRun(principal, { op_id, run_id, command: 'input', text }),
    cancelRun: (principal, { op_id, run_id, reason }) => coordinator.controlAgentRun(principal, { op_id, run_id, command: 'interrupt', reason }),
    getDigest: principal => buildDigestWithBudget(principal, { assistantTriage, budgetLedger, maxItems: 8 }),
    listTriage: principal => assistantTriage?.listTriage?.(principal, { state: 'open', limit: 10 }) ?? [],
    listCheckpoints: principal => assistantTriage?.listCheckpoints?.(principal, { state: 'sleeping_awaiting_human', limit: 10 }) ?? [],
    askAssistant: async (principal, { op_id, message, actorUserId }) => {
      checkImRate(`${principal}:${actorUserId || 'owner'}`);
      const residentSid = getResidentAssistantSessionId(store, principal);
      const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
      if (residentSid && controller && typeof controller.resolveAgent === 'function') {
        await assertResidentTargetSafeAsync(ctx, residentSid, { sessionPersistence: getSessionPersistence });
        try {
          return await deliverSessionFollowup({
            ctx, router, workspaces, projects, store, principal,
            sessionPersistence: getSessionPersistence,
            targetSessionId: residentSid,
            requireResidentTarget: true,
            message: `[IM /assistant from ${actorUserId || 'owner'}]\n${message}`,
            actor: 'owner',
          });
        } catch (err) {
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
      buildDigest: p => buildDigestWithBudget(p, { assistantTriage, budgetLedger, maxItems: 10 }),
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
