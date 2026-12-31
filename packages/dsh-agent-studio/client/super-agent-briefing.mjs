// Inline Layer 1 Personal Assistant Briefing Strip for the Super Agent dock (Q14, Q16).
// Surfaces cross-workspace multi-goal tasks, live status chips, 5s Undo on completion, real-time triaged events/checkpoints,
// and 1-click memory draft confirmations right inside Super Agent. Inlined into workspaces-tab.mjs via assets.mjs (`sab` / `SAB_` prefix).

const SAB_STATUS_ZH = Object.freeze({
  todo: '待办', in_progress: '进行中', waiting_human: '待拍板', blocked: '阻塞', done: '已完成', cancelled: '已取消',
});
const SAB_STATUS_EN = Object.freeze({
  todo: 'To-do', in_progress: 'Active', waiting_human: 'Needs you', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled',
});
const SAB_PRIO_ZH = Object.freeze({ urgent: '紧急', action: '待处理', info: '动态', noise: '忽略' });
const SAB_CAT_ZH = Object.freeze({ preference: '偏好', decision: '决策', fact: '事实', contact: '联系人', workflow_note: '流程约定' });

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

function sabErrText(err, zh) {
  const code = err?.code ? String(err.code) : '';
  const msg = err?.message ? String(err.message) : '';
  if (code === 'timeout') return zh ? '请求超时，请重试' : 'Request timed out';
  if (code === 'network') return zh ? '服务暂未响应' : 'Server unreachable';
  if (code === 'unauthorized' || code === 'http-401' || code === 'http-403') return zh ? '登录状态已失效，请刷新页面' : 'Session expired; reload page';
  return msg || code || String(err);
}

