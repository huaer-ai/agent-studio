// Proactive Multi-Goal Patrol controls shared by Super Agent cockpit dock & Layer 1 Personal Assistant panel.
// Inlined into workspaces-tab.mjs and profiles-tab.mjs via assets.mjs; uses `ptl` / `PTL_` top-level prefix.

const PTL_INTERVALS = [5, 15, 30, 60];
const PTL_NOW_PROMPT_ZH = '请立即执行一次跨工作区多目标巡检：检查 `studio_task_list`、`studio_triage_digest`、`studio_workflow_list`、`studio_checkpoint_list` 和 `studio_agent_list`（不要局限在单个 goal）；更新 `studio_task_update` 最新进展，汇总各工作区变化、阻塞与待审批项，并仅对用户已授权排队的任务安全推进。';
const PTL_NOW_PROMPT_EN = 'Run a cross-workspace multi-goal patrol now: inspect `studio_task_list`, `studio_triage_digest`, `studio_workflow_list`, `studio_checkpoint_list`, and `studio_agent_list` (do not restrict to a single goal); update progress via `studio_task_update`, summarize blockers/pending approvals, and only advance explicitly authorized queued work.';

export function createSuperAgentPatrolControls({ React, call, isZh, readTimeoutMs, sendDshPrompt }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function SuperAgentPatrolControls({ sessionId, attentionCount = 0, eventTick }) {
    const [patrol, setPatrol] = useState(null);
    const [busy, setBusy] = useState(false);
    const [runBusy, setRunBusy] = useState(false);
    const [statusNote, setStatusNote] = useState('');
    const [errMsg, setErrMsg] = useState('');
    const alive = useRef(true);
    const noteTimerRef = useRef(null);
    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; clearTimeout(noteTimerRef.current); };
    }, []);

    useEffect(() => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let cancelled = false;
      call('assistant.patrol.status', {}, { timeoutMs: readTimeoutMs, signal: ctrl?.signal })
        .then(res => { if (!cancelled && alive.current && res?.patrol) { setPatrol(res.patrol); setErrMsg(''); } })
        .catch(err => {
          if (ctrl?.signal?.aborted || cancelled || !alive.current) return;
          setErrMsg(err?.message || err?.code || String(err));
        });
      return () => { cancelled = true; ctrl?.abort(); };
    }, [sessionId, eventTick]);

    const zh = Boolean(isZh?.());
    const flashNote = text => {
      clearTimeout(noteTimerRef.current);
      setStatusNote(text);
      noteTimerRef.current = setTimeout(() => { if (alive.current) setStatusNote(''); }, 3000);
      noteTimerRef.current?.unref?.();
    };

    const savePatrol = async patch => {
      if (busy) return;
      setBusy(true); setErrMsg('');
      try {
        const res = await call('assistant.patrol.set', {
          enabled: patch.enabled ?? !(patrol?.enabled === true),
          interval_minutes: patch.interval_minutes ?? patrol?.interval_minutes ?? 15,
          ...(sessionId ? { session_id: sessionId } : {}),
        }, { timeoutMs: readTimeoutMs });
        if (alive.current && res?.patrol) setPatrol(res.patrol);
      } catch (err) {
        if (alive.current) setErrMsg(err?.message || err?.code || String(err));
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const runPatrolNow = async () => {
      if (!sessionId || typeof sendDshPrompt !== 'function' || runBusy) return;
      setRunBusy(true); setErrMsg('');
      try {
        const res = await sendDshPrompt(sessionId, zh ? PTL_NOW_PROMPT_ZH : PTL_NOW_PROMPT_EN, 'queue');
        if (!alive.current) return;
        if (res && res.ok === false) {
          setErrMsg(res.error?.message || res.reason || (zh ? '触发巡检失败' : 'Failed to queue patrol'));
        } else {
          flashNote(zh ? '已排队巡检' : 'Patrol queued');
        }
      } catch (err) {
        if (alive.current) setErrMsg(err?.message || err?.code || String(err));
      } finally {
        if (alive.current) setRunBusy(false);
      }
    };

    const enabled = patrol?.enabled === true;
    const mins = patrol?.interval_minutes || 15;
    const showToggle = patrol?.available !== false;

    return h(React.Fragment, null,
      showToggle ? h('button', {
        type: 'button', className: 'as-cockpit-link', disabled: busy,
        'data-testid': 'super-agent-patrol-toggle', 'data-active': String(enabled),
        title: zh
          ? '开启/关闭基于 DSH 原生定时的多目标自动巡检（无事静默，有进度/异常主动推进）'
          : 'Toggle DSH-scheduled multi-goal proactive patrol across all workspaces',
        style: { flex: 'none', whiteSpace: 'nowrap', ...(enabled ? { color: 'var(--dsw-alias-state-success-primary,#2e9d57)', fontWeight: 600 } : {}) },
        onClick: () => void savePatrol({ enabled: !enabled }),
      }, enabled ? (zh ? `● 主动巡检 ${mins}m` : `● Patrol ${mins}m`) : (zh ? '○ 主动巡检' : '○ Patrol')) : null,
      showToggle && enabled ? h('select', {
        'data-testid': 'super-agent-patrol-interval',
        'aria-label': zh ? '巡检频率' : 'Patrol interval',
        disabled: busy, value: String(mins),
        style: {
          flex: 'none', font: 'inherit', fontSize: '11px', padding: '0 4px', borderRadius: '4px',
          border: '1px solid var(--dsw-alias-border-subtle,rgba(128,128,128,.25))', background: 'transparent', color: 'inherit',
        },
        onChange: ev => void savePatrol({ enabled: true, interval_minutes: Number(ev.target.value) }),
      }, ...PTL_INTERVALS.map(v => h('option', { key: v, value: String(v) }, `${v}m`))) : null,
      sessionId && typeof sendDshPrompt === 'function' ? h('button', {
        type: 'button', className: 'as-cockpit-link', disabled: runBusy,
        'data-testid': 'super-agent-patrol-now',
        'data-warn': attentionCount > 0 ? 'true' : undefined,
        style: { flex: 'none', whiteSpace: 'nowrap', ...(attentionCount > 0 ? { color: 'var(--as-warn, #d19a1e)', fontWeight: 600 } : {}) },
        title: zh ? '让 Super Agent 立即跨工作区巡检并推进待办' : 'Ask Super Agent to patrol all workspaces now',
        onClick: () => void runPatrolNow(),
      }, runBusy ? '…' : (attentionCount > 0 ? (zh ? `巡检推进(${attentionCount})` : `Patrol (${attentionCount})`) : (zh ? '立即巡检' : 'Patrol now'))) : null,
      statusNote ? h('span', { role: 'status', 'data-testid': 'super-agent-patrol-status', className: 'as-muted', style: { flex: 'none', fontSize: '11px', color: 'var(--dsw-alias-state-success-primary,#2e9d57)' } }, statusNote) : null,
      errMsg ? h('span', { role: 'alert', 'data-testid': 'super-agent-patrol-error', style: { flex: 'none', fontSize: '11px', color: 'var(--as-danger,#d6453d)', display: 'inline-flex', alignItems: 'center', gap: '3px' } },
        h('span', null, errMsg),
        h('button', { type: 'button', className: 'as-cockpit-link', style: { color: 'inherit', padding: '0 2px' }, 'aria-label': zh ? '关闭错误' : 'Dismiss', onClick: () => setErrMsg('') }, '×')) : null);
  };
}

