// Visual Super Agent Playbook Quick-Launcher & Worktree Conflict-Resolution Prompt Builder.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `sal` / `SAL_`.

const SAL_BACKENDS = ['claude-code', 'codex', 'opencode', 'agy'];

const SAL_TEMPLATES = [
  { id: 'review_loop', icon: '🔁', key: 'saTplReviewLoop', fallback: 'Coder ↔ Reviewer' },
  { id: 'pipeline', icon: '⚡', key: 'saTplPipeline', fallback: 'Multi-Stage DAG' },
  { id: 'audit', icon: '🛡', key: 'saTplAudit', fallback: 'Dual-Track Audit' },
  { id: 'race', icon: '🌿', key: 'saTplRace', fallback: 'Parallel Race' },
];

/** Build a structured Super Agent prompt for one of the 4 visual orchestration playbooks. */
export function buildSuperAgentLaunchPrompt({
  mode = 'review_loop', goal = '', workspace = null, coderBackend = 'codex', reviewerBackend = 'claude-code', zh = false,
} = {}) {
  const cleanGoal = String(goal ?? '').trim();
  const wsRef = workspace ? `${workspace.name} (workspace_id="${workspace.workspace_id}")` : (zh ? '当前已连接工作区' : 'the connected workspace');
  const isSandbox = workspace?.kind === 'sandbox';

  if (mode === 'pipeline') {
    return zh
      ? `请使用 studio_sandbox_pipeline 在工作区 ${wsRef} 上执行多阶段流水线编排：\n- 目标：${cleanGoal}\n- Stage 1：按非重叠文件职责拆分为并行子任务，各自使用 isolation="worktree"（主后端 ${coderBackend}），并在阶段末预检合并；\n- Stage 2：使用 inherit_workspace_from 继承产物并由 ${reviewerBackend} 运行测试与回归核查${isSandbox ? '（启用 :ro Verifier 门禁）' : ''}；\n- 最后汇总改动文件、验证结论、Token 与费用。`
      : `Use studio_sandbox_pipeline on workspace ${wsRef}:\n- Goal: ${cleanGoal}\n- Stage 1: split into parallel non-overlapping tasks with isolation="worktree" (backend ${coderBackend}) and preflight-check integration at stage end;\n- Stage 2: reuse outputs via inherit_workspace_from and run tests/review with ${reviewerBackend}${isSandbox ? ' (with :ro Verifier gate)' : ''};\n- Summarize changed files, verification results, tokens, and cost.`;
  }
  if (mode === 'audit') {
    return zh
      ? `请使用 studio_sandbox_batch 在工作区 ${wsRef} 上启动只读双轨并行审计（禁止修改仓库文件）：\n- 审计主题：${cleanGoal}\n- 轨道 A（${coderBackend}）：安全边界、凭据/路径隔离与异常路径审计；\n- 轨道 B（${reviewerBackend}）：架构耦合、并发竞态与性能瓶颈审计；\n- 合并双轨结构化发现，按 P0/P1/P2 优先级列出具体文件位置与修复建议。`
      : `Use studio_sandbox_batch on workspace ${wsRef} for a read-only dual-track parallel audit (do NOT modify files):\n- Audit focus: ${cleanGoal}\n- Track A (${coderBackend}): security boundaries, secret/path isolation, and error handling;\n- Track B (${reviewerBackend}): architecture coupling, concurrency races, and performance;\n- Consolidate findings by P0/P1/P2 with concrete file paths and recommended fixes.`;
  }
  if (mode === 'race') {
    return zh
      ? `请使用 studio_sandbox_batch 在工作区 ${wsRef} 上启动两路并行方案竞速，每路独立 isolation="worktree"：\n- 任务目标：${cleanGoal}\n- 方案 A：后端 ${coderBackend}；\n- 方案 B：后端 ${reviewerBackend}；\n- 两路完成后请对比两者的 diff_summary、实现质量与测试表现，保留工作树以便我在「🔀 汇合工作树」中查看文件差异并择优合并。`
      : `Use studio_sandbox_batch on workspace ${wsRef} to race two independent solutions, each with isolation="worktree":\n- Goal: ${cleanGoal}\n- Candidate A: backend ${coderBackend};\n- Candidate B: backend ${reviewerBackend};\n- Compare diff_summary, code quality, and test results, keeping both worktrees ready for diff inspection and selection in "Integrate worktrees".`;
  }
  return zh
    ? `请使用 studio_sandbox_review_loop 在工作区 ${wsRef} 上执行编码↔审阅自治闭环：\n- 任务目标：${cleanGoal}\n- 配置：isolation="worktree"、max_rounds=2、coder.backend="${coderBackend}"、reviewer.backend="${reviewerBackend}"${isSandbox ? '、verify=true（通过后运行 :ro Verifier 门禁）' : ''}；\n- 审阅通过后再通过 studio_worktree_integrate(dry_run=true, include_diffs=true) 预检并汇报结果（由我确认或直接按策略安全汇合）。`
    : `Use studio_sandbox_review_loop on workspace ${wsRef}:\n- Goal: ${cleanGoal}\n- Config: isolation="worktree", max_rounds=2, coder.backend="${coderBackend}", reviewer.backend="${reviewerBackend}"${isSandbox ? ', verify=true (:ro Verifier gate on approval)' : ''};\n- Once approved, run studio_worktree_integrate(dry_run=true, include_diffs=true) and report changed files, review blackboard, verifier verdict, and cost.`;
}

