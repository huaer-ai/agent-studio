// Business Layer 3 Projects & Per-Project Budget Boundary management UI (Q16).
// Inlined into /agent-studio-assets/workspaces-tab.mjs by assets.mjs; top-level names use `pj` / `PJ_` prefix.

function pjEmptyForm() {
  return {
    project_id: null,
    name: '',
    description: '',
    allowed_host_tags: '',
    allowed_playbooks: '',
    daily_usd: '',
    monthly_usd: '',
    hard_daily_usd: '',
    hard_monthly_usd: '',
    enforce_hard_limit: false,
  };
}

function pjFormFromProject(proj) {
  const b = proj?.budget ?? {};
  return {
    project_id: proj.project_id,
    name: proj.name ?? '',
    description: proj.description ?? '',
    allowed_host_tags: Array.isArray(proj.allowed_host_tags) ? proj.allowed_host_tags.join(', ') : '',
    allowed_playbooks: Array.isArray(proj.allowed_playbooks) ? proj.allowed_playbooks.join(', ') : '',
    daily_usd: b.daily_usd > 0 ? String(b.daily_usd) : '',
    monthly_usd: b.monthly_usd > 0 ? String(b.monthly_usd) : '',
    hard_daily_usd: b.hard_daily_usd > 0 ? String(b.hard_daily_usd) : '',
    hard_monthly_usd: b.hard_monthly_usd > 0 ? String(b.hard_monthly_usd) : '',
    enforce_hard_limit: Boolean(b.enforce_hard_limit),
  };
}

