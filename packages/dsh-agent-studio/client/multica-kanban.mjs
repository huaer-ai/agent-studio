// Multica-style 4-Column Kanban Task Board with HTML5 Drag-and-Drop, Quick Move & Inline Column Create (Wave H3).
// Inlined into /agent-studio-assets/hosts-tab.mjs via multica-work-hub.mjs; top-level identifiers use `mk` / `MK_` prefix.

const MK_COLUMNS = Object.freeze([
  { id: 'todo', targetStatus: 'todo', statuses: ['todo'], tone: undefined, titleKey: 'whBoardColTodo', fallback: 'To-do' },
  { id: 'in_progress', targetStatus: 'in_progress', statuses: ['in_progress'], tone: 'accent', titleKey: 'whBoardColProgress', fallback: 'In progress' },
  { id: 'needs_you', targetStatus: 'waiting_human', statuses: ['waiting_human', 'blocked'], tone: 'warn', titleKey: 'whBoardColNeedsYou', fallback: 'Needs you' },
  { id: 'done', targetStatus: 'done', statuses: ['done'], tone: 'ok', titleKey: 'whBoardColDone', fallback: 'Done' },
]);

function mkShortKey(id) {
  const raw = String(id ?? '').replace(/^task[_-]?/i, '');
  return `T-${raw.slice(0, 6).toUpperCase() || 'NEW'}`;
}

function mkShortDue(iso) {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  return m ? `${m[2]}/${m[3]}` : String(iso).slice(0, 10);
}

function mkIsOverdue(iso, status) {
  if (!iso || status === 'done' || status === 'cancelled') return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts < Date.now() - 86_400_000;
}

const MK_DONE_CAP = 12;
const MK_BACKENDS = Object.freeze([
  { id: 'codex', label: 'Codex' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'agy', label: 'Antigravity' },
]);

