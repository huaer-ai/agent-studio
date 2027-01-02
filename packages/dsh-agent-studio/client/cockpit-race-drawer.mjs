// v1.9 Multi-Agent Parallel Race & Side-by-Side Diff Compare Drawer:
// Launches 2-4 Code Agent / Model candidates in isolated managed Worktrees on the same task,
// live-polls status/cost/+A -D stats, previews unified diffs, and adopts the winner onto the
// source workspace with an automatic undoable Git Checkpoint + optional loser cleanup.
// Inlined into workspaces-tab.mjs via assets.mjs (`prace` / `PRACE_` prefix).
import { prvFormatDuration, prvFormatUsage, prvRenderCandidateVerifier, prvRenderRaceVerifyBar, prvStateLabel, prvStateTone } from './cockpit-race-verify.mjs';

const PRACE_POLL_MS = 2500;
const PRACE_MAX_CANDS = 4;
const PRACE_FALLBACK_BACKENDS = Object.freeze([
  { id: 'claude-code', name: 'Claude Code', icon: '✴' },
  { id: 'codex', name: 'Codex', icon: '◎' },
  { id: 'opencode', name: 'OpenCode', icon: '▣' },
  { id: 'agy', name: 'Antigravity', icon: '▲' },
]);

function praceBuildCandidatePool(rich, workspace = null) {
  const isSandbox = (rich?.kind ?? workspace?.kind) === 'sandbox';
  const agents = Array.isArray(rich?.code_agents) ? rich.code_agents.filter(a => a && a.id && a.id !== 'dsh') : [];
  const pool = [];
  const seen = new Set();
  const push = (backend, model, label, icon, ready, cliMissing = false, subBlocked = false) => {
    const key = `${backend}::${model || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const disabledReason = cliMissing ? 'cli' : (subBlocked ? 'sub' : '');
    pool.push({ key, backend, model: model || '', label, icon: icon || '◆', ready: Boolean(ready) && !disabledReason, cliMissing: Boolean(cliMissing), disabledReason });
  };
  for (const ag of agents) {
    const cliMissing = Boolean(ag.workspace_cli_missing);
    const hostAgySandboxOk = ag.id === 'agy' && Boolean(ag.hosts?.some(x => x.agy_sandbox_token_support));
    const models = Array.isArray(ag.models) ? ag.models : [];
    const isSubBlocked = m => isSandbox && m?.source === 'subscription' && !['claude-code', 'codex'].includes(ag.id) && !hostAgySandboxOk;
    const shortCounts = new Map();
    for (const m of models) {
      const mid = String(m?.dsh_model || m?.id || '');
      const s = (mid.replace(/^subscription\//, '').split('/').pop() || m?.label || mid).toLowerCase();
      shortCounts.set(s, (shortCounts.get(s) ?? 0) + 1);
    }
    const seenMid = new Set();
    let added = 0;
    const cap = ag.id === 'opencode' ? 3 : 2;
    for (const m of models) {
      if (added >= cap) break;
      const mid = String(m?.dsh_model || m?.id || '');
      const normMid = mid.toLowerCase();
      if (!normMid || seenMid.has(normMid)) continue;
      seenMid.add(normMid);
      const subBlocked = isSubBlocked(m);
      const shortM = mid.replace(/^subscription\//, '').split('/').pop() || m?.label || mid;
      const dupShort = (shortCounts.get(shortM.toLowerCase()) ?? 0) > 1;
      const displayM = dupShort ? mid.replace(/^subscription\//, '') : shortM;
      push(ag.id, mid, `${ag.name || ag.id} · ${displayM}`, ag.icon, ag.ready !== false, cliMissing, subBlocked);
      added += 1;
    }
    if (added === 0) {
      push(ag.id, '', ag.name || ag.id, ag.icon, ag.ready === true, cliMissing, false);
    }
  }
  if (pool.length < 2) {
    for (const fb of PRACE_FALLBACK_BACKENDS) push(fb.id, '', fb.name, fb.icon, false, false, false);
  }
  return pool;
}

export function createCockpitRaceDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitRaceDrawer({ t, workspace, sessionId, rich, refreshTick = 0, onChanged, onOpenRuns, onInspectRun, onOpenWorktree, onClose }) {
    const isZhUi = /[\u4e00-\u9fff]/.test(String(t?.raceTitle ?? ''));
    const pool = praceBuildCandidatePool(rich, workspace);
    const poolSig = pool.map(c => `${c.key}:${c.disabledReason}`).join('|');
    const defaultKeys = () => {
      const ready = pool.filter(c => c.ready && !c.disabledReason);
      const installed = pool.filter(c => !c.disabledReason);
      const src = ready.length >= 2 ? ready : (installed.length >= 2 ? installed : pool);
      const picked = [];
      const seenB = new Set();
      for (const item of src) {
        if (picked.length >= 2) break;
        if (!seenB.has(item.backend)) { picked.push(item.key); seenB.add(item.backend); }
      }
      for (const item of src) {
        if (picked.length >= 2) break;
        if (!picked.includes(item.key)) picked.push(item.key);
      }
      return picked;
    };

    const [prompt, setPrompt] = useState('');
    const [baseRef, setBaseRef] = useState('');
    const [selectedKeys, setSelectedKeys] = useState(defaultKeys);
    const [races, setRaces] = useState([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [cleanupLosers, setCleanupLosers] = useState(true);
    const [confirmAdoptKey, setConfirmAdoptKey] = useState('');
    const [confirmCleanupId, setConfirmCleanupId] = useState('');
    const [diffByKey, setDiffByKey] = useState({});
    const [openDiffKey, setOpenDiffKey] = useState('');
    const [compareRaceId, setCompareRaceId] = useState('');
    const [verifyingKey, setVerifyingKey] = useState('');
    const alive = useRef(true);
    const loadSeqRef = useRef(0);
    const inFlightRef = useRef(false);

    const loadRaces = async (silent = false) => {
      if (!workspace?.workspace_id) return;
      if (silent && inFlightRef.current) return;
      const seq = ++loadSeqRef.current;
      inFlightRef.current = true;
      if (!silent) setLoading(true);
      try {
        const res = await call('race.list', { workspace_id: workspace.workspace_id });
        if (alive.current && loadSeqRef.current === seq) {
          setRaces(Array.isArray(res?.races) ? res.races : []);
          setError(null);
        }
      } catch (err) {
        if (alive.current && loadSeqRef.current === seq) setError(err);
      } finally {
        if (loadSeqRef.current === seq) inFlightRef.current = false;
        if (alive.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      alive.current = true;
      setRaces([]);
      setConfirmAdoptKey('');
      setConfirmCleanupId('');
      setOpenDiffKey('');
      setCompareRaceId('');
      setNotice(null);
      setError(null);
      void loadRaces(false);
      return () => { alive.current = false; loadSeqRef.current += 1; };
    }, [workspace?.workspace_id]);
    useEffect(() => { if (refreshTick) void loadRaces(false); }, [refreshTick]);

    const hasRunning = races.some(r => r.status === 'running');
    useEffect(() => {
      if (!hasRunning) return undefined;
      const timer = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void loadRaces(true); }, PRACE_POLL_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    }, [hasRunning, workspace?.workspace_id]);

    useEffect(() => {
      setSelectedKeys(prev => {
        const kept = prev.filter(k => pool.some(c => c.key === k && !c.disabledReason));
        return kept.length > 0 ? kept : defaultKeys();
      });
    }, [workspace?.workspace_id, poolSig]);

    const toggleCandidate = key => {
      const target = pool.find(c => c.key === key);
      if (target?.disabledReason) return;
      setSelectedKeys(prev => {
        if (prev.includes(key)) return prev.filter(k => k !== key);
        if (prev.length >= PRACE_MAX_CANDS) return prev;
        return [...prev, key];
      });
    };

    const launchRace = async ev => {
      ev?.preventDefault?.();
      const textPrompt = prompt.trim();
      const chosen = selectedKeys.map(k => pool.find(c => c.key === k)).filter(Boolean);
      if (!textPrompt || chosen.length < 2 || busy) return;
      setBusy(true); setError(null); setNotice(null);
      try {
        await call('race.start', {
          workspace_id: workspace.workspace_id,
          prompt: textPrompt,
          candidates: chosen.map(c => ({ backend: c.backend, ...(c.model ? { model: c.model } : {}), label: c.label })),
          ...(baseRef.trim() ? { base_ref: baseRef.trim() } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
        });
        if (!alive.current) return;
        setPrompt('');
        await loadRaces(true);
        onChanged?.(false);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const toggleDiff = async (raceId, candId) => {
      const k = `${raceId}:${candId}`;
      if (openDiffKey === k) { setOpenDiffKey(''); return; }
      setOpenDiffKey(k);
      setDiffByKey(prev => ({ ...prev, [k]: { loading: true } }));
      try {
        const res = await call('race.diff', { workspace_id: workspace.workspace_id, race_id: raceId, candidate_id: candId });
        if (alive.current) setDiffByKey(prev => ({ ...prev, [k]: { loading: false, ...res } }));
      } catch (err) {
        if (alive.current) setDiffByKey(prev => ({ ...prev, [k]: { loading: false, error: err?.message || String(err) } }));
      }
    };

    const toggleCompare = async race => {
      if (compareRaceId === race.race_id) { setCompareRaceId(''); return; }
      setCompareRaceId(race.race_id);
      const targets = (race.candidates ?? []).filter(c => c.workspace_id && !c.removed);
      await Promise.all(targets.map(async c => {
        const k = `${race.race_id}:${c.id}`;
        setDiffByKey(prev => ({ ...prev, [k]: { loading: true } }));
        try {
          const res = await call('race.diff', { workspace_id: workspace.workspace_id, race_id: race.race_id, candidate_id: c.id });
          if (alive.current) setDiffByKey(prev => ({ ...prev, [k]: { loading: false, ...res } }));
        } catch (err) {
          if (alive.current) setDiffByKey(prev => ({ ...prev, [k]: { loading: false, error: err?.message || String(err) } }));
        }
      }));
    };

    const adoptWinner = async (raceId, cand) => {
      const k = `${raceId}:${cand.id}`;
      if (confirmAdoptKey !== k) { setConfirmAdoptKey(k); return; }
      setBusy(true); setError(null); setNotice(null); setConfirmAdoptKey('');
      try {
        const res = await call('race.adopt', {
          workspace_id: workspace.workspace_id,
          race_id: raceId,
          candidate_id: cand.id,
          cleanup_losers: cleanupLosers,
          confirm: true,
        });
        if (!alive.current) return;
        const nFiles = Array.isArray(res?.applied_files) ? res.applied_files.length : 0;
        const cpId = res?.backup_checkpoint?.id ?? '';
        setNotice(typeof t.raceAdoptedDone === 'function' ? t.raceAdoptedDone(cand.label, nFiles, cpId) : `Adopted ${cand.label} (${nFiles} files; backup ${cpId}).`);
        await loadRaces(true);
        onChanged?.(true);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const cleanupRace = async raceId => {
      if (busy) return;
      if (confirmCleanupId !== raceId) { setConfirmCleanupId(raceId); return; }
      setConfirmCleanupId('');
      setBusy(true); setError(null);
      try {
        await call('race.cleanup', { workspace_id: workspace.workspace_id, race_id: raceId });
        if (alive.current) { await loadRaces(true); onChanged?.(false); }
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const verifyRace = async (raceId, candId = null) => {
      if (busy || verifyingKey) return;
      const key = candId ? `${raceId}:${candId}` : `all:${raceId}`;
      setVerifyingKey(key); setError(null); setNotice(null);
      try {
        const res = await call('race.verify', { workspace_id: workspace.workspace_id, race_id: raceId, ...(candId ? { candidate_id: candId } : {}), emit_decision_card: true });
        if (!alive.current) return;
        const count = Array.isArray(res?.results) ? res.results.length : 0;
        setNotice(isZhUi ? `已完成 ${count} 路候选 :ro 只读校验并同步晨间决策卡` : `Verified ${count} candidate(s) in :ro sandbox & updated decision card.`);
        await loadRaces(true);
      } catch (err) { if (alive.current) setError(err); }
      finally { if (alive.current) setVerifyingKey(''); }
    };
    const sendDecisionCard = async raceId => {
      if (busy || verifyingKey) return;
      setBusy(true); setError(null); setNotice(null);
      try {
        const res = await call('race.decision_card', { workspace_id: workspace.workspace_id, race_id: raceId });
        if (alive.current) setNotice(res?.summary || (isZhUi ? '已生成晨间决策卡并送入收件箱' : 'Decision card added to Attention Inbox.'));
      } catch (err) { if (alive.current) setError(err); }
      finally { if (alive.current) setBusy(false); }
    };

    const validSelectedCount = selectedKeys.filter(k => pool.some(c => c.key === k && !c.disabledReason)).length;
    const backendPickCounts = new Map();

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '8px' }, 'data-testid': 'race-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, `${t.raceTitle ?? 'Parallel Agent Race'}`),
        h(Button, { label: t.refresh ?? 'Refresh', small: true, variant: 'ghost', disabled: loading || busy, onClick: () => void loadRaces(false), testId: 'race-refresh' }),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'race-close' })),
      h('form', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, onSubmit: launchRace, 'data-testid': 'race-form' },
        h('textarea', {
          className: 'as-input', rows: 2, value: prompt,
          placeholder: t.racePromptPlaceholder ?? 'Describe a task to run simultaneously across 2–4 isolated agent worktrees…',
          onChange: e => setPrompt(e.target.value),
          onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void launchRace(); } },
          'data-testid': 'race-prompt',
        }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, `${t.raceCandidatesLabel ?? 'Candidates (pick 2–4)'} · ${validSelectedCount}/${PRACE_MAX_CANDS}`),
          h('div', { className: 'as-chips', 'data-testid': 'race-candidate-pool' },
            ...pool.map(item => {
              const disabled = Boolean(item.disabledReason);
              const checked = !disabled && selectedKeys.includes(item.key);
              const bIdx = backendPickCounts.get(item.backend) ?? 0;
              backendPickCounts.set(item.backend, bIdx + 1);
              const pickTestId = bIdx === 0 ? `race-pick-${item.backend}` : `race-pick-${item.backend}-${bIdx}`;
              const reasonTag = item.disabledReason === 'cli'
                ? (t.cockpitTagNotInSandbox ?? 'not in sandbox')
                : item.disabledReason === 'sub'
                  ? (t.cockpitTagSubHostOnly ?? 'host only')
                  : '';
              return h('button', {
                key: item.key, type: 'button', className: 'as-chip',
                disabled,
                'data-tone': disabled ? 'bad' : (checked ? 'ok' : undefined),
                'aria-pressed': String(checked),
                title: reasonTag || undefined,
                style: { cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1, fontWeight: checked ? 600 : 400 },
                onClick: () => toggleCandidate(item.key),
                'data-testid': pickTestId,
              }, `${checked ? '✓ ' : ''}${item.icon} ${item.label}${reasonTag ? ` (${reasonTag})` : ''}`);
            }))),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          h('input', {
            className: 'as-input as-mono', value: baseRef, style: { flex: '1 1 auto', width: 'auto', minWidth: 0 },
            placeholder: t.worktreeSpawnBase ?? 'Base ref (optional, e.g. main)',
            onChange: e => setBaseRef(e.target.value), 'data-testid': 'race-base-ref',
          }),
          h(Button, {
            label: busy ? (t.loading ?? 'Launching…') : `${t.raceLaunchBtn ?? 'Launch Race'}`,
            small: true, variant: 'primary', submit: true,
            title: !prompt.trim() ? (t.raceNeedPromptHint ?? 'Enter a task prompt to launch')
              : validSelectedCount < 2 ? (t.raceNeedCandidatesHint ?? 'Select at least 2 candidates') : undefined,
            disabled: busy || !prompt.trim() || validSelectedCount < 2,
            testId: 'race-launch-submit',
          }))),
      error ? h(Problem, { t, error, testId: 'race-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'race-notice' }, notice) : null,
      loading && races.length === 0 ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : races.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'race-empty' }, t.raceEmpty ?? 'No parallel races yet. Pick 2–4 candidates above to compare implementations side-by-side in isolated worktrees.')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-testid': 'race-list' },
              h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
                h('input', { type: 'checkbox', checked: cleanupLosers, onChange: e => setCleanupLosers(e.target.checked), 'data-testid': 'race-cleanup-losers-toggle' }),
                t.raceCleanupLosers ?? 'Auto-remove losing worktrees on Adopt'),
              ...races.map(race => h('div', { key: race.race_id, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': `race-card-${race.race_id}` },
                h('div', { className: 'as-head' },
                  h('span', { className: 'as-chip', 'data-tone': prvStateTone(race.status, Boolean(race.adopted_candidate_id)) }, prvStateLabel(t, race.status, Boolean(race.adopted_candidate_id))),
                  h('span', { className: 'as-grow', style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: race.prompt }, race.prompt),
                  (race.candidates ?? []).filter(c => c.workspace_id && !c.removed).length >= 2 ? h(Button, {
                    label: compareRaceId === race.race_id ? (t.raceCompareHide ?? 'Hide compare') : `⇄ ${t.raceCompareBtn ?? 'Compare diffs'}`,
                    small: true, variant: compareRaceId === race.race_id ? 'primary' : 'ghost',
                    onClick: () => void toggleCompare(race), testId: `race-compare-${race.race_id}`,
                  }) : null,
                  prvRenderRaceVerifyBar(h, Button, {
                    race, isSandbox: (rich?.kind ?? workspace?.kind) === 'sandbox', verifyingKey, busy, isZh: isZhUi,
                    onVerifyAll: rid => void verifyRace(rid, null),
                    onEmitCard: rid => void sendDecisionCard(rid),
                  }),
                  race.candidates?.some(c => c.workspace_id && !c.removed) ? (confirmCleanupId === race.race_id
                    ? h(React.Fragment, null,
                        h(Button, {
                          label: t.raceCleanupConfirm ?? 'Confirm cleanup?', small: true, danger: true, disabled: busy,
                          onClick: () => void cleanupRace(race.race_id), testId: `race-cleanup-confirm-${race.race_id}`,
                        }),
                        h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmCleanupId(''), testId: `race-cleanup-cancel-${race.race_id}` }))
                    : h(Button, {
                        label: t.raceCleanupBtn ?? 'Cleanup', small: true, variant: 'ghost', danger: true, disabled: busy,
                        onClick: () => void cleanupRace(race.race_id), testId: `race-cleanup-${race.race_id}`,
                      })) : null),
                compareRaceId === race.race_id ? h('div', {
                  style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' },
                  'data-testid': `race-compare-grid-${race.race_id}`,
                }, ...(race.candidates ?? []).filter(c => c.workspace_id && !c.removed).map(c => {
                  const st = diffByKey[`${race.race_id}:${c.id}`];
                  return h('div', { key: `cmp:${c.id}`, className: 'as-card', style: { padding: '6px', gap: '4px' } },
                    h('strong', { style: { fontSize: '12px' } }, `${c.label} (${prvStateLabel(t, c.state, false)})`),
                    h('pre', { className: 'as-race-diff as-mono', style: { maxHeight: '220px', margin: 0, overflow: 'auto', fontSize: '11px' } },
                      st?.loading ? (t.loading ?? 'Loading…')
                        : st?.error ? st.error
                          : (st?.diff?.trim() || (st?.status_lines?.join('\n') || (t.cockpitDiffEmpty ?? 'No diff yet.')))));
                })) : null,
                h('div', { className: 'as-race-grid' },
                  ...(race.candidates ?? []).map(c => {
                    const isWinner = race.adopted_candidate_id === c.id;
                    const key = `${race.race_id}:${c.id}`;
                    const diffState = diffByKey[key];
                    const ds = c.diff_summary;
                    const adds = ds ? (ds.additions ?? ds.insertions ?? 0) : 0;
                    const dels = ds ? (ds.deletions ?? 0) : 0;
                    const files = ds ? (ds.total_files ?? ds.changed_files ?? ds.files?.length ?? 0) : 0;
                    const usage = prvFormatUsage(c.usage_summary);
                    const dur = prvFormatDuration(c.started_at, c.finished_at, c.state, isZhUi);
                    return h('div', { key: c.id, className: 'as-race-card', 'data-winner': isWinner ? 'true' : undefined, 'data-testid': `race-cand-${c.id}` },
                      h('div', { className: 'as-head' },
                        h('strong', { className: 'as-grow', style: { fontSize: '12.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: c.label }, `${isWinner ? '★ ' : ''}${c.label}`),
                        c.pending_approval_id ? h('span', { className: 'as-chip', 'data-tone': 'bad', title: c.pending_approval?.summary || '', 'data-testid': `race-approval-badge-${c.id}` }, `! ${t.pendingApproval ?? 'Approval'}`) : null,
                        h('span', { className: 'as-chip', 'data-tone': prvStateTone(c.state, isWinner) }, prvStateLabel(t, c.state, false))),
                      h('div', { className: 'as-chips as-mono', style: { fontSize: '11px' } },
                        dur ? h('span', { className: 'as-chip' }, `⏱ ${dur}`) : null,
                        usage ? h('span', { className: 'as-chip' }, `${usage}`) : null,
                        ds ? h('span', { className: 'as-chip' },
                          h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${adds}`), ' ',
                          h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${dels}`), ` (${files})`) : null),
                      prvRenderCandidateVerifier(h, c, race.recommended_candidate_id === c.id && !race.adopted_candidate_id, isZhUi),
                      c.spawn_error ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)', fontSize: '11.5px' } }, c.spawn_error) : null,
                      h('div', { className: 'as-actions' },
                        c.workspace_id && !c.removed && (rich?.kind ?? workspace?.kind) === 'sandbox' ? h(Button, {
                          label: verifyingKey === key ? (isZhUi ? '校验中…' : '…') : (isZhUi ? ':ro 校验' : ':ro Verify'),
                          small: true, variant: 'ghost', disabled: busy || Boolean(verifyingKey),
                          onClick: () => void verifyRace(race.race_id, c.id), testId: `race-verify-${c.id}`,
                        }) : null,
                        c.pending_approval_id ? h(Button, {
                          label: `${t.inboxReviewBtn ?? 'Review'}`, small: true, variant: 'primary',
                          onClick: () => (c.run_id && onInspectRun ? onInspectRun(c.run_id) : onOpenRuns?.()),
                          testId: `race-review-${c.id}`,
                        }) : null,
                        c.workspace_id && !c.removed ? h(Button, {
                          label: openDiffKey === key ? (t.previewEmbedHide ?? 'Hide') : (t.raceDiffBtn ?? 'Diff'),
                          small: true, variant: 'ghost', onClick: () => void toggleDiff(race.race_id, c.id), testId: `race-diff-${c.id}`,
                        }) : null,
                        c.dsh_workspace_id && !c.removed && onOpenWorktree ? h(Button, {
                          label: t.raceOpenWorktree ?? 'Open', small: true, variant: 'ghost',
                          onClick: () => onOpenWorktree({ dsh_workspace_id: c.dsh_workspace_id }), testId: `race-open-${c.id}`,
                        }) : null,
                        c.workspace_id && !c.removed && !isWinner ? h(React.Fragment, null,
                          h(Button, {
                            label: confirmAdoptKey === key ? (t.raceAdoptConfirm ?? 'Confirm Adopt?') : `${t.raceAdoptBtn ?? 'Adopt'}`,
                            small: true, variant: confirmAdoptKey === key ? 'primary' : undefined, disabled: busy,
                            onClick: () => void adoptWinner(race.race_id, c), testId: `race-adopt-${c.id}`,
                          }),
                          confirmAdoptKey === key ? h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmAdoptKey(''), testId: `race-adopt-cancel-${c.id}` }) : null) : null),
                      openDiffKey === key ? h('div', { className: 'as-race-diff as-mono', 'data-testid': `race-diff-body-${c.id}` },
                        diffState?.loading ? (t.loading ?? 'Loading…')
                          : diffState?.error ? diffState.error
                            : (diffState?.diff?.trim() || (diffState?.status_lines?.join('\n') || (t.cockpitDiffEmpty ?? 'No diff yet.')))) : null);
                  }))))));
  };
}
