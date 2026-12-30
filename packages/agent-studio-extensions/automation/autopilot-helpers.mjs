// Validation, normalization, and SQL row formatting helpers for M6 Autopilot rules & runs (I15, I16).
import { StudioError, requireThat, text } from '../../dsh-agent-studio/ext-sdk.mjs';
import { credentialRef } from '../../dsh-agent-studio/ext-sdk.mjs';
import {
  AUTOPILOT_LIMITS, ApprovalOnTimeout, AutopilotRuleState, AutopilotRunState,
  AutopilotTemplateKind, AutopilotTriggerKind, WebhookProvider,
} from './constants.mjs';
import { parseCron } from './cron-parser.mjs';
import { normalizeApprovalPolicy } from './verifier-runner.mjs';
import { WorkflowStatus, validateWorkflowInputs } from '../../agent-studio-assistant/index.mjs';

const VALID_TRIGGERS = new Set(Object.values(AutopilotTriggerKind));
const VALID_TEMPLATES = new Set(Object.values(AutopilotTemplateKind));
const VALID_WEBHOOK_PROVIDERS = new Set(Object.values(WebhookProvider));
const VALID_BACKENDS = new Set(['dsh', 'claude-code', 'codex', 'agy', 'opencode']);
const PLAYBOOK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export function normalizeFilter(raw) {
  if (raw === undefined || raw === null) return {};
  requireThat(typeof raw === 'object' && !Array.isArray(raw), 'invalid-input', 'filter must be an object');
  const normList = (arr, name, max = 50) => {
    if (arr === undefined) return undefined;
    requireThat(Array.isArray(arr) && arr.length <= max, 'invalid-input', `${name} must be an array`);
    return [...new Set(arr.map(v => text(v, name, 120).toLowerCase()))];
  };
  const out = {};
  const events = normList(raw.allowed_events, 'filter.allowed_events');
  const labels = normList(raw.required_labels, 'filter.required_labels');
  const senders = normList(raw.allowed_senders, 'filter.allowed_senders');
  if (events) out.allowed_events = events;
  if (labels) out.required_labels = labels;
  if (senders) out.allowed_senders = senders;
  return out;
}

