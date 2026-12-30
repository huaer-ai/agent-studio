// M4 PR / CI / Review Comment Reactions engine: binding lifecycle, conditional ETag polling,
// untrusted feedback sanitization (I12), cumulative budget CAS (I13), protected-path guard, and M2 settle integration.
import { PrBindingState } from '../schema.mjs';
import { ChannelState, EnvironmentState, StudioError, id, now, requireThat } from '../../dsh-agent-studio/ext-sdk.mjs';
import { RunState } from '../../dsh-agent-studio/ext-sdk.mjs';
import { createForgeRequester, getForgeAdapter } from './forge-adapter.mjs';
import { classifyForgeEvents, formatBindingView, normalizeAutoPolicy, parsePrTarget } from './forge-policy.mjs';
import { wrapUntrustedFeedback } from './forge-sanitize.mjs';
import {
  applySettledReactionOutcome, assertCentralDirectHostAllowed, buildDispatchFeedback, eventSummaryFor, formatEventRow,
  lookupCoordinatorRun, readLocalHead, reconcileReactingBindings, recordPrReactionEvent, settleCompletedReactionRun, updatePrBindingState,
} from './pr-helpers.mjs';

const F11_DEGRADE_CODES = new Set([
  'credential-missing', 'forge-unavailable', 'forge-rate-limited', 'forge-egress-denied',
  'forge-host-not-allowed', 'daemon-unavailable', 'daemon-disconnected',
]);

/**
 * Atomic per-binding cumulative auto-fix budget CAS (I13):
 * `auto_rounds_used` NEVER resets when a new `head_sha` is pushed; only explicit human reset may extend budget.
 */
export function consumeAutoRoundBudget(db, bindingId, maxAutoRounds) {
  const res = db.prepare(
    `UPDATE pr_bindings SET state=?, auto_rounds_used=auto_rounds_used+1, error_code=NULL, updated_at=?
     WHERE binding_id=? AND state=? AND auto_rounds_used < ?`,
  ).run(PrBindingState.reacting, now(), bindingId, PrBindingState.watching, maxAutoRounds);
  return res.changes === 1;
}

export class PrReactionService {
  constructor({
    store, workspaces, profiles, daemons, git, coordinator, credentials,
    dispatchRun, requester, adapterFactory = getForgeAdapter, pollTickMs = 15000, nowFn = () => Date.now(),
  }) {
    Object.assign(this, { store, workspaces, profiles, daemons, git, coordinator, credentials, dispatchRun, adapterFactory, pollTickMs, nowFn });
    this.requester = requester ?? createForgeRequester({ daemons, profiles, credentials });
    this.listeners = new Set(); this.inFlight = new Map(); this.firstFailureSeen = new Map();
    this.lastDispatchAt = new Map(); this.runUnsubs = new Map(); this.settlingBindings = new Set();
    this.timer = null; this.lastPruneAt = 0; this.tickInFlight = false; this.disposed = false;
    this.wsUnsub = typeof workspaces?.onEvent === 'function' ? workspaces.onEvent(ev => { if (ev?.type === 'removed' && ev.workspace_id) this.closeForEnvironment(ev.workspace_id, 'workspace-removed'); }) : null;
  }

