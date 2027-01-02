// Layer 1 Full Multi-Goal Board section for the Personal Assistant tab (Q14, Q16).
// Inlined into /agent-studio-assets/profiles-tab.mjs via assistant-panel.mjs; top-level identifiers use `ag` / `AG_` prefix.

const AG_OPEN_STATUSES = new Set(['todo', 'in_progress', 'waiting_human', 'blocked']);
const AG_NEEDS_HUMAN = new Set(['waiting_human', 'blocked']);
const AG_CLOSED_STATUSES = new Set(['done', 'cancelled']);
const AG_ALL_STATUSES = ['todo', 'in_progress', 'waiting_human', 'blocked', 'done', 'cancelled'];
const AG_PRIORITIES = ['high', 'normal', 'low'];

const AG_STATUS_ZH = Object.freeze({
  todo: '待办', in_progress: '进行中', waiting_human: '待你处理', blocked: '阻塞', done: '已完成', cancelled: '已取消',
});
const AG_STATUS_EN = Object.freeze({
  todo: 'To-do', in_progress: 'Active', waiting_human: 'Needs you', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled',
});
const AG_PRIO_ZH = Object.freeze({ high: '高优先', normal: '普通', low: '低优先' });
const AG_PRIO_EN = Object.freeze({ high: 'High', normal: 'Normal', low: 'Low' });

function agIsZh(t) {
  return typeof t?.title === 'string' && /[\u4e00-\u9fff]/.test(t.title);
}

function agEmptyForm() {
  return { task_id: null, orig_status: null, title: '', priority: 'normal', status: 'todo', environment_id: '', next_step: '', progress_note: '' };
}

function agStatusAllowed(origStatus, target) {
  if (!origStatus || origStatus === target) return true;
  if (origStatus === 'done') return target === 'todo' || target === 'in_progress';
  if (origStatus === 'cancelled') return target === 'todo';
  return true;
}

function agStatusTone(status) {
  if (status === 'waiting_human' || status === 'blocked') return 'warn';
  if (status === 'in_progress') return 'accent';
  if (status === 'done') return 'ok';
  return undefined;
}

