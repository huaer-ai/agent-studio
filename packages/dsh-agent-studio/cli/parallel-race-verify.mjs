// Wave V1 Flagship Moat Loop: Overnight Parallel Race -> :ro Verifier -> Morning Decision Card -> One-Tap Adopt.
// Runs Linux VFS :ro Verifier directly on isolated race candidate worktrees, persists verifiable verdicts,
// ranks candidates deterministically, and emits a secret-redacted Morning Decision Card into the Attention Inbox.
import { ChannelState, EnvironmentState, StudioError, fields, requireThat, text } from '../store.mjs';
import { redact } from '../git/git-parse.mjs';
import { loadWorkspaceRaces, mutateWorkspaceRace } from './parallel-race.mjs';

export const RACE_VERIFY_RPC_METHODS = Object.freeze([
  'race.verify',
  'race.decision_card',
]);

const DEFAULT_VERIFY_PROMPT = 'Run the project test suite, inspect the git diff for regressions and edge cases, and report concrete pass/fail findings.';
const VERDICT_RANK = Object.freeze({ pass: 0, warn: 1, needs_human: 1, unverified: 2, fail: 3 });

function scrubText(value, maxLen = 320) {
  const clean = redact(String(value ?? ''), []).replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function normalizeVerifierResult(raw, backend) {
  const verdictRaw = String(raw?.verdict ?? 'needs_human').trim().toLowerCase();
  const verdict = ['pass', 'fail', 'warn', 'needs_human'].includes(verdictRaw) ? verdictRaw : 'needs_human';
  const findings = Array.isArray(raw?.findings)
    ? raw.findings.slice(0, 8).map(f => scrubText(f, 220)).filter(Boolean)
    : [];
  const commandsRun = Array.isArray(raw?.commands_run)
    ? raw.commands_run.slice(0, 8).map(c => scrubText(c, 160)).filter(Boolean)
    : [];
  const costUsd = Number.isFinite(Number(raw?.cost_usd)) ? Number(raw.cost_usd) : 0;
  return {
    verdict,
    summary: scrubText(raw?.summary || `Verifier verdict: ${verdict}`, 360),
    findings,
    commands_run: commandsRun,
    exit_code: Number.isInteger(raw?.exit_code) ? raw.exit_code : 0,
    cost_usd: costUsd,
    backend: String(backend || raw?.backend || 'codex').slice(0, 64),
    verifier_run_id: raw?.verifier_run_id ? String(raw.verifier_run_id).slice(0, 128) : '',
    workspace_read_only: raw?.workspace_read_only !== false,
    verified_at: new Date().toISOString(),
  };
}

/** Deterministic ranking: :ro pass > warn/needs_human > unverified completed > fail; ties favor non-empty diff & lower cost. */
export function rankRaceCandidates(candidates = []) {
  const active = (Array.isArray(candidates) ? candidates : []).filter(c => c && !c.removed && !c.spawn_error && c.workspace_id);
  const scored = active.map(c => {
    const verdict = c.verifier_result?.verdict ?? null;
    const isFailedRun = c.state === 'failed' || c.state === 'error';
    const tier = verdict ? (VERDICT_RANK[verdict] ?? 2) : (isFailedRun ? 3 : 2);
    const ds = c.diff_summary;
    const changed = ds ? Number(ds.total_files ?? ds.changed_files ?? 0) : 0;
    const runCost = Number(c.usage_summary?.cost_usd ?? 0) || 0;
    const verCost = Number(c.verifier_result?.cost_usd ?? 0) || 0;
    const findingsCount = Array.isArray(c.verifier_result?.findings) ? c.verifier_result.findings.length : 0;
    return { id: c.id, tier, hasDiff: changed > 0 ? 0 : 1, findingsCount, totalCost: runCost + verCost };
  });
  scored.sort((a, b) => (a.tier - b.tier) || (a.hasDiff - b.hasDiff) || (a.findingsCount - b.findingsCount) || (a.totalCost - b.totalCost));
  const best = scored[0] && scored[0].tier <= 2 ? scored[0].id : null;
  return { recommendedCandidateId: best, ranked: scored };
}

export function buildRaceDecisionSummary(race, wsName = '') {
  const { recommendedCandidateId } = rankRaceCandidates(race?.candidates ?? []);
  const rec = (race?.candidates ?? []).find(c => c.id === recommendedCandidateId) ?? null;
  const lines = (race?.candidates ?? []).map(c => {
    const v = c.verifier_result?.verdict ? `:ro ${c.verifier_result.verdict.toUpperCase()}` : '未校验';
    const ds = c.diff_summary;
    const diffTag = ds ? `+${ds.insertions ?? ds.additions ?? 0}/-${ds.deletions ?? 0}` : 'no-diff';
    const costVal = (Number(c.usage_summary?.cost_usd ?? 0) || 0) + (Number(c.verifier_result?.cost_usd ?? 0) || 0);
    const costTag = costVal > 0 ? ` · $${costVal.toFixed(3)}` : '';
    const star = c.id === recommendedCandidateId ? '★ ' : '';
    const topFinding = c.verifier_result?.findings?.[0] ? ` — ${scrubText(c.verifier_result.findings[0], 90)}` : '';
    return `${star}${c.label || c.backend} [${v} · ${diffTag}${costTag}]${topFinding}`;
  });
  const title = scrubText(
    `竞速决策卡${wsName ? ` (${wsName})` : ''}：${race?.prompt || race?.race_id}`,
    180,
  );
  const summary = scrubText(
    `${rec ? `推荐采纳：${rec.label || rec.backend}。` : '请人工对比各候选 Diff 后择优采纳。'}${lines.join(' | ')}`,
    600,
  );
  return {
    recommendedCandidateId,
    title,
    summary,
    lines,
  };
}

function findRaceRecord(store, workspaceId, raceId) {
  const races = loadWorkspaceRaces(store, workspaceId);
  const idx = races.findIndex(r => r.race_id === raceId);
  requireThat(idx >= 0, 'race-not-found', `parallel race ${raceId} not found`);
  return { races, idx, race: races[idx] };
}

function enrichCandidatesForRanking(principal, race, { coordinator, runLineage } = {}) {
  const rawLive = coordinator?.list?.(principal) ?? [];
  const decorated = runLineage?.decorateRuns ? runLineage.decorateRuns(rawLive) : rawLive;
  const liveById = new Map(decorated.map(r => [r.run_id ?? r.id, r]));
  return (race.candidates ?? []).map(c => {
    let run = c.run_id ? (liveById.get(c.run_id) ?? null) : null;
    if (!run && c.run_id && runLineage?.journal?.hasTables?.() && typeof runLineage.journal.getRun === 'function') {
      try { run = runLineage.journal.getRun(principal, c.run_id); }
      catch (err) { console.warn('race verify run lookup skipped:', err?.message ?? err); }
    }
    return {
      ...c,
      state: c.spawn_error ? 'failed' : (run?.state ?? c.state ?? (c.removed ? 'removed' : 'unknown')),
      diff_summary: run?.diff_summary ?? c.diff_summary ?? null,
      usage_summary: run?.usage_summary ?? c.usage_summary ?? null,
    };
  });
}

function resolveDefaultVerifierBackend(srcWs, race, daemons) {
  const supported = ['codex', 'claude-code', 'opencode', 'agy'];
  const info = daemons?.getClient?.(srcWs.host_id)?.sandboxInfo ?? null;
  const installed = supported.filter(b => {
    const t = info?.tools?.[b] ?? info?.clis?.[b];
    return t === true || t?.installed === true || t?.available === true;
  });
  const candBackends = new Set((race.candidates ?? []).map(c => String(c?.backend ?? '')).filter(Boolean));
  if (installed.length > 0) {
    return installed.find(b => !candBackends.has(b)) ?? installed[0];
  }
  const candSupported = supported.find(b => candBackends.has(b));
  return candSupported ?? 'codex';
}

export async function emitRaceDecisionCard(principal, input, { workspaces, projects, assistantTriage, coordinator, runLineage, store, signal } = {}) {
  fields(input, ['workspace_id', 'race_id'], ['workspace_id', 'race_id']);
  const wsId = text(input.workspace_id, 'workspace_id');
  const raceId = text(input.race_id, 'race_id');
  const ws = workspaces.get(principal, wsId);
  const { race } = findRaceRecord(store, wsId, raceId);
  const enrichedRace = { ...race, candidates: enrichCandidatesForRanking(principal, race, { coordinator, runLineage }) };
  const built = buildRaceDecisionSummary(enrichedRace, ws.name);

  let triageItem = null;
  if (assistantTriage && typeof assistantTriage.ingestEvent === 'function') {
    const project = projects?.resolveForWorkspace?.(principal, wsId, { workspaces })
      ?? projects?.findByWorkspace?.(principal, wsId)
      ?? null;
    try {
      assistantTriage.autoResolveByDedupePrefix?.(principal, `race-decision:${raceId}`, { state: 'dismissed' });
    } catch (err) {
      console.warn('race.decision_card prior triage dismiss skipped:', err?.message ?? err);
    }
    const ingested = await assistantTriage.ingestEvent(principal, {
      source_kind: 'run_terminal',
      ...(project?.project_id ? { project_id: project.project_id } : {}),
      environment_id: wsId,
      dedupe_key: `race-decision:${raceId}`,
      title: built.title,
      payload: {
        kind: 'race_decision_card',
        race_id: raceId,
        workspace_id: wsId,
        workspace_name: ws.name,
        recommended_candidate_id: built.recommendedCandidateId,
        summary: built.summary,
        candidates: enrichedRace.candidates.map(c => ({
          id: c.id,
          label: c.label || c.backend,
          backend: c.backend,
          verdict: c.verifier_result?.verdict ?? 'unverified',
          summary: c.verifier_result?.summary ?? '',
          findings: c.verifier_result?.findings ?? [],
        })),
      },
    }, { signal });
    triageItem = ingested?.item ?? null;
  }
  mutateWorkspaceRace(store, wsId, raceId, fresh => {
    fresh.recommended_candidate_id = built.recommendedCandidateId;
    if (triageItem?.triage_id) {
      fresh.decision_card_triage_id = triageItem.triage_id;
      fresh.decision_card_at = new Date().toISOString();
    }
    return fresh;
  });
  store?.audit?.(principal, 'race.decision_card', raceId, 'ok', {
    workspace_id: wsId,
    recommended_candidate_id: built.recommendedCandidateId,
    triage_id: triageItem?.triage_id ?? null,
  });
  return {
    race_id: raceId,
    workspace_id: wsId,
    recommended_candidate_id: built.recommendedCandidateId,
    title: built.title,
    summary: built.summary,
    triage_item: triageItem,
  };
}

/** Run isolated Linux VFS :ro Verifier on one or all completed candidates of a Parallel Race and emit Morning Decision Card. */
export async function verifyRaceCandidates(principal, input, deps = {}) {
  fields(input, ['workspace_id', 'race_id', 'candidate_id', 'backend', 'model', 'prompt', 'emit_decision_card'], ['workspace_id', 'race_id']);
  const { workspaces, autopilot, dshModelSync, daemons, coordinator, runLineage, store, signal } = deps;
  requireThat(Boolean(autopilot && typeof autopilot.runStandaloneVerifier === 'function'), 'autopilot-unavailable', ':ro Verifier runtime is unavailable');
  const wsId = text(input.workspace_id, 'workspace_id');
  const raceId = text(input.race_id, 'race_id');
  const onlyCandId = input.candidate_id ? text(input.candidate_id, 'candidate_id', 64) : null;
  const model = input.model ? text(input.model, 'model', 160) : '';
  const prompt = input.prompt ? text(input.prompt, 'prompt', 4000) : DEFAULT_VERIFY_PROMPT;
  const emitCard = input.emit_decision_card !== false;

  const srcWs = workspaces.get(principal, wsId);
  requireThat(srcWs.kind === 'sandbox', 'verifier-requires-sandbox', ':ro Verifier requires a sandbox workspace');
  if (!model && dshModelSync && dshModelSync.lastRefreshedAt === 0 && typeof dshModelSync.refresh === 'function') {
    await dshModelSync.refresh().catch(err => console.warn('race.verify dshModelSync refresh skipped:', err?.message ?? err));
  }

  const { race } = findRaceRecord(store, wsId, raceId);
  const backend = input.backend ? text(input.backend, 'backend', 64) : resolveDefaultVerifierBackend(srcWs, race, daemons);
  const targets = (race.candidates ?? []).filter(c => {
    if (!c || c.removed || !c.workspace_id) return false;
    if (onlyCandId && c.id !== onlyCandId) return false;
    return true;
  });
  requireThat(targets.length > 0, 'candidate-not-found', onlyCandId ? `candidate ${onlyCandId} worktree unavailable` : 'no ready race candidate worktrees to verify');

  const results = [];
  for (const cand of targets) {
    signal?.throwIfAborted?.();
    const cws = workspaces.get(principal, cand.workspace_id);
    requireThat(cws.state === EnvironmentState.ready && cws.connection?.state === ChannelState.connected, 'environment-unavailable', `candidate ${cand.id} worktree is not connected`);
    const rawVer = await autopilot.runStandaloneVerifier(principal, {
      workspace_id: cand.workspace_id,
      backend,
      ...(model ? { model } : {}),
      prompt,
    }, { signal });
    const normalized = normalizeVerifierResult(rawVer, backend);
    mutateWorkspaceRace(store, wsId, raceId, fresh => {
      const hit = (fresh.candidates ?? []).find(x => x.id === cand.id);
      if (hit) hit.verifier_result = normalized;
      return fresh;
    });
    results.push({ candidate_id: cand.id, label: cand.label || cand.backend, verifier_result: normalized });
  }

  const latestRace = findRaceRecord(store, wsId, raceId).race;
  const enrichedCands = enrichCandidatesForRanking(principal, latestRace, { coordinator, runLineage });
  const ranked = rankRaceCandidates(enrichedCands);
  mutateWorkspaceRace(store, wsId, raceId, fresh => {
    fresh.recommended_candidate_id = ranked.recommendedCandidateId;
    return fresh;
  });

  let decisionCard = null;
  if (emitCard) {
    decisionCard = await emitRaceDecisionCard(principal, { workspace_id: wsId, race_id: raceId }, deps);
  }
  store?.audit?.(principal, 'race.verify', raceId, 'verified', {
    workspace_id: wsId,
    candidates: results.map(r => ({ id: r.candidate_id, verdict: r.verifier_result.verdict })),
    recommended_candidate_id: ranked.recommendedCandidateId,
  });
  return {
    race_id: raceId,
    workspace_id: wsId,
    results,
    recommended_candidate_id: ranked.recommendedCandidateId,
    ...(decisionCard ? { decision_card: decisionCard } : {}),
  };
}

export async function dispatchRaceVerifyRpc(method, input, signal, principal, deps = {}) {
  switch (method) {
    case 'race.verify':
      return verifyRaceCandidates(principal, input, { ...deps, signal });
    case 'race.decision_card':
      return emitRaceDecisionCard(principal, input, { ...deps, signal });
    default:
      throw new StudioError('unknown-method', `unknown race verify method: ${method}`);
  }
}
