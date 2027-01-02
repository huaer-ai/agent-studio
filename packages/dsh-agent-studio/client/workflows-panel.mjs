// Business Layer 2 Declarative Playbooks & Detached Async Workflows UI (Q15, Q16, Q17).
// Inlined into /agent-studio-assets/profiles-tab.mjs via autopilot-tab.mjs; top-level names use `wf` / `WF_` prefix.
import { createPlaybookBuilder, pbbStripServerFields } from './playbook-builder.mjs';

const WF_DRIFT_CODES = new Set(['checkpoint-head-drift', 'checkpoint-head-unverified', 'checkpoint-branch-drift']);

function wfStageTasks(tasks) {
  if (Array.isArray(tasks)) return tasks;
  if (!tasks || typeof tasks !== 'object') return [];
  return Object.entries(tasks).filter(([k, v]) => !k.startsWith('__') && v && typeof v === 'object').map(([k, v]) => ({ task_id: v.task_id || k, ...v }));
}

const WF_EXAMPLE_PLAYBOOK = Object.freeze({
  schema_version: 1,
  playbook_id: 'custom-feature-review',
  name: 'Feature Implement + :ro Verify Loop + Sign-Off',
  description: 'Declarative workflow template with structured outputs, bounded :ro verification loop, and overnight human gate.',
  roles: {
    coder: { backend: 'claude-code', prompt_prefix: 'Implement cleanly with unit tests.', read_only: false },
    reviewer: { backend: 'codex', prompt_prefix: 'Verify diff read-only and emit <verifier_verdict>.', read_only: true },
  },
  stages: [
    { id: 'implement', name: 'Implement', kind: 'agent', role: 'coder', outputs: ['change_summary'], prompt_template: 'Goal: {{goal}}\nScope: {{input.scope}}', on_failure: 'retry_stage', max_retries: 1, timeout_sec: 1800, depends_on: [] },
    { id: 'verify', name: 'Verify :ro', kind: 'verify_ro', role: 'reviewer', prompt_template: 'Verify {{goal}}\nArtifact: {{artifact.change_summary}}', on_reject_stage: 'implement', max_revision_rounds: 2, on_failure: 'park_human', max_retries: 0, timeout_sec: 900, depends_on: ['implement'] },
    { id: 'signoff', name: 'Human Gate', kind: 'human_gate', prompt_template: 'Verdict: {{stage.verify.verdict}}', on_failure: 'park_human', max_retries: 0, timeout_sec: 3600, depends_on: ['verify'] },
  ],
  constraints: { max_budget_usd: 8, allowed_backends: ['claude-code', 'codex'], allowed_host_tags: [], require_ro_verifier: true, allow_auto_push: false },
});

