// Phase B · M6 Autopilot Scheduler, Webhook Ingress & Coder->Verifier Orchestrator (I15, I16, F13).
import { EnvironmentState, HostState, StudioError, id, now, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  AUTOPILOT_LIMITS, AutopilotRuleState, AutopilotRunState, AutopilotTriggerKind,
} from './constants.mjs';
import {
  ACTIVE_AUTOPILOT_RUN_STATES, cleanupAutopilotVerifier, formatRuleRow, formatRunRow,
  insertAutopilotRunAtomic, normalizeRuleInput, recoverOrphanedAutopilotRuns,
} from './autopilot-helpers.mjs';
import { evaluateCronTick } from './cron-parser.mjs';
import { evaluateWebhookFilter, extractAndSanitizeWebhookPayload, verifyEventMatchesPayload, verifyWebhookRequest } from './webhook-guard.mjs';
import { runReadOnlyVerifier } from './verifier-runner.mjs';
import { executeAutopilotRun } from './autopilot-executor.mjs';
import { resolveAutopilotWorkflowId } from './autopilot-workflow-bridge.mjs';

export class AutopilotService {
  #store; #hosts; #workspaces; #profiles; #daemons; #coordinator; #credentials; #getCentralOrigin; #logger; #budgetGuard; #dispatchRun; #assertHostAllowed; #workflowEngine;
  #listeners = new Set();
  #activeTasks = new Map();
  #deniedAuditAt = new Map();
  #cronTimer = null;
  #pruneTimer = null;
  #wfUnsub = null;
  #maxGlobalConcurrent;
  #tickMs;
  #cronTickInFlight = false;
  #disposed = false;

  constructor({
    store, hosts, workspaces, profiles, daemons, coordinator, credentials,
    getCentralOrigin = () => '', logger = console, budgetGuard = null,
    dispatchRun = null, assertHostAllowed = null, workflowEngine = null,
    maxGlobalConcurrent = AUTOPILOT_LIMITS.defaultGlobalConcurrent,
    tickMs = 15_000,
  }) {
    this.#store = store;
    this.#hosts = hosts;
    this.#workspaces = workspaces;
    this.#profiles = profiles;
    this.#daemons = daemons;
    this.#coordinator = coordinator;
    this.#credentials = credentials;
    this.#getCentralOrigin = getCentralOrigin;
    this.#logger = logger;
    this.#budgetGuard = budgetGuard;
    this.#dispatchRun = typeof dispatchRun === 'function' ? dispatchRun : null;
    this.#assertHostAllowed = typeof assertHostAllowed === 'function' ? assertHostAllowed : null;
    this.#workflowEngine = workflowEngine ?? null;
    this.#wfUnsub = null;
    this.#maxGlobalConcurrent = Math.min(Math.max(1, Number(maxGlobalConcurrent) || AUTOPILOT_LIMITS.defaultGlobalConcurrent), AUTOPILOT_LIMITS.maxGlobalConcurrent);
    this.#tickMs = Math.max(1000, Number(tickMs) || 15_000);
  }

