// Live Collaborative Mission Board (mid-flight steer & abort) & Workspace Post-Turn Auto-Check UI.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `mb` / `MB_`.

const MB_CHECK_PRESETS = ['npm test', 'pytest -q', 'go test ./...'];

function mbPhaseLabel(t, mission) {
  const step = `${mission.current_step ?? 1}/${mission.total_steps ?? 1}`;
  const kindLabel = mission.kind === 'review_loop'
    ? (t?.mbKindReviewLoop ?? 'Round')
    : (t?.mbKindPipeline ?? 'Stage');
  const phase = mission.phase ? ` · ${mission.phase}` : '';
  return `${kindLabel} ${step}${phase}`;
}

function mbStateTone(state) {
  if (state === 'running' || state === 'completed' || state === 'approved') return 'ok';
  if (state === 'aborted' || state === 'changes_requested' || state === 'budget_stopped') return 'warn';
  if (state === 'failed' || state === 'error') return 'bad';
  return undefined;
}

export function createMissionBoardCard({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function MissionBoardCard({ t, missions = [], onRefresh }) {
    const [steerOpenId, setSteerOpenId] = useState(null);
    const [steerText, setSteerText] = useState('');
    const [bbOpenId, setBbOpenId] = useState(null);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);

    const list = Array.isArray(missions) ? missions.slice(0, 4) : [];
    if (list.length === 0) return null;

    const sendSteer = async (ev, missionId) => {
      ev?.preventDefault?.();
      const textVal = steerText.trim();
      if (busy || !textVal) return;
      setBusy(`steer:${missionId}`);
      setError(null);
      setNotice(null);
      try {
        const res = await call('mission.steer', { mission_id: missionId, text: textVal });
        const liveCount = Array.isArray(res?.delivered_live_runs) ? res.delivered_live_runs.length : 0;
        setSteerText('');
        setSteerOpenId(null);
        setNotice(typeof t?.mbSteerSent === 'function'
          ? t.mbSteerSent(liveCount)
          : `Injected mid-flight guidance${liveCount > 0 ? ` (${liveCount} live run(s) notified)` : ''}.`);
        await onRefresh?.();
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const abortMission = async missionId => {
      if (busy) return;
      setBusy(`abort:${missionId}`);
      setError(null);
      setNotice(null);
      try {
        await call('mission.abort', { mission_id: missionId, reason: 'operator aborted from workbench' });
        setNotice(t?.mbAbortedNotice ?? 'Mission aborted.');
        await onRefresh?.();
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    return h('div', {
      className: 'as-card',
      style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' },
      'data-testid': 'mb-mission-board',
    },
      h('div', { className: 'as-head', style: { gap: '6px' } },
        h('strong', { style: { fontSize: '12px' } }, `🧭 ${t?.mbTitle ?? 'Collaborative Missions'}`),
        h('span', { className: 'as-chip as-mono' }, String(list.length))),
      error ? h(Problem, { t, error, testId: 'mb-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { fontSize: '11.5px' }, 'data-testid': 'mb-notice' }, notice) : null,
      ...list.map(m => {
        const running = m.state === 'running';
        const bb = Array.isArray(m.blackboard) ? m.blackboard : [];
        const bbOpen = bbOpenId === m.mission_id;
        const steerOpen = steerOpenId === m.mission_id;
        return h('div', {
          key: m.mission_id,
          style: { borderTop: '1px solid var(--as-soft)', paddingTop: '6px', display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-testid': `mb-mission-${m.mission_id}`,
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('span', { className: `as-dot${running ? ' as-pulse' : ''}`, 'data-tone': mbStateTone(m.state) }),
            h('strong', { className: 'as-name', style: { fontSize: '12px', flex: '1 1 120px' }, title: m.title },
              `${m.kind === 'review_loop' ? '🔁' : '⚡'} ${m.title}`),
            h('span', { className: 'as-chip as-mono', 'data-tone': mbStateTone(m.state) }, mbPhaseLabel(t, m)),
            m.branch ? h('span', { className: 'as-chip as-mono' }, `⎇ ${m.branch}`) : null),
          h('div', { className: 'as-actions', style: { gap: '4px' } },
            bb.length > 0 ? h(Button, {
              label: `📋 ${t?.mbBlackboardBtn ?? 'Blackboard'} (${bb.length})`,
              small: true, variant: 'ghost',
              onClick: () => setBbOpenId(bbOpen ? null : m.mission_id),
              testId: `mb-bb-toggle-${m.mission_id}`,
            }) : null,
            running ? h(Button, {
              label: `💬 ${t?.mbSteerBtn ?? 'Steer'}`,
              small: true, variant: steerOpen ? 'primary' : 'ghost',
              onClick: () => { setSteerOpenId(steerOpen ? null : m.mission_id); setError(null); },
              testId: `mb-steer-toggle-${m.mission_id}`,
            }) : null,
            running ? h(Button, {
              label: busy === `abort:${m.mission_id}` ? '…' : `⏹ ${t?.mbAbortBtn ?? 'Abort'}`,
              small: true, danger: true, disabled: Boolean(busy),
              onClick: () => void abortMission(m.mission_id),
              testId: `mb-abort-${m.mission_id}`,
            }) : null,
            m.guidance_count > 0 ? h('span', { className: 'as-muted', style: { fontSize: '11px' } },
              typeof t?.mbGuidanceCount === 'function' ? t.mbGuidanceCount(m.guidance_count) : `${m.guidance_count} steer(s)`) : null),
          m.summary && !running ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, m.summary) : null,
          steerOpen && running ? h('form', {
            onSubmit: ev => void sendSteer(ev, m.mission_id),
            style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '2px' },
            'data-testid': `mb-steer-form-${m.mission_id}`,
          },
            h('input', {
              type: 'text', className: 'as-input', style: { flex: '1 1 auto', fontSize: '12px', padding: '4px 7px' },
              value: steerText, onChange: e => setSteerText(e.target.value),
              placeholder: t?.mbSteerPlaceholder ?? 'Add mid-flight constraint or redirect next round…',
              disabled: Boolean(busy), 'data-testid': 'mb-steer-input',
            }),
            h(Button, {
              label: busy === `steer:${m.mission_id}` ? '…' : (t?.mbSteerSubmit ?? 'Send'),
              small: true, variant: 'primary', submit: true,
              disabled: Boolean(busy) || !steerText.trim(), testId: 'mb-steer-submit',
            })) : null,
          bbOpen && bb.length > 0 ? h('div', {
            className: 'as-note', style: { fontSize: '11.5px', display: 'flex', flexDirection: 'column', gap: '4px' },
            'data-testid': `mb-bb-list-${m.mission_id}`,
          }, ...bb.map((entry, idx) => h('div', {
            key: idx, style: idx > 0 ? { borderTop: '1px solid var(--as-soft)', paddingTop: '4px' } : undefined,
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              entry.round ? h('strong', { className: 'as-mono' }, `R${entry.round}`) : null,
              entry.stage ? h('strong', { className: 'as-mono' }, entry.stage) : null,
              entry.verdict ? h('span', { className: 'as-chip', 'data-tone': entry.verdict === 'approve' || entry.verdict === 'approved' || entry.verdict === 'completed' ? 'ok' : 'warn' }, entry.verdict) : null,
              entry.summary ? h('span', null, entry.summary) : null),
            Array.isArray(entry.issues) && entry.issues.length > 0 ? h('div', {
              className: 'as-mono', style: { fontSize: '11px', marginTop: '2px', opacity: 0.9 },
            }, ...entry.issues.map((iss, j) => h('div', { key: j },
              `[${iss.severity}]${iss.file ? ` ${iss.file}:` : ''} ${iss.detail}`))) : null))) : null);
      }));
  };
}

export function createAutoCheckConfigPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect } = React;

  return function AutoCheckConfigPanel({ t, workspaces = [], fixedWorkspaceId = null, onClose }) {
    const list = Array.isArray(workspaces) ? workspaces : [];
    const [wsId, setWsId] = useState(() => fixedWorkspaceId || list[0]?.workspace_id || '');
    const [loading, setLoading] = useState(false);
    const [enabled, setEnabled] = useState(false);
    const [command, setCommand] = useState('');
    const [maxFix, setMaxFix] = useState(1);
    const [timeoutSec, setTimeoutSec] = useState(45);
    const [inheritedFrom, setInheritedFrom] = useState(null);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [savedMsg, setSavedMsg] = useState(null);
    const [runResult, setRunResult] = useState(null);

    const activeWsId = fixedWorkspaceId || wsId;

    useEffect(() => {
      if (!fixedWorkspaceId && list.length > 0 && !list.some(w => w.workspace_id === wsId)) {
        setWsId(list[0].workspace_id);
      }
    }, [fixedWorkspaceId, list.map(w => w.workspace_id).join(',')]);

    useEffect(() => {
      if (!activeWsId) return undefined;
      let alive = true;
      setLoading(true);
      setError(null);
      setSavedMsg(null);
      setRunResult(null);
      call('workspace.autocheck.get', { workspace_id: activeWsId })
        .then(res => {
          if (!alive || !res) return;
          setEnabled(Boolean(res.enabled));
          setCommand(typeof res.command === 'string' ? res.command : '');
          setMaxFix(Number.isInteger(res.max_auto_fix_rounds) ? res.max_auto_fix_rounds : 1);
          setTimeoutSec(Number.isInteger(res.timeout_sec) ? res.timeout_sec : 45);
          setInheritedFrom(res.inherited ? (res.inherited_from_name || res.inherited_from || 'parent') : null);
        })
        .catch(err => { if (alive) setError(err); })
        .finally(() => { if (alive) setLoading(false); });
      return () => { alive = false; };
    }, [activeWsId]);

    const save = async ev => {
      ev?.preventDefault?.();
      if (busy || !activeWsId) return;
      setBusy('save');
      setError(null);
      setSavedMsg(null);
      try {
        const res = await call('workspace.autocheck.set', {
          workspace_id: activeWsId,
          enabled: enabled && Boolean(command.trim()),
          command: command.trim(),
          timeout_sec: Number(timeoutSec) || 45,
          max_auto_fix_rounds: Number(maxFix),
        });
        setEnabled(Boolean(res?.enabled));
        setCommand(res?.command ?? '');
        setInheritedFrom(null);
        setSavedMsg(t?.acSavedNotice ?? 'Saved post-turn auto-check settings.');
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const runNow = async () => {
      if (busy || !activeWsId || !command.trim()) return;
      setBusy('run');
      setError(null);
      setRunResult(null);
      try {
        const res = await call('workspace.autocheck.run', {
          workspace_id: activeWsId,
          command: command.trim(),
          timeout_sec: Number(timeoutSec) || 45,
        });
        setRunResult(res);
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    if (!activeWsId) {
      return h('div', { className: 'as-note', style: { marginTop: '6px' }, 'data-testid': 'ac-panel' },
        h('div', { className: 'as-muted' }, t?.acNoWorkspace ?? 'Connect a workspace to configure post-turn auto-check.'));
    }

    return h('form', {
      onSubmit: save,
      className: 'as-card',
      style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' },
      'data-testid': 'ac-panel',
    },
      h('div', { className: 'as-head', style: { gap: '6px' } },
        h('strong', { style: { fontSize: '12px' } }, `⚡ ${t?.acTitle ?? 'Post-Turn Auto-Check'}`),
        inheritedFrom ? h('span', { className: 'as-chip' },
          typeof t?.acInheritedBadge === 'function' ? t.acInheritedBadge(inheritedFrom) : `↳ ${inheritedFrom}`) : null,
        h('span', { className: 'as-grow' }),
        onClose ? h(Button, { label: t?.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'ac-close' }) : null),
      h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
        t?.acHint ?? 'Run a fast lint/typecheck/test command after delegated coding turns and auto-heal on failure.'),
      !fixedWorkspaceId && list.length > 1 ? h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
        h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t?.saLaunchWorkspace ?? 'Workspace'}:`),
        h('select', {
          className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '12px' },
          value: activeWsId, onChange: e => setWsId(e.target.value), 'data-testid': 'ac-workspace-select',
        }, ...list.map(w => h('option', { key: w.workspace_id, value: w.workspace_id },
          `${w.name}${w.branch ? ` (⎇ ${w.branch})` : ''}`)))) : null,
      h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox', checked: enabled, disabled: loading || Boolean(busy),
          onChange: e => setEnabled(e.target.checked), 'data-testid': 'ac-enabled-check',
        }),
        h('span', null, t?.acEnabledLabel ?? 'Enable post-turn verification & self-heal')),
      h('input', {
        type: 'text', className: 'as-input as-mono', style: { fontSize: '12px', padding: '4px 7px' },
        value: command, disabled: loading || Boolean(busy),
        onChange: e => { setCommand(e.target.value); if (e.target.value.trim() && !enabled) setEnabled(true); },
        placeholder: t?.acCmdPlaceholder ?? 'e.g. npm test or pytest -q or go test ./...',
        'data-testid': 'ac-command-input',
      }),
      !command.trim() ? h('div', { className: 'as-chips' },
        ...MB_CHECK_PRESETS.map(cmd => h('button', {
          key: cmd, type: 'button', className: 'as-btn as-btn-small as-btn-ghost as-mono',
          onClick: () => { setCommand(cmd); setEnabled(true); },
        }, cmd))) : null,
      h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12px' } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', flex: '1 1 130px' } },
          h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t?.acFixRoundsLabel ?? 'Self-heal'}:`),
          h('select', {
            className: 'as-input', style: { flex: '1 1 auto', padding: '2px 5px', fontSize: '11.5px' },
            value: String(maxFix), onChange: e => setMaxFix(Number(e.target.value)), 'data-testid': 'ac-fix-rounds-select',
          },
            h('option', { value: '0' }, t?.acFixRounds0 ?? '0 (report only)'),
            h('option', { value: '1' }, t?.acFixRounds1 ?? '1 retry'),
            h('option', { value: '2' }, t?.acFixRounds2 ?? '2 retries'))),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', flex: '0 1 110px' } },
          h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t?.acTimeoutLabel ?? 'Timeout'}:`),
          h('select', {
            className: 'as-input', style: { flex: '1 1 auto', padding: '2px 5px', fontSize: '11.5px' },
            value: String(timeoutSec), onChange: e => setTimeoutSec(Number(e.target.value)), 'data-testid': 'ac-timeout-select',
          },
            h('option', { value: '30' }, '30s'),
            h('option', { value: '45' }, '45s'),
            h('option', { value: '90' }, '90s'),
            h('option', { value: '120' }, '120s')))),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: busy === 'save' ? '…' : `💾 ${t?.save ?? 'Save'}`,
          small: true, variant: 'primary', submit: true, disabled: loading || Boolean(busy), testId: 'ac-save-btn',
        }),
        h(Button, {
          label: busy === 'run' ? '…' : `▶ ${t?.acRunNowBtn ?? 'Run check now'}`,
          small: true, variant: 'ghost', disabled: loading || Boolean(busy) || !command.trim(),
          onClick: () => void runNow(), testId: 'ac-run-btn',
        })),
      error ? h(Problem, { t, error, testId: 'ac-error' }) : null,
      savedMsg ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { fontSize: '11.5px' }, 'data-testid': 'ac-saved' }, savedMsg) : null,
      runResult ? h('div', {
        className: 'as-note', 'data-tone': runResult.passed ? 'ok' : 'bad',
        style: { fontSize: '11.5px' }, 'data-testid': 'ac-run-result',
      },
        h('div', null, runResult.passed
          ? `✓ ${t?.acRunPassed ?? 'Passed'} (exit ${runResult.exit_code ?? 0} · ${runResult.duration_ms ?? 0}ms)`
          : `✗ ${t?.acRunFailed ?? 'Failed'} (exit ${runResult.exit_code ?? -1} · ${runResult.duration_ms ?? 0}ms)`),
        runResult.output_tail ? h('pre', {
          className: 'as-mono',
          style: {
            margin: '4px 0 0', padding: '5px 7px', maxHeight: '160px', overflow: 'auto',
            borderRadius: '6px', background: 'var(--as-layer)', border: '1px solid var(--as-soft)',
            fontSize: '11px', whiteSpace: 'pre-wrap',
          },
        }, runResult.output_tail) : null) : null);
  };
}
