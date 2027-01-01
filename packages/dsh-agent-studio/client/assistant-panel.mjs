// Business Layer 1 Thin Personal Assistant UI (Q14, Q16, Q17):
// I17-redacted Morning Digest, Zero-Process Overnight Checkpoints (with fail-closed HEAD-drift confirmation),
// Read-Only External Event Triage Queue, and Zero-Secret Long-Term Memory manager.
// Inlined into /agent-studio-assets/profiles-tab.mjs via notify-tab.mjs; top-level names use `as1` / `AS1_` prefix.
import { agLocalTimeHint, createAssistantGoalsSection } from './assistant-goals-section.mjs';
import { createMuseAssistantChrome, mhBuildScheduledItems, mhExtractAssistantIdentity } from './hosts-tab.mjs';

const AS1_CATEGORIES = ['preference', 'decision', 'fact', 'contact', 'workflow_note'];
const AS1_DRIFT_CODES = new Set(['checkpoint-head-drift', 'checkpoint-branch-drift', 'checkpoint-head-unverified']);

function as1EmptyMem() {
  return { scope: 'global', project_id: '', category: 'preference', key: '', value: '' };
}

function as1IsCentralProvider(route) {
  const r = String(route ?? '').trim();
  return Boolean(r) && r !== 'primary' && !r.startsWith('studio:') && r !== 'studio-harness' && !r.startsWith('studio-harness:');
}