  onEvent(listener) { if (typeof listener !== 'function') return () => {}; this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  #emit(event) { for (const fn of this.listeners) { try { fn(event); } catch (err) { console.warn('prReactions listener error:', err?.message ?? err); } } }
  start() {
    if (this.disposed || this.timer) return;
    try { this.#reconcileReacting(); } catch (err) { console.warn('prReactions startup reconcile error:', err?.message ?? err); }
    this.timer = setInterval(() => { void this.#tick(); }, this.pollTickMs);
    this.timer.unref?.();
  }
  stop() {
    this.disposed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (typeof this.wsUnsub === 'function') { try { this.wsUnsub(); } catch { /* ignore */ } this.wsUnsub = null; }
    for (const unsub of this.runUnsubs.values()) { try { unsub(); } catch (err) { console.warn('prReactions unsub error:', err?.message ?? err); } }
    this.runUnsubs.clear();
  }

  /** Close live PR bindings when their bound environment is removed (K11, lifecycle_events). */
  closeForEnvironment(environmentId, reason = 'workspace-removed') {
    if (this.disposed || !environmentId) return 0;
    const rows = this.store.db.prepare('SELECT binding_id FROM pr_bindings WHERE environment_id=? AND state!=?').all(environmentId, PrBindingState.closed);
    for (const r of rows) this.#setBindingState(r.binding_id, PrBindingState.closed, { errorCode: reason, activeRunId: null });
    return rows.length;
  }

  #reconcileReacting() {
    if (this.disposed) return 0;
    return reconcileReactingBindings({ store: this.store, workspaces: this.workspaces, coordinator: this.coordinator, runUnsubs: this.runUnsubs, settlingBindings: this.settlingBindings, watchRun: (p, b, r) => this.#watchRunCompletion(p, b, r), onComplete: (p, b, r, ev) => this.#onReactionRunComplete(p, b, r, ev), setBindingState: (b, st, patch) => this.#setBindingState(b, st, patch) });
  }

  async #tick() {
    if (this.disposed || this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      this.#reconcileReacting();
      const nowMs = this.nowFn();
      if (nowMs - this.lastPruneAt > 6 * 3600 * 1000) { this.lastPruneAt = nowMs; this.store.prunePrEvents(); }
      const due = this.store.db.prepare('SELECT binding_id, principal_id FROM pr_bindings WHERE state IN (?,?) AND (next_poll_at IS NULL OR next_poll_at <= ?)').all(PrBindingState.watching, PrBindingState.readyToMerge, nowMs);
      const pending = due.filter(row => !this.inFlight.has(row.binding_id));
      let idx = 0;
      const concurrency = Math.min(4, pending.length);
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (!this.disposed && idx < pending.length) {
          const row = pending[idx++];
          if (this.inFlight.has(row.binding_id)) continue;
          try { await this.pollAndReact(row.principal_id, row.binding_id, { nowMs }); }
          catch (err) { console.warn(`pr poll ${row.binding_id} error:`, err?.message ?? err); }
        }
      }));
    } catch (err) { if (!this.disposed) console.warn('prReactions tick error:', err?.message ?? err); }
    finally { this.tickInFlight = false; }
  }

  #profileHostSpec(principal, hostId, host) {
    try {
      const assigned = this.profiles?.assignedForExecution?.(principal, hostId)
        ?? (this.profiles?.assigned?.(hostId) ? this.profiles.get(principal, this.profiles.assigned(hostId)) : null);
      return assigned?.content?.forge?.hosts?.[host] ?? null;
    } catch (err) { console.warn('forge profile host lookup skipped:', err?.message ?? err); return null; }
  }

