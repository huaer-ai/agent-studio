// v1.9 Multi-Agent Parallel Race & Side-by-Side Diff Compare:
// Dispatches 2-4 Code Agent/Model candidates into isolated managed Worktrees on the same task,
// tracks live progress/cost/diff stats, previews unified diffs, and adopts the winner onto the source workspace
// with an automatic undoable Git Checkpoint + optional loser cleanup.
import { ChannelState, EnvironmentState, id, requireThat, text } from '../store.mjs';
import { RunState } from '../router/agent-run.mjs';
import { BASE_CONFIG, BASE_ENV } from '../git/git-parse.mjs';
import { createWorkspaceCheckpoint } from '../git/checkpoint-ops.mjs';
import { computeWorkspaceDiffSummary } from './run-journal.mjs';
import { resolveSubscriptionModelDispatch } from './dsh-llm-bridge-state.mjs';
import { resolveBareHostBackendEnv } from './code-agents-auth.mjs';
import { applyWorkspacePatch, captureWorkspacePatch } from './worktree-handoff.mjs';
import { sharedScriptRunner, triggerWorktreeSetupHooks } from './workspace-scripts.mjs';
import { deleteWorktreeCache, hydrateWorktreeSharedCache } from './worktree-cache.mjs';
import { assertSandboxBackendInstalled } from './sandbox-tools-probe.mjs';
import { resolveDispatchHarness } from '../profiles/harness-presets.mjs';

const RACE_KV_PREFIX = 'parallel_races:';
const MAX_RACES_PER_WS = 10;
const MAX_CANDIDATES = 4;
const MAX_DIFF_PREVIEW_BYTES = 64 * 1024;

function raceKvKey(workspaceId) { return `${RACE_KV_PREFIX}${workspaceId}`; }

export function loadWorkspaceRaces(store, workspaceId) {
  if (!store?.db || !workspaceId) return [];
  try {
    const row = store.db.prepare('SELECT value FROM deployment WHERE key=?').get(raceKvKey(workspaceId));
    const parsed = row?.value ? JSON.parse(row.value) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('agent-studio: loadWorkspaceRaces skipped:', err?.message ?? err);
    return [];
  }
}