export function normalizeTemplate(kind, raw = {}) {
  requireThat(VALID_TEMPLATES.has(kind), 'invalid-input', 'template_kind');
  requireThat(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid-input', 'template must be an object');
  const out = {};
  if (raw.prompt !== undefined) out.prompt = text(raw.prompt, 'template.prompt', 8000);
  if (raw.image !== undefined) out.image = text(raw.image, 'template.image', 500);
  if (raw.base_ref !== undefined) out.base_ref = text(raw.base_ref, 'template.base_ref', 200);
  if (raw.coder_backend !== undefined) {
    const b = text(raw.coder_backend, 'template.coder_backend', 40);
    requireThat(VALID_BACKENDS.has(b), 'invalid-input', 'template.coder_backend');
    out.coder_backend = b;
  }
  if (raw.coder_model !== undefined) out.coder_model = text(raw.coder_model, 'template.coder_model', 200);
  if (raw.verifier_backend !== undefined) {
    const b = text(raw.verifier_backend, 'template.verifier_backend', 40);
    requireThat(VALID_BACKENDS.has(b), 'invalid-input', 'template.verifier_backend');
    out.verifier_backend = b;
  }
  if (raw.verifier_model !== undefined) out.verifier_model = text(raw.verifier_model, 'template.verifier_model', 200);
  if (raw.verifier_prompt !== undefined) out.verifier_prompt = text(raw.verifier_prompt, 'template.verifier_prompt', 8000);
  const maxRounds = raw.max_verify_rounds === undefined ? AUTOPILOT_LIMITS.defaultVerifyRounds : Number(raw.max_verify_rounds);
  requireThat(Number.isInteger(maxRounds) && maxRounds >= 0 && maxRounds <= AUTOPILOT_LIMITS.maxVerifyRounds, 'invalid-input', 'template.max_verify_rounds');
  out.max_verify_rounds = maxRounds;
  out.retain_verifier_on_fail = raw.retain_verifier_on_fail === true;
  if (raw.playbook_id !== undefined && raw.playbook_id !== null && raw.playbook_id !== '') {
    requireThat(kind !== AutopilotTemplateKind.verifierOnly, 'invalid-input', 'template.playbook_id is not allowed on verifier_only rules');
    const pid = text(raw.playbook_id, 'template.playbook_id', 64);
    requireThat(PLAYBOOK_SLUG_RE.test(pid), 'invalid-input', 'template.playbook_id must be a valid playbook slug');
    out.playbook_id = pid;
  }
  if (raw.project_id !== undefined && raw.project_id !== null && raw.project_id !== '') {
    out.project_id = text(raw.project_id, 'template.project_id', 128);
  }
  if (raw.workflow_inputs !== undefined) {
    out.workflow_inputs = JSON.parse(validateWorkflowInputs(raw.workflow_inputs));
  }
  if (kind !== AutopilotTemplateKind.verifierOnly && !out.prompt) {
    throw new StudioError('invalid-input', 'template.prompt is required for single_sandbox and coder_verifier');
  }
  return out;
}

export function normalizeRuleInput(input, existing = null) {
  const name = input.name !== undefined ? text(input.name, 'name', 100) : existing?.name;
  requireThat(Boolean(name), 'missing-field', 'name');

  const triggerKind = input.trigger_kind !== undefined ? text(input.trigger_kind, 'trigger_kind', 32) : (existing?.trigger_kind ?? AutopilotTriggerKind.manual);
  requireThat(VALID_TRIGGERS.has(triggerKind), 'invalid-input', 'trigger_kind');

  const templateKind = input.template_kind !== undefined ? text(input.template_kind, 'template_kind', 32) : (existing?.template_kind ?? AutopilotTemplateKind.coderVerifier);
  const template = normalizeTemplate(templateKind, input.template !== undefined ? input.template : (existing?.template ?? {}));

  let scheduleExpr = input.schedule_expr !== undefined ? (input.schedule_expr ? text(input.schedule_expr, 'schedule_expr', 120) : null) : (existing?.schedule_expr ?? null);
  let timezone = input.timezone !== undefined ? text(input.timezone, 'timezone', 64) : (existing?.timezone ?? 'UTC');
  let nextRunAt = existing?.next_run_at ?? null;
  if (triggerKind === AutopilotTriggerKind.cron) {
    requireThat(Boolean(scheduleExpr), 'missing-field', 'schedule_expr');
    const cron = parseCron(scheduleExpr, timezone);
    scheduleExpr = cron.expr;
    timezone = cron.timezone;
    if (input.schedule_expr !== undefined || input.timezone !== undefined || !nextRunAt) {
      nextRunAt = cron.nextAfter(Date.now());
    }
  } else {
    scheduleExpr = null;
    nextRunAt = null;
  }

  let webhookProvider = input.webhook_provider !== undefined ? (input.webhook_provider ? text(input.webhook_provider, 'webhook_provider', 32) : null) : (existing?.webhook_provider ?? null);
  let webhookSecretRef = input.webhook_secret_ref !== undefined ? (input.webhook_secret_ref ? credentialRef(input.webhook_secret_ref) : null) : (existing?.webhook_secret_ref ?? null);
  if (triggerKind === AutopilotTriggerKind.webhook) {
    requireThat(VALID_WEBHOOK_PROVIDERS.has(webhookProvider), 'invalid-input', 'webhook_provider');
    requireThat(Boolean(webhookSecretRef), 'missing-field', 'webhook_secret_ref');
  } else {
    webhookProvider = null;
    webhookSecretRef = null;
  }

  const filter = normalizeFilter(input.filter !== undefined ? input.filter : (existing?.filter ?? {}));
  const targetHostId = input.target_host_id !== undefined ? (input.target_host_id ? text(input.target_host_id, 'target_host_id') : null) : (existing?.target_host_id ?? null);
  const targetRepoRoot = input.target_repo_root !== undefined ? (input.target_repo_root ? text(input.target_repo_root, 'target_repo_root', 4096) : null) : (existing?.target_repo_root ?? null);
  const targetEnvId = input.target_env_id !== undefined ? (input.target_env_id ? text(input.target_env_id, 'target_env_id') : null) : (existing?.target_env_id ?? null);
  requireThat(Boolean(targetEnvId) || (Boolean(targetHostId) && Boolean(targetRepoRoot)), 'invalid-input', 'target_env_id or (target_host_id + target_repo_root) is required');

  const approval = normalizeApprovalPolicy({
    timeoutSec: input.approval_timeout_sec !== undefined ? input.approval_timeout_sec : (existing?.approval_timeout_sec ?? AUTOPILOT_LIMITS.defaultApprovalTimeoutSec),
    onTimeout: input.approval_on_timeout !== undefined ? input.approval_on_timeout : (existing?.approval_on_timeout ?? ApprovalOnTimeout.deny),
  });

  const maxConcurrent = input.max_concurrent_runs !== undefined ? Number(input.max_concurrent_runs) : (existing?.max_concurrent_runs ?? AUTOPILOT_LIMITS.defaultConcurrentPerRule);
  requireThat(Number.isInteger(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= AUTOPILOT_LIMITS.maxConcurrentPerRule, 'invalid-input', 'max_concurrent_runs');
  const dailyCap = input.daily_run_cap !== undefined ? Number(input.daily_run_cap) : (existing?.daily_run_cap ?? AUTOPILOT_LIMITS.defaultDailyCap);
  requireThat(Number.isInteger(dailyCap) && dailyCap >= 1 && dailyCap <= AUTOPILOT_LIMITS.maxDailyCap, 'invalid-input', 'daily_run_cap');
  const minInterval = input.min_interval_sec !== undefined ? Number(input.min_interval_sec) : (existing?.min_interval_sec ?? AUTOPILOT_LIMITS.defaultMinIntervalSec);
  requireThat(Number.isInteger(minInterval) && minInterval >= 0 && minInterval <= 86400, 'invalid-input', 'min_interval_sec');

  return {
    name,
    trigger_kind: triggerKind,
    schedule_expr: scheduleExpr,
    timezone,
    webhook_provider: webhookProvider,
    webhook_secret_ref: webhookSecretRef,
    filter,
    target_host_id: targetHostId,
    target_repo_root: targetRepoRoot,
    target_env_id: targetEnvId,
    template_kind: templateKind,
    template,
    approval_timeout_sec: approval.timeoutSec,
    approval_on_timeout: approval.onTimeout,
    max_concurrent_runs: maxConcurrent,
    daily_run_cap: dailyCap,
    min_interval_sec: minInterval,
    next_run_at: nextRunAt,
  };
}

export function formatRuleRow(row, centralOrigin = '') {
  if (!row) return null;
  const parse = (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } };
  const base = centralOrigin ? String(centralOrigin).replace(/\/+$/, '') : '';
  return {
    rule_id: row.rule_id,
    principal_id: row.principal_id,
    name: row.name,
    trigger_kind: row.trigger_kind,
    schedule_expr: row.schedule_expr ?? null,
    timezone: row.timezone ?? 'UTC',
    webhook_provider: row.webhook_provider ?? null,
    webhook_secret_ref: row.webhook_secret_ref ?? null,
    ...(row.trigger_kind === AutopilotTriggerKind.webhook ? { webhook_url: `${base}/agent-studio/webhooks/${row.rule_id}` } : {}),
    filter: parse(row.filter_json, {}),
    target_host_id: row.target_host_id ?? null,
    target_repo_root: row.target_repo_root ?? null,
    target_env_id: row.target_env_id ?? null,
    template_kind: row.template_kind,
    template: parse(row.template_json, {}),
    approval_timeout_sec: row.approval_timeout_sec,
    approval_on_timeout: row.approval_on_timeout,
    max_concurrent_runs: row.max_concurrent_runs,
    daily_run_cap: row.daily_run_cap,
    min_interval_sec: row.min_interval_sec,
    state: row.state,
    consecutive_failures: row.consecutive_failures ?? 0,
    next_run_at: row.next_run_at ?? null,
    last_run_at: row.last_run_at ?? null,
    error_code: row.error_code ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const WF_TAG_RE = /\[workflow:(wfr-[A-Za-z0-9-]+)\b/;
const CP_TAG_RE = /\bcheckpoint:(hcp-[A-Za-z0-9-]+)\b/;

export function formatRunRow(row) {
  if (!row) return null;
  const wfMatch = WF_TAG_RE.exec(String(row.summary ?? ''));
  const cpMatch = CP_TAG_RE.exec(String(row.summary ?? ''));
  return {
    ap_run_id: row.ap_run_id,
    rule_id: row.rule_id,
    principal_id: row.principal_id,
    trigger_kind: row.trigger_kind,
    trigger_key: row.trigger_key,
    state: row.state,
    coder_env_id: row.coder_env_id ?? null,
    coder_run_id: row.coder_run_id ?? null,
    verifier_env_id: row.verifier_env_id ?? null,
    verifier_run_id: row.verifier_run_id ?? null,
    workflow_run_id: wfMatch ? wfMatch[1] : null,
    checkpoint_id: cpMatch ? cpMatch[1] : null,
    verify_round: row.verify_round ?? 0,
    max_verify_rounds: row.max_verify_rounds ?? 1,
    verdict: row.verdict ?? null,
    summary: row.summary ?? null,
    error_code: row.error_code ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    created_at: row.created_at,
  };
}

export const ACTIVE_AUTOPILOT_RUN_STATES = Object.freeze([
  AutopilotRunState.queued,
  AutopilotRunState.coding,
  AutopilotRunState.verifying,
]);

export const LIVE_RULE_STATES = Object.freeze([
  AutopilotRuleState.enabled,
  AutopilotRuleState.paused,
]);

/** Best-effort cancellation of a surviving :ro verifier run and removal of its ephemeral container (DistSys-P1-4). */
export async function cleanupAutopilotVerifier({ daemons, hostId, verifierRunId, verifierEnvId, logger }) {
  if (!daemons || (!verifierRunId && !verifierEnvId)) return;
  const targets = [];
  if (hostId && typeof daemons.getClient === 'function') {
    const c = daemons.getClient(hostId);
    if (c && !c.closed) targets.push(c);
  }
  if (targets.length === 0 && daemons.clients instanceof Map) {
    for (const c of daemons.clients.values()) {
      if (c && !c.closed) targets.push(c);
    }
  }
  for (const daemon of targets) {
    if (verifierRunId && typeof daemon.cancelAgent === 'function') {
      await daemon.cancelAgent(verifierRunId, true).catch(err => {
        logger?.warn?.('autopilot verifier cancelAgent %s skipped: %s', verifierRunId, err?.message ?? err);
      });
    }
    if (verifierEnvId && typeof daemon.listSandboxes === 'function' && typeof daemon.removeSandbox === 'function') {
      try {
        const listed = await daemon.listSandboxes();
        const hit = (listed?.containers ?? []).find(c => c?.env_id === verifierEnvId && c?.container_id);
        if (hit) await daemon.removeSandbox(hit.container_id, true, { env_id: verifierEnvId });
      } catch (err) {
        logger?.warn?.('autopilot verifier sandbox cleanup %s skipped: %s', verifierEnvId, err?.message ?? err);
      }
    }
  }
}

/** Recover orphaned queued/coding/verifying runs left behind after central restart so quotas never deadlock (P0-8, DistSys-P1-4). */
export function recoverOrphanedAutopilotRuns({ store, activeTasks, daemons, coordinator, workflowEngine = null, logger, nowFn = () => new Date().toISOString(), emit }) {
  if (!store?.db) return 0;
  const [q1, q2, q3] = ACTIVE_AUTOPILOT_RUN_STATES;
  const rows = store.db.prepare(
    'SELECT ap_run_id, rule_id, principal_id, coder_run_id, verifier_env_id, verifier_run_id FROM autopilot_runs WHERE state IN (?,?,?)',
  ).all(q1, q2, q3);
  if (rows.length === 0) return 0;
  const ts = nowFn();
  let recovered = 0;
  const upd = store.db.prepare(
    'UPDATE autopilot_runs SET state=?, error_code=COALESCE(error_code,?), summary=COALESCE(summary,?), finished_at=COALESCE(finished_at,?) WHERE ap_run_id=? AND state IN (?,?,?)',
  );
  for (const r of rows) {
    if (activeTasks?.has?.(r.ap_run_id)) continue;
    // Do not declare workflow-backed Autopilot runs dead if Layer 2 WorkflowEngine owns durable crash recovery.
    let linkedWf = null;
    if (workflowEngine && typeof workflowEngine.findRunByOpId === 'function') {
      try { linkedWf = workflowEngine.findRunByOpId(r.principal_id, `ap:${r.ap_run_id}`); }
      catch { linkedWf = null; }
    }
    if (linkedWf) {
      const wfStatus = linkedWf.status ?? linkedWf.workflow_status;
      if (wfStatus === WorkflowStatus.queued || wfStatus === WorkflowStatus.running) continue;
      const mapped = wfStatus === WorkflowStatus.completed
        ? { state: AutopilotRunState.completed, err: null, ev: 'run_completed' }
        : wfStatus === WorkflowStatus.sleepingAwaitingHuman
          ? { state: AutopilotRunState.awaitingHuman, err: 'workflow-awaiting-human', ev: 'run_awaiting_human' }
          : wfStatus === WorkflowStatus.cancelled
            ? { state: AutopilotRunState.cancelled, err: WorkflowStatus.cancelled, ev: 'run_cancelled' }
            : { state: AutopilotRunState.failed, err: linkedWf.error_code || 'workflow-failed', ev: 'run_failed' };
      const wfSummary = `[workflow:${linkedWf.workflow_run_id} playbook:${linkedWf.playbook_id} status:${wfStatus}]${linkedWf.checkpoint_id ? ` checkpoint:${linkedWf.checkpoint_id}` : ''}`;
      const synced = store.db.prepare(
        'UPDATE autopilot_runs SET state=?, error_code=?, summary=?, finished_at=COALESCE(finished_at,?) WHERE ap_run_id=? AND state IN (?,?,?)',
      ).run(mapped.state, mapped.err, wfSummary, ts, r.ap_run_id, q1, q2, q3).changes;
      if (synced === 1) {
        recovered += 1;
        const fresh = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(r.ap_run_id);
        if (fresh) emit?.({ type: mapped.ev, rule_id: r.rule_id, run: formatRunRow(fresh) });
      }
      continue;
    }
    const ch = upd.run(AutopilotRunState.failed, 'central-restarted', 'Autopilot run interrupted by central restart.', ts, r.ap_run_id, q1, q2, q3).changes;
    if (ch === 1) {
      recovered += 1;
      store.audit?.(r.principal_id, 'autopilot.recover_orphan', r.ap_run_id, AutopilotRunState.failed, { rule_id: r.rule_id, error_code: 'central-restarted' });
      const fresh = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(r.ap_run_id);
      if (fresh) emit?.({ type: 'run_failed', rule_id: r.rule_id, run: formatRunRow(fresh) });
      if (r.coder_run_id && coordinator?.controlAgentRun) {
        void coordinator.controlAgentRun(r.principal_id, {
          op_id: `ap-orphan-cancel:${r.ap_run_id}:${r.coder_run_id}`, run_id: r.coder_run_id, command: 'interrupt',
        }).catch(err => logger?.warn?.('autopilot orphan coder cancel %s skipped: %s', r.coder_run_id, err?.message ?? err));
      }
      if (r.verifier_run_id || r.verifier_env_id) {
        const ruleRow = store.db.prepare('SELECT target_host_id FROM autopilot_rules WHERE rule_id=?').get(r.rule_id);
        void cleanupAutopilotVerifier({
          daemons, hostId: ruleRow?.target_host_id ?? null,
          verifierRunId: r.verifier_run_id, verifierEnvId: r.verifier_env_id, logger,
        });
      }
    }
  }
  return recovered;
}

const MAX_HELD_AWAITING_PER_RULE = 20;

export function checkAutopilotQuotas({ store, rule, maxGlobalConcurrent, nowMs = Date.now(), ignoreCooldown = false }) {
  const [q1, q2, q3] = ACTIVE_AUTOPILOT_RUN_STATES;
  const ruleActive = store.db.prepare('SELECT COUNT(*) AS n FROM autopilot_runs WHERE rule_id=? AND state IN (?,?,?)').get(rule.rule_id, q1, q2, q3).n;
  if (ruleActive >= rule.max_concurrent_runs) return { ok: false, code: 'autopilot-quota-exceeded', reason: 'rule-concurrency-limit' };
  const globalActive = store.db.prepare('SELECT COUNT(*) AS n FROM autopilot_runs WHERE principal_id=? AND state IN (?,?,?)').get(rule.principal_id, q1, q2, q3).n;
  if (globalActive >= maxGlobalConcurrent) return { ok: false, code: 'autopilot-quota-exceeded', reason: 'global-concurrency-limit' };
  const dayStart = `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const dailyCount = store.db.prepare(
    "SELECT COUNT(*) AS n FROM autopilot_runs WHERE rule_id=? AND created_at>=? AND (error_code IS NULL OR error_code != 'untrusted-webhook-sender')",
  ).get(rule.rule_id, dayStart).n;
  if (dailyCount >= rule.daily_run_cap) return { ok: false, code: 'autopilot-quota-exceeded', reason: 'daily-run-cap' };
  if (!ignoreCooldown && rule.min_interval_sec > 0 && rule.last_run_at) {
    const lastMs = Date.parse(rule.last_run_at);
    if (Number.isFinite(lastMs) && (nowMs - lastMs) < rule.min_interval_sec * 1000) {
      return { ok: false, code: 'autopilot-quota-exceeded', reason: 'cooldown-active' };
    }
  }
  return { ok: true };
}

export function insertAutopilotRunAtomic({
  store, rule, maxGlobalConcurrent, idFn,
  triggerKind, triggerKey, altTriggerKey = null, initialState, summary = null, errorCode = null,
  nowMs = Date.now(), ignoreCooldown = false, requireEnabled = false,
}) {
  return store.transaction(() => {
    const fresh = store.db.prepare('SELECT * FROM autopilot_rules WHERE rule_id=?').get(rule.rule_id);
    if (!fresh || fresh.state === AutopilotRuleState.removed) return { inserted: false, code: 'autopilot-rule-not-found' };
    if (requireEnabled && fresh.state !== AutopilotRuleState.enabled) return { inserted: false, code: 'autopilot-rule-paused', reason: fresh.error_code ?? 'rule-paused' };
    const existing = altTriggerKey
      ? store.db.prepare('SELECT * FROM autopilot_runs WHERE rule_id=? AND (trigger_key=? OR trigger_key=?)').get(rule.rule_id, triggerKey, altTriggerKey)
      : store.db.prepare('SELECT * FROM autopilot_runs WHERE rule_id=? AND trigger_key=?').get(rule.rule_id, triggerKey);
    if (existing) return { inserted: false, deduplicated: true, run: formatRunRow(existing) };

    const isHeldUntrusted = initialState === AutopilotRunState.awaitingHuman;
    if (isHeldUntrusted) {
      const heldCount = store.db.prepare('SELECT COUNT(*) AS n FROM autopilot_runs WHERE rule_id=? AND state=?').get(fresh.rule_id, AutopilotRunState.awaitingHuman).n;
      if (heldCount >= MAX_HELD_AWAITING_PER_RULE) {
        return { inserted: false, code: 'autopilot-quota-exceeded', reason: 'held-queue-full' };
      }
    } else {
      const quota = checkAutopilotQuotas({ store, rule: fresh, maxGlobalConcurrent, nowMs, ignoreCooldown });
      if (!quota.ok) return { inserted: false, code: quota.code, reason: quota.reason };
    }

    const apRunId = idFn('aprun');
    const ts = new Date(nowMs).toISOString();
    const tpl = formatRuleRow(fresh).template;
    store.db.prepare(`
      INSERT INTO autopilot_runs(
        ap_run_id,rule_id,principal_id,trigger_kind,trigger_key,state,
        verify_round,max_verify_rounds,summary,error_code,created_at
      ) VALUES(?,?,?,?,?,?,0,?,?,?,?)
    `).run(apRunId, fresh.rule_id, fresh.principal_id, triggerKind, triggerKey, initialState, tpl.max_verify_rounds ?? 1, summary, errorCode, ts);
    // Never refresh rule cooldown (last_run_at) for untrusted held webhooks (EXT-SEC-04).
    if (!isHeldUntrusted) {
      store.db.prepare('UPDATE autopilot_rules SET last_run_at=?, updated_at=? WHERE rule_id=?').run(ts, ts, fresh.rule_id);
    }
    const row = store.db.prepare('SELECT * FROM autopilot_runs WHERE ap_run_id=?').get(apRunId);
    return { inserted: true, run: formatRunRow(row) };
  });
}