export function createAssistantPatrolCard({ React, call, isZh, readTimeoutMs }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function AssistantPatrolCard({ eventTick, onNotice, onError }) {
    const [patrol, setPatrol] = useState(null);
    const [busy, setBusy] = useState(false);
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

    useEffect(() => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let cancelled = false;
      call('assistant.patrol.status', {}, { timeoutMs: readTimeoutMs, signal: ctrl?.signal })
        .then(res => { if (!cancelled && alive.current && res?.patrol) setPatrol(res.patrol); })
        .catch(err => {
          if (ctrl?.signal?.aborted || cancelled) return;
          console.warn('agent-studio: assistant patrol status skipped:', err?.message ?? err);
        });
      return () => { cancelled = true; ctrl?.abort(); };
    }, [eventTick]);

    if (!patrol) return null;
    const zh = Boolean(isZh?.());
    const updatePatrol = async patch => {
      if (busy) return;
      setBusy(true);
      try {
        const res = await call('assistant.patrol.set', {
          enabled: patch.enabled ?? patrol.enabled,
          interval_minutes: patch.interval_minutes ?? patrol.interval_minutes ?? 15,
        }, { timeoutMs: readTimeoutMs });
        if (alive.current && res?.patrol) {
          setPatrol(res.patrol);
          onNotice?.(res.patrol.enabled
            ? (zh ? `已开启常驻助手主动巡检（每 ${res.patrol.interval_minutes} 分钟，复用 DSH 原生定时任务）。` : `Proactive patrol enabled (every ${res.patrol.interval_minutes}m via DSH schedule).`)
            : (zh ? '已暂停常驻助手主动巡检。' : 'Proactive patrol paused.'));
        }
      } catch (err) {
        if (alive.current) onError?.(err);
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const enabled = patrol.enabled === true;
    const mins = patrol.interval_minutes || 15;
    return h('div', { className: 'as-card', 'data-testid': 'as1-patrol-card' },
      h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '8px' } },
        h('strong', null, zh ? '🛰️ 常驻助手主动巡检（多目标）' : '🛰️ Proactive Multi-Goal Patrol'),
        h('span', { className: 'as-chip', 'data-tone': enabled ? 'ok' : undefined },
          enabled ? (zh ? `运行中 · 每 ${mins} 分钟` : `Active · every ${mins}m`) : (zh ? '已暂停' : 'Paused')),
        h('span', { className: 'as-grow' }),
        h('label', { className: 'as-row', style: { gap: '6px', cursor: patrol.available ? 'pointer' : 'not-allowed', fontSize: '12px' } },
          h('input', {
            type: 'checkbox', checked: enabled, disabled: busy || !patrol.available, 'data-testid': 'as1-patrol-toggle',
            onChange: e => updatePatrol({ enabled: e.target.checked }),
          }),
          h('span', null, zh ? '自动巡检' : 'Auto patrol')),
        h('select', {
          className: 'as-input as-mono', style: { width: '92px', padding: '2px 6px', fontSize: '12px' },
          value: String(mins), disabled: busy || !patrol.available, 'data-testid': 'as1-patrol-interval',
          onChange: e => updatePatrol({ enabled: patrol.enabled, interval_minutes: Number(e.target.value) }),
        }, ...PTL_INTERVALS.map(v => h('option', { key: v, value: String(v) }, zh ? `每 ${v} 分钟` : `Every ${v}m`)))),
      h('div', { className: 'as-muted', style: { marginTop: '6px', fontSize: '12px' } },
        zh
          ? '复用 DSH 原生定时巡检，自动跟踪所有工作区的并行任务、卡滞运行、异步编排与待审批检查点（无需局限单个 goal）；无事静默，有异常或进展时主动汇报并建议下一步。'
          : 'Uses DSH native scheduling to watch all workspaces, workflows, stalled tasks, and checkpoints simultaneously (not limited to a single goal); stays quiet when idle and reports blockers or next steps automatically.'));
  };
}