export function createMulticaKanban({ React, call = null }) {
  const h = React.createElement;
  const { useState, useEffect = () => {} } = React;

  return function MulticaKanban({
    t, tasks = [], workspaces = [], showProject = true, projName, busy = false, zh = false, search = '',
    onSelectTask, onMoveTask, onQuickCreate, onQuickDispatch, onOpenSession,
  }) {
    const [dragTaskId, setDragTaskId] = useState(null);
    const [dragOverCol, setDragOverCol] = useState(null);
    const [addingCol, setAddingCol] = useState(null);
    const [draftTitle, setDraftTitle] = useState('');
    const [pendingMoves, setPendingMoves] = useState({});
    const [showAllDone, setShowAllDone] = useState(false);
    const [dispatchTaskId, setDispatchTaskId] = useState(null);
    const [dispatchWsId, setDispatchWsId] = useState('');
    const [dispatchBackend, setDispatchBackend] = useState('codex');
    const [backendOpts, setBackendOpts] = useState(MK_BACKENDS);
    const connectedWs = workspaces.filter(w => w && w.state === 'ready' && w.connection?.state === 'connected');

    useEffect(() => {
      if (typeof call !== 'function') return undefined;
      let gone = false;
      void call('harness.list', {}).then(res => {
        if (gone) return;
        const extra = (Array.isArray(res?.harnesses) ? res.harnesses : [])
          .filter(x => x?.id)
          .map(x => ({ id: x.id.startsWith('harness:') ? x.id : `harness:${x.id}`, label: x.name || x.id }));
        if (extra.length > 0) setBackendOpts([...MK_BACKENDS, ...extra]);
      }).catch(err => { console.debug?.('harness.list unavailable:', err?.message ?? err); });
      return () => { gone = true; };
    }, []);

    useEffect(() => { setPendingMoves({}); }, [tasks]);

    const effectiveTasks = tasks.map(x => (x && pendingMoves[x.task_id] ? { ...x, status: pendingMoves[x.task_id] } : x));

    const moveCard = async (taskId, targetStatus) => {
      if (!taskId || !onMoveTask) return;
      setPendingMoves(prev => ({ ...prev, [taskId]: targetStatus }));
      try {
        const res = await onMoveTask(taskId, targetStatus);
        if (res && res.ok === false) {
          setPendingMoves(prev => { const n = { ...prev }; delete n[taskId]; return n; });
        }
      } catch (err) {
        void err;
        setPendingMoves(prev => { const n = { ...prev }; delete n[taskId]; return n; });
      }
    };

    const submitQuick = async (ev, col) => {
      ev.preventDefault();
      const title = draftTitle.trim();
      if (!title || busy || !onQuickCreate) return;
      const res = await onQuickCreate(col.targetStatus, title);
      if (!res || res.ok !== false) {
        setDraftTitle('');
        setAddingCol(null);
      }
    };

    const handleDrop = (ev, col) => {
      ev.preventDefault();
      const tid = ev.dataTransfer?.getData?.('text/plain') || dragTaskId;
      setDragOverCol(null);
      setDragTaskId(null);
      if (!tid || busy || !onMoveTask) return;
      const item = effectiveTasks.find(x => x.task_id === tid);
      if (!item || col.statuses.includes(item.status)) return;
      // Q21 TaskStatus: done tasks can only reopen to todo or in_progress (never waiting_human).
      if (item.status === 'done' && col.targetStatus === 'waiting_human') return;
      void moveCard(tid, col.targetStatus);
    };

    return h('div', { className: 'as-kb-board', 'data-testid': 'mc-kanban-board' },
      ...MK_COLUMNS.map((col, colIdx) => {
        let colTasks = effectiveTasks.filter(x => x && col.statuses.includes(x.status));
        if (col.id === 'done') {
          colTasks = [...colTasks].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        }
        const totalInCol = colTasks.length;
        const visibleTasks = col.id === 'done' && !showAllDone && colTasks.length > MK_DONE_CAP
          ? colTasks.slice(0, MK_DONE_CAP)
          : colTasks;
        const isOver = dragOverCol === col.id;
        return h('section', {
          key: col.id, className: 'as-kb-col', 'data-col': col.id,
          'data-drag-over': isOver ? 'true' : undefined,
          'data-testid': `kb-col-${col.id}`,
          onDragOver: ev => { ev.preventDefault(); if (dragOverCol !== col.id) setDragOverCol(col.id); },
          onDragLeave: ev => { if (!ev.currentTarget?.contains?.(ev.relatedTarget)) setDragOverCol(cur => (cur === col.id ? null : cur)); },
          onDrop: ev => handleDrop(ev, col),
        },
          h('header', { className: 'as-kb-col-head' },
            h('span', { className: 'as-dot', 'data-tone': col.tone }),
            h('span', { className: 'as-kb-col-title' }, t[col.titleKey] ?? col.fallback),
            h('span', { className: 'as-kb-col-count' }, String(totalInCol)),
            h('span', { className: 'as-grow' }),
            onQuickCreate ? h('button', {
              type: 'button', className: 'as-ms-plus-btn',
              title: t.whBoardQuickAdd ?? 'Add task',
              'aria-label': `${t.whBoardQuickAdd ?? 'Add task'} · ${t[col.titleKey] ?? col.fallback}`,
              'data-testid': `kb-add-${col.id}`,
              onClick: () => { setAddingCol(cur => (cur === col.id ? null : col.id)); setDraftTitle(''); },
            }, addingCol === col.id ? '×' : '+') : null),

          addingCol === col.id ? h('form', {
            className: 'as-kb-quick-form', 'data-testid': `kb-quick-form-${col.id}`,
            onSubmit: ev => void submitQuick(ev, col),
            onKeyDown: ev => { if (ev.key === 'Escape') { ev.stopPropagation(); setAddingCol(null); } },
          },
            h('input', {
              className: 'as-input', value: draftTitle, autoFocus: true,
              placeholder: t.whBoardQuickPlaceholder ?? 'Task title (Enter)…',
              'data-testid': `kb-quick-input-${col.id}`,
              onChange: e => setDraftTitle(e.target.value),
            }),
            h('div', { className: 'as-actions' },
              h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy || !draftTitle.trim(), 'data-testid': `kb-quick-submit-${col.id}` }, t.save ?? 'Save'),
              h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setAddingCol(null) }, t.cancel ?? 'Cancel'))) : null,

          h('div', { className: 'as-kb-col-body' },
            visibleTasks.length === 0
              ? h('div', { className: 'as-kb-empty' }, search ? (zh ? '无匹配任务' : 'No matches') : (t.whBoardEmptyCol ?? 'No tasks'))
              : visibleTasks.map(task => {
                  // Q21 TaskStatus: done cannot transition to waiting_human, so stepping back reopens to in_progress.
                  const prevCol = col.id === 'done' ? MK_COLUMNS[1] : (colIdx > 0 ? MK_COLUMNS[colIdx - 1] : null);
                  const nextCol = colIdx < MK_COLUMNS.length - 1 ? MK_COLUMNS[colIdx + 1] : null;
                  const sub = task.progress_note || task.next_step || '';
                  const due = mkShortDue(task.due_at);
                  const overdue = mkIsOverdue(task.due_at, task.status);
                  const prTone = task.live_pr_ci === 'failed' || task.live_pr_ci === 'failing' ? 'bad' : (task.live_pr_ci === 'passed' || task.live_pr_ci === 'passing' || task.live_pr_state === 'merged' ? 'ok' : undefined);
                  const wfTone = task.live_workflow_status === 'failed' ? 'bad' : (task.live_workflow_status === 'running' || task.live_workflow_status === 'sleeping_awaiting_human' ? 'warn' : (task.live_workflow_status === 'completed' ? 'ok' : undefined));
                  const hasTags = Boolean((showProject && task.project_id && projName) || task.workspace_name || task.assignee_label || task.subtask_total > 0 || task.comment_count > 0 || due || task.session_id);
                  const canQuickDispatch = Boolean(onQuickDispatch && connectedWs.length > 0 && task.status !== 'done' && task.status !== 'cancelled' && task.live_run_state !== 'running');
                  return h('article', {
                    key: task.task_id, className: `as-kb-card${col.id === 'done' ? ' is-done' : ''}`,
                    draggable: !busy, tabIndex: 0, role: 'button',
                    'data-testid': `kb-card-${task.task_id}`,
                    'data-dragging': dragTaskId === task.task_id ? 'true' : undefined,
                    onClick: () => onSelectTask?.(task.task_id),
                    onKeyDown: ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelectTask?.(task.task_id); } },
                    onDragStart: ev => {
                      setDragTaskId(task.task_id);
                      if (ev.dataTransfer) {
                        ev.dataTransfer.setData?.('text/plain', task.task_id);
                        ev.dataTransfer.effectAllowed = 'move';
                      }
                    },
                    onDragEnd: () => { setDragTaskId(null); setDragOverCol(null); },
                  },
                    h('div', { className: 'as-kb-card-top' },
                      h('code', { className: 'as-mono as-muted', style: { fontSize: '11px' } }, mkShortKey(task.task_id)),
                      task.priority === 'high' ? h('span', { className: 'as-kb-pill', 'data-tone': 'warn' }, zh ? '高优' : 'High') : null,
                      task.status === 'blocked' ? h('span', { className: 'as-kb-pill', 'data-tone': 'bad' }, zh ? '阻塞' : 'Blocked') : null,
                      task.live_run_state === 'running' ? h('span', { className: 'as-kb-pill', 'data-tone': 'warn' }, zh ? '运行中' : 'Live') : null,
                      task.live_pending_approval ? h('span', { className: 'as-kb-pill', 'data-tone': 'bad' }, zh ? '待审批' : 'Approval') : null,
                      task.live_pr_state ? h('span', { className: 'as-kb-pill', 'data-tone': prTone, 'data-testid': `kb-pr-${task.task_id}` }, `PR${task.live_pr_ci ? ` · ${task.live_pr_ci}` : ` · ${task.live_pr_state}`}`) : null,
                      task.live_workflow_status ? h('span', { className: 'as-kb-pill', 'data-tone': wfTone, 'data-testid': `kb-wf-${task.task_id}` }, `WF · ${task.live_workflow_status === 'sleeping_awaiting_human' ? (zh ? '待复核' : 'gate') : task.live_workflow_status}`) : null),
                    h('div', { className: 'as-kb-card-title' }, task.title),
                    sub ? h('div', { className: 'as-kb-card-sub' }, sub) : null,
                    h('div', { className: `as-kb-card-foot${hasTags ? '' : ' is-empty'}` },
                      h('div', { className: 'as-kb-card-tags' },
                        showProject && task.project_id && projName ? h('span', { className: 'as-kb-tag' }, projName(task.project_id)) : null,
                        task.assignee_label ? h('span', { className: 'as-kb-tag', 'data-testid': `kb-assignee-${task.task_id}` }, task.assignee_label) : null,
                        task.subtask_total > 0 ? h('span', { className: 'as-kb-tag as-mono', 'data-testid': `kb-sub-${task.task_id}` }, `${task.subtask_done || 0}/${task.subtask_total}`) : null,
                        task.comment_count > 0 ? h('span', { className: 'as-kb-tag as-mono' }, `${task.comment_count} cmt`) : null,
                        task.workspace_name ? h('span', { className: 'as-kb-tag' }, task.workspace_name) : null,
                        task.session_id ? (onOpenSession
                          ? h('button', {
                              type: 'button', className: 'as-kb-tag is-link', 'data-testid': `kb-sess-${task.task_id}`,
                              title: t.whHubOpenSession ?? 'Open session',
                              onClick: ev => { ev.stopPropagation(); onOpenSession(task.session_id); },
                              onKeyDown: ev => ev.stopPropagation(),
                            }, zh ? '会话 ↗' : 'Session ↗')
                          : h('span', { className: 'as-kb-tag', 'data-testid': `kb-sess-${task.task_id}` }, zh ? '已绑会话' : 'Session')) : null,
                        due ? h('span', { className: `as-kb-tag as-mono${overdue ? ' is-overdue' : ''}` }, due) : null),
                      h('div', { className: 'as-kb-card-move', onClick: ev => ev.stopPropagation(), onKeyDown: ev => ev.stopPropagation() },
                        canQuickDispatch ? h('button', {
                          type: 'button', className: 'as-kb-move-btn', disabled: busy,
                          title: zh ? '一键指派 Agent 执行' : 'Quick-dispatch Agent',
                          'aria-label': `${zh ? '指派 Agent' : 'Dispatch'} ${task.title}`,
                          'data-testid': `kb-dispatch-btn-${task.task_id}`,
                          onClick: () => {
                            if (dispatchTaskId === task.task_id) { setDispatchTaskId(null); return; }
                            const prefWs = connectedWs.some(w => w.workspace_id === task.environment_id) ? task.environment_id : connectedWs[0].workspace_id;
                            setDispatchWsId(prefWs); setDispatchTaskId(task.task_id);
                          },
                        }, '▶') : null,
                        prevCol ? h('button', {
                          type: 'button', className: 'as-kb-move-btn', disabled: busy,
                          title: `${t.whBoardMovePrev ?? 'Move back'} · ${t[prevCol.titleKey] ?? prevCol.fallback}`,
                          'aria-label': `${t.whBoardMovePrev ?? 'Move back'} ${task.title}`,
                          'data-testid': `kb-move-prev-${task.task_id}`,
                          onClick: () => void moveCard(task.task_id, prevCol.targetStatus),
                        }, '←') : null,
                        nextCol ? h('button', {
                          type: 'button', className: 'as-kb-move-btn', disabled: busy,
                          title: `${t.whBoardMoveNext ?? 'Advance'} · ${t[nextCol.titleKey] ?? nextCol.fallback}`,
                          'aria-label': `${t.whBoardMoveNext ?? 'Advance'} ${task.title}`,
                          'data-testid': `kb-move-next-${task.task_id}`,
                          onClick: () => void moveCard(task.task_id, nextCol.targetStatus),
                        }, '→') : null)),
                    dispatchTaskId === task.task_id ? h('form', {
                      className: 'as-kb-qdisp', 'data-testid': `kb-dispatch-form-${task.task_id}`,
                      onClick: ev => ev.stopPropagation(), onKeyDown: ev => { ev.stopPropagation(); if (ev.key === 'Escape') setDispatchTaskId(null); },
                      onSubmit: async ev => {
                        ev.preventDefault();
                        const wsTarget = connectedWs.some(w => w.workspace_id === dispatchWsId) ? dispatchWsId : connectedWs[0]?.workspace_id;
                        if (!wsTarget || busy) return;
                        setDispatchTaskId(null);
                        await onQuickDispatch(task.task_id, { workspace_id: wsTarget, backend: dispatchBackend });
                      },
                    },
                      h('select', { className: 'as-input', style: { fontSize: '11.5px', padding: '3px 6px' }, value: dispatchWsId, onChange: e => setDispatchWsId(e.target.value), 'data-testid': `kb-dispatch-ws-${task.task_id}` },
                        ...connectedWs.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, w.name))),
                      h('div', { className: 'as-row', style: { gap: '4px' } },
                        h('select', { className: 'as-input as-grow', style: { fontSize: '11.5px', padding: '3px 6px' }, value: dispatchBackend, onChange: e => setDispatchBackend(e.target.value), 'data-testid': `kb-dispatch-backend-${task.task_id}` },
                          ...backendOpts.map(b => h('option', { key: b.id, value: b.id }, b.label))),
                        h('button', { type: 'submit', className: 'as-btn as-btn-small as-btn-primary', disabled: busy, 'data-testid': `kb-dispatch-go-${task.task_id}` }, zh ? '派发' : 'Run'),
                        h('button', { type: 'button', className: 'as-btn as-btn-small as-btn-ghost', onClick: () => setDispatchTaskId(null) }, '×'))) : null);
                }),
            col.id === 'done' && !showAllDone && totalInCol > MK_DONE_CAP
              ? h('button', { type: 'button', className: 'as-muse-see-all', 'data-testid': 'kb-done-show-all', onClick: () => setShowAllDone(true) },
                  zh ? `展开全部已完成 (${totalInCol})` : `Show all ${totalInCol} done`) : null));
      }));
  };
}