/** Build a structured prompt asking Super Agent to resolve detected worktree overlaps/conflicts cleanly. */
export function buildWorktreeConflictPrompt({ preflight, targetName = '', zh = false } = {}) {
  const target = preflight?.target_workspace_id || '';
  const wtById = new Map((preflight?.per_worktree ?? []).map(w => [w.workspace_id, w]));
  const overlapLines = (preflight?.overlaps ?? []).slice(0, 12).map(o => {
    const names = (o.workspace_ids ?? []).map(id => {
      const w = wtById.get(id);
      return w ? `${w.name}${w.branch ? ` (${w.branch})` : ''} [${id}]` : id;
    }).join(', ');
    return `- ${o.path}: ${names}`;
  });
  const conflictLines = (preflight?.conflicts ?? []).slice(0, 8).map(c =>
    `- ${c.name || c.workspace_id}${c.branch ? ` (${c.branch})` : ''}: ${c.error || 'git apply --check failed'}`);
  const srcIds = (preflight?.per_worktree ?? []).map(w => w.workspace_id).join(', ');
  if (zh) {
    return [
      `「汇合工作树」预检检测到冲突/文件重叠，请协助协调解冲：`,
      `- 目标工作区：${targetName || target} (${target})`,
      `- 源工作树：[${srcIds}]`,
      ...(overlapLines.length > 0 ? ['- 重叠文件：', ...overlapLines] : []),
      ...(conflictLines.length > 0 ? ['- 补丁冲突：', ...conflictLines] : []),
      '请先调用 studio_worktree_integrate(dry_run=true, include_diffs=true) 查看各方改动补丁，在隔离工作树中协调合并重叠文件并复跑验证，确保重新预检 can_apply_cleanly=true 后再提示我或带检查点安全合并。',
    ].join('\n');
  }
  return [
    'Worktree integration preflight detected overlaps/conflicts — please reconcile them:',
    `- Target workspace: ${targetName || target} (${target})`,
    `- Source worktrees: [${srcIds}]`,
    ...(overlapLines.length > 0 ? ['- Overlapping files:', ...overlapLines] : []),
    ...(conflictLines.length > 0 ? ['- Patch conflicts:', ...conflictLines] : []),
    'Call studio_worktree_integrate(dry_run=true, include_diffs=true) to inspect both patches, reconcile overlapping edits cleanly in an isolated worktree, verify tests, and re-run preflight until can_apply_cleanly=true before checkpoint-backed integration.',
  ].join('\n');
}