export function createAssistantPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;
  const AssistantGoalsSection = createAssistantGoalsSection({ React, call, Badge, Button, Field, TextInput, Empty, SectionHead });
  const { MuseHeader, MuseTabBar, MuseScheduledList, MuseApprovalsHistory, MuseSoulMemoryCards } = createMuseAssistantChrome({ React });

  return function AssistantPanel({ t, run, busy, eventTick = 0, workspaces = [], onOpenAssistant, onOpenWorkflows, onOpenWorkspace, onOpenSession, onOpenAutopilot, onOpenRuns, onDataMutated, onSendPrompt }) {
    const [museTab, setMuseTab] = useState('tasks');
    const [patrol, setPatrol] = useState(null);
    const [autopilots, setAutopilots] = useState([]);
    const [customSchedules, setCustomSchedules] = useState([]);
    const [auditEvents, setAuditEvents] = useState([]);
    const [pendingApprovals, setPendingApprovals] = useState([]);
    const [serverIdentity, setServerIdentity] = useState(null);
    const [digest, setDigest] = useState(null);
    const [triageStatus, setTriageStatus] = useState(null);
    const [centralModels, setCentralModels] = useState([]);
    const [editingTriageModel, setEditingTriageModel] = useState(false);
    const [triageModelPick, setTriageModelPick] = useState('');
    const [digestSched, setDigestSched] = useState(null);
    const [tasks, setTasks] = useState([]);
    const [triage, setTriage] = useState([]);
    const [triageFilter, setTriageFilter] = useState('open');
    const [checkpoints, setCheckpoints] = useState([]);
    const [memories, setMemories] = useState([]);
    const [projects, setProjects] = useState([]);
    const [memQuery, setMemQuery] = useState('');
    const [addingMem, setAddingMem] = useState(false);
    const [editingMemId, setEditingMemId] = useState(null);
    const [memForm, setMemForm] = useState(as1EmptyMem);
    const [driftByCp, setDriftByCp] = useState({});
    const [confirmCpId, setConfirmCpId] = useState(null);
    const [confirmMemId, setConfirmMemId] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const [notice, setNotice] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);
    const lastTickRef = useRef(eventTick);
    const editingTriageRef = useRef(false);
    editingTriageRef.current = editingTriageModel;

    const refresh = useCallback(async (nextTriageState = triageFilter) => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      const opts = { signal: ctrl?.signal ?? null };
      try {
        const [digRes, trgRes, cpRes, memRes, optSettled] = await Promise.all([
          call('triage.digest', { max_items: 10 }, opts),
          call('triage.list', { state: nextTriageState, limit: 50 }, opts),
          call('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 50 }, opts),
          call('memory.list', { limit: 100 }, opts),
          Promise.allSettled([
            call('project.list', {}, opts), call('triage.status', {}, opts), call('dsh.models.list', { refresh: false }, opts),
            call('assistant.digest_schedule.get', {}, opts), call('task.list', { include_closed: true, limit: 100 }, opts),
            call('assistant.patrol.status', {}, opts), call('autopilot.list', {}, opts), call('audit.list', { category: 'approvals', limit: 40 }, opts),
            call('inbox.summary', {}, opts), call('assistant.schedule.list', {}, opts),
          ]),
        ]);
        const [prjS, stS, modS, schedS, taskS, patS, apS, audS, ibxS, csS] = optSettled;
        const ok = s => (s.status === 'fulfilled' ? s.value : null);
        const prjRes = ok(prjS) ?? { projects: [] }, stRes = ok(stS), modRes = ok(modS) ?? { providers: [] };
        const schedRes = ok(schedS), taskRes = ok(taskS) ?? { tasks: [] }, patRes = ok(patS), apRes = ok(apS), audRes = ok(audS), ibxRes = ok(ibxS), csRes = ok(csS);
        if (!alive.current || seqRef.current !== seq) return;
        setDigest(digRes ?? null); setTasks(Array.isArray(taskRes?.tasks) ? taskRes.tasks : []); setPatrol(patRes?.patrol ?? null);
        setAutopilots(Array.isArray(apRes) ? apRes : (Array.isArray(apRes?.rules) ? apRes.rules : []));
        setCustomSchedules(Array.isArray(csRes?.schedules) ? csRes.schedules : []);
        setAuditEvents(Array.isArray(audRes?.events) ? audRes.events : []);
        setPendingApprovals(Array.isArray(ibxRes?.approvals) ? ibxRes.approvals : []);
        setTriage(Array.isArray(trgRes?.items) ? trgRes.items : []);
        setCheckpoints(Array.isArray(cpRes?.checkpoints) ? cpRes.checkpoints : []);
        setMemories(Array.isArray(memRes?.entries) ? memRes.entries : []);
        setServerIdentity(memRes?.identity ?? null);
        setProjects(Array.isArray(prjRes?.projects) ? prjRes.projects : []);
        setTriageStatus(stRes ?? null);
        if (!editingTriageRef.current) setTriageModelPick(stRes?.override?.provider && stRes?.override?.model ? `${stRes.override.provider}::${stRes.override.model}` : '');
        const optsList = [];
        for (const p of (modRes?.providers ?? [])) {
          if (!p?.configured || !as1IsCentralProvider(p.route)) continue;
          for (const m of (p.models ?? [])) {
            const mid = typeof m === 'string' ? m : m?.id;
            if (mid) optsList.push({ provider: p.route, model: mid, label: `${p.route} / ${mid}` });
          }
        }
        setCentralModels(optsList);
        if (schedRes?.schedule) setDigestSched(schedRes.schedule);
        setLoaded(true);
        setLocalError(null);
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, [triageFilter]);

    useEffect(() => {
      alive.current = true;
      void refresh(triageFilter);
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh, triageFilter]);

    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick || /^0(?::0)*$/.test(String(eventTick))) return undefined;
      const timer = setTimeout(() => { void refresh(triageFilter); }, 220);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [eventTick, refresh, triageFilter]);

    const resumeCheckpoint = (cpId, allowDrift = false) => run(`cp-resume:${cpId}`, async () => {
      setLocalError(null);
      try {
        await call('checkpoint.resume', { checkpoint_id: cpId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        if (!alive.current) return;
        setDriftByCp(prev => { const next = { ...prev }; delete next[cpId]; return next; });
        setNotice(t.as1CpResumed ? t.as1CpResumed(cpId) : `${cpId} resumed`);
        await refresh(triageFilter);
      } catch (err) {
        if (!alive.current) return;
        if (!allowDrift && AS1_DRIFT_CODES.has(err?.code)) {
          setDriftByCp(prev => ({ ...prev, [cpId]: err }));
          return;
        }
        throw err;
      }
    });

    const saveMemory = ev => {
      ev.preventDefault();
      if (!memForm.key.trim() || !memForm.value.trim()) return;
      if (memForm.scope === 'project' && !memForm.project_id) return;
      return run('memory-put', async () => {
        setLocalError(null);
        await call('memory.put', {
          scope: memForm.scope,
          ...(memForm.scope === 'project' ? { project_id: memForm.project_id } : {}),
          category: memForm.category,
          key: memForm.key.trim(),
          value: memForm.value.trim(),
        });
        if (!alive.current) return;
        setMemForm(as1EmptyMem());
        setEditingMemId(null);
        setAddingMem(false);
        await refresh(triageFilter);
      });
    };

    const saveTriageModel = () => run('triage-config', async () => {
      setLocalError(null);
      if (!triageModelPick) {
        await call('triage.config.set', { clear: true });
      } else {
        const idx = triageModelPick.indexOf('::');
        const provider = triageModelPick.slice(0, idx);
        const model = triageModelPick.slice(idx + 2);
        await call('triage.config.set', { provider, model });
      }
      if (!alive.current) return;
      setEditingTriageModel(false);
      await refresh(triageFilter);
    });

    const saveDigestSched = patch => run('digest-sched', async () => {
      setLocalError(null);
      const res = await call('assistant.digest_schedule.set', patch);
      if (!alive.current) return;
      if (res?.schedule) setDigestSched(res.schedule);
      setNotice(t.as1DigestSchedSaved ?? 'Digest schedule saved.');
    });

    const promoteTriage = (item, mode) => run(`triage-promote:${item.triage_id}:${mode}`, async () => {
      setLocalError(null);
      let res = await call('triage.promote', { triage_id: item.triage_id, mode });
      if (!alive.current) return;
      if (mode === 'assistant' && res?.needs_assistant_session && onOpenAssistant) {
        const opened = await onOpenAssistant();
        if (opened?.sessionId) {
          res = await call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' });
        }
      } else if (mode === 'assistant' && onOpenAssistant) {
        void onOpenAssistant();
      }
      if (!alive.current) return;
      if (res?.needs_assistant_session) {
        setNotice(t.as1TriageNeedsSession ?? 'Open Personal Assistant once to initialize its session, then retry.');
      } else {
        setNotice(t.as1TriagePromoted ? t.as1TriagePromoted(item.triage_id, res?.promoted_ref || mode) : `${item.triage_id} -> ${res?.promoted_ref || mode}`);
      }
      await refresh(triageFilter);
      if (mode === 'workflow' && onOpenWorkflows) onOpenWorkflows();
    });

    const needle = memQuery.trim().toLowerCase();
    const shownMemories = needle
      ? memories.filter(m => `${m.key} ${m.value} ${m.category}`.toLowerCase().includes(needle))
      : memories;
    const projName = id => projects.find(p => p.project_id === id)?.name ?? id;
    const counts = digest?.counts ?? { urgent: 0, action: 0, info: 0, sleeping_checkpoints: 0 };
    const memCanSave = Boolean(memForm.key.trim() && memForm.value.trim() && (memForm.scope !== 'project' || memForm.project_id));
    const triageDegraded = triageStatus ? Boolean(triageStatus.degraded_to_regex) : false;
    const identity = mhExtractAssistantIdentity(memories, t, serverIdentity);
    const scheduled = mhBuildScheduledItems({ patrol, digestSched, autopilots, customSchedules, t });
    const museBadges = {
      tasks: tasks.filter(x => x.status === 'waiting_human' || x.status === 'blocked').length,
      approvals: pendingApprovals.length + checkpoints.length,
      identity: identity.draftCount,
      inbox: triage.filter(x => x.state === 'open').length,
    };
    const saveIdentityMem = (key, value) => run(`as1-id:${key}`, async () => {
      if (key === 'assistant_soul' && !value) {
        if (identity.soulMemoryId) await call('memory.archive', { memory_id: identity.soulMemoryId });
      } else {
        await call('memory.put', { scope: 'global', category: 'preference', key, value });
      }
      if (alive.current) await refresh(triageFilter);
    });
    const runPatrolNow = onSendPrompt && onOpenAssistant ? () => run('as1-patrol-now', async () => {
      const opened = await onOpenAssistant();
      const sid = opened?.sessionId || patrol?.target_session_id;
      if (sid) await onSendPrompt(sid, 'Run a cross-workspace multi-goal patrol now.', 'queue');
      if (alive.current) setNotice(t.whMusePatrolTriggered ?? 'Patrol triggered.');
    }) : null;

    return h('div', { className: 'as-muse-panel', 'data-testid': 'assistant-panel' },
      h('div', { className: 'as-row', style: { justifyContent: 'flex-end' } },
        onOpenAssistant ? h(Button, { label: t.whMuseOpenChatShort ?? t.as1OpenAssistantBtn ?? 'Open chat ↗', small: true, variant: 'ghost', disabled: busy !== null, onClick: onOpenAssistant, testId: 'as1-open-assistant' }) : null,
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void refresh(triageFilter), testId: 'as1-refresh' })),
      h(MuseHeader, { t, identity, patrol, busy: busy !== null, onSaveName: name => saveIdentityMem('assistant_name', name) }),
      h(MuseTabBar, { t, activeTab: museTab, onSelect: setMuseTab, badges: museBadges }),
      localError ? h(Problem, { t, error: localError, testId: 'as1-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'as1-notice' },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setNotice(null), testId: 'as1-notice-dismiss' })) : null,

      // Muse Tab 1: Tasks & Schedules (Scheduled Patrol/Digest/Custom/Autopilots + Today/Goals)
      h('div', { className: 'as-muse-pane', role: 'tabpanel', hidden: museTab !== 'tasks', 'data-testid': 'muse-pane-tasks' },
        h(MuseScheduledList, {
          t, items: scheduled, patrolMins: patrol?.interval_minutes || 15, busy: busy !== null,
          onTogglePatrol: enabled => run('patrol-toggle', async () => { await call('assistant.patrol.set', { enabled, interval_minutes: patrol?.interval_minutes || 15 }); if (alive.current) await refresh(triageFilter); }),
          onPatrolInterval: mins => run('patrol-interval', async () => { await call('assistant.patrol.set', { enabled: patrol?.enabled === true, interval_minutes: mins }); if (alive.current) await refresh(triageFilter); }),
          onRunPatrol: runPatrolNow,
          onToggleDigest: enabled => saveDigestSched({ enabled, hour_utc: digestSched?.hour_utc ?? 1, minute_utc: digestSched?.minute_utc ?? 0 }),
          onCreateSchedule: spec => run('sched-create', async () => { await call('assistant.schedule.create', spec); if (alive.current) await refresh(triageFilter); }),
          onToggleSchedule: (schedule_id, active) => run(`sched-tog:${schedule_id}`, async () => { await call('assistant.schedule.update', { schedule_id, active }); if (alive.current) await refresh(triageFilter); }),
          onDeleteSchedule: schedule_id => run(`sched-del:${schedule_id}`, async () => { await call('assistant.schedule.delete', { schedule_id }); if (alive.current) await refresh(triageFilter); }),
          onManageAll: onOpenAutopilot,
        }),
        h(AssistantGoalsSection, { t, run, busy, tasks, workspaces, loaded, onRefresh: async () => { await refresh(triageFilter); onDataMutated?.(); }, onNotice: msg => setNotice(msg), onOpenWorkspace, onOpenSession, onOpenWorkflows })),

      // Muse Tab 2: Approvals & Overnight Checkpoints + Approvals History
      h('div', { className: 'as-muse-pane', role: 'tabpanel', hidden: museTab !== 'approvals', 'data-testid': 'muse-pane-approvals' },
        pendingApprovals.length > 0 ? h(React.Fragment, null,
          h(SectionHead, { title: t.whMuseApprovalsPending ? t.whMuseApprovalsPending(pendingApprovals.length) : `Pending (${pendingApprovals.length})` }),
          ...pendingApprovals.map(a => h('div', { key: a.run_id || a.approval_id, className: 'as-card', 'data-tone': 'bad', 'data-testid': 'as1-pending-approval-row' },
            h('div', { className: 'as-row' },
              h('strong', null, a.session_title || a.task || a.backend || a.run_id),
              h('span', { className: 'as-chip' }, a.workspace_name || a.environment_id || ''),
              h('span', { className: 'as-grow' }),
              h(Button, { label: t.open ?? 'Open', small: true, variant: 'primary', onClick: () => (a.session_id && onOpenSession ? onOpenSession(a.session_id) : onOpenRuns?.()) }))))) : null,
        h(SectionHead, { title: t.as1CheckpointsTitle ?? 'Overnight Human Checkpoints', count: checkpoints.length }),
        loaded && checkpoints.length === 0 ? h(Empty, { text: t.as1CheckpointsEmpty ?? 'No sleeping checkpoints.' }) : null,
        ...checkpoints.map(cp => {
          const driftErr = driftByCp[cp.checkpoint_id] ?? null;
          const confirmingCp = confirmCpId === cp.checkpoint_id;
          return h('div', { key: cp.checkpoint_id, className: 'as-card', 'data-testid': 'as1-checkpoint-row', 'data-checkpoint-id': cp.checkpoint_id },
            h('div', { className: 'as-row' },
              h('strong', null, cp.title),
              h(Badge, { state: cp.state, label: t.as1CpStates?.[cp.state] ?? cp.state }),
              cp.git_ref ? h('code', { className: 'as-chip as-mono' }, `⎇ ${cp.git_ref}`) : null,
              cp.expected_head_sha ? h('code', { className: 'as-chip as-mono' }, cp.expected_head_sha.slice(0, 10)) : null,
              cp.project_id ? h('span', { className: 'as-chip' }, projName(cp.project_id)) : null,
              h('span', { className: 'as-grow' }),
              h(Button, { label: t.as1ResumeBtn ?? 'Resume', small: true, variant: 'primary', disabled: busy !== null, testId: `as1-cp-resume-${cp.checkpoint_id}`, onClick: () => resumeCheckpoint(cp.checkpoint_id, false) }),
              !confirmingCp
                ? h(Button, { label: t.as1CancelBtn ?? 'Cancel', small: true, variant: 'danger', disabled: busy !== null, testId: `as1-cp-cancel-${cp.checkpoint_id}`, onClick: () => setConfirmCpId(cp.checkpoint_id) })
                : h(React.Fragment, null,
                    h(Button, { label: t.as1CancelConfirm ?? 'Confirm cancel', small: true, variant: 'danger', disabled: busy !== null, testId: `as1-cp-cancel-confirm-${cp.checkpoint_id}`, onClick: () => { setConfirmCpId(null); return run(`cp-cancel:${cp.checkpoint_id}`, async () => { await call('checkpoint.cancel', { checkpoint_id: cp.checkpoint_id }); if (alive.current) await refresh(triageFilter); }); } }),
                    h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmCpId(null), testId: `as1-cp-cancel-abort-${cp.checkpoint_id}` }))),
            cp.summary ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, cp.summary) : null,
            driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '8px' }, 'data-testid': `as1-cp-drift-${cp.checkpoint_id}` },
              h('div', null, t.errors?.[driftErr.code] ?? t.as1DriftWarn ?? driftErr.message),
              driftErr.message ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' }, 'data-testid': `as1-cp-drift-detail-${cp.checkpoint_id}` }, driftErr.message) : null,
              h('div', { className: 'as-actions', style: { marginTop: '6px' } },
                h(Button, { label: t.as1ResumeDriftBtn ?? 'Resume anyway (allow HEAD drift)', small: true, variant: 'danger', disabled: busy !== null, testId: `as1-cp-resume-drift-${cp.checkpoint_id}`, onClick: () => resumeCheckpoint(cp.checkpoint_id, true) }),
                h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setDriftByCp(prev => { const next = { ...prev }; delete next[cp.checkpoint_id]; return next; }) }))) : null);
        }),
        h(MuseApprovalsHistory, { t, events: auditEvents })),

      // Muse Tab 4: Inbox (Morning Digest + Triage Engine Config + Read-Only External Event Triage Queue)
      h('div', { className: 'as-muse-pane', role: 'tabpanel', hidden: museTab !== 'inbox', 'data-testid': 'muse-pane-inbox' },
        h('div', { className: 'as-card', 'data-testid': 'as1-digest-card' },
          h('div', { className: 'as-row' },
            h('strong', null, t.as1DigestTitle ?? 'Morning & Attention Digest'),
            triageStatus ? h('span', {
              className: 'as-chip as-mono', 'data-tone': triageDegraded ? 'warn' : 'ok', 'data-testid': 'as1-triage-status-pill',
              title: triageStatus.last_runner_error?.message || triageStatus.error_message || '',
            }, triageDegraded
              ? (t.as1TriageEngineFallback ? t.as1TriageEngineFallback(triageStatus.error_code) : `Regex Fallback (${triageStatus.error_code || 'unconfigured'})`)
              : (t.as1TriageEngineOk ? t.as1TriageEngineOk(triageStatus.route) : `AI Triage · ${triageStatus.route}`)) : null,
            h(Button, { label: t.as1TriageConfigBtn ?? 'Model', small: true, variant: 'ghost', onClick: () => setEditingTriageModel(v => !v), testId: 'as1-triage-config-toggle' }),
            h('span', { className: 'as-grow' }),
            counts.stalled > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'as1-digest-stalled-chip' }, t.as1StalledChip ? t.as1StalledChip(counts.stalled) : `${counts.stalled} stalled`) : null,
            counts.urgent > 0 ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, t.as1DigestUrgent ? t.as1DigestUrgent(counts.urgent) : `${counts.urgent} urgent`) : null,
            counts.action > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.as1DigestAction ? t.as1DigestAction(counts.action) : `${counts.action} action`) : null,
            counts.sleeping_checkpoints > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.as1DigestCheckpoints ? t.as1DigestCheckpoints(counts.sleeping_checkpoints) : `${counts.sleeping_checkpoints} checkpoints`) : null),
          h('div', { className: 'as-muted', style: { marginTop: '6px' }, 'data-testid': 'as1-digest-headline' },
            ((counts.urgent ?? 0) + (counts.action ?? 0) + (counts.info ?? 0) + (counts.sleeping_checkpoints ?? 0) + (counts.stalled ?? 0)) === 0
              ? (t.as1DigestClear ?? 'All clear.')
              : (typeof t.as1DigestHeadline === 'function' ? t.as1DigestHeadline(counts, digest?.today_usd) : (digest?.headline || (t.as1DigestClear ?? 'All clear.')))),
          Array.isArray(digest?.stalled) && digest.stalled.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px' }, 'data-testid': 'as1-stalled-radar' },
            ...digest.stalled.map(st => h('div', { key: `${st.kind}:${st.ref_id}`, className: 'as-note', 'data-tone': st.severity === 'urgent' ? 'bad' : 'warn', style: { fontSize: '12px' } },
              h('strong', null, st.title),
              st.suggested_action ? h('div', { className: 'as-mono as-muted', style: { fontSize: '11px' } }, `→ ${st.suggested_action}`) : null))) : null,
          triageDegraded && triageStatus?.last_runner_error?.message ? h('div', { className: 'as-mono as-muted', style: { marginTop: '4px', fontSize: '11px' }, 'data-testid': 'as1-triage-last-err' },
            `⚠ ${triageStatus.last_runner_error.code || 'triage'}: ${triageStatus.last_runner_error.message}`) : null,
          editingTriageModel ? h('div', { className: 'as-row', style: { marginTop: '8px', gap: '6px' }, 'data-testid': 'as1-triage-model-picker' },
            h('select', { className: 'as-input as-grow', value: triageModelPick, 'data-testid': 'as1-triage-model-select', onChange: e => setTriageModelPick(e.target.value) },
              h('option', { value: '' }, t.as1TriageAutoOption ?? 'Auto (DSH Auxiliary default)'),
              ...(triageModelPick && !centralModels.some(o => `${o.provider}::${o.model}` === triageModelPick)
                ? [h('option', { key: triageModelPick, value: triageModelPick }, triageModelPick.replace('::', ' / '))]
                : []),
              ...centralModels.map(opt => h('option', { key: `${opt.provider}::${opt.model}`, value: `${opt.provider}::${opt.model}` }, opt.label))),
            h(Button, { label: t.save, small: true, variant: 'primary', disabled: busy !== null, onClick: saveTriageModel, testId: 'as1-triage-model-save' }),
            h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setEditingTriageModel(false) })) : null,
          digestSched ? h('div', { className: 'as-row', style: { marginTop: '8px', gap: '8px', fontSize: '12px' }, 'data-testid': 'as1-digest-schedule' },
            h('label', { className: 'as-row', style: { gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox', checked: digestSched.enabled === true, disabled: busy !== null, 'data-testid': 'as1-digest-sched-toggle',
                onChange: e => saveDigestSched({ enabled: e.target.checked, hour_utc: digestSched.hour_utc, minute_utc: digestSched.minute_utc }),
              }),
              h('span', { className: 'as-muted' }, t.as1DigestSchedEnable ?? 'Daily push (UTC)')),
            h('input', {
              type: 'time', className: 'as-input as-mono', style: { width: '92px', padding: '2px 6px', fontSize: '12px' },
              disabled: busy !== null, 'aria-label': t.as1DigestTimeLabel ?? 'Time (UTC)', 'data-testid': 'as1-digest-sched-time',
              value: `${String(digestSched.hour_utc).padStart(2, '0')}:${String(digestSched.minute_utc).padStart(2, '0')}`,
              onChange: e => { const m = /^(\d{2}):(\d{2})$/.exec(String(e.target.value ?? '')); if (m) void saveDigestSched({ enabled: digestSched.enabled === true, hour_utc: Number(m[1]), minute_utc: Number(m[2]) }); },
            }),
            agLocalTimeHint(digestSched.hour_utc, digestSched.minute_utc) ? h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' }, 'data-testid': 'as1-digest-local-tz' }, `(${agLocalTimeHint(digestSched.hour_utc, digestSched.minute_utc)})`) : null,
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.as1DigestPushNow ?? 'Push now', small: true, variant: 'ghost', disabled: busy !== null, testId: 'as1-digest-push-now',
              onClick: () => run('digest-push-now', async () => {
                const r = await call('triage.digest.push', {});
                if (alive.current) setNotice(t.as1DigestPushed ? t.as1DigestPushed(r?.delivered ?? 0) : `Morning digest pushed (${r?.delivered ?? 0} delivered).`);
              }),
            })) : null),
        h(SectionHead, { title: t.as1TriageTitle ?? 'Read-Only Event Triage Queue', count: triage.length },
          h('div', { className: 'as-seg' },
            h(Button, { label: t.as1TriageOpen ?? 'Open', small: true, pressed: triageFilter === 'open', onClick: () => setTriageFilter('open'), testId: 'as1-triage-filter-open' }),
            h(Button, { label: t.as1TriageAll ?? 'All', small: true, pressed: triageFilter === 'all', onClick: () => setTriageFilter('all'), testId: 'as1-triage-filter-all' }))),
        loaded && triage.length === 0 ? h(Empty, { text: t.as1TriageEmpty ?? 'No triaged events.' }) : null,
        ...triage.map(item => h('div', { key: item.triage_id, className: 'as-card', 'data-testid': 'as1-triage-row', 'data-triage-id': item.triage_id },
          h('div', { className: 'as-row' },
            h('strong', null, item.title),
            h(Badge, { state: item.priority, label: t.as1Priorities?.[item.priority] ?? item.priority }),
            h('span', { className: 'as-chip as-mono' }, item.source_kind),
            item.triage_model === 'deterministic-fallback' ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': `as1-triage-fb-${item.triage_id}` }, t.as1FallbackBadge ?? 'regex fallback') : null,
            item.project_id ? h('span', { className: 'as-chip' }, projName(item.project_id)) : null,
            h('span', { className: 'as-grow' }),
            item.state === 'open' ? h('div', { className: 'as-actions', style: { flexWrap: 'nowrap', flex: 'none' } },
              h(Button, { label: t.as1PromoteAssistantBtn ?? t.as1PromoteBtn ?? 'Send to Assistant', small: true, variant: 'primary', disabled: busy !== null, testId: `as1-triage-promote-${item.triage_id}`, onClick: () => promoteTriage(item, 'assistant') }),
              item.environment_id ? h(Button, { label: t.as1PromoteWorkflowBtn ?? 'Start Workflow', small: true, variant: 'ghost', disabled: busy !== null, testId: `as1-triage-workflow-${item.triage_id}`, onClick: () => promoteTriage(item, 'workflow') }) : null,
              h(Button, { label: t.as1DismissBtn ?? 'Dismiss', small: true, variant: 'ghost', disabled: busy !== null, testId: `as1-triage-dismiss-${item.triage_id}`, onClick: () => run(`triage-dismiss:${item.triage_id}`, async () => { await call('triage.resolve', { triage_id: item.triage_id, state: 'dismissed' }); if (alive.current) await refresh(triageFilter); }) }))
              : h(React.Fragment, null,
                h(Badge, { state: item.state, label: t.as1TriageStates?.[item.state] ?? item.state }),
                item.promoted_ref ? h('button', {
                  type: 'button', className: 'as-chip as-mono', 'data-testid': `as1-triage-ref-${item.triage_id}`, style: { cursor: 'pointer' },
                  onClick: () => { const ref = String(item.promoted_ref); if (/^(?:wfr|wf)[_-]/i.test(ref)) onOpenWorkflows?.(); else if (onOpenSession) onOpenSession(ref); else onOpenAssistant?.(); },
                }, `${item.promoted_ref} ↗`) : null)),
          item.summary ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, item.summary) : null,
          item.suggested_action ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' } }, `→ ${item.suggested_action}`) : null))),

      // Muse Tab 3: Identity · SOUL & MEMORY Cards + Long-Term Memory Manager
      h('div', { className: 'as-muse-pane', role: 'tabpanel', hidden: museTab !== 'identity', 'data-testid': 'muse-pane-identity' },
        h(MuseSoulMemoryCards, { t, identity, busy: busy !== null, onSaveSoul: val => saveIdentityMem('assistant_soul', val), onOpenMemory: () => setAddingMem(false) }),
        h(SectionHead, { title: t.as1MemoryTitle ?? 'Long-Term Memory', count: shownMemories.length },
          h(TextInput, { value: memQuery, onChange: setMemQuery, placeholder: t.as1MemorySearch ?? 'Search memory…', testId: 'as1-mem-search' }),
          h(Button, {
            label: t.as1MemoryCompactBtn ?? 'Compact', small: true, variant: 'ghost', disabled: busy !== null, testId: 'as1-mem-compact',
            onClick: () => run('mem-compact', async () => {
              const preview = await call('memory.compact', { dry_run: true });
              const dupes = preview?.archive_candidates?.length ?? 0;
              if (dupes === 0) { if (alive.current) setNotice(t.as1CompactEmpty ?? 'Memory is already compact (0 duplicates).'); return; }
              const done = await call('memory.compact', { dry_run: false });
              if (alive.current) { setNotice(t.as1CompactedMsg ? t.as1CompactedMsg(done?.archived_count ?? dupes) : `Compacted memory: archived ${done?.archived_count ?? dupes} duplicate(s).`); await refresh(triageFilter); }
            }),
          }),
          h(Button, {
            label: t.as1MemoryAddBtn ?? 'Add memory', small: true, variant: 'primary', disabled: busy !== null, testId: 'as1-mem-add',
            onClick: () => { const wasEditing = Boolean(editingMemId); setEditingMemId(null); setMemForm(as1EmptyMem()); setAddingMem(v => (wasEditing ? true : !v)); },
          })),
        h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.as1MemoryHint),
        addingMem ? h('form', {
          className: 'as-card', 'data-testid': 'as1-mem-form', onSubmit: saveMemory,
          onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); setEditingMemId(null); setMemForm(as1EmptyMem()); setAddingMem(false); } },
        },
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.as1MemoryScope ?? 'Scope' },
            h('select', { className: 'as-input', value: memForm.scope, disabled: Boolean(editingMemId), 'data-testid': 'as1-mem-scope', onChange: e => setMemForm(prev => ({ ...prev, scope: e.target.value })) },
              h('option', { value: 'global' }, t.as1MemoryScopeGlobal ?? 'Global'),
              h('option', { value: 'project' }, t.as1MemoryScopeProject ?? 'Project'))),
          h(Field, { label: t.as1MemoryCategory ?? 'Category' },
            h('select', { className: 'as-input', value: memForm.category, 'data-testid': 'as1-mem-category', onChange: e => setMemForm(prev => ({ ...prev, category: e.target.value })) },
              ...AS1_CATEGORIES.map(c => h('option', { key: c, value: c }, t.as1Categories?.[c] ?? c))))),
        memForm.scope === 'project' ? h(Field, { label: t.as1MemoryProject ?? 'Project', wide: true },
          h('select', { className: 'as-input', value: memForm.project_id, disabled: Boolean(editingMemId), 'data-testid': 'as1-mem-project', onChange: e => setMemForm(prev => ({ ...prev, project_id: e.target.value })) },
            h('option', { value: '' }, '—'),
            ...(memForm.project_id && !projects.some(p => p.project_id === memForm.project_id)
              ? [h('option', { key: memForm.project_id, value: memForm.project_id }, memForm.project_id)]
              : []),
            ...projects.map(p => h('option', { key: p.project_id, value: p.project_id }, p.name)))) : null,
        h(Field, { label: t.as1MemoryKey ?? 'Key', wide: true },
          h(TextInput, { value: memForm.key, disabled: Boolean(editingMemId), onChange: v => setMemForm(prev => ({ ...prev, key: v })), placeholder: 'preferred_test_runner', testId: 'as1-mem-key' })),
        h(Field, { label: t.as1MemoryValue ?? 'Value', wide: true },
          h(TextInput, { value: memForm.value, onChange: v => setMemForm(prev => ({ ...prev, value: v })), placeholder: 'Always run vitest before PR', testId: 'as1-mem-value' })),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.save, small: true, variant: 'primary', submit: true, disabled: busy !== null || !memCanSave, testId: 'as1-mem-save' }),
          h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => { setEditingMemId(null); setMemForm(as1EmptyMem()); setAddingMem(false); }, testId: 'as1-mem-cancel' }))) : null,
      loaded && shownMemories.length === 0 && !addingMem ? h(Empty, { text: t.as1MemoryEmpty ?? 'No memory entries yet.' }) : null,
      ...shownMemories.map(mem => {
        const confirming = confirmMemId === mem.memory_id;
        return h('div', { key: mem.memory_id, className: 'as-card', 'data-testid': 'as1-mem-row', 'data-memory-id': mem.memory_id },
          h('div', { className: 'as-row' },
            h('code', { className: 'as-mono' }, mem.key),
            mem.confirmed === false ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': `as1-mem-draft-${mem.memory_id}` }, t.as1DraftBadge ?? 'draft') : null,
            h('span', { className: 'as-chip' }, t.as1Categories?.[mem.category] ?? mem.category),
            h('span', { className: 'as-chip' }, mem.scope === 'project' && mem.project_id ? projName(mem.project_id) : (t.as1MemoryScopeGlobal ?? 'Global')),
            h('span', { className: 'as-grow' }),
            mem.confirmed === false ? h(Button, { label: t.as1ConfirmBtn ?? 'Confirm', small: true, variant: 'primary', disabled: busy !== null, testId: `as1-mem-confirm-${mem.memory_id}`, onClick: () => run(`mem-confirm:${mem.memory_id}`, async () => { await call('memory.confirm', { memory_id: mem.memory_id }); if (alive.current) await refresh(triageFilter); }) }) : null,
            h(Button, { label: t.as1EditBtn ?? t.edit ?? 'Edit', small: true, variant: 'ghost', disabled: busy !== null, testId: `as1-mem-edit-${mem.memory_id}`, onClick: () => { setEditingMemId(mem.memory_id); setMemForm({ scope: mem.scope || 'global', project_id: mem.project_id || '', category: mem.category || 'preference', key: mem.key || '', value: mem.value || '' }); setAddingMem(true); } }),
            h(Button, { label: t.as1ArchiveBtn ?? 'Archive', small: true, variant: 'ghost', disabled: busy !== null, testId: `as1-mem-archive-${mem.memory_id}`, onClick: () => run(`mem-archive:${mem.memory_id}`, async () => { await call('memory.archive', { memory_id: mem.memory_id }); if (alive.current) await refresh(triageFilter); }) }),
            !confirming
              ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-danger-ghost', disabled: busy !== null, 'data-testid': `as1-mem-remove-${mem.memory_id}`, onClick: () => setConfirmMemId(mem.memory_id) }, t.remove)
              : h(React.Fragment, null,
                  h(Button, { label: t.notifyConfirmRemoveBtn ?? 'Confirm remove', small: true, variant: 'danger', disabled: busy !== null, testId: `as1-mem-remove-confirm-${mem.memory_id}`, onClick: () => { setConfirmMemId(null); return run(`mem-remove:${mem.memory_id}`, async () => { await call('memory.remove', { memory_id: mem.memory_id }); if (alive.current) await refresh(triageFilter); }); } }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmMemId(null) }))),
          h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px', whiteSpace: 'pre-wrap' } }, mem.value));
      })));
  };
}
