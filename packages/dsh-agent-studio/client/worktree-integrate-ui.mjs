// Visual multi-worktree conflict preflight & checkpoint-backed atomic integration panel for Super Agent Workbench.
// Inlined into workspaces-tab.mjs via assets.mjs; prefix top-level helpers with `wti` / `WTI_`.

function wtiFormatNextSteps(t, resume) {
  if (!resume || typeof resume !== 'object') return [];
  if (typeof t?.saNextSteps === 'function') {
    const unread = Array.isArray(resume.unread_terminal_runs) ? resume.unread_terminal_runs : [];
    const prs = Array.isArray(resume.active_prs) ? resume.active_prs : [];
    const steps = t.saNextSteps({
      approvals: Array.isArray(resume.pending_approvals) ? resume.pending_approvals.length : 0,
      running: Array.isArray(resume.running_runs) ? resume.running_runs.length : 0,
      unreadFailed: unread.filter(r => r?.state === 'failed' || r?.state === 'interrupted').length,
      worktrees: Array.isArray(resume.active_worktrees) ? resume.active_worktrees.length : 0,
      failingPrs: prs.filter(p => p?.ci_state === 'failed' || p?.ci_state === 'failing').length,
    });
    if (Array.isArray(steps) && steps.length > 0) return steps;
  }
  return Array.isArray(resume.recommended_next_steps) ? resume.recommended_next_steps : [];
}

function wtiDefaultTargetId(workspaces = []) {
  const nonWt = workspaces.find(w => w && !w.branch);
  return (nonWt ?? workspaces[0])?.workspace_id ?? '';
}

function wtiDefaultSourceIds(workspaces = [], targetId = '') {
  const derived = workspaces.filter(w => w && w.workspace_id !== targetId && Boolean(w.branch)).map(w => w.workspace_id);
  if (derived.length > 0) return derived;
  return workspaces.filter(w => w && w.workspace_id !== targetId).slice(0, 1).map(w => w.workspace_id);
}

