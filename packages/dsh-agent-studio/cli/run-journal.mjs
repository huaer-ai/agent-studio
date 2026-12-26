// D6-B Persistent Run Event Journal, Cross-Restart Parent-Child Tree, Replay, Read-State & Per-Turn Diff Summary (Schema 19).
import { RunState } from '../router/agent-run.mjs';
import { StudioError, now, requireThat } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV, LIMITS } from '../git/git-parse.mjs';
import {
  aggregateFleetUsage, applyEventToUsageAccumulator, createUsageAccumulator, extractEventUsage, finalizeUsageSummary,
} from './run-usage.mjs';
import { redactStructuredValue, redactSubagentText } from './sandbox-subagent-helpers.mjs';

const TERMINAL_STATES = new Set([RunState.completed, RunState.interrupted, RunState.failed]);
const VALID_STATES = new Set([RunState.running, RunState.completed, RunState.interrupted, RunState.failed]);
const MAX_EVENT_JSON_BYTES = 16 * 1024;
const MAX_DIFF_FILES = 200;

const redactText = raw => redactSubagentText(raw);

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function serializeBoundedEventData(kind, data) {
  let text = redactText(JSON.stringify(data ?? {}));
  if (Buffer.byteLength(text, 'utf8') <= MAX_EVENT_JSON_BYTES) return text;
  const preview = redactText(typeof data?.text === 'string' ? data.text : (typeof data?.delta === 'string' ? data.delta : text)).slice(0, 4096);
  const extracted = extractEventUsage({ kind, data });
  const stub = { truncated: true, preview };
  if (extracted) {
    stub.usage = {
      input_tokens: extracted.input_tokens,
      output_tokens: extracted.output_tokens,
      cache_read_tokens: extracted.cache_read_tokens,
      cache_write_tokens: extracted.cache_write_tokens,
      total_tokens: extracted.total_tokens,
    };
    if (extracted.cost_usd > 0) stub.total_cost_usd = extracted.cost_usd;
    if (extracted.turns > 0) stub.num_turns = extracted.turns;
    if (extracted.duration_ms > 0) stub.duration_ms = extracted.duration_ms;
    if (extracted.cumulative) stub.cumulative = true;
  }
  return JSON.stringify(stub);
}

function formatHistoryRow(row) {
  if (!row) return null;
  const diffSummary = safeJsonParse(row.diff_summary_json, null);
  return {
    run_id: row.run_id, principal_id: row.principal_id, environment_id: row.environment_id,
    ...(row.host_id ? { host_id: row.host_id } : {}),
    session_id: row.session_id,
    ...(row.parent_session_id ? { parent_session_id: row.parent_session_id } : {}),
    ...(row.parent_run_id ? { parent_run_id: row.parent_run_id } : {}),
    ...(row.root_run_id ? { root_run_id: row.root_run_id } : {}),
    ...(row.label ? { label: row.label } : {}),
    backend: row.backend, model: row.model ?? '', state: row.state,
    exit_code: row.exit_code ?? null, error: row.error_code ?? null, last_seq: row.last_seq ?? 0,
    ...(diffSummary ? { diff_summary: diffSummary } : {}),
    read: Boolean(row.read_at), ...(row.read_at ? { read_at: row.read_at } : {}),
    started_at: row.started_at, ...(row.finished_at ? { finished_at: row.finished_at } : {}),
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** Parse `git diff --numstat -z` output safely (handles filenames with spaces/tabs). */
export function parseNumstatZ(raw) {
  const tokens = String(raw ?? '').split('\0');
  const stats = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0], delRaw = parts[1];
    let filePath = parts.slice(2).join('\t');
    if (filePath === '' && i + 2 < tokens.length) { i += 2; filePath = tokens[i]; }
    if (!filePath) continue;
    const binary = addRaw === '-' || delRaw === '-';
    stats.set(filePath, {
      additions: binary ? 0 : (Number.parseInt(addRaw, 10) || 0),
      deletions: binary ? 0 : (Number.parseInt(delRaw, 10) || 0),
      binary,
    });
  }
  return stats;
}

