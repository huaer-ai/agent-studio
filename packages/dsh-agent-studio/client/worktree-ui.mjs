// Inline Worktree Settle Drawer for WorkspacesTab (M2 Part 2; inlined into /agent-studio-assets/workspaces-tab.mjs).

export function createWorktreeSettleDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function WorktreeSettleDrawer({ t, workspace, refreshTick = 0, onDone, onClose }) {
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [busyAction, setBusyAction] = useState(null);
    const [message, setMessage] = useState(null);
    const [prBinding, setPrBinding] = useState(null);
    const [prInput, setPrInput] = useState('');
    const alive = useRef(true);
    const ctrlRef = useRef(null);
    const prSeqRef = useRef(0);

    const loadPrBinding = async () => {
      const seq = ++prSeqRef.current;
      try {
        const list = await call('pr.list', { environment_id: workspace.workspace_id });
        if (alive.current && prSeqRef.current === seq) setPrBinding(Array.isArray(list) ? (list[0] ?? null) : null);
      } catch (err) { void err; }
    };

    const loadStatus = async () => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      setLoading(true);
      setError(null);
      try {
        const res = await call('workspace.worktree.status', { workspace_id: workspace.workspace_id }, { signal: ctrl?.signal });
        if (alive.current && !ctrl?.signal?.aborted) setStatus(res);
      } catch (err) {
        if (alive.current && !ctrl?.signal?.aborted) setError(err);
      } finally {
        if (alive.current && !ctrl?.signal?.aborted) setLoading(false);
      }
      void loadPrBinding();
    };

    useEffect(() => {
      alive.current = true;
      setStatus(null); setPrBinding(null); setError(null); setMessage(null);
      void loadStatus();
      return () => { alive.current = false; prSeqRef.current += 1; ctrlRef.current?.abort(); };
    }, [workspace.workspace_id]);
    useEffect(() => { if (refreshTick) void loadStatus(); }, [refreshTick]);

    const runSettle = async (action, extra = {}) => {
      if (busyAction) return;
      if (action === 'discard_and_remove') {
        const prompt = t.worktreeConfirmDiscard
          ? t.worktreeConfirmDiscard(workspace.name, workspace.worktree?.branch ?? '')
          : `Discard all uncommitted and unpushed changes in "${workspace.name}" and permanently remove this managed copy?`;
        if (!globalThis.confirm(prompt)) return;
      }
      setBusyAction(action);
      setError(null);
      setMessage(null);
      try {
        const res = await call('workspace.worktree.settle', { workspace_id: workspace.workspace_id, action, ...extra });
        if (!alive.current) return;
        if (res?.removed) {
          await onDone();
          onClose?.();
          return;
        }
        setMessage(t.worktreePushed ? t.worktreePushed(res.branch ?? workspace.worktree?.branch ?? '') : `Pushed branch ${res.branch ?? ''}.`);
        await loadStatus();
        await onDone();
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusyAction(null);
      }
    };

    const runPrAction = async (key, method, payload) => {
      if (busyAction) return false;
      setBusyAction(key);
      setError(null);
      try {
        await call(method, payload);
        if (alive.current) await loadPrBinding();
        return true;
      } catch (err) {
        if (alive.current) setError(err);
        return false;
      } finally {
        if (alive.current) setBusyAction(null);
      }
    };

    const wt = workspace.worktree ?? {};
    const hasUpstream = status ? status.has_upstream === true : wt.has_upstream === true;
    const dirty = status?.dirty === true;
    const tampered = status?.tampered === true;
    const commits = Array.isArray(status?.commits) ? status.commits : [];

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }, 'data-testid': 'worktree-settle-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, typeof t.worktreeSettleTitle === 'function' ? t.worktreeSettleTitle(wt.branch ?? '') : (t.worktreeSettleTitle ?? `Worktree · ${wt.branch ?? ''}`)),
        wt.mode ? h('span', { className: 'as-chip as-mono', 'data-testid': 'worktree-mode' }, wt.mode) : null,
        status?.execution_location ? h('span', { className: 'as-chip as-mono', 'data-testid': 'worktree-exec-loc' }, status.execution_location) : null,
        h(Button, { label: t.refresh ?? 'Refresh', small: true, disabled: loading || Boolean(busyAction), onClick: loadStatus, testId: 'worktree-refresh' }),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'worktree-close' })),
      wt.parent_repo_root ? h('div', { className: 'as-muted as-mono', 'data-testid': 'worktree-parent-repo' }, `${wt.parent_repo_root} (${wt.base_ref ?? 'HEAD'})`) : null,
      loading && !status ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…') : null,
      error ? h(Problem, { t, error, testId: 'worktree-error' }) : null,
      message ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'worktree-message' }, message) : null,
      tampered ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'worktree-tampered' }, status.tamper_reason || 'Worktree .git structure was tampered; use Discard & force remove to clean up safely without invoking git.') : null,
      !hasUpstream ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'worktree-no-upstream' }, t.errors?.['worktree-no-upstream'] ?? 'This worktree was created from a local repository without a remote upstream; configure a remote or export patches manually.') : null,
      status ? h('div', { className: 'as-chips', 'data-testid': 'worktree-summary' },
        h('span', { className: 'as-chip', 'data-tone': dirty ? 'warn' : 'ok' }, dirty
          ? (t.wtStatusDirty ? t.wtStatusDirty(status.staged ?? 0, status.unstaged ?? 0, status.untracked ?? 0) : `dirty (${status.staged ?? 0} staged, ${status.unstaged ?? 0} modified, ${status.untracked ?? 0} untracked)`)
          : (t.wtStatusClean ?? 'clean')),
        h('span', { className: 'as-chip', 'data-tone': (status.ahead ?? 0) > 0 ? 'ok' : undefined }, t.wtAhead ? t.wtAhead(status.ahead ?? 0) : `${status.ahead ?? 0} ahead`),
        (status.behind ?? 0) > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.wtBehind ? t.wtBehind(status.behind) : `${status.behind} behind`) : null) : null,
      commits.length > 0 ? h('div', { className: 'as-scroll', style: { maxHeight: '140px' }, 'data-testid': 'worktree-commits' },
        ...commits.map(c => h('div', { key: c.hash, className: 'as-list-row' },
          h('code', { className: 'as-mono' }, c.short),
          h('span', { className: 'as-grow' }, c.subject)))) : null,
      h('div', { className: 'as-actions' },
        h(Button, {
          label: busyAction === 'push' ? (t.loading ?? 'Pushing…') : (t.worktreePush ?? 'Push branch'),
          small: true, variant: 'primary',
          disabled: Boolean(busyAction) || !hasUpstream || tampered,
          onClick: () => runSettle('push'),
          testId: 'worktree-push',
        }),
        h(Button, {
          label: busyAction === 'push_and_remove' ? (t.loading ?? 'Working…') : (t.worktreePushRemove ?? 'Push & remove'),
          small: true,
          disabled: Boolean(busyAction) || !hasUpstream || dirty || tampered,
          onClick: () => runSettle('push_and_remove'),
          testId: 'worktree-push-remove',
        }),
        h(Button, {
          label: busyAction === 'discard_and_remove' ? (t.loading ?? 'Removing…') : (t.worktreeDiscardRemove ?? 'Discard & force remove'),
          small: true, danger: true,
          disabled: Boolean(busyAction),
          onClick: () => runSettle('discard_and_remove', { force_remove: true }),
          testId: 'worktree-discard-remove',
        })),
      h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'pr-reactions-section' },
        h('div', { className: 'as-head' },
          h('strong', { className: 'as-title as-grow' }, prBinding ? `PR #${prBinding.pr_number} · ${prBinding.state}` : (t.prReactionsTitle ?? 'PR Auto-Reactions')),
          prBinding ? h('span', { className: 'as-chip as-mono', 'data-testid': 'pr-budget-chip' }, `${prBinding.auto_rounds_used}/${prBinding.max_auto_rounds}`) : null,
          prBinding ? h('span', { className: 'as-chip', 'data-tone': prBinding.ci_state === 'passing' ? 'ok' : prBinding.ci_state === 'failing' ? 'bad' : undefined, 'data-testid': 'pr-ci-chip' }, `CI: ${prBinding.ci_state}`) : null),
        prBinding?.error_code ? h('div', { className: 'as-muted', 'data-testid': 'pr-error-code' }, t.errors?.[prBinding.error_code] ?? prBinding.error_code) : null,
        prBinding ? h('div', { className: 'as-actions' },
          h(Button, { label: t.prSyncBtn ?? 'Sync', small: true, disabled: Boolean(busyAction), testId: 'pr-sync-now', onClick: () => runPrAction('pr-sync', 'pr.sync_now', { binding_id: prBinding.binding_id }) }),
          prBinding.state === 'awaiting_human' ? h(Button, { label: t.prTriggerFixBtn ?? 'Trigger fix', small: true, variant: 'primary', disabled: Boolean(busyAction), testId: 'pr-trigger-fix', onClick: () => runPrAction('pr-fix', 'pr.trigger_fix', { binding_id: prBinding.binding_id }) }) : null,
          prBinding.auto_rounds_used >= prBinding.max_auto_rounds ? h(Button, { label: t.prResetBudgetBtn ?? 'Reset budget', small: true, disabled: Boolean(busyAction), testId: 'pr-reset-budget', onClick: () => runPrAction('pr-reset', 'pr.reset_budget', { binding_id: prBinding.binding_id }) }) : null,
          prBinding.state === 'paused'
            ? h(Button, { label: t.prResumeBtn ?? 'Resume', small: true, disabled: Boolean(busyAction), testId: 'pr-resume', onClick: () => runPrAction('pr-resume', 'pr.resume', { binding_id: prBinding.binding_id }) })
            : h(Button, { label: t.prPauseBtn ?? 'Pause', small: true, disabled: Boolean(busyAction), testId: 'pr-pause', onClick: () => runPrAction('pr-pause', 'pr.pause', { binding_id: prBinding.binding_id }) }),
          h(Button, { label: t.prUnbindBtn ?? 'Unbind', small: true, variant: 'ghost', disabled: Boolean(busyAction), testId: 'pr-unbind', onClick: () => runPrAction('pr-unbind', 'pr.unbind', { binding_id: prBinding.binding_id }) }))
          : h('div', { className: 'as-actions' },
            h('input', { className: 'as-input as-grow', value: prInput, placeholder: t.prInputPlaceholder ?? 'PR URL or #number', onChange: e => setPrInput(e.target.value), 'data-testid': 'pr-bind-input' }),
            h(Button, {
              label: busyAction === 'pr-bind' ? (t.loading ?? 'Binding…') : (t.prTrackBtn ?? 'Track PR'), small: true,
              disabled: Boolean(busyAction) || (!hasUpstream && !/^https:\/\//i.test(prInput.trim())), testId: 'pr-bind-submit',
              onClick: async () => {
                const trimmed = prInput.trim();
                const payload = { environment_id: workspace.workspace_id };
                if (/^#?\d+$/.test(trimmed)) payload.pr_number = Number(trimmed.replace(/^#/, ''));
                else if (trimmed) payload.pr_url = trimmed;
                const ok = await runPrAction('pr-bind', 'pr.bind', payload);
                if (ok && alive.current) setPrInput('');
              },
            }))));
  };
}