export function saveWorkspaceRaces(store, workspaceId, races) {
  requireThat(Boolean(store?.db), 'store-unavailable', 'store database unavailable');
  store.db.prepare('INSERT INTO deployment(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(raceKvKey(workspaceId), JSON.stringify(races.slice(0, MAX_RACES_PER_WS)));
}

export function mutateWorkspaceRace(store, workspaceId, raceId, updater) {
  const apply = () => {
    const races = loadWorkspaceRaces(store, workspaceId);
    const idx = races.findIndex(r => r.race_id === raceId);
    requireThat(idx >= 0, 'race-not-found', `parallel race ${raceId} not found`);
    const updated = updater(races[idx]) ?? races[idx];
    races[idx] = updated;
    saveWorkspaceRaces(store, workspaceId, races);
    return updated;
  };
  return typeof store?.transaction === 'function' ? store.transaction(apply) : apply();
}

function findRace(store, workspaceId, raceId) {
  const races = loadWorkspaceRaces(store, workspaceId);
  const idx = races.findIndex(r => r.race_id === raceId);
  requireThat(idx >= 0, 'race-not-found', `parallel race ${raceId} not found`);
  return { races, idx, race: races[idx] };
}

/** Launch 2-4 parallel Code Agent candidates in isolated managed Worktrees for side-by-side comparison. */
export async function startParallelRace(principal, input, { workspaces, hosts, profiles, daemons, codeAgents, router, coordinator, runLineage, scriptRunner, projects = null, store, ensureFreshSubscription, budgetLedger }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const prompt = text(input.prompt, 'prompt', 8000);
  requireThat(Array.isArray(input.candidates) && input.candidates.length >= 2 && input.candidates.length <= MAX_CANDIDATES,
    'invalid-input', `candidates must contain 2 to ${MAX_CANDIDATES} entries`);
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected,
    'environment-unavailable', 'source workspace must be connected before starting a parallel race');
  projects?.assertWorkspaceHostAllowed?.(principal, ws, { workspaces, hosts });
  requireThat(Boolean(coordinator && typeof coordinator.dispatchAgentRun === 'function'),
    'coordinator-unavailable', 'agent run coordinator is unavailable');

  const raceId = id('race');
  const shortRace = raceId.slice(-6);
  const parentRoot = ws.worktree?.parent_repo_root || ws.remote_root;
  const cleanBase = input.base_ref ? text(input.base_ref, 'base_ref', 190) : '';
  const parentSessionId = input.session_id ? text(input.session_id, 'session_id', 120) : null;
  const stem = ws.name.replace(/-wt-[a-z0-9._-]+$/i, '').slice(0, 40);
  const hostRow = hosts?.get ? hosts.get(principal, ws.host_id) : null;
  const dInfo = daemons?.getClient?.(ws.host_id)?.sandboxInfo ?? null;
  const envTarget = {
    kind: ws.kind ?? 'host',
    sandbox_subscription_proxy: Boolean(dInfo?.subscription_proxy_support),
    agy_sandbox_token_support: Boolean(dInfo?.agy_sandbox_token_support),
    subscriptionEnv: b => codeAgents?.getBareHostAuthEnv?.(hostRow, b),
    backendEnv: ws.kind === 'sandbox' ? undefined : (b => {
      try { return resolveBareHostBackendEnv(profiles?.assignedForExecution?.(principal, ws.host_id)?.content, b); }
      catch (err) { console.warn('race backendEnv lookup skipped:', err?.message ?? err); return null; }
    }),
  };

  const normalized = input.candidates.map((c, idx) => {
    requireThat(c && typeof c === 'object', 'invalid-input', `candidate[${idx}] must be an object`);
    const backend = text(c.backend, `candidates[${idx}].backend`, 64);
    const model = c.model ? text(c.model, `candidates[${idx}].model`, 160) : '';
    const reasoningEffort = c.reasoning_effort ? text(c.reasoning_effort, `candidates[${idx}].reasoning_effort`, 32) : '';
    const label = c.label ? text(c.label, `candidates[${idx}].label`, 80) : `${backend}${model ? ` · ${model.split('/').pop()}` : ''}`;
    return { id: `cand-${idx + 1}`, idx, backend, model, reasoning_effort: reasoningEffort, label };
  });

  if (ws.kind === 'sandbox' && ws.container_id && daemons) {
    const daemonClient = daemons.getClient?.(ws.host_id);
    for (const cand of normalized) {
      await assertSandboxBackendInstalled({ daemonClient, containerId: ws.container_id, image: ws.image || ws.name, backend: cand.backend });
    }
  }

  const raceHolds = [];
  if (budgetLedger?.createExtensionPort) {
    const port = budgetLedger.createExtensionPort(principal);
    try {
      for (const cand of normalized) {
        raceHolds.push(port.checkAndReserve({ environment_id: wsId, source: 'race', ref_id: `${raceId}:${cand.id}` }));
      }
    } catch (err) {
      for (const h of raceHolds) h?.release?.();
      throw err;
    }
  }

  const spawned = await Promise.all(normalized.map(async (cand, candIdx) => {
    const hold = raceHolds[candIdx] ?? null;
    let holdAttached = false;
    const slug = `${shortRace}-${cand.idx + 1}-${cand.backend.replace(/[^a-z0-9]+/gi, '').slice(0, 12)}`.toLowerCase();
    const branch = `race/${slug}`;
    let wt = null;
    try {
      wt = await workspaces.create(principal, {
        host_id: ws.host_id,
        root: parentRoot,
        name: `${stem}-race-${cand.idx + 1}`.slice(0, 96),
        kind: ws.kind ?? 'host',
        ...(ws.kind === 'sandbox' && ws.image ? { image: ws.image } : {}),
        worktree: { branch, ...(cleanBase ? { base_ref: cleanBase } : {}), parent_workspace_id: ws.workspace_id },
      });
      await hydrateWorktreeSharedCache(principal, wt, { store, workspaces, router, daemons });
      const setupRuns = triggerWorktreeSetupHooks(principal, wt, {
        store, workspaces, router, runner: scriptRunner ?? sharedScriptRunner,
      });
      const { effectiveModel, dispatchEnv, isSubscription } = resolveSubscriptionModelDispatch(cand.model, cand.backend, envTarget);
      const harness = resolveDispatchHarness(principal, { backend: cand.backend, environment_id: wt.workspace_id }, { workspaces, profiles, daemons });
      const subBinding = (!harness && isSubscription && typeof ensureFreshSubscription === 'function')
        ? await ensureFreshSubscription(ws.host_id, cand.backend)
        : null;
      // CP-CLI-12: always give each race candidate a distinct session_id so concurrent candidates never collide.
      const sessId = `race:${raceId}:${cand.id}`;
      const meta = { parent_session_id: parentSessionId, label: `Race: ${cand.label}` };
      const onRunRegistered = (runLineage?.recordDispatched || subBinding?.recordRun || hold?.attachRun)
        ? runId => {
            if (hold?.attachRun) { hold.attachRun(runId); holdAttached = true; }
            subBinding?.recordRun?.(runId);
            runLineage?.recordDispatched?.(principal, {
              run_id: runId, environment_id: wt.workspace_id, session_id: sessId,
              backend: cand.backend, model: effectiveModel, state: RunState.running, last_seq: 0,
            }, meta);
          }
        : undefined;
      const dispatch = () => coordinator.dispatchAgentRun(principal, {
        op_id: `race:${raceId}:${cand.id}`,
        environment_id: wt.workspace_id,
        session_id: sessId,
        backend: cand.backend,
        ...(harness ? { harness } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(cand.reasoning_effort ? { reasoning_effort: cand.reasoning_effort } : {}),
        ...(dispatchEnv ? { env: dispatchEnv } : {}),
        ...(onRunRegistered ? { onRunRegistered } : {}),
        prompt,
      });
      const run = runLineage?.withDispatchMeta ? await runLineage.withDispatchMeta(meta, dispatch) : await dispatch();
      const dispatchedId = run?.id ?? run?.run_id ?? null;
      if (dispatchedId && !holdAttached && hold?.attachRun) { hold.attachRun(dispatchedId); holdAttached = true; }
      if (dispatchedId) subBinding?.recordRun?.(dispatchedId);
      runLineage?.recordDispatched?.(principal, run, meta);
      return {
        id: cand.id, label: cand.label, backend: cand.backend, model: cand.model, reasoning_effort: cand.reasoning_effort,
        workspace_id: wt.workspace_id, dsh_workspace_id: wt.dsh_workspace_id ?? null,
        branch: wt.worktree?.branch ?? branch, base_commit: wt.worktree?.base_commit ?? 'HEAD',
        run_id: dispatchedId, setup_run_ids: setupRuns.map(r => r.run_id), spawn_error: null, removed: false,
      };
    } catch (err) {
      if (!holdAttached) hold?.release?.();
      if (wt?.workspace_id && typeof workspaces.remove === 'function') {
        await workspaces.remove(principal, wt.workspace_id, { force: true }).catch(cleanupErr => {
          console.warn(`[parallel-race] cleanup worktree ${wt.workspace_id} failed:`, cleanupErr?.message || cleanupErr);
        });
        deleteWorktreeCache(store, wt.workspace_id);
      }
      return {
        id: cand.id, label: cand.label, backend: cand.backend, model: cand.model, reasoning_effort: cand.reasoning_effort,
        workspace_id: null, dsh_workspace_id: null, branch, base_commit: null, run_id: null,
        spawn_error: err?.message || err?.code || 'failed to spawn candidate', removed: false,
      };
    }
  }));

  const record = {
    race_id: raceId, principal_id: principal, workspace_id: ws.workspace_id, host_id: ws.host_id,
    prompt, created_at: new Date().toISOString(), adopted_candidate_id: null,
    backup_checkpoint_id: null, cleaned_at: null, candidates: spawned,
  };
  const persistStart = () => saveWorkspaceRaces(store, ws.workspace_id, [record, ...loadWorkspaceRaces(store, ws.workspace_id)]);
  if (typeof store?.transaction === 'function') store.transaction(persistStart);
  else persistStart();
  store?.audit?.(principal, 'race.start', raceId, 'started', {
    workspace_id: ws.workspace_id, candidates: spawned.map(c => ({ id: c.id, backend: c.backend, run_id: c.run_id, err: c.spawn_error })),
  });
  return record;
}

/** List races for a workspace enriched with live run status, token/cost usage & git diff stats. */
export async function listParallelRaces(principal, input, { workspaces, coordinator, runLineage, git, store, signal }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  workspaces.get(principal, wsId);
  const races = loadWorkspaceRaces(store, wsId);
  const rawLive = coordinator?.list?.(principal) ?? [];
  const decoratedLive = runLineage?.decorateRuns ? runLineage.decorateRuns(rawLive) : rawLive;
  const liveRuns = new Map(decoratedLive.map(r => [r.run_id ?? r.id, r]));

  const probeQueue = [];
  const enriched = races.map(race => {
    const cands = (race.candidates ?? []).map(c => {
      let run = c.run_id ? (liveRuns.get(c.run_id) ?? null) : null;
      if (!run && c.run_id && runLineage?.journal?.hasTables?.() && typeof runLineage.journal.getRun === 'function') {
        try { run = runLineage.journal.getRun(principal, c.run_id); }
        catch (err) { console.warn('race history lookup skipped:', err?.message ?? err); }
      }
      const state = c.spawn_error ? 'failed' : (run?.state ?? (c.removed ? 'removed' : 'unknown'));
      let diffSummary = run?.diff_summary ?? c.diff_summary ?? null;
      let wsExists = false;
      const entry = {
        ...c, state, ws_ready: false,
        exit_code: run?.exit_code ?? null, error_code: run?.error_code ?? null,
        pending_approval_id: run?.pending_approval_id ?? null, pending_approval: run?.pending_approval ?? null,
        usage_summary: run?.usage_summary ?? null,
        started_at: run?.started_at ?? race.created_at, finished_at: run?.finished_at ?? null,
        diff_summary: diffSummary,
      };
      if (c.workspace_id && !c.removed) {
        try {
          const cws = workspaces.get(principal, c.workspace_id);
          wsExists = cws.state === EnvironmentState.ready && cws.connection?.state === ChannelState.connected;
          entry.ws_ready = wsExists;
          const isTerminal = state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'interrupted';
          if (wsExists && git && (state === 'running' || !diffSummary) && (!race.adopted_candidate_id || !diffSummary)) {
            probeQueue.push({ raceId: race.race_id, candId: c.id, entry, anchor: cws.anchor_path, cacheWhenDone: isTerminal });
          }
        } catch (err) {
          if (err?.code !== 'workspace-not-found') console.warn('race diff probe skipped:', err?.message ?? err);
        }
      }
      return entry;
    });
    const anyRunning = cands.some(c => c.state === 'running' || c.state === 'queued');
    return { ...race, status: race.adopted_candidate_id ? 'adopted' : (anyRunning ? 'running' : 'completed'), candidates: cands };
  });
  for (let i = 0; i < probeQueue.length; i += 4) {
    await Promise.all(probeQueue.slice(i, i + 4).map(async item => {
      try {
        const ds = await computeWorkspaceDiffSummary(git.for(item.anchor), { signal });
        item.entry.diff_summary = ds;
        if (item.cacheWhenDone && ds) {
          try {
            mutateWorkspaceRace(store, wsId, item.raceId, r => {
              const hit = (r.candidates ?? []).find(x => x.id === item.candId);
              if (hit) hit.diff_summary = ds;
              return r;
            });
          } catch (err) { console.warn('race diff cache skipped:', err?.message ?? err); }
        }
      } catch (err) { console.warn('race diff probe skipped:', err?.message ?? err); }
    }));
  }
  return { workspace_id: wsId, races: enriched };
}

const SAFE_HEAD_READ_SH = [
  'p="$1"; n="$2"; root="$(pwd -P)"',
  '[ ! -L "$p" ] && [ -f "$p" ] || exit 2',
  'real="$(readlink -f -- "$p" 2>/dev/null)" || exit 2',
  'case "$real" in "$root"/*) ;; *) exit 3 ;; esac',
  'head -c "$n" < "$p" 2>/dev/null',
].join('; ');

async function buildUntrackedDiffs(gitSvc, statusLines, budgetBytes, signal) {
  const untracked = statusLines
    .filter(l => l.startsWith('?? '))
    .map(l => l.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .filter(p => p && !p.startsWith('/') && !p.includes('..') && !p.split('/').includes('.git') && !p.endsWith('/'))
    .slice(0, 6);
  const blocks = [];
  let used = 0;
  for (const relPath of untracked) {
    if (used >= budgetBytes) break;
    const maxChunk = Math.min(8192, budgetBytes - used);
    const res = await gitSvc.run(['/bin/sh', '-c', SAFE_HEAD_READ_SH, '--', relPath, String(maxChunk)], {
      cwd: gitSvc.root, env: {}, maxBytes: maxChunk + 256, signal,
    });
    if (res.exitCode !== 0) continue;
    const raw = String(res.stdout ?? '');
    if (raw.includes('\0')) {
      blocks.push(`diff --git a/${relPath} b/${relPath}\nnew file\nBinary file ${relPath}`);
      continue;
    }
    const lines = raw.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const header = `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.max(1, lines.length)} @@`;
    const body = lines.map(l => `+${l}`).join('\n');
    const block = body ? `${header}\n${body}` : header;
    blocks.push(block);
    used += Buffer.byteLength(block, 'utf8');
  }
  return blocks.join('\n');
}

async function pruneRaceBranch(git, srcWs, branch, signal) {
  if (!git || !srcWs?.anchor_path || !branch || !String(branch).startsWith('race/')) return;
  try {
    const srcGit = git.for(srcWs.anchor_path);
    if (typeof srcGit.guard === 'function') await srcGit.guard(signal, { fresh: true });
    await srcGit.run([srcGit.git, ...BASE_CONFIG, 'branch', '-D', branch], {
      cwd: srcGit.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 4096, signal,
    });
  } catch (err) {
    console.warn('race branch prune skipped:', err?.message ?? err);
  }
}

/** Fetch bounded unified diff text for one candidate worktree for side-by-side comparison. */
export async function getRaceCandidateDiff(principal, input, { workspaces, git, store, signal }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const raceId = text(input.race_id, 'race_id');
  const candId = text(input.candidate_id, 'candidate_id');
  workspaces.get(principal, wsId);
  const { race } = findRace(store, wsId, raceId);
  const cand = (race.candidates ?? []).find(c => c.id === candId);
  requireThat(Boolean(cand && cand.workspace_id && !cand.removed), 'workspace-not-found', `candidate ${candId} worktree is unavailable`);
  const cws = workspaces.get(principal, cand.workspace_id);
  const gitSvc = git.for(cws.anchor_path);
  if (typeof gitSvc.guard === 'function') await gitSvc.guard(signal, { fresh: true });
  const baseRef = cand.base_commit || 'HEAD';
  const diffRes = await gitSvc.run([gitSvc.git, ...BASE_CONFIG, 'diff', '--no-ext-diff', '--no-textconv', baseRef], {
    cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: MAX_DIFF_PREVIEW_BYTES, signal,
  });
  const statRes = await gitSvc.run([gitSvc.git, ...BASE_CONFIG, 'status', '--porcelain'], {
    cwd: gitSvc.root, env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 16 * 1024, signal,
  });
  const statusLines = statRes.exitCode === 0 ? statRes.stdout.split('\n').filter(Boolean) : [];
  let diff = diffRes.exitCode === 0 ? diffRes.stdout : '';
  const remaining = MAX_DIFF_PREVIEW_BYTES - Buffer.byteLength(diff, 'utf8');
  if (remaining > 512 && statusLines.some(l => l.startsWith('?? '))) {
    const extra = await buildUntrackedDiffs(gitSvc, statusLines, Math.min(remaining, 24 * 1024), signal);
    if (extra) diff = diff ? `${diff.replace(/\n$/, '')}\n${extra}` : extra;
  }
  return { race_id: raceId, candidate_id: candId, branch: cand.branch, diff, truncated: diffRes.truncated === true, status_lines: statusLines };
}

async function removeCandidateWorktree(principal, c, raceId, opPrefix, { store, workspaces, git, transfers, coordinator, runLineage, srcWs, signal }) {
  if (c.run_id && coordinator?.controlAgentRun) {
    try { await coordinator.controlAgentRun(principal, { run_id: c.run_id, command: 'interrupt', op_id: `${opPrefix}:${raceId}:${c.id}` }); }
    catch (err) { console.warn('race interrupt skipped:', err?.message ?? err); }
  }
  if (!c.workspace_id || c.removed) return false;
  try {
    const anchor = workspaces.anyLiveRow?.(principal, c.workspace_id)?.anchor_path ?? null;
    await workspaces.remove(principal, c.workspace_id, { force: true });
    if (anchor) { git?.forget?.(anchor); transfers?.forget?.(anchor, c.workspace_id); }
    coordinator?.pruneWorkspace?.(c.workspace_id);
    runLineage?.pruneWorkspace?.(c.workspace_id);
    deleteWorktreeCache(store, c.workspace_id);
    await pruneRaceBranch(git, srcWs, c.branch, signal);
    c.removed = true;
    return true;
  } catch (err) {
    console.warn('race cleanup skipped:', err?.message ?? err);
    return false;
  }
}

/** Adopt winning candidate's changes onto the source workspace (with automatic undoable Checkpoint + optional loser cleanup). */
export async function adoptRaceCandidate(principal, input, { workspaces, router, git, transfers, coordinator, runLineage, store, signal }) {
  requireThat(input.confirm === true, 'confirmation-required', 'explicit confirm: true is required to adopt a race winner');
  const wsId = text(input.workspace_id, 'workspace_id');
  const raceId = text(input.race_id, 'race_id');
  const candId = text(input.candidate_id, 'candidate_id');
  const cleanupLosers = input.cleanup_losers !== false;

  const srcWs = workspaces.get(principal, wsId);
  requireThat(srcWs.state === EnvironmentState.ready && srcWs.connection?.state === ChannelState.connected, 'environment-unavailable', 'source workspace must be connected');
  const { race } = findRace(store, wsId, raceId);
  const winner = (race.candidates ?? []).find(c => c.id === candId);
  requireThat(Boolean(winner && winner.workspace_id && !winner.removed), 'workspace-not-found', `winning candidate ${candId} worktree unavailable`);
  const winWs = workspaces.get(principal, winner.workspace_id);
  requireThat(winWs.state === EnvironmentState.ready && winWs.connection?.state === ChannelState.connected, 'environment-unavailable', 'winner worktree must be connected');

  const srcGit = git.for(srcWs.anchor_path);
  const winGit = git.for(winWs.anchor_path);
  const srcEntry = router?.serving?.(srcWs.anchor_path) ?? null;
  const winEntry = router?.serving?.(winWs.anchor_path) ?? null;

  const patchPack = await captureWorkspacePatch(winGit, { baseRef: winner.base_commit || 'HEAD', subprocess: winEntry?.subprocess ?? null, signal });
  const backup = await createWorkspaceCheckpoint(srcGit, store, srcWs.workspace_id, {
    label: `Before adopting race winner (${winner.label})`, auto: true, signal,
  });
  let applied = { applied_files: [] };
  if (patchPack.all_files.length > 0) {
    requireThat(Boolean(srcEntry?.subprocess && srcEntry?.root), 'environment-unavailable', 'source workspace execution channel is unavailable');
    applied = await applyWorkspacePatch(srcEntry, patchPack, { signal });
  }

  const cleanedLosers = [];
  if (cleanupLosers) {
    const cleanDeps = { store, workspaces, git, transfers, coordinator, runLineage, srcWs, signal };
    for (const c of race.candidates ?? []) {
      if (c.id === candId || c.removed || !c.workspace_id) continue;
      if (await removeCandidateWorktree(principal, c, raceId, 'race-stop', cleanDeps)) cleanedLosers.push(c.id);
    }
  }

  mutateWorkspaceRace(store, wsId, raceId, fresh => {
    for (const cid of cleanedLosers) {
      const hit = (fresh.candidates ?? []).find(x => x.id === cid);
      if (hit) hit.removed = true;
    }
    fresh.adopted_candidate_id = candId;
    fresh.backup_checkpoint_id = backup.id;
    return fresh;
  });
  store?.audit?.(principal, 'race.adopt', raceId, 'adopted', {
    workspace_id: wsId, candidate_id: candId, applied_files: applied.applied_files.length, backup_checkpoint_id: backup.id, cleaned_losers: cleanedLosers,
  });

  return { race_id: raceId, adopted_candidate_id: candId, backup_checkpoint: backup, applied_files: applied.applied_files, cleaned_losers: cleanedLosers };
}

/** Stop any running race candidates and remove all temporary race worktrees for a race. */
export async function cleanupParallelRace(principal, input, { workspaces, git, transfers, coordinator, runLineage, store, signal }) {
  const wsId = text(input.workspace_id, 'workspace_id');
  const raceId = text(input.race_id, 'race_id');
  let srcWs = null;
  try { srcWs = workspaces.get(principal, wsId); } catch (err) {
    if (err?.code !== 'workspace-not-found') throw err;
  }
  const { race } = findRace(store, wsId, raceId);
  const raceOwner = race.principal_id ?? (store?.principal ?? 'owner');
  requireThat(Boolean(srcWs) || raceOwner === principal, 'workspace-not-found', `workspace ${wsId} not found`);
  const removed = [];
  const cleanDeps = { store, workspaces, git, transfers, coordinator, runLineage, srcWs, signal };
  for (const c of race.candidates ?? []) {
    if (await removeCandidateWorktree(principal, c, raceId, 'race-clean', cleanDeps)) removed.push(c.id);
  }
  mutateWorkspaceRace(store, wsId, raceId, fresh => {
    for (const cid of removed) {
      const hit = (fresh.candidates ?? []).find(x => x.id === cid);
      if (hit) hit.removed = true;
    }
    fresh.cleaned_at = new Date().toISOString();
    return fresh;
  });
  store?.audit?.(principal, 'race.cleanup', raceId, 'cleaned', { workspace_id: wsId, removed });
  return { race_id: raceId, removed };
}