/** Compute a structured per-turn Git diff summary strictly through the target GitService. */
export async function computeWorkspaceDiffSummary(gitService, { baseRef = 'HEAD', signal } = {}) {
  requireThat(gitService && typeof gitService.status === 'function' && typeof gitService.run === 'function', 'invalid-git-service');
  const status = await gitService.status(signal);
  const entries = Array.isArray(status.entries) ? status.entries : [];
  const runOpts = { cwd: gitService.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: LIMITS.output, signal };
  let numstat = new Map();
  if (status.branch?.oid) {
    const res = await gitService.run([gitService.git, ...BASE_CONFIG, 'diff', '--numstat', '-z', baseRef], runOpts);
    if (res.exitCode === 0) numstat = parseNumstatZ(res.stdout);
  } else {
    const cached = await gitService.run([gitService.git, ...BASE_CONFIG, 'diff', '--cached', '--numstat', '-z'], runOpts);
    if (cached.exitCode === 0) numstat = parseNumstatZ(cached.stdout);
  }

  let staged = 0, unstaged = 0, untracked = 0, additions = 0, deletions = 0;
  const files = [];
  for (const e of entries) {
    if (e.kind === 'untracked') untracked += 1;
    else { if (e.staged) staged += 1; if (e.unstaged) unstaged += 1; }
    const stat = numstat.get(e.path) ?? { additions: 0, deletions: 0, binary: false };
    additions += stat.additions;
    deletions += stat.deletions;
    if (files.length < MAX_DIFF_FILES) {
      files.push({
        path: redactText(String(e.path ?? '')),
        kind: e.kind ?? (e.staged ? 'staged' : 'modified'),
        staged: Boolean(e.staged), unstaged: Boolean(e.unstaged),
        additions: stat.additions, deletions: stat.deletions,
        ...(stat.binary ? { binary: true } : {}),
      });
    }
  }
  return {
    branch: status.branch?.head ? redactText(String(status.branch.head)) : null,
    head: status.branch?.oid ?? null,
    dirty: staged > 0 || unstaged > 0 || untracked > 0,
    staged, unstaged, untracked,
    total_files: entries.length, truncated_files: entries.length > MAX_DIFF_FILES,
    additions, deletions, files,
    execution_location: gitService.sandbox ? 'container' : 'host',
    captured_at: now(),
  };
}

export class RunJournal {
  #store; #ready = null; #pruneTimer = null; #disposed = false;

  constructor({ store } = {}) {
    this.#store = store ?? null;
  }