/** Preview-then-remove batch cleanup bar for completed clean managed worktrees (v0.7 D6-B). */
export function createWorktreePruneBar({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useRef = init => ({ current: init }), useEffect = () => {} } = React;

  return function WorktreePruneBar({ t, hostId = '', onDone }) {
    const [busy, setBusy] = useState(false);
    const [preview, setPreview] = useState(null);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const previewSeqRef = useRef(0);
    useEffect(() => { alive.current = true; return () => { alive.current = false; previewSeqRef.current += 1; }; }, []);
    useEffect(() => { previewSeqRef.current += 1; setPreview(null); setResult(null); setError(null); }, [hostId]);

    const runPreview = async () => {
      const seq = ++previewSeqRef.current;
      setBusy(true); setError(null); setResult(null);
      try {
        const res = await call('workspace.worktree.batch_remove', { ...(hostId ? { host_id: hostId } : {}), dry_run: true });
        if (alive.current && previewSeqRef.current === seq) setPreview(res);
      } catch (err) {
        if (alive.current && previewSeqRef.current === seq) setError(err);
      } finally {
        if (alive.current && previewSeqRef.current === seq) setBusy(false);
      }
    };

    const runConfirm = async () => {
      const ids = (preview?.eligible ?? []).map(e => e.workspace_id);
      if (ids.length === 0) return;
      setBusy(true); setError(null);
      try {
        const res = await call('workspace.worktree.batch_remove', { workspace_ids: ids, dry_run: false });
        if (alive.current) { setPreview(null); setResult(res); }
        await onDone?.();
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setBusy(false);
      }
    };

    const eligible = preview?.eligible ?? [];
    const skipped = preview?.skipped ?? [];
    const failed = result?.failed ?? [];
    const removedCount = result?.removed?.length ?? 0;
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'worktree-prune-bar' },
      h('div', { className: 'as-actions' },
        h(Button, { label: t.worktreePruneBtn ?? 'Clean completed worktrees', small: true, variant: 'ghost', disabled: busy, onClick: runPreview, testId: 'worktree-prune-scan' }),
        preview ? h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', disabled: busy, onClick: () => setPreview(null), testId: 'worktree-prune-cancel' }) : null),
      error ? h(Problem, { t, error, testId: 'worktree-prune-error' }) : null,
      result ? h('div', { className: 'as-note', 'data-tone': failed.length > 0 ? (removedCount === 0 ? 'bad' : 'warn') : 'ok', role: 'status', 'data-testid': 'worktree-prune-result' },
        h('div', null, t.worktreePruneDone ? t.worktreePruneDone(removedCount) : `Removed ${removedCount} worktree(s).`),
        failed.length > 0 ? h('div', { className: 'as-muted', 'data-testid': 'worktree-prune-failed' },
          failed.map(f => `${f.name ?? f.workspace_id}: ${f.code ?? f.error ?? 'failed'}`).join('; ')) : null) : null,
      preview ? h('div', { className: 'as-note', 'data-tone': eligible.length > 0 ? 'warn' : undefined, 'data-testid': 'worktree-prune-preview' },
        h('div', null, eligible.length > 0
          ? (t.worktreePrunePreview ? t.worktreePrunePreview(eligible.length) : `Ready to remove ${eligible.length} clean worktree(s).`)
          : (t.worktreePruneNone ?? 'No clean completed managed worktrees to prune.')),
        skipped.length > 0 ? h('div', { className: 'as-muted' },
          t.worktreePruneSkipped ? t.worktreePruneSkipped(skipped.length) : `Skipped ${skipped.length} (active, dirty, or unpushed).`) : null,
        eligible.length > 0 ? h('div', { className: 'as-actions', style: { marginTop: '6px' } },
          ...eligible.map(e => h('span', { key: e.workspace_id, className: 'as-chip as-mono' }, `${e.name} (${e.branch})`)),
          h(Button, {
            label: t.worktreePruneConfirm ? t.worktreePruneConfirm(eligible.length) : `Remove ${eligible.length} clean worktree(s)`,
            small: true, danger: true, disabled: busy, onClick: runConfirm, testId: 'worktree-prune-confirm',
          })) : null) : null);
  };
}

