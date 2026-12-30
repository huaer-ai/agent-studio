// Inline Layer 1 Personal Assistant Briefing Strip for the Super Agent dock (Q14, Q16).
// Surfaces cross-workspace multi-goal tasks, real-time triaged events/checkpoints, and 1-click memory draft confirmations
// right inside Super Agent without tab-hopping. Inlined into workspaces-tab.mjs via assets.mjs (`sab` / `SAB_` prefix).

const SAB_STATUS_ZH = Object.freeze({
  todo: '待办', in_progress: '进行中', waiting_human: '待拍板', blocked: '阻塞', done: '已完成', cancelled: '已取消',
});
const SAB_STATUS_EN = Object.freeze({
  todo: 'To-do', in_progress: 'Active', waiting_human: 'Needs you', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled',
});

function sabStatusTone(status) {
  if (status === 'blocked' || status === 'waiting_human') return 'warn';
  if (status === 'in_progress') return 'ok';
  return undefined;
}

function sabPriorityTone(priority) {
  if (priority === 'urgent') return 'bad';
  if (priority === 'action') return 'warn';
  return undefined;
}

export function createSuperAgentBriefing({ React, call, isZh, readTimeoutMs, sendDshPrompt }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function SuperAgentBriefing({ sessionId, eventTick, onOpenSession, onOpenWorkspace, onOpenAssistantTab }) {
    const [data, setData] = useState(null);
    const [tab, setTab] = useState(null); // null | 'tasks' | 'triage' | 'drafts'
    const [newTitle, setNewTitle] = useState('');
    const [busyId, setBusyId] = useState('');
    const [errMsg, setErrMsg] = useState('');
    const aliveRef = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);
    const mountedRef = useRef(false);

    useEffect(() => {
      aliveRef.current = true;
      return () => { aliveRef.current = false; ctrlRef.current?.abort(); };
    }, []);

    const loadBriefing = async () => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      try {
        const res = await call('assistant.briefing.get', { task_limit: 12, triage_limit: 10 }, { timeoutMs: readTimeoutMs, signal: ctrl?.signal });
        if (aliveRef.current && seqRef.current === seq && res) {
          setData(res);
          setErrMsg('');
        }
      } catch (err) {
        if (ctrl?.signal?.aborted) return;
        if (aliveRef.current && seqRef.current === seq) {
          setErrMsg(err?.message || err?.code || String(err));
        }
      }
    };

    useEffect(() => {
      if (!mountedRef.current) {
        mountedRef.current = true;
        void loadBriefing();
        return undefined;
      }
      const timer = setTimeout(() => { void loadBriefing(); }, 250);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [sessionId, eventTick]);

    const zh = Boolean(isZh?.());
    const tr = (z, e) => (zh ? z : e);
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    const triage = Array.isArray(data?.triage) ? data.triage : [];
    const drafts = Array.isArray(data?.memory_drafts) ? data.memory_drafts : [];
    const checkpoints = Array.isArray(data?.checkpoints) ? data.checkpoints : [];
    const triageTotal = triage.length + checkpoints.length;
    const hasUrgent = Boolean((data?.counts?.urgent_triage || 0) > 0 || checkpoints.length > 0);
    const topDraft = drafts[0] ?? null;

    const runAction = async (key, fn) => {
      if (busyId) return;
      setBusyId(key);
      setErrMsg('');
      try {
        await fn();
        await loadBriefing();
      } catch (err) {
        if (aliveRef.current) setErrMsg(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBusyId('');
      }
    };

    const addTask = async () => {
      const clean = newTitle.trim();
      if (!clean) return;
      await runAction('task-add', async () => {
        await call('task.create', { title: clean, priority: 'normal' }, { timeoutMs: readTimeoutMs });
        if (aliveRef.current) setNewTitle('');
      });
    };

    const nudgeTask = t => {
      if (!sessionId || typeof sendDshPrompt !== 'function') return;
      const where = t.workspace_name ? `（工作区 ${t.workspace_name}）` : '';
      const next = t.next_step ? `；当前下一步：${t.next_step}` : '';
      const link = t.session_id ? `，关联会话 ${t.session_id}` : (t.environment_id ? `，关联环境 ${t.environment_id}` : '');
      const prompt = zh
        ? `请推进目标 [${t.task_id}]「${t.title}」${where}${link}${next}。先检查最新状态，继续推进并调用 studio_task_update 更新进展与下一步。`
        : `Advance goal [${t.task_id}] "${t.title}"${t.workspace_name ? ` (workspace ${t.workspace_name})` : ''}${t.next_step ? `; next step: ${t.next_step}` : ''}. Inspect current state, proceed safely, and update progress via studio_task_update.`;
      void sendDshPrompt(sessionId, prompt, 'queue');
    };

    const toggleTab = name => setTab(cur => (cur === name ? null : name));
    const pillStyle = active => ({
      flex: 'none', whiteSpace: 'nowrap', fontSize: '11.5px',
      ...(active ? { fontWeight: 600 } : {}),
    });

    return h('div', {
      'data-testid': 'super-agent-briefing',
      style: {
        marginTop: '4px', paddingTop: '4px',
        borderTop: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.18))',
        fontSize: '11.5px',
      },
    },
      h('div', {
        'data-testid': 'super-agent-briefing-bar',
        style: { display: 'flex', alignItems: 'center', gap: '4px 6px', flexWrap: 'wrap' },
      },
        h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-tab-tasks',
          'data-active': String(tab === 'tasks'), style: pillStyle(tab === 'tasks'),
          onClick: () => toggleTab('tasks'),
        }, tasks.length > 0 ? tr(`🎯 目标 (${tasks.length})`, `🎯 Goals (${tasks.length})`) : tr('🎯 目标', '🎯 Goals')),
        triageTotal > 0 ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-tab-triage',
          'data-active': String(tab === 'triage'), 'data-warn': hasUrgent ? 'true' : undefined,
          style: {
            ...pillStyle(tab === 'triage'),
            ...(hasUrgent ? { color: 'var(--dsw-alias-state-warn-primary,#c27803)', fontWeight: 600 } : {}),
          },
          onClick: () => toggleTab('triage'),
        }, tr(`📬 动态 (${triageTotal})`, `📬 Feed (${triageTotal})`)) : null,
        drafts.length > 0 ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-tab-drafts',
          'data-active': String(tab === 'drafts'),
          style: { ...pillStyle(tab === 'drafts'), color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 },
          onClick: () => toggleTab('drafts'),
        }, tr(`🧠 待记偏好 (${drafts.length})`, `🧠 Memory drafts (${drafts.length})`)) : null,
        !tab && topDraft ? h('span', {
          'data-testid': 'sab-quick-draft',
          style: { display: 'inline-flex', alignItems: 'center', gap: '4px', maxWidth: '460px', minWidth: 0, overflow: 'hidden' },
        },
          h('span', {
            className: 'as-muted',
            title: topDraft.value,
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          }, `“${topDraft.value}”`),
          h('button', {
            type: 'button', className: 'as-cockpit-link', disabled: Boolean(busyId),
            'data-testid': 'sab-quick-draft-confirm',
            style: { flex: 'none', color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 600 },
            onClick: () => void runAction(`confirm:${topDraft.memory_id}`, () => call('memory.confirm', { memory_id: topDraft.memory_id }, { timeoutMs: readTimeoutMs })),
          }, tr('✓ 记住', '✓ Save')),
          h('button', {
            type: 'button', className: 'as-cockpit-link', disabled: Boolean(busyId),
            'data-testid': 'sab-quick-draft-dismiss',
            style: { flex: 'none' },
            onClick: () => void runAction(`archive:${topDraft.memory_id}`, () => call('memory.archive', { memory_id: topDraft.memory_id }, { timeoutMs: readTimeoutMs })),
          }, '×')) : null,
        errMsg ? h('span', { className: 'as-muted', style: { color: 'var(--as-danger,#d6453d)' } }, errMsg) : null),

      tab === 'tasks' ? h('div', {
        'data-testid': 'sab-panel-tasks',
        style: { marginTop: '6px', maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' },
      },
        h('form', {
          style: { display: 'flex', gap: '6px', alignItems: 'center' },
          onSubmit: ev => { ev.preventDefault(); void addTask(); },
        },
          h('input', {
            type: 'text', value: newTitle, 'data-testid': 'sab-task-input',
            placeholder: tr('新增跨工作区目标（回车添加）…', 'Add a cross-workspace goal (Enter)…'),
            style: {
              flex: '1 1 auto', minWidth: 0, font: 'inherit', fontSize: '11.5px', padding: '3px 8px',
              borderRadius: '6px', border: '1px solid var(--dsw-alias-border-subtle,rgba(128,128,128,.28))',
              background: 'transparent', color: 'inherit',
            },
            onChange: ev => setNewTitle(ev.target.value),
          }),
          h('button', {
            type: 'submit', className: 'as-cockpit-link', disabled: Boolean(busyId) || !newTitle.trim(),
            'data-testid': 'sab-task-add-btn', style: { flex: 'none', fontWeight: 600 },
          }, tr('+ 添加', '+ Add'))),
        tasks.length === 0
          ? h('div', { className: 'as-muted', style: { padding: '4px 2px' } }, tr('暂无进行中的跨工作区目标。可以直接在上方记一条，或在对话里让 Super Agent 帮你拆解并跟踪多个目标。', 'No active goals yet. Add one above or ask Super Agent to create and track goals across workspaces.'))
          : tasks.map(t => h('div', {
            key: t.task_id, 'data-testid': 'sab-task-row',
            style: {
              display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '6px',
              background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,.07))',
            },
          },
            h('span', { className: 'as-chip', 'data-tone': sabStatusTone(t.status), style: { flex: 'none', fontSize: '10.5px' } },
              (zh ? SAB_STATUS_ZH[t.status] : SAB_STATUS_EN[t.status]) || t.status),
            h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
              h('div', { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: t.title },
                `${t.priority === 'high' ? '⚡ ' : ''}${t.title}`),
              (t.workspace_name || t.next_step || t.progress_note) ? h('div', {
                className: 'as-muted',
                style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: [t.workspace_name, t.progress_note, t.next_step].filter(Boolean).join(' · '),
              }, [
                t.workspace_name ? `[${t.workspace_name}]` : null,
                t.live_run_state === 'running' ? tr('运行中', 'running') : null,
                t.progress_note || null,
                t.next_step ? `${tr('下一步', 'Next')}: ${t.next_step}` : null,
              ].filter(Boolean).join(' · ')) : null),
            t.session_id && onOpenSession ? h('button', {
              type: 'button', className: 'as-cockpit-link', style: { flex: 'none' },
              onClick: () => onOpenSession(t.session_id),
            }, tr('会话', 'Session')) : (t.dsh_workspace_id && onOpenWorkspace ? h('button', {
              type: 'button', className: 'as-cockpit-link', style: { flex: 'none' },
              onClick: () => onOpenWorkspace(t.dsh_workspace_id),
            }, tr('工作区', 'Env')) : null),
            sessionId && typeof sendDshPrompt === 'function' ? h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-task-nudge',
              style: { flex: 'none', color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 },
              onClick: () => nudgeTask(t),
            }, tr('推进', 'Advance')) : null,
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-task-done', disabled: Boolean(busyId),
              style: { flex: 'none', color: 'var(--dsw-alias-state-success-primary,#2e9d57)' },
              onClick: () => void runAction(`done:${t.task_id}`, () => call('task.update', { task_id: t.task_id, status: 'done' }, { timeoutMs: readTimeoutMs })),
            }, '✓')))) : null,

      tab === 'triage' ? h('div', {
        'data-testid': 'sab-panel-triage',
        style: { marginTop: '6px', maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' },
      },
        checkpoints.map(cp => h('div', {
          key: cp.checkpoint_id, 'data-testid': 'sab-checkpoint-row',
          style: {
            display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '6px',
            background: 'rgba(234,179,8,.1)',
          },
        },
          h('span', { className: 'as-chip', 'data-tone': 'warn', style: { flex: 'none', fontSize: '10.5px' } }, tr('待拍板', 'Checkpoint')),
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, cp.title),
            cp.summary ? h('div', { className: 'as-muted', style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, cp.summary) : null),
          onOpenAssistantTab ? h('button', {
            type: 'button', className: 'as-cockpit-link', style: { flex: 'none', fontWeight: 600 },
            onClick: () => onOpenAssistantTab(),
          }, tr('审阅', 'Review')) : null)),
        triage.map(it => h('div', {
          key: it.triage_id, 'data-testid': 'sab-triage-row',
          style: {
            display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '6px',
            background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,.07))',
          },
        },
          h('span', { className: 'as-chip', 'data-tone': sabPriorityTone(it.priority), style: { flex: 'none', fontSize: '10.5px' } }, it.priority),
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: it.title }, it.title),
            (it.summary || it.suggested_action) ? h('div', {
              className: 'as-muted',
              style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: it.summary || it.suggested_action,
            }, it.suggested_action || it.summary) : null),
          h('button', {
            type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-triage-promote', disabled: Boolean(busyId),
            style: { flex: 'none', color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 },
            onClick: () => void runAction(`promote:${it.triage_id}`, async () => {
              let res = await call('triage.promote', { triage_id: it.triage_id, mode: 'assistant' }, { timeoutMs: readTimeoutMs });
              if (res?.needs_assistant_session && sessionId) {
                const wsId = res.assistant_home?.dsh_workspace_id;
                await call('assistant.home.bind', { ...(wsId ? { dsh_workspace_id: wsId } : {}), session_id: sessionId }, { timeoutMs: readTimeoutMs });
                res = await call('triage.promote', { triage_id: it.triage_id, mode: 'assistant' }, { timeoutMs: readTimeoutMs });
              }
              if (res?.needs_assistant_session) {
                throw new Error(tr('尚未绑定常驻 Super Agent 会话，请先在 Super Agent 会话中重试。', 'Resident Super Agent session is not bound yet.'));
              }
            }),
          }, tr('交给助手', 'Send to Assistant')),
          h('button', {
            type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-triage-dismiss', disabled: Boolean(busyId),
            style: { flex: 'none' },
            onClick: () => void runAction(`dismiss:${it.triage_id}`, () => call('triage.resolve', { triage_id: it.triage_id, state: 'dismissed' }, { timeoutMs: readTimeoutMs })),
          }, tr('已阅', 'Dismiss')))),
        triageTotal === 0 ? h('div', { className: 'as-muted', style: { padding: '4px 2px' } }, tr('暂无待处理的外部或后台动态。', 'No open feed items.')) : null) : null,

      tab === 'drafts' ? h('div', {
        'data-testid': 'sab-panel-drafts',
        style: { marginTop: '6px', maxHeight: '200px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' },
      },
        drafts.length === 0
          ? h('div', { className: 'as-muted', style: { padding: '4px 2px' } }, tr('暂无待确认的个人偏好草稿。', 'No pending memory drafts.'))
          : drafts.map(d => h('div', {
            key: d.memory_id, 'data-testid': 'sab-draft-row',
            style: {
              display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '6px',
              background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,.07))',
            },
          },
            h('span', { className: 'as-chip', style: { flex: 'none', fontSize: '10.5px' } }, d.category || 'preference'),
            h('div', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: d.value }, d.value),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-draft-confirm', disabled: Boolean(busyId),
              style: { flex: 'none', color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 600 },
              onClick: () => void runAction(`confirm:${d.memory_id}`, () => call('memory.confirm', { memory_id: d.memory_id }, { timeoutMs: readTimeoutMs })),
            }, tr('✓ 记住', '✓ Save')),
            h('button', {
              type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-draft-dismiss', disabled: Boolean(busyId),
              style: { flex: 'none' },
              onClick: () => void runAction(`archive:${d.memory_id}`, () => call('memory.archive', { memory_id: d.memory_id }, { timeoutMs: readTimeoutMs })),
            }, tr('忽略', 'Ignore'))))) : null);
  };
}
