// Wave X1-B: Multica-Grade Autonomous Agent Dispatch, Subtasks Checklist & Comments Panel.
// Inlined into hosts-tab.mjs via multica-task-detail.mjs; top-level identifiers use `ma` / `MA_` prefix.

const MA_BACKENDS = Object.freeze([
  { id: 'codex', label: 'Codex' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'agy', label: 'Antigravity' },
]);

export function createMulticaTaskAutonomy({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function MulticaTaskAutonomy({
    task, workspaces = [], zh = true, onRefresh, onNotice, onOpenSession,
  }) {
    const connectedWs = workspaces.filter(w => w && w.state === 'ready' && w.connection?.state === 'connected');
    const [detail, setDetail] = useState(null);
    const [dispatchOpen, setDispatchOpen] = useState(false);
    const [wsPick, setWsPick] = useState(task.environment_id || connectedWs[0]?.workspace_id || '');
    const [backendPick, setBackendPick] = useState('codex');
    const [extraPrompt, setExtraPrompt] = useState('');
    const [autoReviewGate, setAutoReviewGate] = useState(true);
    const [subDraft, setSubDraft] = useState('');
    const [cmtDraft, setCmtDraft] = useState('');
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState('');
    const aliveRef = useRef(true);

    const loadDetail = async () => {
      if (!task?.task_id) return;
      try {
        const res = await call('task.detail.get', { task_id: task.task_id });
        if (!aliveRef.current) return;
        setDetail(res);
        if (res?.assignee?.workspace_id) setWsPick(res.assignee.workspace_id);
        if (res?.assignee?.backend) setBackendPick(res.assignee.backend);
        if (typeof res?.auto_review_gate === 'boolean') setAutoReviewGate(res.auto_review_gate);
      } catch (e) {
        if (aliveRef.current) setErr(e?.message || String(e));
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setWsPick(task.environment_id || connectedWs[0]?.workspace_id || '');
      void loadDetail();
      return () => { aliveRef.current = false; };
    }, [task.task_id, task.status, task.run_id]);

    const run = async fn => {
      if (busy) return;
      setBusy(true); setErr('');
      try {
        await fn();
      } catch (e) {
        if (aliveRef.current) setErr(e?.message || String(e));
      } finally {
        if (aliveRef.current) setBusy(false);
      }
    };

    const submitDispatch = ev => {
      ev.preventDefault();
      if (!wsPick) return;
      void run(async () => {
        const res = await call('task.dispatch', {
          task_id: task.task_id,
          workspace_id: wsPick,
          backend: backendPick,
          ...(extraPrompt.trim() ? { extra_prompt: extraPrompt.trim() } : {}),
          auto_review_gate: autoReviewGate,
        });
        if (!aliveRef.current) return;
        setExtraPrompt('');
        setDispatchOpen(false);
        await loadDetail();
        await onRefresh?.();
        onNotice?.(zh
          ? `已指派 ${res?.assignee?.label || backendPick} 自动执行，完成后将自动转入「待你处理」。`
          : `Dispatched to ${res?.assignee?.label || backendPick}; will auto-move to Needs You on completion.`);
        if (res?.session_id && onOpenSession) onOpenSession(res.session_id);
      });
    };

    const addSubtask = ev => {
      ev.preventDefault();
      if (!subDraft.trim()) return;
      void run(async () => {
        const res = await call('task.subtask.mutate', { task_id: task.task_id, action: 'add', title: subDraft.trim() });
        if (!aliveRef.current) return;
        setSubDraft('');
        setDetail(cur => ({ ...(cur ?? {}), subtasks: res?.subtasks ?? [] }));
      });
    };

    const toggleSubtask = st => void run(async () => {
      const res = await call('task.subtask.mutate', { task_id: task.task_id, action: 'toggle', subtask_id: st.id, done: !st.done });
      if (aliveRef.current) setDetail(cur => ({ ...(cur ?? {}), subtasks: res?.subtasks ?? [] }));
    });

    const removeSubtask = st => void run(async () => {
      const res = await call('task.subtask.mutate', { task_id: task.task_id, action: 'remove', subtask_id: st.id });
      if (aliveRef.current) setDetail(cur => ({ ...(cur ?? {}), subtasks: res?.subtasks ?? [] }));
    });

    const addComment = ev => {
      ev.preventDefault();
      if (!cmtDraft.trim()) return;
      void run(async () => {
        const res = await call('task.comment.add', { task_id: task.task_id, body: cmtDraft.trim() });
        if (!aliveRef.current) return;
        setCmtDraft('');
        setDetail(cur => ({ ...(cur ?? {}), comments: res?.comments ?? [] }));
      });
    };

    const subtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    const comments = Array.isArray(detail?.comments) ? detail.comments : [];
    const doneSub = subtasks.filter(s => s.done).length;
    const assignee = detail?.assignee ?? null;

    return h('div', { className: 'as-ma-wrap', 'data-testid': 'mc-autonomy-panel' },
      err ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert' }, err) : null,

      // Autonomous Agent Dispatch Banner
      h('div', { className: 'as-ma-bar' },
        h('div', { className: 'as-row', style: { gap: '8px', alignItems: 'center' } },
          h('strong', { style: { fontSize: '12.5px' } }, zh ? '⚡ Agent 自治执行' : '⚡ Autonomous Agent'),
          assignee ? h('span', { className: 'as-chip', 'data-tone': 'accent', style: { fontSize: '11px' } }, `${assignee.label}${assignee.workspace_name ? ` · ${assignee.workspace_name}` : ''}`) : null,
          detail?.auto_review_gate !== false ? h('span', { className: 'as-chip', 'data-tone': 'ok', style: { fontSize: '10.5px' } }, zh ? '完结自动转待审' : 'Auto In-Review') : null,
          h('span', { className: 'as-grow' }),
          h(Button, {
            label: dispatchOpen ? (zh ? '收起' : 'Hide') : (zh ? '指派 Agent 自动跑' : 'Assign & Run Agent'),
            small: true, variant: 'primary', disabled: busy || connectedWs.length === 0,
            title: connectedWs.length === 0 ? (zh ? '请先连接至少一个工作区' : 'Connect a workspace first') : '',
            onClick: () => setDispatchOpen(v => !v), testId: 'ma-dispatch-toggle',
          })),

        dispatchOpen ? h('form', { className: 'as-ma-form', onSubmit: submitDispatch, 'data-testid': 'ma-dispatch-form' },
          h('div', { className: 'as-row', style: { gap: '6px' } },
            h('select', { className: 'as-input as-grow', value: wsPick, onChange: e => setWsPick(e.target.value), 'data-testid': 'ma-ws-select' },
              ...connectedWs.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.name}${w.kind === 'sandbox' ? ' [Sandbox]' : ''}`))),
            h('select', { className: 'as-input', style: { width: '140px', flex: 'none' }, value: backendPick, onChange: e => setBackendPick(e.target.value), 'data-testid': 'ma-backend-select' },
              ...MA_BACKENDS.map(b => h('option', { key: b.id, value: b.id }, b.label)))),
          h('textarea', {
            className: 'as-input', rows: 2, value: extraPrompt,
            placeholder: zh ? '补充执行要求（可选，系统会自动附带任务规格、子任务与最近评论）…' : 'Extra instruction (optional; spec, subtasks & comments are included)…',
            onChange: e => setExtraPrompt(e.target.value), 'data-testid': 'ma-extra-prompt',
          }),
          h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
            h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: autoReviewGate, onChange: e => setAutoReviewGate(e.target.checked), 'data-testid': 'ma-auto-review-check' }),
              zh ? '运行结束后自动切入「待你处理」并回写总结评论' : 'Auto-move to Needs You & post summary comment when finished'),
            h(Button, { label: busy ? '…' : (zh ? '立即指派并执行' : 'Dispatch now'), small: true, variant: 'primary', submit: true, disabled: busy || !wsPick, testId: 'ma-dispatch-submit' }))) : null),

      // Subtasks Checklist
      h('div', { className: 'as-ma-section', 'data-testid': 'ma-subtasks-section' },
        h('div', { className: 'as-row', style: { justifyContent: 'space-between' } },
          h('strong', { style: { fontSize: '12.5px' } }, `${zh ? '子任务清单' : 'Subtasks'}${subtasks.length > 0 ? ` (${doneSub}/${subtasks.length})` : ''}`)),
        subtasks.length > 0 ? h('div', { className: 'as-ma-list' },
          ...subtasks.map(st => h('div', { key: st.id, className: 'as-ma-subrow', 'data-testid': `ma-subtask-${st.id}` },
            h('input', { type: 'checkbox', checked: Boolean(st.done), disabled: busy, onChange: () => toggleSubtask(st) }),
            h('span', { className: 'as-grow', style: st.done ? { textDecoration: 'line-through', opacity: 0.65 } : undefined }, st.title),
            h(Button, { label: '×', small: true, variant: 'ghost', danger: true, disabled: busy, onClick: () => removeSubtask(st), testId: `ma-subtask-rm-${st.id}` })))) : null,
        h('form', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' }, onSubmit: addSubtask },
          h('input', {
            className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px' }, value: subDraft,
            placeholder: zh ? '+ 添加子任务拆解项…' : '+ Add a subtask…',
            onChange: e => setSubDraft(e.target.value), 'data-testid': 'ma-subtask-input',
          }),
          h(Button, { label: zh ? '添加' : 'Add', small: true, submit: true, disabled: busy || !subDraft.trim(), testId: 'ma-subtask-add' }))),

      // Task Comments Thread
      h('div', { className: 'as-ma-section', 'data-testid': 'ma-comments-section' },
        h('strong', { style: { fontSize: '12.5px' } }, `${zh ? '协作评论与汇报' : 'Comments & Reports'} (${comments.length})`),
        comments.length > 0 ? h('div', { className: 'as-ma-comments' },
          ...comments.map(c => h('div', { key: c.id, className: 'as-ma-comment', 'data-kind': c.author_kind, 'data-testid': `ma-comment-${c.id}` },
            h('div', { className: 'as-row', style: { justifyContent: 'space-between', fontSize: '11px' } },
              h('strong', null, c.author_label || c.author_kind),
              h('span', { className: 'as-muted' }, String(c.created_at || '').slice(5, 16).replace('T', ' '))),
            h('div', { style: { whiteSpace: 'pre-wrap', fontSize: '12.5px', marginTop: '3px' } }, c.body)))) : null,
        h('form', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' }, onSubmit: addComment },
          h('input', {
            className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px' }, value: cmtDraft,
            placeholder: zh ? '写一条任务评论、评审意见或上下文补充…' : 'Post a task comment or review note…',
            onChange: e => setCmtDraft(e.target.value), 'data-testid': 'ma-comment-input',
          }),
          h(Button, { label: zh ? '发表' : 'Comment', small: true, submit: true, disabled: busy || !cmtDraft.trim(), testId: 'ma-comment-submit' }))));
  };
}