  onEvent(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(ev) {
    for (const fn of this.#listeners) { try { fn(ev); } catch { /* ignore */ } }
  }

  recoverOrphanedRuns() {
    if (this.#disposed) return 0;
    return recoverOrphanedAutopilotRuns({
      store: this.#store, activeTasks: this.#activeTasks, daemons: this.#daemons,
      coordinator: this.#coordinator, workflowEngine: this.#workflowEngine, logger: this.#logger, nowFn: now, emit: ev => this.#emit(ev),
    });
  }

  start() {
    if (this.#disposed || this.#cronTimer) return;
    const onErr = err => this.#logger?.warn?.('autopilot cron tick failed: %s', err?.message ?? err);
    const runPrune = () => {
      if (this.#disposed) return;
      try { this.pruneOldRuns(); }
      catch (err) { this.#logger?.warn?.('autopilot pruneOldRuns failed: %s', err?.message ?? err); }
    };
    runPrune();
    try { this.recoverOrphanedRuns(); }
    catch (err) { this.#logger?.warn?.('autopilot recoverOrphanedRuns failed: %s', err?.message ?? err); }
    if (typeof this.#workflowEngine?.onEvent === 'function' && !this.#wfUnsub) {
      this.#wfUnsub = this.#workflowEngine.onEvent(ev => {
        if (ev?.type === 'workflow_completed' || ev?.type === 'workflow_failed' || ev?.type === 'workflow_cancelled' || ev?.type === 'workflow_sleeping') {
          try { this.recoverOrphanedRuns(); }
          catch (err) { this.#logger?.warn?.('autopilot workflow settle failed: %s', err?.message ?? err); }
        }
      });
    }
    this.#pruneTimer = setInterval(runPrune, 6 * 3_600_000);
    this.#pruneTimer.unref?.();
    void this.tickCron(Date.now()).catch(onErr);
    this.#cronTimer = setInterval(() => { void this.tickCron(Date.now()).catch(onErr); }, this.#tickMs);
    this.#cronTimer.unref?.();
  }

  stop() {
    this.#disposed = true;
    if (this.#wfUnsub) { try { this.#wfUnsub(); } catch { /* ignore */ } this.#wfUnsub = null; }
    if (this.#cronTimer) { clearInterval(this.#cronTimer); this.#cronTimer = null; }
    if (this.#pruneTimer) { clearInterval(this.#pruneTimer); this.#pruneTimer = null; }
    for (const ctrl of this.#activeTasks.values()) { try { ctrl.abort(); } catch { /* ignore */ } }
    this.#activeTasks.clear();
  }

  #rawRule(principal, ruleId) {
    const row = this.#store.db.prepare('SELECT * FROM autopilot_rules WHERE rule_id=? AND principal_id=? AND state!=?').get(ruleId, principal, AutopilotRuleState.removed);
    requireThat(Boolean(row), 'autopilot-rule-not-found', `autopilot rule ${ruleId} not found`);
    return row;
  }

  #validateTargets(principal, spec) {
    if (spec.target_env_id) {
      const ws = this.#workspaces.get(principal, spec.target_env_id);
      requireThat(ws.state !== EnvironmentState.removed, 'environment-removed', `environment ${spec.target_env_id} is removed`);
    }
    if (spec.target_host_id) {
      const h = this.#hosts.get(principal, spec.target_host_id);
      requireThat(h.state !== HostState.removed, 'host-removed', `host ${spec.target_host_id} is removed`);
    }
  }

  createRule(principal, input) {
    const spec = normalizeRuleInput(input);
    this.#validateTargets(principal, spec);
    const ruleId = id('ap');
    const ts = now();
    const initialState = input.paused === true ? AutopilotRuleState.paused : AutopilotRuleState.enabled;
    try {
      this.#store.db.prepare(`
        INSERT INTO autopilot_rules(
          rule_id,principal_id,name,trigger_kind,schedule_expr,timezone,
          webhook_provider,webhook_secret_ref,filter_json,target_host_id,target_repo_root,target_env_id,
          template_kind,template_json,approval_timeout_sec,approval_on_timeout,
          max_concurrent_runs,daily_run_cap,min_interval_sec,state,consecutive_failures,
          next_run_at,last_run_at,error_code,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,NULL,NULL,?,?)
      `).run(
        ruleId, principal, spec.name, spec.trigger_kind, spec.schedule_expr, spec.timezone,
        spec.webhook_provider, spec.webhook_secret_ref, JSON.stringify(spec.filter),
        spec.target_host_id, spec.target_repo_root, spec.target_env_id,
        spec.template_kind, JSON.stringify(spec.template), spec.approval_timeout_sec, spec.approval_on_timeout,
        spec.max_concurrent_runs, spec.daily_run_cap, spec.min_interval_sec,
        initialState, spec.next_run_at, ts, ts,
      );
    } catch (err) {
      if (String(err?.message ?? '').includes('UNIQUE')) throw new StudioError('duplicate-autopilot-name', `autopilot rule "${spec.name}" already exists`);
      throw err;
    }
    const created = this.getRule(principal, ruleId);
    this.#store.audit(principal, 'autopilot.create', ruleId, initialState, { trigger_kind: spec.trigger_kind, template_kind: spec.template_kind });
    this.#emit({ type: 'rule_created', rule_id: ruleId, rule: created });
    return created;
  }

  updateRule(principal, ruleId, patch) {
    const prev = formatRuleRow(this.#rawRule(principal, ruleId), this.#getCentralOrigin());
    const spec = normalizeRuleInput(patch, prev);
    this.#validateTargets(principal, spec);
    const ts = now();
    this.#store.db.prepare(`
      UPDATE autopilot_rules SET
        name=?,trigger_kind=?,schedule_expr=?,timezone=?,webhook_provider=?,webhook_secret_ref=?,
        filter_json=?,target_host_id=?,target_repo_root=?,target_env_id=?,template_kind=?,template_json=?,
        approval_timeout_sec=?,approval_on_timeout=?,max_concurrent_runs=?,daily_run_cap=?,min_interval_sec=?,
        next_run_at=?,updated_at=?
      WHERE rule_id=? AND principal_id=? AND state!=?
    `).run(
      spec.name, spec.trigger_kind, spec.schedule_expr, spec.timezone, spec.webhook_provider, spec.webhook_secret_ref,
      JSON.stringify(spec.filter), spec.target_host_id, spec.target_repo_root, spec.target_env_id, spec.template_kind, JSON.stringify(spec.template),
      spec.approval_timeout_sec, spec.approval_on_timeout, spec.max_concurrent_runs, spec.daily_run_cap, spec.min_interval_sec,
      spec.next_run_at, ts, ruleId, principal, AutopilotRuleState.removed,
    );
    const updated = this.getRule(principal, ruleId);
    this.#store.audit(principal, 'autopilot.update', ruleId, updated.state, {});
    this.#emit({ type: 'rule_updated', rule_id: ruleId, rule: updated });
    return updated;
  }

  getRule(principal, ruleId) {
    return formatRuleRow(this.#rawRule(principal, ruleId), this.#getCentralOrigin());
  }

  listRules(principal) {
    const rows = this.#store.db.prepare('SELECT * FROM autopilot_rules WHERE principal_id=? AND state!=? ORDER BY created_at DESC').all(principal, AutopilotRuleState.removed);
    const origin = this.#getCentralOrigin();
    return rows.map(r => formatRuleRow(r, origin));
  }

  pauseRule(principal, ruleId, errorCode = null) {
    this.#rawRule(principal, ruleId);
    this.#store.db.prepare('UPDATE autopilot_rules SET state=?, error_code=?, updated_at=? WHERE rule_id=? AND principal_id=? AND state!=?').run(
      AutopilotRuleState.paused, errorCode, now(), ruleId, principal, AutopilotRuleState.removed,
    );
    const rule = this.getRule(principal, ruleId);
    this.#store.audit(principal, 'autopilot.pause', ruleId, AutopilotRuleState.paused, { error_code: errorCode });
    this.#emit({ type: 'rule_paused', rule_id: ruleId, rule });
    return rule;
  }

  resumeRule(principal, ruleId) {
    const prev = formatRuleRow(this.#rawRule(principal, ruleId), this.#getCentralOrigin());
    let nextRunAt = prev.next_run_at;
    if (prev.trigger_kind === AutopilotTriggerKind.cron && prev.schedule_expr) {
      nextRunAt = evaluateCronTick({ scheduleExpr: prev.schedule_expr, timezone: prev.timezone, nextRunAtMs: null }).nextRunAtMs;
    }
    this.#store.db.prepare('UPDATE autopilot_rules SET state=?, consecutive_failures=0, error_code=NULL, next_run_at=?, updated_at=? WHERE rule_id=? AND principal_id=? AND state!=?').run(
      AutopilotRuleState.enabled, nextRunAt, now(), ruleId, principal, AutopilotRuleState.removed,
    );
    const rule = this.getRule(principal, ruleId);
    this.#store.audit(principal, 'autopilot.resume', ruleId, AutopilotRuleState.enabled, {});
    this.#emit({ type: 'rule_resumed', rule_id: ruleId, rule });
    return rule;
  }

  removeRule(principal, ruleId) {
    this.#rawRule(principal, ruleId);
    this.#store.db.prepare('UPDATE autopilot_rules SET state=?, updated_at=? WHERE rule_id=? AND principal_id=?').run(
      AutopilotRuleState.removed, now(), ruleId, principal,
    );
    const liveRuns = this.#store.db.prepare(
      'SELECT ap_run_id FROM autopilot_runs WHERE rule_id=? AND principal_id=? AND state IN (?,?,?,?)',
    ).all(ruleId, principal, AutopilotRunState.queued, AutopilotRunState.coding, AutopilotRunState.verifying, AutopilotRunState.awaitingHuman);
    for (const r of liveRuns) {
      void this.cancelRun(principal, r.ap_run_id).catch(err => this.#logger?.warn?.('autopilot removeRule cancelRun %s skipped: %s', r.ap_run_id, err?.message ?? err));
    }
    this.#store.audit(principal, 'autopilot.remove', ruleId, AutopilotRuleState.removed, { cancelled_runs: liveRuns.length });
    this.#emit({ type: 'rule_removed', rule_id: ruleId });
    return { rule_id: ruleId, removed: true };
  }

  /** Automatically pause active rules targeting a removed host or environment (K4). */
  pauseForTargetRemoval({ hostId, environmentId }) {
    const ts = now();
    if (hostId) {
      const rows = this.#store.db.prepare('SELECT rule_id, principal_id FROM autopilot_rules WHERE target_host_id=? AND state=?').all(hostId, AutopilotRuleState.enabled);
      for (const r of rows) this.pauseRule(r.principal_id, r.rule_id, 'target-host-removed');
    }
    if (environmentId) {
      const rows = this.#store.db.prepare('SELECT rule_id, principal_id FROM autopilot_rules WHERE target_env_id=? AND state=?').all(environmentId, AutopilotRuleState.enabled);
      for (const r of rows) this.pauseRule(r.principal_id, r.rule_id, 'target-environment-removed');
    }
    void ts;
  }

  listRuns(principal, { rule_id, limit = 50 } = {}) {
    const cap = Math.min(Math.max(1, Number(limit) || 50), 200);
    const rows = rule_id
      ? this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE principal_id=? AND rule_id=? ORDER BY created_at DESC LIMIT ?').all(principal, rule_id, cap)
      : this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE principal_id=? ORDER BY created_at DESC LIMIT ?').all(principal, cap);
    return rows.map(formatRunRow);
  }

  #auditDeniedThrottled(principal, target, detail, nowMs = Date.now()) {
    const key = `${target}:${detail?.reason ?? 'denied'}`;
    const last = this.#deniedAuditAt.get(key) ?? 0;
    if (nowMs - last < 60_000) return;
    if (this.#deniedAuditAt.size > 512) this.#deniedAuditAt.clear();
    this.#deniedAuditAt.set(key, nowMs);
    this.#store.audit(principal, 'autopilot.webhook', target, 'denied', detail);
  }

  #insertRunAtomic(rule, opts) {
    if (this.#workflowEngine) {
      try { this.recoverOrphanedRuns(); }
      catch (err) { this.#logger?.warn?.('autopilot pre-quota sync failed: %s', err?.message ?? err); }
    }
    return insertAutopilotRunAtomic({
      store: this.#store, rule, maxGlobalConcurrent: this.#maxGlobalConcurrent, idFn: id, ...opts,
    });
  }

  /** Handle signed inbound POST /agent-studio/webhooks/:rule_id as role=automation (I5, I16, F13). */
  async handleWebhook({ ruleId, headers, rawBody, nowMs = Date.now() }) {
    if (this.#disposed) return { status: 503, body: { ok: false, error: 'service-disposed' } };
    const rawRow = this.#store.db.prepare('SELECT * FROM autopilot_rules WHERE rule_id=? AND state=? AND trigger_kind=?').get(ruleId, AutopilotRuleState.enabled, AutopilotTriggerKind.webhook);
    if (!rawRow) {
      this.#auditDeniedThrottled(this.#store.principal, String(ruleId).slice(0, 80), { actor: 'automation', reason: 'rule-unavailable' }, nowMs);
      return { status: 401, body: { ok: false, error: 'unauthorized' } };
    }
    const rule = formatRuleRow(rawRow, this.#getCentralOrigin());
    const credProvider = typeof this.#credentials === 'function' ? this.#credentials() : this.#credentials;
    let secret = null;
    try {
      const r = credProvider ? await credProvider.resolve(rule.webhook_secret_ref) : null;
      secret = typeof r === 'string' ? r : (typeof r?.value === 'string' ? r.value : null);
    } catch { secret = null; }
    if (this.#disposed) return { status: 503, body: { ok: false, error: 'service-disposed' } };
    const verified = verifyWebhookRequest({ provider: rule.webhook_provider, secret, headers, rawBody, ruleId: rule.rule_id, nowMs });
    if (!verified.ok) {
      this.#auditDeniedThrottled(rule.principal_id, rule.rule_id, { actor: 'automation', reason: verified.reason }, nowMs);
      return { status: 401, body: { ok: false, error: 'unauthorized' } };
    }
    let parsedPayload;
    try { parsedPayload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '')); }
    catch { return { status: 400, body: { ok: false, error: 'invalid-json' } }; }
    if (!verifyEventMatchesPayload(rule.webhook_provider, verified.event, parsedPayload)) {
      this.#auditDeniedThrottled(rule.principal_id, rule.rule_id, { actor: 'automation', reason: 'event-payload-mismatch' }, nowMs);
      return { status: 401, body: { ok: false, error: 'unauthorized' } };
    }
    const extracted = extractAndSanitizeWebhookPayload({ provider: rule.webhook_provider, event: verified.event, payload: parsedPayload, secrets: secret ? [secret] : [] });
    const decision = evaluateWebhookFilter(rule.filter, { provider: rule.webhook_provider, ...extracted });
    if (decision.disposition === 'ignored') {
      this.#store.audit(rule.principal_id, 'autopilot.webhook', rule.rule_id, 'ignored', { actor: 'automation', delivery_id: verified.deliveryId, reason: decision.reason });
      return { status: 202, body: { ok: true, ignored: true, reason: decision.reason } };
    }
    // Bind GitHub/GitLab dedup to body hash as well so replayed signed bodies with mutated unsigned delivery headers cannot bypass dedup (EXT-SEC-03).
    const useBodyDedup = rule.webhook_provider !== 'generic_signed' && Boolean(verified.bodySha256);
    const triggerKey = useBodyDedup ? `body:${verified.bodySha256.slice(0, 32)}` : `delivery:${verified.deliveryId}`;
    const altTriggerKey = useBodyDedup ? `delivery:${verified.deliveryId}` : null;
    const heldForHuman = decision.disposition === AutopilotRunState.awaitingHuman;
    const initialState = heldForHuman ? AutopilotRunState.awaitingHuman : AutopilotRunState.queued;
    const inserted = this.#insertRunAtomic(rule, {
      triggerKind: AutopilotTriggerKind.webhook, triggerKey, altTriggerKey, initialState,
      summary: extracted.framedPromptBlock, errorCode: heldForHuman ? decision.reason : null, nowMs, requireEnabled: true,
    });
    if (inserted.deduplicated) return { status: 202, body: { ok: true, deduplicated: true, ap_run_id: inserted.run.ap_run_id } };
    if (!inserted.inserted) {
      if (inserted.code === 'autopilot-rule-paused' || inserted.code === 'autopilot-rule-not-found') {
        return { status: 401, body: { ok: false, error: 'unauthorized' } };
      }
      this.#store.audit(rule.principal_id, 'autopilot.webhook', rule.rule_id, 'rejected', { actor: 'automation', delivery_id: verified.deliveryId, code: inserted.code, reason: inserted.reason });
      return { status: 429, body: { ok: false, error: inserted.code, reason: inserted.reason } };
    }
    this.#store.audit(rule.principal_id, 'autopilot.webhook', rule.rule_id, initialState, { actor: 'automation', ap_run_id: inserted.run.ap_run_id, delivery_id: verified.deliveryId, sender: extracted.sender, event: extracted.eventKey });
    this.#emit({ type: initialState === AutopilotRunState.awaitingHuman ? 'run_awaiting_human' : 'run_queued', rule_id: rule.rule_id, run: inserted.run });
    if (initialState === AutopilotRunState.queued) this.#launchRun(inserted.run.ap_run_id, { contextBlock: extracted.framedPromptBlock });
    return { status: 202, body: { ok: true, ap_run_id: inserted.run.ap_run_id, state: inserted.run.state } };
  }

  /** Advance Cron rules with skip-misfire protection on restart (I16) and re-entrancy guard (DistSys-P2-1). */
  async tickCron(nowMs = Date.now()) {
    if (this.#disposed || this.#cronTickInFlight) return [];
    this.#cronTickInFlight = true;
    try {
      const rows = this.#store.db.prepare('SELECT * FROM autopilot_rules WHERE state=? AND trigger_kind=?').all(AutopilotRuleState.enabled, AutopilotTriggerKind.cron);
      const fired = [];
      for (const row of rows) {
        let tick;
        try {
          tick = evaluateCronTick({ scheduleExpr: row.schedule_expr, timezone: row.timezone, nextRunAtMs: row.next_run_at, nowMs });
        } catch (err) {
          this.pauseRule(row.principal_id, row.rule_id, 'invalid-cron');
          void err;
          continue;
        }
        if (tick.action === 'wait') continue;
        this.#store.db.prepare('UPDATE autopilot_rules SET next_run_at=?, updated_at=? WHERE rule_id=?').run(tick.nextRunAtMs, new Date(nowMs).toISOString(), row.rule_id);
        if (tick.action === 'skip_misfire') {
          this.#store.audit(row.principal_id, 'autopilot.misfire_skipped', row.rule_id, 'skipped', { actor: 'automation', missed_at: tick.missedAtMs, next_run_at: tick.nextRunAtMs });
          continue;
        }
        if (tick.action === 'fire') {
          const res = this.#insertRunAtomic(row, { triggerKind: AutopilotTriggerKind.cron, triggerKey: tick.triggerKey, initialState: AutopilotRunState.queued, nowMs });
          if (res.inserted) {
            this.#store.audit(row.principal_id, 'autopilot.cron', row.rule_id, AutopilotRunState.queued, { actor: 'automation', ap_run_id: res.run.ap_run_id, trigger_key: tick.triggerKey });
            this.#emit({ type: 'run_queued', rule_id: row.rule_id, run: res.run });
            fired.push(res.run);
            this.#launchRun(res.run.ap_run_id);
          }
        }
      }
      return fired;
    } finally {
      this.#cronTickInFlight = false;
    }
  }

  /** Manually trigger a rule or release a held awaiting_human webhook run (owner/orchestrator). */
  async triggerManual(principal, { rule_id, ap_run_id, context = '' } = {}) {
    if (ap_run_id) {
      const { held, updated } = this.#store.transaction(() => {
        const cur = this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=? AND principal_id=?').get(ap_run_id, principal);
        requireThat(Boolean(cur), 'autopilot-run-not-found', `autopilot run ${ap_run_id} not found`);
        requireThat(cur.state === AutopilotRunState.awaitingHuman, 'invalid-state', 'only awaiting_human runs can be released');
        const ruleRow = this.#rawRule(principal, cur.rule_id);
        const [q1, q2, q3] = ACTIVE_AUTOPILOT_RUN_STATES;
        const active = this.#store.db.prepare('SELECT COUNT(*) AS n FROM autopilot_runs WHERE rule_id=? AND state IN (?,?,?)').get(ruleRow.rule_id, q1, q2, q3).n;
        requireThat(active < (ruleRow.max_concurrent_runs ?? 1), 'autopilot-quota-exceeded', 'rule concurrency limit reached');
        const upd = this.#store.db.prepare('UPDATE autopilot_runs SET state=?, error_code=NULL, finished_at=NULL WHERE ap_run_id=? AND state=?')
          .run(AutopilotRunState.queued, ap_run_id, AutopilotRunState.awaitingHuman);
        requireThat(upd.changes === 1, 'invalid-state', 'run state changed concurrently');
        return { held: cur, updated: formatRunRow(this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(ap_run_id)) };
      });
      this.#store.audit(principal, 'autopilot.release', ap_run_id, AutopilotRunState.queued, { rule_id: held.rule_id });
      this.#emit({ type: 'run_queued', rule_id: held.rule_id, run: updated });
      this.#launchRun(ap_run_id, { contextBlock: held.summary ?? '' });
      return updated;
    }
    const rule = formatRuleRow(this.#rawRule(principal, rule_id), this.#getCentralOrigin());
    const inserted = this.#insertRunAtomic(rule, {
      triggerKind: AutopilotTriggerKind.manual, triggerKey: `manual:${id('m')}`,
      initialState: AutopilotRunState.queued, summary: context ? String(context).slice(0, 4000) : null, ignoreCooldown: true,
    });
    requireThat(inserted.inserted, inserted.code ?? 'autopilot-quota-exceeded', inserted.reason ?? 'cannot trigger rule');
    this.#store.audit(principal, 'autopilot.trigger', rule.rule_id, AutopilotRunState.queued, { ap_run_id: inserted.run.ap_run_id });
    this.#emit({ type: 'run_queued', rule_id: rule.rule_id, run: inserted.run });
    this.#launchRun(inserted.run.ap_run_id, { contextBlock: context });
    return inserted.run;
  }

  async cancelRun(principal, apRunId) {
    const row = this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=? AND principal_id=?').get(apRunId, principal);
    requireThat(Boolean(row), 'autopilot-run-not-found', `autopilot run ${apRunId} not found`);
    this.#activeTasks.get(apRunId)?.abort();
    const linkedWfId = resolveAutopilotWorkflowId(this.#workflowEngine, principal, apRunId, row.summary);
    if (linkedWfId && typeof this.#workflowEngine?.cancelWorkflow === 'function') {
      await this.#workflowEngine.cancelWorkflow(principal, linkedWfId)
        .catch(err => this.#logger?.warn?.('autopilot cancel workflow %s skipped: %s', linkedWfId, err?.message ?? err));
    }
    if (row.coder_run_id && this.#coordinator?.controlAgentRun) {
      await this.#coordinator.controlAgentRun(principal, { op_id: `ap-cancel:${apRunId}:${row.coder_run_id}`, run_id: row.coder_run_id, command: 'interrupt' })
        .catch(err => this.#logger?.warn?.('autopilot cancel interrupt failed for %s: %s', apRunId, err?.message ?? err));
    }
    if (row.verifier_run_id || row.verifier_env_id) {
      const ruleRow = this.#store.db.prepare('SELECT target_host_id FROM autopilot_rules WHERE rule_id=?').get(row.rule_id);
      await cleanupAutopilotVerifier({
        daemons: this.#daemons, hostId: ruleRow?.target_host_id ?? null,
        verifierRunId: row.verifier_run_id, verifierEnvId: row.verifier_env_id, logger: this.#logger,
      });
    }
    const upd = this.#store.db.prepare('UPDATE autopilot_runs SET state=?, finished_at=? WHERE ap_run_id=? AND state IN (?,?,?,?)').run(
      AutopilotRunState.cancelled, now(), apRunId, AutopilotRunState.queued, AutopilotRunState.coding, AutopilotRunState.verifying, AutopilotRunState.awaitingHuman,
    );
    const updated = formatRunRow(this.#store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId));
    if (upd.changes === 1) {
      this.#store.audit(principal, 'autopilot.cancel_run', apRunId, AutopilotRunState.cancelled, {});
      this.#emit({ type: 'run_cancelled', rule_id: row.rule_id, run: updated });
    }
    return updated;
  }

  async runStandaloneVerifier(principal, input, { signal } = {}) {
    return runReadOnlyVerifier({
      store: this.#store, hosts: this.#hosts, workspaces: this.#workspaces,
      profiles: this.#profiles, daemons: this.#daemons, principal, budgetGuard: this.#budgetGuard,
      sourceEnvId: input.workspace_id, hostId: input.host_id, workspaceRoot: input.workspace_root,
      image: input.image, backend: input.backend ?? 'codex', model: input.model,
      prompt: input.prompt, approvalTimeoutSec: input.approval_timeout_sec,
      approvalOnTimeout: input.approval_on_timeout, retainOnFail: input.retain_on_fail === true,
      signal, onEvent: ev => this.#emit(ev),
    });
  }

  #launchRun(apRunId, opts = {}) {
    void this.executeRun(apRunId, opts).catch(err => this.#logger?.warn?.('autopilot executeRun %s rejected: %s', apRunId, err?.message ?? err));
  }

  /** Execute a queued AutopilotRun end-to-end (single_sandbox / verifier_only / coder_verifier). */
  executeRun(apRunId, opts = {}) {
    return executeAutopilotRun({
      store: this.#store, hosts: this.#hosts, workspaces: this.#workspaces,
      profiles: this.#profiles, daemons: this.#daemons, coordinator: this.#coordinator,
      getCentralOrigin: this.#getCentralOrigin, logger: this.#logger, activeTasks: this.#activeTasks,
      budgetGuard: this.#budgetGuard, dispatchRun: this.#dispatchRun, assertHostAllowed: this.#assertHostAllowed,
      workflowEngine: this.#workflowEngine, isDisposed: () => this.#disposed,
      pauseRule: (p, idArg, code) => this.pauseRule(p, idArg, code),
      emit: ev => this.#emit(ev),
    }, apRunId, opts);
  }

  pruneOldRuns(days = AUTOPILOT_LIMITS.runRetentionDays, nowMs = Date.now()) {
    const retentionDays = Number.isFinite(days) && days > 0 ? days : AUTOPILOT_LIMITS.runRetentionDays;
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
    const [q1, q2, q3] = ACTIVE_AUTOPILOT_RUN_STATES;
    return this.#store.db.prepare('DELETE FROM autopilot_runs WHERE state NOT IN (?,?,?) AND created_at < ?').run(q1, q2, q3, cutoff).changes;
  }
}