  #row(principal, bindingId) {
    const row = this.store.db.prepare('SELECT * FROM pr_bindings WHERE binding_id=? AND principal_id=?').get(bindingId, principal);
    requireThat(Boolean(row), 'pr-binding-not-found');
    return row;
  }

  get(principal, bindingId) { return formatBindingView(this.#row(principal, bindingId)); }
  list(principal, { environment_id, include_closed = false } = {}) {
    const clauses = ['principal_id=?'], args = [principal];
    if (environment_id) { clauses.push('environment_id=?'); args.push(environment_id); }
    if (!include_closed) { clauses.push('state!=?'); args.push(PrBindingState.closed); }
    return this.store.db.prepare(`SELECT * FROM pr_bindings WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`).all(...args).map(formatBindingView);
  }
  listEvents(principal, bindingId, { limit = 50 } = {}) {
    this.#row(principal, bindingId);
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.store.db.prepare('SELECT * FROM pr_reaction_events WHERE binding_id=? ORDER BY created_at DESC LIMIT ?').all(bindingId, cap).map(formatEventRow);
  }

  /** Public snapshot fetcher for PR CI logs (avoids reaching into private adapterFactory/requester fields). */
  async fetchBindingSnapshot(principal, bindingId, { fetchLogs = true, signal } = {}) {
    const binding = this.get(principal, bindingId), ws = this.workspaces.get(principal, binding.environment_id);
    const hostSpec = this.#profileHostSpec(principal, ws.host_id, binding.host);
    const api_route = binding.policy?.api_route ?? binding.auto_policy?.api_route ?? 'host_egress';
    return this.adapterFactory(binding.provider, this.requester).fetchPullRequestSnapshot({
      host_id: ws.host_id, host: binding.host, repo: binding.repo, prNumber: binding.pr_number, api_route, hostSpec, fetchLogs, signal,
    });
  }

  /** Bind a ready Environment (preferring M2 managed worktree) to a GitHub PR or GitLab MR (bindPullRequest). */
  async bind(principal, input = {}, { signal } = {}) {
    requireThat(Boolean(input.environment_id), 'missing-field', 'environment_id');
    const ws = this.workspaces.get(principal, input.environment_id);
    requireThat(ws.state === EnvironmentState.ready, 'workspace-not-found');
    const target = parsePrTarget(input, ws);
    const hostSpec = this.#profileHostSpec(principal, ws.host_id, target.host);
    const policy = normalizeAutoPolicy(input.policy, hostSpec);
    if (policy.api_route === 'central_direct') assertCentralDirectHostAllowed({ profiles: this.profiles, principal, hostId: ws.host_id, hostSpec, target });
    const adapter = this.adapterFactory(target.provider, this.requester);
    const reqCtx = { host_id: ws.host_id, host: target.host, repo: target.repo, api_route: policy.api_route, hostSpec, signal };
    let prNumber = target.pr_number, branch = target.branch;
    if (!prNumber) {
      requireThat(Boolean(branch), 'invalid-input', 'pr_number, pr_url, or worktree branch is required to discover an open PR');
      const found = await adapter.findOpenPullRequest({ ...reqCtx, branch });
      requireThat(Boolean(found), 'pr-not-found', `no open pull request found for branch ${branch} in ${target.repo}`);
      prNumber = found.pr_number; branch = found.branch || branch;
    }
    const snap = await adapter.fetchPullRequestSnapshot({ ...reqCtx, prNumber, fetchLogs: false });
    requireThat(!snap.closed, 'pr-already-closed', `PR #${prNumber} is already closed or merged`);
    branch = branch || snap.branch;
    requireThat(Boolean(branch), 'invalid-input', 'cannot determine PR branch');
    const bindingId = id('prb'), at = now();
    try {
      this.store.transaction(() => {
        const prior = this.store.db.prepare('SELECT COALESCE(MAX(auto_rounds_used), 0) AS used FROM pr_bindings WHERE principal_id=? AND LOWER(host)=LOWER(?) AND LOWER(repo)=LOWER(?) AND pr_number=?').get(principal, target.host, target.repo, prNumber);
        const carriedRounds = Number(prior?.used ?? 0);
        this.store.db.prepare(`INSERT INTO pr_bindings(binding_id,principal_id,environment_id,provider,host,repo,pr_number,branch,last_head_sha,state,ci_state,review_state,mergeable_state,auto_policy_json,auto_rounds_used,active_run_id,etag,next_poll_at,last_polled_at,error_code,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?)`)
          .run(bindingId, principal, ws.workspace_id, target.provider, target.host, target.repo, prNumber, branch, snap.head_sha || null, PrBindingState.watching, snap.ci_state, snap.review_state, snap.mergeable_state, JSON.stringify(policy), carriedRounds, snap.etag || null, this.nowFn() + policy.poll_interval_sec * 1000, at, at, at);
        this.store.audit(principal, 'pr.bind', bindingId, PrBindingState.watching, { environment_id: ws.workspace_id, provider: target.provider, host: target.host, repo: target.repo, pr_number: prNumber, carried_rounds: carriedRounds });
      });
    } catch (err) {
      if (String(err?.message ?? '').includes('UNIQUE constraint')) throw new StudioError('pr-binding-exists', 'environment or pull request already has an active binding');
      throw err;
    }
    const view = this.get(principal, bindingId);
    this.#emit({ type: 'pr.updated', binding_id: bindingId, binding: view });
    return view;
  }

  /** Poll Forge via conditional ETag and perform bounded, sanitized auto-reactions (reactToPullRequest). */
  async pollAndReact(principal, bindingId, opts = {}) {
    if (this.inFlight.has(bindingId)) return this.inFlight.get(bindingId);
    const task = this.#pollAndReactImpl(principal, bindingId, opts).finally(() => { this.inFlight.delete(bindingId); });
    this.inFlight.set(bindingId, task);
    return task;
  }

  async #pollAndReactImpl(principal, bindingId, { nowMs = this.nowFn(), force = false, signal } = {}) {
    const row = this.#row(principal, bindingId);
    const policy = JSON.parse(row.auto_policy_json);
    if (row.state === PrBindingState.closed) return { unchanged: true, binding: formatBindingView(row) };
    if (row.state === PrBindingState.paused && !force) return { unchanged: true, binding: formatBindingView(row) };
    if (this.settlingBindings.has(bindingId) || row.state === PrBindingState.reacting) {
      if (this.settlingBindings.has(bindingId) || (row.active_run_id && this.#isRunActive(row.active_run_id, principal))) {
        return { unchanged: true, binding: formatBindingView(row) };
      }
      // Run finished but settlement hasn't completed yet: let reconcile/settle handle transition, never jump reacting -> ready_to_merge (EXT-REL-10).
      return { unchanged: true, binding: formatBindingView(row) };
    }

    const ws = this.#loadLiveWorkspace(principal, row.environment_id);
    if (!ws) {
      this.#setBindingState(bindingId, PrBindingState.closed, { errorCode: 'workspace-removed', activeRunId: null });
      return { unchanged: false, binding: this.get(principal, bindingId) };
    }
    if (ws.connection?.state !== ChannelState.connected) {
      this.#setBindingState(bindingId, PrBindingState.paused, { errorCode: 'environment-unavailable', nextPollAt: nowMs + policy.poll_interval_sec * 1000 });
      return { unchanged: false, binding: this.get(principal, bindingId) };
    }

    const hostSpec = this.#profileHostSpec(principal, ws.host_id, row.host);
    const adapter = this.adapterFactory(row.provider, this.requester);
    let snap;
    try {
      snap = await adapter.fetchPullRequestSnapshot({
        host_id: ws.host_id, host: row.host, repo: row.repo, prNumber: row.pr_number,
        etag: force ? '' : (row.etag ?? ''), api_route: policy.api_route, hostSpec, signal,
      });
    } catch (err) {
      if (this.disposed) return { unchanged: true };
      const code = F11_DEGRADE_CODES.has(err?.code) ? err.code : 'forge-unavailable';
      const retrySec = Number(err?.retryAfter) || (code === 'forge-rate-limited' ? 300 : policy.poll_interval_sec * 2);
      const nextState = code === 'forge-rate-limited' ? row.state : PrBindingState.paused;
      this.#setBindingState(bindingId, nextState, { errorCode: code, nextPollAt: nowMs + Math.max(30, retrySec) * 1000 });
      this.store.audit(principal, 'pr.poll', bindingId, code, { retry_sec: retrySec });
      return { unchanged: false, error_code: code, binding: this.get(principal, bindingId) };
    }
    if (this.disposed) return { unchanged: true };

    const at = now();
    const adaptiveMs = (snap.ci_state === 'pending' || snap.checks_in_progress ? Math.min(30, policy.poll_interval_sec) : policy.poll_interval_sec) * 1000;
    if (snap.unchanged) {
      this.store.db.prepare('UPDATE pr_bindings SET last_polled_at=?, next_poll_at=?, updated_at=? WHERE binding_id=?').run(at, nowMs + adaptiveMs, at, bindingId);
      return { unchanged: true, binding: this.get(principal, bindingId) };
    }
    if (snap.closed) {
      this.#setBindingState(bindingId, PrBindingState.closed, {
        ciState: snap.ci_state, reviewState: snap.review_state, mergeableState: snap.mergeable_state,
        etag: snap.etag, lastPolledAt: at, errorCode: snap.merged ? 'pr-merged' : 'pr-closed', activeRunId: null,
      });
      return { unchanged: false, binding: this.get(principal, bindingId) };
    }

    const localHead = await readLocalHead(this.git, ws, signal);
    if (this.disposed) return { unchanged: true };
    if (localHead && snap.head_sha && localHead !== snap.head_sha) {
      this.#setBindingState(bindingId, PrBindingState.awaitingHuman, {
        expectedState: row.state,
        headSha: snap.head_sha, ciState: snap.ci_state, reviewState: snap.review_state,
        mergeableState: snap.mergeable_state, etag: snap.etag, lastPolledAt: at,
        nextPollAt: nowMs + adaptiveMs, errorCode: 'pr-head-diverged',
      });
      return { unchanged: false, binding: this.get(principal, bindingId) };
    }

    this.store.db.prepare(
      'UPDATE pr_bindings SET last_head_sha=?, ci_state=?, review_state=?, mergeable_state=?, etag=?, last_polled_at=?, next_poll_at=?, updated_at=? WHERE binding_id=?',
    ).run(snap.head_sha || row.last_head_sha, snap.ci_state, snap.review_state, snap.mergeable_state, snap.etag || null, at, nowMs + adaptiveMs, at, bindingId);

    if (snap.mergeable_state === 'conflict') {
      this.#recordEvent(bindingId, { event_kind: 'merge_conflict', head_sha: snap.head_sha, source_id: `conflict:${snap.head_sha}`, trusted: false }, 'held_for_human', { message: 'PR has merge conflicts' });
      this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { errorCode: 'pr-merge-conflict' });
      return { unchanged: false, binding: this.get(principal, bindingId) };
    }

    const { autoEvents, humanEvents } = classifyForgeEvents({ binding: row, policy, snapshot: snap });
    const newHuman = humanEvents.filter(ev => this.#recordEvent(bindingId, ev, 'held_for_human', eventSummaryFor(ev)));
    const newAuto = autoEvents.filter(ev => this.#recordEvent(bindingId, ev, 'queued', eventSummaryFor(ev)));
    if (newHuman.length > 0 && newAuto.length === 0) {
      const reason = newHuman.some(e => e.event_kind !== 'ci_failure') ? 'pr-untrusted-review-comment' : 'pr-fork-ci-blocked';
      this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { errorCode: reason });
      return { unchanged: false, held: newHuman.length, binding: this.get(principal, bindingId) };
    }

    const canAutoReact = row.state === PrBindingState.watching || row.state === PrBindingState.readyToMerge;
    const queued = canAutoReact ? this.store.db.prepare("SELECT * FROM pr_reaction_events WHERE binding_id=? AND head_sha=? AND disposition='queued'").all(bindingId, snap.head_sha) : [];
    if (queued.length > 0) {
      const key = `${bindingId}:${snap.head_sha}`;
      const firstSeen = this.firstFailureSeen.get(key) ?? nowMs;
      this.firstFailureSeen.set(key, firstSeen);
      const waiting = (snap.checks_in_progress && nowMs - firstSeen < policy.max_wait_checks_sec * 1000)
        || (nowMs - firstSeen < policy.coalesce_sec * 1000)
        || ((this.lastDispatchAt.get(bindingId) ?? 0) + policy.min_interval_sec * 1000 > nowMs);
      if (!force && waiting) return { unchanged: false, coalescing: true, binding: this.get(principal, bindingId) };
      if (this.#hasRunningEnvRun(row.environment_id, principal)) return { unchanged: false, deferred: 'env-busy', binding: this.get(principal, bindingId) };
      if (row.state === PrBindingState.readyToMerge) this.#setBindingState(bindingId, PrBindingState.watching, { errorCode: null });

      if (!consumeAutoRoundBudget(this.store.db, bindingId, policy.max_auto_rounds)) {
        this.store.db.prepare("UPDATE pr_reaction_events SET disposition='held_for_human' WHERE binding_id=? AND head_sha=? AND disposition='queued'").run(bindingId, snap.head_sha);
        this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { errorCode: 'pr-budget-exhausted' });
        this.store.audit(principal, 'pr.budget_exhausted', bindingId, PrBindingState.awaitingHuman, { auto_rounds_used: row.auto_rounds_used, max_auto_rounds: policy.max_auto_rounds, head_sha: snap.head_sha });
        return { unchanged: false, budget_exhausted: true, binding: this.get(principal, bindingId) };
      }

      const dispatched = await this.#dispatchReactionRun(principal, this.#row(principal, bindingId), ws, policy, snap, queued);
      if (this.disposed) return { unchanged: true };
      this.lastDispatchAt.set(bindingId, nowMs);
      return { unchanged: false, dispatched_run_id: dispatched.run_id, binding: this.get(principal, bindingId) };
    }

    if (snap.ci_state === 'passing' && snap.review_state !== 'changes_requested' && snap.mergeable_state !== 'conflict' && row.state !== PrBindingState.awaitingHuman && row.state !== PrBindingState.paused) {
      const updated = this.#setBindingState(bindingId, PrBindingState.readyToMerge, { expectedState: row.state, errorCode: null });
      return { unchanged: !updated, ready_to_merge: Boolean(updated), binding: this.get(principal, bindingId) };
    }
    if (row.state === PrBindingState.readyToMerge && (snap.ci_state === 'failing' || snap.ci_state === 'pending' || snap.review_state === 'changes_requested')) {
      this.#setBindingState(bindingId, PrBindingState.watching, { expectedState: PrBindingState.readyToMerge, errorCode: null });
    }
    return { unchanged: false, binding: this.get(principal, bindingId) };
  }

  /** Explicit owner control transitions: pause, resume, reset_budget, trigger_fix, sync_now, unbind (controlPullRequestBinding). */
  async control(principal, bindingId, input = {}, { signal } = {}) {
    const row = this.#row(principal, bindingId);
    const cmd = String(input.command ?? '').trim();
    const policy = JSON.parse(row.auto_policy_json);

    if (cmd === 'sync_now') return this.pollAndReact(principal, bindingId, { force: true, signal });
    if (cmd === 'unbind') {
      this.#setBindingState(bindingId, PrBindingState.closed, { errorCode: 'unbound', activeRunId: null });
      this.store.audit(principal, 'pr.unbind', bindingId, PrBindingState.closed, {});
      return this.get(principal, bindingId);
    }
    requireThat(row.state !== PrBindingState.closed, 'pr-binding-closed', 'cannot modify a closed PR binding');
    if (cmd === 'pause') {
      this.#setBindingState(bindingId, PrBindingState.paused, { errorCode: 'paused-by-owner' });
      this.store.audit(principal, 'pr.pause', bindingId, PrBindingState.paused, {});
      return this.get(principal, bindingId);
    }
    if (cmd === 'resume') {
      this.#setBindingState(bindingId, PrBindingState.watching, { errorCode: null, nextPollAt: this.nowFn() });
      this.store.audit(principal, 'pr.resume', bindingId, PrBindingState.watching, {});
      return this.get(principal, bindingId);
    }
    if (cmd === 'reset_budget') {
      const nextMax = input.max_auto_rounds !== undefined ? Number(input.max_auto_rounds) : policy.max_auto_rounds;
      requireThat(Number.isInteger(nextMax) && nextMax >= 0 && nextMax <= 10, 'invalid-input', 'max_auto_rounds must be 0..10');
      policy.max_auto_rounds = nextMax;
      this.store.db.prepare(
        `UPDATE pr_bindings SET state=?, auto_rounds_used=0, auto_policy_json=?, error_code=NULL, next_poll_at=?, updated_at=? WHERE binding_id=?`,
      ).run(PrBindingState.watching, JSON.stringify(policy), this.nowFn(), now(), bindingId);
      this.store.audit(principal, 'pr.reset_budget', bindingId, PrBindingState.watching, { max_auto_rounds: nextMax });
      const view = this.get(principal, bindingId);
      this.#emit({ type: 'pr.updated', binding_id: bindingId, binding: view });
      return view;
    }
    if (cmd === 'trigger_fix') {
      requireThat(!this.inFlight.has(bindingId), 'pr-reaction-in-progress', 'a PR reaction or poll is already in progress for this binding');
      const task = (async () => {
        const ws = this.#loadLiveWorkspace(principal, row.environment_id);
        requireThat(Boolean(ws && ws.connection?.state === ChannelState.connected), 'environment-unavailable', 'workspace must be connected to trigger PR fix');
        requireThat(!this.#hasRunningEnvRun(row.environment_id, principal), 'run-already-active', 'an AgentRun is already running in this environment');
        const claimed = this.store.db.prepare('UPDATE pr_bindings SET state=?, error_code=NULL, updated_at=? WHERE binding_id=? AND state NOT IN (?,?)')
          .run(PrBindingState.reacting, now(), bindingId, PrBindingState.closed, PrBindingState.reacting);
        requireThat(claimed.changes === 1, 'run-already-active', 'PR binding is already reacting or closed');
        const held = this.store.db.prepare("SELECT * FROM pr_reaction_events WHERE binding_id=? AND disposition IN ('held_for_human','queued') ORDER BY created_at ASC LIMIT 20").all(bindingId);
        let snap = { head_sha: row.last_head_sha ?? '', failed_checks: [], feedback: [] };
        try {
          const hostSpec = this.#profileHostSpec(principal, ws.host_id, row.host);
          const adapter = this.adapterFactory(row.provider, this.requester);
          if (typeof adapter?.fetchPullRequestSnapshot === 'function') {
            const liveSnap = await adapter.fetchPullRequestSnapshot({ host_id: ws.host_id, host: row.host, repo: row.repo, prNumber: row.pr_number, api_route: policy.api_route, hostSpec, fetchLogs: true, signal });
            if (liveSnap && !liveSnap.unchanged) snap = liveSnap;
          }
        } catch (err) { console.warn('pr-reactions: live snapshot fetch during trigger_fix skipped:', err?.message ?? err); }
        requireThat(!this.disposed, 'service-disposed', 'PR reaction service stopped');
        const fresh = this.#row(principal, bindingId);
        const dispatched = await this.#dispatchReactionRun(principal, fresh, ws, policy, snap, held);
        requireThat(!this.disposed, 'service-disposed', 'PR reaction service stopped');
        this.store.audit(principal, 'pr.trigger_fix', bindingId, PrBindingState.reacting, { run_id: dispatched.run_id, events: held.length, checks: snap.failed_checks?.length ?? 0 });
        return { run_id: dispatched.run_id, binding: this.get(principal, bindingId) };
      })().finally(() => { this.inFlight.delete(bindingId); });
      this.inFlight.set(bindingId, task);
      return task;
    }
    throw new StudioError('invalid-input', `unsupported pr control command: ${cmd}`);
  }

  async #dispatchReactionRun(principal, row, ws, policy, snap, eventRows) {
    const { checks, comments } = buildDispatchFeedback(eventRows, snap);
    const { prompt } = wrapUntrustedFeedback({
      provider: row.provider, host: row.host, repo: row.repo, prNumber: row.pr_number,
      branch: row.branch, headSha: row.last_head_sha ?? snap.head_sha ?? '',
      round: Math.max(1, row.auto_rounds_used), maxRounds: policy.max_auto_rounds, checks, comments,
    });
    const dispatchFn = this.dispatchRun ?? (({ principal: p, ...req }) => (
      typeof this.coordinator?.dispatchAgentRun === 'function' ? this.coordinator.dispatchAgentRun(p, req) : this.coordinator.dispatch({ principal: p, ...req })
    ));
    let result;
    try {
      result = await dispatchFn({
        principal, op_id: id('pr-op'), environment_id: row.environment_id, session_id: `pr:${row.binding_id}`,
        backend: policy.backend, ...(policy.model ? { model: policy.model } : {}),
        prompt, label: `PR #${row.pr_number} fix #${Math.max(1, row.auto_rounds_used)}`,
      });
    } catch (err) {
      if (!this.disposed) this.#setBindingState(row.binding_id, PrBindingState.awaitingHuman, { errorCode: err?.code ?? 'pr-dispatch-failed', activeRunId: null });
      throw err;
    }
    const runId = result?.run_id ?? result?.id ?? id('run');
    if (this.disposed) return { run_id: runId };
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE pr_bindings SET active_run_id=?, updated_at=? WHERE binding_id=?').run(runId, now(), row.binding_id);
      const upd = this.store.db.prepare("UPDATE pr_reaction_events SET disposition='dispatched', run_id=? WHERE event_id=?");
      for (const ev of eventRows) upd.run(runId, ev.event_id);
    });
    this.#watchRunCompletion(principal, row.binding_id, runId);
    this.#emit({ type: 'pr.updated', binding_id: row.binding_id, binding: this.get(principal, row.binding_id) });
    return { run_id: runId };
  }

  #watchRunCompletion(principal, bindingId, runId) {
    if (!this.coordinator?.subscribe || this.disposed) return;
    const prev = this.runUnsubs.get(runId);
    if (prev) prev();
    let handled = false;
    const finish = ev => {
      if (handled) return;
      handled = true;
      const curUnsub = this.runUnsubs.get(runId);
      this.runUnsubs.delete(runId);
      try { curUnsub?.(); } catch (err) { console.warn('prReactions unsub failed:', err?.message ?? err); }
      void this.#onReactionRunComplete(principal, bindingId, runId, ev);
    };
    const unsub = this.coordinator.subscribe(runId, ev => {
      if (ev?.kind === 'exited') finish(ev);
    });
    this.runUnsubs.set(runId, unsub);
    // Level-triggered catch-up in case the run already exited before subscribe attached (C-P1-7).
    const existing = lookupCoordinatorRun(this.coordinator, principal, runId);
    if (existing && existing.state !== RunState.running) {
      finish({ kind: 'exited', state: existing.state, exit_code: existing.exit_code });
    }
  }

  async #onReactionRunComplete(principal, bindingId, runId, exitEvent) {
    if (this.disposed || this.settlingBindings.has(bindingId)) return;
    this.settlingBindings.add(bindingId);
    const cas = { expectedState: PrBindingState.reacting, expectedActiveRunId: runId };
    try {
      let row;
      try { row = this.#row(principal, bindingId); } catch (err) { console.warn('pr completion row gone:', err?.message ?? err); return; }
      if (row.state !== PrBindingState.reacting || row.active_run_id !== runId) return;
      const policy = JSON.parse(row.auto_policy_json);
      const exitState = exitEvent?.data?.state ?? exitEvent?.state;
      const exitCode = exitEvent?.data?.exit_code ?? exitEvent?.exit_code;
      if (exitState !== RunState.completed && exitCode !== 0) { this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: 'pr-fix-run-failed', activeRunId: null }); return; }
      const ws = this.#loadLiveWorkspace(principal, row.environment_id);
      if (!ws || ws.connection?.state !== ChannelState.connected || !this.git) { this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: 'pr-round-ready-to-push', activeRunId: null }); return; }
      const settled = await settleCompletedReactionRun({ ws, row, policy, targetGit: this.git.for(ws.anchor_path), profiles: this.profiles });
      if (this.disposed) return;
      applySettledReactionOutcome({ settled, bindingId, principal, runId, store: this.store, nowFn: this.nowFn, setBindingState: (bId, st, patch) => this.#setBindingState(bId, st, patch) });
    } catch (err) {
      if (!this.disposed) {
        console.warn('prReactions completion error:', err?.message ?? err);
        this.#setBindingState(bindingId, PrBindingState.awaitingHuman, { ...cas, errorCode: err?.code ?? 'pr-settle-failed', activeRunId: null });
      }
    } finally { this.settlingBindings.delete(bindingId); }
  }

  #loadLiveWorkspace(principal, envId) { try { return this.workspaces.get(principal, envId); } catch { return null; } }
  #isRunActive(runId, principal) { return lookupCoordinatorRun(this.coordinator, principal, runId)?.state === RunState.running; }
  #hasRunningEnvRun(envId, principal) {
    try {
      const list = typeof this.coordinator?.list === 'function' ? this.coordinator.list(principal, { environment_id: envId }) : (this.coordinator?.listRuns?.({ environment_id: envId }) ?? []);
      return list.some(r => r.state === RunState.running);
    } catch { return false; }
  }
  #recordEvent(bindingId, ev, disposition, summary) { return recordPrReactionEvent(this.store.db, bindingId, ev, disposition, summary); }
  #setBindingState(bindingId, state, patch = {}) {
    if (this.disposed) return null;
    const binding = updatePrBindingState(this.store.db, bindingId, state, patch);
    if (binding) this.#emit({ type: 'pr.updated', binding_id: bindingId, binding });
    return binding;
  }
}