export function createSuperAgentLauncherPanel({ React, Button }) {
  const h = React.createElement;
  const { useState, useEffect } = React;

  return function SuperAgentLauncherPanel({ t, workspaces = [], onSendPrompt, onClose }) {
    const list = Array.isArray(workspaces) ? workspaces : [];
    const defaultWsId = (list.find(w => w?.kind === 'sandbox') ?? list[0])?.workspace_id ?? '';
    const [mode, setMode] = useState('review_loop');
    const [wsId, setWsId] = useState(defaultWsId);
    const [coderBackend, setCoderBackend] = useState('codex');
    const [reviewerBackend, setReviewerBackend] = useState('claude-code');
    const [goal, setGoal] = useState('');
    const [sentNote, setSentNote] = useState(false);
    const [sending, setSending] = useState(false);
    const [sendErr, setSendErr] = useState(null);

    useEffect(() => {
      if (list.length > 0 && !list.some(w => w.workspace_id === wsId)) {
        setWsId((list.find(w => w?.kind === 'sandbox') ?? list[0])?.workspace_id ?? '');
      }
    }, [list.map(w => w.workspace_id).join(',')]);

    const zh = typeof t?.saLaunchBtn === 'string' && /[\u4e00-\u9fff]/.test(t.saLaunchBtn);
    const selectedWs = list.find(w => w.workspace_id === wsId) ?? null;

    const launch = () => {
      if (!goal.trim() || sending || typeof onSendPrompt !== 'function') return;
      setSendErr(null); setSentNote(false);
      const finish = res => {
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to dispatch prompt');
        setGoal('');
        setSentNote(true);
      };
      try {
        const prompt = buildSuperAgentLaunchPrompt({ mode, goal, workspace: selectedWs, coderBackend, reviewerBackend, zh });
        const res = onSendPrompt(prompt, 'queue');
        if (res && typeof res.then === 'function') {
          setSending(true);
          Promise.resolve(res).then(finish).catch(err => setSendErr(err?.message || String(err))).finally(() => setSending(false));
          return;
        }
        finish(res);
      } catch (err) {
        setSendErr(err?.message || String(err));
      }
    };

    return h('div', {
      className: 'as-card', style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' }, 'data-testid': 'sal-panel',
      onKeyDown: e => { if (e.key === 'Escape' && onClose) { e.stopPropagation(); onClose(); } },
    },
      h('div', { className: 'as-head' },
        h('strong', { style: { fontSize: '12px' } }, `🚀 ${t.saLaunchTitle ?? 'Quick Orchestrate'}`),
        h('span', { className: 'as-grow' }),
        onClose ? h(Button, { label: t.close ?? '✕', ariaLabel: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'sal-close' }) : null),
      sendErr ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'sal-error' }, sendErr) : null,
      h('div', { className: 'as-chips', role: 'group', 'aria-label': t.saLaunchTitle ?? 'Quick Orchestrate' },
        ...SAL_TEMPLATES.map(tpl => h(Button, {
          key: tpl.id,
          label: `${tpl.icon} ${t[tpl.key] ?? tpl.fallback}`,
          small: true,
          pressed: mode === tpl.id,
          variant: 'ghost',
          onClick: () => { setMode(tpl.id); setSentNote(false); },
          testId: `sal-tpl-${tpl.id}`,
        }))),
      list.length > 0 ? h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
        h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.saLaunchWorkspace ?? 'Workspace'}:`),
        h('select', {
          className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '12px' },
          value: wsId, onChange: e => setWsId(e.target.value), 'data-testid': 'sal-ws-select',
        }, ...list.map(w => h('option', { key: w.workspace_id, value: w.workspace_id },
          `${w.kind === 'sandbox' ? '🔒 ' : '📁 '}${w.name}${w.host_name ? ` · ${w.host_name}` : ''}`)))) : null,
      h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px' } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flex: '1 1 130px' } },
          h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.saLaunchPrimary ?? 'Primary'}:`),
          h('select', {
            className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '11.5px' },
            value: coderBackend, onChange: e => setCoderBackend(e.target.value), 'data-testid': 'sal-primary-select',
          }, ...SAL_BACKENDS.map(b => h('option', { key: b, value: b }, b)))),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flex: '1 1 130px' } },
          h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.saLaunchSecondary ?? 'Reviewer'}:`),
          h('select', {
            className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '11.5px' },
            value: reviewerBackend, onChange: e => setReviewerBackend(e.target.value), 'data-testid': 'sal-secondary-select',
          }, ...SAL_BACKENDS.map(b => h('option', { key: b, value: b }, b))))),
      h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
        h('input', {
          type: 'text', className: 'as-input',
          style: { flex: '1 1 auto', fontSize: '12px', padding: '4px 8px' },
          value: goal, 'aria-label': t.saLaunchGoalPlaceholder ?? 'Task goal',
          placeholder: t.saLaunchGoalPlaceholder ?? 'Describe task goal (Enter to dispatch)…',
          onChange: e => { setGoal(e.target.value); setSentNote(false); },
          onKeyDown: e => { if (e.key === 'Enter' && goal.trim()) { e.preventDefault(); launch(); } },
          'data-testid': 'sal-goal-input',
        }),
        h(Button, {
          label: sending ? (t.loading ?? 'Sending…') : `🚀 ${t.saLaunchRunBtn ?? 'Dispatch'}`, small: true, variant: 'primary',
          disabled: sending || !goal.trim() || typeof onSendPrompt !== 'function',
          onClick: launch, testId: 'sal-dispatch-btn',
        })),
      sentNote ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', style: { fontSize: '11.5px', display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'sal-sent-note' },
        h('span', { className: 'as-grow' }, t.saLaunchSent ?? 'Dispatched orchestration brief to Super Agent.'),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setSentNote(false), testId: 'sal-sent-dismiss' })) : null);
  };
}

export function createRunRetryBar({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function RunRetryBar({ t, run, onDone, onClose }) {
    const origBackend = String(run?.backend || '').trim();
    const selectableBackends = (origBackend && origBackend !== 'dsh' && !SAL_BACKENDS.includes(origBackend))
      ? [origBackend, ...SAL_BACKENDS]
      : SAL_BACKENDS;
    const defaultBackend = (origBackend && origBackend !== 'dsh' && selectableBackends.includes(origBackend)) ? origBackend : 'opencode';
    const [backend, setBackend] = useState(defaultBackend);
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [sent, setSent] = useState(null);
    if (!run?.run_id) return null;
    const switched = backend !== origBackend;

    const submit = async e => {
      e?.preventDefault?.();
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const res = await call('agent.retry', {
          run_id: run.run_id,
          backend,
          carry_context: true,
          ...(note.trim() ? { extra_instruction: note.trim() } : {}),
        });
        setSent(res?.run?.run_id || 'ok');
        setNote('');
        await onDone?.();
      } catch (err) {
        setError(err);
      } finally {
        setBusy(false);
      }
    };

    return h('form', {
      onSubmit: submit,
      onKeyDown: e => { if (e.key === 'Escape' && onClose) { e.stopPropagation(); onClose(); } },
      style: { display: 'flex', flexDirection: 'column', gap: '5px', margin: '4px 6px 4px 20px', padding: '6px 8px', borderRadius: '6px', background: 'var(--as-layer)', border: '1px solid var(--as-soft)' },
      'data-testid': `run-retry-bar-${run.run_id}`,
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h('select', {
          className: 'as-input', style: { padding: '2px 6px', fontSize: '11.5px', flex: 'none' },
          'aria-label': t.saLaunchPrimary ?? 'Backend',
          value: backend, onChange: e => setBackend(e.target.value), 'data-testid': `run-retry-backend-${run.run_id}`,
        }, ...selectableBackends.map(b => h('option', { key: b, value: b }, b === origBackend ? `${b} (${t.saRetryOrigTag ?? 'orig'})` : b))),
        h('input', {
          type: 'text', className: 'as-input', style: { flex: '1 1 140px', fontSize: '11.5px', padding: '3px 7px' },
          'aria-label': t.saRetryNotePlaceholder ?? 'Retry hint',
          value: note, onChange: e => setNote(e.target.value),
          placeholder: t.saRetryNotePlaceholder ?? 'Optional hint (carries git diff & failure tail)…',
          'data-testid': `run-retry-note-${run.run_id}`,
        }),
        h(Button, {
          label: busy
            ? (t.saRetryRunningBtn ?? 'Retrying…')
            : `↻ ${switched ? (typeof t.saRetryTakeoverBackend === 'function' ? t.saRetryTakeoverBackend(backend) : (t.saRetryTakeoverBtn ?? `Switch to ${backend}`)) : (t.saRetryBtn ?? 'Retry')}`,
          small: true, variant: 'primary', submit: true, disabled: busy,
          testId: `run-retry-submit-${run.run_id}`,
        }),
        onClose ? h(Button, { label: t.close ?? '✕', ariaLabel: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: `run-retry-close-${run.run_id}` }) : null),
      error ? h(Problem, { t, error }) : null,
      sent ? h('div', { className: 'as-muted', role: 'status', style: { color: 'var(--as-ok)', fontSize: '11.5px' }, 'data-testid': `run-retry-sent-${run.run_id}` },
        typeof t.saRetryDispatched === 'function' ? t.saRetryDispatched(backend, sent) : `Dispatched retry on ${backend} (${sent}).`) : null);
  };
}
