// Muse.ai-inspired 4-Icon Right-Sidebar Personal Assistant Drawer (Wave H/I).
// Inlined into /agent-studio-assets/hosts-tab.mjs; imports chrome from muse-assistant-hub.mjs.
import {
  MH_DRIFT_CODES, createMuseAssistantChrome, mhBuildScheduledItems,
  mhExtractAssistantIdentity, mhIsZh, mhRelativeAge, mhTimeOfDay,
} from './muse-assistant-hub.mjs';

export function createMuseAssistantDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const { MhIco, RowIcon, MuseHeader, MuseTabBar, MuseScheduledList, MuseApprovalsHistory, MuseSoulMemoryCards } = createMuseAssistantChrome({ React });

  return function MuseAssistantDrawer({ t, eventTick = 0, refreshTick = 0, onOpenSession, onOpenAssistant, onOpenAssistantPanel, onOpenRuns, onSendPrompt }) {
    const [tab, setTab] = useState('tasks');
    const [data, setData] = useState({ patrol: null, digestSched: null, autopilots: [], customSchedules: [], tasks: [], inbox: null, checkpoints: [], audit: [], memories: [], identity: null, triage: [] });
    const [quickTitle, setQuickTitle] = useState('');
    const [addingTask, setAddingTask] = useState(false);
    const [showMemList, setShowMemList] = useState(false);
    const [driftByCp, setDriftByCp] = useState({});
    const [busy, setBusy] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const lastTickRef = useRef(eventTick);

    const loadAll = async () => {
      const seq = ++seqRef.current;
      const res = await Promise.allSettled([
        call('assistant.patrol.status', {}), call('assistant.digest_schedule.get', {}), call('autopilot.list', {}),
        call('task.list', { include_closed: true, limit: 40 }), call('inbox.summary', {}), call('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 30 }),
        call('audit.list', { category: 'approvals', limit: 40 }), call('memory.list', { limit: 80 }), call('triage.list', { state: 'open', limit: 30 }),
        call('assistant.schedule.list', {}),
      ]);
      if (!alive.current || seqRef.current !== seq) return;
      const anyOk = res.some(r => r.status === 'fulfilled');
      if (!anyOk) { setLoaded(true); setError(res.find(r => r.status === 'rejected')?.reason ?? new Error('load failed')); return; }
      const val = i => (res[i].status === 'fulfilled' ? res[i].value : undefined);
      setData(prev => ({
        patrol: val(0) !== undefined ? (val(0)?.patrol ?? null) : prev.patrol,
        digestSched: val(1) !== undefined ? (val(1)?.schedule ?? null) : prev.digestSched,
        autopilots: val(2) !== undefined ? (Array.isArray(val(2)) ? val(2) : (Array.isArray(val(2)?.rules) ? val(2).rules : [])) : prev.autopilots,
        tasks: val(3) !== undefined ? (Array.isArray(val(3)?.tasks) ? val(3).tasks : []) : prev.tasks,
        inbox: val(4) !== undefined ? (val(4) ?? null) : prev.inbox,
        checkpoints: val(5) !== undefined ? (Array.isArray(val(5)?.checkpoints) ? val(5).checkpoints : []) : prev.checkpoints,
        audit: val(6) !== undefined ? (Array.isArray(val(6)?.events) ? val(6).events : []) : prev.audit,
        memories: val(7) !== undefined ? (Array.isArray(val(7)?.entries) ? val(7).entries : []) : prev.memories,
        identity: val(7) !== undefined ? (val(7)?.identity ?? null) : prev.identity,
        triage: val(8) !== undefined ? (Array.isArray(val(8)?.items) ? val(8).items : []) : prev.triage,
        customSchedules: val(9) !== undefined ? (Array.isArray(val(9)?.schedules) ? val(9).schedules : []) : prev.customSchedules,
      }));
      setLoaded(true);
      setError(null);
    };

    useEffect(() => { alive.current = true; void loadAll(); return () => { alive.current = false; }; }, []);
    useEffect(() => { if (refreshTick > 0) void loadAll(); }, [refreshTick]);
    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick) return undefined;
      const tm = setTimeout(() => { void loadAll(); }, 220);
      tm.unref?.();
      return () => clearTimeout(tm);
    }, [eventTick]);

    const act = async fn => {
      if (busy) return false;
      setBusy(true); setError(null);
      try { await fn(); if (alive.current) await loadAll(); return true; }
      catch (err) { if (alive.current) setError(err); return false; }
      finally { if (alive.current) setBusy(false); }
    };

    const zh = mhIsZh(t);
    const identity = mhExtractAssistantIdentity(data.memories, t, data.identity);
    const scheduled = mhBuildScheduledItems({ patrol: data.patrol, digestSched: data.digestSched, autopilots: data.autopilots, customSchedules: data.customSchedules, t });
    const pendingApprovals = Array.isArray(data.inbox?.approvals) ? data.inbox.approvals : [];
    const unreadRuns = Array.isArray(data.inbox?.unread) ? data.inbox.unread : [];
    const badges = {
      tasks: data.tasks.filter(x => x.status === 'waiting_human' || x.status === 'blocked').length,
      approvals: pendingApprovals.length + data.checkpoints.length,
      identity: identity.draftCount,
      inbox: data.triage.length + unreadRuns.length,
    };

    const addQuickTask = async ev => {
      ev.preventDefault();
      if (!quickTitle.trim()) return;
      const ok = await act(() => call('task.create', { title: quickTitle.trim(), priority: 'normal', status: 'todo' }));
      if (ok && alive.current) { setQuickTitle(''); setAddingTask(false); }
    };
    const resumeCp = (cpId, allowDrift = false) => act(async () => {
      try {
        await call('checkpoint.resume', { checkpoint_id: cpId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        setDriftByCp(prev => { const n = { ...prev }; delete n[cpId]; return n; });
      } catch (err) {
        if (!allowDrift && MH_DRIFT_CODES.has(err?.code)) { setDriftByCp(prev => ({ ...prev, [cpId]: err })); return; }
        throw err;
      }
    });
    const promoteDrawerTriage = item => act(async () => {
      let res = await call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' });
      if (res?.needs_assistant_session && onOpenAssistant) {
        const opened = await onOpenAssistant();
        if (opened?.sessionId) await call('triage.promote', { triage_id: item.triage_id, mode: 'assistant' });
      }
    });
    const saveDrawerSoul = val => act(async () => {
      if (!val) { if (identity.soulMemoryId) await call('memory.archive', { memory_id: identity.soulMemoryId }); return; }
      await call('memory.put', { scope: 'global', category: 'preference', key: 'assistant_soul', value: val });
    });

    return h('div', { className: 'as-muse-drawer', 'data-testid': 'muse-sidebar-drawer' },
      error ? h(Problem, { t, error, testId: 'muse-drawer-error' }) : null,
      h(MuseHeader, {
        t, identity, patrol: data.patrol, compact: true, busy,
        onSaveName: name => act(() => call('memory.put', { scope: 'global', category: 'preference', key: 'assistant_name', value: name })),
      }),
      h(MuseTabBar, { t, activeTab: tab, onSelect: setTab, badges }),
      tab === 'tasks' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-tasks', 'data-loaded': String(loaded) },
        !loaded ? h('div', { className: 'as-muted', style: { fontSize: '12.5px', padding: '6px 2px' } }, t.loading ?? 'Loading…') : null,
        loaded ? h(MuseScheduledList, {
          t, items: scheduled, patrolMins: data.patrol?.interval_minutes || 15, busy,
          onTogglePatrol: enabled => act(() => call('assistant.patrol.set', { enabled, interval_minutes: data.patrol?.interval_minutes || 15 })),
          onPatrolInterval: mins => act(() => call('assistant.patrol.set', { enabled: data.patrol?.enabled === true, interval_minutes: mins })),
          onRunPatrol: onSendPrompt ? () => onSendPrompt(zh ? '请立即执行一次跨工作区多目标巡检并汇报进展。' : 'Run a cross-workspace multi-goal patrol now.', 'queue') : null,
          onToggleDigest: enabled => act(() => call('assistant.digest_schedule.set', { enabled, hour_utc: data.digestSched?.hour_utc ?? 1, minute_utc: data.digestSched?.minute_utc ?? 0 })),
          onCreateSchedule: spec => act(() => call('assistant.schedule.create', spec)),
          onToggleSchedule: (schedule_id, active) => act(() => call('assistant.schedule.update', { schedule_id, active })),
          onDeleteSchedule: schedule_id => act(() => call('assistant.schedule.delete', { schedule_id })),
        }) : null,
        loaded ? h('div', { className: 'as-muse-section' },
          h('div', { className: 'as-muse-sec-head is-static' },
            h('span', { className: 'as-muse-sec-title' }, t.whMuseTodayTitle ?? 'Today & Active'),
            h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setAddingTask(v => !v), 'data-testid': 'muse-drawer-add-task' }, t.whMuseQuickAddTask ?? '+ New task')),
          addingTask ? h('form', { className: 'as-row', onSubmit: addQuickTask },
            h('input', { className: 'as-input as-grow', value: quickTitle, placeholder: t.agFormTitle ?? 'Goal title', onChange: e => setQuickTitle(e.target.value), 'data-testid': 'muse-drawer-task-input' }),
            h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: busy || !quickTitle.trim() })) : null,
          data.tasks.length === 0 ? h('div', { className: 'as-muted', style: { fontSize: '12.5px' } }, t.whMuseTodayEmpty)
            : h('div', { className: 'as-muse-list' },
                ...data.tasks.slice(0, 10).map(task => {
                  const done = task.status === 'done';
                  return h('div', { key: task.task_id, className: 'as-muse-row', 'data-testid': 'muse-drawer-task-row' },
                    h('button', {
                      type: 'button', className: `as-muse-check${done ? ' is-done' : ''}`, disabled: busy,
                      title: done ? 'Reopen' : 'Complete',
                      onClick: () => act(() => call('task.update', { task_id: task.task_id, status: done ? 'in_progress' : 'done' })),
                    }, h(MhIco, { name: done ? 'check' : 'circle', size: 17, sw: 1.5 })),
                    h('div', { className: 'as-muse-row-body' },
                      h('div', { className: 'as-muse-row-title' }, task.title),
                      (task.progress_note || task.next_step) ? h('div', { className: 'as-muse-row-sub' }, task.progress_note || task.next_step) : null,
                      h('div', { className: 'as-muse-row-meta' }, mhTimeOfDay(task.updated_at) || mhRelativeAge(task.updated_at, zh))),
                    task.session_id && onOpenSession ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => onOpenSession(task.session_id) }, '↗') : null);
                }))) : null) : null,
      tab === 'approvals' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-approvals' },
        pendingApprovals.length > 0 ? h('div', { className: 'as-muse-section' },
          h('div', { className: 'as-muse-sec-head is-static' },
            h('span', { className: 'as-muse-sec-title' }, t.whMuseApprovalsPending ? t.whMuseApprovalsPending(pendingApprovals.length) : `Pending (${pendingApprovals.length})`)),
          ...pendingApprovals.map(a => h('div', { key: a.run_id || a.approval_id, className: 'as-muse-row', 'data-tone': 'bad' },
            h(RowIcon, { kind: 'alert' }),
            h('div', { className: 'as-muse-row-body' },
              h('div', { className: 'as-muse-row-title' }, a.session_title || a.task || a.title || a.tool || a.backend || a.run_id),
              h('div', { className: 'as-muse-row-sub' }, a.workspace_name || a.environment_id || '')),
            h(Button, { label: t.open ?? 'Open', small: true, variant: 'primary', onClick: () => (a.session_id && onOpenSession ? onOpenSession(a.session_id) : onOpenRuns?.()) })))) : null,
        data.checkpoints.length > 0 ? h('div', { className: 'as-muse-section' },
          ...data.checkpoints.map(cp => {
            const driftErr = driftByCp[cp.checkpoint_id] ?? null;
            return h('div', { key: cp.checkpoint_id, className: 'as-muse-row' },
              h(RowIcon, { kind: 'moon' }),
              h('div', { className: 'as-muse-row-body' },
                h('div', { className: 'as-muse-row-title' }, cp.title),
                cp.summary ? h('div', { className: 'as-muse-row-sub' }, cp.summary) : null,
                driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '4px', fontSize: '11.5px' } },
                  h('div', null, driftErr.message || (t.as1DriftWarn ?? 'HEAD drifted')),
                  h(Button, { label: t.as1ResumeDriftBtn ?? 'Resume anyway', small: true, variant: 'danger', disabled: busy, onClick: () => resumeCp(cp.checkpoint_id, true) })) : null),
              h(Button, { label: t.as1ResumeBtn ?? 'Resume', small: true, variant: 'primary', disabled: busy, onClick: () => resumeCp(cp.checkpoint_id, false) }));
          })) : null,
        h(MuseApprovalsHistory, { t, events: data.audit })) : null,
      tab === 'identity' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-identity' },
        h(MuseSoulMemoryCards, {
          t, identity, busy,
          onSaveSoul: saveDrawerSoul,
          onOpenMemory: () => setShowMemList(v => !v),
        }),
        showMemList ? h('div', { className: 'as-muse-list', style: { marginTop: '6px' } },
          ...data.memories.slice(0, 15).map(m => h('div', { key: m.memory_id, className: 'as-muse-row' },
            h('div', { className: 'as-muse-row-body' },
              h('div', { className: 'as-muse-row-title as-mono' }, m.key),
              h('div', { className: 'as-muse-row-sub' }, m.value)),
            m.confirmed === false ? h(Button, { label: t.as1ConfirmBtn ?? 'Confirm', small: true, variant: 'primary', disabled: busy, onClick: () => act(() => call('memory.confirm', { memory_id: m.memory_id })) }) : null))) : null) : null,
      tab === 'inbox' ? h('div', { className: 'as-muse-pane', 'data-testid': 'muse-drawer-pane-inbox' },
        h('div', { className: 'as-muse-sec-head is-static' },
          h('span', { className: 'as-muse-sec-title' }, t.whMuseInboxTitle ?? 'Inbox'),
          (onOpenAssistantPanel || onOpenAssistant) ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', title: t.whMuseInboxSettings, 'aria-label': t.whMuseInboxSettings, 'data-testid': 'muse-drawer-settings-btn', onClick: () => (onOpenAssistantPanel ? onOpenAssistantPanel() : onOpenAssistant()) }, h(MhIco, { name: 'gear', size: 15, sw: 1.5 })) : null),
        data.triage.length === 0 && unreadRuns.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12.5px' } }, t.whMuseInboxEmpty)
          : h('div', { className: 'as-muse-list' },
              ...data.triage.map(item => h('div', { key: item.triage_id, className: 'as-muse-row', 'data-testid': 'muse-drawer-triage-row' },
                h('div', { className: 'as-muse-row-body' },
                  h('div', { className: 'as-row' },
                    h('span', { className: 'as-muse-row-meta' }, `↗ ${item.source_kind}`),
                    h('span', { className: 'as-grow' }),
                    h('span', { className: 'as-muse-row-meta' }, mhRelativeAge(item.created_at, zh))),
                  h('div', { className: 'as-muse-row-title' }, item.title),
                  item.summary ? h('div', { className: 'as-muse-row-sub' }, item.summary) : null,
                  h('div', { className: 'as-actions', style: { marginTop: '4px' } },
                    h(Button, { label: t.as1PromoteAssistantBtn ?? 'Send to Assistant', small: true, variant: 'primary', disabled: busy, onClick: () => promoteDrawerTriage(item) }),
                    h(Button, { label: t.as1DismissBtn ?? 'Dismiss', small: true, variant: 'ghost', disabled: busy, onClick: () => act(() => call('triage.resolve', { triage_id: item.triage_id, state: 'dismissed' })) }))))),
              ...unreadRuns.slice(0, 8).map(r => h('div', { key: r.run_id, className: 'as-muse-row' },
                h('div', { className: 'as-muse-row-body' },
                  h('div', { className: 'as-muse-row-title' }, `${r.backend || 'agent'} · ${r.workspace_name || r.environment_id || r.run_id}`),
                  r.summary ? h('div', { className: 'as-muse-row-sub' }, r.summary) : null),
                h(Button, { label: '✓', small: true, variant: 'ghost', disabled: busy, onClick: () => act(() => call('inbox.settle', { run_ids: [r.run_id] })) })))) ) : null);
  };
}