/** 1-click parallel Git Worktree / Sandbox Clone spawner + v1.9 Handoff from any connected workspace (v1.0/v1.9). */
export function createWorktreeSpawnDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function WorktreeSpawnDrawer({ t, workspace, sessionId = '', onDone, onClose, openSession }) {
    const [branch, setBranch] = useState('');
    const [baseRef, setBaseRef] = useState('');
    const [handoff, setHandoff] = useState(false);
    const [cleanSource, setCleanSource] = useState(false);
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const [created, setCreated] = useState(null);
    const [handoffMeta, setHandoffMeta] = useState(null);
    const [error, setError] = useState(null);
    const [siblings, setSiblings] = useState([]);
    const alive = useRef(true);
    const parentRoot = workspace?.worktree?.parent_repo_root || workspace?.remote_root || '';

    useEffect(() => {
      alive.current = true;
      if (!workspace?.workspace_id || !parentRoot || typeof call !== 'function') return () => { alive.current = false; };
      let cancelled = false;
      void Promise.resolve(call('workspace.list', { host_id: workspace.host_id }))
        .then(res => {
          if (cancelled || !alive.current) return;
          const items = Array.isArray(res) ? res : (Array.isArray(res?.workspaces) ? res.workspaces : []);
          const matched = items.filter(w =>
            w && w.workspace_id !== workspace.workspace_id && w.worktree
            && !w.tombstone && w.state !== 'removed'
            && w.host_id === workspace.host_id
            && (w.worktree.parent_repo_root === parentRoot || w.worktree.parent_workspace_id === workspace.workspace_id)
          );
          setSiblings(matched);
        })
        .catch(err => { console.debug?.('agent-studio: worktree sibling lookup skipped:', err?.message ?? err); });
      return () => { cancelled = true; alive.current = false; };
    }, [workspace?.workspace_id, workspace?.host_id, parentRoot, created?.workspace_id]);

    const submit = async ev => {
      ev?.preventDefault?.();
      if (busy) return;
      const targetWsId = workspace.workspace_id;
      setBusy(true); setError(null); setHandoffMeta(null);
      try {
        const cleanBranch = branch.trim();
        const cleanBase = baseRef.trim();
        if (handoff) {
          const res = await call('worktree.handoff', {
            workspace_id: targetWsId,
            ...(cleanBranch ? { branch: cleanBranch } : {}),
            ...(cleanBase ? { base_ref: cleanBase } : {}),
            transfer_changes: true,
            clean_source: cleanSource,
            ...(sessionId ? { session_id: sessionId } : {}),
            ...(note.trim() ? { note: note.trim() } : {}),
          });
          if (!alive.current) return;
          setCreated(res?.workspace ?? null);
          setHandoffMeta(res ?? null);
        } else {
          const parentRoot = workspace.worktree?.parent_repo_root || workspace.remote_root;
          const stem = workspace.name.replace(/-wt-[a-z0-9._-]+$/i, '');
          const slug = cleanBranch
            ? cleanBranch.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(-28)
            : `wt-${Math.random().toString(36).slice(2, 6)}`;
          const ws = await call('workspace.create', {
            host_id: workspace.host_id,
            root: parentRoot,
            name: `${stem}-${slug}`.slice(0, 96),
            kind: workspace.kind ?? 'host',
            ...(workspace.kind === 'sandbox' && workspace.image ? { image: workspace.image } : {}),
            worktree: {
              ...(cleanBranch ? { branch: cleanBranch } : {}),
              ...(cleanBase ? { base_ref: cleanBase } : {}),
            },
          });
          if (!alive.current) return;
          setCreated(ws);
        }
        if (alive.current) setBusy(false);
        void Promise.resolve(onDone?.()).catch(err => console.warn('agent-studio: worktree refresh warning', err));
      } catch (err) {
        if (alive.current) { setError(err); setBusy(false); }
      }
    };

    const transferredCount = Array.isArray(handoffMeta?.transferred_files) ? handoffMeta.transferred_files.length : 0;
    const setupRunsCount = Array.isArray(handoffMeta?.setup_runs) ? handoffMeta.setup_runs.length
      : (Array.isArray(created?.setup_runs) ? created.setup_runs.length : 0);

    return h('form', {
      className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' },
      'data-testid': 'worktree-spawn-drawer', onSubmit: submit,
    },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, `🌿 ${t.worktreeSpawnTitle ?? 'Spawn isolated Git worktree / sandbox clone'}`),
        h('span', { className: 'as-chip as-mono' }, workspace.kind === 'sandbox' ? 'sandbox-clone (--network none)' : 'git-worktree'),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'worktree-spawn-close' })),
      h('div', { className: 'as-grid-2' },
        h('input', {
          className: 'as-input as-mono', value: branch,
          placeholder: t.worktreeSpawnBranch ?? 'Task branch (e.g. feat/refactor, blank = auto)',
          onChange: e => setBranch(e.target.value), 'data-testid': 'worktree-spawn-branch',
        }),
        h('input', {
          className: 'as-input as-mono', value: baseRef,
          placeholder: t.worktreeSpawnBase ?? 'Base ref (optional, e.g. main)',
          onChange: e => setBaseRef(e.target.value), 'data-testid': 'worktree-spawn-base',
        })),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: handoff, onChange: e => setHandoff(e.target.checked), 'data-testid': 'worktree-handoff-toggle' }),
        t.worktreeHandoffToggle ?? 'Carry uncommitted changes & session context (Handoff)'),
      handoff ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingLeft: '18px' } },
        h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: cleanSource, onChange: e => setCleanSource(e.target.checked), 'data-testid': 'worktree-handoff-clean' }),
          t.worktreeHandoffClean ?? 'Reset source workspace after auto-checkpoint (undoable)'),
        h('input', {
          className: 'as-input', value: note,
          placeholder: t.worktreeHandoffNote ?? 'Optional handoff note for the new worktree agent…',
          onChange: e => setNote(e.target.value), 'data-testid': 'worktree-handoff-note',
        })) : null,
      error ? h(Problem, { t, error, testId: 'worktree-spawn-error' }) : null,
      created ? h('div', { className: 'as-head', style: { flexWrap: 'wrap' }, 'data-testid': 'worktree-spawn-created' },
        h('span', { className: 'as-chip', 'data-tone': 'ok' }, `✓ ${created.name}${created.worktree?.branch ? ` (⎇ ${created.worktree.branch})` : ''}`),
        handoffMeta ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'worktree-handoff-summary' },
          typeof t.worktreeHandoffDone === 'function' ? t.worktreeHandoffDone(transferredCount, handoffMeta.checkpoint_backup_id) : `Transferred ${transferredCount} file(s) · Context ready`) : null,
        setupRunsCount > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'worktree-setup-hooks-badge' },
          `⚡ ${typeof t.worktreeSetupHooksRunning === 'function' ? t.worktreeSetupHooksRunning(setupRunsCount) : `Running ${setupRunsCount} setup hook(s)`}`) : null,
        openSession && created.dsh_workspace_id ? h(Button, {
          label: t.openSession, small: true, variant: 'primary',
          onClick: () => { onClose?.(); openSession(created); }, testId: 'worktree-spawn-open-session',
        }) : null) : null,
      h('div', { className: 'as-actions' },
        h(Button, {
          label: busy ? (t.opening ?? 'Creating…') : (handoff ? `🚀 ${t.worktreeHandoffSubmit ?? 'Handoff to worktree'}` : `🌿 ${t.worktreeSpawnCreate ?? 'Create worktree'}`),
          small: true, variant: 'primary', submit: true, disabled: busy, testId: 'worktree-spawn-submit',
        })),
      siblings.length > 0 ? h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '6px', borderTop: '1px solid var(--as-soft)' },
        'data-testid': 'worktree-spawn-existing',
      },
        h('div', { className: 'as-muted', style: { fontSize: '11.5px', fontWeight: 550 } },
          typeof t.worktreeExistingTitle === 'function' ? t.worktreeExistingTitle(siblings.length) : `Active derived worktrees (${siblings.length})`),
        ...siblings.map(w => h('div', {
          key: w.workspace_id, className: 'as-list-row',
          style: { alignItems: 'center', gap: '6px' },
          'data-testid': `worktree-existing-${w.workspace_id}`,
        },
          h('span', { className: 'as-mono as-grow', style: { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: w.remote_root || w.name },
            `🌿 ${w.name}${w.worktree?.branch ? ` · ⎇ ${w.worktree.branch}` : ''}`),
          openSession && w.dsh_workspace_id ? h(Button, {
            label: t.openSession ?? 'Open session', small: true, variant: 'ghost',
            onClick: () => { onClose?.(); openSession(w); }, testId: `worktree-existing-open-${w.workspace_id}`,
          }) : null))) : null);
  };
}