function pjCsvList(raw) {
  return String(raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

function pjValidNum(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return true;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0;
}

function pjNum(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  return Number(s);
}

function pjFmtUsd(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '$0.00';
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function createProjectsPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;

  function ProjectForm({ t, initial, busy, onCancel, onSubmit }) {
    const [form, setForm] = useState(() => (initial ? pjFormFromProject(initial) : pjEmptyForm()));
    const set = (k, v) => setForm(prev => ({ ...prev, [k]: v }));
    const budgetValid = pjValidNum(form.daily_usd) && pjValidNum(form.monthly_usd)
      && pjValidNum(form.hard_daily_usd) && pjValidNum(form.hard_monthly_usd);
    const canSave = Boolean(form.name.trim()) && budgetValid;

    const submit = ev => {
      ev.preventDefault();
      if (!canSave) return;
      const payload = {
        name: form.name.trim(),
        description: form.description.trim(),
        allowed_host_tags: pjCsvList(form.allowed_host_tags),
        allowed_playbooks: pjCsvList(form.allowed_playbooks),
        budget: {
          daily_usd: pjNum(form.daily_usd),
          monthly_usd: pjNum(form.monthly_usd),
          hard_daily_usd: pjNum(form.hard_daily_usd),
          hard_monthly_usd: pjNum(form.hard_monthly_usd),
          enforce_hard_limit: Boolean(form.enforce_hard_limit),
        },
      };
      if (form.project_id) payload.project_id = form.project_id;
      return onSubmit(payload);
    };

    return h('form', { className: 'as-card', 'data-testid': 'project-form', onSubmit: submit },
      h('div', { className: 'as-section-head' },
        h('h3', null, form.project_id ? (t.pjEditTitle ?? 'Edit project') : (t.pjCreateTitle ?? 'Create project')),
        h('span', { className: 'as-grow' }),
        h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: onCancel, testId: 'project-form-cancel' })),
      h('div', { className: 'as-form' },
        h(Field, { label: t.pjName ?? 'Project name', wide: true },
          h(TextInput, { value: form.name, onChange: v => set('name', v), placeholder: 'payments-core', testId: 'project-name' })),
        h(Field, { label: t.pjDesc ?? 'Description', wide: true },
          h(TextInput, { value: form.description, onChange: v => set('description', v), placeholder: 'Checkout service & CI pipelines', testId: 'project-desc' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.pjAllowedTags ?? 'Allowed host tags' },
            h(TextInput, { value: form.allowed_host_tags, onChange: v => set('allowed_host_tags', v), placeholder: 'linux, gpu', mono: true, testId: 'project-tags' })),
          h(Field, { label: t.pjAllowedPlaybooks ?? 'Allowed playbooks' },
            h(TextInput, { value: form.allowed_playbooks, onChange: v => set('allowed_playbooks', v), placeholder: 'default-general', mono: true, testId: 'project-playbooks' }))),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.pjDailyUsd ?? 'Soft daily $' },
            h(TextInput, { value: form.daily_usd, onChange: v => set('daily_usd', v), placeholder: '10', mono: true, testId: 'project-daily-usd' })),
          h(Field, { label: t.pjMonthlyUsd ?? 'Soft monthly $' },
            h(TextInput, { value: form.monthly_usd, onChange: v => set('monthly_usd', v), placeholder: '100', mono: true, testId: 'project-monthly-usd' }))),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.pjHardDailyUsd ?? 'Hard daily $' },
            h(TextInput, { value: form.hard_daily_usd, onChange: v => set('hard_daily_usd', v), placeholder: '25', mono: true, testId: 'project-hard-daily-usd' })),
          h(Field, { label: t.pjHardMonthlyUsd ?? 'Hard monthly $' },
            h(TextInput, { value: form.hard_monthly_usd, onChange: v => set('hard_monthly_usd', v), placeholder: '200', mono: true, testId: 'project-hard-monthly-usd' }))),
        h('label', { className: 'as-row as-wide', style: { gap: '8px', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox', checked: form.enforce_hard_limit, 'data-testid': 'project-enforce-hard',
            onChange: e => set('enforce_hard_limit', Boolean(e.target.checked)),
          }),
          h('span', null, t.pjEnforceHard ?? 'Enforce project hard USD circuit-breaker')),
        !budgetValid ? h('div', { className: 'as-note as-wide', 'data-tone': 'warn', role: 'status', 'data-testid': 'project-budget-invalid' }, t.pjInvalidBudget ?? 'Budget caps must be non-negative numbers.') : null,
        h('div', { className: 'as-actions as-wide' },
          h(Button, { label: t.save, variant: 'primary', submit: true, disabled: busy !== null || !canSave, testId: 'project-save' }))));
  }

  return function ProjectsPanel({ t, workspaces = [], run, busy, onDataMutated }) {
    const [projects, setProjects] = useState([]);
    const [spendById, setSpendById] = useState({});
    const [showArchived, setShowArchived] = useState(false);
    const [editing, setEditing] = useState(null); // null | 'new' | project
    const [bindDraft, setBindDraft] = useState({});
    const [confirmArchiveId, setConfirmArchiveId] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);

    const refresh = useCallback(async (includeArchived = showArchived) => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      try {
        const res = await call('project.list', { include_archived: includeArchived }, { signal: ctrl?.signal ?? null });
        const list = Array.isArray(res?.projects) ? res.projects : [];
        const budgetRows = await Promise.all(list.slice(0, 16).map(p =>
          call('budget.ledger.status', { project_id: p.project_id }, { signal: ctrl?.signal ?? null })
            .then(st => [p.project_id, st], () => [p.project_id, null])));
        if (!alive.current || seqRef.current !== seq) return;
        setProjects(list);
        setSpendById(Object.fromEntries(budgetRows.filter(([, v]) => Boolean(v))));
        setLoaded(true);
        setLocalError(null);
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, [showArchived]);

    useEffect(() => {
      alive.current = true;
      void refresh(showArchived);
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh, showArchived]);

    const wsName = id => workspaces.find(w => w.workspace_id === id)?.name ?? id;
    const boundElsewhere = new Map();
    for (const p of projects) {
      if (p.state !== 'active') continue;
      for (const wid of p.workspace_ids ?? []) boundElsewhere.set(wid, p.project_id);
    }

    return h('div', { className: 'as-section', 'data-testid': 'projects-panel' },
      h(SectionHead, { title: t.pjTitle ?? 'Projects & Isolation Boundaries', count: projects.length },
        h('label', { className: 'as-row', style: { gap: '5px', fontSize: '12px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: showArchived, 'data-testid': 'projects-show-archived', onChange: e => setShowArchived(Boolean(e.target.checked)) }),
          h('span', null, t.pjShowArchived ?? 'Show archived')),
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void refresh(showArchived), testId: 'projects-refresh' }),
        h(Button, { label: t.pjNewBtn ?? 'New project', small: true, variant: 'primary', disabled: busy !== null, onClick: () => setEditing('new'), testId: 'project-new' })),
      h('div', { className: 'as-muted' }, t.pjHint),
      localError ? h(Problem, { t, error: localError, testId: 'projects-error', className: 'as-banner' }) : null,
      editing ? h(ProjectForm, {
        key: editing === 'new' ? 'new' : editing.project_id,
        t, initial: editing === 'new' ? null : editing, busy,
        onCancel: () => setEditing(null),
        onSubmit: payload => run('project-save', async () => {
          const method = payload.project_id ? 'project.update' : 'project.create';
          await call(method, payload);
          if (!alive.current) return;
          setEditing(null);
          await refresh(showArchived);
          onDataMutated?.();
        }),
      }) : null,
      loaded && projects.length === 0 && !editing ? h(Empty, { text: t.pjEmpty ?? 'No projects yet.' }) : null,
      ...projects.map(proj => {
        const isArchived = proj.state === 'archived';
        const spend = spendById[proj.project_id];
        const b = proj.budget ?? {};
        const boundIds = Array.isArray(proj.workspace_ids) ? proj.workspace_ids : [];
        const availableWs = workspaces.filter(w => !boundIds.includes(w.workspace_id));
        const selectedBind = bindDraft[proj.project_id] ?? '';
        const confirming = confirmArchiveId === proj.project_id;
        return h('div', { key: proj.project_id, className: 'as-card', 'data-testid': 'project-row', 'data-project-id': proj.project_id },
          h('div', { className: 'as-row' },
            h('strong', null, proj.name),
            h(Badge, { state: proj.state, label: proj.state }),
            spend ? h('span', { className: 'as-chip as-mono', 'data-testid': `project-spend-${proj.project_id}` },
              `${t.pjSpendToday ?? 'Today'} ${pjFmtUsd(spend.today_usd)} · ${t.pjSpendMonth ?? 'Month'} ${pjFmtUsd(spend.month_usd)}`) : null,
            b.enforce_hard_limit && (b.hard_daily_usd > 0 || b.hard_monthly_usd > 0)
              ? h('span', { className: 'as-chip as-mono', 'data-tone': 'warn' },
                t.pjHardCapChip ? t.pjHardCapChip(b.hard_daily_usd, b.hard_monthly_usd) : `Cap $${b.hard_daily_usd}/d`) : null,
            h('span', { className: 'as-grow' }),
            !isArchived ? h(Button, { label: t.edit, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => setEditing(proj), testId: `project-edit-${proj.project_id}` }) : null,
            !isArchived ? (!confirming
              ? h(Button, { label: t.pjArchiveBtn ?? 'Archive', small: true, variant: 'danger', disabled: busy !== null, onClick: () => setConfirmArchiveId(proj.project_id), testId: `project-archive-${proj.project_id}` })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.pjArchiveConfirm ?? 'Confirm archive', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `project-archive-confirm-${proj.project_id}`,
                    onClick: () => { setConfirmArchiveId(null); return run(`project-archive:${proj.project_id}`, async () => { await call('project.archive', { project_id: proj.project_id }); if (alive.current) { await refresh(showArchived); onDataMutated?.(); } }); },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmArchiveId(null), testId: `project-archive-cancel-${proj.project_id}` }))) : null),
          proj.description ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, proj.description) : null,
          h('div', { className: 'as-chips', style: { marginTop: '6px' } },
            ...(proj.allowed_host_tags ?? []).map(tag => h('span', { key: `t:${tag}`, className: 'as-chip as-mono' }, `#${tag}`)),
            ...(proj.allowed_playbooks ?? []).map(pb => h('span', { key: `p:${pb}`, className: 'as-chip as-mono' }, `pb:${pb}`))),
          h('div', { className: 'as-row', style: { marginTop: '8px', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { className: 'as-muted', style: { fontSize: '12px' } }, `${t.pjWorkspacesLabel ?? 'Bound workspaces'}:`),
            boundIds.length === 0 ? h('span', { className: 'as-muted', style: { fontSize: '12px' } }, '—') : null,
            ...boundIds.map(wid => h('span', { key: wid, className: 'as-chip', style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              wsName(wid),
              !isArchived ? h(Button, {
                label: '×', small: true, variant: 'ghost', disabled: busy !== null,
                title: t.pjUnbindBtn ?? 'Unbind', ariaLabel: `${t.pjUnbindBtn ?? 'Unbind'} ${wsName(wid)}`,
                testId: `project-unbind-${proj.project_id}-${wid}`,
                onClick: () => run(`project-unbind:${wid}`, async () => { await call('project.unbind_workspace', { workspace_id: wid }); if (alive.current) { await refresh(showArchived); onDataMutated?.(); } }),
              }) : null)),
            !isArchived && availableWs.length > 0 ? h(React.Fragment, null,
              h('select', {
                className: 'as-input', style: { width: 'auto', minWidth: '150px', fontSize: '12px' },
                value: selectedBind, 'data-testid': `project-bind-select-${proj.project_id}`,
                onChange: e => setBindDraft(prev => ({ ...prev, [proj.project_id]: e.target.value })),
              },
                h('option', { value: '' }, t.pjBindPlaceholder ?? 'Bind workspace…'),
                ...availableWs.map(w => h('option', { key: w.workspace_id, value: w.workspace_id },
                  `${w.name}${boundElsewhere.has(w.workspace_id) ? ' (rebind)' : ''}`))),
              h(Button, {
                label: t.pjBindBtn ?? 'Bind', small: true, disabled: busy !== null || !selectedBind,
                testId: `project-bind-btn-${proj.project_id}`,
                onClick: () => run(`project-bind:${proj.project_id}:${selectedBind}`, async () => {
                  await call('project.bind_workspace', { project_id: proj.project_id, workspace_id: selectedBind });
                  if (!alive.current) return;
                  setBindDraft(prev => ({ ...prev, [proj.project_id]: '' }));
                  await refresh(showArchived);
                  onDataMutated?.();
                }),
              })) : null));
      }));
  };
}