export function createWorktreeIntegratePanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect } = React;

  return function WorktreeIntegratePanel({ t, workspaces = [], onDone, onClose }) {
    const list = Array.isArray(workspaces) ? workspaces : [];
    const [targetId, setTargetId] = useState(() => wtiDefaultTargetId(list));
    const [sourceIds, setSourceIds] = useState(() => wtiDefaultSourceIds(list, wtiDefaultTargetId(list)));
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [preflight, setPreflight] = useState(null);
    const [applied, setApplied] = useState(null);

    useEffect(() => {
      if (!list.some(w => w.workspace_id === targetId)) {
        const nextTarget = wtiDefaultTargetId(list);
        setTargetId(nextTarget);
        setSourceIds(wtiDefaultSourceIds(list, nextTarget));
      }
    }, [list.map(w => w.workspace_id).join(',')]);

    const toggleSource = id => {
      setPreflight(null);
      setApplied(null);
      setSourceIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
    };

    const changeTarget = next => {
      setTargetId(next);
      setPreflight(null);
      setApplied(null);
      setSourceIds(prev => prev.filter(id => id !== next));
    };

    const runIntegrate = async dryRun => {
      if (busy || !targetId || sourceIds.length === 0) return;
      setBusy(dryRun ? 'preflight' : 'apply');
      setError(null);
      try {
        const res = await call('workspace.worktree.integrate', {
          target_workspace_id: targetId,
          source_workspace_ids: sourceIds,
          dry_run: dryRun,
        });
        if (dryRun) {
          setPreflight(res);
          setApplied(null);
        } else {
          setApplied(res);
          setPreflight(null);
          await onDone?.();
        }
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const candidates = list.filter(w => w.workspace_id !== targetId);
    if (list.length < 2) {
      return h('div', { className: 'as-note', style: { marginTop: '6px' }, 'data-testid': 'wti-panel' },
        h('div', { className: 'as-muted' }, t.saIntegrateNeedTwo ?? 'Connect at least 2 workspaces (target + 1 derived worktree) to integrate patches.'));
    }

    return h('div', { className: 'as-card', style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' }, 'data-testid': 'wti-panel' },
      h('div', { className: 'as-head' },
        h('strong', { style: { fontSize: '12px' } }, `🔀 ${t.saIntegrateBtn ?? 'Integrate worktrees'}`),
        h('span', { className: 'as-grow' }),
        onClose ? h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'wti-close' }) : null),
      h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
        h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.saIntegrateTarget ?? 'Target'}:`),
        h('select', {
          className: 'as-input', style: { flex: '1 1 auto', padding: '2px 6px', fontSize: '12px' },
          value: targetId, onChange: e => changeTarget(e.target.value), 'data-testid': 'wti-target-select',
        }, ...list.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.name}${w.branch ? ` (⎇ ${w.branch})` : ''}`)))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('span', { className: 'as-muted', style: { fontSize: '11.5px' } }, `${t.saIntegrateSources ?? 'Source worktrees'}:`),
        h('div', { className: 'as-chips' },
          ...candidates.map(w => {
            const checked = sourceIds.includes(w.workspace_id);
            return h('label', {
              key: w.workspace_id, className: 'as-chip', style: { cursor: 'pointer', gap: '4px' },
              'data-tone': checked ? 'ok' : undefined,
            },
              h('input', { type: 'checkbox', checked, onChange: () => toggleSource(w.workspace_id) }),
              `${w.name}${w.branch ? ` · ⎇ ${w.branch}` : ''}`);
          }))),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: busy === 'preflight' ? '…' : `🔍 ${t.saIntegratePreflight ?? 'Preflight check'}`,
          small: true, disabled: Boolean(busy) || !targetId || sourceIds.length === 0,
          onClick: () => runIntegrate(true), testId: 'wti-preflight-btn',
        }),
        h(Button, {
          label: busy === 'apply' ? '…' : `✓ ${t.saIntegrateApply ?? 'Apply with checkpoint'}`,
          small: true, variant: 'primary',
          disabled: Boolean(busy) || !preflight?.can_apply_cleanly,
          onClick: () => runIntegrate(false), testId: 'wti-apply-btn',
        })),
      error ? h(Problem, { t, error, testId: 'wti-error' }) : null,
      preflight ? h('div', { className: 'as-note', 'data-tone': preflight.can_apply_cleanly ? 'ok' : 'bad', 'data-testid': 'wti-preflight-result' },
        h('div', null, preflight.can_apply_cleanly
          ? (typeof t.saIntegrateClean === 'function' ? t.saIntegrateClean(preflight.total_files ?? 0) : `${t.saIntegrateClean ?? 'Ready to apply cleanly'} (${preflight.total_files ?? 0} files)`)
          : (typeof t.saIntegrateOverlap === 'function' ? t.saIntegrateOverlap(preflight.overlaps?.length ?? 0, preflight.conflicts?.length ?? 0) : `${t.saIntegrateOverlap ?? 'Conflicts or overlapping files detected'} (${preflight.overlaps?.length ?? 0} overlaps, ${preflight.conflicts?.length ?? 0} conflicts)`)),
        Array.isArray(preflight.overlaps) && preflight.overlaps.length > 0
          ? h('div', { className: 'as-mono', style: { fontSize: '11px', marginTop: '3px' } },
              preflight.overlaps.slice(0, 6).map(o => `${o.path} (${o.workspace_ids.length}×)`).join(', ')) : null,
        Array.isArray(preflight.per_worktree) && preflight.per_worktree.length > 0
          ? h('div', { className: 'as-muted as-mono', style: { fontSize: '11px', marginTop: '3px' } },
              preflight.per_worktree.map(w => `${w.name}: ${w.files?.length ?? 0}f ${w.check_ok ? '✓' : '✗'}`).join(' · ')) : null) : null,
      applied ? h('div', { className: 'as-note', 'data-tone': 'ok', 'data-testid': 'wti-applied-result' },
        typeof t.saIntegrateDone === 'function'
          ? t.saIntegrateDone(applied.applied_files?.length ?? 0, applied.backup_checkpoint?.short_oid ?? '')
          : `${t.saIntegrateDone ?? 'Integrated cleanly'}: ${(applied.applied_files?.length ?? 0)} files${applied.backup_checkpoint?.short_oid ? ` · checkpoint ${applied.backup_checkpoint.short_oid}` : ''}`) : null);
  };
}