function wfTriggerDownload(filename, obj) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2) + '\n'], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createWorkflowsPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;
  const { PlaybookBuilder, PlaybookImportPreview } = createPlaybookBuilder({ React, Button, Field, TextInput });

  return function WorkflowsPanel({ t, workspaces = [], run, busy, eventTick = 0 }) {
    const [playbooks, setPlaybooks] = useState([]);
    const [workflows, setWorkflows] = useState([]);
    const [projects, setProjects] = useState([]);
    const [statusFilter, setStatusFilter] = useState('all');
    const [registerOpen, setRegisterOpen] = useState(false);
    const [editorMode, setEditorMode] = useState('visual');
    const [specText, setSpecText] = useState('');
    const [importState, setImportState] = useState(null); // { bundle, overwrite, preview }
    const [startForm, setStartForm] = useState({ playbook_id: 'default-general', environment_id: '', project_id: '', goal: '', inputsText: '' });
    const [expandedId, setExpandedId] = useState(null);
    const [stageDetailKey, setStageDetailKey] = useState(null);
    const [stageDetailMap, setStageDetailMap] = useState({});
    const [confirmPbId, setConfirmPbId] = useState(null);
    const [confirmWfId, setConfirmWfId] = useState(null);
    const [driftByWf, setDriftByWf] = useState({});
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const [notice, setNotice] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const detailSeqRef = useRef(0);
    const ctrlRef = useRef(null);
    const fileInputRef = useRef(null);
    const lastTickRef = useRef(eventTick);

    const refresh = useCallback(async (nextFilter = statusFilter) => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      const opts = { signal: ctrl?.signal ?? null };
      try {
        const [pbRes, wfRes, prjRes] = await Promise.all([
          call('playbook.list', {}, opts),
          call('workflow.list', { status: nextFilter, limit: 50 }, opts),
          call('project.list', {}, opts).catch(() => ({ projects: [] })),
        ]);
        if (!alive.current || seqRef.current !== seq) return;
        setPlaybooks(Array.isArray(pbRes?.playbooks) ? pbRes.playbooks : []);
        setWorkflows(Array.isArray(wfRes?.workflows) ? wfRes.workflows : []);
        setProjects(Array.isArray(prjRes?.projects) ? prjRes.projects : []);
        setLoaded(true);
        setLocalError(null);
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, [statusFilter]);

    useEffect(() => {
      alive.current = true;
      void refresh(statusFilter);
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh, statusFilter]);

    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick || eventTick === '0:0:0:0') return undefined;
      const timer = setTimeout(() => { void refresh(statusFilter); }, 220);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [eventTick, refresh, statusFilter]);

    const registerPlaybook = ev => {
      ev.preventDefault();
      if (!specText.trim()) return;
      return run('playbook-register', async () => {
        setLocalError(null);
        let parsed;
        try { parsed = JSON.parse(specText); }
        catch (err) { throw Object.assign(new Error(err?.message || 'invalid JSON'), { code: 'invalid-json' }); }
        if (parsed && Array.isArray(parsed.playbooks)) {
          const res = await call('playbook.import', { bundle: parsed, overwrite: true });
          if (!alive.current) return;
          setNotice(`Imported ${res?.count ?? 0} playbook(s) from bundle.`);
        } else {
          await call('playbook.register', { spec: parsed });
          if (!alive.current) return;
        }
        setSpecText('');
        setRegisterOpen(false);
        await refresh(statusFilter);
      });
    };

    const startWorkflow = ev => {
      ev.preventDefault();
      if (!startForm.goal.trim()) return;
      return run('workflow-start', async () => {
        setLocalError(null);
        let parsedInputs;
        if (startForm.inputsText && startForm.inputsText.trim()) {
          try { parsedInputs = JSON.parse(startForm.inputsText); }
          catch (err) { throw Object.assign(new Error(`inputs JSON: ${err?.message || 'invalid JSON'}`), { code: 'invalid-json' }); }
        }
        const res = await call('workflow.start', {
          playbook_id: startForm.playbook_id || 'default-general',
          ...(startForm.environment_id ? { environment_id: startForm.environment_id } : {}),
          ...(startForm.project_id ? { project_id: startForm.project_id } : {}),
          ...(parsedInputs !== undefined ? { inputs: parsedInputs } : {}),
          goal: startForm.goal.trim(),
        });
        if (!alive.current) return;
        const wfId = res?.workflow?.workflow_run_id ?? '';
        setStartForm(prev => ({ ...prev, goal: '', inputsText: '' }));
        setNotice(t.wfStartedNotice ? t.wfStartedNotice(wfId) : `Workflow ${wfId} started.`);
        if (wfId) setExpandedId(wfId);
        await refresh(statusFilter);
      });
    };

    const resumeWorkflow = (wfId, allowDrift = false) => run(`wf-resume:${wfId}`, async () => {
      setLocalError(null);
      try {
        await call('workflow.resume', { workflow_run_id: wfId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        if (!alive.current) return;
        setDriftByWf(prev => { const next = { ...prev }; delete next[wfId]; return next; });
        await refresh(statusFilter);
      } catch (err) {
        if (!alive.current) return;
        if (!allowDrift && WF_DRIFT_CODES.has(err?.code)) {
          setDriftByWf(prev => ({ ...prev, [wfId]: err }));
          return;
        }
        throw err;
      }
    });

    const toggleStageDetail = async (key, runId, kind) => {
      if (stageDetailKey === key) { detailSeqRef.current += 1; setStageDetailKey(null); return; }
      const dSeq = ++detailSeqRef.current;
      setStageDetailKey(key);
      if (!runId) return;
      setStageDetailMap(prev => ({ ...prev, [key]: { loading: true, text: '' } }));
      try {
        if (kind === 'diff') {
          const res = await call('agent.diff', { run_id: runId });
          const ds = res?.diff_summary ?? res;
          const files = Array.isArray(ds?.files) ? ds.files : [];
          const header = `${ds?.branch ? `⎇ ${ds.branch} · ` : ''}${files.length} file(s) (+${ds?.additions ?? 0}/-${ds?.deletions ?? 0})`;
          const body = files.slice(0, 30).map(f => `${f.kind || f.status || 'M'} ${f.path} (+${f.additions ?? 0}/-${f.deletions ?? 0})`).join('\n');
          if (alive.current && detailSeqRef.current === dSeq) setStageDetailMap(prev => ({ ...prev, [key]: { loading: false, text: body ? `${header}\n${body}` : (ds?.diff || header) } }));
        } else {
          const res = await call('agent.replay', { run_id: runId, after_seq: 0, limit: 80 });
          const lines = (Array.isArray(res?.events) ? res.events : []).map(e => {
            const d = e?.data ?? {};
            const txt = d.text ?? d.delta ?? d.error ?? d.message ?? d.command ?? d.summary ?? (e.kind === 'exited' ? `exit=${d.exit_code ?? 0}` : '');
            return txt ? `[${e.kind}] ${String(txt).slice(0, 260)}` : '';
          }).filter(Boolean).join('\n');
          if (alive.current && detailSeqRef.current === dSeq) setStageDetailMap(prev => ({ ...prev, [key]: { loading: false, text: lines || (t.apLogNoEvents ?? '(no events)') } }));
        }
      } catch (err) {
        if (alive.current && detailSeqRef.current === dSeq) setStageDetailMap(prev => ({ ...prev, [key]: { loading: false, text: err?.message || String(err) } }));
      }
    };

    const renderStageTasks = st => {
      const stageTasks = wfStageTasks(st.tasks);
      if (stageTasks.length === 0) return null;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '4px' } },
        ...stageTasks.map(tk => h('div', { key: tk.task_id, className: 'as-row', style: { fontSize: '11.5px', gap: '6px' } },
          h('code', { className: 'as-mono' }, tk.task_id),
          h(Badge, { state: tk.status, label: t.wfStatuses?.[tk.status] ?? tk.status }),
          tk.remote_run_id ? h('code', { className: 'as-mono as-muted' }, tk.remote_run_id.slice(0, 12)) : null,
          (tk.error_message || tk.error) ? h('span', { className: 'as-mono', style: { color: 'var(--as-danger, #d6453d)' } }, String(tk.error_message || tk.error).slice(0, 140)) : null)));
    };
    const readyWorkspaces = workspaces.filter(w => w.state === 'ready');
    const wsName = id => workspaces.find(w => w.workspace_id === id)?.name || (typeof id === 'string' && id.length > 16 ? `${id.slice(0, 11)}…` : id);
    const pbBudget = pbId => playbooks.find(p => p.playbook_id === pbId)?.constraints?.max_budget_usd ?? 0;
    const selectedPb = playbooks.find(p => p.playbook_id === startForm.playbook_id);
    const needsEnv = !selectedPb || (selectedPb.stages ?? []).some(s => s.kind !== 'human_gate');
    const canStart = Boolean(startForm.goal.trim()) && (!needsEnv || Boolean(startForm.environment_id));

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'workflows-panel' },
      h(SectionHead, { title: t.wfTitle ?? 'Playbooks & Async Workflows' },
        h(Button, {
          label: t.wfReconcileBtn ?? 'Reconcile pending', small: true, variant: 'ghost', disabled: busy !== null,
          testId: 'wf-reconcile',
          onClick: () => run('wf-reconcile', async () => {
            const res = await call('workflow.reconcile', {});
            if (!alive.current) return;
            const n = Array.isArray(res?.reconciled_workflow_run_ids) ? res.reconciled_workflow_run_ids.length : 0;
            setNotice(t.wfReconcileNotice ? t.wfReconcileNotice(n) : `Reconciled ${n} run(s).`);
            await refresh(statusFilter);
          }),
        }),
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void refresh(statusFilter), testId: 'wf-refresh' })),
      h('div', { className: 'as-muted' }, t.wfHint),
      localError ? h(Problem, { t, error: localError, testId: 'wf-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'wf-notice' },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setNotice(null), testId: 'wf-notice-dismiss' })) : null,

      // 1) Start Detached Workflow Form
      h('form', { className: 'as-card', 'data-testid': 'wf-start-form', onSubmit: startWorkflow },
        h('div', { className: 'as-section-head' }, h('h3', null, t.wfStartTitle ?? 'Start Detached Workflow')),
        h('div', { className: 'as-form' },
          h('div', { className: 'as-grid-2' },
            h(Field, { label: t.wfPlaybookLabel ?? 'Playbook' },
              h('select', { className: 'as-input', value: startForm.playbook_id, 'data-testid': 'wf-start-playbook', onChange: e => setStartForm(prev => ({ ...prev, playbook_id: e.target.value })) },
                ...playbooks.map(pb => h('option', { key: pb.playbook_id, value: pb.playbook_id }, `${pb.name} (${pb.playbook_id})`)))),
            h(Field, { label: t.wfWorkspaceLabel ?? 'Target workspace' },
              h('select', { className: 'as-input', value: startForm.environment_id, 'data-testid': 'wf-start-workspace', onChange: e => setStartForm(prev => ({ ...prev, environment_id: e.target.value })) },
                h('option', { value: '' }, '—'),
                ...readyWorkspaces.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.kind === 'sandbox' ? '[SBX] ' : ''}${w.name}`))))),
          projects.length > 0 ? h(Field, { label: t.wfProjectLabel ?? 'Project (optional)', wide: true },
            h('select', { className: 'as-input', value: startForm.project_id, 'data-testid': 'wf-start-project', onChange: e => setStartForm(prev => ({ ...prev, project_id: e.target.value })) },
              h('option', { value: '' }, '—'),
              ...projects.map(p => h('option', { key: p.project_id, value: p.project_id }, p.name)))) : null,
          h(Field, { label: t.wfGoalLabel ?? 'Goal', wide: true },
            h(TextInput, { value: startForm.goal, onChange: v => setStartForm(prev => ({ ...prev, goal: v })), placeholder: t.wfGoalPh ?? 'Describe workflow goal…', testId: 'wf-start-goal' })),
          h(Field, { label: t.wfInputsLabel ?? 'Inputs JSON (optional, for {{input.*}})', wide: true },
            h(TextInput, { value: startForm.inputsText, onChange: v => setStartForm(prev => ({ ...prev, inputsText: v })), placeholder: '{"scope":"backend"}', mono: true, testId: 'wf-start-inputs' })),
          h('div', { className: 'as-actions as-wide' },
            h(Button, { label: t.wfStartBtn ?? 'Start workflow', variant: 'primary', submit: true, disabled: busy !== null || !canStart, testId: 'wf-start-submit' })))),

      // 2) Declarative Playbooks Registry
      h(SectionHead, { title: t.wfPlaybooksTitle ?? 'Declarative Playbooks', count: playbooks.length },
        h('input', {
          ref: fileInputRef, type: 'file', accept: '.json,application/json', style: { display: 'none' },
          'data-testid': 'wf-pb-import-file',
          onChange: async e => {
            const file = e.target?.files?.[0];
            if (e.target) e.target.value = '';
            if (!file) return;
            await run('pb-import-preview', async () => {
              setLocalError(null);
              let bundle;
              try { bundle = JSON.parse(await file.text()); }
              catch (err) { throw Object.assign(new Error(err?.message || 'invalid JSON'), { code: 'invalid-json' }); }
              const preview = await call('playbook.import', { bundle, overwrite: false, dry_run: true });
              if (alive.current) setImportState({ bundle, overwrite: false, preview });
            });
          },
        }),
        h(Button, {
          label: t.pbbImportFileBtn ?? 'Import file', small: true, variant: 'ghost', disabled: busy !== null, testId: 'wf-pb-import-btn',
          onClick: () => fileInputRef.current?.click?.(),
        }),
        h(Button, {
          label: t.wfExportBundleBtn ?? 'Export bundle', small: true, variant: 'ghost', disabled: busy !== null, testId: 'wf-pb-export',
          onClick: () => run('pb-export', async () => {
            const bundle = await call('playbook.export', { include_builtin: true });
            wfTriggerDownload('agent-studio-playbooks.json', bundle);
            if (alive.current) setNotice(`Exported ${(bundle?.playbooks ?? []).length} playbook(s).`);
          }),
        }),
        h(Button, {
          label: t.wfRegisterBtn ?? 'Register / Import JSON', small: true, variant: 'ghost', disabled: busy !== null, testId: 'wf-pb-register-toggle',
          onClick: () => setRegisterOpen(v => { if (!v && !specText.trim()) setSpecText(JSON.stringify(WF_EXAMPLE_PLAYBOOK, null, 2)); return !v; }),
        })),
      importState ? h(PlaybookImportPreview, {
        t, preview: importState.preview, overwrite: importState.overwrite, busy: busy !== null,
        onCancel: () => setImportState(null),
        onToggleOverwrite: nextOw => run('pb-import-preview', async () => {
          const preview = await call('playbook.import', { bundle: importState.bundle, overwrite: nextOw, dry_run: true });
          if (alive.current) setImportState({ bundle: importState.bundle, overwrite: nextOw, preview });
        }),
        onConfirm: () => run('pb-import-apply', async () => {
          const res = await call('playbook.import', { bundle: importState.bundle, overwrite: importState.overwrite, dry_run: false });
          if (!alive.current) return;
          setImportState(null);
          const imp = Number(res?.count ?? res?.imported?.length ?? 0);
          const sk = Array.isArray(res?.skipped) ? res.skipped.length : 0;
          setNotice(t.pbbImportDone ? t.pbbImportDone(imp, sk) : `Imported ${imp} playbook(s).`);
          await refresh(statusFilter);
        }),
      }) : null,
      registerOpen ? h('form', { className: 'as-card', 'data-testid': 'wf-pb-form', onSubmit: registerPlaybook },
        h('div', { className: 'as-row', style: { marginBottom: '8px', flexWrap: 'wrap', gap: '6px' } },
          h('div', { className: 'as-seg' },
            h(Button, { label: t.pbbModeVisual ?? 'Visual Builder', small: true, pressed: editorMode === 'visual', onClick: () => setEditorMode('visual'), testId: 'wf-pb-mode-visual' }),
            h(Button, { label: t.pbbModeJson ?? 'JSON Source', small: true, pressed: editorMode === 'json', onClick: () => setEditorMode('json'), testId: 'wf-pb-mode-json' })),
          h(Button, { label: t.wfLoadExampleBtn ?? 'Load example template', small: true, variant: 'ghost', onClick: () => setSpecText(JSON.stringify(WF_EXAMPLE_PLAYBOOK, null, 2)), testId: 'wf-pb-load-example' }),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setRegisterOpen(false), testId: 'wf-pb-cancel' })),
        h(PlaybookBuilder, { t, specText, onChangeSpec: setSpecText, mode: editorMode, onChangeMode: setEditorMode, disabled: busy !== null }),
        h('div', { className: 'as-actions', style: { marginTop: '8px' } },
          h(Button, { label: t.save, small: true, variant: 'primary', submit: true, disabled: busy !== null || !specText.trim(), testId: 'wf-pb-save' }))) : null,
      ...playbooks.map(pb => {
        const confirming = confirmPbId === pb.playbook_id;
        const roleCount = Object.keys(pb.roles ?? {}).length;
        const stageCount = Array.isArray(pb.stages) ? pb.stages.length : 0;
        const openEditorWith = cloned => {
          const clean = pbbStripServerFields(pb, { clone: cloned });
          setSpecText(JSON.stringify(clean, null, 2));
          setEditorMode('visual');
          setRegisterOpen(true);
        };
        return h('div', { key: pb.playbook_id, className: 'as-card', 'data-testid': 'wf-playbook-row', 'data-playbook-id': pb.playbook_id },
          h('div', { className: 'as-row' },
            h('strong', null, pb.name),
            h('code', { className: 'as-chip as-mono' }, pb.playbook_id),
            pb.builtin ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, `${t.wfBuiltinBadge ?? 'Built-in'}`) : null,
            h('span', { className: 'as-chip' }, t.wfRolesStages ? t.wfRolesStages(roleCount, stageCount) : `${roleCount}r · ${stageCount}s`),
            pb.constraints?.max_budget_usd > 0 ? h('span', { className: 'as-chip as-mono' }, `≤ $${pb.constraints.max_budget_usd}`) : null,
            h('span', { className: 'as-grow' }),
            h(Button, { label: t.pbbCloneBtn ?? 'Clone', small: true, variant: 'ghost', disabled: busy !== null, onClick: () => openEditorWith(true), testId: `wf-pb-clone-${pb.playbook_id}` }),
            !pb.builtin ? h(Button, { label: t.pbbEditBtn ?? 'Edit', small: true, variant: 'ghost', disabled: busy !== null, onClick: () => openEditorWith(false), testId: `wf-pb-edit-${pb.playbook_id}` }) : null,
            !pb.builtin ? (!confirming
              ? h(Button, { label: t.remove, small: true, variant: 'danger', disabled: busy !== null, onClick: () => setConfirmPbId(pb.playbook_id), testId: `wf-pb-remove-${pb.playbook_id}` })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.notifyConfirmRemoveBtn ?? 'Confirm remove', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `wf-pb-remove-confirm-${pb.playbook_id}`,
                    onClick: () => {
                      setConfirmPbId(null);
                      return run(`pb-remove:${pb.playbook_id}`, async () => {
                        await call('playbook.remove', { playbook_id: pb.playbook_id });
                        if (!alive.current) return;
                        setStartForm(prev => (prev.playbook_id === pb.playbook_id ? { ...prev, playbook_id: 'default-general' } : prev));
                        await refresh(statusFilter);
                      });
                    },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmPbId(null) }))) : null),
          pb.description ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, pb.description) : null,
          Array.isArray(pb.stages) && pb.stages.length > 0 ? h('div', { className: 'as-row', style: { marginTop: '6px', flexWrap: 'wrap', gap: '4px', fontSize: '11.5px' }, 'data-testid': `wf-pb-graph-${pb.playbook_id}` },
            ...pb.stages.flatMap((st, idx) => {
              const badges = [st.kind];
              if (st.isolation === 'worktree') badges.push('worktree');
              if (st.on_reject_stage) badges.push(`↺ ${st.on_reject_stage} ×${st.max_revision_rounds ?? 1}`);
              if (Array.isArray(st.outputs) && st.outputs.length > 0) badges.push(`out:${st.outputs.join(',')}`);
              const node = h('span', { key: st.id, className: 'as-chip as-mono' }, `${st.id} [${badges.join(' · ')}]`);
              return idx > 0 ? [h('span', { key: `${st.id}-arr`, className: 'as-muted' }, '→'), node] : [node];
            })) : null);
      }),

      // 3) Detached Workflow Runs List
      h(SectionHead, { title: t.wfRunsTitle ?? 'Workflow Runs', count: workflows.length },
        h('div', { className: 'as-seg' },
          h(Button, { label: t.wfFilterAll ?? 'All', small: true, pressed: statusFilter === 'all', onClick: () => setStatusFilter('all'), testId: 'wf-filter-all' }),
          h(Button, { label: t.wfFilterActive ?? 'Running', small: true, pressed: statusFilter === 'running', onClick: () => setStatusFilter('running'), testId: 'wf-filter-running' }),
          h(Button, { label: t.wfFilterSleeping ?? 'Sleeping', small: true, pressed: statusFilter === 'sleeping_awaiting_human', onClick: () => setStatusFilter('sleeping_awaiting_human'), testId: 'wf-filter-sleeping' }),
          h(Button, { label: t.wfFilterCompleted ?? 'Completed', small: true, pressed: statusFilter === 'completed', onClick: () => setStatusFilter('completed'), testId: 'wf-filter-completed' }),
          h(Button, { label: t.wfFilterFailed ?? 'Failed', small: true, pressed: statusFilter === 'failed', onClick: () => setStatusFilter('failed'), testId: 'wf-filter-failed' }))),
      loaded && workflows.length === 0 ? h(Empty, { text: t.wfNoRuns ?? 'No workflow runs yet.' }) : null,
      ...workflows.map(wf => {
        const isSleeping = wf.status === 'sleeping_awaiting_human';
        const isActive = isSleeping || wf.status === 'running' || wf.status === 'queued';
        const expanded = expandedId === wf.workflow_run_id;
        const driftErr = driftByWf[wf.workflow_run_id] ?? null;
        const confirmingWf = confirmWfId === wf.workflow_run_id;
        const spentUsd = Number(wf.artifacts?._spent_usd ?? 0) || 0;
        const maxBudget = pbBudget(wf.playbook_id);
        const shortWfId = wf.workflow_run_id.length > 14 ? wf.workflow_run_id.slice(0, 12) : wf.workflow_run_id;
        return h('div', { key: wf.workflow_run_id, className: 'as-card', 'data-testid': 'wf-run-row', 'data-workflow-id': wf.workflow_run_id },
          h('div', { className: 'as-row' },
            h('strong', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '340px' }, title: wf.goal || wf.workflow_run_id }, wf.goal || wf.workflow_run_id),
            h('code', { className: 'as-chip as-mono', title: wf.workflow_run_id }, shortWfId),
            h('span', { className: 'as-chip as-mono' }, wf.playbook_id),
            h(Badge, { state: wf.status, label: t.wfStatuses?.[wf.status] ?? wf.status }),
            (spentUsd > 0 || maxBudget > 0) ? h('span', { className: 'as-chip as-mono' }, maxBudget > 0 ? `$${spentUsd.toFixed(2)}/$${maxBudget}` : `$${spentUsd.toFixed(2)}`) : null,
            wf.environment_id ? h('span', { className: 'as-muted', title: wf.environment_id }, wsName(wf.environment_id)) : null,
            h('span', { className: 'as-grow' }),
            isSleeping ? h(Button, {
              label: t.wfResumeBtn ?? 'Resume gate', small: true, variant: 'primary', disabled: busy !== null,
              testId: `wf-resume-${wf.workflow_run_id}`, onClick: () => resumeWorkflow(wf.workflow_run_id, false),
            }) : null,
            h(Button, {
              label: expanded ? (t.wfHideStages ?? 'Hide stages') : `${t.wfExpandStages ?? 'Stages'} (${(wf.stages ?? []).length})`,
              small: true, variant: 'ghost', testId: `wf-stages-toggle-${wf.workflow_run_id}`,
              onClick: () => setExpandedId(expanded ? null : wf.workflow_run_id),
            }),
            isActive ? (!confirmingWf
              ? h(Button, {
                  label: t.wfCancelBtn ?? 'Cancel run', small: true, variant: 'danger', disabled: busy !== null,
                  testId: `wf-cancel-${wf.workflow_run_id}`, onClick: () => setConfirmWfId(wf.workflow_run_id),
                })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.wfCancelConfirm ?? 'Confirm cancel', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `wf-cancel-confirm-${wf.workflow_run_id}`,
                    onClick: () => { setConfirmWfId(null); return run(`wf-cancel:${wf.workflow_run_id}`, async () => { await call('workflow.cancel', { workflow_run_id: wf.workflow_run_id }); if (alive.current) await refresh(statusFilter); }); },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmWfId(null), testId: `wf-cancel-abort-${wf.workflow_run_id}` }))) : null),
          wf.error_message ? h('div', { className: 'as-mono', style: { marginTop: '4px', fontSize: '11.5px', color: 'var(--as-danger, #d6453d)' } }, `${wf.error_code ?? 'error'}: ${wf.error_message}`) : null,
          driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '8px' }, 'data-testid': `wf-drift-${wf.workflow_run_id}` },
            h('div', null, t.errors?.[driftErr.code] ?? t.as1DriftWarn ?? driftErr.message),
            driftErr.message ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' }, 'data-testid': `wf-drift-detail-${wf.workflow_run_id}` }, driftErr.message) : null,
            h('div', { className: 'as-actions', style: { marginTop: '6px' } },
              h(Button, {
                label: t.wfResumeDriftBtn ?? 'Resume anyway (allow HEAD drift)', small: true, variant: 'danger', disabled: busy !== null,
                testId: `wf-resume-drift-${wf.workflow_run_id}`, onClick: () => resumeWorkflow(wf.workflow_run_id, true),
              }),
              h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setDriftByWf(prev => { const next = { ...prev }; delete next[wf.workflow_run_id]; return next; }) }))) : null,
          expanded ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' }, 'data-testid': `wf-stages-${wf.workflow_run_id}` },
            ...Object.entries(wf.artifacts ?? {}).filter(([k]) => !k.startsWith('_')).slice(0, 6).map(([k, v]) =>
              h('div', { key: `art-${k}`, className: 'as-note', style: { fontSize: '11.5px' }, 'data-testid': `wf-art-${wf.workflow_run_id}-${k}` },
                h('strong', { className: 'as-mono' }, `artifact.${k}: `),
                h('span', { className: 'as-muted' }, String(v ?? '').slice(0, 240)))),
            ...(wf.stages ?? []).map(st => {
              const logKey = `${wf.workflow_run_id}:${st.stage_id}:log`;
              const diffKey = `${wf.workflow_run_id}:${st.stage_id}:diff`;
              const activeKey = stageDetailKey === logKey ? logKey : (stageDetailKey === diffKey ? diffKey : null);
              const detailState = activeKey ? stageDetailMap[activeKey] : null;
              return h('div', { key: st.stage_id, className: 'as-note', style: { fontSize: '12px' }, 'data-testid': `wf-stage-${wf.workflow_run_id}-${st.stage_id}` },
                h('div', { className: 'as-row' },
                  h('strong', null, st.stage_id),
                  h('span', { className: 'as-chip as-mono' }, st.kind),
                  h(Badge, { state: st.status, label: t.wfStatuses?.[st.status] ?? st.status }),
                  st.verdict ? h('span', { className: 'as-chip', 'data-tone': st.verdict === 'pass' ? 'ok' : st.verdict === 'fail' ? 'bad' : 'warn' }, st.verdict) : null,
                  st.kind === 'human_gate' && wf.checkpoint_id ? h('code', { className: 'as-chip as-mono' }, wf.checkpoint_id.slice(0, 14)) : null,
                  st.deterministic_op_id ? h('code', { className: 'as-mono as-muted' }, st.deterministic_op_id) : null,
                  h('span', { className: 'as-grow' }),
                  st.remote_run_id ? h(Button, { label: stageDetailKey === logKey ? (t.wfStageHideLogs ?? 'Hide') : `${t.wfStageReplayBtn ?? 'Logs'}`, small: true, variant: 'ghost', testId: `wf-stage-log-${wf.workflow_run_id}-${st.stage_id}`, onClick: () => void toggleStageDetail(logKey, st.remote_run_id, 'log') }) : null,
                  st.remote_run_id ? h(Button, { label: stageDetailKey === diffKey ? (t.wfStageHideLogs ?? 'Hide') : `± ${t.wfStageDiffBtn ?? 'Diff'}`, small: true, variant: 'ghost', testId: `wf-stage-diff-${wf.workflow_run_id}-${st.stage_id}`, onClick: () => void toggleStageDetail(diffKey, st.remote_run_id, 'diff') }) : null),
                renderStageTasks(st),
                st.output_summary ? h('div', { className: 'as-muted', style: { marginTop: '4px', whiteSpace: 'pre-wrap' } }, st.output_summary.slice(0, 300)) : null,
                st.error_message ? h('div', { className: 'as-mono', style: { marginTop: '4px', color: 'var(--as-danger, #d6453d)' } }, st.error_message) : null,
                activeKey ? h('pre', { className: 'as-ri-tool-out as-mono', style: { maxHeight: '180px', marginTop: '6px', whiteSpace: 'pre-wrap' }, 'data-testid': `wf-stage-detail-${wf.workflow_run_id}-${st.stage_id}` },
                  detailState?.loading ? (t.loading ?? 'Loading…') : (detailState?.text || '')) : null);
            })) : null);
      }));
  };
}