export function agLocalTimeHint(hourUtc, minuteUtc) {
  try {
    const d = new Date(Date.UTC(2026, 0, 1, Number(hourUtc) || 0, Number(minuteUtc) || 0));
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}${tz ? ` ${tz}` : ''}`;
  } catch { return ''; }
}

export function createAssistantGoalsSection({ React, call, Button, Field, TextInput, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState } = React;

  return function AssistantGoalsSection({
    t, run, busy, tasks = [], workspaces = [], loaded = false,
    onRefresh, onNotice, onOpenWorkspace, onOpenSession, onOpenWorkflows,
  }) {
    const [filter, setFilter] = useState('active'); // 'active' | 'needs_human' | 'closed'
    const [formOpen, setFormOpen] = useState(false);
    const [form, setForm] = useState(agEmptyForm);
    const [confirmRemoveId, setConfirmRemoveId] = useState(null);

    const zh = agIsZh(t);
    const tr = (z, e) => (zh ? z : e);
    const statusLabel = s => (zh ? AG_STATUS_ZH[s] : AG_STATUS_EN[s]) || s;
    const prioLabel = p => (zh ? AG_PRIO_ZH[p] : AG_PRIO_EN[p]) || p;

    const activeTasks = tasks.filter(x => AG_OPEN_STATUSES.has(x.status));
    const humanTasks = tasks.filter(x => AG_NEEDS_HUMAN.has(x.status));
    const closedTasks = tasks.filter(x => AG_CLOSED_STATUSES.has(x.status));
    const shown = filter === 'needs_human' ? humanTasks : (filter === 'closed' ? closedTasks : activeTasks);

    const openCreate = () => {
      const wasEditing = Boolean(form.task_id);
      setForm(agEmptyForm());
      setFormOpen(v => (wasEditing ? true : !v));
    };
    const openEdit = task => {
      setForm({
        task_id: task.task_id,
        orig_status: task.status || 'todo',
        title: task.title || '',
        priority: task.priority || 'normal',
        status: task.status || 'todo',
        environment_id: task.environment_id || '',
        next_step: task.next_step || '',
        progress_note: task.progress_note || '',
      });
      setFormOpen(true);
    };

    const saveTask = ev => {
      ev.preventDefault();
      const title = form.title.trim();
      if (!title) return;
      const isEdit = Boolean(form.task_id);
      return run(isEdit ? `task-update:${form.task_id}` : 'task-create', async () => {
        if (isEdit) {
          await call('task.update', {
            task_id: form.task_id,
            title,
            priority: form.priority,
            status: form.status,
            environment_id: form.environment_id || null,
            next_step: form.next_step.trim() || null,
            progress_note: form.progress_note.trim() || null,
          });
          onNotice?.(tr(`已更新目标「${title}」。`, `Updated goal "${title}".`));
        } else {
          await call('task.create', {
            title,
            priority: form.priority,
            status: form.status,
            ...(form.environment_id ? { environment_id: form.environment_id } : {}),
            ...(form.next_step.trim() ? { next_step: form.next_step.trim() } : {}),
            ...(form.progress_note.trim() ? { progress_note: form.progress_note.trim() } : {}),
          });
          onNotice?.(tr(`已添加目标「${title}」。`, `Created goal "${title}".`));
        }
        setForm(agEmptyForm());
        setFormOpen(false);
        await onRefresh?.();
      });
    };

    const setTaskStatus = (task, status) => run(`task-status:${task.task_id}:${status}`, async () => {
      await call('task.update', { task_id: task.task_id, status });
      onNotice?.(status === 'done'
        ? tr(`已完成目标「${task.title}」。`, `Completed "${task.title}".`)
        : tr(`已重新打开目标「${task.title}」。`, `Reopened "${task.title}".`));
      await onRefresh?.();
    });

    const removeTask = task => run(`task-remove:${task.task_id}`, async () => {
      setConfirmRemoveId(null);
      await call('task.remove', { task_id: task.task_id });
      onNotice?.(tr(`已删除目标「${task.title}」。`, `Removed "${task.title}".`));
      await onRefresh?.();
    });

    const readyWorkspaces = (workspaces ?? []).filter(w => w && w.state !== 'removed');

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'as1-goals-section' },
      h(SectionHead, { title: tr('跨工作区目标板', 'Cross-Workspace Goal Board'), count: activeTasks.length },
        h('div', { className: 'as-seg' },
          h(Button, { label: `${tr('进行中', 'Active')} (${activeTasks.length})`, small: true, pressed: filter === 'active', onClick: () => setFilter('active'), testId: 'ag-filter-active' }),
          h(Button, { label: `${tr('待你处理', 'Needs you')} (${humanTasks.length})`, small: true, pressed: filter === 'needs_human', onClick: () => setFilter('needs_human'), testId: 'ag-filter-needs-human' }),
          h(Button, { label: `${tr('已完成', 'Done')} (${closedTasks.length})`, small: true, pressed: filter === 'closed', onClick: () => setFilter('closed'), testId: 'ag-filter-closed' })),
        h(Button, { label: tr('+ 新建目标', '+ Add goal'), small: true, variant: 'primary', disabled: busy !== null, onClick: openCreate, testId: 'ag-task-add' })),

      formOpen ? h('form', {
        className: 'as-card', 'data-testid': 'ag-task-form', onSubmit: saveTask,
        onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); setForm(agEmptyForm()); setFormOpen(false); } },
      },
        h(Field, { label: tr('目标标题', 'Goal title'), wide: true },
          h(TextInput, { value: form.title, onChange: v => setForm(prev => ({ ...prev, title: v })), placeholder: tr('例如：完成登录重构并验证 CI 变绿', 'e.g. Ship auth refactor and verify green CI'), testId: 'ag-form-title' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: tr('优先级', 'Priority') },
            h('select', { className: 'as-input', value: form.priority, 'data-testid': 'ag-form-priority', onChange: e => setForm(prev => ({ ...prev, priority: e.target.value })) },
              ...AG_PRIORITIES.map(p => h('option', { key: p, value: p }, prioLabel(p))))),
          h(Field, { label: tr('状态', 'Status') },
            h('select', { className: 'as-input', value: form.status, 'data-testid': 'ag-form-status', onChange: e => setForm(prev => ({ ...prev, status: e.target.value })) },
              ...AG_ALL_STATUSES.map(s => h('option', { key: s, value: s, disabled: form.task_id ? !agStatusAllowed(form.orig_status, s) : false }, statusLabel(s)))))),
        readyWorkspaces.length > 0 || form.environment_id ? h(Field, { label: tr('关联工作区（可选）', 'Linked workspace (optional)'), wide: true },
          h('select', { className: 'as-input', value: form.environment_id, 'data-testid': 'ag-form-workspace', onChange: e => setForm(prev => ({ ...prev, environment_id: e.target.value })) },
            h('option', { value: '' }, tr('— 不绑定特定工作区 —', '— None —')),
            ...(form.environment_id && !readyWorkspaces.some(w => w.workspace_id === form.environment_id)
              ? [h('option', { key: form.environment_id, value: form.environment_id }, form.environment_id)]
              : []),
            ...readyWorkspaces.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.name} (${w.workspace_id.slice(0, 10)})`)))) : null,
        h(Field, { label: tr('下一步', 'Next step'), wide: true },
          h(TextInput, { value: form.next_step, onChange: v => setForm(prev => ({ ...prev, next_step: v })), placeholder: tr('下一步执行计划…', 'Next concrete step…'), testId: 'ag-form-next-step' })),
        h(Field, { label: tr('进展备注', 'Progress note'), wide: true },
          h(TextInput, { value: form.progress_note, onChange: v => setForm(prev => ({ ...prev, progress_note: v })), placeholder: tr('当前最新进展或阻塞原因…', 'Latest status or blocker…'), testId: 'ag-form-progress' })),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.save ?? tr('保存', 'Save'), small: true, variant: 'primary', submit: true, disabled: busy !== null || !form.title.trim(), testId: 'ag-form-save' }),
          h(Button, { label: t.cancel ?? tr('取消', 'Cancel'), small: true, variant: 'ghost', onClick: () => { setForm(agEmptyForm()); setFormOpen(false); }, testId: 'ag-form-cancel' }))) : null,

      loaded && shown.length === 0 && !formOpen
        ? h(Empty, { text: filter === 'closed' ? tr('暂无已完成目标。', 'No completed goals yet.') : (filter === 'needs_human' ? tr('暂无待你处理或阻塞的目标。', 'No goals currently waiting on you.') : tr('暂无进行中的跨工作区目标。点击右上角「+ 新建目标」，或在 Super Agent 对话中创建。', 'No active goals yet. Click "+ Add goal" or ask Super Agent to track goals across workspaces.')) })
        : null,

      ...shown.map(task => {
        const isClosed = AG_CLOSED_STATUSES.has(task.status);
        const confirming = confirmRemoveId === task.task_id;
        const ciBad = task.live_pr_ci === 'failing' || task.live_pr_ci === 'failed';
        const ciGood = task.live_pr_ci === 'passing' || task.live_pr_ci === 'passed';
        return h('div', { key: task.task_id, className: 'as-card', 'data-testid': 'ag-task-row', 'data-task-id': task.task_id },
          h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px' } },
            h('span', { className: 'as-chip', 'data-tone': agStatusTone(task.status) }, statusLabel(task.status)),
            task.priority === 'high' ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, prioLabel('high')) : null,
            h('strong', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, task.title),
            task.workspace_name ? h('span', { className: 'as-chip as-mono' }, task.host_name ? `${task.host_name}/${task.workspace_name}` : task.workspace_name) : null,
            task.live_pending_approval ? h('span', { className: 'as-chip', 'data-tone': 'bad', 'data-testid': `ag-task-approval-${task.task_id}` }, tr('审批中', 'Approval')) : null,
            task.live_run_state === 'running' ? h('span', { className: 'as-chip', 'data-tone': 'accent' }, tr('运行中', 'Running')) : null,
            task.live_pr_ci ? h('span', { className: 'as-chip', 'data-tone': ciBad ? 'bad' : (ciGood ? 'ok' : undefined) }, `PR CI: ${task.live_pr_ci}`) : null,
            task.live_workflow_status ? h('button', {
              type: 'button', className: 'as-chip as-mono', style: { cursor: onOpenWorkflows ? 'pointer' : 'default' },
              onClick: () => onOpenWorkflows?.(),
            }, `WF: ${task.live_workflow_status}`) : null,
            h('span', { className: 'as-grow' }),
            task.session_id && onOpenSession ? h(Button, { label: tr('打开会话', 'Session'), small: true, variant: 'ghost', onClick: () => onOpenSession(task.session_id), testId: `ag-task-session-${task.task_id}` }) : null,
            !task.session_id && task.dsh_workspace_id && onOpenWorkspace ? h(Button, { label: tr('打开工作区', 'Workspace'), small: true, variant: 'ghost', onClick: () => onOpenWorkspace(task.dsh_workspace_id, task.environment_id), testId: `ag-task-ws-${task.task_id}` }) : null,
            h(Button, { label: t.edit ?? tr('编辑', 'Edit'), small: true, variant: 'ghost', disabled: busy !== null, onClick: () => openEdit(task), testId: `ag-task-edit-${task.task_id}` }),
            isClosed
              ? h(Button, { label: tr('重开', 'Reopen'), small: true, variant: 'ghost', disabled: busy !== null, onClick: () => setTaskStatus(task, task.status === 'cancelled' ? 'todo' : 'in_progress'), testId: `ag-task-reopen-${task.task_id}` })
              : h(Button, { label: tr('✓ 完成', '✓ Done'), small: true, variant: 'primary', disabled: busy !== null, onClick: () => setTaskStatus(task, 'done'), testId: `ag-task-done-${task.task_id}` }),
            !confirming
              ? h(Button, { label: t.remove ?? tr('删除', 'Remove'), small: true, variant: 'danger-ghost', disabled: busy !== null, onClick: () => setConfirmRemoveId(task.task_id), testId: `ag-task-remove-${task.task_id}` })
              : h(React.Fragment, null,
                  h(Button, { label: tr('确认删除', 'Confirm'), small: true, variant: 'danger', disabled: busy !== null, onClick: () => removeTask(task), testId: `ag-task-remove-confirm-${task.task_id}` }),
                  h(Button, { label: t.cancel ?? tr('取消', 'Cancel'), small: true, variant: 'ghost', onClick: () => setConfirmRemoveId(null), testId: `ag-task-remove-abort-${task.task_id}` }))),
          task.progress_note ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, task.progress_note) : null,
          task.next_step ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' } }, `→ ${tr('下一步', 'Next')}: ${task.next_step}`) : null);
      }));
  };
}
