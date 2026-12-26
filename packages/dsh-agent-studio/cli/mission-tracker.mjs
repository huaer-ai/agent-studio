// Live Collaborative Mission Tracker for multi-stage Pipelines & Coder<->Reviewer Loops.
// Provides real-time stage/round progress, redacted blackboard visibility, mid-flight operator steer guidance,
// and clean cancellation without mutating SQLite schema or leaking secrets/paths over K9 SSE.
import { randomBytes } from 'node:crypto';
import { StudioError, requireThat } from '../store.mjs';
import { redactSubagentDiagnostic, redactSubagentText } from './sandbox-subagent-helpers.mjs';

const MAX_RETAINED_MISSIONS = 24;
const MAX_PERSISTED_MISSIONS = 10;
const MAX_BLACKBOARD_ITEMS = 12;
const MAX_GUIDANCE_ITEMS = 16;
const MISSION_KV_PREFIX = 'mission_history:';

function makeMissionId(kind) {
  return `msn_${String(kind ?? 'run').slice(0, 6)}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

function clipMissionText(raw, maxLen) {
  let s = redactSubagentText(String(raw ?? '')).trim();
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const parsed = JSON.parse(s);
      const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      const msg = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
      const code = typeof errObj?.code === 'string' ? errObj.code.trim() : '';
      if (msg) s = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
    } catch { /* keep raw string */ }
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, Math.max(1, maxLen - 1));
  const sep = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('，'), cut.lastIndexOf('。'), cut.lastIndexOf(';'));
  return `${(sep > maxLen * 0.6 ? cut.slice(0, sep) : cut).trimEnd()}…`;
}

function sanitizeBlackboardEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const issues = Array.isArray(entry.issues)
    ? entry.issues.slice(0, 8).map(i => ({
        severity: String(i?.severity ?? 'major').slice(0, 16),
        ...(typeof i?.file === 'string' && i.file.trim() ? { file: i.file.trim().slice(0, 160) } : {}),
        detail: clipMissionText(i?.detail ?? '', 380),
      }))
    : [];
  return {
    ...(Number.isInteger(entry.round) ? { round: entry.round } : {}),
    ...(typeof entry.stage === 'string' && entry.stage ? { stage: entry.stage.slice(0, 64) } : {}),
    ...(typeof entry.verdict === 'string' && entry.verdict ? { verdict: entry.verdict.slice(0, 32) } : {}),
    ...(typeof entry.summary === 'string' && entry.summary ? { summary: clipMissionText(entry.summary, 480) } : {}),
    ...(issues.length > 0 ? { issues } : {}),
    ts: entry.ts || new Date().toISOString(),
  };
}

export class MissionTracker {
  #missions = new Map();
  #listeners = new Set();
  #store = null;
  #hydrated = new Set();

  constructor({ store } = {}) { if (store) this.bindStore(store); }

  /** Bind SQLite StateStore so mission blackboards survive control-plane restarts (zero schema change). */
  bindStore(store) {
    if (store?.db && this.#store !== store) {
      this.#store = store;
      this.#hydrated.clear();
    }
  }

  #hydrate(principal) {
    const p = String(principal ?? '');
    if (!this.#store?.db || !p || this.#hydrated.has(p)) return;
    this.#hydrated.add(p);
    try {
      const row = this.#store.db.prepare('SELECT value FROM deployment WHERE key=?').get(`${MISSION_KV_PREFIX}${p}`);
      if (!row?.value) return;
      const items = JSON.parse(row.value);
      if (!Array.isArray(items)) return;
      for (const item of items.slice(0, MAX_PERSISTED_MISSIONS)) {
        if (!item?.mission_id || this.#missions.has(item.mission_id)) continue;
        const staleRunning = item.state === 'running';
        this.#missions.set(item.mission_id, {
          mission_id: String(item.mission_id),
          principal: p,
          kind: String(item.kind || 'pipeline').slice(0, 32),
          title: redactSubagentText(String(item.title || 'Mission')).slice(0, 140),
          state: staleRunning ? 'interrupted' : String(item.state || 'completed').slice(0, 32),
          phase: staleRunning ? 'interrupted' : String(item.phase || item.state || 'completed').slice(0, 64),
          current_step: Number.isInteger(item.current_step) ? item.current_step : 1,
          total_steps: Number.isInteger(item.total_steps) ? item.total_steps : 1,
          workspace_id: item.workspace_id || null,
          workspace_name: item.workspace_name || null,
          branch: item.branch || null,
          active_run_ids: new Set(),
          blackboard: Array.isArray(item.blackboard) ? item.blackboard.map(sanitizeBlackboardEntry).filter(Boolean).slice(-MAX_BLACKBOARD_ITEMS) : [],
          guidance: Array.from({ length: Math.min(MAX_GUIDANCE_ITEMS, Number(item.guidance_count) || 0) }, () => ({ text: '', added_at: item.updated_at || '' })),
          pendingGuidance: [],
          summary: staleRunning ? 'Interrupted by control-plane restart' : (item.summary ? clipMissionText(redactSubagentDiagnostic(String(item.summary), 520), 480) : null),
          started_at: item.started_at || new Date().toISOString(),
          updated_at: item.updated_at || item.started_at || new Date().toISOString(),
          finished_at: item.finished_at || item.updated_at || new Date().toISOString(),
          ctrl: new AbortController(),
        });
      }
    } catch (err) {
      console.warn('agent-studio: mission history hydrate skipped:', err?.message ?? err);
    }
  }

  #persist(principal) {
    const p = String(principal ?? '');
    if (!this.#store?.db || !p) return;
    this.#hydrate(p);
    try {
      const views = [];
      for (const rec of this.#missions.values()) {
        if (rec.principal === p) views.push(this.#view(rec));
      }
      views.sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1));
      const payload = JSON.stringify(views.slice(0, MAX_PERSISTED_MISSIONS));
      this.#store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(`${MISSION_KV_PREFIX}${p}`, payload);
    } catch (err) {
      console.warn('agent-studio: mission history persist skipped:', err?.message ?? err);
    }
  }

  onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  #emit(action, rec) {
    const view = this.#view(rec);
    for (const fn of [...this.#listeners]) {
      try { fn({ action, mission: view }); } catch (err) {
        console.warn('agent-studio: mission tracker listener error:', err?.message ?? err);
      }
    }
  }

  #view(rec) {
    return {
      mission_id: rec.mission_id,
      kind: rec.kind,
      title: rec.title,
      state: rec.state,
      phase: rec.phase,
      current_step: rec.current_step,
      total_steps: rec.total_steps,
      ...(rec.workspace_id ? { workspace_id: rec.workspace_id } : {}),
      ...(rec.workspace_name ? { workspace_name: rec.workspace_name } : {}),
      ...(rec.branch ? { branch: rec.branch } : {}),
      active_run_ids: [...rec.active_run_ids],
      blackboard: rec.blackboard.slice(-MAX_BLACKBOARD_ITEMS),
      guidance_count: rec.guidance.length,
      pending_guidance: rec.pendingGuidance.length,
      ...(rec.summary ? { summary: rec.summary } : {}),
      started_at: rec.started_at,
      updated_at: rec.updated_at,
      ...(rec.finished_at ? { finished_at: rec.finished_at } : {}),
    };
  }

  start({ principal = 'owner', kind = 'pipeline', title = '', totalSteps = 1, workspaceId = null, workspaceName = null, branch = null } = {}) {
    const missionId = makeMissionId(kind);
    const now = new Date().toISOString();
    const ctrl = new AbortController();
    const rec = {
      mission_id: missionId,
      principal: String(principal ?? 'owner'),
      kind: String(kind || 'pipeline').slice(0, 32),
      title: redactSubagentText(String(title || kind || 'Mission')).slice(0, 140),
      state: 'running',
      phase: 'starting',
      current_step: 1,
      total_steps: Math.max(1, Number.isInteger(totalSteps) ? totalSteps : 1),
      workspace_id: workspaceId || null,
      workspace_name: workspaceName ? String(workspaceName).slice(0, 96) : null,
      branch: branch ? String(branch).slice(0, 120) : null,
      active_run_ids: new Set(),
      blackboard: [],
      guidance: [],
      pendingGuidance: [],
      summary: null,
      started_at: now,
      updated_at: now,
      finished_at: null,
      ctrl,
    };
    this.#missions.set(missionId, rec);
    if (this.#missions.size > MAX_RETAINED_MISSIONS) {
      for (const [k, v] of this.#missions) {
        if (v.state !== 'running') {
          this.#missions.delete(k);
          if (this.#missions.size <= MAX_RETAINED_MISSIONS) break;
        }
      }
    }
    this.#persist(rec.principal);
    this.#emit('started', rec);
    return { mission_id: missionId, signal: ctrl.signal, view: this.#view(rec) };
  }

  update(missionId, patch = {}) {
    const rec = this.#missions.get(missionId);
    if (!rec) return null;
    if (typeof patch.phase === 'string') rec.phase = patch.phase.slice(0, 64);
    if (Number.isInteger(patch.current_step)) rec.current_step = Math.max(1, patch.current_step);
    if (Number.isInteger(patch.total_steps)) rec.total_steps = Math.max(1, patch.total_steps);
    if (patch.workspace_id) rec.workspace_id = String(patch.workspace_id);
    if (patch.workspace_name) rec.workspace_name = String(patch.workspace_name).slice(0, 96);
    if (patch.branch) rec.branch = String(patch.branch).slice(0, 120);
    if (Array.isArray(patch.active_run_ids)) {
      rec.active_run_ids = new Set(patch.active_run_ids.filter(id => typeof id === 'string' && id));
    }
    if (patch.blackboard_entry) {
      const clean = sanitizeBlackboardEntry(patch.blackboard_entry);
      if (clean) {
        rec.blackboard.push(clean);
        if (rec.blackboard.length > MAX_BLACKBOARD_ITEMS) rec.blackboard.splice(0, rec.blackboard.length - MAX_BLACKBOARD_ITEMS);
        this.#persist(rec.principal);
      }
    }
    rec.updated_at = new Date().toISOString();
    this.#emit('updated', rec);
    return this.#view(rec);
  }

  /** Drain queued mid-flight operator steer guidance for injection into the next stage/round prompt. */
  consumeGuidance(missionId) {
    const rec = this.#missions.get(missionId);
    if (!rec || rec.pendingGuidance.length === 0) return [];
    const items = rec.pendingGuidance.splice(0);
    rec.updated_at = new Date().toISOString();
    return items;
  }

  addGuidance(principal, missionId, rawText, { queueForNextStep = true } = {}) {
    const rec = this.#missions.get(missionId);
    requireThat(Boolean(rec && rec.principal === String(principal ?? '')), 'mission-not-found', `mission ${missionId} not found`);
    requireThat(rec.state === 'running', 'invalid-state', `mission ${missionId} is no longer running`);
    const clean = redactSubagentText(String(rawText ?? '').trim()).slice(0, 1600);
    requireThat(clean.length > 0, 'invalid-input', 'steer text cannot be empty');
    const item = { text: clean, added_at: new Date().toISOString() };
    rec.guidance.push(item);
    if (rec.guidance.length > MAX_GUIDANCE_ITEMS) rec.guidance.splice(0, rec.guidance.length - MAX_GUIDANCE_ITEMS);
    if (queueForNextStep) rec.pendingGuidance.push(item);
    rec.updated_at = item.added_at;
    this.#emit('steered', rec);
    return { mission: this.#view(rec), text: clean, active_run_ids: [...rec.active_run_ids] };
  }

  abort(principal, missionId, reason = 'operator aborted mission') {
    const rec = this.#missions.get(missionId);
    requireThat(Boolean(rec && rec.principal === String(principal ?? '')), 'mission-not-found', `mission ${missionId} not found`);
    if (rec.state !== 'running') return this.#view(rec);
    rec.state = 'aborted';
    rec.phase = 'aborted';
    rec.summary = redactSubagentDiagnostic(reason, 320);
    rec.finished_at = new Date().toISOString();
    rec.updated_at = rec.finished_at;
    rec.active_run_ids.clear();
    try { rec.ctrl.abort(reason); } catch { /* ignore */ }
    this.#persist(rec.principal);
    this.#emit('aborted', rec);
    return this.#view(rec);
  }

  complete(missionId, { state = 'completed', summary = '' } = {}) {
    const rec = this.#missions.get(missionId);
    if (!rec || rec.state !== 'running') return rec ? this.#view(rec) : null;
    rec.state = String(state || 'completed').slice(0, 32);
    rec.phase = rec.state;
    if (summary) rec.summary = clipMissionText(redactSubagentDiagnostic(summary, 520), 480);
    rec.active_run_ids.clear();
    rec.finished_at = new Date().toISOString();
    rec.updated_at = rec.finished_at;
    this.#persist(rec.principal);
    this.#emit('completed', rec);
    return this.#view(rec);
  }

  get(principal, missionId) {
    this.#hydrate(principal);
    const rec = this.#missions.get(missionId);
    if (!rec || rec.principal !== String(principal ?? '')) throw new StudioError('mission-not-found', `mission ${missionId} not found`);
    return this.#view(rec);
  }

  list(principal, { includeFinished = true, limit = 12 } = {}) {
    this.#hydrate(principal);
    const p = String(principal ?? '');
    const out = [];
    for (const rec of this.#missions.values()) {
      if (rec.principal !== p) continue;
      if (!includeFinished && rec.state !== 'running') continue;
      out.push(this.#view(rec));
    }
    out.sort((a, b) => (a.state === 'running' ? -1 : 0) - (b.state === 'running' ? -1 : 0) || (b.updated_at > a.updated_at ? 1 : -1));
    return out.slice(0, Math.max(1, Math.min(24, limit)));
  }

  reset() {
    this.#missions.clear();
    this.#hydrated.clear();
  }
}

export const sharedMissionTracker = new MissionTracker();