  hasTables() {
    if (this.#disposed) return false;
    if (this.#ready !== null) return this.#ready;
    if (!this.#store?.db) return false;
    try {
      const rows = this.#store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('run_history','run_events')").all();
      this.#ready = rows.length === 2;
    } catch {
      this.#ready = false;
    }
    return this.#ready;
  }

  start({ retentionDays = 30 } = {}) {
    if (this.#disposed || this.#pruneTimer || !this.hasTables()) return;
    const runPrune = () => {
      if (this.#disposed) return;
      try { this.pruneOldHistory(retentionDays); }
      catch (err) { console.warn('run_journal prune failed:', err?.message ?? err); }
    };
    runPrune();
    this.#pruneTimer = setInterval(runPrune, 6 * 3_600_000);
    this.#pruneTimer.unref?.();
  }

  dispose() {
    this.#disposed = true;
    this.#ready = false;
    if (this.#pruneTimer) { clearInterval(this.#pruneTimer); this.#pruneTimer = null; }
  }

  #runTx(fn) {
    if (typeof this.#store?.transaction === 'function') return this.#store.transaction(fn);
    return fn();
  }

  upsertRun(principal, runView, meta = {}) {
    if (!this.hasTables() || !runView?.run_id) return null;
    const db = this.#store.db;
    const runId = runView.run_id;
    const existingAny = db.prepare('SELECT * FROM run_history WHERE run_id=?').get(runId);
    if (existingAny && existingAny.principal_id !== principal) return null;
    const existing = existingAny ?? null;
    const ts = now();
    let state = VALID_STATES.has(runView.state) ? runView.state : (existing?.state ?? RunState.running);
    // Terminal monotonicity: never regress a terminal run back to 'running',
    // except allow a real daemon/coordinator state update to supersede synthetic 'daemon-restarted'.
    const syntheticRestart = existing?.state === RunState.interrupted && existing?.error_code === 'daemon-restarted';
    if (existing && TERMINAL_STATES.has(existing.state) && !TERMINAL_STATES.has(state) && !syntheticRestart) state = existing.state;
    const parentRunId = meta.parent_run_id ?? runView.parent_run_id ?? existing?.parent_run_id ?? null;
    const parentSessionId = meta.parent_session_id ?? runView.parent_session_id ?? existing?.parent_session_id ?? null;
    const rawLabel = meta.label ?? runView.label ?? existing?.label ?? null;
    const label = rawLabel ? redactText(String(rawLabel)).slice(0, 200) : null;
    const hostId = meta.host_id ?? existing?.host_id ?? null;
    const envId = existing?.environment_id || runView.environment_id || '';
    const sessId = existing?.session_id || runView.session_id || '';
    let rootRunId = meta.root_run_id ?? existing?.root_run_id ?? null;
    if ((!rootRunId || (rootRunId === runId && parentRunId && parentRunId !== runId)) && parentRunId) {
      const pRow = db.prepare('SELECT root_run_id, run_id FROM run_history WHERE run_id=? AND principal_id=?').get(parentRunId, principal);
      rootRunId = pRow?.root_run_id || pRow?.run_id || parentRunId;
    }
    if (!rootRunId) rootRunId = runId;

    const lastSeq = Math.max(Number(existing?.last_seq ?? 0), Number(runView.last_seq ?? 0));
    const exitCode = runView.exit_code !== undefined && runView.exit_code !== null ? runView.exit_code : (existing?.exit_code ?? null);
    const errorCode = runView.error
      ? redactText(String(runView.error)).slice(0, 500)
      : (syntheticRestart && (state === RunState.running || state === RunState.completed) ? null : (existing?.error_code ?? null));
    const explicitFinished = typeof runView.finished_at === 'string' && runView.finished_at ? runView.finished_at : null;
    const finishedAt = TERMINAL_STATES.has(state)
      ? (syntheticRestart && state !== RunState.interrupted ? (explicitFinished ?? ts) : (existing?.finished_at ?? explicitFinished ?? ts))
      : (syntheticRestart ? null : (existing?.finished_at ?? null));
    const createdAt = existing?.created_at ?? runView.created_at ?? ts;
    const startedAt = existing?.started_at ?? runView.created_at ?? ts;

    if (existing) {
      db.prepare(`
        UPDATE run_history SET
          environment_id=?, session_id=?, host_id=?, parent_session_id=?, parent_run_id=?, root_run_id=?, label=?, model=?,
          state=?, exit_code=?, error_code=?, last_seq=?, finished_at=?, updated_at=?
        WHERE run_id=? AND principal_id=?
      `).run(
        envId, sessId, hostId, parentSessionId, parentRunId, rootRunId, label, runView.model ?? existing.model ?? '',
        state, exitCode, errorCode, lastSeq, finishedAt, ts, runId, principal,
      );
    } else {
      db.prepare(`
        INSERT INTO run_history(
          run_id, principal_id, environment_id, host_id, session_id, parent_session_id, parent_run_id,
          root_run_id, label, backend, model, state, exit_code, error_code, last_seq,
          diff_summary_json, read_at, started_at, finished_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?)
      `).run(
        runId, principal, envId, hostId, sessId,
        parentSessionId, parentRunId, rootRunId, label, runView.backend ?? 'dsh', runView.model ?? '',
        state, exitCode, errorCode, lastSeq, startedAt, finishedAt, createdAt, ts,
      );
    }
    return formatHistoryRow(db.prepare('SELECT * FROM run_history WHERE run_id=? AND principal_id=?').get(runId, principal));
  }

  appendEvent(runId, ev) {
    if (!this.hasTables() || !runId || !ev) return false;
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq > 0 ? ev.seq : 0;
    if (seq <= 0) return false;
    const db = this.#store.db;
    return this.#runTx(() => {
      const existing = db.prepare('SELECT run_id, state, error_code, last_seq, finished_at FROM run_history WHERE run_id=?').get(runId);
      if (!existing) return false;
      const ts = typeof ev.timestamp === 'string' && ev.timestamp ? ev.timestamp : now();
      const kind = String(ev.kind ?? 'event').slice(0, 64);
      const payload = serializeBoundedEventData(kind, ev.data ?? {});
      const ins = db.prepare('INSERT OR IGNORE INTO run_events(run_id, seq, kind, payload_json, created_at) VALUES(?,?,?,?,?)').run(
        runId, seq, kind, payload, ts,
      );
      const nextSeq = Math.max(Number(existing.last_seq ?? 0), seq);
      const canSupersede = !TERMINAL_STATES.has(existing.state)
        || (existing.state === RunState.interrupted && existing.error_code === 'daemon-restarted');
      if (kind === 'exited' && canSupersede) {
        const exitCode = typeof ev.data?.exit_code === 'number' ? ev.data.exit_code : null;
        const explicitState = TERMINAL_STATES.has(ev.data?.state) ? ev.data.state : null;
        const termState = explicitState ?? (exitCode === 0 ? RunState.completed : RunState.failed);
        const errText = ev.data?.error ? redactText(String(ev.data.error)).slice(0, 500) : null;
        const nextErr = errText ?? (existing.error_code === 'daemon-restarted' ? null : existing.error_code);
        db.prepare('UPDATE run_history SET last_seq=?, state=?, exit_code=?, error_code=?, finished_at=?, updated_at=? WHERE run_id=?').run(
          nextSeq, termState, exitCode, nextErr, ts, now(), runId,
        );
      } else if (nextSeq > Number(existing.last_seq ?? 0)) {
        db.prepare('UPDATE run_history SET last_seq=?, updated_at=? WHERE run_id=?').run(nextSeq, now(), runId);
      }
      return (ins?.changes ?? 0) > 0;
    });
  }

  #attachUsageSummaries(formattedRows) {
    if (!this.hasTables() || formattedRows.length === 0) return formattedRows;
    const accMap = new Map();
    const CHUNK = 400;
    for (let i = 0; i < formattedRows.length; i += CHUNK) {
      const ids = formattedRows.slice(i, i + CHUNK).map(r => r.run_id);
      const placeholders = ids.map(() => '?').join(',');
      const evRows = this.#store.db.prepare(
        `SELECT run_id, kind, payload_json FROM run_events WHERE run_id IN (${placeholders}) AND kind IN ('usage','tool_call','assistant_delta','stdout') ORDER BY run_id ASC, seq ASC`,
      ).all(...ids);
      for (const evRow of evRows) {
        let acc = accMap.get(evRow.run_id);
        if (!acc) { acc = createUsageAccumulator(); accMap.set(evRow.run_id, acc); }
        applyEventToUsageAccumulator(acc, { kind: evRow.kind, data: safeJsonParse(evRow.payload_json, {}) });
      }
    }
    return formattedRows.map(r => ({ ...r, usage_summary: finalizeUsageSummary(accMap.get(r.run_id), r) }));
  }

  getRun(principal, runId) {
    if (!this.hasTables()) return null;
    const row = this.#store.db.prepare('SELECT * FROM run_history WHERE run_id=? AND principal_id=?').get(runId, principal);
    const formatted = formatHistoryRow(row);
    return formatted ? this.#attachUsageSummaries([formatted])[0] : null;
  }

  listRunIds(principal) {
    if (!this.hasTables()) return new Set();
    const rows = this.#store.db.prepare('SELECT run_id FROM run_history WHERE principal_id=?').all(principal);
    return new Set(rows.map(r => r.run_id));
  }

  /** Aggregate fleet usage across ALL retained runs for principal (no LIMIT 500 window dropoff for budget caps). */
  getFleetUsageTotals(principal) {
    if (!this.hasTables()) return aggregateFleetUsage([]);
    const rows = this.#store.db.prepare('SELECT * FROM run_history WHERE principal_id=?').all(principal).map(formatHistoryRow);
    return aggregateFleetUsage(this.#attachUsageSummaries(rows));
  }

  listHistory(principal, { environment_id, host_id, session_id, parent_session_id, parent_run_id, root_run_id, state, include_read = true, limit = 100 } = {}) {
    if (!this.hasTables()) return [];
    const clauses = ['principal_id=?'];
    const params = [principal];
    if (environment_id) { clauses.push('environment_id=?'); params.push(environment_id); }
    if (host_id) { clauses.push('host_id=?'); params.push(host_id); }
    if (session_id) { clauses.push('session_id=?'); params.push(session_id); }
    if (parent_session_id) { clauses.push('parent_session_id=?'); params.push(parent_session_id); }
    if (parent_run_id) { clauses.push('parent_run_id=?'); params.push(parent_run_id); }
    if (root_run_id) { clauses.push('root_run_id=?'); params.push(root_run_id); }
    if (state) {
      requireThat(VALID_STATES.has(state), 'invalid-input', `invalid state: ${state}`);
      clauses.push('state=?'); params.push(state);
    }
    if (include_read === false) clauses.push('read_at IS NULL');
    const safeLimit = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 100));
    params.push(safeLimit);
    const rows = this.#store.db.prepare(`SELECT * FROM run_history WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, created_at DESC LIMIT ?`).all(...params).map(formatHistoryRow);
    return this.#attachUsageSummaries(rows);
  }

  getFleetUsage(principal, opts = {}) {
    const runs = this.listHistory(principal, { ...opts, limit: opts.limit ?? 200 });
    return { runs, totals: aggregateFleetUsage(runs) };
  }

  /** Reconstruct full persisted parent -> child run tree across central restarts (cycle-safe). */
  getTree(principal, opts = {}) {
    const rows = this.listHistory(principal, { ...opts, limit: opts.limit ?? 200 });
    const byId = new Map(rows.map(r => [r.run_id, { ...r, children: [] }]));
    const createsCycle = (childId, parentId) => {
      let cur = parentId;
      const seen = new Set([childId]);
      while (cur) {
        if (seen.has(cur)) return true;
        seen.add(cur);
        cur = byId.get(cur)?.parent_run_id ?? null;
      }
      return false;
    };
    const roots = [];
    for (const node of byId.values()) {
      if (node.parent_run_id && byId.has(node.parent_run_id) && !createsCycle(node.run_id, node.parent_run_id)) {
        byId.get(node.parent_run_id).children.push(node);
      } else {
        roots.push(node);
      }
    }
    return { count: rows.length, roots };
  }

  replayEvents(principal, runId, { after_seq = 0, limit = 200 } = {}) {
    requireThat(this.hasTables(), 'journal-unavailable', 'run journal tables are not initialized');
    const run = this.getRun(principal, runId);
    requireThat(Boolean(run), 'run-not-found', `run ${runId} not found in history`);
    const safeAfter = Number.isSafeInteger(after_seq) && after_seq >= 0 ? after_seq : 0;
    const safeLimit = Math.max(1, Math.min(1000, Number.isSafeInteger(limit) ? limit : 200));
    const rows = this.#store.db.prepare(
      'SELECT seq, kind, payload_json, created_at FROM run_events WHERE run_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
    ).all(runId, safeAfter, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const events = sliced.map(r => ({
      run_id: runId, seq: r.seq, kind: r.kind,
      data: safeJsonParse(r.payload_json, {}), timestamp: r.created_at,
    }));
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : run.last_seq;
    return { run, events, last_seq: lastSeq, has_more: hasMore };
  }

  markRead(principal, runId, read = true) {
    requireThat(this.hasTables(), 'journal-unavailable', 'run journal tables are not initialized');
    const row = this.#store.db.prepare('SELECT run_id FROM run_history WHERE run_id=? AND principal_id=?').get(runId, principal);
    requireThat(Boolean(row), 'run-not-found', `run ${runId} not found in history`);
    this.#store.db.prepare('UPDATE run_history SET read_at=?, updated_at=? WHERE run_id=? AND principal_id=?').run(read ? now() : null, now(), runId, principal);
    return this.getRun(principal, runId);
  }

  saveDiffSummary(principal, runId, summary) {
    if (!this.hasTables()) return null;
    const row = this.#store.db.prepare('SELECT run_id FROM run_history WHERE run_id=? AND principal_id=?').get(runId, principal);
    if (!row) return null;
    const safeSummary = redactStructuredValue(summary);
    this.#store.db.prepare('UPDATE run_history SET diff_summary_json=?, updated_at=? WHERE run_id=? AND principal_id=?').run(
      JSON.stringify(safeSummary), now(), runId, principal,
    );
    return this.getRun(principal, runId);
  }