export function createSuperAgentBriefing({ React, call, isZh, readTimeoutMs, sendDshPrompt }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function SuperAgentBriefing({ sessionId, eventTick, onOpenSession, onOpenWorkspace, onOpenWorkflows, onOpenAssistantTab }) {
    const [data, setData] = useState(null);
    const [tab, setTab] = useState(null); // null | 'tasks' | 'triage' | 'drafts'
    const [newTitle, setNewTitle] = useState('');
    const [busyId, setBusyId] = useState('');
    const [errMsg, setErrMsg] = useState('');
    const [toast, setToast] = useState(null); // { text, undoTask?: { task_id, prevStatus }, openSessionId?: string }
    const aliveRef = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);
    const mountedRef = useRef(false);
    const toastTimerRef = useRef(null);

    useEffect(() => {
      aliveRef.current = true;
      return () => { aliveRef.current = false; ctrlRef.current?.abort(); clearTimeout(toastTimerRef.current); };
    }, []);

    useEffect(() => {
      setErrMsg('');
      setToast(null);
    }, [sessionId]);

    const showToast = (next, ms = 5000) => {
      clearTimeout(toastTimerRef.current);
      setToast(next);
      toastTimerRef.current = setTimeout(() => { if (aliveRef.current) setToast(null); }, ms);
      toastTimerRef.current?.unref?.();
    };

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
          setErrMsg(sabErrText(err, Boolean(isZh?.())));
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
    const openTaskCount = Number(data?.counts?.open_tasks ?? tasks.length);
    const pendingDraftCount = Number(data?.counts?.pending_memory_drafts ?? drafts.length);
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
        if (aliveRef.current) setErrMsg(sabErrText(err, zh));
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

    const completeTask = t => {
      const prevStatus = t.status || 'in_progress';
      void runAction(`done:${t.task_id}`, async () => {
        await call('task.update', { task_id: t.task_id, status: 'done' }, { timeoutMs: readTimeoutMs });
        if (aliveRef.current) {
          showToast({
            text: tr(`已完成「${t.title}」`, `Completed "${t.title}"`),
            undoTask: { task_id: t.task_id, prevStatus },
          }, 5000);
        }
      });
    };

    const undoComplete = () => {
      const u = toast?.undoTask;
      if (!u || busyId) return;
      clearTimeout(toastTimerRef.current);
      setToast(null);
      void runAction(`undo:${u.task_id}`, async () => {
        await call('task.update', { task_id: u.task_id, status: u.prevStatus }, { timeoutMs: readTimeoutMs });
      });
    };

    const nudgeTask = async t => {
      if (!sessionId || typeof sendDshPrompt !== 'function' || busyId) return;
      setBusyId(`nudge:${t.task_id}`);
      setErrMsg('');
      try {
        const refs = [
          t.workspace_name ? tr(`工作区 ${t.workspace_name}`, `workspace ${t.workspace_name}`) : null,
          t.environment_id ? `environment_id=${t.environment_id}` : null,
          t.session_id ? `session_id=${t.session_id}` : null,
          t.workflow_run_id ? `workflow_run_id=${t.workflow_run_id}` : null,
          t.pr_binding_id ? `pr_binding_id=${t.pr_binding_id}` : null,
        ].filter(Boolean);
        const refText = refs.length ? ` (${refs.join(', ')})` : '';
        const next = t.next_step ? (zh ? `；当前下一步：${t.next_step}` : `; next step: ${t.next_step}`) : '';
        const prompt = zh
          ? `请推进目标 [${t.task_id}]「${t.title}」${refText}${next}。先检查最新状态，继续推进并调用 studio_task_update 更新进展与下一步。`
          : `Advance goal [${t.task_id}] "${t.title}"${refText}${next}. Inspect current state, proceed safely, and update progress via studio_task_update.`;
        const res = await sendDshPrompt(sessionId, prompt, 'queue');
        if (!aliveRef.current) return;
        if (res && res.ok === false) {
          setErrMsg(sabErrText(res.error || new Error(res.reason || 'prompt failed'), zh));
        } else {
          showToast({ text: tr(`已排队推进「${t.title}」`, `Queued follow-up for "${t.title}"`) }, 3500);
        }
      } catch (err) {
        if (aliveRef.current) setErrMsg(sabErrText(err, zh));
      } finally {
        if (aliveRef.current) setBusyId('');
      }
    };

    const toggleTab = name => setTab(cur => (cur === name ? null : name));
    const pillStyle = active => ({ flex: 'none', whiteSpace: 'nowrap', fontSize: '11.5px', ...(active ? { fontWeight: 600 } : {}) });
    const prioLabel = p => (zh ? (SAB_PRIO_ZH[p] ?? p) : p);
    const catLabel = c => (zh ? (SAB_CAT_ZH[c] ?? c) : c);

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
        }, openTaskCount > 0 ? tr(`🎯 目标 (${openTaskCount})`, `🎯 Goals (${openTaskCount})`) : tr('🎯 目标', '🎯 Goals')),
        triageTotal > 0 ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-tab-triage',
          'data-active': String(tab === 'triage'), 'data-warn': hasUrgent ? 'true' : undefined,
          style: { ...pillStyle(tab === 'triage'), ...(hasUrgent ? { color: 'var(--as-warn, #d19a1e)', fontWeight: 600 } : {}) },
          onClick: () => toggleTab('triage'),
        }, tr(`📬 动态 (${triageTotal})`, `📬 Feed (${triageTotal})`)) : null,
        pendingDraftCount > 0 ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-tab-drafts',
          'data-active': String(tab === 'drafts'),
          style: { ...pillStyle(tab === 'drafts'), color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 },
          onClick: () => toggleTab('drafts'),
        }, tr(`🧠 待记偏好 (${pendingDraftCount})`, `🧠 Memory drafts (${pendingDraftCount})`)) : null,
        !tab && topDraft ? h('span', {
          'data-testid': 'sab-quick-draft',
          style: { display: 'inline-flex', alignItems: 'center', gap: '4px', maxWidth: '420px', minWidth: 0, overflow: 'hidden' },
        },
          h('span', {
            className: 'as-muted', title: topDraft.value,
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          }, `“${topDraft.value}”`),
          h('button', {
            type: 'button', className: 'as-cockpit-link', disabled: Boolean(busyId),
            'data-testid': 'sab-quick-draft-confirm',
            title: tr('确认存入长期记忆', 'Confirm and save to long-term memory'),
            'aria-label': tr('确认存入长期记忆', 'Confirm and save to long-term memory'),
            style: { flex: 'none', color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 600 },
            onClick: () => void runAction(`confirm:${topDraft.memory_id}`, () => call('memory.confirm', { memory_id: topDraft.memory_id }, { timeoutMs: readTimeoutMs })),
          }, tr('✓ 记住', '✓ Save')),
          h('button', {
            type: 'button', className: 'as-cockpit-link', disabled: Boolean(busyId),
            'data-testid': 'sab-quick-draft-dismiss',
            title: tr('忽略这条偏好草稿', 'Dismiss this memory draft'),
            'aria-label': tr('忽略这条偏好草稿', 'Dismiss this memory draft'),
            style: { flex: 'none' },
            onClick: () => void runAction(`archive:${topDraft.memory_id}`, () => call('memory.archive', { memory_id: topDraft.memory_id }, { timeoutMs: readTimeoutMs })),
          }, '×')) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        onOpenAssistantTab ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-open-assistant',
          style: { flex: 'none', whiteSpace: 'nowrap', fontSize: '11.5px' },
          title: tr('打开个人助手完整面板（目标板、记忆、巡检、检查点）', 'Open full Personal Assistant panel'),
          onClick: () => onOpenAssistantTab(),
        }, tr('个人助手 ↗', 'Assistant ↗')) : null),

      toast ? h('div', {
        role: 'status', 'data-testid': toast.undoTask ? 'sab-undo-toast' : 'sab-toast',
        style: {
          marginTop: '4px', display: 'flex', alignItems: 'center', gap: '8px', padding: '3px 8px', borderRadius: '6px',
          background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,.1))',
        },
      },
        h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, toast.text),
        toast.undoTask ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-undo-btn', disabled: Boolean(busyId),
          style: { flex: 'none', fontWeight: 600, color: 'var(--dsw-alias-state-business-primary,#3b82c4)' },
          onClick: undoComplete,
        }, tr('撤销', 'Undo')) : null,
        toast.openSessionId && onOpenSession ? h('button', {
          type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-toast-open-session',
          style: { flex: 'none', fontWeight: 600, color: 'var(--dsw-alias-state-business-primary,#3b82c4)' },
          onClick: () => onOpenSession(toast.openSessionId),
        }, tr('打开会话', 'Open')) : null,
        h('button', {
          type: 'button', className: 'as-cockpit-link', style: { flex: 'none' },
          'aria-label': tr('关闭提示', 'Dismiss'), onClick: () => { clearTimeout(toastTimerRef.current); setToast(null); },
        }, '×')) : null,

      errMsg ? h('div', {
        role: 'alert', 'data-testid': 'sab-error',
        style: {
          marginTop: '4px', display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 8px', borderRadius: '6px',
          color: 'var(--as-danger,#d6453d)', background: 'color-mix(in srgb, var(--as-danger,#d6453d) 10%, transparent)',
        },
      },
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, errMsg),
        h('button', {
          type: 'button', className: 'as-cockpit-link', style: { flex: 'none', color: 'inherit' },
          'aria-label': tr('关闭错误', 'Dismiss error'), onClick: () => setErrMsg(''),
        }, '×')) : null,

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
          : tasks.map(t => {
            const ciBad = t.live_pr_ci === 'failing' || t.live_pr_ci === 'failed';
            const ciGood = t.live_pr_ci === 'passing' || t.live_pr_ci === 'passed';
            return h('div', {
              key: t.task_id, 'data-testid': 'sab-task-row',
              style: {
                display: 'flex', alignItems: 'center', gap: '5px', padding: '4px 6px', borderRadius: '6px',
                background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,.07))',
              },
            },
              h('span', { className: 'as-chip', 'data-tone': sabStatusTone(t.status), style: { flex: 'none', fontSize: '10.5px' } },
                (zh ? SAB_STATUS_ZH[t.status] : SAB_STATUS_EN[t.status]) || t.status),
              h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 } },
                  h('span', { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }, title: t.title },
                    `${t.priority === 'high' ? '⚡ ' : ''}${t.title}`),
                  t.live_pending_approval ? h('span', { className: 'as-chip', 'data-tone': 'bad', style: { flex: 'none', fontSize: '10px' } }, tr('审批中', 'Approval')) : null,
                  t.live_pr_ci ? h('span', { className: 'as-chip', 'data-tone': ciBad ? 'bad' : (ciGood ? 'ok' : undefined), style: { flex: 'none', fontSize: '10px' } }, `CI:${t.live_pr_ci}`) : null,
                  t.live_workflow_status ? h('button', {
                    type: 'button', className: 'as-chip as-mono',
                    style: { flex: 'none', fontSize: '10px', cursor: onOpenWorkflows ? 'pointer' : 'default' },
                    onClick: () => onOpenWorkflows?.(),
                  }, `WF:${t.live_workflow_status}`) : null),
                (t.workspace_name || t.next_step || t.progress_note || t.live_run_state === 'running') ? h('div', {
                  className: 'as-muted',
                  style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: [t.workspace_name, t.progress_note, t.next_step].filter(Boolean).join(' · '),
                }, [
                  t.workspace_name ? `[${t.workspace_name}]` : null,
                  t.live_run_state === 'running' ? tr('⚡ 运行中', '⚡ running') : null,
                  t.progress_note || null,
                  t.next_step ? `${tr('下一步', 'Next')}: ${t.next_step}` : null,
                ].filter(Boolean).join(' · ')) : null),
              t.session_id && onOpenSession ? h('button', {
                type: 'button', className: 'as-cockpit-link', style: { flex: 'none' },
                onClick: () => onOpenSession(t.session_id),
              }, tr('会话', 'Session')) : (t.dsh_workspace_id && onOpenWorkspace ? h('button', {
                type: 'button', className: 'as-cockpit-link', style: { flex: 'none' },
                onClick: () => onOpenWorkspace(t.dsh_workspace_id, t.environment_id),
              }, tr('工作区', 'Env')) : null),
              sessionId && typeof sendDshPrompt === 'function' ? h('button', {
                type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-task-nudge', disabled: Boolean(busyId),
                style: { flex: 'none', color: 'var(--dsw-alias-state-business-primary,#3b82c4)', fontWeight: 600 },
                onClick: () => void nudgeTask(t),
              }, busyId === `nudge:${t.task_id}` ? '…' : tr('推进', 'Advance')) : null,
              h('button', {
                type: 'button', className: 'as-cockpit-link', 'data-testid': 'sab-task-done', disabled: Boolean(busyId),
                title: tr('标记为已完成（5 秒内可撤销）', 'Mark done (5s Undo)'),
                'aria-label': tr(`完成目标 ${t.title}`, `Complete goal ${t.title}`),
                style: { flex: 'none', color: 'var(--dsw-alias-state-success-primary,#2e9d57)' },
                onClick: () => completeTask(t),
              }, '✓'));
          })) : null,

      tab === 'triage' ? h('div', {
        'data-testid': 'sab-panel-triage',
        style: { marginTop: '6px', maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' },
      },
        checkpoints.map(cp => h('div', {
          key: cp.checkpoint_id, 'data-testid': 'sab-checkpoint-row',
          style: {
            display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '6px',
            background: 'color-mix(in srgb, var(--as-warn, #d19a1e) 12%, transparent)',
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
          h('span', { className: 'as-chip', 'data-tone': sabPriorityTone(it.priority), style: { flex: 'none', fontSize: '10.5px' } }, prioLabel(it.priority)),
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: it.title }, it.title),
            (it.summary || it.suggested_action) ? h('div', {
              className: 'as-muted', style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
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
              const targetSid = typeof res?.promoted_ref === 'string' && res.promoted_ref ? res.promoted_ref : null;
              if (aliveRef.current) {
                if (targetSid && targetSid !== sessionId) {
                  showToast({ text: tr('已发送到常驻助手会话', 'Sent to resident assistant session'), openSessionId: targetSid }, 6000);
                } else {
                  showToast({ text: tr('已交给助手处理', 'Sent to assistant') }, 3500);
                }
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
            h('span', { className: 'as-chip', style: { flex: 'none', fontSize: '10.5px' } }, catLabel(d.category || 'preference')),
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