export function createSuperAgentFleetCard({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;
  const WorktreeIntegratePanel = createWorktreeIntegratePanel({ React, call, Button, Problem });

  return function SuperAgentFleetCard({ t, fleet, resume, runScope, onScopeChange, onOpenWorkspace, onSendPrompt, onRefresh }) {
    const [showIntegrate, setShowIntegrate] = useState(false);
    if (!fleet) return null;
    const wsList = Array.isArray(fleet.workspaces) ? fleet.workspaces : [];
    const nextSteps = wtiFormatNextSteps(t, resume);
    const canIntegrate = wsList.length >= 2;
    const fleetRunCount = Array.isArray(resume?.recent_runs) ? resume.recent_runs.length : null;

    const triggerResume = () => {
      if (typeof onSendPrompt !== 'function') return;
      void onSendPrompt(t.saResumePrompt ?? 'Please call studio_super_agent_resume to inspect active/unread runs, pending approvals, and derived worktrees, summarize current progress, and continue or propose next steps.', 'queue');
    };

    return h(React.Fragment, null,
      h('div', { className: 'as-card', style: { padding: '8px 10px', marginBottom: '6px', gap: '6px' }, 'data-testid': 'wb-super-agent-fleet' },
        h('div', { className: 'as-head', style: { gap: '6px' } },
          h('div', { className: 'as-seg' },
            h(Button, { label: t.saScopeSession ?? 'Session', small: true, pressed: runScope === 'session', onClick: () => onScopeChange('session'), testId: 'sa-scope-session' }),
            h(Button, { label: `${t.saScopeFleet ?? 'Fleet'}${fleetRunCount !== null ? ` (${fleetRunCount})` : ''}`, small: true, pressed: runScope === 'fleet', onClick: () => onScopeChange('fleet'), testId: 'sa-scope-fleet' })),
          h('span', { className: 'as-grow' }),
          canIntegrate ? h(Button, {
            label: `🔀 ${t.saIntegrateBtn ?? 'Integrate'}`, small: true, variant: showIntegrate ? 'primary' : 'ghost',
            onClick: () => setShowIntegrate(v => !v), testId: 'sa-toggle-integrate',
          }) : null,
          typeof onSendPrompt === 'function' && nextSteps.length > 0 ? h(Button, {
            label: `↻ ${t.saResumeBtn ?? 'Resume pending'}`, small: true, variant: 'ghost',
            onClick: triggerResume, testId: 'sa-resume-prompt-btn',
          }) : null),
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-chip', 'data-tone': fleet.hosts_ready > 0 ? 'ok' : 'warn' }, t.cockpitSuperAgentHosts ? t.cockpitSuperAgentHosts(fleet.hosts_ready, fleet.hosts_total) : `${fleet.hosts_ready}/${fleet.hosts_total} hosts`),
          h('span', { className: 'as-chip' }, t.cockpitSuperAgentWorkspaces ? t.cockpitSuperAgentWorkspaces(fleet.workspaces_connected, fleet.sandboxes_connected) : `${fleet.workspaces_connected} envs`),
          h('span', { className: 'as-chip as-mono' }, t.cockpitSuperAgentSlots ? t.cockpitSuperAgentSlots(fleet.active_runs, fleet.max_concurrent_runs) : `Slots ${fleet.active_runs}/${fleet.max_concurrent_runs}`),
          h('span', { className: 'as-chip as-mono', 'data-tone': fleet.hard_budget_reached ? 'bad' : (fleet.soft_budget_reached ? 'warn' : undefined) }, `$${Number(fleet.fleet_cost_usd ?? 0).toFixed(2)} / $${Number(fleet.hard_cost_usd ?? 25)}`)),
        wsList.length > 0 ? h('div', { className: 'as-chips' },
          ...wsList.map(w => h('button', {
            key: w.workspace_id, type: 'button', className: 'as-btn as-btn-small as-btn-ghost',
            title: `${w.host_name ? `${w.host_name} / ` : ''}${w.name}${w.branch ? ` (${w.branch})` : ''}`,
            disabled: !w.dsh_workspace_id || !onOpenWorkspace,
            onClick: () => onOpenWorkspace?.(w),
          }, `${w.kind === 'sandbox' ? '🔒 ' : '📁 '}${w.name}${w.branch ? ` · ⎇ ${w.branch}` : ''}`))) : null,
        nextSteps.length > 0 ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'sa-next-steps' },
          nextSteps.slice(0, 2).join(' · ')) : null),
      showIntegrate ? h(WorktreeIntegratePanel, { t, workspaces: wsList, onDone: onRefresh, onClose: () => setShowIntegrate(false) }) : null);
  };
}