  /** Archive removed-workspace runs so deleted temp worktrees/sandboxes never pollute live Inbox or show zombie running state. */
  archiveWorkspace(environmentId) {
    if (!this.hasTables() || !environmentId) return 0;
    const ts = now();
    return this.#store.db.prepare(
      `UPDATE run_history
          SET read_at = COALESCE(read_at, ?),
              state = CASE WHEN state = 'running' THEN 'interrupted' ELSE state END,
              error_code = CASE WHEN state = 'running' THEN COALESCE(error_code, 'workspace-removed') ELSE error_code END,
              finished_at = CASE WHEN state = 'running' THEN COALESCE(finished_at, ?) ELSE finished_at END,
              updated_at = ?
        WHERE environment_id = ?`,
    ).run(ts, ts, ts, environmentId).changes;
  }

  /** Reconcile stale pre-restart running rows absent from live coordinator runs so zombie tasks never linger. */
  reconcileStaleRunning(principal, liveRunIds, { minAgeMs = 60_000, nowMs = Date.now(), onlineHostIds = null } = {}) {
    if (!this.hasTables() || !principal) return 0;
    const cutoff = new Date(nowMs - minAgeMs).toISOString();
    const stale = this.#store.db.prepare(
      `SELECT run_id, host_id FROM run_history WHERE principal_id=? AND state='running' AND updated_at < ?`,
    ).all(principal, cutoff);
    if (stale.length === 0) return 0;
    const live = liveRunIds instanceof Set ? liveRunIds : new Set(liveRunIds ?? []);
    const online = onlineHostIds instanceof Set ? onlineHostIds : null;
    const ts = now();
    let changed = 0;
    const upd = this.#store.db.prepare(
      `UPDATE run_history SET state='interrupted', error_code=COALESCE(error_code,'daemon-restarted'),
         finished_at=COALESCE(finished_at,(SELECT MAX(created_at) FROM run_events WHERE run_id=run_history.run_id),updated_at,started_at,?),
         updated_at=? WHERE run_id=? AND principal_id=? AND state='running'`,
    );
    for (const row of stale) {
      if (live.has(row.run_id)) continue;
      if (online && row.host_id && !online.has(row.host_id)) continue;
      changed += upd.run(ts, ts, row.run_id, principal).changes;
    }
    return changed;
  }

  /** K11 bounded retention: prune aged terminal rows + stale zombie running rows older than retentionDays. */
  pruneOldHistory(retentionDays = 30, nowMs = Date.now()) {
    if (!this.hasTables()) return 0;
    const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 30;
    const cutoff = new Date(nowMs - days * 86_400_000).toISOString();
    return this.#store.db.prepare(
      `DELETE FROM run_history WHERE (state IN ('completed','interrupted','failed') AND COALESCE(finished_at, updated_at) < ?) OR (state='running' AND updated_at < ?)`,
    ).run(cutoff, cutoff).changes;
  }
}
