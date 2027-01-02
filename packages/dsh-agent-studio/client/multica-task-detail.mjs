// Multica-style 2-Column Task Detail & Right Properties/Artifacts/Cost Inspector (Wave H/J).
// Inlined into /agent-studio-assets/hosts-tab.mjs via multica-work-hub.mjs; top-level prefix `md` / `MD_`.
import { mdAppendProgressNote, mdCollectWorkflowRunIds, mdDateInputVal, mdFmtCost, mdFmtDuration, mdFmtShortDate, mdFormatTraceLine, mdIsOverdue, mdRunCost, mdRunLabel, mdRunTone, mdShortKey } from './multica-work-inbox.mjs';
import { createMulticaTaskAutonomy } from './multica-task-autonomy.mjs';

const MD_STATUSES = Object.freeze(['todo', 'in_progress', 'waiting_human', 'blocked', 'done', 'cancelled']);
const MD_PRIORITIES = Object.freeze(['high', 'normal', 'low']);
const MD_STATUS_ZH = Object.freeze({ todo: '待办', in_progress: '进行中', waiting_human: '待你处理', blocked: '阻塞', done: '已完成', cancelled: '已取消' });
const MD_STATUS_EN = Object.freeze({ todo: 'To-do', in_progress: 'In progress', waiting_human: 'Needs you', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' });
const MD_PRIO_ZH = Object.freeze({ high: '高优先', normal: '普通', low: '低优先' });
const MD_PRIO_EN = Object.freeze({ high: 'High', normal: 'Normal', low: 'Low' });

function mdStatusAllowed(curStatus, target) {
  if (!curStatus || curStatus === target) return true;
  if (curStatus === 'done') return target === 'todo' || target === 'in_progress';
  if (curStatus === 'cancelled') return target === 'todo';
  return true;
}

function mdIsZh(t) {
  return typeof t?.title === 'string' && /[\u4e00-\u9fff]/.test(t.title);
}

export function createMulticaTaskDetail({ React, call, Badge, Button }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;
  const MulticaTaskAutonomy = createMulticaTaskAutonomy({ React, call, Button });

  return function MulticaTaskDetail({
    t, task, projects = [], workspaces = [], runs = [], workflows = [], playbooks = [],
    busy = false, eventTick = '', onBack, onUpdate, onRemove, onOpenSession, onOpenWorkspace, onRefresh, onNotice, onSendPrompt,
  }) {
    const [actFilter, setActFilter] = useState('all'); // 'all' | 'notes' | 'runs'
    const [editingSpec, setEditingSpec] = useState(false);
    const [specForm, setSpecForm] = useState({ title: task.title || '', notes: task.notes || '', next_step: task.next_step || '' });
    const [replyText, setReplyText] = useState('');
    const [sessionFormOpen, setSessionFormOpen] = useState(false);
    const [sessPrompt, setSessPrompt] = useState('');
    const [attachOpen, setAttachOpen] = useState(false);
    const [attachList, setAttachList] = useState([]);
    const [attachPick, setAttachPick] = useState('');
    const [wfFormOpen, setWfFormOpen] = useState(false);
    const [wfPlaybookId, setWfPlaybookId] = useState(playbooks[0]?.playbook_id || 'default-general');
    const [expandedRunId, setExpandedRunId] = useState(null);
    const [expandedArtifactId, setExpandedArtifactId] = useState(null);
    const [runTraces, setRunTraces] = useState({});
    const [historyRuns, setHistoryRuns] = useState([]);
    const [confirmDel, setConfirmDel] = useState(false);
    const [localBusy, setLocalBusy] = useState(false);
    const [localErr, setLocalErr] = useState('');
    const busyRef = useRef(false);

    useEffect(() => {
      let alive = true;
      const queries = [];
      if (task.session_id) queries.push(call('agent.history', { session_id: task.session_id, limit: 25 }));
      if (task.workflow_run_id) queries.push(call('agent.history', { session_id: `wf-${task.workflow_run_id}`, limit: 25 }));
      if (queries.length === 0) { setHistoryRuns([]); return undefined; }
      Promise.allSettled(queries).then(settled => {
        if (!alive) return;
        const merged = [];
        for (const s of settled) {
          if (s.status === 'fulfilled' && Array.isArray(s.value?.runs)) merged.push(...s.value.runs);
        }
        setHistoryRuns(merged);
      });
      return () => { alive = false; };
    }, [task.task_id, task.session_id, task.workflow_run_id]);

    const zh = mdIsZh(t);
    const statusLabel = s => (zh ? MD_STATUS_ZH[s] : MD_STATUS_EN[s]) || s;
    const prioLabel = p => (zh ? MD_PRIO_ZH[p] : MD_PRIO_EN[p]) || p;
    const proj = projects.find(p => p.project_id === task.project_id) ?? null;
    const ws = workspaces.find(w => w.workspace_id === task.environment_id) ?? null;
    const readyWs = workspaces.filter(w => w && w.state !== 'removed');
    const linkedWf = workflows.find(w => w.workflow_run_id === task.workflow_run_id) ?? null;
    const wfRunIds = mdCollectWorkflowRunIds(linkedWf);
    const wfSessionId = task.workflow_run_id ? `wf-${task.workflow_run_id}` : '';

    // Merge live runs + persisted journal history runs, strictly matching explicit task/session/workflow linkage.
    const allRunsById = new Map();
    for (const r of historyRuns) { if (r?.run_id) allRunsById.set(r.run_id, r); }
    for (const r of (Array.isArray(runs) ? runs : [])) { if (r?.run_id) allRunsById.set(r.run_id, { ...allRunsById.get(r.run_id), ...r }); }
    const linkedRuns = [...allRunsById.values()].filter(r => {
      if (!r) return false;
      if (task.run_id && r.run_id === task.run_id) return true;
      if (task.session_id && r.session_id === task.session_id) return true;
      if (wfSessionId && r.session_id === wfSessionId) return true;
      if (wfRunIds.size > 0 && wfRunIds.has(r.run_id)) return true;
      return false;
    }).sort((a, b) => String(b.started_at || b.created_at || '').localeCompare(String(a.started_at || a.created_at || ''))).slice(0, 30);

    const wfRunsCost = linkedRuns.filter(r => (wfSessionId && r.session_id === wfSessionId) || wfRunIds.has(r.run_id)).reduce((s, r) => s + mdRunCost(r), 0);
    const otherRunsCost = linkedRuns.filter(r => !((wfSessionId && r.session_id === wfSessionId) || wfRunIds.has(r.run_id))).reduce((s, r) => s + mdRunCost(r), 0);
    const wfArtifactSpend = Number(linkedWf?.artifacts?._spent_usd || 0) || 0;
    const totalCostUsd = otherRunsCost + Math.max(wfRunsCost, wfArtifactSpend);
    const wfStages = Array.isArray(linkedWf?.stages) ? linkedWf.stages : [];
    const wfArtifacts = linkedWf?.artifacts && typeof linkedWf.artifacts === 'object'
      ? Object.entries(linkedWf.artifacts)
          .filter(([k, v]) => !k.startsWith('_') && v !== null && v !== undefined && String(v).trim() !== '')
          .map(([k, v]) => ({ id: `art:${k}`, label: k, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }))
      : [];
    const stageArtifacts = wfStages.filter(st => st.output_summary).map(st => ({ id: `st:${st.stage_id}`, label: `${st.stage_id}.summary`, text: st.output_summary }));
    const artifacts = [...wfArtifacts, ...stageArtifacts];
    const wsConnected = Boolean(ws && ws.state === 'ready' && ws.connection?.state === 'connected');
    const isBusy = busy || localBusy;

    const runAction = async fn => {
      if (busy || busyRef.current) return false;
      busyRef.current = true;
      setLocalBusy(true); setLocalErr('');
      try {
        const res = await fn();
        if (res && typeof res === 'object' && res.ok === false) {
          setLocalErr(res.error?.message || res.error?.code || res.reason || 'Action failed');
          return false;
        }
        return true;
      } catch (err) {
        setLocalErr(err?.message || err?.code || String(err));
        return false;
      } finally {
        busyRef.current = false; setLocalBusy(false);
      }
    };

    const toggleRunTrace = async r => {
      if (expandedRunId === r.run_id) { setExpandedRunId(null); return; }
      setExpandedRunId(r.run_id);
      const cached = runTraces[r.run_id];
      if (cached && !cached.error && r.state !== 'running') return;
      try {
        const res = await call('agent.replay', { run_id: r.run_id, after_seq: 0, limit: 50 });
        const evs = Array.isArray(res?.events) ? res.events : [];
        const lines = evs.map(mdFormatTraceLine).filter(Boolean);
        setRunTraces(prev => ({ ...prev, [r.run_id]: { text: lines.length > 0 ? lines.join('\n') : (r.error || r.label || '—'), error: false } }));
      } catch (err) {
        setRunTraces(prev => ({ ...prev, [r.run_id]: { text: r.error || r.label || err?.message || '—', error: true } }));
      }
    };

    const saveSpec = ev => {
      ev.preventDefault();
      if (!specForm.title.trim()) return undefined;
      return runAction(async () => {
        const res = await onUpdate(task.task_id, {
          title: specForm.title.trim(),
          notes: specForm.notes.trim() || null,
          next_step: specForm.next_step.trim() || null,
        });
        if (res && res.ok === false) return res;
        setEditingSpec(false);
        return res;
      });
    };

    const saveProgressReply = () => {
      const msg = replyText.trim();
      if (!msg) return undefined;
      const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const nextNote = mdAppendProgressNote(task.progress_note, msg, stamp, 7800);
      return runAction(async () => {
        const res = await onUpdate(task.task_id, { progress_note: nextNote });
        if (res && res.ok === false) return res;
        setReplyText('');
        return res;
      });
    };

    const sendReplyToSession = () => {
      const msg = replyText.trim();
      if (!msg || !task.session_id || !onSendPrompt) return undefined;
      return runAction(async () => {
        const res = await onSendPrompt(task.session_id, msg, 'queue');
        if (res && res.ok === false) return res;
        setReplyText('');
        onNotice?.(zh ? '已发送消息到关联会话。' : 'Sent message to linked session.');
        return res;
      });
    };

    const openAttachPicker = async () => {
      if (attachOpen) { setAttachOpen(false); return; }
      setSessionFormOpen(false); setWfFormOpen(false); setAttachOpen(true);
      try {
        const q = { ...(task.environment_id ? { workspace_id: task.environment_id } : (task.project_id ? { project_id: task.project_id } : {})), limit: 20 };
        const res = await call('session.search', q);
        setAttachList(Array.isArray(res?.sessions) ? res.sessions : []);
      } catch (err) { setLocalErr(err?.message || String(err)); }
    };
    const submitAttachSession = ev => {
      ev.preventDefault();
      if (!attachPick) return undefined;
      return runAction(async () => {
        const picked = attachList.find(s => s.session_id === attachPick);
        const res = await onUpdate(task.task_id, { session_id: attachPick, ...(!task.environment_id && picked?.workspace_id ? { environment_id: picked.workspace_id } : {}) });
        if (res && res.ok === false) return res;
        setAttachPick(''); setAttachOpen(false); return res;
      });
    };

    const launchManagedSession = ev => {
      ev.preventDefault();
      if (!task.environment_id) return undefined;
      return runAction(async () => {
        const res = await call('session.create_managed', {
          environment_id: task.environment_id,
          task_id: task.task_id,
          ...(task.project_id ? { project_id: task.project_id } : {}),
          title: task.title.slice(0, 80),
          ...(sessPrompt.trim() ? { initial_prompt: sessPrompt.trim() } : {}),
        });
        setSessPrompt(''); setSessionFormOpen(false);
        await onRefresh?.();
        onNotice?.(t.whHubSessionCreated ? t.whHubSessionCreated(task.title) : `Session created.`);
        if (res?.session_id && onOpenSession) onOpenSession(res.session_id);
      });
    };

    const launchWorkflow = ev => {
      ev.preventDefault();
      if (!task.environment_id) return undefined;
      return runAction(async () => {
        const res = await call('workflow.start', {
          playbook_id: wfPlaybookId || 'default-general',
          environment_id: task.environment_id,
          task_id: task.task_id,
          ...(task.project_id ? { project_id: task.project_id } : {}),
          goal: `${task.title}${task.notes ? `\n\n${task.notes}` : ''}`.slice(0, 1500),
        });
        const wfid = res?.workflow?.workflow_run_id;
        setWfFormOpen(false);
        await onRefresh?.();
        onNotice?.(t.whHubWorkflowStarted ? t.whHubWorkflowStarted(wfid || '') : `Workflow started.`);
      });
    };

    const noteItems = task.progress_note
      ? String(task.progress_note).split(/\s+·\s+/).map(s => s.trim()).filter(Boolean)
      : [];

    return h('div', { className: 'as-mc-detail-grid', 'data-testid': 'multica-task-detail', 'data-task-id': task.task_id },
      // Center Main Column (Spec + Sub-actions + Unified Activity Stream)
      h('div', { className: 'as-mc-detail-main' },
        h('div', { className: 'as-mc-breadcrumb' },
          h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: onBack, 'data-testid': 'mc-detail-back' }, `← ${t.whHubBack ?? 'Back'}`),
          h('span', { className: 'as-muted' }, proj ? proj.name : (t.whHubUnassigned ?? 'No project')),
          h('span', { className: 'as-muted' }, '›'),
          h('code', { className: 'as-mono as-muted' }, mdShortKey(task.task_id)),
          h('span', { className: 'as-grow' }),
          task.session_id && onOpenSession ? h(Button, { label: `${t.whHubOpenSession ?? 'Open session'} ↗`, small: true, variant: 'primary', onClick: () => onOpenSession(task.session_id), testId: 'mc-detail-open-session' }) : null,
          !confirmDel
            ? h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-danger-ghost', disabled: isBusy, onClick: () => setConfirmDel(true), 'data-testid': 'mc-detail-remove' }, t.remove ?? 'Remove')
            : h(React.Fragment, null,
                h(Button, { label: t.confirm ?? 'Confirm', small: true, variant: 'danger', disabled: isBusy, onClick: () => void runAction(() => onRemove(task.task_id)), testId: 'mc-detail-remove-confirm' }),
                h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmDel(false) }))),

        localErr ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert' }, localErr) : null,

        // Title & Spec block
        editingSpec ? h('form', { className: 'as-card', onSubmit: saveSpec, 'data-testid': 'mc-spec-form' },
          h('input', { className: 'as-input', value: specForm.title, onChange: e => setSpecForm(p => ({ ...p, title: e.target.value })), 'data-testid': 'mc-spec-title' }),
          h('textarea', { className: 'as-input', rows: 4, value: specForm.notes, placeholder: t.whHubTaskNotesPlaceholder, onChange: e => setSpecForm(p => ({ ...p, notes: e.target.value })), 'data-testid': 'mc-spec-notes' }),
          h('input', { className: 'as-input', value: specForm.next_step, placeholder: zh ? '下一步计划…' : 'Next step…', onChange: e => setSpecForm(p => ({ ...p, next_step: e.target.value })), 'data-testid': 'mc-spec-next' }),
          h('div', { className: 'as-actions' },
            h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: isBusy || !specForm.title.trim(), testId: 'mc-spec-save' }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setEditingSpec(false) })))
          : h('div', { className: 'as-mc-spec-box' },
              h('div', { className: 'as-row' },
                h('h2', { className: 'as-mc-detail-title as-grow', 'data-testid': 'mc-detail-title' }, task.title),
                h(Button, { label: t.edit ?? 'Edit', small: true, variant: 'ghost', onClick: () => { setSpecForm({ title: task.title || '', notes: task.notes || '', next_step: task.next_step || '' }); setEditingSpec(true); }, testId: 'mc-spec-edit' })),
              task.notes ? h('div', { className: 'as-mc-spec-body' }, task.notes) : null,
              task.next_step ? h('div', { className: 'as-note', style: { fontSize: '12.5px' } }, `${zh ? '→ 下一步：' : '→ Next: '}${task.next_step}`) : null),

        // Sub-actions: New bound session / Attach existing session / Start Playbook workflow
        h('div', { className: 'as-mc-subactions' },
          h(Button, { label: t.whHubNewSession ?? '+ New session', small: true, variant: 'ghost', disabled: isBusy || !wsConnected, title: wsConnected ? '' : t.whHubNoConnectedWs, onClick: () => { setWfFormOpen(false); setAttachOpen(false); setSessionFormOpen(v => !v); }, testId: 'mc-launch-session-toggle' }),
          h(Button, { label: t.whHubAttachSession ?? 'Attach session', small: true, variant: 'ghost', disabled: isBusy, onClick: () => void openAttachPicker(), testId: 'mc-attach-session-toggle' }),
          task.session_id ? h(Button, { label: t.whHubDetachSession ?? 'Unlink', small: true, variant: 'ghost', disabled: isBusy, onClick: () => void runAction(() => onUpdate(task.task_id, { session_id: null })), testId: 'mc-detach-session-btn' }) : null,
          h(Button, { label: t.whHubStartWorkflow ?? '+ Start workflow', small: true, variant: 'ghost', disabled: isBusy || !wsConnected, title: wsConnected ? '' : t.whHubNoConnectedWs, onClick: () => { setSessionFormOpen(false); setAttachOpen(false); setWfFormOpen(v => !v); }, testId: 'mc-launch-wf-toggle' }),
          !wsConnected ? h('span', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.whHubNoConnectedWs) : null),

        attachOpen ? h('form', { className: 'as-card', onSubmit: submitAttachSession, 'data-testid': 'mc-attach-session-form' },
          h('div', { className: 'as-row' },
            h('select', { className: 'as-input as-grow', value: attachPick, onChange: e => setAttachPick(e.target.value), 'data-testid': 'mc-attach-session-select' },
              h('option', { value: '' }, attachList.length === 0 ? (t.whHubAttachEmpty ?? 'No sessions found.') : (t.whHubAttachPlaceholder ?? 'Pick a session…')),
              ...attachList.map(s => h('option', { key: s.session_id, value: s.session_id }, `${s.title || s.session_id}${s.workspace_name ? ` · ${s.workspace_name}` : ''}`))),
            h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: isBusy || !attachPick, testId: 'mc-attach-session-submit' }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setAttachOpen(false) }))) : null,

        sessionFormOpen ? h('form', { className: 'as-card', onSubmit: launchManagedSession, 'data-testid': 'mc-launch-session-form' },
          h('div', { className: 'as-muted' }, `${zh ? '将在工作区新建并绑定会话：' : 'Create & bind session in workspace: '}${ws?.name || task.environment_id}`),
          h('textarea', { className: 'as-input', rows: 2, value: sessPrompt, placeholder: zh ? '首条指令（可选，留空直接打开空会话）…' : 'Initial prompt (optional)…', onChange: e => setSessPrompt(e.target.value), 'data-testid': 'mc-session-prompt' }),
          h('div', { className: 'as-actions' },
            h(Button, { label: t.whHubNewSession ?? '+ New session', small: true, variant: 'primary', submit: true, disabled: isBusy, testId: 'mc-session-submit' }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setSessionFormOpen(false) }))) : null,

        wfFormOpen ? h('form', { className: 'as-card', onSubmit: launchWorkflow, 'data-testid': 'mc-launch-wf-form' },
          h('div', { className: 'as-row' },
            h('select', { className: 'as-input as-grow', value: wfPlaybookId, onChange: e => setWfPlaybookId(e.target.value), 'data-testid': 'mc-wf-playbook-select' },
              ...(playbooks.length > 0 ? playbooks : [{ playbook_id: 'default-general', name: 'Default General' }]).map(pb => h('option', { key: pb.playbook_id, value: pb.playbook_id }, pb.name || pb.playbook_id))),
            h(Button, { label: t.whHubStartWorkflow ?? '+ Start workflow', small: true, variant: 'primary', submit: true, disabled: isBusy, testId: 'mc-wf-submit' }),
            h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setWfFormOpen(false) }))) : null,

        h(MulticaTaskAutonomy, { task, workspaces, zh, eventTick, onRefresh, onNotice, onOpenSession }),

        // Activity Stream (Multica 动态)
        h('div', { className: 'as-mc-activity' },
          h('div', { className: 'as-row', style: { borderBottom: '1px solid var(--as-soft)', paddingBottom: '8px' } },
            h('strong', null, t.whHubActivityTitle ?? 'Activity'),
            h('div', { className: 'as-seg' },
              h(Button, { label: t.whHubActAll ?? 'All', small: true, pressed: actFilter === 'all', onClick: () => setActFilter('all'), testId: 'mc-act-all' }),
              h(Button, { label: `${t.whHubActNotes ?? 'Notes'} (${noteItems.length})`, small: true, pressed: actFilter === 'notes', onClick: () => setActFilter('notes'), testId: 'mc-act-notes' }),
              h(Button, { label: `${t.whHubActRuns ?? 'Execution'} (${linkedRuns.length + wfStages.length})`, small: true, pressed: actFilter === 'runs', onClick: () => setActFilter('runs'), testId: 'mc-act-runs' }))),

          // Creation event
          actFilter === 'all' ? h('div', { className: 'as-mc-event-line' },
            h('span', { className: 'as-dot' }),
            h('span', null, `${task.created_by === 'assistant_action' ? (zh ? '个人助手' : 'Assistant') : (zh ? '你' : 'You')} · ${t.whHubCreatedMeta ? t.whHubCreatedMeta(mdFmtShortDate(task.created_at)) : mdFmtShortDate(task.created_at)}`)) : null,

          // Workflow stages
          actFilter !== 'notes' && wfStages.length > 0 ? h('div', { className: 'as-mc-wf-strip', 'data-testid': 'mc-wf-stages' },
            ...wfStages.map(st => h('div', { key: st.stage_id, className: 'as-mc-run-card', 'data-tone': st.status === 'failed' ? 'bad' : (st.status === 'completed' ? 'ok' : 'warn') },
              h('div', { className: 'as-row' },
                h('strong', { className: 'as-mono' }, st.stage_id),
                h('span', { className: 'as-chip' }, st.kind),
                h(Badge, { state: st.status, label: st.status }),
                st.verdict ? h('span', { className: 'as-chip', 'data-tone': st.verdict === 'pass' ? 'ok' : 'bad' }, `:ro ${st.verdict}`) : null),
              st.output_summary ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, st.output_summary) : null))) : null,

          // Progress notes
          actFilter !== 'runs' ? noteItems.map((note, idx) => h('div', { key: `n-${idx}`, className: 'as-mc-note-card', 'data-testid': 'mc-note-item' }, note)) : null,

          // Inline Agent Run execution cards
          actFilter !== 'notes' ? linkedRuns.map(r => {
            const expanded = expandedRunId === r.run_id;
            const dur = mdFmtDuration(r.started_at || r.created_at, r.finished_at || r.updated_at);
            const cost = mdFmtCost(mdRunCost(r));
            const subtitle = r.label || r.error || r.summary || '';
            return h('div', { key: r.run_id, className: 'as-mc-run-card', 'data-tone': mdRunTone(r.state), 'data-testid': 'mc-run-card' },
              h('div', { className: 'as-row' },
                h('strong', null, r.backend || 'agent'),
                h(Badge, { state: r.state, label: r.state }),
                dur ? h('span', { className: 'as-muted as-mono' }, dur) : null,
                cost ? h('span', { className: 'as-chip as-mono' }, cost) : null,
                h('span', { className: 'as-grow' }),
                h('button', { type: 'button', className: 'as-linkbtn', style: { fontSize: '12px' }, onClick: () => toggleRunTrace(r), 'data-testid': `mc-run-trace-${r.run_id}` },
                  expanded ? (t.whHubCollapseTrace ?? 'Hide trace') : `${t.whHubExpandTrace ?? 'Inspect trace'} ›`),
                r.session_id && onOpenSession ? h(Button, { label: '↗', small: true, variant: 'ghost', onClick: () => onOpenSession(r.session_id) }) : null,
                ['failed', 'interrupted', 'cancelled'].includes(r.state) ? h(Button, {
                  label: `↻ ${t.whHubRetryRun ?? 'Retry'}`, small: true, variant: 'ghost', disabled: isBusy,
                  onClick: () => runAction(async () => { await call('agent.retry', { run_id: r.run_id }); await onRefresh?.(); }),
                  testId: `mc-run-retry-${r.run_id}`,
                }) : null),
              subtitle ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, subtitle) : null,
              expanded ? h('pre', { className: 'as-mc-trace-pre', 'data-testid': `mc-run-trace-body-${r.run_id}` }, runTraces[r.run_id]?.text || (t.loading ?? 'Loading…')) : null);
          }) : null,

          // Reply / Note box
          h('div', { className: 'as-mc-reply-box' },
            h('textarea', {
              className: 'as-input', rows: 2, value: replyText, placeholder: t.whHubReplyPlaceholder,
              'data-testid': 'mc-reply-input', onChange: e => setReplyText(e.target.value),
            }),
            h('div', { className: 'as-actions' },
              h(Button, { label: t.whHubReplySaveNote ?? 'Save note', small: true, variant: 'primary', disabled: isBusy || !replyText.trim(), onClick: saveProgressReply, testId: 'mc-reply-save' }),
              task.session_id && onSendPrompt ? h(Button, { label: t.whHubReplySendSession ?? 'Send to session', small: true, variant: 'ghost', disabled: isBusy || !replyText.trim(), onClick: sendReplyToSession, testId: 'mc-reply-send' }) : null)))),

      // Right Properties, Artifacts & Execution Logs Column (Multica 右侧属性栏)
      h('aside', { className: 'as-mc-rail', 'data-testid': 'multica-task-rail' },
        h('div', { className: 'as-mc-rail-sec' },
          h('div', { className: 'as-mc-rail-head' }, t.whHubPropsTitle ?? 'Properties'),
          h('label', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropStatus ?? 'Status'),
            h('span', { className: 'as-mc-prop-dotwrap' },
              h('span', { className: 'as-dot', 'data-tone': task.status === 'waiting_human' || task.status === 'blocked' ? 'warn' : (task.status === 'in_progress' ? 'accent' : (task.status === 'done' ? 'ok' : undefined)) }),
              h('select', { className: 'as-input as-mc-prop-val', value: task.status, disabled: isBusy, 'data-testid': 'mc-prop-status', onChange: e => runAction(() => onUpdate(task.task_id, { status: e.target.value })) },
                ...MD_STATUSES.map(s => h('option', { key: s, value: s, disabled: !mdStatusAllowed(task.status, s) }, statusLabel(s)))))),
          h('label', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropPriority ?? 'Priority'),
            h('select', { className: 'as-input as-mc-prop-val', value: task.priority, disabled: isBusy, 'data-testid': 'mc-prop-priority', onChange: e => runAction(() => onUpdate(task.task_id, { priority: e.target.value })) },
              ...MD_PRIORITIES.map(p => h('option', { key: p, value: p }, prioLabel(p))))),
          h('label', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropProject ?? 'Project'),
            h('select', { className: 'as-input as-mc-prop-val', value: task.project_id || '', disabled: isBusy, 'data-testid': 'mc-prop-project', onChange: e => runAction(() => onUpdate(task.task_id, { project_id: e.target.value || null })) },
              h('option', { value: '' }, t.whHubUnassigned ?? 'No project'),
              ...projects.filter(p => p.state !== 'archived').map(p => h('option', { key: p.project_id, value: p.project_id }, p.name)))),
          h('label', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropWorkspace ?? 'Workspace'),
            h('select', { className: 'as-input as-mc-prop-val', value: task.environment_id || '', disabled: isBusy, 'data-testid': 'mc-prop-workspace', onChange: e => runAction(() => onUpdate(task.task_id, { environment_id: e.target.value || null })) },
              h('option', { value: '' }, '—'),
              ...readyWs.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, w.name)))),
          h('div', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropWorkflow ?? 'Workflow'),
            h('span', { className: 'as-mc-prop-static as-mono' }, linkedWf ? `${linkedWf.playbook_id} (${linkedWf.status})` : '—')),
          h('label', { className: 'as-mc-prop-row' },
            h('span', { className: 'as-mc-prop-key' }, t.whHubPropDue ?? 'Due date'),
            h('input', {
              type: 'date', className: `as-input as-mc-prop-val${mdIsOverdue(task.due_at, task.status) ? ' is-overdue' : ''}`,
              value: mdDateInputVal(task.due_at), disabled: isBusy, 'data-testid': 'mc-prop-due',
              onChange: e => runAction(() => onUpdate(task.task_id, { due_at: e.target.value || null })),
            }))),

        h('div', { className: 'as-mc-rail-sec' },
          h('div', { className: 'as-mc-rail-head' }, t.whHubArtifactsTitle ?? 'Artifacts'),
          artifacts.length === 0 && !task.live_pr_state && !ws?.dsh_workspace_id
            ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.whHubArtifactsEmpty)
            : h('div', { className: 'as-mc-rail-list' },
                ws?.dsh_workspace_id && onOpenWorkspace ? h('button', { type: 'button', className: 'as-mc-artifact-row', onClick: () => onOpenWorkspace(ws.dsh_workspace_id) }, h('span', { className: 'as-dot', 'data-tone': wsConnected ? 'ok' : undefined }), h('span', null, ws.name)) : null,
                task.live_pr_state ? h('div', { className: 'as-mc-artifact-row' }, h('span', { className: 'as-muted' }, 'PR'), h('span', null, `${task.live_pr_state}${task.live_pr_ci ? ` · ${task.live_pr_ci}` : ''}`)) : null,
                ...artifacts.map(a => h('div', { key: a.id },
                  h('button', {
                    type: 'button', className: 'as-mc-artifact-row', title: a.text,
                    'data-testid': `mc-artifact-${a.id}`,
                    onClick: () => setExpandedArtifactId(cur => (cur === a.id ? null : a.id)),
                  }, h('span', { className: 'as-mono as-grow' }, a.label), h('span', { className: 'as-muted' }, expandedArtifactId === a.id ? '▾' : '›')),
                  expandedArtifactId === a.id ? h('pre', { className: 'as-mc-trace-pre', style: { marginTop: '4px' } }, a.text) : null)))),

        h('div', { className: 'as-mc-rail-sec', 'data-testid': 'mc-exec-logs' },
          h('div', { className: 'as-mc-rail-head' },
            h('span', null, `${t.whHubExecLogsTitle ?? 'Execution logs'} ${linkedRuns.length}`),
            totalCostUsd > 0 ? h('span', { className: 'as-mono', 'data-testid': 'mc-exec-total-cost' }, mdFmtCost(totalCostUsd)) : null),
          linkedRuns.length === 0
            ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.whHubExecLogsEmpty)
            : h('div', { className: 'as-mc-rail-list' },
                ...linkedRuns.slice(0, 12).map(r => {
                  const rCost = mdRunCost(r);
                  return h('button', {
                    key: r.run_id, type: 'button', className: 'as-mc-log-row',
                    onClick: () => { setActFilter('runs'); void toggleRunTrace(r); },
                  },
                    h('span', { className: 'as-dot', 'data-tone': mdRunTone(r.state) }),
                    h('span', { className: 'as-mc-log-text' }, mdRunLabel(r)),
                    rCost > 0 ? h('span', { className: 'as-mono as-muted' }, mdFmtCost(rCost)) : null);
                })))));
  };
}
